/**
 * 2-ply 前瞻 + 候选剪枝（参照 BrassBirmingham heuristic-core 的主循环）：
 *
 * 1. scoreAction 给全部 legal 打分排序；
 * 2. 按行动域 topK 剪枝（Brass 经验：K 过大反而更差——噪声候选挤掉好候选）；
 * 3. 每个候选用 applyAction(assumeLegal) 真实仿真：
 *    - 若仿真后仍是我方行动（免费行动/连锁决策）→ value += alpha × max(0, 次动分)；
 *    - value += leafWeight × evaluatePosition(结果局面)（绝对局面值，候选间比较
 *      天然是差分——行动分之外的长期后果由叶估值捕捉）；
 * 4. 取 max；仿真失败的候选退回静态分。
 * 可选 intTechChainMult 只在直接人工智能轨复用同一层前瞻估计 3Q 科技出口，不展开多步搜索。
 * 可选 shipQicUnlockMult 则只估计真实研究后新解锁的 QIC 飞船行动。
 */
import {
  applyAction,
  cloneState,
  computeMineTarget,
  enumerateActions,
  federationPvOf,
  FREE_CONVERSIONS,
  MAX_KNOWLEDGE,
  stableStringify,
  RESEARCH_TRACKS,
  SHIP_ACTIONS,
  type Action,
  type GameState,
  type HexKey,
  type PlayerIndex,
} from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { closingValue, federationQuoteFor } from './endgame.js';
import { evalCtx, type EvalCtx } from './context.js';
import { evaluateState } from './position.js';
import { ownComponents, rangeQicCost, rawFreeConversionValue, scoreAction } from './score.js';
import { totalIncome, unlockedAdvancedTileValue } from './values.js';
import { upgradeContinuations } from './upgrade-chain.js';
import { qicTechBridgeValue } from './qic-tech-bridge.js';
import { bestMineFollowUp } from './mine-chain.js';
import { bestShipDevelopmentFollowUp } from './ship-chain.js';
import { bestUpgradeOrderFollowUp } from './upgrade-pair.js';
import { bestClosingResourceBuildFollowUp, bestResourceFederationFollowUp, bestResourceMineFollowUp, bestResourceResearchFollowUp, bestResourceUpgradeFollowUp, bestShipGainTechFollowUp } from './resource-chain.js';

export interface ScoredAction {
  action: Action;
  index: number;
  score: number;
}

function totalBuildingPv(state: GameState, seat: Parameters<typeof federationPvOf>[1]): number {
  let total = 0;
  for (const hex of Object.keys(state.map) as HexKey[]) total += federationPvOf(state, seat, hex);
  return total;
}

function expansionTempoValue(ctx: EvalCtx, before: number, next: GameState): number {
  return (totalBuildingPv(next, ctx.seat) - before) * ctx.cfg.lookahead.actionPvTempo * Math.min(1, ctx.roundsLeft / 5);
}

/** 默认关闭的评分/仿真异常诊断；正常决策仍使用静态分兜底。 */
export function reportEvalError(scope: string, seat: PlayerIndex, action: Action, error: unknown): void {
  if (process.env.GAIA_DEBUG_EVAL_ERRORS !== '1') return;
  console.error(
    `[eval-${scope}-error]`,
    seat,
    stableStringify(action),
    error instanceof Error ? error.stack ?? error.message : String(error),
  );
}

/** 评分兜底：单个行动评分抛异常记 −1e9 排末位（decide 对任何 legal 不抛）。 */
export function safeScore(ctx: EvalCtx, action: Action): number {
  try {
    return scoreAction(ctx, action);
  } catch (error) {
    reportEvalError('score', ctx.seat, action, error);
    return -1e9;
  }
}

/** 全部合法行动打分 + 确定性排序（分降序 → stableStringify 字典序 → 原 index）。 */
export function scoredActions(ctx: EvalCtx, legal: Action[], includeIntChain = true): ScoredAction[] {
  return legal
    .map((action, index) => ({
      action,
      index,
      score: safeScore(ctx, action) + (includeIntChain ? intTechChainValue(ctx, action) + shipQicUnlockValue(ctx, action) : 0),
      key: stableStringify(action),
    }))
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key) || a.index - b.index)
    .map(({ action, index, score }) => ({ action, index, score }));
}

/** 行动域（剪枝粒度）。 */
export function domainOf(action: Action): keyof Cfg['lookahead']['topK'] {
  switch (action.type) {
    case 'build-mine':
    case 'free-mine':
      return 'mine';
    case 'upgrade':
      return 'upgrade';
    case 'research':
      return 'research';
    case 'form-federation':
      return 'federation';
    case 'power-action':
    case 'qic-action':
      return 'board';
    case 'special-action':
      return 'special';
    case 'ship-action':
    case 'inspect-artifact':
      return 'ship';
    case 'start-gaia-project':
      return 'gaia';
    case 'explore-ship':
      return 'explore';
    case 'pass':
      return 'pass';
    case 'free-conversion':
    case 'burn':
      return 'free';
    case 'place-initial-mine':
    case 'choose-booster':
      return 'setup';
    default:
      return 'misc';
  }
}

