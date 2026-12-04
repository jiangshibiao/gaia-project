/**
 * 前中期轮末推进（Round-End Rollout）：
 * - 只对现有剪枝后的前 rootCap 个根候选评估，不扩大通用 topK；
 * - 对手版面冻结（不假设对手立刻 Pass，也不展开对手分支），己方主行动后清闸回到自己；
 * - rollout 内每步仅用静态分预筛 branch 个候选，统一用去重后的轮首估值 H 选步与计分；
 * - 一次性/收入科技片不在 H 中重复计价，Pass 高级片按剩余轮次计，收入与库存各计一次。
 */
import {
  ADV_TECH_TILES,
  FEDERATION_TOKENS,
  FINAL_RANK_VP,
  FINAL_SCORING,
  TECH_TILES,
  applyAction,
  applyGain,
  countUnits,
  createFederationQuote,
  enumerateActions,
  enumeratePass,
  finalCounts,
  gainPowerTokensToBowl3,
  moveGaiaPowerToBowl,
  rangeOf,
  spendablePower,
  stableStringify,
  type Action,
  type GameState,
  type PlayerIndex,
} from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { evalCtx, type EvalCtx } from './context.js';
import { closingValue } from './endgame.js';
import { federationPowerThreshold } from './federation-connectivity.js';
import { chooseWithLookahead, domainOf, pruneCandidates, scoredActions, type LookaheadResult, type ScoredAction } from './lookahead.js';
import { advancedTileOpportunity } from './position.js';
import { ownComponents, scoreAction } from './score.js';
import {
  advTechTileValue,
  creditStockValue,
  gainValue,
  shipUnlockValue,
  techTileValue,
  totalIncome,
} from './values.js';

type RolloutCfg = Cfg['lookahead']['roundRollout'];
type FedQuote = ReturnType<typeof createFederationQuote>;

function isMainOrPass(action: Action): boolean {
  switch (action.type) {
    case 'free-conversion':
    case 'burn':
    case 'confirm-turn':
    case 'charge':
    case 'decline-charge':
    case 'brainstone-charge':
    case 'income-order':
      return false;
    default:
      return true;
  }
}

/** 结算主行动后的本人 pending（拿板/免费矿/脑石/本人蹭能），拒绝对手蹭能，回到本人主决策点。 */
function settleAfterMain(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg>,
): GameState | null {
  let s = state;
  const rootRound = state.round;
  for (let guard = 0; guard < 12; guard++) {
    if (s.phase !== 'action' || s.round !== rootRound) return null;
    const pending = s.pending;
    if (pending === null) {
      s.turnHold = null;
      s.currentPlayerIdx = seat;
      return s;
    }
    if (pending.kind === 'charge') {
      const offer = pending.queue[0];
      if (offer === undefined) {
        s.pending = null;
        continue;
      }
      if (offer.player !== seat) {
        s = applyAction(s, { type: 'decline-charge' }, { assumeLegal: true });
        continue;
      }
    } else if (pending.player !== seat) {
      return null;
    }
    const legal = enumerateActions(s, seat);
    if (legal.length === 0) return null;
    const best = scoredActions(evalCtx(s, seat, overrides), legal)[0]!.action;
    s = applyAction(s, best, { assumeLegal: true });
  }
  return null;
}

/** 本人是最后一位未 Pass 者、Pass 触发整轮结算时，结清轮首待决。 */
function settleRealRoundStart(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg>,
): GameState {
  let s = state;
  for (let guard = 0; guard < 16 && s.phase === 'action'; guard++) {
    const pending = s.pending;
    if (pending === null) break;
    const owner = pending.kind === 'charge' ? pending.queue[0]?.player : pending.player;
    if (owner === undefined) break;
    if (pending.kind === 'charge' && owner !== seat) {
      s = applyAction(s, { type: 'decline-charge' }, { assumeLegal: true });
      continue;
    }
    const legal = enumerateActions(s, owner);
    if (legal.length === 0) break;
    const action = owner === seat
      ? scoredActions(evalCtx(s, seat, overrides), legal)[0]!.action
      : legal[0]!;
    s = applyAction(s, action, { assumeLegal: true });
  }
  if (s.phase === 'action') {
    s.turnHold = null;
    s.currentPlayerIdx = seat;
  }
  return s;
}

