/**
 * 局面叶估值（lookahead 终端）：估算"从该局面走到终局的期望 VP"。
 *
 * 组成（全部 VP 等值）：已入账 vp + 库存资源×阶段权重 + 总收入 NPV +
 * 研究轨里程碑 + 持有片折算 + 联邦重结算期望 + 当前自己的可接受充能邀约 + 终局零和位次期望 +
 * 飞船/研究能力/高级片资格/经济建筑等发展价值。
 *
 * 注意：库存/收入/里程碑与行动评分存在口径重叠——刻意保留："富"叶估值
 * 显著优于去重版（候选间比较需要的是位置好坏的完整排序，而非增量归因；
 * leafWeight 1.2 时去重版 −9 分）。重叠不是 bug，是特性。
 */
import {
  BOOSTERS,
  FACTIONS,
  FINAL_RANK_VP,
  FINAL_SCORING,
  TECH_TILES,
  ADV_TECH_TILES,
  FEDERATION_TOKENS,
  FREE_CONVERSIONS,
  applyAction,
  cloneState,
  enumerateActions,
  colonizedHexes,
  countUnits,
  finalCount,
  finalResourceVp,
  gainResources,
  hexesWithinTwo,
  rangeOf,
  type FinalCondition,
  type Action,
  type FreeConversionId,
  type GameState,
  type HexKey,
  type PlayerIndex,
  type ResearchTrack,
  type ResourceGain,
  powerTokensInCycle,
} from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import type { EvalCtx } from './context.js';
import { evalCtx } from './context.js';
import { federationComponentShapes, federationComponentTriples, federationPowerThreshold } from './federation-connectivity.js';
import { ac2QicOutletValue, bestPowerRingValue, fedComponentValue, fewestFederationSatellites, itarsGaiaTechValue, leechOfferValue, mineBaseValue, opponentChargeOwners, ownComponents, rawFreeConversionValue, scoreAction, standardShipTechOption } from './score.js';
import { ac2SpecialValue, advTechTileValue, boosterFinalFit, creditStockValue, gainValue, qicUnitValue, researchIncomeAt, shipUnlockValue, techOutletReadiness, techTileValue, terransGaiaStepValue, totalIncome, unlockedAdvancedTileValue } from './values.js';

/** 位次期望 VP（并列按引擎同口径：并列名次 VP 切片均分）。 */
function rankExpectation(counts: number[], seat: PlayerIndex): number {
  const mine = counts[seat]!;
  if (mine === 0) return 0;
  const better = counts.filter((c) => c > mine).length;
  const ties = counts.filter((c) => c === mine).length;
  const slice = FINAL_RANK_VP.slice(better, better + ties);
  return slice.reduce((s, v) => s + v, 0) / Math.max(1, slice.length);
}

/** 终局计分零和位次期望（两块终局板合计；族 hook 可修正单项）。 */
function finalExpectation(ctx: EvalCtx): number {
  const { state, seat } = ctx;
  let total = 0;
  for (const tileId of state.board.finalScoring) {
    const def = FINAL_SCORING[tileId];
    if (def === undefined) continue;
    const cond: FinalCondition = def.condition;
    const counts = state.players.map((_, i) => finalCount(state, i, cond));
    let v = rankExpectation(counts, seat);
    v = ctx.hooks.adjustFinal?.(v, cond, ctx) ?? v;
    total += v;
  }
  return total * ctx.cfg.final.weight;
}

interface FederationPlan {
  value: number;
  members: number[];
}

