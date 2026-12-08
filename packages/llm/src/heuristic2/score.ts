/**
 * 行动评分：scoreAction(ctx, action) 默认纯函数快评（不仿真），折算 VP 等值。
 * boardAction.futureUnlockMult/researchUnlockMult/incomeResearchMult 实验会仿真资源后的建设/研究解锁；Space Giants PI 会结算立即拿板收益。
 * 框架与 v1 一致，差异：
 * - 权重全部走 ctx.cfg（可调参、变体/族增量已合并）；
 * - 回合计分板看本轮 + 下轮（scoringVp，下轮按 nextRoundMult 折预期）；
 * - 充能/leech 叠阶段倍率（R1-4 雪球期 >1，R6 <1）；
 * - 联邦第 3 个额外奖励（社区共识：3 联邦是获胜底线）；
 * - 族 hook 在通用评分后统一修正（scoreAction 出口）。
 */
import {
  applyAction,
  applyGain,
  cloneState,
  ADV_TECH_TILES,
  BOARD_ACTIONS,
  BOOSTERS,
  BUILDING_COST,
  BUILDING_POWER_VALUE,
  EXPLORE_SHIP_COST_VP,
  EXPLORE_SHIP_COST_VP_BALTAKS,
  enumerateActions,
  enumerateBoardActions,
  enumerateShipActions,
  enumerateFederationShapes,
  lostPlanetAccess,
  nearbyFederationAdditions,
  FACTIONS,
  FEDERATION_MIN_POWER,
  FEDERATION_TOKENS,
  FINAL_RANK_VP,
  FINAL_SCORING,
  FREE_CONVERSIONS,
  HOME_PLANET_TYPES,
  RESEARCH_TRACKS,
  SHIP_ACTIONS,
  TECH_TILES,
  buildingPowerValue,
  incomeCanFullyCharge,
  previewPassiveCharge,
  colonizedHexes,
  countUnits,
  finalCount,
  finalResourceVp,
  gainResources,
  gainPowerTokensToBowl3,
  federationPvOf,
  hexesWithin,
  hexesWithinTwo,
  mapKeys,
  mapNeighbors,
  minDistanceToAny,
  rangeOf,
  spendablePower,
  shuttlesPerPlayer,
  stableStringify,
  terraformStepsFor,
  upgradeCost,
  type Action,
  type ActionPayload,
  type BuildingType,
  type AdvTechTileId,
  type BoardActionId,
  type FederationTokenId,
  type FinalCondition,
  type GameState,
  type HexKey,
  type PlanetType,
  type PlayerIndex,
  type PlayerState,
  type ResearchTrack,
  type ResourceGain,
  type ShipId,
  type SpecialActionId,
  type TechTileId,
  type TinkeringTileId,
  powerTokensInCycle,
} from '@gaia/engine';
import { evalCtx, type EvalCtx } from './context.js';
import { lostPlanetFees } from './research-budget.js';
import { upgradeOptionsAfter } from './upgrade-chain.js';
import { federationComponentShapes, federationPowerThreshold, federationSatelliteDistance, fewestFederationSatellites } from './federation-connectivity.js';
export { fewestFederationSatellites } from './federation-connectivity.js';
import {
  COLONIZABLE,
  ac2SpecialValue,
  advTechTileValue,
  advancedOutletPreparationValue,
  artifactPowerCost,
  artifactResourceGain,
  boosterValue,
  cappedResourceGain,
  costValue,
  developmentBundleCoverage,
  federationTokenValue,
  gainValue,
  gaiaProjectCostAtLevel,
  incomeNpv,
  ongoingTechTileValue,
  qicUnitValue,
  ownedTechTriggerVp,
  rangeSources,
  rangeAtLevel,
  reachablePlanets,
  researchLevelValue,
  roundTile,
  scoringVp,
  shipUnlockValue,
  sourceTech3Value,
  techTileValue,
  terransGaiaStepValue,
  totalIncome,
} from './values.js';

// ---------------------------------------------------------------------------
// 局面小工具
// ---------------------------------------------------------------------------

/** terraform 每步 ore 费（terra 轨 L0-1=3、L2=2、L3+=1）。 */
function terraformCostPerStep(p: PlayerState): number {
  const lvl = p.research.terra;
  return lvl >= 3 ? 1 : lvl === 2 ? 2 : 3;
}

/** gaia 星球居住费：gleens 1o；darkanians/space-giants 2q；其余 1q。 */
function gaiaFee(p: PlayerState): { ore: number; qic: number } {
  if (p.faction === 'gleens') return { ore: 1, qic: 0 };
  if (p.faction === 'darkanians' || p.faction === 'space-giants') return { ore: 0, qic: 2 };
  return { ore: 0, qic: 1 };
}

interface MineEstimate {
  kind: 'normal' | 'asteroid' | 'lantids';
  planet: PlanetType;
  steps: number;
  paidSteps: number;
  ore: number;
  credits: number;
  qic: number;
  gaiaformerRecover: boolean;
  asteroid: boolean;
  newPlanetType: boolean;
  newSector: boolean;
}

interface MineEstimateOptions {
  freeTerraformSteps?: number;
  waiveMineCost?: boolean;
  unlimitedRange?: boolean;
  tempRange?: number;
  shipCreditBuild?: boolean;
  asteroidNoGaiaformer?: boolean;
  excludeAsteroid?: boolean;
}

/** build-mine 目标成本估算（computeMineTarget 的近似，支持各免费步/临时射程入口）。 */
function estimateMine(
  ctx: EvalCtx,
  hexKey: HexKey,
  opts?: MineEstimateOptions,
): MineEstimate | null {
  const { state, seat } = ctx;
  const p = ctx.me;
  const hex = state.map[hexKey];
  if (hex === undefined) return null;
  const planet = hex.planet;
  const isHome = (HOME_PLANET_TYPES as readonly string[]).includes(planet);
  const lantidsLostTarget =
    p.faction === 'lantids' && planet === 'lost' && hex.additionalMine === undefined &&
    hex.satelliteOf !== undefined && hex.satelliteOf !== seat;
  if (!isHome && planet !== 'gaia' && planet !== 'proto' && planet !== 'asteroid' && !lantidsLostTarget) {
    return null;
  }
  const opponentColonized =
    (hex.building !== undefined && hex.building.player !== seat && BUILDING_POWER_VALUE[hex.building.type] > 0) ||
    (planet === 'lost' && hex.satelliteOf !== undefined && hex.satelliteOf !== seat);
  const lantids = p.faction === 'lantids' && hex.additionalMine === undefined && opponentColonized;
  const gaiaformerRecover = !lantids && planet === 'gaia' && hex.gaiaformerOf === seat;
  let steps = 0;
  let ore = 0;
  let credits = 0;
  let qic = 0;
  if (lantids) {
    ore = 1;
    credits = 2;
  } else if (planet === 'asteroid') {
    if (opts?.shipCreditBuild === true || opts?.excludeAsteroid === true) return null;
    // 免矿费；普通小行星建矿牺牲 1 gaiaformer，Eclipse 行动格免除。
  } else if (planet === 'gaia') {
    if (!gaiaformerRecover && opts?.shipCreditBuild !== true) {
      const fee = gaiaFee(p);
      ore += fee.ore;
      qic += fee.qic;
    }
  } else {
    steps = terraformStepsFor(p, planet);
  }
  const paidSteps = Math.max(0, steps - (opts?.freeTerraformSteps ?? 0));
  if (!lantids) {
    ore += paidSteps * terraformCostPerStep(p);
    if (planet !== 'asteroid' && opts?.waiveMineCost !== true) {
      ore += 1;
      credits += 2;
    }
  }
  if (!gaiaformerRecover && opts?.unlimitedRange !== true) {
    const need = minDistanceToAny(state.map, rangeSources(state, seat), hexKey) - rangeOf(p) - (opts?.tempRange ?? 0);
    if (need > 0) qic += Math.ceil(need / 2);
  }
  const newPlanetType = !lantids && !p.colonizedPlanetTypes.includes(planet);
  const newSector = hex.sector !== 'interspace' && !p.colonizedSectors.includes(hex.sector);
  const kind = lantids ? 'lantids' : planet === 'asteroid' ? 'asteroid' : 'normal';
  return { kind, planet, steps, paidSteps, ore, credits, qic, gaiaformerRecover, asteroid: kind === 'asteroid', newPlanetType, newSector };
}

function hasFutureChargeOffer(state: GameState, opponent: PlayerIndex): boolean {
  return state.round < 6 || !state.passedPlayers.includes(opponent);
}

export function opponentChargeOwners(state: GameState, seat: PlayerIndex, hex: GameState['map'][HexKey]): PlayerIndex[] {
  const owners: PlayerIndex[] = [];
  if (hex.building !== undefined && hex.building.player !== seat && hasFutureChargeOffer(state, hex.building.player)) {
    owners.push(hex.building.player);
  }
  if (hex.additionalMine !== undefined && hex.additionalMine !== seat && hasFutureChargeOffer(state, hex.additionalMine)) {
    owners.push(hex.additionalMine);
  }
  if (hex.planet === 'lost' && hex.satelliteOf !== undefined && hex.satelliteOf !== seat && hasFutureChargeOffer(state, hex.satelliteOf)) {
    owners.push(hex.satelliteOf);
  }
  return owners;
}

function opponentMaxPv(state: GameState, seat: PlayerIndex, opponent: PlayerIndex, near: readonly HexKey[]): number {
  if (!hasFutureChargeOffer(state, opponent)) return 0;
  let maxPv = 0;
  for (const h of near) {
    const hex = state.map[h]!;
    maxPv = Math.max(maxPv, buildingPowerValue(state, opponent, hex));
    if (hex.additionalMine === opponent) maxPv = Math.max(maxPv, 1);
    if (hex.planet === 'lost' && hex.satelliteOf === opponent) maxPv = Math.max(maxPv, 1);
  }
  return maxPv;
}

function chargeNetValue(ctx: EvalCtx, pv: number): number {
  if (pv <= 0) return 0;
  return Math.max(0, pv * ctx.cfg.resources.chargePower * ctx.cfg.phase[ctx.phase].chargeMult -
    (pv - 1) * ctx.cfg.charge.vpCostRate);
}

/** 建矿位置的未来充能机会；可按对手玩家去重，并进一步按最高建筑净收益估值。 */
export function leechOfferValue(ctx: EvalCtx, hexKey: HexKey): number {
  if (ctx.cfg.mine.leechPerPlayer) {
    const near = hexesWithinTwo(ctx.state.map, hexKey);
    if (!ctx.cfg.mine.leechPerPlayerNet) {
      const opponents = new Set<PlayerIndex>();
      for (const h of near) {
        for (const opponent of opponentChargeOwners(ctx.state, ctx.seat, ctx.state.map[h]!)) opponents.add(opponent);
      }
      return opponents.size * ctx.cfg.mine.leechPull * ctx.cfg.phase[ctx.phase].chargeMult;
    }
    let value = 0;
    for (const opponent of ctx.state.players.map((_, i) => i)) {
      if (opponent === ctx.seat) continue;
      value += chargeNetValue(ctx, opponentMaxPv(ctx.state, ctx.seat, opponent, near)) * ctx.cfg.mine.leechPull;
    }
    return value;
  }
  let sources = 0;
  for (const h of hexesWithinTwo(ctx.state.map, hexKey)) {
    sources += opponentChargeOwners(ctx.state, ctx.seat, ctx.state.map[h]!).length;
  }
  return sources * ctx.cfg.mine.leechPull * ctx.cfg.phase[ctx.phase].chargeMult;
}

/** 对手充能邀约惩罚：在 hex 建造送给对手的净充能收益（仅正部分）。 */
function chargePenalty(ctx: EvalCtx, hexKey: HexKey): number {
  const { state, seat } = ctx;
  let penalty = 0;
  const near = hexesWithinTwo(state.map, hexKey);
  for (const j of state.players.map((_, i) => i)) {
    if (j === seat) continue;
    penalty += chargeNetValue(ctx, opponentMaxPv(state, seat, j, near));
  }
  return penalty;
}

function upgradeChargeOfferPenalty(ctx: EvalCtx, source: Action, hexKey: HexKey): number {
  const mult = ctx.cfg.upgrade.chargeOfferMult;
  if (mult === 0) return 0;
  try {
    const next = applyAction(ctx.state, source, { assumeLegal: true });
    const nextCtx = evalCtx(next, ctx.seat, ctx.cfg);
    return chargePenalty(nextCtx, hexKey) * mult;
  } catch {
    return 0;
  }
}

/** hex 2 格内己方建筑 pv 合计 + extraPv（联邦组潜力：新建筑加入的组）。
 *  已入联邦的格子不计入；普通族邻格也排除，Ivits 邻格仍可用于扩展。 */
function nearbyGroupPv(ctx: EvalCtx, hexKey: HexKey, extraPv: number): number {
  let pv = extraPv;
  for (const h of hexesWithinTwo(ctx.state.map, hexKey)) {
    const hex = ctx.state.map[h]!;
    if (hex.federations.includes(ctx.seat)) continue;
    let nearFed = false;
    for (const nb of mapNeighbors(ctx.state.map, h)) {
      if (ctx.state.map[nb]?.federations.includes(ctx.seat) === true) {
        nearFed = true;
        break;
      }
    }
    if (nearFed && ctx.me.faction !== 'ivits') continue;
    pv += federationPvOf(ctx.state, ctx.seat, h);
  }
  return pv;
}

/** 联邦组价值（凸形）：(min(pv,门槛)/门槛)²×weight——组越接近门槛拉力越强。 */
export function fedGroupValue(pv: number, weight: number, threshold = FEDERATION_MIN_POWER): number {
  const t = Math.min(pv, threshold) / threshold;
  return t * t * weight;
}

/**
 * 连通分量贴建价值：未满门槛按凸形增长（养到门槛 = 零卫星联邦），**超过门槛贬值**
 * ——理想形状：一个分量养到门槛（联邦 #1），其余分量 3-4（两两合并成联邦
 * #2/#3）；分量超过门槛还贴建 = 浪费电力密度，且大分量合并时一个联邦吃掉
 * 所有建筑，毁掉其他潜在外援联邦。Xenos PI 的门槛为 6，其余为 7。
 */
export function fedComponentValue(pv: number, weight: number, threshold = FEDERATION_MIN_POWER): number {
  if (pv <= threshold) return fedGroupValue(pv, weight, threshold);
  return fedGroupValue(threshold, weight, threshold) - (pv - threshold) * 2;
}

function rankVp(counts: number[], seat: PlayerIndex): number {
  const mine = counts[seat]!;
  if (mine === 0) return 0;
  const better = counts.filter((c) => c > mine).length;
  const ties = counts.filter((c) => c === mine).length;
  const slice = FINAL_RANK_VP.slice(better, better + ties);
  return slice.reduce((sum, vp) => sum + vp, 0) / Math.max(1, slice.length);
}

const FINAL_COUNT_CACHE = new WeakMap<EvalCtx, Map<FinalCondition, number[] | null>>();

/** 某项终局计数增加 delta 后的位次 VP 差分；未洗入该终局板时为 0。 */
function finalProgressValue(ctx: EvalCtx, condition: FinalCondition, delta = 1): number {
  if (delta === 0) return 0;
  let cache = FINAL_COUNT_CACHE.get(ctx);
  if (cache === undefined) {
    cache = new Map();
    FINAL_COUNT_CACHE.set(ctx, cache);
  }
  let before = cache.get(condition);
  if (before === undefined) {
    const active = ctx.state.board.finalScoring.some(
      (id) => FINAL_SCORING[id]?.condition === condition,
    );
    before = active
      ? ctx.state.players.map((_, seat) => finalCount(ctx.state, seat, condition))
      : null;
    cache.set(condition, before);
  }
  if (before === null) return 0;
  const after = [...before];
  after[ctx.seat] = after[ctx.seat]! + delta;
  return (rankVp(after, ctx.seat) - rankVp(before, ctx.seat)) * ctx.cfg.final.actionWeight;
}