function hasLostPlanetChoice(action: Action): boolean {
  switch (action.type) {
    case 'research': return action.track === 'nav' && action.hex !== undefined;
    case 'upgrade':
    case 'gain-tech-tile': return action.lostPlanetHex !== undefined;
    case 'ship-action':
    case 'qic-action': return action.payload?.lostPlanetHex !== undefined;
    default: return false;
  }
}

/** 按行动域 topK 剪枝（free 域只留近非负分；全面放开负兑换实测会拖慢节奏）。 */
export function pruneCandidates(ctx: EvalCtx, scored: ScoredAction[]): ScoredAction[] {
  const k = ctx.cfg.lookahead.topK;
  const counts: Record<string, number> = {};
  const upgradeTargets = new Set<string>();
  const payloadCounts = new Map<string, number>();
  const out: ScoredAction[] = [];
  for (const s of scored) {
    if (s.action.type === 'form-federation' && s.action.token !== 'gleens') {
      const cap = ctx.cfg.federation.firstSatelliteCap;
      const held = ctx.me.federationTokens.filter((t) => t.id !== 'gleens' && t.fromTerraformingL5 !== true).length;
      if (cap > 0 && held === 0 && s.action.satellites.length > cap) {
        const components = ownComponents(ctx.state, ctx.seat, { excludeFedAdjacent: true });
        const used = new Set(s.action.hexes.map((hex) => components.compOf.get(hex)));
        if (components.pvs.some((pv, id) => pv >= 3 && !used.has(id))) continue;
      }
    }
    const d = domainOf(s.action);
    const cap = k[d];
    const used = counts[d] ?? 0;
    const newUpgradeTarget = ctx.cfg.lookahead.preserveUpgradeTargets &&
      s.action.type === 'upgrade' && !upgradeTargets.has(s.action.to);
    const unprunedSpaceStation = !ctx.cfg.lookahead.pruneIvitsSpaceStations &&
      s.action.type === 'special-action' && s.action.action === 'ivits-sp';
    const unprunedLostPlanet = !ctx.cfg.lookahead.pruneLostPlanetChoices && hasLostPlanetChoice(s.action);
    const unprunedFiraksPi = !ctx.cfg.lookahead.pruneFiraksPlanetaryInstitute &&
      ctx.me.faction === 'firaks' && s.action.type === 'upgrade' && s.action.to === 'pi';
    if (used >= cap && !newUpgradeTarget && !unprunedSpaceStation && !unprunedLostPlanet && !unprunedFiraksPi) continue;
    if (s.action.type === 'upgrade' && !newUpgradeTarget && ctx.cfg.lookahead.upgradePayloadCap > 0) {
      const key = `${s.action.hex}:${s.action.to}:${s.action.research ?? ''}:${s.action.advTechTile ?? ''}`;
      const usedPayloads = payloadCounts.get(key) ?? 0;
      if (usedPayloads >= ctx.cfg.lookahead.upgradePayloadCap) continue;
      payloadCounts.set(key, usedPayloads + 1);
    }
    if (d === 'free' && s.score < -0.05) continue;
    if (s.action.type === 'upgrade') upgradeTargets.add(s.action.to);
    counts[d] = used + 1;
    out.push(s);
  }
  return out;
}

/** 仿真后仍是我方行动？（pending 响应/turnHold 持闸/setup 队首/当前行动者，与 actorOf 同口径）。 */
function stillMyTurn(state: GameState, seat: PlayerIndex): boolean {
  if (state.phase === 'game-over') return false;
  const pending = state.pending;
  if (pending !== null) {
    if (pending.kind === 'charge') return pending.queue[0]?.player === seat;
    return pending.player === seat;
  }
  if (state.turnHold !== null) return state.turnHold === seat;
  if (state.phase === 'setup') return state.setupQueue[0] === seat;
  return state.currentPlayerIdx === seat;
}

function incomeOrderMainValue(state: GameState, seat: Parameters<typeof federationPvOf>[1], overrides: DeepPartial<Cfg> | undefined): number {
  const virtual = cloneState(state);
  virtual.pending = null;
  virtual.turnHold = null;
  virtual.currentPlayerIdx = seat;
  virtual.passedPlayers = virtual.passedPlayers.filter((player) => player !== seat);
  const ctx = evalCtx(virtual, seat, overrides);
  let best = 0;
  for (const action of enumerateActions(virtual, seat)) {
    if (action.type === 'free-conversion' || action.type === 'burn' || action.type === 'confirm-turn') continue;
    const staticScore = safeScore(ctx, action);
    if (!ctx.cfg.charge.incomeOrderRealMain) {
      best = Math.max(best, staticScore);
      continue;
    }
    try {
      const next = applyAction(virtual, action, { assumeLegal: true });
      best = Math.max(best, staticScore + ctx.cfg.lookahead.leafWeight * evaluateState(next, seat, overrides));
    } catch (error) {
      reportEvalError('income-simulation', seat, action, error);
      best = Math.max(best, staticScore);
    }
  }
  return best;
}

