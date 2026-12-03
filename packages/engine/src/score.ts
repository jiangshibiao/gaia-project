/**
 * 计数单位与终局计分。
 * 终局：2 张终局板各按条件计数排名 18/12/6/0（并列共享名次 vp 之和均分、
 * 计数为 0 不得分；1–2 人局加中立占位 neutralValue 参与排名——参照
 * reference/gaia-engine/src/engine.ts finalScoringPhase）+ 每轨 L3/L4/L5
 * 各 +4vp + floor((o+c+k)/3)vp。
 */
import type { GameState, HexState, PlayerIndex, PlayerState } from './types.js';
import type { HexKey } from './hex.js';
import { hexDistance, parseHexKey } from './hex.js';
import { colonizedHexes, mapKeys } from './map.js';
import { FINAL_RANK_VP, FINAL_SCORING, type FinalCondition } from './data/scoring.js';
import { BUILDING_POWER_VALUE } from './data/prices.js';
import { BOOSTERS } from './data/boosters.js';
import { ADV_TECH_TILES } from './data/techs.js';
import { addVp, burnPower, MAX_CREDITS, MAX_ORE, spendablePower } from './state.js';
import type { CountUnit } from './data/rewards.js';

/** 自动烧脑、III 区换钱与 QIC 换矿后的资源 VP；不修改输入玩家。 */
export function finalResourceVp(p: PlayerState): number {
  const after = { ...p, resources: { ...p.resources }, power: { ...p.power }, powerStats: { ...p.powerStats } };
  const burnable = Math.floor((after.power.bowl2 + (after.power.brainstone === 'bowl2' ? 1 : 0)) / 2);
  for (let i = 0; i < burnable; i++) burnPower(after);
  const credits = Math.min(MAX_CREDITS, after.resources.credits + spendablePower(after));
  const ore = Math.min(MAX_ORE, after.resources.ore + after.resources.qic);
  return Math.floor((ore + credits + after.resources.knowledge) / 3);
}

function buildingsOfType(state: GameState, idx: PlayerIndex, type: NonNullable<HexState['building']>['type']): number {
  let n = 0;
  for (const key of mapKeys(state.map)) {
    const b = state.map[key]!.building;
    if (b !== undefined && b.player === idx && b.type === type) n++;
  }
  return n;
}

/** 已殖民的 Gaia 星球数（己方有建筑的 gaia hex；Lantids 附加矿不计）。 */
function colonizedGaiaPlanets(state: GameState, idx: PlayerIndex): number {
  let n = 0;
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    if (hex.planet === 'gaia' && hex.building !== undefined && hex.building.player === idx) n++;
  }
  return n;
}

/** 已殖民的小行星数（含圣器小行星矿）。 */
function colonizedAsteroidsWithArtifacts(state: GameState, idx: PlayerIndex): number {
  const p = state.players[idx]!;
  let n = 0;
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    if (hex.planet === 'asteroid' && hex.building !== undefined && hex.building.player === idx) n++;
  }
  for (const a of p.artifacts) if (a.id === 'art-asteroid') n++;
  return n;
}

/** hex 是否被 idx 殖民（建筑 pv>0 / 附加矿 / Lost Planet 卫星）。 */
function isColonizedBy(hex: HexState, idx: PlayerIndex): boolean {
  if (hex.additionalMine === idx) {
    return true;
  }
  if (hex.planet === 'lost' && hex.satelliteOf === idx) {
    return true;
  }
  return (
    hex.building !== undefined &&
    hex.building.player === idx &&
    BUILDING_POWER_VALUE[hex.building.type] > 0
  );
}

/** 已殖民的深空扇区数（Lost Planet 所在深空扇区也算）。 */
function colonizedDeepSpaceSectors(state: GameState, idx: PlayerIndex): number {
  const sectors = new Set<string>();
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    if (hex.deepSpace && isColonizedBy(hex, idx)) {
      sectors.add(hex.sector);
    }
  }
  return sectors.size;
}

/**
 * 已殖民的普通（Space）扇区数：不含深空三角板与 Interspace。
 * 参考 Condition.Sector 的 owner ruling：通用"sector"计数（sector 终局板、
 * per-sector 高级板）不含 Deep Space；NewSector/darkanians PI 才含
 * （那边走 colonizedSectors 触发列表，不动）。
 */