/** 建矿/盖亚殖民对本轮已洗入终局板的边际贡献。 */
function mineFinalProgressValue(
  ctx: EvalCtx,
  hexKey: HexKey,
  planet: PlanetType,
  newPlanetType: boolean,
  newSector: boolean,
  kind: MineEstimate['kind'] = 'normal',
): number {
  const hex = ctx.state.map[hexKey];
  if (hex === undefined) return 0;
  let v = finalProgressValue(ctx, 'structure');
  if (hex.federations.includes(ctx.seat) || mapNeighbors(ctx.state.map, hexKey).some(
    (neighbor) => ctx.state.map[neighbor]?.federations.includes(ctx.seat) === true,
  )) v += finalProgressValue(ctx, 'structure-fed');
  if (newPlanetType) v += finalProgressValue(ctx, 'planet-type');
  if (newSector) {
    v += finalProgressValue(ctx, 'sector');
    if (hex.deepSpace) v += finalProgressValue(ctx, 'deep-space');
  }
  if (kind !== 'lantids' && planet === 'gaia') v += finalProgressValue(ctx, 'gaia');
  if (kind === 'asteroid') v += finalProgressValue(ctx, 'asteroid');
  return v;
}

interface OwnComponents {
  compOf: Map<HexKey, number>;
  pvs: number[];
}

/**
 * 己方建筑（未入联邦）的邻接连通分量（联邦形状的原子单位——引擎枚举按整个
 * 分量合并，所以"贴大"和"合并"都会毁掉潜在外援联邦）。additionalMine 计 pv1。
 * excludeFedAdjacent：普通族把已入联邦格的**邻格**也排除（禁入区——这些建筑再也
 * 进不了新联邦；Ivits 必须扩展现有联邦，保留这些格）。行动级凑组在 nearbyGroupPv 单独处理。
 */
const OWN_COMPONENTS_CACHE = new WeakMap<
  GameState,
  Map<PlayerIndex, { full?: OwnComponents; excluded?: OwnComponents }>
>();

export function ownComponents(
  state: GameState,
  seat: PlayerIndex,
  opts?: { excludeFedAdjacent?: boolean },
): OwnComponents {
  let bySeat = OWN_COMPONENTS_CACHE.get(state);
  if (bySeat === undefined) {
    bySeat = new Map();
    OWN_COMPONENTS_CACHE.set(state, bySeat);
  }
  let entry = bySeat.get(seat);
  if (entry === undefined) {
    entry = {};
    bySeat.set(seat, entry);
  }
  if (opts?.excludeFedAdjacent === true) {
    entry.excluded ??= computeOwnComponents(state, seat, { excludeFedAdjacent: true });
    return entry.excluded;
  }
  entry.full ??= computeOwnComponents(state, seat);
  return entry.full;
}

function computeOwnComponents(
  state: GameState,
  seat: PlayerIndex,
  opts?: { excludeFedAdjacent?: boolean },
): OwnComponents {
  const ownSet = new Set<HexKey>();
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    if (hex.federations.includes(seat)) continue;
    if (hex.building?.player === seat || hex.additionalMine === seat || (hex.planet === 'lost' && hex.satelliteOf === seat)) {
      ownSet.add(key);
    }
  }
  if (opts?.excludeFedAdjacent === true && state.players[seat]!.faction !== 'ivits') {
    for (const key of ownSet) {
      for (const nb of mapNeighbors(state.map, key)) {
        if (state.map[nb]?.federations.includes(seat) === true) {
          ownSet.delete(key);
          break;
        }
      }
    }
  }
  const compOf = new Map<HexKey, number>();
  const pvs: number[] = [];
  const queue: HexKey[] = [];
  for (const start of ownSet) {
    if (compOf.has(start)) continue;
    const id = pvs.length;
    let pv = 0;
    queue[0] = start;
    let length = 1;
    compOf.set(start, id);
    for (let head = 0; head < length; head++) {
      const cur = queue[head]!;
      pv += federationPvOf(state, seat, cur);
      for (const nb of mapNeighbors(state.map, cur)) {
        if (ownSet.has(nb) && !compOf.has(nb)) {
          compOf.set(nb, id);
          queue[length++] = nb;
        }
      }
    }
    pvs.push(pv);
  }
  return { compOf, pvs };
}

/** 与 hex 相邻的己有分量 id 集合（贴建/合并判定）。 */
function touchingComponents(comps: OwnComponents, state: GameState, hexKey: HexKey): Set<number> {
  const out = new Set<number>();
  for (const nb of mapNeighbors(state.map, hexKey)) {
    const c = comps.compOf.get(nb);
    if (c !== undefined) out.add(c);
  }
  return out;
}

/** 与己方建筑群的最近距离（联邦潜力；无己方建筑时返回 null）。 */
function ownClusterDistance(state: GameState, seat: PlayerIndex, hexKey: HexKey): number | null {
  const own = colonizedHexes(state.map, seat).filter((h) => h !== hexKey);
  if (own.length === 0) return null;
  return minDistanceToAny(state.map, own, hexKey);
}

type IncomeBuilding = 'mine' | 'ts' | 'lab' | 'pi' | 'ac1' | 'ac2';

function uncoveredIncome(ctx: EvalCtx, building: IncomeBuilding, returned = 0): ResourceGain | null {
  const p = ctx.me;
  const track = FACTIONS[p.faction].incomeTrack;
  const remaining = p.buildings[building] + returned;
  switch (building) {
    case 'mine': return track.mine[8 - remaining] ?? null;
    case 'ts': return track.ts[4 - remaining] ?? null;
    case 'lab': return track.lab[3 - remaining] ?? null;
    case 'pi': return track.pi;
    case 'ac1': return track.ac1;
    case 'ac2': return null;
  }
}

/** 面板新揭开收入的 NPV；升级时同时扣除被替换建筑回面板所损失的收入。 */
function uncoverIncomeNpv(
  ctx: EvalCtx,
  building: IncomeBuilding,
  replaced?: 'mine' | 'ts' | 'lab',
): number {
  const gained = uncoveredIncome(ctx, building);
  const lost = replaced === undefined ? null : uncoveredIncome(ctx, replaced, 1);
  const gainedValue = gainValue(ctx, gained ?? {}) * (building === 'ac1' ? ctx.cfg.upgrade.ac1IncomeMult : 1);
  return (gainedValue - gainValue(ctx, lost ?? {}) * ctx.cfg.upgrade.replacedIncomeMult) * ctx.roundsLeft * ctx.cfg.phase[ctx.phase].incomeMult;
}

function upgradeIncomeNpv(ctx: EvalCtx, hexKey: HexKey, to: IncomeBuilding): number {
  const from = ctx.state.map[hexKey]?.building?.type;
  return uncoverIncomeNpv(ctx, to, from === 'mine' || from === 'ts' || from === 'lab' ? from : undefined);
}

/**
 * 翻绿面联邦标记的机会成本（L5 研究/高级板门票）：标记 vp 组建时已入账，
 * 翻面只损失"未来重结算的即时资源 + 绿面门票资格"——按资源面折价
 * （多枚可翻时优先翻低价值标记）。
 */
function flipTokenCost(ctx: EvalCtx, tokenId: FederationTokenId): number {
  const def = FEDERATION_TOKENS[tokenId];
  const rescore = def.other !== undefined ? gainValue(ctx, def.other) : 0;
  // 门票的真实价格 ≈ 高级片机会（12-16 VP 级）：L5 爬轨和高级片抢同一张票，
  // 定价过低会让 L5 总是先把票烧掉，高级片永远拿不到。
  return ctx.cfg.tech.flipBase + 0.25 * rescore;
}

/** QIC/Twilight/圣器重结算联邦标记；full 还包含一次性科技片/免费矿等即时效果。 */
function federationRescoreValue(ctx: EvalCtx, id: FederationTokenId, full: boolean, source?: Action): number {
  const def = FEDERATION_TOKENS[id];
  let v = def.vp + (def.other !== undefined ? gainValue(ctx, def.other) : 0);
  if (!full) return v;
  switch (def.immediate) {
    case 'tech-tile':
      return v + immediatePendingValue(ctx, source, 6);
    case 'free-mine-unlimited-range':
    case 'free-mine-3-steps':
      return v + immediatePendingValue(ctx, source, 5.5);
    case 'power-tokens-bowl3':
      return v + 2 * ctx.cfg.resources.powerToken;
    case undefined:
      return v;
    default:
      return v;
  }
}

// ---------------------------------------------------------------------------
// 各行动评分
// ---------------------------------------------------------------------------

/** 新建筑落点的联邦形状价值；普通建矿、盖亚转化和飞船建矿共用。 */
export function federationPlacementValue(ctx: EvalCtx, hexKey: HexKey, extraPv = 1): number {
  const heldFeds = ctx.me.federationTokens.filter(
    (t) => t.id !== 'gleens' && t.fromTerraformingL5 !== true,
  ).length;
  const fedDeficit = Math.max(0, ctx.cfg.federation.targetCount - 1 - heldFeds);
  const mult =
    ctx.cfg.phase[ctx.phase].clusterMult *
    (1 + fedDeficit * ctx.cfg.federation.deficitClusterBoost) *
    (heldFeds === 0 ? 1 + ctx.cfg.federation.firstBonus / 20 : 1);
  const weight = ctx.cfg.mine.clusterPv;
  const threshold = federationPowerThreshold(ctx.state, ctx.seat);
  if (
    ctx.cfg.federation.adjacentPenalty > 0 &&
    ctx.me.faction !== 'ivits' &&
    mapNeighbors(ctx.state.map, hexKey).some(
      (nb) => ctx.state.map[nb]?.federations.includes(ctx.seat) === true,
    )
  ) {
    return -ctx.cfg.federation.adjacentPenalty * mult;
  }
  const comps = ownComponents(ctx.state, ctx.seat, { excludeFedAdjacent: true });
  const touching = touchingComponents(comps, ctx.state, hexKey);
  if (touching.size === 0) {
    const groupPv = nearbyGroupPv(ctx, hexKey, extraPv);
    const hasFutureGroup = ownComponents(ctx.state, ctx.seat, { excludeFedAdjacent: true })
      .pvs.some((pv) => pv >= 3);
    const newSeed = !hasFutureGroup && groupPv === extraPv && heldFeds > 0 && ctx.me.faction !== 'ivits'
      ? ctx.cfg.mine.clusterFlat
      : 0;
    let value = fedGroupValue(groupPv, weight, threshold) * mult + newSeed;
    const bridgeRate = ctx.cfg.mine.bridgeCostRate;
    if (bridgeRate !== 0 && groupPv > extraPv) {
      const members = [...comps.compOf.keys()].reduce((all, key) => {
        const id = comps.compOf.get(key)!;
        (all[id] ??= []).push(key);
        return all;
      }, [] as HexKey[][]);
      let best = fedGroupValue(extraPv, weight, threshold);
      for (let id = 0; id < comps.pvs.length; id++) {
        const satellites = federationSatelliteDistance(ctx.state, ctx.seat, [hexKey], members[id]!, 3);
        if (satellites === null || satellites < 1 || satellites > 2) continue;
        best = Math.max(best, fedComponentValue(comps.pvs[id]! + extraPv, weight, threshold) - satellites * ctx.cfg.federation.satelliteCost);
      }
      value += (best * mult + newSeed - value) * bridgeRate;
    }
    return value;
  }
  if (touching.size === 1) {
    const after = comps.pvs[[...touching][0]!]! + extraPv;
    return fedComponentValue(after, weight, threshold) * mult;
  }
  let mergedPv = extraPv;
  for (const c of touching) mergedPv += comps.pvs[c]!;
  const pairMult = ctx.cfg.federation.pairMergeMult;
  if (touching.size === 2 && mergedPv < threshold && pairMult >= 0) {
    return fedComponentValue(mergedPv, weight, threshold) * pairMult * mult;
  }
  if (mergedPv >= threshold) return fedComponentValue(mergedPv, weight, threshold) * mult;
  return -mergedPv * 0.5 * mult;
}

function powerRingValue(ctx: EvalCtx, hexKey: HexKey): number {
  if (expandsExistingFederation(ctx, hexKey)) return 0;
  return Math.max(0, federationPlacementValue(ctx, hexKey, 2) - federationPlacementValue(ctx, hexKey, 0));
}

export function bestPowerRingValue(ctx: EvalCtx): number {
  let best = 0;
  for (const key of mapKeys(ctx.state.map)) {
    const hex = ctx.state.map[key]!;
    if (hex.building?.player !== ctx.seat || hex.building.type === 'gf' || hex.building.type === 'sp') continue;
    if (hex.planet === 'empty' || hex.powerRing === true) continue;
    best = Math.max(best, powerRingValue(ctx, key));
  }
  return best;
}

function partialFederationBridgeDelta(ctx: EvalCtx, next: GameState): number {
  const best = (state: GameState): number => {
    const comps = ownComponents(state, ctx.seat, { excludeFedAdjacent: true });
    const weight = ctx.cfg.mine.clusterPv * 0.5;
    let value = 0;
    for (const shape of federationComponentShapes(state, ctx.seat, comps.compOf, comps.pvs)) {
      const pv = shape.members.reduce((sum, i) => sum + comps.pvs[i]!, 0);
      value = Math.max(value, fedComponentValue(pv, weight, federationPowerThreshold(state, ctx.seat)) - shape.satellites * ctx.cfg.federation.satelliteCost);
    }
    return value;
  };
  return (best(next) - best(ctx.state)) * ctx.cfg.federation.bridgeReadiness * ctx.cfg.phase[ctx.phase].clusterMult;
}

const FUTURE_SHAPE_BEST_CACHE = new WeakMap<EvalCtx, number>();

function futureFederationShapeDelta(ctx: EvalCtx, next: GameState): number {
  const mult = ctx.cfg.federation.futureShapeReadiness;
  if (mult === 0) return 0;
  const best = (state: GameState): number => {
    const comps = ownComponents(state, ctx.seat, { excludeFedAdjacent: true });
    let value = 0;
    for (const shape of federationComponentShapes(state, ctx.seat, comps.compOf, comps.pvs, 4)) {
      const pv = shape.members.reduce((sum, i) => sum + comps.pvs[i]!, 0);
      value = Math.max(value, fedComponentValue(pv, ctx.cfg.mine.clusterPv * 0.5, federationPowerThreshold(state, ctx.seat)) -
        shape.satellites * ctx.cfg.federation.satelliteCost);
    }
    return value;
  };
  let before = FUTURE_SHAPE_BEST_CACHE.get(ctx);
  if (before === undefined) {
    before = best(ctx.state);
    FUTURE_SHAPE_BEST_CACHE.set(ctx, before);
  }
  const after = best(next);
  if (after <= before || fewestFederationSatellites(next, ctx.seat) !== null) return 0;
  return (after - before) * mult * ctx.cfg.phase[ctx.phase].clusterMult;
}

export function factionMineValue(ctx: EvalCtx, planet: PlanetType, newPlanetType: boolean): number {
  let value = 0;
  if (ctx.me.faction === 'geodens' && ctx.me.buildings.pi === 0 && newPlanetType) value += gainValue(ctx, { knowledge: 3 });
  if (ctx.me.faction === 'gleens' && planet === 'gaia') value += 2;
  if (ctx.me.faction === 'space-giants' && planet === 'gaia') value += 1;
  return value;
}

function factionMineTriggerValue(ctx: EvalCtx, hexKey: HexKey, planet: PlanetType, newPlanetType: boolean, newSector: boolean): number {
  let value = factionMineValue(ctx, planet, newPlanetType);
  if (ctx.me.faction === 'darkanians' && ctx.me.buildings.pi === 0 && newSector &&
    !ctx.me.darkaniansTriggered.includes(ctx.state.map[hexKey]!.sector)) {
    value += gainValue(ctx, { credits: 2, knowledge: 1 });
  }
  return value;
}

export function mineBaseValue(ctx: EvalCtx): number {
  return ctx.cfg.mine.factionBase[ctx.me.faction] ?? ctx.cfg.mine.base;
}