/** 其他对手尚未 Pass 时，只为本人预结下一轮收入、盖亚转化与行动格刷新（同 closingValue 口径）。 */
function projectMyNextRound(state: GameState, seat: PlayerIndex): GameState {
  if (state.round >= 6 || state.phase === 'game-over') return state;
  const p = state.players[seat]!;
  const player = {
    ...p,
    specialUsed: [],
    roundAbilityUsed: [],
    resources: { ...p.resources },
    power: { ...p.power },
    powerStats: { ...p.powerStats },
    gaiaformers: { ...p.gaiaformers },
  };
  const map = { ...state.map };
  for (const proj of state.gaiaProjectsInProgress) {
    const cell = map[proj.hex];
    if (cell !== undefined && cell.planet === 'transdim' && cell.building === undefined) {
      map[proj.hex] = { ...cell, planet: 'gaia', gaiaformerOf: proj.player };
    }
  }
  const projected: GameState = {
    ...state,
    map,
    round: state.round + 1,
    pending: null,
    turnHold: null,
    incomeQueue: [],
    gaiaProjectsInProgress: [],
    currentPlayerIdx: seat,
    players: [...state.players],
    board: { ...state.board, shipActionsUsed: [], boardActionsUsed: [] },
  };
  projected.players[seat] = player;
  applyGain(projected, seat, totalIncome(projected, player));
  gainPowerTokensToBowl3(player, 2 * player.artifacts.filter(a => a.id === 'art-pwt').length);
  moveGaiaPowerToBowl(player, player.faction === 'terrans' ? 'bowl2' : 'bowl1');
  player.gaiaformers.available += player.gaiaformers.inGaia;
  player.gaiaformers.inGaia = 0;
  return projected;
}

function finalRankExpectation(state: GameState, seat: PlayerIndex): number {
  const defs = state.board.finalScoring.map(id => FINAL_SCORING[id]);
  const allCounts = finalCounts(state, defs.map(d => d.condition));
  let total = 0;
  for (let t = 0; t < defs.length; t++) {
    const def = defs[t]!;
    const counts = allCounts.map(row => row[t]!);
    const field = state.config.playerCount <= 2 && def.neutralValue !== null ? [...counts, def.neutralValue] : counts;
    const mine = counts[seat]!;
    if (mine === 0) continue;
    const better = field.filter(n => n > mine).length;
    const ties = field.filter(n => n === mine).length;
    const slice = FINAL_RANK_VP.slice(better, better + ties);
    total += slice.reduce((s, n) => s + n, 0) / Math.max(1, slice.length);
  }
  return total;
}

