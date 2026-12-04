/**
 * cfg 驱动的价值尺度：资源/收入/研究/科技片/联邦标记/助推器 → VP 等值。
 * 逻辑与 v1 heuristic/values.ts 同框架，权重全部从 ctx.cfg 读取（可调参），
 * 并叠加阶段权重（收入贴现、库存贬值）与回合计分板对齐。
 */
import {
  ADV_TECH_TILES,
  BOOSTERS,
  EXPLORE_SHIP_COST_VP,
  EXPLORE_SHIP_COST_VP_BALTAKS,
  ECONOMY_OVERLAY,
  enumerateActions,
  FACTIONS,
  INSPECT_ARTIFACT_COST_POWER,
  FEDERATION_TOKENS,
  FINAL_SCORING,
  RESEARCH_TRACKS,
  ROUND_SCORING,
  TECH_TILES,
  applyAction,
  cloneState,
  colonizedHexes,
  countUnits,
  mapKeys,
  mapNeighbors,
  minDistanceToAny,
  rangeOf,
  shuttlesPerPlayer,
  gainResources,
  upgradeCost,
  type Action,
  type AdvTechTileId,
  type ArtifactId,
  type BoosterId,
  type BuildingType,
  type FederationTokenId,
  type GameState,
  type HexKey,
  type PlayerIndex,
  type PlayerState,
  type ResearchTrack,
  type ResourceGain,
  type ScoringTileId,
  type ShipId,
  type SpecialActionId,
  type TechTileId,
  type TechTrigger,
  powerTokensInCycle,
} from '@gaia/engine';
import { evalCtx, type EvalCtx } from './context.js';
import { advancedTrackFit, trackContextValue } from './track-synergy.js';
import { federationPowerThreshold, fewestFederationSatellites } from './federation-connectivity.js';

function oreUnitValue(ctx: EvalCtx): number {
  const cfg = ctx.cfg.resources;
  if (cfg.oreScarcity === 0 || ctx.state.round > 3) return cfg.ore;
  let hasTs = false;
  let hasLab = false;
  for (const hex of Object.values(ctx.state.map)) {
    if (hex.building?.player !== ctx.seat) continue;
    if (hex.building.type === 'ts') hasTs = true;
    if (hex.building.type === 'lab') hasLab = true;
  }
  const target = hasLab || (hasTs && ctx.me.faction === 'bescods') ? 6 : hasTs ? 3 : 5;
  const shortage = Math.max(0, target - ctx.me.resources.ore) / target;
  return cfg.ore * (1 + cfg.oreScarcity * shortage);
}

/** 信用库存的累计 VP 等值；前三轮超出阈值的部分按统一边际折价计。 */
export function creditStockValue(ctx: EvalCtx, credits = ctx.me.resources.credits): number {
  const cfg = ctx.cfg.resources;
  const discount = ctx.state.round <= 3 ? cfg.creditGlutDiscount : 0;
  return cfg.credits * (credits - discount * Math.max(0, credits - cfg.creditGlutThreshold));
}

export function qicUnitValue(ctx: EvalCtx): number {
  return ctx.cfg.resources.qic * ctx.cfg.phase[ctx.phase].qicMult;
}

/** 结构化奖励 → VP 等值。 */
export function gainValue(ctx: EvalCtx, gain: ResourceGain): number {
  const R = ctx.cfg.resources;
  let v = 0;
  if (gain.vp !== undefined) v += gain.vp * R.vp;
  if (gain.ore !== undefined) v += gain.ore * oreUnitValue(ctx);
  if (gain.credits !== undefined) {
    v += creditStockValue(ctx, ctx.me.resources.credits + gain.credits) - creditStockValue(ctx);
  }
  if (gain.knowledge !== undefined) v += gain.knowledge * R.knowledge;
  if (gain.qic !== undefined) v += gain.qic * qicUnitValue(ctx);
  if (gain.powerToken !== undefined) v += gain.powerToken * R.powerToken;
  if (gain.chargePower !== undefined) v += gain.chargePower * R.chargePower;
  if (gain.gaiaformer !== undefined) v += gain.gaiaformer * R.gaiaformer;
  return v;
}

/** 费用（power/qic/ore/credits/knowledge）→ VP 等值；power 按 III 区花费价。 */
export function costValue(
  ctx: EvalCtx,
  cost: {
    power?: number;
    gaiaPower?: number;
    powerTokenFromBowl3?: number;
    qic?: number;
    ore?: number;
    credits?: number;
    knowledge?: number;
  },
): number {
  const R = ctx.cfg.resources;
  let v = 0;
  const nevlasPi = ctx.me.faction === 'nevlas' && ctx.me.buildings.pi === 0;
  if (cost.power !== undefined) {
    v += (nevlasPi ? Math.ceil(cost.power / 2) : cost.power) * R.spendPower;
  }
  if (cost.gaiaPower !== undefined) v += cost.gaiaPower * R.powerToken;
  if (cost.powerTokenFromBowl3 !== undefined) {
    v += cost.powerTokenFromBowl3 * (nevlasPi ? 2 * R.spendPower : R.powerToken);
  }
  if (cost.qic !== undefined) v += cost.qic * qicUnitValue(ctx);
  if (cost.ore !== undefined) v += cost.ore * oreUnitValue(ctx);
  if (cost.credits !== undefined) {
    v += creditStockValue(ctx) - creditStockValue(ctx, ctx.me.resources.credits - cost.credits);
  }
  if (cost.knowledge !== undefined) v += cost.knowledge * R.knowledge;
  return v;
}