/** 独立分量及 1–2 卫星可桥接的分量对，组成不重叠的未来联邦候选。 */
export function federationPlans(ctx: EvalCtx, compOf: Map<HexKey, number>, pvs: number[]): FederationPlan[] {
  const weight = ctx.cfg.mine.clusterPv * 0.5;
  const threshold = federationPowerThreshold(ctx.state, ctx.seat);
  const plans = federationComponentShapes(ctx.state, ctx.seat, compOf, pvs).map((shape) => {
    const pv = shape.members.reduce((sum, i) => sum + pvs[i]!, 0);
    return {
      value: fedComponentValue(pv, weight, threshold) - shape.satellites * ctx.cfg.federation.satelliteCost +
        (pv >= threshold ? ctx.cfg.federation.completionOption : 0),
      members: shape.members,
    };
  });
  const tripleMult = ctx.cfg.federation.tripleShapeMult;
  if (tripleMult > 0) {
    for (const shape of federationComponentTriples(ctx.state, ctx.seat, compOf, pvs)) {
      const pv = shape.members.reduce((sum, i) => sum + pvs[i]!, 0);
      if (pv > threshold) continue;
      plans.push({
        value: (fedComponentValue(pv, weight, threshold) - shape.satellites * ctx.cfg.federation.satelliteCost) * tripleMult,
        members: shape.members,
      });
    }
  }
  return plans.sort((a, b) => b.value - a.value || a.members.join(',').localeCompare(b.members.join(',')));
}

/**
 * 联邦组潜力（叶估值项）：**已组建的联邦按满值组计入**（潜力转化为已入账成果——
 * 不计的话组建联邦会让叶估值掉 ~20（7pv 组的凸形潜力蒸发），深搜会因此系统性
 * 拒绝组建）；未入联邦己方建筑再按**连通分量**取
 * 最好的 need（= targetCount − 已持联邦数）个加权求和（权重 1 / fedGroup2Mult /
 * fedGroup3Mult）——3 联邦的几何前提是 2-3 个并行成长的簇。普通族禁入区（已入联邦格
 * 及其邻格）的建筑不计入；Ivits 的旧联邦邻格可继续扩展，不能排除。
 */
function federationPotential(ctx: EvalCtx): number {
  const { state, seat } = ctx;
  const held = ctx.me.federationTokens.filter(
    (t) => t.id !== 'gleens' && t.fromTerraformingL5 !== true,
  ).length;
  // 已锁定的联邦 = 满值组（7pv 凸形价）；早形成的联邦额外保留高级片门票节奏价值。
  let v = held * (fedComponentValue(7, ctx.cfg.mine.clusterPv * 0.5) + ctx.cfg.federation.completionOption);
  v += held * ctx.cfg.federation.earlyBonus * Math.max(0, (4 - ctx.state.round) / 3);
  const need = Math.max(0, ctx.cfg.federation.targetCount - held);
  if (need === 0) return v;
  const comps = ownComponents(state, seat, { excludeFedAdjacent: true });
  const plans = federationPlans(ctx, comps.compOf, comps.pvs);
  const weights = [1, ctx.cfg.leaf.fedGroup2Mult, ctx.cfg.leaf.fedGroup3Mult];
  const used = new Set<number>();
  let chosen = 0;
  for (const plan of plans) {
    if (chosen >= Math.min(need, weights.length)) break;
    if (plan.members.some((member) => used.has(member))) continue;
    v += plan.value * weights[chosen]!;
    for (const member of plan.members) used.add(member);
    chosen++;
  }
  return v;
}

function federationSatelliteDeficit(ctx: EvalCtx): number {
  const weight = ctx.cfg.federation.reserveWeight;
  if (weight === 0) return 0;
  const min = fewestFederationSatellites(ctx.state, ctx.seat);
  if (min === null || min === 0 || min > 4) return 0;
  const p = ctx.me;
  const available = p.faction === 'ivits'
    ? p.resources.qic
    : powerTokensInCycle(p, ctx.state.config.powerTokenRules);
  return Math.max(0, min - available) * weight;
}

