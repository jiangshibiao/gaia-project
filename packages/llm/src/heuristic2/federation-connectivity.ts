import { enumerateFederationShapes, FEDERATION_MIN_POWER, mapNeighbors, type GameState, type HexKey, type PlayerIndex } from '@gaia/engine';

export function federationPowerThreshold(state: GameState, seat: PlayerIndex): number {
  const p = state.players[seat]!;
  return p.faction === 'xenos' && p.buildings.pi === 0 ? FEDERATION_MIN_POWER - 1 : FEDERATION_MIN_POWER;
}

const FEWEST_FEDERATION_SATELLITES_CACHE = new WeakMap<GameState, Map<PlayerIndex, number | null>>();

export function fewestFederationSatellites(state: GameState, seat: PlayerIndex): number | null {
  let bySeat = FEWEST_FEDERATION_SATELLITES_CACHE.get(state);
  if (bySeat === undefined) {
    bySeat = new Map();
    FEWEST_FEDERATION_SATELLITES_CACHE.set(state, bySeat);
  }
  const cached = bySeat.get(seat);
  if (cached !== undefined || bySeat.has(seat)) return cached ?? null;
  let best: number | null = null;
  for (const shape of enumerateFederationShapes(state, seat)) {
    if (best === null || shape.satellites.length < best) best = shape.satellites.length;
  }
  bySeat.set(seat, best);
  return best;
}

export interface FederationComponentShape {
  members: number[];
  satellites: number;
}

interface ComponentShapeCache {
  pairs?: Map<number, FederationComponentShape[]>;
  triples?: FederationComponentShape[];
}

const COMPONENT_SHAPES_CACHE = new WeakMap<GameState, Map<PlayerIndex, Map<Map<HexKey, number>, ComponentShapeCache>>>();

function componentShapeCache(state: GameState, seat: PlayerIndex, compOf: Map<HexKey, number>): ComponentShapeCache {
  let bySeat = COMPONENT_SHAPES_CACHE.get(state);
  if (bySeat === undefined) {
    bySeat = new Map();
    COMPONENT_SHAPES_CACHE.set(state, bySeat);
  }
  let byComponents = bySeat.get(seat);
  if (byComponents === undefined) {
    byComponents = new Map();
    bySeat.set(seat, byComponents);
  }
  let cached = byComponents.get(compOf);
  if (cached === undefined) {
    cached = {};
    byComponents.set(compOf, cached);
  }
  return cached;
}

export function federationComponentShapes(
  state: GameState,
  seat: PlayerIndex,
  compOf: Map<HexKey, number>,
  pvs: number[],
  maxSatellites = 2,
): FederationComponentShape[] {
  const cache = componentShapeCache(state, seat, compOf);
  const pairs = cache.pairs ?? new Map<number, FederationComponentShape[]>();
  cache.pairs = pairs;
  const cached = pairs.get(maxSatellites);
  if (cached !== undefined) return cached;
  const members = pvs.map(() => [] as HexKey[]);
  for (const [hex, id] of compOf) members[id]!.push(hex);
  const shapes = pvs.map((_, i) => ({ members: [i], satellites: 0 }));
  for (let i = 0; i < pvs.length; i++) {
    for (let j = i + 1; j < pvs.length; j++) {
      const satellites = federationSatelliteDistance(state, seat, members[i]!, members[j]!, maxSatellites + 1);
      if (satellites === null || satellites < 1 || satellites > maxSatellites) continue;
      shapes.push({ members: [i, j], satellites });
    }
  }
  pairs.set(maxSatellites, shapes);
  return shapes;
}

function satellitePlaceable(state: GameState, hexKey: HexKey): boolean {
  const hex = state.map[hexKey]!;
  if (hex.planet !== 'empty' || hex.ship !== undefined) return false;
  return hex.building === undefined || hex.building.type === 'sp';
}