/** 加总 ResourceGain 数组。 */
function sumGains(gains: (ResourceGain | undefined | null)[]): ResourceGain {
  const out: Required<Omit<ResourceGain, 'vp'>> & { vp: number } = {
    vp: 0, ore: 0, credits: 0, knowledge: 0, qic: 0, powerToken: 0, chargePower: 0, gaiaformer: 0,
  };
  for (const g of gains) {
    if (g == null) continue;
    if (g.vp !== undefined) out.vp += g.vp;
    if (g.ore !== undefined) out.ore += g.ore;
    if (g.credits !== undefined) out.credits += g.credits;
    if (g.knowledge !== undefined) out.knowledge += g.knowledge;
    if (g.qic !== undefined) out.qic += g.qic;
    if (g.powerToken !== undefined) out.powerToken += g.powerToken;
    if (g.chargePower !== undefined) out.chargePower += g.chargePower;
    if (g.gaiaformer !== undefined) out.gaiaformer += g.gaiaformer;
  }
  return out;
}

/** 当前库存对基础建矿、真实升级路径与下一次研究的组合覆盖程度。 */
export function developmentBundleCoverage(ctx: EvalCtx): number {
  const p = ctx.me;
  const targets: { ore: number; credits: number }[] = [];
  if (p.buildings.mine > 0) targets.push({ ore: 1, credits: 2 });
  for (const hexKey of mapKeys(ctx.state.map)) {
    const hex = ctx.state.map[hexKey]!;
    const type = hex.building?.type;
    if (hex.building?.player !== ctx.seat) continue;
    let next: Parameters<typeof upgradeCost>[3][] = [];
    if (type === 'mine') next = ['ts'];
    if (type === 'ts') next = ctx.me.faction === 'bescods' ? ['ac1', 'ac2'] : ['lab'];
    if (type === 'lab') next = ctx.me.faction === 'bescods' ? ['pi'] : ['pi', 'ac1', 'ac2'];
    for (const to of next) {
      if (p.buildings[to] <= 0) continue;
      const cost = upgradeCost(ctx.state, ctx.seat, hexKey, to);
      targets.push({ ore: cost.ore, credits: cost.credits });
    }
  }
  const building = targets.length === 0 ? 1 : Math.max(...targets.map((cost) =>
    (Math.min(1, p.resources.ore / cost.ore) + Math.min(1, p.resources.credits / cost.credits)) / 2,
  ));
  const research = Object.values(p.research).some((level) => level < 5)
    ? Math.min(1, p.resources.knowledge / 4)
    : 1;
  return (building + research) / 2;
}

/** 每轮总收入（基础收入 + 面板揭开轨 + 研究轨 + 科技片/高级片 + 助推器 + 圣器）。 */
export function totalIncome(state: GameState, p: PlayerState): ResourceGain {
  const track = FACTIONS[p.faction].incomeTrack;
  const gains: (ResourceGain | undefined | null)[] = [FACTIONS[p.faction].baseIncome];
  if (state.config.lostFleet && p.faction === 'lantids') gains.push({ powerToken: 1 });
  const minesPlaced = 8 - p.buildings.mine;
  for (let i = 0; i < minesPlaced; i++) gains.push(track.mine[i]);
  const tsPlaced = 4 - p.buildings.ts;
  for (let i = 0; i < tsPlaced; i++) gains.push(track.ts[i]);
  const labsPlaced = 3 - p.buildings.lab;
  for (let i = 0; i < labsPlaced; i++) gains.push(track.lab[i]);
  if (p.buildings.pi === 0) gains.push(track.pi);
  if (p.buildings.ac1 === 0) gains.push(track.ac1);
  for (const t of Object.keys(p.research) as ResearchTrack[]) {
    const lvl = p.research[t];
    if (lvl >= 1) gains.push(researchIncomeAt(state, t, lvl));
  }
  const covered = new Set(p.advTechTiles.map((t) => t.covers));
  for (const id of p.techTiles) {
    if (covered.has(id)) continue;
    const e = TECH_TILES[id].effect;
    if (e.kind === 'income') gains.push(e.gain);
  }
  for (const t of p.advTechTiles) {
    const e = ADV_TECH_TILES[t.id].effect;
    if (e.kind === 'income') gains.push(e.gain);
  }
  if (p.booster !== null) gains.push(BOOSTERS[p.booster].income);
  const art1k1o = p.artifacts.filter((a) => a.id === 'art-1k1o').length;
  if (art1k1o > 0) gains.push({ knowledge: art1k1o, ore: art1k1o });
  return sumGains(gains);
}

/** 收入类奖励的 NPV（剩余轮数衰减 × 阶段收入权重；最后 1 轮归零）。 */
export function incomeNpv(ctx: EvalCtx, gain: ResourceGain): number {
  return gainValue(ctx, gain) * ctx.roundsLeft * ctx.cfg.phase[ctx.phase].incomeMult;
}

/**
 * LF 登船费门槛拉力：vp 低于登船费且还有穿梭机可派时，
 * VP 收益加权 1 + (cost−vp)/cost×vpDeficitPull——优先把分攒到 5 早上船。
 * 规则要求足额支付（引擎在 vp<5 时直接禁枚举 explore-ship），所以只能靠
 * 抬高 VP 收益让 AI 主动跨线。基础变体/已达标/穿梭机用完 → 1。
 */
export function vpPullMult(ctx: EvalCtx): number {
  if (ctx.variant !== 'lostFleet') return 1;
  const pull = ctx.cfg.explore.vpDeficitPull;
  if (pull <= 0) return 1;
  const p = ctx.me;
  const cost = p.faction === 'baltaks' ? EXPLORE_SHIP_COST_VP_BALTAKS : EXPLORE_SHIP_COST_VP;
  if (p.vp >= cost) return 1;
  if (p.shuttles.length >= shuttlesPerPlayer(ctx.state.config.playerCount)) return 1;
  return 1 + (pull * (cost - p.vp)) / cost;
}

/** 即时资源奖励的实际增量：保留其它效果，按库存上限与 Gleens QIC→矿结算资源。 */
export function cappedResourceGain(ctx: EvalCtx, gain: ResourceGain): ResourceGain {
  const before = ctx.me.resources;
  const player = { ...ctx.me, resources: { ...before } };
  gainResources(player, gain);
  return {
    ...gain,
    credits: player.resources.credits - before.credits,
    ore: player.resources.ore - before.ore,
    knowledge: player.resources.knowledge - before.knowledge,
    qic: player.resources.qic - before.qic,
  };
}