function tsDiscountSetupValue(ctx: EvalCtx, hexKey: HexKey, kind: MineEstimate['kind']): number {
  const mult = ctx.cfg.mine.tsDiscountMult;
  if (mult === 0 || kind === 'lantids' || ctx.me.buildings.ts === 0) return 0;
  const next = cloneState(ctx.state);
  next.map[hexKey]!.building = { type: 'mine', player: ctx.seat };
  const saved = BUILDING_COST.ts.credits - upgradeCost(next, ctx.seat, hexKey, 'ts').credits;
  return saved * mult * Math.min(1, ctx.roundsLeft / 3);
}

function scoreBuildMine(
  ctx: EvalCtx,
  hexKey: HexKey,
  opts?: MineEstimateOptions,
): number {
  const t = estimateMine(ctx, hexKey, opts);
  if (t === null) return -100;
  const cfg = ctx.cfg.mine;
  const expansion = ctx.cfg.phase[ctx.phase].expansionMult;
  let s = mineBaseValue(ctx) * expansion;
  const minesPlaced = 8 - ctx.me.buildings.mine;
  const hasTechBuilding = ctx.me.buildings.lab < 3 || ctx.me.buildings.pi === 0 || ctx.me.buildings.ac1 === 0 || ctx.me.buildings.ac2 === 0;
  if (ctx.state.round <= 2 && hasTechBuilding && minesPlaced < 5) {
    s += cfg.spreadPlanBonus * minesPlaced / 5;
  }
  s += uncoverIncomeNpv(ctx, 'mine');
  s += scoringVp(ctx, 'build-mine') + ownedTechTriggerVp(ctx, 'build-mine');
  if (t.steps > 0) s += scoringVp(ctx, 'terraform-step', t.steps) + ownedTechTriggerVp(ctx, 'terraform-step', t.steps);
  if (t.planet === 'gaia' && t.kind === 'normal') s += scoringVp(ctx, 'build-mine-gaia') + ownedTechTriggerVp(ctx, 'build-mine-gaia');
  if (t.newSector) s += scoringVp(ctx, 'build-mine-new-sector');
  if (t.newPlanetType) s += scoringVp(ctx, 'build-mine-new-planet-type');
  if (t.planet === 'proto' && t.kind === 'normal' && opts?.shipCreditBuild !== true) s += cfg.protoVp;
  if (t.newPlanetType) s += cfg.newPlanetType * expansion;
  if (t.newSector) s += cfg.newSector * expansion;
  if (t.gaiaformerRecover) s += cfg.gaiaformerRecover;
  if (t.asteroid && opts?.asteroidNoGaiaformer !== true) s -= cfg.asteroidPenalty;
  // 联邦凑组：贴单分量养到 7，超过 7 贬值；未达门槛的多分量合流轻罚，达标合流按完成组计值。
  const extraPv = ctx.me.faction === 'bescods' && ctx.me.buildings.pi === 0 && t.planet === 'titanium' ? 2 : 1;
  s += federationPlacementValue(ctx, hexKey, extraPv);
  if (ctx.cfg.federation.bridgeReadiness > 0 || ctx.cfg.federation.futureShapeReadiness > 0) {
    const next = cloneState(ctx.state);
    if (t.kind === 'lantids') next.map[hexKey]!.additionalMine = ctx.seat;
    else next.map[hexKey]!.building = { type: 'mine', player: ctx.seat };
    s += partialFederationBridgeDelta(ctx, next);
    s += futureFederationShapeDelta(ctx, next);
  }
  s += mineFederationReadiness(ctx, hexKey, t.kind);
  // 成长空间：2 格内可殖民空星球数——簇还能扩多大（避免死胡同簇）。
  s += colonizationRoom(ctx, hexKey) * cfg.growthRoom;
  // leech 吸附：默认按对手建筑数，实验可按每个对手最高建筑的净充能收益。
  s += leechOfferValue(ctx, hexKey);
  s += tsDiscountSetupValue(ctx, hexKey, t.kind);
  s -= chargePenalty(ctx, hexKey);
  s += mineFinalProgressValue(ctx, hexKey, t.planet, t.newPlanetType, t.newSector, t.kind);
  if (t.kind === 'lantids' && ctx.me.buildings.pi === 0) s += gainValue(ctx, { knowledge: 2 });
  s += factionMineTriggerValue(ctx, hexKey, t.planet, t.newPlanetType, t.newSector);
  s -= costValue(ctx, { ore: t.ore, credits: t.credits, qic: t.qic });
  s -= mineTechChainLoss(ctx, { type: 'build-mine', hex: hexKey }, opts);
  const human = cfg.humanResidual;
  if (human.unfedNearPv !== 0) {
    let nearPv = 0;
    for (const h of hexesWithinTwo(ctx.state.map, hexKey)) {
      if (h === hexKey) continue;
      const hex = ctx.state.map[h]!;
      if (hex.federations.includes(ctx.seat)) continue;
      if (hex.building?.player === ctx.seat && hex.building.type !== 'sp') {
        nearPv += BUILDING_POWER_VALUE[hex.building.type];
      }
      if (hex.additionalMine === ctx.seat) nearPv += 1;
    }
    s += human.unfedNearPv * nearPv;
  }
  if (human.nearestDistance !== 0) {
    const own = (Object.keys(ctx.state.map) as HexKey[]).filter((h) => {
      if (h === hexKey) return false;
      const hex = ctx.state.map[h]!;
      return hex.building?.player === ctx.seat || hex.additionalMine === ctx.seat;
    });
    const distance = minDistanceToAny(ctx.state.map, own, hexKey);
    if (Number.isFinite(distance)) s += human.nearestDistance * Math.min(12, distance);
  }
  if (t.kind === 'normal' && t.planet === 'gaia') s += human.gaia;
  return s;
}

function scoreGaiaProject(ctx: EvalCtx, hexKey: HexKey, immediate = false, tempRange = 0): number {
  const cfg = ctx.cfg.gaiaProject;
  if (!immediate && ctx.state.round >= 6) return -cfg.lastRoundPenalty;
  const hex = ctx.state.map[hexKey];
  if (hex === undefined) return -100;
  let s = immediate ? ctx.cfg.ship.gaiaImmediate : cfg.base;
  s -= costValue(ctx, { qic: rangeQicCost(ctx, hexKey, tempRange) });
  const triggerMult = immediate ? 0.5 : 0.3;
  s += (scoringVp(ctx, 'build-mine') + scoringVp(ctx, 'build-mine-gaia') +
    ownedTechTriggerVp(ctx, 'build-mine') + ownedTechTriggerVp(ctx, 'build-mine-gaia')) * triggerMult;
  s += countUnits(ctx.state, ctx.seat, 'gaia-planet') === 0 ? cfg.firstGaia : 0;
  s += federationPlacementValue(ctx, hexKey) * (immediate ? 0.8 : 0.5);
  const newPlanetType = !ctx.me.colonizedPlanetTypes.includes('gaia');
  const newSector = hex.sector !== 'interspace' && !ctx.me.colonizedSectors.includes(hex.sector);
  s += mineFinalProgressValue(ctx, hexKey, 'gaia', newPlanetType, newSector) * (immediate ? 0.65 : 0.35);
  s += factionMineTriggerValue(ctx, hexKey, 'gaia', newPlanetType, newSector) * triggerMult;
  if (!immediate) {
    const cost = gaiaProjectCostAtLevel(ctx.me.research.gaia);
    s -= cost * cfg.powerCostRate;
  }
  return s;
}

interface TechChoiceScoreInput {
  techTile?: TechTileId | null;
  advTechTile?: AdvTechTileId;
  coverTechTile?: TechTileId;
  flipToken?: FederationTokenId;
  researchFlipToken?: FederationTokenId;
  research?: ResearchTrack | null;
  track?: ResearchTrack;
  lostPlanetHex?: HexKey;
}

function incomeTechOutletValue(ctx: EvalCtx, choice: TechChoiceScoreInput, source?: Action): number {
  const mult = ctx.cfg.tech.incomeOutletMult;
  if (
    mult === 0 || source === undefined || ctx.state.round > 3 || choice.techTile === undefined || choice.techTile === null ||
    TECH_TILES[choice.techTile].effect.kind !== 'income'
  ) return 0;
  const eligible = (action: Action): boolean => action.type === 'build-mine' ||
    (action.type === 'upgrade' && (action.to === 'ts' || action.to === 'pi')) ||
    (action.type === 'form-federation' && action.token !== 'gleens');
  try {
    let next = applyAction(ctx.state, source, { assumeLegal: true });
    while (next.pending?.kind === 'charge') next = applyAction(next, { type: 'decline-charge' }, { assumeLegal: true });
    if (next.phase !== 'action' || next.pending !== null || next.round >= 6) return 0;
    next.turnHold = null;
    next.currentPlayerIdx = ctx.seat;
    next.passedPlayers = next.passedPlayers.filter((player) => player !== ctx.seat);
    const nextCtx = evalCtx(next, ctx.seat, ctx.cfg);
    const current = enumerateActions(next, ctx.seat).filter(eligible);
    const existing = new Set(current.map((action) => stableStringify(action)));
    let alternative = 0;
    for (const action of current) alternative = Math.max(alternative, scoreGeneric(nextCtx, action));
    const deferred = cloneState(next);
    deferred.round++;
    applyGain(deferred, ctx.seat, totalIncome(deferred, deferred.players[ctx.seat]!));
    const artifactPower = deferred.players[ctx.seat]!.artifacts.filter((artifact) => artifact.id === 'art-pwt').length * 2;
    if (artifactPower > 0) gainPowerTokensToBowl3(deferred.players[ctx.seat]!, artifactPower);
    const deferredCtx = evalCtx(deferred, ctx.seat, ctx.cfg);
    let best = 0;
    for (const action of enumerateActions(deferred, ctx.seat)) {
      if (eligible(action) && !existing.has(stableStringify(action))) best = Math.max(best, scoreGeneric(deferredCtx, action));
    }
    return Math.max(0, best - alternative) * mult;
  } catch {
    return 0;
  }
}

/** 实验室/学院、拿板行动格与飞船拿板共用的候选级科技链估值。 */
function scoreTechChoice(ctx: EvalCtx, choice: TechChoiceScoreInput, source?: Action): number {
  let s = 0;
  if (choice.techTile !== undefined && choice.techTile !== null) {
    s += techTileValue(ctx, choice.techTile);
    if (ctx.state.round <= 3) s += ctx.cfg.tech.earlyTileBonus;
  }
  if (choice.advTechTile !== undefined) {
    s += advTechTileValue(ctx, choice.advTechTile) + ctx.cfg.tech.advPremium - 1;
    if (ctx.state.round <= 3) s += ctx.cfg.tech.earlyAdvancedBonus;
    if (choice.coverTechTile !== undefined) {
      s -= ongoingTechTileValue(ctx, choice.coverTechTile);
    }
  }
  const track = choice.research !== undefined ? choice.research : choice.track;
  if (track !== undefined && track !== null) {
    s += researchLevelValue(ctx, track, ctx.me.research[track] + 1,
      ctx.cfg.tech.acquiredCover && choice.techTile !== undefined && choice.techTile !== null);
    s += lostPlanetShapeValue(ctx, track, ctx.me.research[track] + 1, choice.lostPlanetHex, choice);
    s += scoringVp(ctx, 'research') + ownedTechTriggerVp(ctx, 'research');
  }
  if (choice.flipToken !== undefined) {
    s -= flipTokenCost(ctx, choice.flipToken) - (choice.advTechTile !== undefined ? 1 : 0);
  }
  if (choice.researchFlipToken !== undefined) {
    s -= flipTokenCost(ctx, choice.researchFlipToken);
    if (ctx.state.round <= 3 && advTicketReady(ctx)) s -= ctx.cfg.tech.earlyL5Penalty;
  }
  if (source !== undefined && choice.techTile === 'techlf1') {
    s += immediatePendingValue(ctx, source, 5) - 5;
  }
  if (choice.techTile === 'tech3') s += sourceTech3Value(ctx, source);
  s += incomeTechOutletValue(ctx, choice, source);
  return s;
}

/** 普通族在该格建造/升级会自动扩入旧联邦，不能再为新联邦提供电力。 */
function expandsExistingFederation(ctx: EvalCtx, hexKey: HexKey): boolean {
  if (ctx.me.faction === 'ivits') return false;
  return ctx.state.map[hexKey]?.federations.includes(ctx.seat) === true ||
    mapNeighbors(ctx.state.map, hexKey).some(
      (h) => ctx.state.map[h]?.federations.includes(ctx.seat) === true,
    );
}

function upgradePowerGain(ctx: EvalCtx, hexKey: HexKey, to: BuildingType): number {
  const hex = ctx.state.map[hexKey];
  if (hex?.building === undefined) return 0;
  const before = buildingPowerValue(ctx.state, ctx.seat, hex);
  const after = { ...hex, building: { ...hex.building, type: to } };
  return buildingPowerValue(ctx.state, ctx.seat, after) - before;
}

function firstFederationFocusPenalty(ctx: EvalCtx, hexKey: HexKey): number {
  const weight = ctx.cfg.upgrade.firstFederationFocus;
  if (
    weight === 0 || ctx.me.faction === 'ivits' ||
    ctx.me.federationTokens.some((t) => t.id !== 'gleens' && t.fromTerraformingL5 !== true)
  ) return 0;
  const comps = ownComponents(ctx.state, ctx.seat, { excludeFedAdjacent: true });
  const current = comps.compOf.get(hexKey);
  if (current === undefined || comps.pvs.length < 2) return 0;
  let anchor = 0;
  for (let i = 1; i < comps.pvs.length; i++) {
    if (comps.pvs[i]! > comps.pvs[anchor]!) anchor = i;
  }
  if (anchor === current) return 0;
  const members = comps.pvs.map(() => [] as HexKey[]);
  for (const [hex, id] of comps.compOf) members[id]!.push(hex);
  const distance = federationSatelliteDistance(ctx.state, ctx.seat, members[current]!, members[anchor]!);
  return distance === null ? 0 : Math.max(0, distance - 2) * weight;
}

function federationReadinessScore(satellites: number | null): number {
  return satellites === null ? 0 : Math.max(0, 6 - satellites);
}

function upgradeFederationReadiness(ctx: EvalCtx, hexKey: HexKey, to: BuildingType): number {
  const building = ctx.state.map[hexKey]?.building;
  if (building === undefined) return 0;
  const before = fewestFederationSatellites(ctx.state, ctx.seat);
  const next = cloneState(ctx.state);
  next.map[hexKey]!.building!.type = to;
  if (to === 'pi') next.players[ctx.seat]!.buildings.pi = 0;
  const after = fewestFederationSatellites(next, ctx.seat);
  return (federationReadinessScore(after) - federationReadinessScore(before)) * ctx.cfg.upgrade.federationReadiness;
}

function mineFederationReadiness(ctx: EvalCtx, hexKey: HexKey, kind: MineEstimate['kind']): number {
  const weight = ctx.cfg.mine.federationReadiness;
  if (weight === 0 || nearbyGroupPv(ctx, hexKey, 1) < 4) return 0;
  const before = fewestFederationSatellites(ctx.state, ctx.seat);
  if (before === 0) return 0;
  const next = cloneState(ctx.state);
  const hex = next.map[hexKey]!;
  if (kind === 'lantids') hex.additionalMine = ctx.seat;
  else hex.building = { type: 'mine', player: ctx.seat };
  const after = fewestFederationSatellites(next, ctx.seat);
  return (federationReadinessScore(after) - federationReadinessScore(before)) * weight;
}

function pendingChoiceValue(ctx: EvalCtx, next: GameState): number {
  const kind = next.pending?.kind;
  if (kind !== 'gain-tech-tile' && kind !== 'free-mine') return 0;
  const nextCtx = evalCtx(next, ctx.seat, ctx.cfg);
  let best = 0;
  for (const follow of enumerateActions(next, ctx.seat)) {
    if (follow.type === kind) best = Math.max(best, scoreGeneric(nextCtx, follow));
  }
  return best;
}