/** 无双重计价的轮首估值 H。 */
export function roundHorizonValue(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg>,
  cfg: RolloutCfg,
  quote: FedQuote,
): number {
  const p = state.players[seat]!;
  if (state.phase === 'game-over') return p.vp;
  if (state.round >= 6) {
    const leaf = evalCtx(state, seat, overrides).cfg.leaf;
    return closingValue(state, seat, state, true, true, leaf.endgameFutureMult, leaf.endgameOreSatelliteMult);
  }
  const ctx = evalCtx(state, seat, overrides);
  const R = ctx.cfg.resources;
  let v = p.vp + finalRankExpectation(state, seat);
  for (const lvl of Object.values(p.research)) {
    v += Math.max(0, lvl - 2) * 4;
    if (cfg.researchCommitMult !== 0 && lvl >= 2) {
      v += (Math.min(lvl, 4) - 1) * ctx.cfg.research.levelCommit * cfg.researchCommitMult;
    }
  }

  const artPw = p.artifacts.filter(a => a.id === 'art-pwt').length * 2;
  v += (gainValue(ctx, totalIncome(state, p)) + artPw * (R.powerToken + R.spendPower) * 0.5) *
    ctx.roundsLeft * cfg.incomeMult;

  const stock =
    p.resources.ore * R.ore +
    creditStockValue(ctx) +
    p.resources.knowledge * R.knowledge +
    p.resources.qic * R.qic +
    (p.power.bowl1 + p.power.bowl2 + p.power.gaia) * R.powerToken +
    spendablePower(p) * Math.max(R.spendPower, R.powerToken);
  v += stock * cfg.stockMult;

  const held = p.federationTokens.filter(t => t.id !== 'gleens' && t.fromTerraformingL5 !== true).length;
  const need = Math.max(0, ctx.cfg.federation.targetCount - 1 - held);
  if (need > 0) {
    const option = quote(state, seat);
    if (option !== null) {
      const hasGreen = p.federationTokens.some(t => !t.flipped && FEDERATION_TOKENS[t.id].flippable);
      let bestToken = 0;
      for (const id of option.tokens) {
        const def = FEDERATION_TOKENS[id];
        const green = def.flippable && !hasGreen ? 5 : 0;
        const other = def.other !== undefined ? gainValue(ctx, def.other) * 0.6 : 0;
        bestToken = Math.max(bestToken, def.vp + other + green);
      }
      const satCost = p.faction === 'ivits'
        ? option.satellites * R.qic
        : option.satellites * (R.powerToken + 1);
      v += (bestToken - satCost) * 0.85;
    }
    const comps = ownComponents(state, seat, { excludeFedAdjacent: true });
    const threshold = federationPowerThreshold(state, seat);
    const pvs = [...comps.pvs].sort((a, b) => b - a);
    if (pvs[0] !== undefined) v += Math.min(1, pvs[0] / threshold) * 10;
    if (need >= 2 && pvs[1] !== undefined) v += Math.min(1, pvs[1] / threshold) * 5;
  }

  const covered = new Set(p.advTechTiles.map(t => t.covers));
  for (const id of p.techTiles) {
    if (covered.has(id)) continue;
    const kind = TECH_TILES[id].effect.kind;
    if (kind === 'special' || kind === 'passive' || kind === 'trigger') {
      v += techTileValue(ctx, id) * 0.5;
    }
  }
  for (const tile of p.advTechTiles) {
    const e = ADV_TECH_TILES[tile.id].effect;
    if (e.kind === 'pass' && e.per !== undefined && e.perGain !== undefined) {
      v += countUnits(state, seat, e.per) * gainValue(ctx, e.perGain) * (ctx.roundsLeft + 1) * 0.8;
    } else if (e.kind === 'special' || e.kind === 'trigger' || e.kind === 'passive') {
      v += advTechTileValue(ctx, tile.id) * 0.6;
    }
  }
  for (const ship of p.exploredShips) v += shipUnlockValue(ctx, ship) * cfg.shipMult;
  v += advancedTileOpportunity(ctx) * 0.5;

  const terraLvl = p.research.terra;
  const terraCost = terraLvl >= 3 ? 1 : terraLvl === 2 ? 2 : 3;
  v += ((rangeOf(p) - 1) * 4 + (3 - terraCost) * 5) * Math.min(1, ctx.roundsLeft / 3);
  if (cfg.mineAssetMult > 0) {
    v += countUnits(state, seat, 'mine') * ctx.cfg.mine.base * cfg.mineAssetMult * Math.min(1, ctx.roundsLeft / 3);
  }
  return v;
}

function finishRound(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg>,
  cfg: RolloutCfg,
  quote: FedQuote,
): number {
  const rootRound = state.round;
  const canAct = state.phase === 'action' && state.pending === null && state.turnHold === null &&
    state.currentPlayerIdx === seat && !state.passedPlayers.includes(seat);
  const passActions = canAct ? enumeratePass(state, seat) : [];
  if (passActions.length === 0) {
    return roundHorizonValue(projectMyNextRound(state, seat), seat, overrides, cfg, quote);
  }
  const ctx = evalCtx(state, seat, overrides);
  const bestPass = scoredActions(ctx, passActions)[0]!.action;
  const after = applyAction(state, bestPass, { assumeLegal: true });
  const terminal = after.round > rootRound || after.phase === 'game-over'
    ? settleRealRoundStart(after, seat, overrides)
    : projectMyNextRound(after, seat);
  return roundHorizonValue(terminal, seat, overrides, cfg, quote);
}