/** 一次性资源圣器的实际增量：复用引擎上限与 Gleens QIC→矿结算。 */
export function artifactResourceGain(ctx: EvalCtx, artifact: ArtifactId): ResourceGain | null {
  const nominal = artifact === 'art-3c3o' ? { credits: 3, ore: 3 }
    : artifact === 'art-3k1q' ? { knowledge: 3, qic: 1 }
      : artifact === 'art-5c2o' ? { credits: 5, ore: 2 }
        : null;
  if (nominal === null) return null;
  return cappedResourceGain(ctx, nominal);
}

/** 检视圣器按 I→II→III、最后弃脑石的顺序计价。 */
export function artifactPowerCost(ctx: EvalCtx): number {
  const p = ctx.me;
  let rest = INSPECT_ARTIFACT_COST_POWER;
  const bowl1 = Math.min(rest, p.power.bowl1);
  rest -= bowl1;
  const bowl2 = Math.min(rest, p.power.bowl2);
  rest -= bowl2;
  const bowl3 = Math.min(rest, p.power.bowl3);
  rest -= bowl3;
  const R = ctx.cfg.resources;
  let cost = (bowl1 + bowl2) * R.powerToken + bowl3 * R.spendPower;
  if (rest > 0 && p.power.brainstone !== 'none' && p.power.brainstone !== 'gaia') {
    rest -= 1;
    cost += p.power.brainstone === 'bowl3' ? 3 * R.spendPower : R.powerToken;
  }
  return cost + rest * 3 * R.chargePower;
}

/** 探索某艘船解锁的独特价值；探索评分与叶估值共用，避免只按船名排序。 */
export function shipUnlockValue(ctx: EvalCtx, ship: ShipId): number {
  let v = ctx.cfg.explore.valuePerRoundLeft * ctx.roundsLeft;
  const base = v;
  const specificMult = ctx.cfg.explore.shipSpecificMult;
  if (specificMult === 0) return base;
  const timeMult = Math.min(1, ctx.roundsLeft / 5);
  const hasFinal = (condition: string): boolean =>
    ctx.state.board.finalScoring.some((id) => FINAL_SCORING[id]?.condition === condition);
  switch (ship) {
    case 'twilight': {
      const twilight = ctx.state.board.ships.find((s) => s.id === 'twilight');
      let bestArtifact = 0;
      for (const artifact of twilight?.artifacts ?? []) {
        let value = 0;
        switch (artifact.id) {
          case 'art-1k1o': value = incomeNpv(ctx, { knowledge: 1, ore: 1 }); break;
          case 'art-pwt': value = 2 * ctx.cfg.resources.spendPower * ctx.roundsLeft * ctx.cfg.phase[ctx.phase].incomeMult; break;
          case 'art-3c3o':
          case 'art-3k1q':
          case 'art-5c2o': value = gainValue(ctx, artifactResourceGain(ctx, artifact.id) ?? {}); break;
          case 'art-asteroid':
          case 'art-proto': value = 7; break;
          default: break;
        }
        if (ctx.state.round <= 2 && (artifact.id === 'art-3c3o' || artifact.id === 'art-3k1q' || artifact.id === 'art-5c2o')) {
          value += ctx.cfg.artifact.earlyResourceBonus;
        }
        bestArtifact = Math.max(bestArtifact, value);
      }
      const p = ctx.me;
      const tokens = powerTokensInCycle(p, ctx.state.config.powerTokenRules);
      const readiness = Math.min(1, tokens / INSPECT_ARTIFACT_COST_POWER);
      v += Math.max(0, bestArtifact - artifactPowerCost(ctx)) * 0.35 * readiness * timeMult;
      break;
    }
    case 'rebellion': {
      const covered = new Set(ctx.me.advTechTiles.map((t) => t.covers));
      const hasCover = ctx.me.techTiles.some((t) => !covered.has(t));
      const hasL4 = Object.values(ctx.me.research).some((level) => level >= 4);
      v += (2 + (hasCover && hasL4 ? 4 : 0)) * timeMult;
      break;
    }
    case 'tfmars':
      v += (2 + (hasFinal('gaia') ? 2 : 0)) * timeMult;
      break;
    case 'eclipse':
      v += (2.5 + (hasFinal('asteroid') ? 3 : 0)) * timeMult;
      break;
  }
  const techTiles = ctx.state.board.ships.find((s) => s.id === ship)?.techTiles ?? [];
  if (techTiles.length > 0) {
    v += Math.max(...techTiles.map((tile) => techTileValue(ctx, tile))) * 0.15 * timeMult;
  }
  return base + (v - base) * specificMult;
}

// ---------------------------------------------------------------------------
// 回合计分板
// ---------------------------------------------------------------------------

/** 本轮计分板（无则 null）。 */
export function roundTile(state: GameState) {
  const id = state.board.roundScoring[state.round - 1];
  return id !== undefined ? ROUND_SCORING[id] : null;
}

/**
 * 计分板触发的 VP：本轮全额 + 下一轮按 nextRoundMult 折算预期
 * （下轮局面未到，兑现不确定——但行动若可延续到下轮仍有价值）。
 * includeNextRound=false 用于不会在下一轮自然重触发的一次性行动。
 * LF 登船费门槛内叠 vpPullMult（攒分期 VP 更值钱）。
 */
export function scoringVp(ctx: EvalCtx, on: string, times = 1, includeNextRound = true): number {
  let v = 0;
  const cur = roundTile(ctx.state);
  if (cur !== null && cur.trigger.on === on) v += cur.trigger.vp * times * ctx.cfg.scoring.currentRoundMult;
  if (includeNextRound && ctx.state.round < 6) {
    const nextId: ScoringTileId | undefined = ctx.state.board.roundScoring[ctx.state.round];
    const next = nextId !== undefined ? ROUND_SCORING[nextId] : null;
    if (next !== null && next.trigger.on === on) {
      v += next.trigger.vp * times * ctx.cfg.scoring.nextRoundMult;
    }
  }
  return v * vpPullMult(ctx);
}