function immediatePendingValue(ctx: EvalCtx, source: Action | undefined, fallback: number): number {
  if (source === undefined) return fallback;
  try {
    const next = applyAction(ctx.state, source, { assumeLegal: true });
    return pendingChoiceValue(ctx, next);
  } catch {
    return fallback;
  }
}

function spaceGiantsPiTechValue(ctx: EvalCtx, action: Extract<Action, { type: 'upgrade' }>): number {
  if (ctx.me.faction !== 'space-giants' || action.to !== 'pi') return 0;
  try {
    return pendingChoiceValue(ctx, applyAction(ctx.state, action, { assumeLegal: true }));
  } catch {
    return 0;
  }
}

export function itarsGaiaTechValue(ctx: EvalCtx, state = ctx.state): number {
  const p = state.players[ctx.seat]!;
  if (ctx.cfg.upgrade.itarsGaiaTechMult === 0 || p.faction !== 'itars' || p.buildings.pi !== 0 || p.power.gaia < 4) return 0;
  const pending = cloneState(state);
  pending.pending = { kind: 'itars-gaia', player: ctx.seat };
  const nextCtx = evalCtx(pending, ctx.seat, ctx.cfg);
  let best = 0;
  for (const action of enumerateActions(pending, ctx.seat)) {
    if (action.type === 'itars-gaia-tech') best = Math.max(best, scoreGeneric(nextCtx, action));
  }
  return best * ctx.cfg.upgrade.itarsGaiaTechMult;
}

const AC2_QIC_OUTLET_CACHE = new WeakMap<EvalCtx, number>();

/** 一次性目标只兑现一次；资源型与按轮 VP 行动才按剩余轮数估算。 */
function outletActionUses(ctx: EvalCtx, action: Action): number {
  if (action.type === 'ship-action') {
    const kind = SHIP_ACTIONS[action.action].effect.kind;
    return kind === 'gain' || kind === 'vp-per-planet-type' || kind === 'vp-per-standard-tech-tile' ? ctx.roundsLeft : 1;
  }
  if (action.type === 'qic-action') {
    const kind = BOARD_ACTIONS[action.action].effect.kind;
    return kind === 'gain' || kind === 'vp-per-planet-type' ? ctx.roundsLeft : 1;
  }
  return 1;
}

export function ac2QicOutletValue(ctx: EvalCtx): number {
  const mult = ctx.cfg.upgrade.ac2QicOutletMult;
  if (
    mult === 0 || ctx.me.faction === 'baltaks' || ctx.roundsLeft === 0 || ctx.state.phase !== 'action' ||
    ctx.state.passedPlayers.includes(ctx.seat)
  ) return 0;
  const cached = AC2_QIC_OUTLET_CACHE.get(ctx);
  if (cached !== undefined) return cached;
  const state = cloneState(ctx.state);
  state.pending = null;
  state.turnHold = null;
  state.currentPlayerIdx = ctx.seat;
  state.board.boardActionsUsed = [];
  state.board.shipActionsUsed = [];
  const before = cloneState(state);
  before.players[ctx.seat]!.buildings.ac2 = 1;
  const beforeActions = new Set(
    [...enumerateBoardActions(before, ctx.seat), ...enumerateShipActions(before, ctx.seat)]
      .filter((a) => a.type === 'qic-action' || a.type === 'ship-action')
      .map((a) => stableStringify(a)),
  );
  const p = state.players[ctx.seat]!;
  p.buildings.ac2 = 0;
  p.specialUsed = p.specialUsed.filter((id) => id !== 'ac2');
  p.resources.qic++;
  const nextCtx = evalCtx(state, ctx.seat, ctx.cfg);
  let best = 0;
  for (const action of [...enumerateBoardActions(state, ctx.seat), ...enumerateShipActions(state, ctx.seat)]) {
    if (action.type !== 'qic-action' && action.type !== 'ship-action') continue;
    if (beforeActions.has(stableStringify(action))) continue;
    const uses = outletActionUses(ctx, action);
    best = Math.max(best, scoreGeneric(nextCtx, action) * uses);
  }
  const value = best * mult * 0.6;
  AC2_QIC_OUTLET_CACHE.set(ctx, value);
  return value;
}

function bestUpgradeFollowUp(ctx: EvalCtx, action: Extract<Action, { type: 'upgrade' }>): number {
  const options = upgradeOptionsAfter(ctx, action);
  if (options === null || options.actions.length === 0) return 0;
  const { before, actions } = options;
  const nextCtx: EvalCtx = ctx.cfg.upgrade.followUpNextRound
    ? evalCtx(before, ctx.seat, ctx.cfg)
    : { ...ctx, state: before, me: before.players[ctx.seat]! };
  let best = 0;
  for (const candidate of actions) best = Math.max(best, scoreAction(nextCtx, candidate));
  return best;
}

const BEST_TS_FOLLOW_UP_CACHE = new WeakMap<EvalCtx, number>();

function bestCurrentTsFollowUp(ctx: EvalCtx): number {
  const cached = BEST_TS_FOLLOW_UP_CACHE.get(ctx);
  if (cached !== undefined) return cached;
  let best = 0;
  for (const candidate of enumerateActions(ctx.state, ctx.seat)) {
    if (candidate.type !== 'upgrade' || candidate.to !== 'ts') continue;
    best = Math.max(best, bestUpgradeFollowUp(ctx, candidate));
  }
  BEST_TS_FOLLOW_UP_CACHE.set(ctx, best);
  return best;
}

function mineTechChainLoss(ctx: EvalCtx, action: Extract<Action, { type: 'build-mine' }>, opts?: MineEstimateOptions): number {
  const mult = ctx.cfg.mine.techChainLossMult;
  const maxRound = ctx.cfg.mine.techChainLossMaxRound;
  if (mult === 0 || opts !== undefined || (maxRound > 0 && ctx.state.round > maxRound)) return 0;
  const before = bestCurrentTsFollowUp(ctx);
  if (before <= 0) return 0;
  try {
    const next = applyAction(ctx.state, action, { assumeLegal: true });
    next.pending = null;
    next.turnHold = null;
    next.currentPlayerIdx = ctx.seat;
    next.passedPlayers = next.passedPlayers.filter((player) => player !== ctx.seat);
    const after = bestCurrentTsFollowUp(evalCtx(next, ctx.seat, ctx.cfg));
    return Math.max(0, before - after) * mult;
  } catch {
    return 0;
  }
}

function upgradeFollowUpValue(ctx: EvalCtx, action: Extract<Action, { type: 'upgrade' }>): number {
  const mult = ctx.cfg.upgrade.followUpMult;
  const maxRound = ctx.cfg.upgrade.followUpMaxRound;
  if (mult === 0 || action.to !== 'ts' || (maxRound > 0 && ctx.state.round > maxRound)) return 0;
  const best = bestUpgradeFollowUp(ctx, action);
  return (ctx.cfg.upgrade.followUpRelative ? best - bestCurrentTsFollowUp(ctx) : best) * mult;
}

function colonizationRoom(ctx: EvalCtx, hexKey: HexKey): number {
  let room = 0;
  for (const h of hexesWithinTwo(ctx.state.map, hexKey)) {
    const hex = ctx.state.map[h]!;
    if (hex.additionalMine !== undefined) continue;
    const empty = COLONIZABLE.has(hex.planet) && hex.building === undefined;
    const lantidsTarget = ctx.me.faction === 'lantids' && (
      (hex.building !== undefined && hex.building.player !== ctx.seat &&
        BUILDING_POWER_VALUE[hex.building.type] > 0) ||
      (hex.planet === 'lost' && hex.satelliteOf !== undefined && hex.satelliteOf !== ctx.seat)
    );
    if ((empty || lantidsTarget) && (COLONIZABLE.has(hex.planet) || hex.planet === 'lost')) room++;
  }
  return room;
}

const UPGRADE_LOCATION_ROOM_CACHE = new WeakMap<EvalCtx, Map<BuildingType, number>>();

function upgradeLocationRoomValue(ctx: EvalCtx, hexKey: HexKey, to: BuildingType): number {
  const mult = ctx.cfg.upgrade.locationRoomMult;
  if (mult === 0) return 0;
  let byTarget = UPGRADE_LOCATION_ROOM_CACHE.get(ctx);
  if (byTarget === undefined) {
    byTarget = new Map();
    UPGRADE_LOCATION_ROOM_CACHE.set(ctx, byTarget);
  }
  let best = byTarget.get(to);
  if (best === undefined) {
    best = 0;
    for (const action of enumerateActions(ctx.state, ctx.seat)) {
      if (action.type === 'upgrade' && action.to === to) {
        best = Math.max(best, colonizationRoom(ctx, action.hex));
      }
    }
    byTarget.set(to, best);
  }
  const room = colonizationRoom(ctx, hexKey);
  return (room - Math.max(room, best)) * mult * ctx.cfg.phase[ctx.phase].expansionMult;
}

function beforeExpansionPenalty(ctx: EvalCtx, to: BuildingType): number {
  if (to !== 'ts' && to !== 'lab') return 0;
  const { state, seat, me } = ctx;
  if (state.round > 3 || (me.buildings.ts === 4 && me.buildings.lab === 3)) return 0;
  const mines = Object.values(state.map).filter((hex) => hex.building?.player === seat && hex.building.type === 'mine').length;
  return mines <= FACTIONS[me.faction].startingMines ? ctx.cfg.upgrade.beforeExpansionPenalty : 0;
}

function scoreUpgrade(ctx: EvalCtx, action: Extract<Action, { type: 'upgrade' }>): number {
  const { state, seat } = ctx;
  const p = ctx.me;
  const hexKey = action.hex;
  const to = action.to;
  let s = -beforeExpansionPenalty(ctx, to);
  const cost = upgradeCost(state, seat, hexKey, to);
  s -= costValue(ctx, cost);
  s += upgradeLocationRoomValue(ctx, hexKey, to);
  s -= upgradeChargeOfferPenalty(ctx, action, hexKey);
  s += upgradeIncomeNpv(ctx, hexKey, to);
  s += scoreTechChoice(ctx, action, action);
  if (ctx.cfg.federation.bridgeReadiness > 0 || ctx.cfg.federation.futureShapeReadiness > 0) {
    const next = cloneState(ctx.state);
    next.map[hexKey]!.building!.type = to;
    if (to === 'pi') next.players[ctx.seat]!.buildings.pi = 0;
    s += partialFederationBridgeDelta(ctx, next);
    s += futureFederationShapeDelta(ctx, next);
  }
  const pvGain = upgradePowerGain(ctx, hexKey, to);
  // 只有能参与新联邦的升级才获得组电力价值；扩入旧联邦不算下一联邦进程。
  if (!expandsExistingFederation(ctx, hexKey)) {
    const threshold = federationPowerThreshold(state, seat);
    const before = fedGroupValue(nearbyGroupPv(ctx, hexKey, 0), ctx.cfg.upgrade.pvGain, threshold);
    const after = fedGroupValue(nearbyGroupPv(ctx, hexKey, pvGain), ctx.cfg.upgrade.pvGain, threshold);
    s += ctx.cfg.upgrade.pvGainDelta ? after - before : after;
    if (ctx.cfg.upgrade.federationReadiness > 0) {
      s += upgradeFederationReadiness(ctx, hexKey, to);
    }
  }
  s -= firstFederationFocusPenalty(ctx, hexKey);
  // 贴大惩罚：所在分量超出门槛后，继续堆 pv 是在浪费潜在外援联邦。
  {
    const comps = ownComponents(ctx.state, ctx.seat, { excludeFedAdjacent: true });
    const compId = comps.compOf.get(hexKey);
    if (compId !== undefined) {
      const after = comps.pvs[compId]! + pvGain;
      const threshold = federationPowerThreshold(ctx.state, ctx.seat);
      if (after > threshold) s -= (after - threshold) * 2 * ctx.cfg.phase[ctx.phase].clusterMult;
    }
  }
  if (to === 'ts') {
    if (p.buildings.ts === 4) {
      const mines = Object.values(state.map).filter(
        (hex) => hex.building?.player === seat && hex.building.type === 'mine',
      ).length;
      s += Math.max(0, mines - 4) * ctx.cfg.upgrade.firstTsCatchUp * Math.min(1, ctx.roundsLeft / 3);
    }
    s += ctx.cfg.upgrade.tsBonus;
    s += upgradeFollowUpValue(ctx, action);
    s += advancedOutletPreparationValue(ctx, to);
  }
  if (to === 'lab' && p.buildings.pi > 0) s += ctx.cfg.upgrade.piUnlock * ctx.cfg.upgrade.labPiMult;
  if (to === 'pi') {
    s += ctx.cfg.upgrade.piUnlock;
    if (p.faction === 'itars') {
      s += ctx.cfg.upgrade.itarsPiBonus;
      if (ctx.cfg.upgrade.itarsGaiaTechMult > 0) s += itarsGaiaTechValue(ctx, applyAction(state, action, { assumeLegal: true }));
    }
    if (p.buildings.lab < 3 && state.round <= 3) s += ctx.cfg.upgrade.postLabPiBonus;
    s += spaceGiantsPiTechValue(ctx, action);
    if (p.faction === 'gleens' && (state.board.federationTokens.gleens ?? 0) > 0) {
      s += federationTokenValue(ctx, 'gleens');
      s += scoringVp(ctx, 'form-federation', 1, false);
    }
  }
  if (to === 'ac1' || to === 'ac2') {
    s += ctx.cfg.upgrade.academyBonus;
    // 第二座学院：6o+6c 极贵且 AC2 无收入轨——通常不如升 TS/PI。
    const acOnMap = (p.buildings.ac1 === 0 ? 1 : 0) + (p.buildings.ac2 === 0 ? 1 : 0);
    if (acOnMap >= 1) s -= ctx.cfg.upgrade.secondAcademyPenalty;
  }
  if (to === 'ac2') {
    s += ac2SpecialValue(ctx);
    s += ac2QicOutletValue(ctx);
  }
  if (to === 'ts') s += scoringVp(ctx, 'upgrade-ts') + ownedTechTriggerVp(ctx, 'upgrade-ts');
  if (to === 'pi' || to === 'ac1' || to === 'ac2') s += scoringVp(ctx, 'upgrade-pi-academy');
  if (to === 'lab') s += scoringVp(ctx, 'build-lab');
  if (
    ctx.cfg.final.distanceProgressMult !== 0 &&
    (to === 'pi' || to === 'ac1' || to === 'ac2')
  ) {
    const next = cloneState(state);
    next.map[hexKey]!.building!.type = to;
    const delta =
      finalCount(next, seat, 'pi-academy-distance') -
      finalCount(state, seat, 'pi-academy-distance');
    s += finalProgressValue(ctx, 'pi-academy-distance', delta) *
      ctx.cfg.final.distanceProgressMult;
  }
  return s;
}

const upgradePrices = [
  BUILDING_COST.tsAdjacent, BUILDING_COST.ts, BUILDING_COST.lab, BUILDING_COST.pi, BUILDING_COST.academy,
];