/** 两组端点间最少卫星数；中间格必须真实可放卫星，并遵守旧联邦禁入区。 */
export function federationSatelliteDistance(
  state: GameState,
  seat: PlayerIndex,
  from: HexKey[],
  to: HexKey[],
  maxEdges = Number.POSITIVE_INFINITY,
): number | null {
  if (from.length === 0 || to.length === 0) return null;
  const target = new Set(to);
  const forbidden = satelliteForbiddenHexes(state, seat);
  const distances = new Map<HexKey, number>();
  const queue: HexKey[] = [];
  for (const hex of from) {
    if (forbidden.has(hex)) continue;
    distances.set(hex, 0);
    queue.push(hex);
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const current = queue[cursor]!;
    const edges = distances.get(current)!;
    if (target.has(current)) return Math.max(0, edges - 1);
    if (edges >= maxEdges) continue;
    for (const nb of mapNeighbors(state.map, current)) {
      if (distances.has(nb) || forbidden.has(nb)) continue;
      if (!target.has(nb) && !satellitePlaceable(state, nb)) continue;
      distances.set(nb, edges + 1);
      queue.push(nb);
    }
  }
  return null;
}

function satelliteForbiddenHexes(state: GameState, seat: PlayerIndex): Set<HexKey> {
  const forbidden = new Set<HexKey>();
  if (state.players[seat]!.faction === 'ivits') return forbidden;
  for (const [key, hex] of Object.entries(state.map)) {
    if (!hex.federations.includes(seat)) continue;
    forbidden.add(key as HexKey);
    for (const nb of mapNeighbors(state.map, key as HexKey)) forbidden.add(nb);
  }
  return forbidden;
}

function tripleSatelliteDistance(
  state: GameState,
  seat: PlayerIndex,
  members: HexKey[][],
  indices: readonly [number, number, number],
): number | null {
  const forbidden = satelliteForbiddenHexes(state, seat);
  const bits = new Map<HexKey, number>();
  indices.forEach((component, bit) => {
    for (const hex of members[component]!) bits.set(hex, 1 << bit);
  });
  const best = new Map<string, number>();
  const queue: { hex: HexKey; mask: number; cost: number }[] = [];
  const push = (hex: HexKey, mask: number, cost: number): void => {
    if (cost > 4) return;
    const key = `${hex}|${mask}`;
    const previous = best.get(key);
    if (previous !== undefined && previous <= cost) return;
    best.set(key, cost);
    queue.push({ hex, mask, cost });
  };
  indices.forEach((component, bit) => {
    for (const hex of members[component]!) {
      if (!forbidden.has(hex)) push(hex, 1 << bit, 0);
    }
  });
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const current = queue[cursor]!;
    if (current.mask === 7) return current.cost;
    for (const nb of mapNeighbors(state.map, current.hex)) {
      if (forbidden.has(nb)) continue;
      const bit = bits.get(nb) ?? 0;
      if (bit === 0 && !satellitePlaceable(state, nb)) continue;
      push(nb, current.mask | bit, current.cost + (bit === 0 ? 1 : 0));
    }
  }
  return null;
}

/** 三个真实分量、至多四卫星的低成本候选；共享卫星由带分量掩码的 BFS 去重。 */
export function federationComponentTriples(
  state: GameState,
  seat: PlayerIndex,
  compOf: Map<HexKey, number>,
  pvs: number[],
): FederationComponentShape[] {
  const cache = componentShapeCache(state, seat, compOf);
  if (cache.triples !== undefined) return cache.triples;
  const members = pvs.map(() => [] as HexKey[]);
  for (const [hex, id] of compOf) members[id]!.push(hex);
  const threshold = federationPowerThreshold(state, seat);
  const shapes: FederationComponentShape[] = [];
  for (let i = 0; i < pvs.length; i++) {
    for (let j = i + 1; j < pvs.length; j++) {
      for (let k = j + 1; k < pvs.length; k++) {
        if (pvs[i]! + pvs[j]! + pvs[k]! > threshold) continue;
        const satellites = tripleSatelliteDistance(state, seat, members, [i, j, k]);
        if (satellites !== null) shapes.push({ members: [i, j, k], satellites });
      }
    }
  }
  cache.triples = shapes;
  return shapes;
}
