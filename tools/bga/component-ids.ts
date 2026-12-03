import { HOME_PLANET_TYPES, type AdvTechTileId, type ArtifactId, type BoardActionId, type FederationTokenId, type HomePlanetType, type ScoringTileId, type ShipId, type TechTileId, type TinkeringTileId } from '@gaia/engine';

const powerActions = new Map<number, BoardActionId>([
  [1, 'power7'], [2, 'power3'], [3, 'power4'], [4, 'power5'], [5, 'power1'],
  [11, 'power6'], [12, 'power2'],
]);

/** notifyAction.actionId 与 board.usedActions 的下标一致，按实际奖励映射到引擎。 */
export function bgaPowerActionId(id: number): BoardActionId | undefined {
  return powerActions.get(id);
}

/** 船载科技的 BGA 编号。40 号拿片后、升轨前的建矿通知对应两步免费改造。 */
export const BGA_TECH_TILES = new Map<number, TechTileId>([
  [40, 'techlf1'], [41, 'techlf2'], [42, 'techlf3'],
]);

/** BGA 科技编号来自对局通知。3 号立即给 7 VP，4 号在盖亚建矿时给 3 VP。 */
const standardTiles: ReadonlyMap<number, TechTileId> = new Map([
  [1, 'tech1'], [2, 'tech2'], [3, 'tech4'], [4, 'tech7'], [5, 'tech3'],
  [6, 'tech5'], [7, 'tech6'], [8, 'tech8'], [9, 'tech9'],
  ...BGA_TECH_TILES,
]);

export function bgaTechTileId(id: number): TechTileId | undefined {
  return standardTiles.get(id);
}

// 标准板、高级板、圣器和联邦标记各有自己的编号表。
const advancedTiles: ReadonlyMap<number, AdvTechTileId> = new Map([
  [10, 'advtech3'], [11, 'advtech11'], [12, 'advtech13'],
  [13, 'advtech4'], [14, 'advtech6'], [15, 'advtech10'],
  [16, 'advtech8'], [17, 'advtech12'], [18, 'advtech9'],
  [19, 'advtech1'], [20, 'advtech5'], [21, 'advtech7'],
  [22, 'advtech2'], [23, 'advtech14'], [24, 'advtech15'],
  [30, 'advtechlf1'], [31, 'advtechlf2'], [32, 'advtechlf4'],
  [33, 'advtechlf3'], [34, 'advtechlf6'], [35, 'advtechlf5'],
]);

const artifacts: ReadonlyMap<number, ArtifactId> = new Map([
  [1, 'art-asteroid'], [2, 'art-proto'], [3, 'art-gaia'], [4, 'art-sci'],
  [5, 'art-track'], [6, 'art-deep'], [7, 'art-planet'], [8, 'art-3k1q'],
  [9, 'art-3c3o'], [10, 'art-5c2o'], [11, 'art-fed'], [12, 'art-pwt'],
  [13, 'art-1k1o'],
]);

const federationTokens: ReadonlyMap<number, FederationTokenId> = new Map([
  [1, 'fed1'], [2, 'fed2'], [3, 'fed3'], [4, 'fed4'], [5, 'fed5'], [6, 'fed6'],
  [7, 'gleens'], [10, 'fedlf1'], [11, 'fedlf2'], [12, 'fedlf3'],
  [13, 'fedlf4'], [14, 'fedlf7'], [15, 'fedlf5'], [16, 'fedlf6'], [17, 'fedlf8'],
]);

export function bgaAdvancedTileId(id: number): AdvTechTileId | undefined {
  return advancedTiles.get(id);
}

export function bgaArtifactId(id: number): ArtifactId | undefined {
  return artifacts.get(id);
}

export function bgaFederationTokenId(id: number): FederationTokenId | undefined {
  return federationTokens.get(id);
}

export const bgaRoundScoring: ReadonlyMap<number, ScoringTileId> = new Map([
  [1, 'score1'], [2, 'score2'], [3, 'score3'], [4, 'score4'],
  [5, 'score8'], [6, 'score5'], [7, 'score9'], [8, 'score6'],
  [9, 'score7'], [10, 'score10'], [11, 'scorelf1'], [12, 'scorelf2'], [13, 'scorelf3'],
]);

/** 玩家面板的 terraBoard 记录该阵营三种需要三步改造的星球。 */
export function bgaThreeStepPlanets(value: unknown): HomePlanetType[] | undefined {
  if (!Array.isArray(value) || value.length !== 3 || new Set(value).size !== 3) return undefined;
  const planets: HomePlanetType[] = [];
  for (const id of value) {
    if (!Number.isInteger(id) || id < 1 || id > HOME_PLANET_TYPES.length) return undefined;
    planets.push(HOME_PLANET_TYPES[id - 1]!);
  }
  return planets;
}

const tinkeringTiles: readonly TinkeringTileId[] = ['tink1', 'tink2', 'tink3', 'tink4', 'tink5', 'tink6'];

export function bgaTinkeringTileId(id: number): TinkeringTileId | undefined {
  return tinkeringTiles[id - 1];
}

export const BGA_SHIPS: ReadonlyMap<number, ShipId> = new Map([[15, 'eclipse'], [16, 'tfmars'], [17, 'rebellion'], [18, 'twilight']]);

/** 穿梭机部署通知同时包含探索文字和目标船板编号。 */
export function bgaExplorationShip(event: { type?: string; log?: string; args?: Record<string, unknown> }): ShipId | undefined {
  if (event.type !== 'notifyGeneric' || !event.log?.includes('to explore [SHIP${shipType}]')) return undefined;
  const ship = event.args?.shipType;
  return typeof ship === 'number' ? BGA_SHIPS.get(ship) : undefined;
}