function formationTokenOutletValue(ctx: EvalCtx, action: Extract<Action, { type: 'form-federation' }>): number {
  const mult = ctx.cfg.federation.tokenOutletMult;
  if (mult === 0 || (action.token !== 'fed4' && action.token !== 'fed5')) return 0;
  let next: GameState;
  try {
    next = applyAction(ctx.state, action, { assumeLegal: true });
  } catch {
    return 0;
  }
  const before = ctx.me.resources;
  const after = next.players[ctx.seat]!.resources;
  const newlyAffordable = (cost: { ore: number; credits: number }) =>
    (before.ore < cost.ore || before.credits < cost.credits) &&
    after.ore >= cost.ore && after.credits >= cost.credits;
  // 获得绿面标记也能解锁高级板和 L5。这里只计矿、钱刚好付得起的建筑。
  if (!upgradePrices.some(newlyAffordable)) return 0;
  next.turnHold = null;
  next.currentPlayerIdx = ctx.seat;
  next.passedPlayers = next.passedPlayers.filter((player) => player !== ctx.seat);
  const nextCtx = evalCtx(next, ctx.seat, ctx.cfg);
  const legal = enumerateActions(next, ctx.seat);
  const unlocked = new Set<Action>();
  let bestUnlocked = 0;
  for (const candidate of legal) {
    if (candidate.type !== 'upgrade' || !newlyAffordable(upgradeCost(next, ctx.seat, candidate.hex, candidate.to))) continue;
    unlocked.add(candidate);
    bestUnlocked = Math.max(bestUnlocked, scoreGeneric(nextCtx, candidate));
  }
  if (bestUnlocked === 0) return 0;
  let bestExisting = 0;
  for (const candidate of legal) {
    if (unlocked.has(candidate) || candidate.type === 'form-federation' || candidate.type === 'pass') continue;
    bestExisting = Math.max(bestExisting, scoreGeneric(nextCtx, candidate));
    if (bestExisting >= bestUnlocked) return 0;
  }
  return (bestUnlocked - bestExisting) * mult;
}

function formationMineOutletValue(ctx: EvalCtx, action: Extract<Action, { type: 'form-federation' }>): number {
  const mult = ctx.cfg.federation.mineTokenOutletMult;
  if (mult === 0 || action.token !== 'fed4' || ctx.state.round > 4) return 0;
  const currentMines = new Set(
    enumerateActions(ctx.state, ctx.seat)
      .filter((candidate) => candidate.type === 'build-mine')
      .map((candidate) => stableStringify(candidate)),
  );
  let next: GameState;
  try {
    next = applyAction(ctx.state, action, { assumeLegal: true });
  } catch {
    return 0;
  }
  next.turnHold = null;
  next.currentPlayerIdx = ctx.seat;
  next.passedPlayers = next.passedPlayers.filter((player) => player !== ctx.seat);
  const nextCtx = evalCtx(next, ctx.seat, ctx.cfg);
  let bestExisting = 0;
  let bestNew = 0;
  for (const candidate of enumerateActions(next, ctx.seat)) {
    const key = stableStringify(candidate);
    if (candidate.type === 'build-mine' && !currentMines.has(key)) {
      bestNew = Math.max(bestNew, scoreGeneric(nextCtx, candidate));
    } else if (candidate.type !== 'form-federation' && candidate.type !== 'pass') {
      bestExisting = Math.max(bestExisting, scoreGeneric(nextCtx, candidate));
    }
  }
  return Math.max(0, bestNew - bestExisting) * mult;
}

function formationResearchOutletValue(ctx: EvalCtx, action: Extract<Action, { type: 'form-federation' }>): number {
  const mult = ctx.cfg.federation.knowledgeTokenOutletMult;
  if (mult === 0 || action.token !== 'fed6' || ctx.state.round > 4) return 0;
  const currentResearch = new Set(
    enumerateActions(ctx.state, ctx.seat)
      .filter((candidate) => candidate.type === 'research')
      .map((candidate) => stableStringify(candidate)),
  );
  let next: GameState;
  try {
    next = applyAction(ctx.state, action, { assumeLegal: true });
  } catch {
    return 0;
  }
  next.turnHold = null;
  next.currentPlayerIdx = ctx.seat;
  next.passedPlayers = next.passedPlayers.filter((player) => player !== ctx.seat);
  const nextCtx = evalCtx(next, ctx.seat, ctx.cfg);
  let bestExisting = 0;
  let bestNew = 0;
  for (const candidate of enumerateActions(next, ctx.seat)) {
    const key = stableStringify(candidate);
    if (candidate.type === 'research' && !currentResearch.has(key)) {
      bestNew = Math.max(bestNew, scoreGeneric(nextCtx, candidate));
    } else if (candidate.type !== 'form-federation' && candidate.type !== 'pass') {
      bestExisting = Math.max(bestExisting, scoreGeneric(nextCtx, candidate));
    }
  }
  return Math.max(0, bestNew - bestExisting) * mult;
}

function formationPowerTokenReserveValue(ctx: EvalCtx, action: Extract<Action, { type: 'form-federation' }>): number {
  const mult = ctx.cfg.federation.powerTokenReserveMult;
  if (mult === 0 || (action.token !== 'fed3' && action.token !== 'fedlf8') || ctx.me.faction === 'ivits') return 0;
  const held = ctx.me.federationTokens.filter(
    (token) => token.id !== 'gleens' && token.fromTerraformingL5 !== true,
  ).length;
  const remaining = Math.max(0, ctx.cfg.federation.targetCount - held - 1);
  const p = ctx.me;
  const tokens = powerTokensInCycle(p, ctx.state.config.powerTokenRules);
  const afterSatellites = Math.max(0, tokens - action.satellites.length);
  const deficit = Math.max(0, remaining * 2 - afterSatellites);
  return Math.min(2, deficit) * mult;
}

function formationTokenValue(ctx: EvalCtx, action: Extract<Action, { type: 'form-federation' }>): number {
  const base = federationTokenValue(ctx, action.token);
  switch (FEDERATION_TOKENS[action.token].immediate) {
    case 'tech-tile':
      return base - 6 + immediatePendingValue(ctx, action, 6);
    case 'free-mine-unlimited-range':
    case 'free-mine-3-steps':
      return base - 5.5 + immediatePendingValue(ctx, action, 5.5);
    default:
      return base + formationTokenOutletValue(ctx, action) + formationMineOutletValue(ctx, action) + formationResearchOutletValue(ctx, action) + formationPowerTokenReserveValue(ctx, action);
  }
}

function scoreFormFederation(
  ctx: EvalCtx,
  action: Extract<Action, { type: 'form-federation' }>,
): number {
  const cfg = ctx.cfg.federation;
  let s = cfg.base;
  s += formationTokenValue(ctx, action);
  s += scoringVp(ctx, 'form-federation', 1, false);
  s += cfg.perHex * action.hexes.length;
  if (cfg.componentCost > 0 && action.token !== 'gleens' && ctx.me.faction !== 'ivits') {
    const comps = ownComponents(ctx.state, ctx.seat, { excludeFedAdjacent: true });
    const joined = new Set(action.hexes.map((hex) => comps.compOf.get(hex)).filter((id) => id !== undefined)).size;
    s -= Math.max(0, joined - 2) * cfg.componentCost;
  }
  s -= cfg.satelliteCost * action.satellites.length;
  s += cfg.satelliteProgress * action.satellites.length;
  s += finalProgressValue(ctx, 'structure-fed', action.hexes.length);
  s += finalProgressValue(ctx, 'satellite', action.satellites.length);
  // 第 targetCount 联邦是获胜底线（社区共识）；LF 环境整体分数更高，超出
  // 目标后再多一个也给一半奖励。
  const held = ctx.me.federationTokens.filter(
    (t) => t.id !== 'gleens' && t.fromTerraformingL5 !== true,
  ).length;
  const target = ctx.cfg.federation.targetCount;
  if (held === 0) {
    s += cfg.firstBonus;
    if (action.token !== 'gleens') s -= cfg.firstSatelliteCost * action.satellites.length;
  }
  if (action.token !== 'gleens') s += cfg.earlyBonus * Math.max(0, (4 - ctx.state.round) / 3);
  if (held === target - 1) s += cfg.thirdBonus;
  else if (held >= target && ctx.variant === 'lostFleet') s += cfg.thirdBonus / 2;
  return s;
}

function lostPlanetFinalValue(ctx: EvalCtx, hex: HexKey): number {
  const player = { ...ctx.me, lostPlanetPlaced: true, colonizedPlanetTypes: [...ctx.me.colonizedPlanetTypes] };
  if (!player.colonizedPlanetTypes.includes('lost')) player.colonizedPlanetTypes.push('lost');
  const next: GameState = {
    ...ctx.state,
    map: { ...ctx.state.map, [hex]: { ...ctx.state.map[hex]!, planet: 'lost', satelliteOf: ctx.seat } },
    players: [...ctx.state.players],
  };
  next.players[ctx.seat] = player;
  let value = 0;
  for (const tile of next.board.finalScoring) {
    const condition = FINAL_SCORING[tile]?.condition;
    if (condition === undefined) continue;
    if (condition === 'structure-fed' && next.config.lostPlanetRules === 'standard') {
      for (const key of nearbyFederationAdditions(next, ctx.seat, hex)) {
        const cell = next.map[key]!;
        next.map[key] = { ...cell, federations: [...cell.federations, ctx.seat] };
      }
    }
    value += finalProgressValue(ctx, condition, finalCount(next, ctx.seat, condition) - finalCount(ctx.state, ctx.seat, condition));
  }
  return value;
}

// 同一次决策中，拿板、升级、直接研究的不同载荷可指向同一落点。
const lostPlacementCache = new WeakMap<EvalCtx, Map<HexKey, number>>();

function lostPlanetShapeValue(
  ctx: EvalCtx, track: ResearchTrack, newLevel: number, hex: HexKey | undefined, choice?: TechChoiceScoreInput,
): number {
  if (hex === undefined || RESEARCH_TRACKS[track].levels[newLevel - 1]?.placesLostPlanet !== true) return 0;
  const { range } = lostPlanetAccess(ctx.state, ctx.seat, choice);
  const fee = costValue(ctx, { qic: lostPlanetFees(ctx, range).get(hex) ?? 0 });
  let cache = lostPlacementCache.get(ctx);
  if (cache === undefined) {
    cache = new Map();
    lostPlacementCache.set(ctx, cache);
  }
  const saved = cache.get(hex);
  if (saved !== undefined) return saved - fee;
  const newPlanetType = !ctx.me.colonizedPlanetTypes.includes('lost');
  const newSector = ctx.state.map[hex]!.sector !== 'interspace' && !ctx.me.colonizedSectors.includes(ctx.state.map[hex]!.sector);
  const score = federationPlacementValue(ctx, hex, 1) * ctx.cfg.research.lostPlanetShapeMult + lostPlanetFinalValue(ctx, hex) +
    factionMineTriggerValue(ctx, hex, 'lost', newPlanetType, newSector) +
    scoringVp(ctx, 'build-mine') + ownedTechTriggerVp(ctx, 'build-mine') +
    (newPlanetType ? scoringVp(ctx, 'build-mine-new-planet-type') : 0) +
    (newSector ? scoringVp(ctx, 'build-mine-new-sector') : 0);
  cache.set(hex, score);
  return score - fee;
}

function scoreResearch(ctx: EvalCtx, action: Extract<Action, { type: 'research' }>): number {
  const p = ctx.me;
  const lvl = p.research[action.track];
  let s = researchLevelValue(ctx, action.track, lvl + 1);
  s += lostPlanetShapeValue(ctx, action.track, lvl + 1, action.hex);
  // 集中爬轨拉力：L2 起每步 +1.5——人类 2-3 轨爬高吃里程碑（L3/4/5 各 4vp）
  // 与高级片槽位，六轨撒胡椒是负 EV（里程碑够不着、高级片槽不开）。
  if (lvl >= 2) s += 1.5;
  // 射程等级按真实增量计可及星球；非射程等级是否预付后续射程由 cfg 控制，
  // 每颗新可及星球 ≈ 3 VP 当量（未来建矿净值的一部分）。
  if (action.track === 'nav') {
    const currentRange = rangeOf(p);
    const rangeGain = rangeAtLevel(lvl + 1) - rangeAtLevel(lvl);
    const mult = rangeGain > 0 ? 1 : ctx.cfg.research.navNonRangeMult;
    if (mult > 0) {
      const before = reachablePlanets(ctx.state, ctx.seat, currentRange);
      const after = reachablePlanets(ctx.state, ctx.seat, currentRange + Math.max(1, rangeGain));
      s += (after - before) * 3 * mult;
    }
  }
  s += scoringVp(ctx, 'research') + ownedTechTriggerVp(ctx, 'research');
  s -= 4 * ctx.cfg.resources.knowledge;
  if (action.flipToken !== undefined) {
    s -= flipTokenCost(ctx, action.flipToken);
    // L5 与高级片抢同一张票：已有 L4 轨+可覆盖片时，烧票爬 L5 还要亏掉
    // 高级片机会（12-16 VP 级）——门票留给高级片。
    const hasL4 = Object.values(ctx.me.research).some((l) => l >= 4);
    const covered = new Set(ctx.me.advTechTiles.map((t) => t.covers));
    if (hasL4 && ctx.me.techTiles.some((t) => !covered.has(t))) s -= 6;
    if (ctx.state.round <= 3 && advTicketReady(ctx)) s -= ctx.cfg.tech.earlyL5Penalty;
  }
  return s;
}

const ADV_SLOT_TRACKS: readonly ResearchTrack[] = ['terra', 'nav', 'int', 'gaia', 'eco', 'sci'];

/** 高级片槽位、未翻绿面标记与可覆盖标准片是否齐备。 */
function advTicketReady(ctx: EvalCtx): boolean {
  const p = ctx.me;
  const hasSlot = ctx.state.board.advTechTiles.some((tile, slot) => {
    if (tile === null) return false;
    if (slot < 6) return p.research[ADV_SLOT_TRACKS[slot]!] >= 4;
    return ctx.state.board.scoringExtension === 'ships' ? p.exploredShips.length >= 3 : p.vp >= 25;
  });
  const hasFlip = p.federationTokens.some(
    (t) => !t.flipped && FEDERATION_TOKENS[t.id].flippable === true,
  );
  const covered = new Set(p.advTechTiles.map((t) => t.covers));
  const hasCover = p.techTiles.some((t) => !covered.has(t));
  return hasSlot && hasFlip && hasCover;
}

/** board action（power/qic 格）效果估值。 */
function boardActionEffectValue(
  ctx: EvalCtx,
  id: BoardActionId,
  payload: ActionPayload | undefined,
  source?: Extract<Action, { type: 'power-action' | 'qic-action' }>,
): number {
  const def = BOARD_ACTIONS[id];
  switch (def.effect.kind) {
    case 'gain':
      return gainValue(ctx, ctx.cfg.boardAction.capResourceGains ? cappedResourceGain(ctx, def.effect.gain) : def.effect.gain);
    case 'build-mine':
      return ctx.cfg.boardAction.buildMine;
    case 'gain-tech-tile':
      if (payload?.techTile !== undefined || payload?.advTechTile !== undefined) {
        return scoreTechChoice(ctx, payload, source);
      }
      return advTicketReady(ctx) ? 12 : ctx.cfg.boardAction.gainTechTile;
    case 'rescore-federation': {
      if (payload?.federationToken !== undefined) {
        return federationRescoreValue(ctx, payload.federationToken, false);
      }
      let best = 0;
      for (const t of ctx.me.federationTokens) {
        best = Math.max(best, federationRescoreValue(ctx, t.id, false));
      }
      return best;
    }
    case 'vp-per-planet-type':
      return def.effect.base + def.effect.perType * countUnits(ctx.state, ctx.seat, 'planet-type');
  }
}

const RESOURCE_UNLOCK_TYPES: ReadonlySet<Action['type']> = new Set(['build-mine', 'upgrade', 'form-federation']);
const ORE_MINE_UNLOCK_CACHE = new WeakMap<EvalCtx, number>();