/** 已持有科技片在当前行动上的即时 VP；被高级片覆盖的标准板失效。 */
export function ownedTechTriggerVp(ctx: EvalCtx, on: TechTrigger, times = 1): number {
  const covered = new Set(ctx.me.advTechTiles.map((t) => t.covers));
  let v = 0;
  for (const id of ctx.me.techTiles) {
    if (covered.has(id)) continue;
    const effect = TECH_TILES[id].effect;
    if (effect.kind === 'trigger' && effect.on === on) v += effect.gain?.vp ?? 0;
  }
  for (const tile of ctx.me.advTechTiles) {
    const effect = ADV_TECH_TILES[tile.id].effect;
    if (effect.kind === 'trigger' && effect.on === on) v += effect.gain?.vp ?? 0;
  }
  return v * times * vpPullMult(ctx);
}

// ---------------------------------------------------------------------------
// 研究升级估值
// ---------------------------------------------------------------------------

/** 轨 eff 的 terraform 每步 ore 费（缺省沿低级/基础值）。 */
function terraformCostAtLevel(track: ResearchTrack, level: number): number {
  let cost = 3;
  if (track !== 'terra') return cost;
  for (let i = 0; i < level; i++) {
    const c = RESEARCH_TRACKS.terra.levels[i]?.terraformCostPerStep;
    if (c !== undefined) cost = c;
  }
  return cost;
}

export function gaiaProjectCostAtLevel(level: number): number {
  let cost = 6;
  for (let i = 0; i < level; i++) {
    const next = RESEARCH_TRACKS.gaia.levels[i]?.gaiaProjectCost;
    if (next !== undefined) cost = next;
  }
  return cost;
}

/** nav 轨 level 的基础射程。 */
export function rangeAtLevel(level: number): number {
  let range = 1;
  for (let i = 0; i < level; i++) {
    const r = RESEARCH_TRACKS.nav.levels[i]?.range;
    if (r !== undefined) range = r;
  }
  return range;
}

export function terransGaiaStepValue(ctx: EvalCtx): number {
  const p = ctx.me;
  if (p.faction !== 'terrans' || p.buildings.pi !== 0 || ctx.state.round >= 6) return 0;
  return p.power.gaia * ctx.cfg.resources.chargePower * ctx.cfg.phase[ctx.phase].chargeMult * ctx.cfg.leaf.terransGaiaRecoveryMult;
}

/** 高级片槽位 → 研究轨（与 engine tech.ts 的 TRACKS 同序；槽 6 为 LF 扩展条）。 */
const ADV_SLOT_TRACKS: readonly ResearchTrack[] = ['terra', 'nav', 'int', 'gaia', 'eco', 'sci'];

export function techOutletReadiness(ctx: EvalCtx): number {
  const p = ctx.me;
  let hasUpgrade = false;
  for (const key of mapKeys(ctx.state.map)) {
    const hex = ctx.state.map[key]!;
    const building = hex.building;
    if (building?.player !== ctx.seat) continue;
    if (building.type === 'ts') {
      const power = p.power.bowl3 * (p.faction === 'nevlas' && p.buildings.pi === 0 ? 2 : 1) +
        (p.power.brainstone === 'bowl3' ? 3 : 0);
      if (
        p.exploredShips.includes('twilight') && !ctx.state.board.shipActionsUsed.includes('twilight:ship-upgrade-ts-lab') &&
        p.resources.ore >= 2 && power >= 3
      ) return 1;
      if (p.buildings.lab > 0 && p.resources.ore >= 3 && p.resources.credits >= 5) return 1;
      if (p.faction === 'bescods' && (p.buildings.ac1 > 0 || p.buildings.ac2 > 0) && p.resources.ore >= 6 && p.resources.credits >= 6) return 1;
      hasUpgrade ||= p.buildings.lab > 0 || (p.faction === 'bescods' && (p.buildings.ac1 > 0 || p.buildings.ac2 > 0));
    }
    if (building.type === 'lab') {
      if ((p.buildings.ac1 > 0 || p.buildings.ac2 > 0) && p.resources.ore >= 6 && p.resources.credits >= 6) return 1;
      hasUpgrade ||= p.buildings.ac1 > 0 || p.buildings.ac2 > 0;
    }
    if (building.type === 'ts' && p.faction !== 'bescods' && p.buildings.pi > 0 && p.resources.ore >= 4 && p.resources.credits >= 6 && p.faction === 'space-giants') return 1;
  }
  if (
    p.resources.qic >= 3 && p.exploredShips.includes('rebellion') &&
    !ctx.state.board.shipActionsUsed.includes('rebellion:ship-tech-tile')
  ) return 1;
  if (!ctx.state.config.lostFleet && p.resources.qic >= 4 && !ctx.state.board.boardActionsUsed.includes('qic1')) return 1;
  let readiness = hasUpgrade ? 0.65 : 0.3;
  if (ctx.cfg.tech.outletDiscount === 0) return readiness;
  const ratio = (value: number, cost: number): number => Math.min(1, value / cost);
  for (const key of mapKeys(ctx.state.map)) {
    const hex = ctx.state.map[key]!;
    const building = hex.building;
    if (building?.player !== ctx.seat) continue;
    if (building.type === 'ts') {
      if (p.buildings.lab > 0) {
        readiness = Math.max(readiness, (ratio(p.resources.ore, 3) + ratio(p.resources.credits, 5)) / 2);
      }
      if (p.exploredShips.includes('twilight') && !ctx.state.board.shipActionsUsed.includes('twilight:ship-upgrade-ts-lab')) {
        const power = p.power.bowl3 * (p.faction === 'nevlas' && p.buildings.pi === 0 ? 2 : 1) +
          (p.power.brainstone === 'bowl3' ? 3 : 0);
        readiness = Math.max(readiness, (ratio(p.resources.ore, 2) + ratio(power, 3)) / 2);
      }
    }
    if (building.type === 'lab' && (p.buildings.ac1 > 0 || p.buildings.ac2 > 0)) {
      readiness = Math.max(readiness, (ratio(p.resources.ore, 6) + ratio(p.resources.credits, 6)) / 2);
    }
  }
  if (p.exploredShips.includes('rebellion') && !ctx.state.board.shipActionsUsed.includes('rebellion:ship-tech-tile')) {
    readiness = Math.max(readiness, ratio(p.resources.qic, 3));
  }
  return readiness;
}

