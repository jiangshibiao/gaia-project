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
import { mapKeys } from './map.js';
import { FINAL_RANK_VP, FINAL_SCORING, type FinalCondition } from './data/scoring.js';
import { BUILDING_POWER_VALUE } from './data/prices.js';
import { BOOSTERS } from './data/boosters.js';
import { ADV_TECH_TILES } from './data/techs.js';
import { addVp, burnPower, MAX_CREDITS, MAX_ORE, spendablePower } from './state.js';
import type { CountUnit } from './data/rewards.js';

/** 自动烧脑、III 区换钱与 QIC 换矿后的资源 VP；纯算术计算，不克隆也不修改输入玩家。 */
export function finalResourceVp(p: PlayerState): number {
  const pw = p.power;
  const burnable = Math.floor((pw.bowl2 + (pw.brainstone === 'bowl2' ? 1 : 0)) / 2);
  let bowl3 = pw.bowl3;
  let brainstoneIn3 = pw.brainstone === 'bowl3';
  if (burnable > 0) {
    if (pw.brainstone === 'bowl2' && pw.bowl2 >= 1) {
      brainstoneIn3 = true;
      bowl3 += burnable - 1;
    } else {
      bowl3 += burnable;
    }
  }
  const nevlasPi = p.faction === 'nevlas' && p.buildings.pi === 0;
  const spend = bowl3 * (nevlasPi ? 2 : 1) + (brainstoneIn3 ? 3 : 0);
  const credits = Math.min(MAX_CREDITS, p.resources.credits + spend);
  const ore = Math.min(MAX_ORE, p.resources.ore + p.resources.qic);
  return Math.floor((ore + credits + p.resources.knowledge) / 3);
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

/** 每图扇区 → 位下标映射（扇区属 setup 常量，与 mapKeys 同生命周期；不缓存可变殖民状态）。 */
const SECTOR_BITS_CACHE = new WeakMap<Record<HexKey, HexState>, Map<string, number>>();

function sectorBitsOf(map: Record<HexKey, HexState>): Map<string, number> {
  let bits = SECTOR_BITS_CACHE.get(map);
  if (bits === undefined) {
    bits = new Map();
    for (const key of mapKeys(map)) {
      const sector = map[key]!.sector;
      if (sector === 'interspace' || bits.has(sector)) continue;
      bits.set(sector, bits.size);
    }
    SECTOR_BITS_CACHE.set(map, bits);
  }
  return bits;
}

function popcount32(x: number): number {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

const enum PassUnitBit {
  Mine = 1,
  Ts = 2,
  Lab = 4,
  PiAcademy = 8,
  Gaia = 16,
  Sector = 32,
  Deep = 64,
  Asteroid = 128,
}

function passUnitBit(unit: CountUnit): number {
  switch (unit) {
    case 'mine': return PassUnitBit.Mine;
    case 'ts': return PassUnitBit.Ts;
    case 'lab': return PassUnitBit.Lab;
    case 'pi-academy': return PassUnitBit.PiAcademy;
    case 'gaia-planet': return PassUnitBit.Gaia;
    case 'sector': return PassUnitBit.Sector;
    case 'deep-space-sector': return PassUnitBit.Deep;
    case 'asteroid': return PassUnitBit.Asteroid;
    default: return 0;
  }
}

function passMapCounts(state: GameState, seat: PlayerIndex, mask: number): Record<string, number> {
  const p = state.players[seat]!;
  const bits = (mask & (PassUnitBit.Sector | PassUnitBit.Deep)) !== 0 ? sectorBitsOf(state.map) : null;
  let mine = 0, ts = 0, lab = 0, piAcademy = 0, gaia = 0, asteroid = 0, spaceMask = 0, deepMask = 0;
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    const b = hex.building;
    if ((mask & PassUnitBit.Mine) !== 0 && (hex.additionalMine === seat || (b !== undefined && b.player === seat && b.type === 'mine'))) mine++;
    if (b !== undefined && b.player === seat) {
      if ((mask & PassUnitBit.Ts) !== 0 && b.type === 'ts') ts++;
      if ((mask & PassUnitBit.Lab) !== 0 && b.type === 'lab') lab++;
      if ((mask & PassUnitBit.PiAcademy) !== 0 && (b.type === 'pi' || b.type === 'ac1' || b.type === 'ac2')) piAcademy++;
      if ((mask & PassUnitBit.Gaia) !== 0 && hex.planet === 'gaia') gaia++;
      if ((mask & PassUnitBit.Asteroid) !== 0 && hex.planet === 'asteroid') asteroid++;
    }
    if (bits !== null && hex.sector !== 'interspace' && isColonizedBy(hex, seat)) {
      const bit = bits.get(hex.sector);
      if (bit !== undefined) {
        if (hex.deepSpace) deepMask |= 1 << bit;
        else spaceMask |= 1 << bit;
      }
    }
  }
  if ((mask & PassUnitBit.Mine) !== 0) {
    if (p.lostPlanetPlaced) mine++;
    for (const a of p.artifacts) if (a.id === 'art-asteroid' || a.id === 'art-proto') mine++;
  }
  if ((mask & PassUnitBit.Asteroid) !== 0) {
    for (const a of p.artifacts) if (a.id === 'art-asteroid') asteroid++;
  }
  return {
    mine, ts, lab, 'pi-academy': piAcademy, 'gaia-planet': gaia,
    sector: popcount32(spaceMask), 'deep-space-sector': popcount32(deepMask), asteroid,
  };
}

/** 已殖民的深空扇区数（Lost Planet 所在深空扇区也算）。 */
function colonizedDeepSpaceSectors(state: GameState, idx: PlayerIndex): number {
  const bits = sectorBitsOf(state.map);
  let mask = 0;
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    if (hex.deepSpace && isColonizedBy(hex, idx)) {
      const bit = bits.get(hex.sector);
      if (bit !== undefined) mask |= 1 << bit;
    }
  }
  return popcount32(mask);
}