/** 只估新增合法建设/研究行动；清除持闸是为了近似下一次己方主行动，不把该期权当作真实连续行动。 */
function resourceDevelopmentUnlock(
  ctx: EvalCtx,
  action: Extract<Action, { type: 'power-action' | 'qic-action' }>,
): number {
  const mult = ctx.cfg.boardAction.futureUnlockMult;
  const oreUpgradeMult = ctx.cfg.boardAction.oreUpgradeUnlockMult;
  const oreMineMult = ctx.cfg.boardAction.oreMineUnlockMult;
  const researchMult = ctx.cfg.boardAction.researchUnlockMult;
  const incomeResearchMult = ctx.cfg.boardAction.incomeResearchMult;
  const incomeUpgradeMult = ctx.cfg.boardAction.incomeUpgradeMult;
  const strandedOreMult = ctx.cfg.boardAction.strandedOreMult;
  if ((mult === 0 && oreUpgradeMult === 0 && oreMineMult === 0 && researchMult === 0 && incomeResearchMult === 0 && incomeUpgradeMult === 0 && strandedOreMult === 0) || BOARD_ACTIONS[action.action].effect.kind !== 'gain') return 0;
  const oreMineEnabled = oreMineMult > 0 && ctx.cfg.lookahead.resourceMineMult === 0 && action.action === 'power3' && ctx.state.round <= 3 &&
    !enumerateActions(ctx.state, ctx.seat).some((a) => a.type === 'build-mine');
  let oreMineBest: number | undefined;
  if (oreMineEnabled) {
    const cached = ORE_MINE_UNLOCK_CACHE.get(ctx);
    if (cached !== undefined) oreMineBest = cached * oreMineMult;
  }
  let next: GameState;
  try {
    next = applyAction(ctx.state, action, { assumeLegal: true });
  } catch {
    return 0;
  }
  if (next.phase !== 'action' || next.pending !== null) return 0;
  const before = new Set(
    enumerateActions(ctx.state, ctx.seat)
      .filter((a) => RESOURCE_UNLOCK_TYPES.has(a.type))
      .map((a) => stableStringify(a)),
  );
  const beforeResearch = researchMult > 0 || incomeResearchMult > 0
    ? new Set(enumerateActions(ctx.state, ctx.seat)
      .filter((a) => a.type === 'research')
      .map((a) => stableStringify(a)))
    : null;
  next.turnHold = null;
  next.currentPlayerIdx = ctx.seat;
  const nextCtx = evalCtx(next, ctx.seat, ctx.cfg);
  let best = 0;
  let oreUpgradeBest = 0;
  if (oreMineBest === undefined && oreMineEnabled) {
    let bestAlternative = -Infinity;
    for (const candidate of enumerateActions(ctx.state, ctx.seat)) {
      if (candidate.type === 'power-action' && candidate.action === 'power3') continue;
      bestAlternative = Math.max(bestAlternative, scoreGeneric(ctx, candidate));
    }
    let best = 0;
    for (const candidate of enumerateActions(next, ctx.seat)) {
      if (candidate.type !== 'build-mine' || before.has(stableStringify(candidate))) continue;
      best = Math.max(best, scoreGeneric(nextCtx, candidate) - bestAlternative);
    }
    ORE_MINE_UNLOCK_CACHE.set(ctx, best);
    oreMineBest = best * oreMineMult;
  }
  const immediateUpgrades = new Set<string>();
  for (const a of enumerateActions(next, ctx.seat)) {
    const key = stableStringify(a);
    if (incomeUpgradeMult > 0 && a.type === 'upgrade') immediateUpgrades.add(key);
    if (action.action === 'power3' && a.type === 'upgrade' && !before.has(key)) {
      oreUpgradeBest = Math.max(oreUpgradeBest, scoreAction(nextCtx, a));
    }
    if (!RESOURCE_UNLOCK_TYPES.has(a.type) || before.has(key)) continue;
    best = Math.max(best, scoreAction(nextCtx, a));
  }
  let researchBest = 0;
  const immediateResearch = new Set<string>();
  if (beforeResearch !== null) {
    for (const a of enumerateActions(next, ctx.seat)) {
      if (a.type !== 'research') continue;
      const key = stableStringify(a);
      immediateResearch.add(key);
      if (researchMult > 0 && !beforeResearch.has(key)) researchBest = Math.max(researchBest, scoreAction(nextCtx, a));
    }
  }
  let deferredBest = 0;
  if (beforeResearch !== null && incomeResearchMult > 0 && next.round < 6) {
    const deferred = cloneState(next);
    deferred.round++;
    const p = deferred.players[ctx.seat]!;
    const knowledge = totalIncome(deferred, p).knowledge ?? 0;
    gainResources(p, { knowledge });
    const deferredCtx = evalCtx(deferred, ctx.seat, ctx.cfg);
    for (const a of enumerateActions(deferred, ctx.seat)) {
      if (a.type !== 'research') continue;
      const key = stableStringify(a);
      if (beforeResearch.has(key) || immediateResearch.has(key)) continue;
      deferredBest = Math.max(deferredBest, scoreAction(deferredCtx, a));
    }
  }
  let deferredUpgradeBest = 0;
  if (incomeUpgradeMult > 0 && next.round < 6) {
    const deferred = cloneState(next);
    deferred.round++;
    const p = deferred.players[ctx.seat]!;
    const income = totalIncome(deferred, p);
    gainResources(p, { ore: income.ore ?? 0, credits: income.credits ?? 0 });
    const deferredCtx = evalCtx(deferred, ctx.seat, ctx.cfg);
    for (const a of enumerateActions(deferred, ctx.seat)) {
      if (a.type !== 'upgrade') continue;
      const key = stableStringify(a);
      if (before.has(key) || immediateUpgrades.has(key)) continue;
      deferredUpgradeBest = Math.max(deferredUpgradeBest, scoreAction(deferredCtx, a));
    }
  }
  let strandedOre = 0;
  if (
    strandedOreMult > 0 && action.action === 'power3' && ctx.state.round <= 3 &&
    enumerateActions(ctx.state, ctx.seat).some((a) => a.type === 'power-action' && a.action === 'power4')
  ) {
    try {
      const afterCredits = applyAction(ctx.state, { type: 'power-action', action: 'power4' }, { assumeLegal: true });
      afterCredits.turnHold = null;
      afterCredits.currentPlayerIdx = ctx.seat;
      afterCredits.passedPlayers = afterCredits.passedPlayers.filter((player) => player !== ctx.seat);
      const creditCtx = evalCtx(afterCredits, ctx.seat, ctx.cfg);
      let creditBestScore = -Infinity;
      let creditBestType: Action['type'] | null = null;
      for (const candidate of enumerateActions(afterCredits, ctx.seat)) {
        const score = scoreGeneric(creditCtx, candidate);
        if (score > creditBestScore) {
          creditBestScore = score;
          creditBestType = candidate.type;
        }
      }
      if (creditBestType === 'pass') {
        let bestPass = 0;
        let bestNew = 0;
        for (const candidate of enumerateActions(next, ctx.seat)) {
          if (candidate.type === 'pass') bestPass = Math.max(bestPass, scoreGeneric(nextCtx, candidate));
          if (RESOURCE_UNLOCK_TYPES.has(candidate.type) && !before.has(stableStringify(candidate))) {
            bestNew = Math.max(bestNew, scoreGeneric(nextCtx, candidate));
          }
        }
        strandedOre = Math.max(0, bestNew - bestPass) * strandedOreMult;
      }
    } catch {
      // 不能真实结算的资源路径不产生断档加分。
    }
  }
  return best * mult + oreUpgradeBest * oreUpgradeMult + (oreMineBest ?? 0) + researchBest * researchMult + deferredBest * incomeResearchMult + deferredUpgradeBest * incomeUpgradeMult + strandedOre;
}

function evalSpendablePower(p: PlayerState): number {
  return p.power.bowl3 * (p.faction === 'nevlas' && p.buildings.pi === 0 ? 2 : 1) + (p.power.brainstone === 'bowl3' ? 3 : 0);
}

function nextRoundPower(state: GameState, seat: PlayerIndex): void {
  state.round++;
  applyGain(state, seat, totalIncome(state, state.players[seat]!));
  state.players[seat]!.power.bowl3 += state.players[seat]!.artifacts.filter((a) => a.id === 'art-pwt').length * 2;
}

export function powerSavingOpportunity(ctx: EvalCtx, action: Extract<Action, { type: 'power-action' }>): number {
  const mult = ctx.cfg.boardAction.powerSavingMult;
  if (
    mult === 0 || ctx.state.round > 3 || (BOARD_ACTIONS[action.action].cost.power ?? 0) === 0 ||
    evalSpendablePower(ctx.me) >= 7
  ) return 0;
  const saved = cloneState(ctx.state);
  nextRoundPower(saved, ctx.seat);
  if (evalSpendablePower(saved.players[ctx.seat]!) < 7) return 0;
  let spent: GameState;
  try {
    spent = applyAction(ctx.state, action, { assumeLegal: true });
  } catch {
    return 0;
  }
  nextRoundPower(spent, ctx.seat);
  if (evalSpendablePower(spent.players[ctx.seat]!) >= 7) return 0;
  const futureCfg = { ...ctx.cfg, boardAction: { ...ctx.cfg.boardAction, powerSavingMult: 0 } };
  let researchBest = 0;
  try {
    const afterKnowledge = applyAction(saved, { type: 'power-action', action: 'power1' }, { assumeLegal: true });
    afterKnowledge.pending = null;
    afterKnowledge.turnHold = null;
    afterKnowledge.currentPlayerIdx = ctx.seat;
    afterKnowledge.passedPlayers = afterKnowledge.passedPlayers.filter((player) => player !== ctx.seat);
    const nextCtx = evalCtx(afterKnowledge, ctx.seat, futureCfg);
    for (const candidate of enumerateActions(afterKnowledge, ctx.seat)) {
      if (candidate.type === 'research') researchBest = Math.max(researchBest, scoreAction(nextCtx, candidate));
    }
  } catch {
    return 0;
  }
  spent.pending = null;
  spent.turnHold = null;
  spent.currentPlayerIdx = ctx.seat;
  spent.passedPlayers = spent.passedPlayers.filter((player) => player !== ctx.seat);
  const spentCtx = evalCtx(spent, ctx.seat, futureCfg);
  let alternative = 0;
  for (const candidate of enumerateActions(spent, ctx.seat)) {
    if (candidate.type === 'power-action' && candidate.action === 'power1') continue;
    alternative = Math.max(alternative, scoreAction(spentCtx, candidate));
  }
  return Math.max(0, researchBest - alternative) * mult;
}

function scoreBoardAction(
  ctx: EvalCtx,
  id: BoardActionId,
  payload: ActionPayload | undefined,
  action?: Extract<Action, { type: 'power-action' | 'qic-action' }>,
): number {
  const def = BOARD_ACTIONS[id];
  let s = boardActionEffectValue(ctx, id, payload, action);
  const bundleMult = ctx.cfg.boardAction.bundleCoverageMult;
  if (action !== undefined && bundleMult > 0 && def.effect.kind === 'gain' && ctx.state.round <= 3) {
    try {
      const next = applyAction(ctx.state, action, { assumeLegal: true });
      const coverageDelta = developmentBundleCoverage(evalCtx(next, ctx.seat, ctx.cfg)) - developmentBundleCoverage(ctx);
      s += coverageDelta * bundleMult;
    } catch {
      // 无法真实结算时不计组合覆盖增益。
    }
  }
  if (action !== undefined) s += resourceDevelopmentUnlock(ctx, action);
  if (def.effect.kind === 'build-mine' && payload?.hex !== undefined) {
    s += scoreBuildMine(ctx, payload.hex, {
      freeTerraformSteps: def.effect.freeTerraformSteps,
      excludeAsteroid: true,
    }) - mineBaseValue(ctx);
  }
  s -= costValue(ctx, def.cost);
  if (action?.type === 'power-action') s -= powerSavingOpportunity(ctx, action);
  s -= ctx.cfg.boardAction.slotCostPerRound * ctx.state.round;
  return s;
}

/** Tinkering tile 效果估值（choose-tinkering 与 tinkeroids-tile 共用）。 */
function tinkeringTileValue(ctx: EvalCtx, tile: TinkeringTileId): number {
  const R = ctx.cfg.resources;
  switch (tile) {
    case 'tink1':
      return 5;
    case 'tink4':
      return 8;
    case 'tink2':
      return 4 * R.chargePower * (ctx.cfg.charge.tinkeringPhaseMult ? ctx.cfg.phase[ctx.phase].chargeMult : 1);
    case 'tink3':
      return qicUnitValue(ctx);
    case 'tink5':
      return 3 * R.knowledge;
    case 'tink6':
      return 2 * qicUnitValue(ctx);
  }
}

const bestFormationByContext = new WeakMap<EvalCtx, number | null>();

function bestFederationActionScore(ctx: EvalCtx): number | null {
  const cached = bestFormationByContext.get(ctx);
  if (cached !== undefined) return cached;
  let best: number | null = null;
  for (const action of enumerateActions(ctx.state, ctx.seat)) {
    if (action.type !== 'form-federation') continue;
    const score = scoreAction(ctx, action);
    if (best === null || score > best) best = score;
  }
  bestFormationByContext.set(ctx, best);
  return best;
}

function ambasSwapValue(ctx: EvalCtx, payload: ActionPayload | undefined): number {
  if (payload?.hex === undefined) return -2;
  const before = bestFederationActionScore(ctx);
  const next = applyAction(ctx.state, { type: 'special-action', action: 'ambas-swap', payload }, { assumeLegal: true });
  // 下一次主行动可以成联，换位能力已由引擎标为本轮用过。
  next.turnHold = null;
  next.currentPlayerIdx = ctx.seat;
  const after = bestFederationActionScore(evalCtx(next, ctx.seat, ctx.cfg));
  if (after === null) return 0;
  return Math.max(0, after - (before ?? 0));
}

/** 特殊行动估值（科技板/助推器/种族来源）。 */
function scoreSpecialAction(
  ctx: EvalCtx,
  id: SpecialActionId,
  payload: ActionPayload | undefined,
): number {
  const R = ctx.cfg.resources;
  switch (id) {
    case 'tech9':
      return 4 * R.chargePower;
    case 'advtech3':
      return gainValue(ctx, { qic: 1, credits: 5 });
    case 'advtech11':
      return gainValue(ctx, { ore: 3 });
    case 'advtech13':
      return gainValue(ctx, { knowledge: 3 });
    case 'booster4':
    case 'space-giants-mine': {
      let s = ctx.cfg.boardAction.buildMine;
      if (payload?.hex !== undefined) {
        s += scoreBuildMine(ctx, payload.hex, {
          freeTerraformSteps: id === 'space-giants-mine' ? 2 : 1,
          excludeAsteroid: true,
        }) - mineBaseValue(ctx);
      } else {
        s += scoringVp(ctx, 'build-mine') + scoringVp(ctx, 'terraform-step', id === 'space-giants-mine' ? 2 : 1) +
          ownedTechTriggerVp(ctx, 'build-mine') + ownedTechTriggerVp(ctx, 'terraform-step', id === 'space-giants-mine' ? 2 : 1);
      }
      return s;
    }
    case 'booster5':
    case 'gleens-range': {
      const tempRange = id === 'booster5' ? 3 : 2;
      if (payload?.ship !== undefined) return scoreExploreShip(ctx, payload.ship, tempRange);
      if (payload?.hex !== undefined) {
        if (ctx.state.map[payload.hex]?.planet === 'transdim') {
          return scoreGaiaProject(ctx, payload.hex, false, tempRange);
        }
        return scoreBuildMine(ctx, payload.hex, { tempRange }) - mineBaseValue(ctx) + ctx.cfg.ship.specialMineBase;
      }
      return ctx.cfg.ship.range;
    }
    case 'boosterlf4':
      return payload?.hex !== undefined ? scoreGaiaProject(ctx, payload.hex, true) : ctx.cfg.ship.gaiaImmediate;
    case 'ac2':
      return ctx.me.faction === 'baltaks' ? gainValue(ctx, { credits: 4 }) : gainValue(ctx, { qic: 1 });
    case 'ivits-sp': {
      let s = 3;
      if (payload?.hex !== undefined) {
        s += federationPlacementValue(ctx, payload.hex, ctx.cfg.federation.spaceStationPvMult);
        s += finalProgressValue(ctx, 'satellite');
        s -= costValue(ctx, { qic: rangeQicCost(ctx, payload.hex) });
      }
      return s;
    }
    case 'ambas-swap':
      return ambasSwapValue(ctx, payload);
    case 'firaks-down': {
      const upgradeScore = scoringVp(ctx, 'upgrade-ts') + ownedTechTriggerVp(ctx, 'upgrade-ts');
      if (payload?.track !== undefined) {
        const lvl = ctx.me.research[payload.track];
        let s = researchLevelValue(ctx, payload.track, lvl + 1) - 1 + upgradeScore + scoringVp(ctx, 'research') + ownedTechTriggerVp(ctx, 'research');
        s += lostPlanetShapeValue(ctx, payload.track, lvl + 1, payload.lostPlanetHex);
        if (payload.flipToken !== undefined) s -= flipTokenCost(ctx, payload.flipToken);
        return s;
      }
      return upgradeScore - 2;
    }
    case 'bescods-up': {
      const p = ctx.me;
      const track = payload?.track ?? (Object.entries(p.research) as [ResearchTrack, number][]).sort(
        (a, b) => a[1] - b[1],
      )[0]?.[0];
      if (track === undefined) return -2;
      let s = researchLevelValue(ctx, track, p.research[track] + 1) + scoringVp(ctx, 'research') + ownedTechTriggerVp(ctx, 'research');
      s += lostPlanetShapeValue(ctx, track, p.research[track] + 1, payload?.lostPlanetHex);
      if (payload?.flipToken !== undefined) s -= flipTokenCost(ctx, payload.flipToken);
      if (payload?.track === undefined) s -= 2;
      return s;
    }
    case 'moweyds-ring':
      return payload?.hex !== undefined ? powerRingValue(ctx, payload.hex) : 2;
    case 'tinkeroids-tile': {
      const tile = ctx.me.tinkering.current ?? null;
      let s = tile !== null ? tinkeringTileValue(ctx, tile) : 1;
      if ((tile === 'tink1' || tile === 'tink4') && payload?.hex !== undefined) {
        s += scoreBuildMine(ctx, payload.hex, {
          freeTerraformSteps: tile === 'tink1' ? 1 : 3,
          excludeAsteroid: true,
        }) - mineBaseValue(ctx);
      }
      return s;
    }
  }
}