function bestSetupPairValue(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg> | undefined,
): number | null {
  const virtual = cloneState(state);
  virtual.setupQueue = [seat];
  virtual.setupStage = 'mines-2';
  const legal = enumerateActions(virtual, seat).filter((a) => a.type === 'place-initial-mine');
  if (legal.length === 0) return null;
  const ctx = evalCtx(virtual, seat, overrides);
  let best = -Infinity;
  for (const action of legal) {
    try {
      const next = applyAction(virtual, action, { assumeLegal: true });
      best = Math.max(best, safeScore(ctx, action) * ctx.cfg.lookahead.actionWeight +
        ctx.cfg.lookahead.leafWeight * evaluateState(next, seat, overrides));
    } catch (error) {
      reportEvalError('setup-pair', seat, action, error);
    }
  }
  return Number.isFinite(best) ? best : null;
}

/** 次动最佳静态分（stillMyTurn 时调用；无合法行动返回 null）。 */
function bestFollowUpScore(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg> | undefined,
): number | null {
  const legal = enumerateActions(state, seat);
  if (legal.length === 0) return null;
  const ctx = evalCtx(state, seat, overrides);
  let best = -Infinity;
  for (const a of legal) best = Math.max(best, safeScore(ctx, a));
  return best;
}

interface FollowUpApplyResult {
  score: number;
  state: GameState;
}

/** 后续行动也真实结算一次：最多取两个候选，避免退回深度搜索。 */
function bestFollowUpApply(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg> | undefined,
  leafWeight: number,
): FollowUpApplyResult | null {
  const legal = enumerateActions(state, seat);
  if (legal.length === 0) return null;
  const ctx = evalCtx(state, seat, overrides);
  const candidates = pruneCandidates(
    ctx,
    scoredActions(ctx, legal).filter((s) => !ctx.cfg.lookahead.resourceBridge.advancedOnly || grantsAdvancedTile(s.action)),
  ).slice(0, 2);
  let best: FollowUpApplyResult | null = null;
  let bestValue = -Infinity;
  for (const candidate of candidates) {
    try {
      const next = applyAction(state, candidate.action, { assumeLegal: true });
      const value = candidate.score + leafWeight * evaluateState(next, seat, overrides);
      if (value > bestValue) {
        bestValue = value;
        best = { score: candidate.score, state: next };
      }
    } catch (error) {
      reportEvalError('follow-up-simulation', seat, candidate.action, error);
      // 跳过无法仿真的后续行动。
    }
  }
  return best;
}

export interface LookaheadResult {
  action: Action;
  value: number;
  /** 决策轨迹用：静态分、是否走了仿真。 */
  staticScore: number;
  simulated: boolean;
}

const BRIDGE_MAIN_ACTIONS: ReadonlySet<Action['type']> = new Set([
  'build-mine', 'upgrade', 'research', 'form-federation', 'power-action', 'qic-action',
  'special-action', 'ship-action', 'explore-ship', 'start-gaia-project', 'inspect-artifact',
]);

function grantsAdvancedTile(action: Action): boolean {
  if (action.type === 'upgrade' || action.type === 'gain-tech-tile') return action.advTechTile !== undefined;
  if (action.type === 'ship-action' || action.type === 'qic-action') return action.payload?.advTechTile !== undefined;
  return false;
}