export function unlockedAdvancedTileValue(ctx: EvalCtx): number {
  let best = 0;
  ctx.state.board.advTechTiles.forEach((tile, slot) => {
    if (tile === null) return;
    const track = ADV_SLOT_TRACKS[slot];
    const unlocked = track !== undefined
      ? ctx.me.research[track] >= 4
      : ctx.state.board.scoringExtension === 'ships'
        ? ctx.me.exploredShips.length >= 3
        : ctx.me.vp >= 25;
    if (unlocked) best = Math.max(best, advTechTileValue(ctx, tile));
  });
  return best;
}

export function advancedOutletPreparationValue(ctx: EvalCtx, to: BuildingType): number {
  if (to !== 'ts' || ctx.cfg.tech.outletWeight <= 0) return 0;
  const hasFlip = ctx.me.federationTokens.some(
    (t) => !t.flipped && FEDERATION_TOKENS[t.id].flippable,
  );
  const covered = new Set(ctx.me.advTechTiles.map((t) => t.covers));
  if (!hasFlip || !ctx.me.techTiles.some((id) => !covered.has(id))) return 0;
  const before = techOutletReadiness(ctx);
  if (before >= 1) return 0;
  return unlockedAdvancedTileValue(ctx) * ctx.cfg.tech.unlockMult *
    ctx.cfg.tech.outletWeight * (0.65 - before);
}

/**
 * 首张绿面票（高级片入场券）的期望价值：当前接近开启（对应轨 L3+）的槽位里
 * 最佳高级片估值 ×0.7（兑现概率——还要凑拿板行动/可覆盖片），末期按剩余
 * 轮数打折（来不及兑现）。无接近槽位时给基准 6。
 */
function advTicketExpectation(ctx: EvalCtx): number {
  let best = 0;
  ctx.state.board.advTechTiles.forEach((tile, slot) => {
    if (tile === null) return;
    const track = ADV_SLOT_TRACKS[slot];
    if (track !== undefined) {
      const level = ctx.me.research[track];
      if (level < 3) return;
      best = Math.max(best, advTechTileValue(ctx, tile) * (level >= 4 ? 1 : 0.5));
      return;
    } else {
      const extensionReady = ctx.state.board.scoringExtension === 'ships'
        ? ctx.me.exploredShips.length >= 3
        : ctx.me.vp >= 25;
      if (!extensionReady) return;
    }
    best = Math.max(best, advTechTileValue(ctx, tile));
  });
  const base = best > 0 ? best * 0.7 : 6;
  return base * Math.min(1, ctx.roundsLeft / 3 + 0.4);
}

/** 联邦标记估值：vp + 即时资源 + LF 即时效果 + 绿面门票价值（稀缺敏感）。 */
export function federationTokenValue(ctx: EvalCtx, id: FederationTokenId): number {
  const def = FEDERATION_TOKENS[id];
  // vp 面叠登船门槛拉力（攒分期联邦标记的 VP 更值钱）。
  let v = def.vp * vpPullMult(ctx) + (def.other !== undefined ? gainValue(ctx, def.other) : 0);
  switch (def.immediate) {
    case 'tech-tile':
      v += 6;
      break;
    case 'free-mine-unlimited-range':
    case 'free-mine-3-steps':
      v += 5.5;
      break;
    case 'power-tokens-bowl3':
      v += 2 * ctx.cfg.resources.powerToken;
      break;
    case undefined:
      break;
  }
  // 绿面标记 = L5/高级板的翻面门票：**手里没有其他未翻绿面票时**（首张票）
  // 按高级片期望显著加价；已有票时只是备份，小幅加价。
  if (def.flippable) {
    const hasTicket = ctx.me.federationTokens.some(
      (t) => !t.flipped && FEDERATION_TOKENS[t.id].flippable === true,
    );
    v += hasTicket ? 1.5 : advTicketExpectation(ctx);
  }
  return v;
}

/** 研究轨某级收入；LF 经济轨 L3/L4 使用实际覆盖板面。 */
export function researchIncomeAt(
  state: GameState,
  track: ResearchTrack,
  level: number,
): ResourceGain | undefined {
  if (level < 1) return undefined;
  const overlay = state.board.economyOverlay;
  if (track === 'eco' && overlay !== null && (level === 3 || level === 4)) {
    return ECONOMY_OVERLAY[overlay][level === 3 ? 'l3' : 'l4'];
  }
  return RESEARCH_TRACKS[track].levels[level - 1]?.income;
}

/**
 * 到达 track 第 newLevel 级的边际价值：一次性奖励 + 收入差 NPV + terraform
 * 折扣/射程 + L5 特殊 + L3+ 终局里程碑。
 */