function colonizedSpaceSectors(state: GameState, idx: PlayerIndex): number {
  const sectors = new Set<string>();
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    if (!hex.deepSpace && hex.sector !== 'interspace' && isColonizedBy(hex, idx)) {
      sectors.add(hex.sector);
    }
  }
  return sectors.size;
}

/** 计数单位（助推器 passVp / 高级板 once/pass / qic 行动等共用）。 */
export function countUnits(state: GameState, idx: PlayerIndex, unit: CountUnit): number {
  const p = state.players[idx]!;
  switch (unit) {
    case 'mine': {
      // Lost Planet 的矿计入（规则书 Appendix IV booster6 "including the Lost Planet"）；
      // art-asteroid/art-proto 视作无扇区 asteroid/proto 上的一个矿（不实际放置）。
      let n = p.lostPlanetPlaced ? 1 : 0;
      for (const key of mapKeys(state.map)) {
        const hex = state.map[key]!;
        if (hex.additionalMine === idx) n++;
        if (hex.building !== undefined && hex.building.player === idx && hex.building.type === 'mine') n++;
      }
      for (const a of p.artifacts) if (a.id === 'art-asteroid' || a.id === 'art-proto') n++;
      return n;
    }
    case 'ts':
      return buildingsOfType(state, idx, 'ts');
    case 'lab':
      return buildingsOfType(state, idx, 'lab');
    case 'pi-academy': {
      let n = 0;
      for (const key of mapKeys(state.map)) {
        const b = state.map[key]!.building;
        if (b !== undefined && b.player === idx && (b.type === 'pi' || b.type === 'ac1' || b.type === 'ac2')) n++;
      }
      return n;
    }
    case 'gaia-planet':
      return colonizedGaiaPlanets(state, idx);
    case 'planet-type':
      return p.colonizedPlanetTypes.length;
    case 'sector':
      return colonizedSpaceSectors(state, idx);
    case 'deep-space-sector':
      return colonizedDeepSpaceSectors(state, idx);
    case 'federation-token':
      return p.federationTokens.length;
    case 'gaiaformer':
      // 含已部署；报废于小行星的不计。
      return p.gaiaformers.total - p.gaiaformers.lost;
    case 'asteroid':
      // art-asteroid 同样计作小行星上的矿（"counts for all purposes as a mine on
      // an asteroid"）；art-proto 计作原行星上的矿，不算小行星。
      return colonizedAsteroidsWithArtifacts(state, idx);
    case 'standard-tech-tile':
      return p.techTiles.length; // 含被高级板覆盖的
  }
}

/** PI 与最远学院的距离（LF 终局板；缺任一不得分 = 0）。 */
function piAcademyDistance(state: GameState, idx: PlayerIndex): number {
  let piHex: HexKey | null = null;
  let ac1Hex: HexKey | null = null;
  let ac2Hex: HexKey | null = null;
  for (const key of mapKeys(state.map)) {
    const b = state.map[key]!.building;
    if (b === undefined || b.player !== idx) continue;
    if (b.type === 'pi') piHex = key;
    else if (b.type === 'ac1') ac1Hex = key;
    else if (b.type === 'ac2') ac2Hex = key;
  }
  if (piHex === null || (ac1Hex === null && ac2Hex === null)) return 0;
  const pi = parseHexKey(piHex);
  let best = 0;
  if (ac1Hex !== null) best = Math.max(best, hexDistance(pi, parseHexKey(ac1Hex)));
  if (ac2Hex !== null) best = Math.max(best, hexDistance(pi, parseHexKey(ac2Hex)));
  return best;
}

/** 某玩家在某终局条件下的计数。 */
export function finalCount(state: GameState, idx: PlayerIndex, condition: FinalCondition): number {
  const p = state.players[idx]!;
  switch (condition) {
    case 'structure':
      // Lost Planet 的矿算一个 structure。
      return colonizedHexes(state.map, idx).length + (p.lostPlanetPlaced ? 1 : 0);
    case 'structure-fed': {
      let n = 0;
      for (const key of mapKeys(state.map)) {
        const hex = state.map[key]!;
        if (isColonizedBy(hex, idx) && hex.federations.includes(idx)) {
          n += 1;
        }
      }
      return n;
    }
    case 'planet-type':
      return p.colonizedPlanetTypes.length;
    case 'gaia':
      return colonizedGaiaPlanets(state, idx);
    case 'sector':
      return colonizedSpaceSectors(state, idx);
    case 'satellite':
      return p.satellites + p.spaceStations;
    case 'asteroid':
      return countUnits(state, idx, 'asteroid');
    case 'deep-space':
      return colonizedDeepSpaceSectors(state, idx);
    case 'pi-academy-distance':
      return piAcademyDistance(state, idx);
  }
}