function bestResourceBridge(
  ctx: EvalCtx,
  scored: ScoredAction[],
  overrides: DeepPartial<Cfg> | undefined,
  baseline: LookaheadResult | null,
  plan?: (state: GameState, action: Action) => number,
): LookaheadResult | null {
  const cfg = ctx.cfg.lookahead.resourceBridge;
  const factionPiOnly = !cfg.enabled && cfg.factionPiOnly && ctx.me.buildings.pi === 0;
  if (
    (!cfg.enabled && !factionPiOnly) || (cfg.maxRound > 0 && ctx.state.round > cfg.maxRound) ||
    ctx.state.phase !== 'action' || ctx.state.pending !== null ||
    ctx.state.turnHold !== null || ctx.state.currentPlayerIdx !== ctx.seat ||
    (cfg.advancedOnly && unlockedAdvancedTileValue(ctx) === 0)
  ) return null;
  const scope = factionPiOnly ? 'development' : cfg.scope;
  const maxConversions = factionPiOnly ? 3 : cfg.maxConversions;
  const freeActions = scored
    .filter((s) => s.action.type === 'free-conversion' && (
      (!cfg.federationOnly || s.action.conversion === 'o-t' || s.action.conversion === 'xenos-o-t3') &&
      (!factionPiOnly || (
        FREE_CONVERSIONS[s.action.conversion].faction === ctx.me.faction &&
        FREE_CONVERSIONS[s.action.conversion].requiresPI === true
      ))
    ))
    .map((s) => ({ s, raw: rawFreeConversionValue(ctx, s.action as Extract<Action, { type: 'free-conversion' }>) }))
    .filter(({ raw }) => raw < 0 && raw >= -cfg.maxLoss)
    .sort((a, b) => b.raw - a.raw || a.s.index - b.s.index)
    .slice(0, cfg.freeCap);
  const previouslyLegal = new Set(
    scored.filter((s) => BRIDGE_MAIN_ACTIONS.has(s.action.type)).map((s) => stableStringify(s.action)),
  );
  let best: LookaheadResult | null = null;
  for (const { s: free, raw } of freeActions) {
    let freeState = ctx.state;
    let totalRaw = 0;
    for (let depth = 0; depth < maxConversions && totalRaw + raw >= -cfg.maxLoss; depth++) {
      try {
        freeState = applyAction(freeState, free.action, { assumeLegal: true });
      } catch (error) {
        reportEvalError('bridge-free-simulation', ctx.seat, free.action, error);
        break;
      }
      totalRaw += raw;
      if (!stillMyTurn(freeState, ctx.seat)) break;
      const nextCtx = evalCtx(freeState, ctx.seat, overrides);
      const candidates = pruneCandidates(
        nextCtx,
        scoredActions(nextCtx, enumerateActions(freeState, ctx.seat)).filter((s) =>
          BRIDGE_MAIN_ACTIONS.has(s.action.type) &&
          (!cfg.federationOnly || s.action.type === 'form-federation') &&
          (scope === 'all' || scope === 'academy' || s.action.type === 'build-mine' || s.action.type === 'upgrade' || s.action.type === 'form-federation') &&
          (scope !== 'academy' || (s.action.type === 'upgrade' && (s.action.to === 'ac1' || s.action.to === 'ac2'))) &&
          (!cfg.advancedOnly || grantsAdvancedTile(s.action)) &&
          !previouslyLegal.has(stableStringify(s.action))
        ),
      ).slice(0, cfg.mainCap);
      for (const candidate of candidates) {
        try {
          const next = applyAction(freeState, candidate.action, { assumeLegal: true });
          const la = ctx.cfg.lookahead;
          let value = (totalRaw + candidate.score) * la.actionWeight;
          if (la.actionPvTempo !== 0) value += expansionTempoValue(ctx, totalBuildingPv(ctx.state, ctx.seat), next);
          let terminal = next;
          if (stillMyTurn(next, ctx.seat)) {
            if (la.realFollowUp && next.pending?.kind === 'gain-tech-tile') {
              const follow = bestFollowUpApply(next, ctx.seat, overrides, ctx.cfg.lookahead.leafWeight);
              if (follow !== null) {
                value += la.alpha * Math.max(0, follow.score);
                terminal = follow.state;
              }
            } else if (la.alpha !== 0) {
              const follow = bestFollowUpScore(next, ctx.seat, overrides);
              if (follow !== null && follow > 0) value += la.alpha * follow;
            }
          }
          value += ctx.cfg.lookahead.leafWeight * evaluateState(terminal, ctx.seat, overrides);
          if (plan !== undefined) value += plan(next, candidate.action);
          if ((baseline === null || value > baseline.value) && (best === null || value > best.value)) {
            best = { action: free.action, value, staticScore: free.score, simulated: true };
          }
        } catch (error) {
          reportEvalError('bridge-simulation', ctx.seat, candidate.action, error);
          // 跳过无法结算的组合。
        }
      }
    }
  }
  return best;
}

const SHIP_QIC_UNLOCK_CACHE = new WeakMap<EvalCtx, number>();