/** 已持有及未来高级片的持续价值（L4 / 三船或 25vp + 绿面票 + 覆盖片）。 */
export function advancedTileOpportunity(ctx: EvalCtx): number {
  let best = 0;
  let owned = false;
  for (const tile of ctx.me.advTechTiles) {
    if (ADV_TECH_TILES[tile.id].effect.kind === 'once') continue;
    const value = advTechTileValue(ctx, tile.id);
    if (value > best) {
      best = value;
      owned = true;
    }
  }
  best = Math.max(best, unlockedAdvancedTileValue(ctx));
  if (best === 0) return 0;
  const hasFlip = ctx.me.federationTokens.some(
    (t) => !t.flipped && FEDERATION_TOKENS[t.id].flippable === true,
  );
  const covered = new Set(ctx.me.advTechTiles.map((t) => t.covers));
  const hasCover = ctx.me.techTiles.some((t) => !covered.has(t));
  const readiness = owned ? 1 : (hasFlip ? 1 : 0.6) * (hasCover ? 1 : 0.7);
  const outletMult = owned ? 1 : 1 - ctx.cfg.tech.outletDiscount * (1 - techOutletReadiness(ctx));
  const timeMult = Math.min(1, ctx.roundsLeft / 3 + 0.4);
  return (best + ctx.cfg.tech.advPremium) * ctx.cfg.tech.unlockMult * readiness * outletMult * timeMult;
}

/** 己方建筑贴近对手后的未来充能位置价值（含 Lantids 附加矿与 Lost Planet）。 */
function leechPotential(ctx: EvalCtx): number {
  if (ctx.cfg.mine.leechPerPlayer) {
    let value = 0;
    for (const own of colonizedHexes(ctx.state.map, ctx.seat)) value += leechOfferValue(ctx, own);
    return value * Math.min(1, ctx.roundsLeft / 5);
  }
  let sources = 0;
  const unique = new Set<HexKey>();
  for (const own of colonizedHexes(ctx.state.map, ctx.seat)) {
    for (const h of hexesWithinTwo(ctx.state.map, own)) {
      const opponents = opponentChargeOwners(ctx.state, ctx.seat, ctx.state.map[h]!);
      sources += opponents.length;
      if (opponents.length > 0) unique.add(h);
    }
  }
  const count = ctx.cfg.leaf.leechUnique ? unique.size : sources;
  return count * ctx.cfg.mine.leechPull * ctx.cfg.phase[ctx.phase].chargeMult * Math.min(1, ctx.roundsLeft / 5);
}

/** 射程、地形折扣、已探索飞船等不能在库存/收入里体现的发展价值。 */
function developmentPotential(ctx: EvalCtx): number {
  const R = ctx.cfg.resources;
  const timeMult = Math.min(1, ctx.roundsLeft / 3);
  const terraLevel = ctx.me.research.terra;
  const terraCost = terraLevel >= 3 ? 1 : terraLevel === 2 ? 2 : 3;
  let research =
    (3 - terraCost) * ctx.cfg.research.terraFutureSteps * R.ore +
    Math.max(0, rangeOf(ctx.me) - 1) * ctx.cfg.research.rangePerStep;
  if (ctx.me.lostPlanetPlaced) research += ctx.cfg.research.lostPlanet;
  const ships = ctx.me.exploredShips.reduce((sum, ship) => sum + shipUnlockValue(ctx, ship), 0);
  const structures =
    countUnits(ctx.state, ctx.seat, 'mine') * mineBaseValue(ctx) *
      ctx.cfg.leaf.mineMult * ctx.cfg.phase[ctx.phase].expansionMult +
    countUnits(ctx.state, ctx.seat, 'ts') * ctx.cfg.upgrade.tsBonus * ctx.cfg.leaf.tsMult;
  return research * 0.5 * timeMult + ships + advancedTileOpportunity(ctx) + standardShipTechOption(ctx) + structures + leechPotential(ctx);
}

function pendingChargeValue(ctx: EvalCtx): number {
  if (ctx.state.pending?.kind !== 'charge') return 0;
  const offer = ctx.state.pending.queue.find((candidate) => candidate.player === ctx.seat);
  if (offer === undefined) return 0;
  const projected = cloneState(ctx.state);
  projected.pending = { kind: 'charge', queue: [offer] };
  const projectedCtx = evalCtx(projected, ctx.seat, ctx.cfg);
  return Math.max(0, ...enumerateActions(projected, ctx.seat).map(action => scoreAction(projectedCtx, action)));
}