/** 玩家此刻 Pass 可以结算的推进片与高级科技板分数。 */
export function roundPassVp(state: GameState, seat: PlayerIndex): number {
  const p = state.players[seat]!;
  const booster = p.booster === null ? undefined : BOOSTERS[p.booster].passVp;
  let vp = booster === undefined ? 0 : countUnits(state, seat, booster.per) * booster.vp;
  for (const tile of p.advTechTiles) {
    const effect = ADV_TECH_TILES[tile.id].effect;
    if (effect.kind === 'pass' && effect.per !== undefined) {
      vp += countUnits(state, seat, effect.per) * (effect.perGain?.vp ?? 0);
    }
  }
  return vp;
}

/** 一张终局板给各座位的 VP，含两人局中立位、零计数、并列向下取整。 */
function finalTileAwards(state: GameState, tile: GameState['board']['finalScoring'][number]): number[] {
  const def = FINAL_SCORING[tile];
  const counts = state.players.map((_, i) => finalCount(state, i, def.condition));
  const field = state.config.playerCount <= 2 && def.neutralValue !== null ? [...counts, def.neutralValue] : counts;
  return counts.map(count => {
    if (count === 0) return 0;
    const better = field.filter(n => n > count).length;
    const ties = field.filter(n => n === count).length;
    const total = FINAL_RANK_VP.slice(better, better + ties).reduce((sum, n) => sum + n, 0);
    return Math.floor(total / ties);
  });
}

function finalResearchVp(player: PlayerState): number {
  return Object.values(player.research).reduce((sum, level) => sum + 4 * Math.max(0, level - 2), 0);
}

/** 以当前版图直接结算时该座位的得分。只读，已入账的 Pass 和终局分只计一次。 */
export function cashOutVp(state: GameState, seat: PlayerIndex): number {
  const p = state.players[seat]!;
  if (state.phase === 'game-over') return p.vp;
  const pass = state.passedPlayers.includes(seat) ? 0 : roundPassVp(state, seat);
  const ranking = state.board.finalScoring.reduce((sum, tile) => sum + finalTileAwards(state, tile)[seat]!, 0);
  return p.vp + pass + ranking + finalResearchVp(p) + finalResourceVp(p);
}

/** 终局计分（原地修改）：排名、研究与剩余资源入账后确定胜者。 */
export function finalScoring(state: GameState): void {
  for (const tile of state.board.finalScoring) {
    finalTileAwards(state, tile).forEach((vp, i) => addVp(state.players[i]!, vp));
  }
  for (const p of state.players) addVp(p, finalResearchVp(p));

  // 3. 终局资源结算：转换后每 3 点 (o+c+k) +1vp。
  for (const p of state.players) {
    const resourceVp = finalResourceVp(p);
    const pw = p.power;
    const burnable = Math.floor((pw.bowl2 + (pw.brainstone === 'bowl2' ? 1 : 0)) / 2);
    for (let i = 0; i < burnable; i++) {
      burnPower(p);
    }
    const creditGain = spendablePower(p);
    if (creditGain > 0) {
      pw.bowl1 += pw.bowl3;
      pw.bowl3 = 0;
      if (pw.brainstone === 'bowl3') {
        pw.brainstone = 'bowl1';
      }
      p.resources.credits = Math.min(MAX_CREDITS, p.resources.credits + creditGain);
    }
    if (p.resources.qic > 0) {
      p.resources.ore = Math.min(MAX_ORE, p.resources.ore + p.resources.qic);
      p.resources.qic = 0;
    }
    addVp(p, resourceVp);
  }

  // 3. 结束
  state.phase = 'game-over';
  const maxVp = Math.max(...state.players.map((p) => p.vp));
  state.winner = state.players.flatMap((p, i) => (p.vp === maxVp ? [i] : []));
  state.lastEvents = [...state.lastEvents, 'game-over'];
}