export function shipQicUnlockValue(ctx: EvalCtx, action: Action): number {
  const mult = ctx.cfg.research.shipQicUnlockMult;
  if (
    mult === 0 || action.type !== 'research' || action.track !== 'int' || ctx.state.round > 3 ||
    ctx.state.phase !== 'action' || ctx.state.pending !== null || ctx.state.turnHold !== null ||
    ctx.state.passedPlayers.includes(ctx.seat)
  ) return 0;
  const cached = SHIP_QIC_UNLOCK_CACHE.get(ctx);
  if (cached !== undefined) return Math.max(0, cached * mult);
  const legal = enumerateActions(ctx.state, ctx.seat);
  const existing = new Set(legal.flatMap((candidate) =>
    candidate.type === 'ship-action' && (SHIP_ACTIONS[candidate.action].cost.qic ?? 0) > 0 ? [candidate.action] : [],
  ));
  const alternatives = scoredActions(ctx, legal.filter((candidate) =>
    candidate.type !== 'research' || candidate.track !== 'int',
  ), false);
  if (alternatives.length === 0) return 0;
  const alternative = chooseWithLookahead(ctx, alternatives, ctx.cfg).value;
  let next: GameState;
  try {
    next = applyAction(ctx.state, action, { assumeLegal: true });
  } catch {
    return 0;
  }
  if (next.pending !== null) return 0;
  next.turnHold = null;
  next.currentPlayerIdx = ctx.seat;
  next.passedPlayers = next.passedPlayers.filter((player) => player !== ctx.seat);
  const nextCtx = evalCtx(next, ctx.seat, ctx.cfg);
  const beforeQic = ctx.me.resources.qic;
  const afterQic = next.players[ctx.seat]!.resources.qic;
  const groups = new Map<string, Action[]>();
  for (const candidate of enumerateActions(next, ctx.seat)) {
    if (candidate.type !== 'ship-action' || (SHIP_ACTIONS[candidate.action].cost.qic ?? 0) === 0 || existing.has(candidate.action)) continue;
    const group = groups.get(candidate.action) ?? [];
    group.push(candidate);
    groups.set(candidate.action, group);
  }
  let best = -Infinity;
  for (const [id, candidates] of groups) {
    const cost = SHIP_ACTIONS[id as keyof typeof SHIP_ACTIONS].cost.qic ?? 0;
    const progress = (Math.min(cost, afterQic) - Math.min(cost, beforeQic)) / cost;
    if (progress <= 0) continue;
    const scored = scoredActions(nextCtx, candidates, false);
    const value = chooseWithLookahead(nextCtx, scored, ctx.cfg).value;
    best = Math.max(best, (value - alternative) * progress);
  }
  SHIP_QIC_UNLOCK_CACHE.set(ctx, best);
  return Math.max(0, best * mult);
}

const INT_TECH_CHAIN_CACHE = new WeakMap<EvalCtx, number>();

export function intTechChainValue(ctx: EvalCtx, action: Action): number {
  const mult = ctx.cfg.research.intTechChainMult;
  if (
    mult === 0 || action.type !== 'research' || action.track !== 'int' || ctx.state.round > 3 ||
    ctx.state.pending !== null || ctx.state.turnHold !== null ||
    !ctx.me.exploredShips.includes('rebellion') || ctx.state.passedPlayers.includes(ctx.seat)
  ) return 0;
  const qicGain = RESEARCH_TRACKS.int.levels[ctx.me.research.int]?.once?.qic ?? 0;
  const progress = (Math.min(3, ctx.me.resources.qic + qicGain) - Math.min(3, ctx.me.resources.qic)) / 3;
  if (progress <= 0) return 0;
  const cached = INT_TECH_CHAIN_CACHE.get(ctx);
  if (cached !== undefined) return cached * progress;
  const projected = cloneState(ctx.state);
  projected.pending = null;
  projected.turnHold = null;
  projected.currentPlayerIdx = ctx.seat;
  projected.passedPlayers = projected.passedPlayers.filter((player) => player !== ctx.seat);
  projected.board.shipActionsUsed = [];
  projected.players[ctx.seat]!.resources.qic = 3;
  const projectedCtx = evalCtx(projected, ctx.seat, ctx.cfg);
  const techCandidates = scoredActions(projectedCtx, enumerateActions(projected, ctx.seat).filter((candidate) =>
    candidate.type === 'ship-action' && candidate.action === 'ship-tech-tile' && candidate.payload?.track !== 'int',
  ), false);
  const bestTech = techCandidates.length === 0 ? 0 : chooseWithLookahead(projectedCtx, techCandidates, ctx.cfg).value;
  const alternatives = scoredActions(ctx, enumerateActions(ctx.state, ctx.seat).filter((candidate) =>
    candidate.type !== 'research' || candidate.track !== 'int',
  ), false);
  const bestAlternative = alternatives.length === 0 ? 0 : chooseWithLookahead(ctx, alternatives, ctx.cfg).value;
  const value = Math.max(0, bestTech - bestAlternative) * mult;
  INT_TECH_CHAIN_CACHE.set(ctx, value);
  return value * progress;
}

/**
 * 伊维茨可从新空间站起航。以同一个矿点比较直接建矿和先放站的总 QIC，
 * 星球居住费在两条路径中相同。若原定 Pass，仅使用不花 QIC 的站位。
 */
export function ivitsStationBeforeMineOrPass(
  ctx: EvalCtx, legal: Action[], selected: Action, overrides?: DeepPartial<Cfg>,
): LookaheadResult | null {
  if (!ctx.state.config.lostFleet || ctx.me.faction !== 'ivits' || ctx.state.phase !== 'action' ||
      ctx.state.pending !== null || ctx.state.turnHold !== null ||
      (selected.type !== 'build-mine' && selected.type !== 'pass')) return null;
  const stations = legal.filter((action): action is Extract<Action, { type: 'special-action' }> =>
    action.type === 'special-action' && action.action === 'ivits-sp');
  if (stations.length === 0) return null;
  if (selected.type === 'pass') {
    const free = stations.filter(action =>
      action.payload?.hex !== undefined && rangeQicCost(ctx, action.payload.hex) === 0);
    return free.length ? chooseWithLookahead(ctx, scoredActions(ctx, free), overrides) : null;
  }
  const direct = computeMineTarget(ctx.state, ctx.seat, selected.hex);
  if (!direct || direct.qic === 0) return null;
  let bestSaving = 0;
  const candidates: Action[] = [];
  for (const action of stations) {
    const hex = action.payload?.hex;
    if (hex === undefined) continue;
    // 只需从新站报价。比直接建矿更贵的路径不会产生净节省。
    const via = computeMineTarget(ctx.state, ctx.seat, selected.hex, undefined, [hex]);
    if (!via) continue;
    const saving = direct.qic - via.qic - rangeQicCost(ctx, hex);
    if (saving <= 0 || saving < bestSaving) continue;
    if (saving > bestSaving) {
      bestSaving = saving;
      candidates.length = 0;
    }
    candidates.push(action);
  }
  return candidates.length ? chooseWithLookahead(ctx, scoredActions(ctx, candidates), overrides) : null;
}