const SHIP_ACADEMY_FOLLOW_UP_CACHE = new WeakMap<EvalCtx, Map<string, number>>();
const CURRENT_ACADEMY_SCORE_CACHE = new WeakMap<EvalCtx, number>();

function currentAcademyScore(ctx: EvalCtx): number {
  const cached = CURRENT_ACADEMY_SCORE_CACHE.get(ctx);
  if (cached !== undefined) return cached;
  let best = 0;
  for (const candidate of enumerateActions(ctx.state, ctx.seat)) {
    if (candidate.type === 'upgrade' && candidate.to === 'ac1') {
      best = Math.max(best, scoreGeneric(ctx, candidate));
    }
  }
  CURRENT_ACADEMY_SCORE_CACHE.set(ctx, best);
  return best;
}

function shipAcademyFollowUpValue(ctx: EvalCtx, action: Extract<Action, { type: 'ship-action' }>): number {
  const mult = ctx.cfg.ship.academyFollowUpMult;
  if (mult === 0 || ctx.state.round > 3 || ctx.state.phase !== 'action') return 0;
  let cache = SHIP_ACADEMY_FOLLOW_UP_CACHE.get(ctx);
  if (cache === undefined) {
    cache = new Map();
    SHIP_ACADEMY_FOLLOW_UP_CACHE.set(ctx, cache);
  }
  const key = stableStringify(action);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  let first: GameState;
  try {
    first = applyAction(ctx.state, action, { assumeLegal: true });
  } catch {
    cache.set(key, 0);
    return 0;
  }
  const completed: GameState[] = [];
  if (first.pending?.kind === 'gain-tech-tile') {
    for (const follow of enumerateActions(first, ctx.seat)) {
      if (follow.type !== 'gain-tech-tile') continue;
      try {
        completed.push(applyAction(first, follow, { assumeLegal: true }));
      } catch {
        // 该科技选择无法结算，保留其他候选。
      }
    }
  } else {
    completed.push(first);
  }
  let best = 0;
  for (const settled of completed) {
    try {
      let next = settled;
      while (next.pending?.kind === 'charge') next = applyAction(next, { type: 'decline-charge' }, { assumeLegal: true });
      if (next.pending !== null) continue;
      next.turnHold = null;
      next.currentPlayerIdx = ctx.seat;
      next.passedPlayers = next.passedPlayers.filter((player) => player !== ctx.seat);
      const nextCtx = evalCtx(next, ctx.seat, ctx.cfg);
      for (const candidate of enumerateActions(next, ctx.seat)) {
        if (candidate.type === 'upgrade' && candidate.to === 'ac1') {
          best = Math.max(best, scoreGeneric(nextCtx, candidate));
        }
      }
    } catch {
      // 后续魔力响应无法结算时不计该路线。
    }
  }
  const value = Math.max(0, best - currentAcademyScore(ctx)) * mult;
  cache.set(key, value);
  return value;
}

export function standardShipTechOption(ctx: EvalCtx): number {
  const mult = ctx.cfg.leaf.shipTechOptionMult;
  if (
    mult === 0 || ctx.state.phase !== 'action' || ctx.state.pending !== null || ctx.state.turnHold !== null ||
    ctx.state.round >= 6 || ctx.state.passedPlayers.includes(ctx.seat) ||
    !ctx.me.exploredShips.includes('rebellion') || ctx.state.board.shipActionsUsed.includes('rebellion:ship-tech-tile') ||
    ctx.me.resources.qic >= 3
  ) return 0;
  const projected = cloneState(ctx.state);
  projected.players[ctx.seat]!.resources.qic = 3;
  const projectedCtx = evalCtx(projected, ctx.seat, ctx.cfg);
  let best = -Infinity;
  for (const action of enumerateActions(projected, ctx.seat)) {
    if (action.type !== 'ship-action' || action.action !== 'ship-tech-tile') continue;
    best = Math.max(best, scoreAction(projectedCtx, action));
  }
  if (!Number.isFinite(best)) return 0;
  let alternative = 0;
  for (const action of enumerateActions(ctx.state, ctx.seat)) {
    if (action.type === 'free-conversion' || action.type === 'burn' || action.type === 'confirm-turn' ||
      (action.type === 'ship-action' && action.action === 'ship-tech-tile')) continue;
    alternative = Math.max(alternative, scoreAction(ctx, action));
  }
  return Math.max(0, best - alternative) * (ctx.me.resources.qic / 3) *
    Math.min(1, ctx.roundsLeft / 3) * mult;
}

function scoreShipAction(ctx: EvalCtx, action: Extract<Action, { type: 'ship-action' }>): number {
  const def = SHIP_ACTIONS[action.action];
  const cfg = ctx.cfg.ship;
  const payload = action.payload;
  let s = 0;
  switch (def.effect.kind) {
    case 'rescore-federation-full': {
      if (payload?.federationToken !== undefined) {
        s = federationRescoreValue(ctx, payload.federationToken, true, action);
      } else {
        s = Math.max(0, ...ctx.me.federationTokens.map((t) => federationRescoreValue(ctx, t.id, true)));
      }
      break;
    }
    case 'vp-per-planet-type':
      s = def.effect.base + def.effect.perType * countUnits(ctx.state, ctx.seat, 'planet-type');
      break;
    case 'gain-tech-tile':
      s = payload !== undefined ? scoreTechChoice(ctx, payload, action) : cfg.gainTechTile;
      break;
    case 'vp-per-standard-tech-tile':
      s = def.effect.base + def.effect.perTile * countUnits(ctx.state, ctx.seat, 'standard-tech-tile');
      break;
    case 'free-upgrade': {
      const to = def.effect.to;
      s = to === 'lab' ? cfg.freeUpgradeLab : cfg.freeUpgradeTs;
      if (payload?.hex !== undefined) {
        s += upgradeIncomeNpv(ctx, payload.hex, to);
        s -= upgradeChargeOfferPenalty(ctx, action, payload.hex);
        if (!expandsExistingFederation(ctx, payload.hex)) {
          s += fedGroupValue(nearbyGroupPv(ctx, payload.hex, upgradePowerGain(ctx, payload.hex, to)), ctx.cfg.upgrade.pvGain, federationPowerThreshold(ctx.state, ctx.seat)) * ctx.cfg.ship.freeUpgradeFederationMult;
        }
      }
      if (to === 'lab') {
        s += scoreTechChoice(ctx, payload ?? {}, action);
        s += shipAcademyFollowUpValue(ctx, action);
        s += scoringVp(ctx, 'build-lab');
      } else {
        s += scoringVp(ctx, 'upgrade-ts') + ownedTechTriggerVp(ctx, 'upgrade-ts');
      }
      break;
    }
    case 'research':
      if (payload?.track !== undefined) {
        s = researchLevelValue(ctx, payload.track, ctx.me.research[payload.track] + 1);
        s += lostPlanetShapeValue(ctx, payload.track, ctx.me.research[payload.track] + 1, payload.lostPlanetHex);
        s += scoringVp(ctx, 'research') + ownedTechTriggerVp(ctx, 'research');
        if (payload.flipToken !== undefined) {
          s -= flipTokenCost(ctx, payload.flipToken);
          if (ctx.state.round <= 3 && advTicketReady(ctx)) s -= ctx.cfg.tech.earlyL5Penalty;
        }
      }
      break;
    case 'gaia-project-immediate':
      s = payload?.hex !== undefined ? scoreGaiaProject(ctx, payload.hex, true) : cfg.gaiaImmediate;
      break;
    case 'range':
      if (payload?.ship !== undefined) {
        s = scoreExploreShip(ctx, payload.ship, def.effect.amount);
      } else if (payload?.hex !== undefined) {
        s = ctx.state.map[payload.hex]?.planet === 'transdim'
          ? scoreGaiaProject(ctx, payload.hex, false, def.effect.amount)
          : scoreBuildMine(ctx, payload.hex, { tempRange: def.effect.amount }) - mineBaseValue(ctx) + cfg.range;
      } else {
        s = cfg.range;
      }
      break;
    case 'gain':
      s = gainValue(ctx, def.effect.gain);
      break;
    case 'build-mine':
      s = cfg.buildMine;
      if (payload?.hex !== undefined) {
        s += scoreBuildMine(ctx, payload.hex, {
          freeTerraformSteps: def.effect.freeTerraformSteps,
          shipCreditBuild: true,
        }) - mineBaseValue(ctx);
      }
      break;
    case 'build-mine-asteroid':
      s = cfg.buildMineAsteroid;
      if (payload?.hex !== undefined) {
        s += scoreBuildMine(ctx, payload.hex, { asteroidNoGaiaformer: true }) - mineBaseValue(ctx);
      }
      break;
  }
  if ((def.cost.qic ?? 0) > 0) s += ownedTechTriggerVp(ctx, 'qic-action');
  s -= costValue(ctx, def.cost);
  s -= ctx.cfg.boardAction.slotCostPerRound * ctx.state.round;
  return s;
}

const SHIP_ACTION_UNLOCK_CACHE = new WeakMap<EvalCtx, Map<ShipId, number>>();
const CURRENT_MAIN_SCORE_CACHE = new WeakMap<EvalCtx, number>();

function currentMainScore(ctx: EvalCtx): number {
  const cached = CURRENT_MAIN_SCORE_CACHE.get(ctx);
  if (cached !== undefined) return cached;
  let best = 0;
  for (const action of enumerateActions(ctx.state, ctx.seat)) {
    if (
      action.type === 'explore-ship' ||
      (action.type === 'ship-action' && action.action === 'ship-range3') ||
      (action.type === 'special-action' && action.action === 'gleens-range')
    ) continue;
    best = Math.max(best, scoreGeneric(ctx, action));
  }
  CURRENT_MAIN_SCORE_CACHE.set(ctx, best);
  return best;
}

export function exploreShipActionUnlockValue(ctx: EvalCtx, ship: ShipId): number {
  const mult = ctx.cfg.explore.actionUnlockMult;
  if (mult === 0 || ctx.state.phase !== 'action' || ctx.state.passedPlayers.includes(ctx.seat)) return 0;
  let cache = SHIP_ACTION_UNLOCK_CACHE.get(ctx);
  if (cache === undefined) {
    cache = new Map();
    SHIP_ACTION_UNLOCK_CACHE.set(ctx, cache);
  }
  const cached = cache.get(ship);
  if (cached !== undefined) return cached;
  const state = cloneState(ctx.state);
  state.pending = null;
  state.turnHold = null;
  state.currentPlayerIdx = ctx.seat;
  state.board.shipActionsUsed = [];
  const boardShip = state.board.ships.find((s) => s.id === ship);
  const slot = boardShip?.shuttleSlots.indexOf(null) ?? -1;
  if (boardShip === undefined || slot < 0) {
    cache.set(ship, 0);
    return 0;
  }
  boardShip.shuttleSlots[slot] = ctx.seat;
  const p = state.players[ctx.seat]!;
  p.shuttles.push({ ship, slot });
  if (!p.exploredShips.includes(ship)) p.exploredShips.push(ship);
  const nextCtx = evalCtx(state, ctx.seat, ctx.cfg);
  let best = 0;
  for (const action of enumerateShipActions(state, ctx.seat)) {
    if (action.type !== 'ship-action' || action.ship !== ship || action.action === 'ship-range3') continue;
    best = Math.max(best, scoreGeneric(nextCtx, action));
  }
  const value = Math.max(0, best - currentMainScore(ctx)) * mult;
  cache.set(ship, value);
  return value;
}

export function rangeQicCost(ctx: EvalCtx, hex: HexKey, tempRange = 0): number {
  const sources = rangeSources(ctx.state, ctx.seat);
  if (sources.length === 0) return 0;
  const need = minDistanceToAny(ctx.state.map, sources, hex) - rangeOf(ctx.me) - tempRange;
  return need > 0 ? Math.ceil(need / 2) : 0;
}

function scoreExploreShip(ctx: EvalCtx, ship: ShipId, tempRange = 0): number {
  const p = ctx.me;
  const vpCost = p.faction === 'baltaks' ? EXPLORE_SHIP_COST_VP_BALTAKS : EXPLORE_SHIP_COST_VP;
  const lowVp = ctx.state.round <= 3 ? Math.min(1, Math.max(0, (10 - p.vp) / 10)) : 0;
  let s = shipUnlockValue(ctx, ship) - vpCost * (1 - ctx.cfg.explore.lowVpCostDiscount * lowVp);
  const target = ctx.state.board.ships.find((candidate) => candidate.id === ship);
  if (target !== undefined) {
    s -= costValue(ctx, { qic: rangeQicCost(ctx, target.hex, tempRange) });
  }
  s += exploreShipActionUnlockValue(ctx, ship);
  // 前期上飞船优先：首船全额 earlyBonus×roundsLeft/5，
  // 第 2 艘减半、第 3 艘 1/4——早上船早解锁行动格/舰载板/第 7 高级槽。
  const shipOrderMult = p.shuttles.length === 0 ? 1 : p.shuttles.length === 1 ? 0.5 : 0.25;
  s += ctx.cfg.explore.earlyShipBonus * Math.min(1, ctx.roundsLeft / 5) * shipOrderMult;
  if (p.shuttles.length === 2 && ctx.state.board.scoringExtension === 'ships') {
    const tile = ctx.state.board.advTechTiles[6];
    if (tile != null) {
      const hasFlip = p.federationTokens.some(
        (t) => !t.flipped && FEDERATION_TOKENS[t.id].flippable === true,
      );
      const covered = new Set(p.advTechTiles.map((t) => t.covers));
      const hasCover = p.techTiles.some((t) => !covered.has(t));
      const readiness = (hasFlip ? 1 : 0.6) * (hasCover ? 1 : 0.7);
      s += (advTechTileValue(ctx, tile) + ctx.cfg.tech.advPremium) * 0.45 * readiness;
    }
  }
  if (p.faction === 'nevlas' || p.faction === 'itars' || p.faction === 'taklons') {
    s -= ctx.cfg.explore.factionPenalty;
  }
  return s;
}