export function researchLevelValue(
  ctx: EvalCtx,
  track: ResearchTrack,
  newLevel: number,
  gainingCover = false,
): number {
  const def = RESEARCH_TRACKS[track];
  const eff = def.levels[newLevel - 1];
  if (eff === undefined) return 0;
  const cfg = ctx.cfg.research;
  let v = eff.once !== undefined ? gainValue(ctx, eff.once) : 0;
  if (cfg.baltaksMachineIncome && ctx.variant === 'lostFleet' && ctx.me.faction === 'baltaks' && eff.once?.gaiaformer) {
    v += incomeNpv(ctx, { qic: eff.once.gaiaformer }) * cfg.incomeMult;
  }
  const income = researchIncomeAt(ctx.state, track, newLevel);
  const prev = researchIncomeAt(ctx.state, track, newLevel - 1);
  v += ((income !== undefined ? incomeNpv(ctx, income) : 0) - (prev !== undefined ? incomeNpv(ctx, prev) : 0)) * cfg.incomeMult;
  if (eff.terraformCostPerStep !== undefined) {
    const prevCost = terraformCostAtLevel(track, newLevel - 1);
    v += (prevCost - eff.terraformCostPerStep) * cfg.terraFutureSteps * ctx.cfg.resources.ore;
  }
  if (track === 'nav' && eff.range !== undefined) {
    v += (eff.range - rangeAtLevel(newLevel - 1)) * cfg.rangePerStep;
  }
  if (eff.grantsPresetFederationToken === true) {
    v += federationTokenValue(ctx, ctx.state.board.terraformingL5Token ?? 'fed1');
    v += scoringVp(ctx, 'form-federation', 1, false);
  }
  if (eff.placesLostPlanet === true) {
    v += cfg.lostPlanet;
  }
  if (eff.gaiaProjectCost !== undefined) {
    const projects = Math.min(ctx.roundsLeft, ctx.me.gaiaformers.available + (eff.once?.gaiaformer ?? 0));
    v += (gaiaProjectCostAtLevel(newLevel - 1) - eff.gaiaProjectCost) * projects * ctx.cfg.gaiaProject.powerCostRate * cfg.gaiaCostDiscountMult;
  }
  if (eff.vpPerGaiaPlanet !== undefined) {
    v += eff.vpPerGaiaPlanet * countUnits(ctx.state, ctx.seat, 'gaia-planet');
  }
  if (newLevel >= 3) v += cfg.milestoneVp;
  if (newLevel >= 2 && newLevel <= 4) v += cfg.levelCommit;
  const slot = ADV_SLOT_TRACKS.indexOf(track);
  const tile = slot >= 0 ? ctx.state.board.advTechTiles[slot] : null;
  if (newLevel === 4 && tile != null && ctx.state.round <= 3) v += cfg.earlyL4Bonus;
  if (tile != null) {
    const hasFlip = ctx.me.federationTokens.some(
      (t) => !t.flipped && FEDERATION_TOKENS[t.id].flippable === true,
    );
    const covered = new Set(ctx.me.advTechTiles.map((t) => t.covers));
    const hasCover = gainingCover || ctx.me.techTiles.some((t) => !covered.has(t));
    const readiness = (hasFlip ? 1 : 0.6) * (hasCover ? 1 : 0.7);
    const outletMult = newLevel === 4 || cfg.advancedApproachMult !== 0
      ? 1 - ctx.cfg.tech.outletDiscount * (1 - techOutletReadiness(ctx))
      : 1;
    if (newLevel === 4) {
      v += advTechTileValue(ctx, tile) * ctx.cfg.tech.unlockMult * readiness * outletMult * advancedTrackFit(ctx, tile, track);
    } else if (cfg.advancedApproachMult !== 0) {
      v += advTechTileValue(ctx, tile) * ctx.cfg.tech.unlockMult * readiness * outletMult *
        advancedTrackFit(ctx, tile, track) * (newLevel / 4) * cfg.advancedApproachMult;
    }
  }
  v += trackContextValue(ctx, track, newLevel, (on, times) => scoringVp(ctx, on, times));
  return ctx.hooks.adjustResearch?.(v, track, newLevel, ctx) ?? v;
}

// ---------------------------------------------------------------------------
// 科技板 / 高级科技板估值
// ---------------------------------------------------------------------------

const RANGE_SOURCES_CACHE = new WeakMap<GameState, Map<PlayerIndex, HexKey[]>>();

export function rangeSources(state: GameState, seat: PlayerIndex): HexKey[] {
  let bySeat = RANGE_SOURCES_CACHE.get(state);
  if (bySeat === undefined) {
    bySeat = new Map();
    RANGE_SOURCES_CACHE.set(state, bySeat);
  }
  const hit = bySeat.get(seat);
  if (hit !== undefined) return hit;
  const out = colonizedHexes(state.map, seat);
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    if (hex.building?.type === 'sp' && hex.building.player === seat) out.push(key);
    if (hex.planet === 'lost' && hex.satelliteOf === seat) out.push(key);
  }
  bySeat.set(seat, out);
  return out;
}

export const COLONIZABLE: ReadonlySet<string> = new Set([
  'terra', 'desert', 'swamp', 'oxide', 'volcanic', 'titanium', 'ice', 'gaia', 'proto', 'asteroid',
]);

export function reachablePlanets(state: GameState, seat: PlayerIndex, range: number): number {
  const sources = rangeSources(state, seat);
  let n = 0;
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    if (!COLONIZABLE.has(hex.planet)) continue;
    if (hex.building?.player === seat) continue;
    if (minDistanceToAny(state.map, sources, key) <= range) n++;
  }
  return n;
}

/** trigger 类效果的剩余触发次数估算（按剩余轮数缩放）。 */
function triggerNpv(ctx: EvalCtx, on: string, gain: ResourceGain): number {
  const base: Record<string, number> = {
    'build-mine': 3,
    'build-mine-gaia': 1.5,
    'upgrade-ts': 2,
    research: 4,
    'terraform-step': 3,
    'qic-action': 1,
  };
  const times = (base[on] ?? 1) * (ctx.roundsLeft / 5);
  return gainValue(ctx, gain) * times;
}

/** 特殊行动每轮一次的估值（要占主行动位，打 6 折）；收入次数不等于行动次数。 */
function specialActionNpv(ctx: EvalCtx, gain: ResourceGain | undefined, id?: SpecialActionId): number {
  const perRound = gain !== undefined ? gainValue(ctx, gain) : 2;
  const current = id === undefined || ctx.me.specialUsed.includes(id) ? 0 : ctx.cfg.tech.currentRoundActionMult;
  return perRound * (ctx.roundsLeft + current) * 0.6;
}

/** AC2 每轮特殊行动的剩余价值（普通族 +1Q，Baltak +4c）。 */
export function ac2SpecialValue(ctx: EvalCtx): number {
  return specialActionNpv(ctx, ctx.me.faction === 'baltaks' ? { credits: 4 } : { qic: 1 }, 'ac2');
}