/** 提前花知识升轨；按当前要选的推进片估算下次收入。 */
export function researchBeforeOverflow(
  ctx: EvalCtx, legal: Action[], selected: Action, overrides?: DeepPartial<Cfg>,
): LookaheadResult | null {
  if (!ctx.state.config.lostFleet || selected.type !== 'pass' || selected.booster === null || ctx.state.round >= 6 ||
      ctx.state.phase !== 'action' || ctx.state.pending !== null || ctx.state.turnHold !== null ||
      ctx.me.resources.knowledge < 4) return null;
  const knowledge = totalIncome(ctx.state, { ...ctx.me, booster: selected.booster }).knowledge ?? 0;
  if (ctx.me.resources.knowledge + knowledge <= MAX_KNOWLEDGE) return null;
  const options = legal.filter(action => action.type === 'research');
  return options.length ? chooseWithLookahead(ctx, scoredActions(ctx, options), overrides) : null;
}

/** 原定 Pass 时，只使用能立刻增加库存或移动魔力的个人资源行动。 */
export function collectBeforePass(
  ctx: EvalCtx, legal: Action[], selected: Action, overrides?: DeepPartial<Cfg>,
): LookaheadResult | null {
  if (selected.type !== 'pass' || !ctx.state.config.lostFleet || ctx.state.phase !== 'action' ||
      ctx.state.pending !== null || ctx.state.turnHold !== null) return null;
  const options = legal.filter(action => {
    if (action.type !== 'special-action') return false;
    switch (action.action) {
      case 'ac2':
      case 'advtech3':
      case 'advtech11':
      case 'advtech13':
      case 'tech9': {
        const after = applyAction(ctx.state, action, { assumeLegal: true }).players[ctx.seat]!;
        const { resources, power } = ctx.me;
        return after.resources.credits > resources.credits || after.resources.ore > resources.ore ||
          after.resources.knowledge > resources.knowledge || after.resources.qic > resources.qic ||
          after.power.bowl1 !== power.bowl1 || after.power.bowl2 !== power.bowl2 ||
          after.power.brainstone !== power.brainstone;
      }
      default:
        return false;
    }
  });
  return options.length ? chooseWithLookahead(ctx, scoredActions(ctx, options), overrides) : null;
}

/** 本来要组联邦时，检查先建矿或升级能否用更少卫星取得同一枚标记。 */
export function buildBeforeFederation(ctx: EvalCtx, legal: Action[], selected: Action): LookaheadResult | null {
  if (!ctx.state.config.lostFleet || ctx.state.round > 4 || selected.type !== 'form-federation' ||
      selected.satellites.length === 0) return null;
  const builds = legal.filter(action => action.type === 'build-mine' || action.type === 'upgrade');
  const quote = federationQuoteFor(ctx.state);
  const cheaper: ScoredAction[] = [];
  for (const candidate of pruneCandidates(ctx, scoredActions(ctx, builds))) {
    try {
      const next = applyAction(ctx.state, candidate.action, { assumeLegal: true });
      const option = quote(next, ctx.seat);
      if (option !== null && option.satellites < selected.satellites.length && option.tokens.includes(selected.token)) {
        cheaper.push(candidate);
      }
    } catch (error) {
      reportEvalError('build-before-federation', ctx.seat, candidate.action, error);
    }
  }
  return cheaper.length === 0 ? null : chooseWithLookahead(ctx, cheaper, ctx.cfg);
}

export function lookaheadActionWeight(ctx: EvalCtx, action: Action): number {
  return action.type === 'upgrade' && action.techTile !== undefined && action.advTechTile === undefined && action.research !== null
    ? ctx.cfg.lookahead.techResearchActionWeight : ctx.cfg.lookahead.actionWeight;
}

/**
 * 前瞻主循环：对剪枝后的候选逐一仿真求值，取 value 最大者。
 * 全部候选仿真都失败时退回静态 Top-1（scored[0]，调用方保证非空）。
 */
