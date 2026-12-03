import {
  HOME_PLANET_TYPES,
  newGame,
  type BoosterId,
  type FactionId,
  type GameState,
  type HexKey,
  type PlanetType,
  type PlayerIndex,
  type ResearchTrack,
  type TechTileId,
  type TechTilePosition,
} from '@gaia/engine';
import { BGA_SHIPS, bgaTechTileId } from './component-ids.js';
export { BGA_SHIPS, BGA_TECH_TILES } from './component-ids.js';

interface Hex {
  q: number;
  r: number;
  planetType: number;
  tileNum?: number;
  buildings?: { buildingId: number; playerId: string; isPartOfFed: number }[];
}

/** BGA 的矿和 PI 坐标指换位前的位置，最近一次全图快照可能早于该通知。 */
export function applyBgaAmbasSwap(
  cells: readonly Hex[],
  swap: { playerId: number | string; mineQ: number; mineR: number; piQ: number; piR: number },
): boolean {
  const owner = String(swap.playerId);
  const pieceAt = (q: number, r: number) => cells.find(hex => hex.q === q && hex.r === r)
    ?.buildings?.find(piece => String(piece.playerId) === owner && (piece.buildingId === 4 || piece.buildingId === 9));
  const mine = pieceAt(swap.mineQ, swap.mineR);
  const pi = pieceAt(swap.piQ, swap.piR);
  if (!mine || !pi) return false;
  if (mine.buildingId === 9 && pi.buildingId === 4) return true;
  if (mine.buildingId !== 4 || pi.buildingId !== 9) return false;
  mine.buildingId = 9;
  pi.buildingId = 4;
  return true;
}

// BGA 数字编号来自日志快照与行动效果，不能套用本项目枚举顺序。
// 研究/科技槽位与参考引擎 REF_TRACKS 同序：索引 4=gaia、5=eco、6=sci；
// 由 Terrans/Moweyds、Hadsch/Darkanians、Nevlas/Tinkeroids 的起始快照交叉实证。
export const BGA_RESEARCH_TRACKS = [null, 'terra', 'nav', 'int', 'gaia', 'eco', 'sci'] as const satisfies readonly (ResearchTrack | null)[];
export { bgaTechTileId };
export const BGA_TECH_POSITIONS = ['terra', 'nav', 'int', 'gaia', 'eco', 'sci', 'free1', 'free2', 'free3'] as const satisfies readonly TechTilePosition[];
export const BGA_BOOSTERS = new Map<number, BoosterId>([
  [1, 'booster4'], [2, 'booster5'], [3, 'booster1'], [4, 'booster2'], [5, 'booster3'],
  [6, 'booster6'], [7, 'booster7'], [8, 'booster8'], [9, 'booster9'], [10, 'booster10'],
  [11, 'boosterlf1'], [12, 'boosterlf2'], [13, 'boosterlf3'], [14, 'boosterlf4'],
]);
export function bgaBoosterId(id: number): BoosterId | null {
  return id === 0 ? null : BGA_BOOSTERS.get(id) ?? null;
}

export const BGA_FACTIONS: readonly FactionId[] = [
  'terrans', 'lantids', 'xenos', 'gleens', 'taklons', 'ambas', 'hadsch-hallas',
  'ivits', 'geodens', 'baltaks', 'firaks', 'bescods', 'nevlas', 'itars',
  'tinkeroids', 'darkanians', 'moweyds', 'space-giants',
];
// BGA buildingId 4..9；与引擎类型的声明顺序不同。
const BUILDINGS = ['mine', 'ts', 'lab', 'ac1', 'ac2', 'pi'] as const;
const num = (v: unknown): number => Number(v ?? 0);

export function bgaPlanetType(id: number): PlanetType | null {
  if (!Number.isInteger(id) || id < 0) return null;
  if (id === 0) return 'empty';
  if (id <= HOME_PLANET_TYPES.length) return HOME_PLANET_TYPES[id - 1]!;
  if (id === HOME_PLANET_TYPES.length + 1) return 'gaia';
  if (id === HOME_PLANET_TYPES.length + 2) return 'transdim';
  if (id === HOME_PLANET_TYPES.length + 3) return 'lost';
  if (id === HOME_PLANET_TYPES.length + 4) return 'asteroid';
  if (id === HOME_PLANET_TYPES.length + 5) return 'proto';
  return null;
}