/** 当前推进片尚未结算的 Pass VP（终局已入账时引擎会清空 booster）。 */
function boosterPassPotential(ctx: EvalCtx): number {
  if (ctx.me.booster === null) return 0;
  const passVp = BOOSTERS[ctx.me.booster].passVp;
  if (passVp === undefined) return 0;
  return countUnits(ctx.state, ctx.seat, passVp.per) * passVp.vp * 0.8 *
    ctx.cfg.scoring.passBoosterMult[ctx.phase] * (1 + boosterFinalFit(ctx, ctx.me.booster));
}

const PI_VALUE_PER_ROUND: Partial<Record<string, number>> = {
  firaks: 6,
  geodens: 4,
  taklons: 4,
};

function nevlasPiValuePerRound(ctx: EvalCtx): number {
  let best = 0;
  for (const def of Object.values(FREE_CONVERSIONS)) {
    if (def.faction !== 'nevlas' || def.requiresPI !== true || def.cost.power === undefined) continue;
    const saved = def.cost.power - Math.ceil(def.cost.power / 2);
    if (gainValue(ctx, def.gain) > 0) best = Math.max(best, saved * ctx.cfg.resources.spendPower);
  }
  return best;
}

function conversionGainKey(gain: ResourceGain): string {
  return Object.entries(gain).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}:${value}`).join('|');
}

export function hadschPiValuePerRound(ctx: EvalCtx): number {
  let best = 0;
  for (const [id, def] of Object.entries(FREE_CONVERSIONS)) {
    if (def.faction !== 'hadsch-hallas' || def.requiresPI !== true) continue;
    const own = rawFreeConversionValue(ctx, { type: 'free-conversion', conversion: id as FreeConversionId });
    let alternative = -Infinity;
    for (const [otherId, other] of Object.entries(FREE_CONVERSIONS)) {
      if (other.faction !== null || conversionGainKey(other.gain) !== conversionGainKey(def.gain)) continue;
      const value = rawFreeConversionValue(ctx, { type: 'free-conversion', conversion: otherId as FreeConversionId });
      alternative = Math.max(alternative, value);
    }
    if (alternative !== -Infinity) best = Math.max(best, own - alternative);
  }
  return best;
}

const FIRAKS_LOOP_CACHE = new WeakMap<EvalCtx, number>();

export function firaksRealPiValuePerRound(ctx: EvalCtx): number {
  const used = ctx.me.roundAbilityUsed.includes('firaks-down');
  const labs = Object.values(ctx.state.map).filter((hex) => hex.building?.player === ctx.seat && hex.building.type === 'lab').length;
  const remainingRounds = Math.max(0, ctx.roundsLeft - (used ? 1 : 0));
  const remaining = Math.min(labs, remainingRounds);
  const fallback = (PI_VALUE_PER_ROUND.firaks ?? 0) * remainingRounds;
  if (ctx.me.faction !== 'firaks' || ctx.me.buildings.pi !== 0 || remainingRounds === 0) return 0;
  const mult = ctx.cfg.leaf.firaksAbilityMult;
  if (mult === 0 || ctx.state.pending !== null || ctx.state.phase !== 'action') return fallback;
  const cached = FIRAKS_LOOP_CACHE.get(ctx);
  if (cached !== undefined) return cached * remaining;
  const planning = used ? cloneState(ctx.state) : ctx.state;
  planning.players[ctx.seat]!.roundAbilityUsed = planning.players[ctx.seat]!.roundAbilityUsed.filter((id) => id !== 'firaks-down');
  const planningCtx = used ? evalCtx(planning, ctx.seat, ctx.cfg) : ctx;
  let bestDown: Extract<Action, { type: 'special-action' }> | null = null;
  let bestDownScore = -Infinity;
  for (const action of enumerateActions(planning, ctx.seat)) {
    if (action.type !== 'special-action' || action.action !== 'firaks-down') continue;
    const score = scoreAction(planningCtx, action);
    if (score > bestDownScore) {
      bestDown = action;
      bestDownScore = score;
    }
  }
  if (bestDown === null) {
    FIRAKS_LOOP_CACHE.set(ctx, 0);
    return 0;
  }
  let bestReupgrade = 0;
  try {
    const next = applyAction(planning, bestDown, { assumeLegal: true });
    next.pending = null;
    next.turnHold = null;
    next.currentPlayerIdx = ctx.seat;
    next.passedPlayers = next.passedPlayers.filter((player) => player !== ctx.seat);
    const nextCtx = evalCtx(next, ctx.seat, ctx.cfg);
    for (const candidate of enumerateActions(next, ctx.seat)) {
      if (candidate.type === 'upgrade' && candidate.to === 'lab') {
        bestReupgrade = Math.max(bestReupgrade, scoreAction(nextCtx, candidate));
      }
    }
  } catch {
    return 0;
  }
  let bestAlternative = 0;
  for (const action of enumerateActions(planning, ctx.seat)) {
    if (action.type === 'special-action' && action.action === 'firaks-down') continue;
    bestAlternative = Math.max(bestAlternative, scoreAction(planningCtx, action));
  }
  const value = Math.max(0, bestDownScore + bestReupgrade - bestAlternative) * mult;
  FIRAKS_LOOP_CACHE.set(ctx, value);
  return value * remaining;
}

/** 已建 PI/AC2 的每轮持续能力；一次性能力由具体行动与计分项处理。 */
function factionAbilityPotential(ctx: EvalCtx): number {
  const academy = ctx.me.buildings.ac2 === 0
    ? (ac2SpecialValue(ctx) + ac2QicOutletValue(ctx)) * ctx.cfg.leaf.piAbilityMult
    : 0;
  if (ctx.me.buildings.pi !== 0) return academy;
  if (ctx.me.faction === 'terrans') return academy + terransGaiaStepValue(ctx) * ctx.cfg.leaf.gaiaRecoveryMult;
  if (ctx.me.faction === 'itars') return academy + itarsGaiaTechValue(ctx) * ctx.cfg.leaf.piAbilityMult;
  if (ctx.me.faction === 'firaks') return academy + firaksRealPiValuePerRound(ctx) * ctx.cfg.leaf.piAbilityMult;
  const perRound = ctx.me.faction === 'nevlas'
    ? nevlasPiValuePerRound(ctx)
    : ctx.me.faction === 'hadsch-hallas'
      ? hadschPiValuePerRound(ctx)
      : ctx.me.faction === 'moweyds'
        ? bestPowerRingValue(ctx)
        : PI_VALUE_PER_ROUND[ctx.me.faction];
  if (perRound === undefined) return academy;
  const abilityId = ctx.me.faction === 'ambas'
    ? 'ambas-swap'
    : ctx.me.faction === 'moweyds'
      ? 'moweyds-ring'
      : null;
  const used = abilityId !== null && ctx.me.roundAbilityUsed.includes(abilityId);
  const baseRemaining = ctx.me.faction === 'moweyds' ? Math.min(ctx.me.powerRings, ctx.roundsLeft) : ctx.roundsLeft;
  const remaining = Math.max(0, baseRemaining - (used ? 1 : 0));
  return academy + perRound * remaining * ctx.cfg.leaf.piAbilityMult;
}

function projectedIncomeValue(ctx: EvalCtx): number {
  const gain = totalIncome(ctx.state, ctx.me);
  const nominal = gainValue(ctx, gain);
  const mult = ctx.cfg.leaf.incomeCapMult;
  if (mult === 0) return nominal;
  const player = { ...ctx.me, resources: { ...ctx.me.resources } };
  gainResources(player, gain);
  const capped = gainValue(ctx, {
    ...gain,
    ore: player.resources.ore - ctx.me.resources.ore,
    credits: player.resources.credits - ctx.me.resources.credits,
    knowledge: player.resources.knowledge - ctx.me.resources.knowledge,
    qic: player.resources.qic - ctx.me.resources.qic,
  });
  return nominal * (1 - mult) + capped * mult;
}

/** 局面叶估值：state 对 seat 的期望 VP。 */
export function evaluatePosition(ctx: EvalCtx): number {
  const { state, seat } = ctx;
  const p = ctx.me;
  const R = ctx.cfg.resources;
  const phaseCfg = ctx.cfg.phase[ctx.phase];
  if (state.phase === 'game-over') return p.vp;
  let v = p.vp;
  if (state.round >= 6) {
    v += ctx.cfg.leaf.exactRound6Resources
      ? finalResourceVp(p)
      : Math.floor(
        (p.resources.ore + p.resources.credits + p.resources.knowledge +
          p.power.bowl3 + p.resources.qic) / 3,
      );
  } else {
    const stock =
      (p.resources.ore * R.ore + creditStockValue(ctx) + p.resources.knowledge * R.knowledge +
      p.resources.qic * qicUnitValue(ctx) +
      (p.power.bowl1 + p.power.bowl2) * R.powerToken +
      p.power.bowl3 * R.spendPower +
      (p.gaiaformers.total - p.gaiaformers.lost) * R.gaiaformer) * phaseCfg.stockMult;
    v += stock;
  }
  // 收入 NPV（默认折减——与行动分的收入增量口径重叠，见文件头说明）。
  const directPower = p.artifacts.filter((a) => a.id === 'art-pwt').length * 2;
  const machineIncome = ctx.cfg.research.baltaksMachineIncome && ctx.variant === 'lostFleet' && p.faction === 'baltaks'
    ? (p.gaiaformers.available + p.gaiaformers.inGaia) * qicUnitValue(ctx) : 0;
  const incomeValue = projectedIncomeValue(ctx) + directPower * R.spendPower + machineIncome;
  v += incomeValue * ctx.roundsLeft * phaseCfg.incomeMult * ctx.cfg.leaf.incomeMult;
  // 研究轨终局里程碑（终局才结算，未入账）。
  for (const t of Object.keys(p.research) as ResearchTrack[]) {
    if (p.research[t] >= 3) v += (p.research[t] - 2) * ctx.cfg.research.milestoneVp;
  }
  // 持有科技片/高级片折算（leaf mult）；被覆盖标准片已失效，不再重复计值。
  const covered = new Set(p.advTechTiles.map((t) => t.covers));
  for (const id of p.techTiles) {
    if (covered.has(id)) continue;
    const onceMult = TECH_TILES[id].effect.kind === 'once' ? ctx.cfg.leaf.onceTechMult : 1;
    v += techTileValue(ctx, id) * ctx.cfg.leaf.techTileMult * onceMult;
  }
  for (const t of p.advTechTiles) {
    const onceMult = ADV_TECH_TILES[t.id].effect.kind === 'once' ? ctx.cfg.leaf.onceTechMult : 1;
    v += advTechTileValue(ctx, t.id) * ctx.cfg.leaf.advTileMult * onceMult;
  }
  // 联邦标记未来重结算期望（vp 已入账）。
  v += p.federationTokens.length * ctx.cfg.leaf.federationValue;
  // 联邦组潜力（差一两步成组的局面溢价）。
  v += federationPotential(ctx);
  v -= federationSatelliteDeficit(ctx);
  // 深搜直接比较叶值：飞船/研究能力/高级片资格必须体现在局面里，否则永远不愿付登船费。
  v += developmentPotential(ctx);
  v += factionAbilityPotential(ctx);
  v += boosterPassPotential(ctx);
  v += pendingChargeValue(ctx);
  // 库存已计 token 损失，这里补足卫星失去后续充能容量的机会成本。
  v -= p.satellites * Math.max(0, ctx.cfg.federation.satelliteCost - R.powerToken);
  // R1–R5 盖亚碗 token 下轮回收；R6 不再回收，不计库存价值。
  v += p.power.gaia * R.powerToken * (state.round >= 6 ? 0 : ctx.cfg.leaf.gaiaRecoveryMult) * phaseCfg.stockMult;
  // 终局计分零和期望。
  v += finalExpectation(ctx);
  return v;
}

/** 便捷入口：对任意 state/seat 直接估值（lookahead 内对新局面用）。 */
export function evaluateState(
  state: GameState,
  seat: PlayerIndex,
  overrides?: DeepPartial<Cfg>,
): number {
  return evaluatePosition(evalCtx(state, seat, overrides));
}