export function chooseWithLookahead(
  ctx: EvalCtx,
  scored: ScoredAction[],
  overrides?: DeepPartial<Cfg>,
  plan?: (state: GameState, action: Action) => number,
): LookaheadResult {
  const candidates = pruneCandidates(ctx, scored);
  const la = ctx.cfg.lookahead;
  const closingWeight = ctx.cfg.leaf.endgameActionWeight;
  if (ctx.state.round >= ctx.cfg.leaf.endgameFromRound && closingWeight !== null) {
    let best: LookaheadResult | null = null;
    for (const c of candidates) {
      try {
        const next = applyAction(ctx.state, c.action, { assumeLegal: true });
        const tempo = c.action.type === 'pass' ? 0 : c.score;
        let value = closingValue(
          next, ctx.seat, ctx.state, ctx.cfg.leaf.endgameResearchBudget, ctx.cfg.leaf.endgamePrivateActions,
          ctx.cfg.leaf.endgameFutureMult, ctx.cfg.leaf.endgameOreSatelliteMult,
        ) + closingWeight * tempo;
        if (la.closingResourceChainMult > 0 && (c.action.type === 'power-action' || c.action.type === 'ship-action')) {
          const follow = bestClosingResourceBuildFollowUp(ctx, c.action, next, overrides);
          if (follow !== null && follow.value > value) value = follow.value;
        }
        if (best === null || value > best.value) {
          best = { action: c.action, value, staticScore: c.score, simulated: true };
        }
      } catch (error) {
        reportEvalError('cash-out', ctx.seat, c.action, error);
      }
    }
    if (best !== null) return best;
  }
  const rootPv = la.actionPvTempo === 0 ? 0 : totalBuildingPv(ctx.state, ctx.seat);
  let best: LookaheadResult | null = null;
  for (const c of candidates) {
    let value = c.score * lookaheadActionWeight(ctx, c.action);
    let simulated = false;
    try {
      const s1 = applyAction(ctx.state, c.action, { assumeLegal: true });
      simulated = true;
      if (la.actionPvTempo !== 0) value += expansionTempoValue(ctx, rootPv, s1);
      if (c.action.type === 'income-order' && ctx.cfg.charge.incomeOrderMainMult !== 0) {
        value += incomeOrderMainValue(s1, ctx.seat, overrides) * ctx.cfg.charge.incomeOrderMainMult;
      }
      let chained = false;
      const resourceMine = c.action.type === 'power-action' && c.action.action === 'power3'
        ? bestResourceMineFollowUp(ctx, c.action, s1, overrides)
        : null;
      if (resourceMine !== null && resourceMine.value > value) {
        value = resourceMine.value;
        if (la.actionPvTempo !== 0) value += expansionTempoValue(ctx, rootPv, resourceMine.state);
        if (plan !== undefined) value += plan(s1, c.action);
        chained = true;
      }
      const resourceResearch = c.action.type === 'power-action' && (c.action.action === 'power1' || c.action.action === 'power5') && !chained
        ? bestResourceResearchFollowUp(ctx, c.action, s1, overrides)
        : null;
      if (resourceResearch !== null) {
        value = resourceResearch.value;
        if (la.actionPvTempo !== 0) value += expansionTempoValue(ctx, rootPv, resourceResearch.state);
        if (plan !== undefined) value += plan(s1, c.action);
        chained = true;
      }
      const resourceFederation = c.action.type === 'power-action' && c.action.action === 'power7' && !chained
        ? bestResourceFederationFollowUp(ctx, c.action, s1, overrides)
        : null;
      if (resourceFederation !== null) {
        value = resourceFederation.value;
        if (la.actionPvTempo !== 0) value += expansionTempoValue(ctx, rootPv, resourceFederation.state);
        if (plan !== undefined) value += plan(s1, c.action);
        chained = true;
      }
      const resourceUpgrade = c.action.type === 'power-action' || c.action.type === 'ship-action'
        ? bestResourceUpgradeFollowUp(ctx, c.action, s1, overrides)
        : null;
      if (resourceUpgrade !== null && resourceUpgrade.value > value) {
        value = resourceUpgrade.value;
        if (la.actionPvTempo !== 0) value += expansionTempoValue(ctx, rootPv, resourceUpgrade.state);
        if (plan !== undefined) value += plan(s1, c.action);
        chained = true;
      }
      const shipGainTech = c.action.type === 'ship-action' && !chained
        ? bestShipGainTechFollowUp(ctx, c.action, s1, overrides)
        : null;
      if (shipGainTech !== null && shipGainTech.value > value) {
        value = shipGainTech.value;
        if (la.actionPvTempo !== 0) value += expansionTempoValue(ctx, rootPv, shipGainTech.state);
        if (plan !== undefined) value += plan(s1, c.action);
        chained = true;
      }
      const shipDevelopment = c.action.type === 'explore-ship' && !chained
        ? bestShipDevelopmentFollowUp(ctx, c.action, s1, overrides)
        : null;
      if (shipDevelopment !== null) {
        value = shipDevelopment.value;
        if (la.actionPvTempo !== 0) value += expansionTempoValue(ctx, rootPv, shipDevelopment.state);
        if (plan !== undefined) value += plan(s1, c.action);
        chained = true;
      }
      const mineFollowUp = c.action.type === 'build-mine' && !chained
        ? bestMineFollowUp(ctx, c.action, s1, overrides)
        : null;
      if (mineFollowUp !== null) {
        value = mineFollowUp.value;
        if (la.actionPvTempo !== 0) value += expansionTempoValue(ctx, rootPv, mineFollowUp.state);
        if (plan !== undefined) value += plan(s1, c.action);
        chained = true;
      }
      const upgradeOrder = c.action.type === 'upgrade' && !chained
        ? bestUpgradeOrderFollowUp(ctx, c.action, s1, overrides)
        : null;
      if (upgradeOrder !== null) {
        value = upgradeOrder.value;
        if (la.actionPvTempo !== 0) value += expansionTempoValue(ctx, rootPv, upgradeOrder.state);
        if (plan !== undefined) value += plan(s1, c.action);
        chained = true;
      }
      const mineLabChain = la.mineLabChain && ctx.state.round === 1 && c.action.type === 'build-mine' && !chained;
      if ((la.upgradeChain && c.action.type === 'upgrade' && c.action.to === 'ts') || mineLabChain) {
        const continuations = upgradeContinuations(ctx, c.action, s1).filter(
          (continuation) => continuation.action.type === 'upgrade' && continuation.action.to === 'lab' &&
            (continuation.state.pending === null || (mineLabChain && continuation.state.pending.kind === 'charge')),
        );
        const first = continuations[0];
        if (first !== undefined) {
          const continuationCtx = evalCtx(first.before, ctx.seat, overrides);
          const scored = scoredActions(continuationCtx, continuations.map((continuation) => continuation.action));
          let bestChain = -Infinity;
          for (const candidate of scored.slice(0, 2)) {
            const continuation = continuations.find((item) => item.action === candidate.action)!;
            let chainValue = c.score * la.actionWeight + la.alpha * Math.max(0, candidate.score);
            if (la.actionPvTempo !== 0) chainValue += expansionTempoValue(ctx, rootPv, s1);
            chainValue += ctx.cfg.lookahead.leafWeight * evaluateState(continuation.state, ctx.seat, overrides);
            if (plan !== undefined) chainValue += plan(s1, c.action);
            bestChain = Math.max(bestChain, chainValue);
          }
          if (bestChain !== -Infinity) {
            value = bestChain;
            chained = true;
          }
        }
      }
      let terminal = s1;
      if (
        la.setupPairFollowUp > 0 && ctx.state.phase === 'setup' && ctx.state.setupStage === 'mines-1' &&
        c.action.type === 'place-initial-mine' && ctx.me.buildings.mine === 8
      ) {
        const pair = bestSetupPairValue(s1, ctx.seat, overrides);
        if (pair !== null) value += la.setupPairFollowUp * (pair - ctx.cfg.lookahead.leafWeight * evaluateState(s1, ctx.seat, overrides));
      }
      if (!chained && stillMyTurn(s1, ctx.seat)) {
        if (la.freeMineFollowUp && s1.pending?.kind === 'free-mine') {
          const follow = bestFollowUpApply(s1, ctx.seat, overrides, ctx.cfg.lookahead.leafWeight);
          if (follow !== null) terminal = follow.state;
        } else if (la.realFollowUp && s1.pending?.kind === 'gain-tech-tile') {
          const follow = bestFollowUpApply(s1, ctx.seat, overrides, ctx.cfg.lookahead.leafWeight);
          if (follow !== null) {
            value += la.alpha * Math.max(0, follow.score);
            terminal = follow.state;
          }
        } else if (la.alpha !== 0) {
          const follow = bestFollowUpScore(s1, ctx.seat, overrides);
          if (follow !== null && follow > 0) value += la.alpha * follow;
        }
      }
      if (!chained) value += ctx.cfg.lookahead.leafWeight * evaluateState(terminal, ctx.seat, overrides);
      if (plan !== undefined && !chained) value += plan(s1, c.action);
    } catch (error) {
      reportEvalError('simulation', ctx.seat, c.action, error);
      // 仿真失败：退回静态分（不含叶估值，候选间仍可比——都退回时退化为静态排序）。
    }
    if (best === null || value > best.value) {
      best = { action: c.action, value, staticScore: c.score, simulated };
    }
  }
  for (const candidate of scored) {
    if (candidate.action.type !== 'free-conversion' || candidate.action.conversion !== 'pw4-q') continue;
    const bridged = qicTechBridgeValue(ctx, candidate.action, overrides);
    if (bridged !== null && (best === null || bridged.value > best.value)) {
      best = { ...bridged, simulated: true };
    }
  }
  const bridged = bestResourceBridge(ctx, scored, overrides, best, plan);
  if (bridged !== null) return bridged;
  const fallback = scored[0]!;
  return best ?? { action: fallback.action, value: fallback.score, staticScore: fallback.score, simulated: false };
}