/** 用地图和单个玩家面板还原决策局面。完整轮首还原由调用方补齐其他座位、公共供应和实际联邦标记。 */
export function humanState(
  map: Record<string, Record<string, Hex>>,
  pid: string,
  player: Record<string, unknown>,
  playerIds: string[],
  held: number,
  round: number,
  raceIds?: Readonly<Record<string, unknown>>,
  lostFleet = true,
  ignoreUnknownTechs = false,
  ignoreBuildingSupply = false,
): GameState | null {
  const race = num(player.raceId);
  const lantids = playerIds.findIndex(id => BGA_FACTIONS[num(id === pid ? race : raceIds?.[id]) - 1] === 'lantids');
  const faction = BGA_FACTIONS[race - 1];
  if (faction === undefined) return null;
  const seat = playerIds.indexOf(pid) as PlayerIndex;
  if (seat < 0) return null;
  const fallback = (['terrans', 'lantids', 'xenos', 'gleens'] as FactionId[]).filter((id) => id !== faction);
  let fallbackIndex = 0;
  const factions = playerIds.map((id) => {
    if (id === pid) return faction;
    return BGA_FACTIONS[num(raceIds?.[id]) - 1] ?? fallback[fallbackIndex++ % fallback.length]!;
  });
  const state = newGame({ playerCount: 4, seed: 17, factions, lostFleet });
  state.phase = 'action';
  state.setupStage = null;
  state.setupQueue = [];
  state.currentPlayerIdx = seat;
  state.round = round;
  state.board.finalScoring = [];
  state.board.roundScoring = ['score4', 'score4', 'score4', 'score4', 'score4', 'score4'];
  const converted: GameState['map'] = {};
  const placed: Record<(typeof BUILDINGS)[number], number[]> = {
    mine: [0, 0, 0, 0], ts: [0, 0, 0, 0], lab: [0, 0, 0, 0],
    ac1: [0, 0, 0, 0], ac2: [0, 0, 0, 0], pi: [0, 0, 0, 0],
  };
  let removedChosenMine = false;
  for (const row of Object.values(map)) {
    for (const hex of Object.values(row)) {
      const key = `${hex.q},${hex.r}` as HexKey;
      const tile = hex.tileNum ?? 0;
      const ship = tile >= 140 && tile <= 143 ? BGA_SHIPS.get(hex.planetType) : undefined;
      const planet = ship !== undefined ? 'empty' : bgaPlanetType(hex.planetType);
      if (planet === null || (tile >= 140 && tile <= 143 && ship === undefined)) return null;
      const sector = tile >= 211 && tile <= 218 ? String(tile - 200) : tile >= 140 && tile <= 149 ? 'interspace' : String(tile);
      converted[key] = {
        planet, sector, deepSpace: tile >= 211 && tile <= 218, federations: [],
        ...(ship !== undefined ? { ship } : {}),
      };
      const out = converted[key]!;
      let skippedChosen = false;
      for (const b of hex.buildings ?? []) {
        const owner = playerIds.indexOf(String(b.playerId)) as PlayerIndex;
        if (owner < 0) continue;
        if (!skippedChosen && hex.q === num(player.__q) && hex.r === num(player.__r) && String(b.playerId) === pid && b.buildingId === 4) {
          skippedChosen = true;
          removedChosenMine = true;
          continue;
        }
        if (b.buildingId === 1) {
          out.satelliteOf = owner;
          if (b.isPartOfFed === 1 && !out.federations.includes(owner)) out.federations.push(owner);
          continue;
        }
        if (b.buildingId === 2) {
          out.gaiaformerOf = owner;
          continue;
        }
        if (b.buildingId === 3) {
          out.building = { type: 'sp', player: owner };
          if (b.isPartOfFed === 1 && !out.federations.includes(owner)) out.federations.push(owner);
          continue;
        }
        const type = BUILDINGS[b.buildingId - 4];
        if (type === undefined) continue;
        if (out.building !== undefined && out.building.player !== owner) {
          if (out.building.player === lantids && out.building.type === 'mine') {
            out.additionalMine = out.building.player;
            out.building = { type, player: owner };
          } else {
            out.additionalMine = owner;
          }
        } else {
          out.building = { type, player: owner };
        }
        placed[type][owner]!++;
        if (b.isPartOfFed === 1 && !out.federations.includes(owner)) out.federations.push(owner);
      }
    }
  }
  for (const hex of Object.values(converted)) {
    if (hex.planet === 'lost' && hex.satelliteOf !== undefined && hex.building?.type === 'mine') {
      hex.additionalMine = hex.building.player;
      delete hex.building;
    }
  }
  state.map = converted;
  const p = state.players[seat]!;
  const research = (player.research ?? []) as unknown[];
  p.research = { terra: 0, nav: 0, int: 0, gaia: 0, eco: 0, sci: 0 };
  for (const [index, track] of BGA_RESEARCH_TRACKS.entries()) {
    if (track !== null) p.research[track] = num(research[index]);
  }
  p.resources = {
    ore: num(player.ore), credits: num(player.gold), knowledge: num(player.knowledge), qic: num(player.qic),
  };
  const buildings = (player.buildings ?? {}) as Record<string, unknown>;
  p.buildings.mine = num(buildings[4]) + (removedChosenMine ? 1 : 0);
  p.buildings.ts = num(buildings[5]);
  p.buildings.lab = num(buildings[6]);
  p.buildings.ac1 = num(buildings[7]);
  p.buildings.ac2 = num(buildings[8]);
  p.buildings.pi = num(buildings[9]);
  const supply = { mine: 8, ts: 4, lab: 3, ac1: 1, ac2: 1, pi: 1 };
  for (const type of BUILDINGS) {
    if (!ignoreBuildingSupply && placed[type][seat] !== supply[type] - p.buildings[type]) return null;
  }
  p.vp = num(player.score);
  const power = (player.power ?? []) as unknown[];
  p.power = { ...p.power, gaia: num(power[0]), bowl1: num(power[1]), bowl2: num(power[2]), bowl3: num(power[3]) };
  p.federationTokens = Array.from({ length: held }, () => ({ id: 'fed5' as const, flipped: false }));
  p.booster = null;
  const techs = (player.techs ?? []) as { techId?: unknown; isCovered?: unknown; coveredTechId?: unknown }[];
  const restoredTechs: TechTileId[] = [];
  for (const tile of techs) {
    if (ignoreUnknownTechs) continue;
    if (num(tile.isCovered) !== 0 || num(tile.coveredTechId) !== 0) return null;
    const id = num(tile.techId);
    const restored = bgaTechTileId(id);
    if (restored === undefined) return null;
    restoredTechs.push(restored);
  }
  p.techTiles = restoredTechs;
  p.advTechTiles = [];
  p.gaiaformers = {
    total: num(player.numAvailGaiaformers), available: num(player.numAvailGaiaformers), inGaia: 0, lost: 0,
  };
  restoreBgaColonies(state, seat);
  return state;
}

/** 从轮首地图和已获得的圣器还原两项殖民记录。附加矿只贡献扇区。 */
export function restoreBgaColonies(state: GameState, seat: PlayerIndex): void {
  const p = state.players[seat]!;
  const planets = new Set<PlanetType>();
  const sectors = new Set<typeof p.colonizedSectors[number]>();
  for (const hex of Object.values(state.map)) {
    const own = (hex.building?.player === seat && hex.building.type !== 'sp' && hex.building.type !== 'gf') ||
      (hex.planet === 'lost' && hex.satelliteOf === seat);
    if (own) planets.add(hex.planet);
    if ((own || hex.additionalMine === seat) && hex.sector !== 'interspace') sectors.add(hex.sector);
  }
  for (const { id } of p.artifacts) {
    if (id === 'art-asteroid') planets.add('asteroid');
    if (id === 'art-proto') planets.add('proto');
  }
  p.colonizedPlanetTypes = [...planets];
  p.colonizedSectors = [...sectors];
}