function tech3FederationValue(ctx: EvalCtx, enabled: boolean): number {
  const weight = ctx.cfg.tech.federationPassiveMult;
  if (weight === 0) return 0;
  let covered = false;
  for (const t of ctx.me.advTechTiles) {
    if (t.covers === 'tech3') {
      covered = true;
      break;
    }
  }
  const active = ctx.me.techTiles.includes('tech3') && !covered;
  if (active === enabled) return 0;
  let affected = false;
  for (const key of mapKeys(ctx.state.map)) {
    const hex = ctx.state.map[key]!;
    const type = hex.building?.type;
    if (hex.building?.player !== ctx.seat || (type !== 'pi' && type !== 'ac1' && type !== 'ac2')) continue;
    if (hex.federations.includes(ctx.seat)) continue;
    if (ctx.me.faction === 'ivits' || !mapNeighbors(ctx.state.map, key).some(
      (h) => ctx.state.map[h]?.federations.includes(ctx.seat) === true,
    )) {
      affected = true;
      break;
    }
  }
  if (!affected) return 0;
  const before = fewestFederationSatellites(ctx.state, ctx.seat);
  const next = cloneState(ctx.state);
  const p = next.players[ctx.seat]!;
  if (enabled && !p.techTiles.includes('tech3')) p.techTiles.push('tech3');
  if (!enabled) p.techTiles = p.techTiles.filter((id) => id !== 'tech3');
  const after = fewestFederationSatellites(next, ctx.seat);
  if (before === null && after === null) return 0;
  const threshold = federationPowerThreshold(ctx.state, ctx.seat);
  if (before === null || after === null) {
    return ctx.cfg.mine.clusterPv * ctx.cfg.phase[ctx.phase].clusterMult * (1 - ((threshold - 1) / threshold) ** 2) * weight;
  }
  return Math.max(0, before - after) * ctx.cfg.federation.satelliteCost * weight;
}

/** 新建 PI/学院本身的 tech3 增量；与升级前已有高建筑的去重后计值。 */
export function sourceTech3Value(ctx: EvalCtx, source?: Action): number {
  if (ctx.cfg.tech.federationPassiveMult === 0 || source?.type !== 'upgrade') return 0;
  if (source.to !== 'pi' && source.to !== 'ac1' && source.to !== 'ac2') return 0;
  try {
    const next = applyAction(ctx.state, source, { assumeLegal: true });
    const without = cloneState(next);
    without.players[ctx.seat]!.techTiles = without.players[ctx.seat]!.techTiles.filter((id) => id !== 'tech3');
    const before = fewestFederationSatellites(without, ctx.seat);
    const after = fewestFederationSatellites(next, ctx.seat);
    const maxSatellites = ctx.cfg.tech.sourceFederationMaxSatellites;
    if (after === null || (maxSatellites > 0 && after > maxSatellites)) return 0;
    let additional = 0;
    if (before !== null || after !== null) {
      const threshold = federationPowerThreshold(next, ctx.seat);
      additional = before === null || after === null
        ? ctx.cfg.mine.clusterPv * ctx.cfg.phase[ctx.phase].clusterMult * (1 - ((threshold - 1) / threshold) ** 2)
        : Math.max(0, before - after) * ctx.cfg.federation.satelliteCost;
      additional *= ctx.cfg.tech.federationPassiveMult;
    }
    return Math.max(0, additional - tech3FederationValue(ctx, true));
  } catch {
    return 0;
  }
}

/** 标准科技板估值。 */
export function techTileValue(ctx: EvalCtx, id: TechTileId): number {
  const e = TECH_TILES[id].effect;
  let v = 0;
  switch (e.kind) {
    case 'once': {
      v = e.gain !== undefined ? gainValue(ctx, e.gain) : 0;
      if (e.per !== undefined && e.perGain !== undefined) {
        v += countUnits(ctx.state, ctx.seat, e.per) * gainValue(ctx, e.perGain);
      }
      if (e.freeMine !== undefined) v += 5;
      break;
    }
    case 'income':
      v = e.gain !== undefined ? incomeNpv(ctx, e.gain) * ctx.cfg.tech.incomeMult : 0;
      break;
    case 'trigger':
      v = e.on !== undefined && e.gain !== undefined ? triggerNpv(ctx, e.on, e.gain) : 0;
      break;
    case 'pass':
      v = e.per !== undefined && e.perGain !== undefined
        ? countUnits(ctx.state, ctx.seat, e.per) * gainValue(ctx, e.perGain) * 0.8
        : 0;
      break;
    case 'special':
      v = specialActionNpv(ctx, e.gain, e.action ?? 'tech9') * (id === 'tech9' ? ctx.cfg.tech.tech9ActionMult : 1);
      break;
    case 'passive': {
      if (e.passive === 'range-plus-1') {
        const delta = ctx.me.techTiles.includes('techlf2') ? -1 : 1;
        const mult = ctx.cfg.tech.rangePassiveMult;
        if (mult === 0) {
          v = 2.5;
        } else {
          const before = reachablePlanets(ctx.state, ctx.seat, rangeOf(ctx.me));
          const after = reachablePlanets(ctx.state, ctx.seat, rangeOf(ctx.me) + delta);
          v = 2.5 + (ctx.cfg.research.rangePerStep + (after - before) * delta * 3 - 2.5) * mult;
        }
      } else {
        v = 2 + tech3FederationValue(ctx, true);
      }
      break;
    }
  }
  const covered = new Set(ctx.me.advTechTiles.map((t) => t.covers));
  if (!ctx.me.techTiles.some((t) => !covered.has(t))) v += ctx.cfg.tech.coverOption;
  return v;
}

/** 覆盖标准片时真正失去的持续收益；一次性效果在拿片时已入账，不重复扣。 */
export function ongoingTechTileValue(ctx: EvalCtx, id: TechTileId): number {
  if (TECH_TILES[id].effect.kind === 'once') return 0;
  const covered = new Set(ctx.me.advTechTiles.map((t) => t.covers));
  if (!ctx.me.techTiles.some((t) => !covered.has(t))) return 0;
  if (id === 'tech3') return 2 + tech3FederationValue(ctx, false);
  return techTileValue(ctx, id);
}