function rolloutFrom(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg>,
  cfg: RolloutCfg,
  quote: FedQuote,
  stepsLeft: number,
): number {
  if (stepsLeft <= 0) return finishRound(state, seat, overrides, cfg, quote);
  const legal = enumerateActions(state, seat).filter(isMainOrPass);
  if (legal.length === 0) return finishRound(state, seat, overrides, cfg, quote);
  const ctx = evalCtx(state, seat, overrides);
  const top = pruneCandidates(ctx, scoredActions(ctx, legal)).slice(0, cfg.branch);
  const pass = legal.find(a => a.type === 'pass');
  if (pass !== undefined && !top.some(c => c.action.type === 'pass')) {
    top.push({ action: pass, index: -1, score: scoreAction(ctx, pass) });
  }
  let best = -Infinity;
  for (const c of top) {
    if (c.action.type === 'pass') {
      best = Math.max(best, finishRound(state, seat, overrides, cfg, quote));
      continue;
    }
    let next: GameState | null = null;
    try {
      next = settleAfterMain(applyAction(state, c.action, { assumeLegal: true }), seat, overrides);
    } catch {
      continue;
    }
    if (next === null) continue;
    best = Math.max(best, rolloutFrom(next, seat, overrides, cfg, quote, stepsLeft - 1));
  }
  return Number.isFinite(best) ? best : finishRound(state, seat, overrides, cfg, quote);
}

/** 在现有单步前瞻结果之上做轮末推进复核；默认关闭时直接返回原结果。 */
export function reevaluateWithRoundRollout(
  ctx: EvalCtx,
  scored: ScoredAction[],
  current: LookaheadResult,
  overrides: DeepPartial<Cfg>,
): LookaheadResult {
  const cfg = ctx.cfg.lookahead.roundRollout;
  const { state, seat } = ctx;
  if (
    !cfg.enabled || state.phase !== 'action' || state.pending !== null || state.turnHold !== null ||
    state.round < cfg.minRound || state.round > cfg.maxRound ||
    state.currentPlayerIdx !== seat || state.passedPlayers.includes(seat) ||
    current.action.type === 'free-conversion' || current.action.type === 'burn' || current.action.type === 'confirm-turn'
  ) return current;

  const pruned = pruneCandidates(ctx, scored).filter(c => isMainOrPass(c.action));
  const roots: ScoredAction[] = [];
  const seen = new Set<string>();
  const pushRoot = (c: ScoredAction | undefined) => {
    if (c === undefined) return;
    const key = stableStringify(c.action);
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(c);
    }
  };
  pushRoot(scored.find(c => stableStringify(c.action) === stableStringify(current.action)));
  for (const c of pruned) {
    if (roots.length >= cfg.rootCap) break;
    pushRoot(c);
  }
  if (cfg.diverseRoots) {
    const coveredDomains = new Set(roots.map(c => domainOf(c.action)));
    for (const c of pruned) {
      const domain = domainOf(c.action);
      if (coveredDomains.has(domain)) continue;
      coveredDomains.add(domain);
      pushRoot(c);
    }
  }

  const quote = createFederationQuote();
  const currentKey = stableStringify(current.action);
  let best = current;
  let bestRollout = -Infinity;
  let currentRollout = -Infinity;
  for (const root of roots) {
    const key = stableStringify(root.action);
    const normal = key === currentKey
      ? current.value
      : chooseWithLookahead(ctx, [root], overrides).value;
    const lossLimit = state.round >= 5 ? cfg.closingMaxLoss : cfg.maxLoss;
    if (normal < current.value - lossLimit) continue;
    let rolloutValue: number;
    if (root.action.type === 'pass') {
      rolloutValue = finishRound(state, seat, overrides, cfg, quote);
    } else {
      let next: GameState | null = null;
      try {
        next = settleAfterMain(applyAction(state, root.action, { assumeLegal: true }), seat, overrides);
      } catch {
        continue;
      }
      if (next === null) continue;
      rolloutValue = rolloutFrom(next, seat, overrides, cfg, quote, cfg.depth);
    }
    if (key === currentKey) currentRollout = rolloutValue;
    if (rolloutValue > bestRollout) {
      bestRollout = rolloutValue;
      best = { action: root.action, value: normal, staticScore: root.score, simulated: true };
    }
  }
  return bestRollout >= currentRollout + cfg.margin ? best : current;
}