/**
 * 已殖民的普通（Space）扇区数：不含深空三角板与 Interspace。
 * 参考 Condition.Sector 的 owner ruling：通用"sector"计数（sector 终局板、
 * per-sector 高级板）不含 Deep Space；NewSector/darkanians PI 才含
 * （那边走 colonizedSectors 触发列表，不动）。
 */
function colonizedSpaceSectors(state: GameState, idx: PlayerIndex): number {
  const bits = sectorBitsOf(state.map);
  let mask = 0;
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    if (!hex.deepSpace && hex.sector !== 'interspace' && isColonizedBy(hex, idx)) {
      const bit = bits.get(hex.sector);
      if (bit !== undefined) mask |= 1 << bit;
    }
  }
  return popcount32(mask);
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

/** 与 colonizedHexes(...).length 等价的零数组分配计数。 */
function colonizedStructureCount(state: GameState, idx: PlayerIndex): number {
  let n = 0;
  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    if (hex.additionalMine === idx) n++;
    else if (hex.building !== undefined && hex.building.player === idx && BUILDING_POWER_VALUE[hex.building.type] > 0) n++;
  }
  return n;
}

/** 某玩家在某终局条件下的计数。 */
export function finalCount(state: GameState, idx: PlayerIndex, condition: FinalCondition): number {
  const p = state.players[idx]!;
  switch (condition) {
    case 'structure':
      // Lost Planet 的矿算一个 structure。
      return colonizedStructureCount(state, idx) + (p.lostPlanetPlaced ? 1 : 0);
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

/**
 * 单次扫图批量计算所有玩家在多个终局条件下的计数（返回 [seat][conditionIdx]）。
 * 与逐座调用 finalCount 逐值一致；只缓存 setup 恒定的扇区位号，不缓存任何可变建筑状态。
 */
export function finalCounts(state: GameState, conditions: readonly FinalCondition[]): number[][] {
  const n = state.players.length;
  if (conditions.length === 0) return state.players.map(() => []);
  const needStructure = conditions.includes('structure');
  const needFed = conditions.includes('structure-fed');
  const needGaia = conditions.includes('gaia');
  const needAsteroid = conditions.includes('asteroid');
  const needSpace = conditions.includes('sector');
  const needDeep = conditions.includes('deep-space');
  const needDist = conditions.includes('pi-academy-distance');

  const structure = new Int32Array(n);
  const structureFed = new Int32Array(n);
  const gaia = new Int32Array(n);
  const asteroid = new Int32Array(n);
  const spaceMask = new Int32Array(n);
  const deepMask = new Int32Array(n);
  const piHex: (HexKey | null)[] | null = needDist ? new Array<HexKey | null>(n).fill(null) : null;
  const ac1Hex: (HexKey | null)[] | null = needDist ? new Array<HexKey | null>(n).fill(null) : null;
  const ac2Hex: (HexKey | null)[] | null = needDist ? new Array<HexKey | null>(n).fill(null) : null;
  const bits = needSpace || needDeep ? sectorBitsOf(state.map) : null;

  for (const key of mapKeys(state.map)) {
    const hex = state.map[key]!;
    const b = hex.building;
    if (needGaia && hex.planet === 'gaia' && b !== undefined) gaia[b.player]!++;
    if (needAsteroid && hex.planet === 'asteroid' && b !== undefined) asteroid[b.player]!++;
    if (piHex !== null && ac1Hex !== null && ac2Hex !== null && b !== undefined) {
      if (b.type === 'pi') piHex[b.player] = key;
      else if (b.type === 'ac1') ac1Hex[b.player] = key;
      else if (b.type === 'ac2') ac2Hex[b.player] = key;
    }
    const addMine = hex.additionalMine;
    const bOwner = b !== undefined && BUILDING_POWER_VALUE[b.type] > 0 ? b.player : undefined;
    const lostOwner = hex.planet === 'lost' ? hex.satelliteOf : undefined;
    if (needStructure) {
      if (addMine !== undefined) structure[addMine]!++;
      if (bOwner !== undefined) structure[bOwner]!++;
    }
    const bit = bits !== null && hex.sector !== 'interspace' ? bits.get(hex.sector) : undefined;
    if (addMine !== undefined) creditFinalOwner(hex, bit, needFed, structureFed, spaceMask, deepMask, addMine);
    if (bOwner !== undefined) creditFinalOwner(hex, bit, needFed, structureFed, spaceMask, deepMask, bOwner);
    if (lostOwner !== undefined) creditFinalOwner(hex, bit, needFed, structureFed, spaceMask, deepMask, lostOwner);
  }

  return state.players.map((p, i) => conditions.map((cond) => {
    switch (cond) {
      case 'structure': return structure[i]! + (p.lostPlanetPlaced ? 1 : 0);
      case 'structure-fed': return structureFed[i]!;
      case 'planet-type': return p.colonizedPlanetTypes.length;
      case 'gaia': return gaia[i]!;
      case 'sector': return popcount32(spaceMask[i]!);
      case 'satellite': return p.satellites + p.spaceStations;
      case 'asteroid': {
        let extra = 0;
        for (const a of p.artifacts) if (a.id === 'art-asteroid') extra++;
        return asteroid[i]! + extra;
      }
      case 'deep-space': return popcount32(deepMask[i]!);
      case 'pi-academy-distance': {
        const pi = piHex?.[i];
        const ac1 = ac1Hex?.[i];
        const ac2 = ac2Hex?.[i];
        if (pi === null || pi === undefined || (ac1 === null || ac1 === undefined) && (ac2 === null || ac2 === undefined)) return 0;
        const origin = parseHexKey(pi);
        let best = 0;
        if (ac1 !== null && ac1 !== undefined) best = Math.max(best, hexDistance(origin, parseHexKey(ac1)));
        if (ac2 !== null && ac2 !== undefined) best = Math.max(best, hexDistance(origin, parseHexKey(ac2)));
        return best;
      }
    }
  }));
}

function creditFinalOwner(
  hex: HexState,
  bit: number | undefined,
  needFed: boolean,
  structureFed: Int32Array,
  spaceMask: Int32Array,
  deepMask: Int32Array,
  owner: PlayerIndex,
): void {
  if (needFed && hex.federations.includes(owner)) structureFed[owner]!++;
  if (bit !== undefined) {
    if (hex.deepSpace) deepMask[owner]! |= 1 << bit;
    else spaceMask[owner]! |= 1 << bit;
  }
}

/** 玩家此刻 Pass 可以结算的推进片与高级科技板分数。 */
export function roundPassVp(state: GameState, seat: PlayerIndex): number {
  const p = state.players[seat]!;
  const booster = p.booster === null ? undefined : BOOSTERS[p.booster].passVp;
  const terms: { per: CountUnit; vp: number }[] = [];
  let mask = 0;
  let mapTerms = 0;
  if (booster !== undefined) {
    terms.push({ per: booster.per, vp: booster.vp });
    const bit = passUnitBit(booster.per);
    if (bit !== 0 && (mask & bit) === 0) mapTerms++;
    mask |= bit;
  }
  for (const tile of p.advTechTiles) {
    const effect = ADV_TECH_TILES[tile.id].effect;
    if (effect.kind === 'pass' && effect.per !== undefined) {
      terms.push({ per: effect.per, vp: effect.perGain?.vp ?? 0 });
      const bit = passUnitBit(effect.per);
      if (bit !== 0 && (mask & bit) === 0) mapTerms++;
      mask |= bit;
    }
  }
  if (mapTerms <= 1) {
    let vp = 0;
    for (const term of terms) vp += countUnits(state, seat, term.per) * term.vp;
    return vp;
  }
  const counts = passMapCounts(state, seat, mask);
  let vp = 0;
  for (const term of terms) {
    const n = passUnitBit(term.per) !== 0 ? counts[term.per]! : countUnits(state, seat, term.per);
    vp += n * term.vp;
  }
  return vp;
}

/** 一张终局板按已算好的各座计数给分，含两人局中立位、零计数、并列向下取整。 */
function finalTileAwardsFromCounts(
  state: GameState, tile: GameState['board']['finalScoring'][number], counts: number[],
): number[] {
  const def = FINAL_SCORING[tile];
  const field = state.config.playerCount <= 2 && def.neutralValue !== null ? [...counts, def.neutralValue] : counts;
  return counts.map(count => {
    if (count === 0) return 0;
    const better = field.filter(n => n > count).length;
    const ties = field.filter(n => n === count).length;
    const total = FINAL_RANK_VP.slice(better, better + ties).reduce((sum, n) => sum + n, 0);
    return Math.floor(total / ties);
  });
}

const FINAL_CONDITIONS_CACHE = new WeakMap<GameState['board']['finalScoring'], FinalCondition[]>();

function finalConditionsOf(tiles: GameState['board']['finalScoring']): FinalCondition[] {
  const cached = FINAL_CONDITIONS_CACHE.get(tiles);
  if (cached !== undefined && cached.length === tiles.length &&
      cached.every((c, i) => c === FINAL_SCORING[tiles[i]!].condition)) return cached;
  const conditions = tiles.map(t => FINAL_SCORING[t].condition);
  FINAL_CONDITIONS_CACHE.set(tiles, conditions);
  return conditions;
}

/** 与 finalTileAwardsFromCounts(...)[seat] 逐值一致的单座位零分配排名计分。 */
function finalTileSeatAward(
  state: GameState, tile: GameState['board']['finalScoring'][number], allCounts: number[][], t: number, seat: PlayerIndex,
): number {
  const mine = allCounts[seat]![t]!;
  if (mine === 0) return 0;
  const def = FINAL_SCORING[tile];
  const neutral = state.config.playerCount <= 2 ? def.neutralValue : null;
  let better = 0;
  let ties = 0;
  for (let i = 0; i < allCounts.length; i++) {
    const c = allCounts[i]![t]!;
    if (c > mine) better++;
    else if (c === mine) ties++;
  }
  if (neutral !== null) {
    if (neutral > mine) better++;
    else if (neutral === mine) ties++;
  }
  let total = 0;
  for (let r = better; r < better + ties; r++) total += FINAL_RANK_VP[r] ?? 0;
  return Math.floor(total / ties);
}

function finalResearchVp(player: PlayerState): number {
  return Object.values(player.research).reduce((sum, level) => sum + 4 * Math.max(0, level - 2), 0);
}

/** 以当前版图直接结算时该座位的得分。只读，已入账的 Pass 和终局分只计一次。 */
export function cashOutVp(state: GameState, seat: PlayerIndex): number {
  const p = state.players[seat]!;
  if (state.phase === 'game-over') return p.vp;
  const pass = state.passedPlayers.includes(seat) ? 0 : roundPassVp(state, seat);
  const tiles = state.board.finalScoring;
  const allCounts = finalCounts(state, finalConditionsOf(tiles));
  let ranking = 0;
  for (let t = 0; t < tiles.length; t++) {
    ranking += finalTileSeatAward(state, tiles[t]!, allCounts, t, seat);
  }
  return p.vp + pass + ranking + finalResearchVp(p) + finalResourceVp(p);
}

/** 终局计分（原地修改）：排名、研究与剩余资源入账后确定胜者。 */
export function finalScoring(state: GameState): void {
  const allCounts = finalCounts(state, state.board.finalScoring.map(t => FINAL_SCORING[t].condition));
  for (const [t, tile] of state.board.finalScoring.entries()) {
    finalTileAwardsFromCounts(state, tile, allCounts.map(row => row[t]!)).forEach((vp, i) => addVp(state.players[i]!, vp));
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