function scoreInspectArtifact(
  ctx: EvalCtx,
  action: Extract<Action, { type: 'inspect-artifact' }>,
): number {
  const p = ctx.me;
  let v = 5;
  switch (action.artifact) {
    case 'art-asteroid':
    case 'art-proto': {
      v = 7;
      const planet = action.artifact === 'art-asteroid' ? 'asteroid' : 'proto';
      if (!p.colonizedPlanetTypes.includes(planet)) {
        v += finalProgressValue(ctx, 'planet-type');
        v += scoringVp(ctx, 'build-mine-new-planet-type', 1, false);
      }
      if (planet === 'asteroid') v += finalProgressValue(ctx, 'asteroid');
      break;
    }
    case 'art-sci':
      v = 3 * p.research.sci;
      break;
    case 'art-gaia':
      v = 3 * p.research.gaia;
      break;
    case 'art-track':
      v = 3 * Object.values(p.research).filter((l) => l >= 3).length;
      break;
    case 'art-planet':
      v = 3 + countUnits(ctx.state, ctx.seat, 'planet-type');
      break;
    case 'art-deep':
      v = 3 * countUnits(ctx.state, ctx.seat, 'deep-space-sector');
      break;
    case 'art-fed':
      v = action.federationToken !== undefined
        ? federationRescoreValue(ctx, action.federationToken, true, action)
        : 0;
      break;
    case 'art-1k1o':
      v = incomeNpv(ctx, { knowledge: 1, ore: 1 });
      break;
    case 'art-pwt':
      v = 2 * ctx.cfg.resources.spendPower * ctx.roundsLeft * ctx.cfg.phase[ctx.phase].incomeMult;
      break;
    case 'art-3c3o':
    case 'art-3k1q':
    case 'art-5c2o':
      v = gainValue(ctx, artifactResourceGain(ctx, action.artifact) ?? {});
      if (ctx.state.round <= 2) v += ctx.cfg.artifact.earlyResourceBonus;
      break;
  }
  return v - artifactPowerCost(ctx);
}

function scorePass(ctx: EvalCtx, action: Extract<Action, { type: 'pass' }>): number {
  const { state, seat } = ctx;
  const p = ctx.me;
  let s = 0;
  if (p.booster !== null) {
    const def = BOOSTERS[p.booster];
    if (def.passVp !== undefined) {
      s += countUnits(state, seat, def.passVp.per) * def.passVp.vp;
    }
  }
  if (ctx.cfg.scoring.advancedPassMult !== 0) {
    for (const tile of p.advTechTiles) {
      const effect = ADV_TECH_TILES[tile.id].effect;
      if (effect.kind === 'pass' && effect.per !== undefined) {
        s += countUnits(state, seat, effect.per) * (effect.perGain?.vp ?? 0) * ctx.cfg.scoring.advancedPassMult;
      }
    }
  }
  // 新助推器只计「新−旧」差值（全额 NPV 会压过一切主行动导致每轮直接 Pass）。
  if (action.booster !== null) {
    const options = { evaluateSpecialAction: scoreAction };
    const newValue = boosterValue(ctx, action.booster, options);
    const oldValue = p.booster !== null ? boosterValue(ctx, p.booster, options) : 0;
    s += newValue - oldValue;
  } else {
    s -= ctx.cfg.pass.lastRoundNaked;
  }
  if (state.passedPlayers.length === 0 && state.round < 6) s += ctx.cfg.pass.firstPassBonus;
  const canAct =
    (p.resources.ore >= 1 && p.resources.credits >= 2 && p.buildings.mine > 0) ||
    p.resources.knowledge >= 4;
  if (canAct) s -= ctx.cfg.pass.tempoPenaltyPerRound * (7 - Math.max(1, state.round));
  if (
    ctx.cfg.pass.researchAvailablePenalty > 0 &&
    enumerateActions(state, seat).some((candidate) => candidate.type === 'research')
  ) {
    s -= ctx.cfg.pass.researchAvailablePenalty;
  }
  return s;
}

/** 烧脑后立即多出的可用魔力行动价值；无新解锁时保留烧脑成本。 */
function scoreBurn(ctx: EvalCtx): number {
  const p = ctx.me;
  const brainstone = p.power.brainstone === 'bowl3' ? 3 : 0;
  const nevlasMult = p.faction === 'nevlas' && p.buildings.pi === 0 ? 2 : 1;
  const now = p.power.bowl3 * nevlasMult + brainstone;
  const after = (p.power.bowl3 + (p.power.brainstone === 'bowl2' ? 3 : 1)) * nevlasMult +
    (p.power.brainstone === 'bowl2' ? 0 : brainstone);
  let best = 0;
  for (const [id, def] of Object.entries(BOARD_ACTIONS) as [BoardActionId, (typeof BOARD_ACTIONS)[BoardActionId]][]) {
    const powerCost = def.cost.power ?? 0;
    if (powerCost <= now || powerCost > after) continue;
    if (ctx.state.board.boardActionsUsed.includes(id)) continue;
    best = Math.max(best, scoreBoardAction(ctx, id, undefined));
  }
  const shipMult = ctx.cfg.ship.burnUnlockMult;
  if (shipMult > 0) {
    const next = applyAction(ctx.state, { type: 'burn' }, { assumeLegal: true });
    for (const action of enumerateActions(next, ctx.seat)) {
      if (action.type !== 'ship-action') continue;
      const cost = SHIP_ACTIONS[action.action].cost.power ?? 0;
      if (cost > now && cost <= after) best = Math.max(best, scoreShipAction(ctx, action) * shipMult);
    }
  }
  if (ctx.cfg.upgrade.itarsGaiaTechMult > 0) {
    const after = applyAction(ctx.state, { type: 'burn' }, { assumeLegal: true });
    best += itarsGaiaTechValue(ctx, after) - itarsGaiaTechValue(ctx);
  }
  return best > 0 ? best : -0.3;
}

export function rawFreeConversionValue(
  ctx: EvalCtx,
  action: Extract<Action, { type: 'free-conversion' }>,
): number {
  const def = FREE_CONVERSIONS[action.conversion];
  let s = gainValue(ctx, def.gain) - costValue(ctx, def.cost);
  if (def.cost.gaiaformer !== undefined) s -= def.cost.gaiaformer * 2;
  return s;
}

function scoreFreeConversion(
  ctx: EvalCtx,
  action: Extract<Action, { type: 'free-conversion' }>,
): number {
  let s = rawFreeConversionValue(ctx, action);
  const floor = ctx.cfg.lookahead.freeConversionFloor;
  if (s < 0 && floor !== null) {
    try {
      const next = applyAction(ctx.state, action, { assumeLegal: true });
      const r = next.players[ctx.seat]!.resources;
      if (r.ore >= 1 && r.credits >= 2) s = Math.max(s, floor);
    } catch {
      // 无法结算的兑换不使用下限补贴。
    }
  }
  return s;
}

function setupFutureMineValue(ctx: EvalCtx, hexKey: HexKey): number {
  const mult = ctx.cfg.setup.futureMineMult;
  if (mult === 0) return 0;
  try {
    const state = applyAction(ctx.state, { type: 'place-initial-mine', hex: hexKey }, { assumeLegal: true });
    const nextCtx: EvalCtx = { ...ctx, state, me: state.players[ctx.seat]! };
    let best = 0;
    for (const hex of Object.keys(state.map) as HexKey[]) {
      if (estimateMine(nextCtx, hex) !== null) best = Math.max(best, scoreBuildMine(nextCtx, hex));
    }
    return best * mult;
  } catch {
    return 0;
  }
}

function setupRegionClusterValue(ctx: EvalCtx, hexKey: HexKey): number {
  if (ctx.cfg.setup.regionCluster === 0) return 0;
  const candidates: number[] = [];
  for (const h of hexesWithin(ctx.state.map, hexKey, 3)) {
    if (h === hexKey) continue;
    const hex = ctx.state.map[h]!;
    if (!COLONIZABLE.has(hex.planet) || hex.building !== undefined || hex.additionalMine !== undefined) continue;
    const satellites = federationSatelliteDistance(ctx.state, ctx.seat, [hexKey], [h], 3);
    if (satellites === null || satellites > 2) continue;
    candidates.push(2 - satellites);
  }
  candidates.sort((a, b) => b - a);
  return (candidates[0] ?? 0) + (candidates[1] ?? 0);
}

function scorePlaceInitialMine(ctx: EvalCtx, hexKey: HexKey): number {
  const { state, seat } = ctx;
  const cfg = ctx.cfg.setup;
  const hex = state.map[hexKey];
  if (hex === undefined) return -100;
  const steps = terraformStepsFor(ctx.me, hex.planet);
  let s = cfg.base - cfg.perTerraformStep * steps;
  const near = hexesWithinTwo(state.map, hexKey);
  for (const h of near) {
    const b = state.map[h]?.building;
    if (b !== undefined && b.player !== seat) s += cfg.nearOpponent;
  }
  const dist = ownClusterDistance(state, seat, hexKey);
  // 初始矿聚拢是联邦的种子：dist≤2 全额、dist≤3 减半（人类开局同区放矿）。
  if (dist !== null && dist <= 2) s += cfg.cluster;
  else if (dist !== null && dist <= 3) s += cfg.cluster / 2;
  if (hex.deepSpace) s += cfg.deepSpace;
  const newPlanetType = !ctx.me.colonizedPlanetTypes.includes(hex.planet);
  const newSector = hex.sector !== 'interspace' && !ctx.me.colonizedSectors.includes(hex.sector);
  s += mineFinalProgressValue(ctx, hexKey, hex.planet, newPlanetType, newSector) * cfg.finalProgressMult;
  if (cfg.shipAccess !== 0) {
    for (const ship of state.board.ships) {
      const distance = minDistanceToAny(state.map, [hexKey], ship.hex);
      if (distance >= 1 && distance <= 3) s += (4 - distance) * cfg.shipAccess;
    }
  }
  if (cfg.fleetRangeCost && state.config.lostFleet && state.board.ships.length > 0) {
    const sources = [...rangeSources(state, seat), hexKey];
    const range = rangeOf(ctx.me);
    const fees = state.board.ships.map(ship => {
      const distance = minDistanceToAny(state.map, sources, ship.hex);
      return Math.max(0, Math.ceil((distance - range) / 2));
    }).sort((a, b) => a - b);
    const nearest = fees.slice(0, shuttlesPerPlayer(state.config.playerCount));
    s -= ctx.cfg.resources.qic * nearest.reduce((sum, fee) => sum + fee, 0) / nearest.length;
  }
  s += setupFutureMineValue(ctx, hexKey);
  s += setupRegionClusterValue(ctx, hexKey) * cfg.regionCluster;
  if (
    ctx.me.faction === 'xenos' && ctx.me.buildings.mine === 6 &&
    cfg.xenosThirdMineMinDistance > 0 && dist !== null && dist < cfg.xenosThirdMineMinDistance
  ) s -= 1000;
  return s;
}

function scoreGainTechTile(
  ctx: EvalCtx,
  action: Extract<Action, { type: 'gain-tech-tile' }>,
): number {
  return scoreTechChoice(ctx, action, action);
}

// ---------------------------------------------------------------------------
// scoreAction 出口
// ---------------------------------------------------------------------------

/** 通用评分（不含族 hook 修正）。 */
function scoreGeneric(ctx: EvalCtx, action: Action): number {
  switch (action.type) {
    case 'build-mine':
      return scoreBuildMine(ctx, action.hex);
    case 'start-gaia-project':
      return scoreGaiaProject(ctx, action.hex);
    case 'upgrade':
      return scoreUpgrade(ctx, action);
    case 'form-federation':
      return scoreFormFederation(ctx, action);
    case 'research':
      return scoreResearch(ctx, action);
    case 'power-action':
    case 'qic-action':
      return scoreBoardAction(ctx, action.action, action.payload, action);
    case 'special-action':
      return scoreSpecialAction(ctx, action.action, action.payload);
    case 'ship-action':
      return scoreShipAction(ctx, action);
    case 'explore-ship':
      return scoreExploreShip(ctx, action.ship);
    case 'inspect-artifact':
      return scoreInspectArtifact(ctx, action);
    case 'pass':
      return scorePass(ctx, action);
    case 'free-conversion':
      return scoreFreeConversion(ctx, action);
    case 'burn':
      return scoreBurn(ctx);
    case 'brainstone-charge':
      return action.destination === 'bowl3' ? 3 : action.destination === 'bowl2' ? 2 : 1;
    case 'charge': {
      const pending = ctx.state.pending;
      if (pending?.kind === 'charge') {
        const offer = pending.queue[0];
        if (offer !== undefined) {
          const mult = ctx.cfg.phase[ctx.phase].chargeMult;
          const actual = previewPassiveCharge(ctx.me, action.amount ?? offer.amount, action, ctx.state.config.taklonsChargeRules ?? 'legacy');
          if (actual.vpCost > 0 && ctx.cfg.charge.passedIncomeCharge && ctx.state.config.lostFleet &&
              ctx.state.round < 6 && ctx.state.passedPlayers.includes(ctx.seat) &&
              !(ctx.me.faction === 'taklons' && ctx.me.buildings.pi === 0)) {
            const income = totalIncome(ctx.state, ctx.me);
            if (incomeCanFullyCharge(ctx.me, income.powerToken ?? 0, income.chargePower ?? 0)) return -actual.vpCost;
          }
          if (ctx.cfg.charge.finalRoundResourceCost && ctx.state.config.lostFleet && ctx.state.round === 6 && actual.vpCost > 0) {
            const resourceGain = finalResourceVp(actual.player) - finalResourceVp(ctx.me);
            // 资源结算已能回本时，接受还保留了本轮花魔力的选择。
            if (resourceGain >= actual.vpCost) return 1;
            if (spendablePower(actual.player) === spendablePower(ctx.me)) return resourceGain - actual.vpCost;
          }
          const value = actual.amount * ctx.cfg.resources.chargePower * mult - actual.vpCost * ctx.cfg.charge.vpCostRate;
          if (ctx.me.faction === 'taklons' && (ctx.state.config.taklonsChargeRules ?? 'legacy') !== 'legacy') {
            const ready = spendablePower(actual.player) - spendablePower(ctx.me);
            // 脑石出 I 区后，下一次从 II 充入 III 可获得三点可花魔力。
            const advancedStone = ctx.me.power.brainstone === 'bowl1' && actual.player.power.brainstone !== 'bowl1';
            return value + ready * ctx.cfg.resources.spendPower +
              (advancedStone ? 2 * ctx.cfg.resources.chargePower * mult : 0) +
              (ctx.me.buildings.pi === 0 ? ctx.cfg.resources.powerToken : 0);
          }
          return value;
        }
      }
      return 0;
    }
    case 'decline-charge':
      return 0;
    case 'place-initial-mine':
      return scorePlaceInitialMine(ctx, action.hex);
    case 'choose-booster':
      return boosterValue(ctx, action.booster, { forSetup: true });
    case 'itars-gaia-tech': {
      if (action.techTile === null && action.advTechTile === undefined) return 0.1;
      return -4 * ctx.cfg.resources.chargePower + scoreTechChoice(ctx, action);
    }
    case 'terrans-gaia-done':
      return terransGaiaStepValue(ctx);
    case 'choose-tinkering':
      return tinkeringTileValue(ctx, action.tile);
    case 'gain-tech-tile':
      return scoreGainTechTile(ctx, action);
    case 'free-mine': {
      if (action.hex === null || ctx.state.pending?.kind !== 'free-mine') return 0;
      return scoreBuildMine(ctx, action.hex, ctx.state.pending.opts);
    }
    case 'income-order':
      // 静态分略偏好让新豆参与充能。
      return action.order === 'tokens-first' ? 0.2 : 0;
    case 'confirm-turn':
      return 0;
  }
}

/** 纯函数快评：通用评分 + 族 hook 修正。 */
export function scoreAction(ctx: EvalCtx, action: Action): number {
  const s = scoreGeneric(ctx, action);
  return ctx.hooks.adjustAction?.(s, action, ctx) ?? s;
}