/** 高级科技板估值（不含翻标记门票成本，调用方另扣）。 */
export function advTechTileValue(ctx: EvalCtx, id: AdvTechTileId): number {
  const e = ADV_TECH_TILES[id].effect;
  switch (e.kind) {
    case 'once': {
      let v = e.gain !== undefined ? gainValue(ctx, e.gain) : 0;
      if (e.per !== undefined && e.perGain !== undefined) {
        v += countUnits(ctx.state, ctx.seat, e.per) * gainValue(ctx, e.perGain);
      }
      return v;
    }
    case 'income':
      return e.gain !== undefined ? incomeNpv(ctx, e.gain) : 0;
    case 'trigger':
      return e.on !== undefined && e.gain !== undefined ? triggerNpv(ctx, e.on, e.gain) : 0;
    case 'pass':
      return e.per !== undefined && e.perGain !== undefined
        ? countUnits(ctx.state, ctx.seat, e.per) * gainValue(ctx, e.perGain) * 0.8
        : 0;
    case 'special': {
      let v = specialActionNpv(ctx, e.gain, e.action);
      if (
        ctx.state.round <= 3 &&
        (id === 'advtech3' || id === 'advtech11' || id === 'advtech13')
      ) {
        v += ctx.cfg.tech.earlyResourceActionBonus;
      }
      return v;
    }
    case 'passive':
      return 2;
  }
}

// ---------------------------------------------------------------------------
// 助推器估值
// ---------------------------------------------------------------------------

/** 计分推进片与当前终局条件的适配加成。 */
export function boosterFinalFit(ctx: EvalCtx, id: BoosterId): number {
  let fit = 0;
  for (const tile of ctx.state.board.finalScoring) {
    switch (FINAL_SCORING[tile]?.condition) {
      case 'structure':
      case 'structure-fed':
        if (id === 'booster6') fit += 0.2;
        if (id === 'booster7') fit += 0.15;
        break;
      case 'planet-type':
        if (id === 'boosterlf2') fit += 0.3;
        if (id === 'booster10') fit += 0.1;
        break;
      case 'gaia':
        if (id === 'booster10') fit += 0.3;
        if (id === 'boosterlf1') fit += 0.2;
        break;
      case 'sector':
        if (id === 'boosterlf3') fit += 0.2;
        if (id === 'booster6') fit += 0.1;
        break;
      case 'satellite':
        if (id === 'booster5') fit += 0.25;
        break;
      case 'asteroid':
        if (id === 'boosterlf1') fit += 0.3;
        break;
      case 'deep-space':
        if (id === 'boosterlf3') fit += 0.4;
        if (id === 'booster5') fit += 0.2;
        break;
      case 'pi-academy-distance':
        if (id === 'booster9') fit += 0.3;
        break;
      default:
        break;
    }
  }
  return fit;
}

/**
 * 助推器估值：收入 NPV（forSetup 按 5 次全额）+ 特殊行动格 + pass VP 潜力。
 */
const PASS_SPECIAL_CACHE = new WeakMap<EvalCtx, Map<BoosterId, number>>();

function passSpecialValue(ctx: EvalCtx, id: BoosterId, evaluate: (ctx: EvalCtx, action: Action) => number): number {
  const special = BOOSTERS[id].special;
  if (special === undefined || ctx.state.phase !== 'action') return 0;
  let byBooster = PASS_SPECIAL_CACHE.get(ctx);
  if (byBooster === undefined) {
    byBooster = new Map();
    PASS_SPECIAL_CACHE.set(ctx, byBooster);
  }
  const cached = byBooster.get(id);
  if (cached !== undefined) return cached;
  const state = cloneState(ctx.state);
  state.players[ctx.seat]!.booster = id;
  state.players[ctx.seat]!.specialUsed = state.players[ctx.seat]!.specialUsed.filter((used) => used !== special);
  const nextCtx = evalCtx(state, ctx.seat, ctx.cfg);
  let best = 0;
  for (const action of enumerateActions(state, ctx.seat)) {
    if (action.type === 'special-action' && action.action === special) best = Math.max(best, evaluate(nextCtx, action));
  }
  byBooster.set(id, best);
  return best;
}

export function boosterValue(
  ctx: EvalCtx,
  id: BoosterId,
  opts?: { forSetup?: boolean; evaluateSpecialAction?: (ctx: EvalCtx, action: Action) => number },
): number {
  const def = BOOSTERS[id];
  const payouts = opts?.forSetup === true ? 5 : ctx.roundsLeft;
  const setupIncomeMult = opts?.forSetup === true ? ctx.cfg.scoring.setupIncomeMult : 1;
  let v = gainValue(ctx, def.income) * payouts * ctx.cfg.phase[ctx.phase].incomeMult * setupIncomeMult;
  if (def.special !== undefined) {
    const perUse = def.special === 'booster4' || def.special === 'booster5' ? 4 : 2;
    const setupMult = opts?.forSetup === true && (def.special === 'booster4' || def.special === 'booster5')
      ? ctx.cfg.scoring.setupSpecialMult
      : 1;
    const realMult = opts?.forSetup === true ? 0 : ctx.cfg.scoring.passSpecialRealMult;
    const real = realMult > 0 && opts?.evaluateSpecialAction !== undefined
      ? passSpecialValue(ctx, id, opts.evaluateSpecialAction)
      : perUse;
    v += (perUse * (1 - realMult) + real * realMult) * payouts * 0.6 * setupMult;
  }
  if (def.passVp !== undefined) {
    const phaseMult = ctx.cfg.scoring.passBoosterMult[ctx.phase];
    v += (countUnits(ctx.state, ctx.seat, def.passVp.per) + 1) * def.passVp.vp * 0.8 * phaseMult * (1 + boosterFinalFit(ctx, id));
  }
  return v;
}
