import type { HexKey } from '../hex.js';
import { mapKeys, mapNeighbors } from '../map.js';
import type { GameState } from '../types.js';

/** Verify a route against paths that can use any of the player's buildings at zero cost. */
export function federationRouteValidator(
  state: GameState,
  groups: HexKey[][],
  forbidden: Set<HexKey>,
  placeable: (hex: HexKey) => boolean,
) {
  const owner = new Map<HexKey, number>();
  const ids = new Map(groups.map((group, i) => [group, i]));
  groups.forEach((group, i) => group.forEach(h => owner.set(h, i)));
  const keys = mapKeys(state.map).filter(h => !forbidden.has(h) && (owner.has(h) || placeable(h)));
  const index = new Map(keys.map((h, i) => [h, i]));
  const edges = keys.map(h => mapNeighbors(state.map, h).flatMap(n => {
    const vertex = index.get(n);
    return vertex === undefined ? [] : [vertex];
  }));
  const weight = keys.map(h => owner.has(h) ? 0 : 1);
  const terminals = groups.map(group => group.map(h => index.get(h)!));
  const adjacent = keys.map((_, i) => edges[i]!.flatMap(n => {
    const group = owner.get(keys[n]!);
    return group === undefined ? [] : [group];
  }));
  const vertexCount = keys.length;
  const infinity = vertexCount + 1;
  const useBitmask = groups.length <= 30;
  const bitCache = new Map<number, Uint16Array>();
  const strCache = new Map<string, Uint16Array>();
  // 每点出队首次即达最短路，总松弛不超过有向边数 6V；前推最多 6V、后推最多 V + 6V，预留足额偏移。
  // 递归调用在自身 BFS 前已结束，可共享缓冲区。
  const dequeBase = vertexCount * 6 + 4;
  const deque = new Int32Array(vertexCount * 13 + 8);
  const countScratch = new Uint32Array(vertexCount + 2);

  // Minimum node cost of a connected tree spanning the specified terminal groups and vertex v.
  // Join two smaller trees at v (pay for v once), then extend their common stem by shortest paths.
  function distances(set: number[]): Uint16Array {
    let maskKey = 0;
    let strKey = '';
    if (useBitmask) {
      for (const id of set) maskKey |= 1 << id;
      const hit = bitCache.get(maskKey);
      if (hit !== undefined) return hit;
    } else {
      strKey = set.join(',');
      const hit = strCache.get(strKey);
      if (hit !== undefined) return hit;
    }
    const dist = new Uint16Array(vertexCount).fill(infinity);
    if (set.length === 1) {
      for (const v of terminals[set[0]!]!) dist[v] = 0;
    } else {
      const last = 1 << (set.length - 1);
      for (let mask = 1; mask < last; mask++) {
        const left: number[] = [];
        const right: number[] = [];
        set.forEach((id, i) => ((mask & (1 << i)) !== 0 ? left : right).push(id));
        const a = distances(left);
        const b = distances(right);
        for (let v = 0; v < vertexCount; v++) {
          const cost = a[v]! + b[v]! - weight[v]!;
          if (cost < dist[v]!) dist[v] = cost;
        }
      }
    }

    // 0-1 BFS：初始距离经计数排序入队，0 权边入队首、1 权边入队尾，最终 dist 与桶式 Dijkstra 逐值一致。
    countScratch.fill(0);
    for (let v = 0; v < vertexCount; v++) {
      if (dist[v]! < infinity) countScratch[dist[v]! + 1]!++;
    }
    for (let c = 1; c < countScratch.length; c++) countScratch[c]! += countScratch[c - 1]!;
    let head = dequeBase;
    let tail = dequeBase;
    for (let v = 0; v < vertexCount; v++) {
      const d = dist[v]!;
      if (d < infinity) deque[dequeBase + countScratch[d]!++] = v;
    }
    tail += countScratch[infinity - 1]!;
    while (head < tail) {
      const v = deque[head++]!;
      const cost = dist[v]!;
      for (const n of edges[v]!) {
        const w = weight[n]!;
        const next = cost + w;
        if (next >= dist[n]!) continue;
        dist[n] = next;
        if (w === 0) deque[--head] = n;
        else deque[tail++] = n;
      }
    }
    if (useBitmask) bitCache.set(maskKey, dist);
    else strCache.set(strKey, dist);
    return dist;
  }

  function isShortest(selected: HexKey[][], satellites: Set<HexKey>): boolean {
    const set = selected.map(group => ids.get(group)!).sort((a, b) => a - b);
    for (const h of satellites) {
      if (owner.has(h) || adjacent[index.get(h)!]!.some(id => !set.includes(id))) return false;
    }
    // If even one pair needs the entire budget, the proposed connected tree is already shortest.
    for (let a = 0; a < set.length - 1; a++) {
      const from = distances([set[a]!]);
      for (let b = a + 1; b < set.length; b++) {
        if (from[terminals[set[b]!]![0]!] === satellites.size) return true;
      }
    }
    // Root the tree at a building of the last group. Its other buildings are connected for free.
    const last = set.pop()!;
    return distances(set)[terminals[last]![0]!] === satellites.size;
  }

  // Recover an optimal tree using only the chosen groups. Distances above allow ALL
  // friendly buildings as free transit, as required when comparing satellite costs.
  const groupAt = keys.map(h => owner.get(h));
  function shorterRoute(selected: HexKey[][], original: Set<HexKey>): Set<HexKey> {
    const set = selected.map(group => ids.get(group)!).sort((a, b) => a - b);
    const root = terminals[set[set.length - 1]!]![0]!;
    // Connecting any two groups is a lower bound for the entire tree.
    for (let a = 0; a < set.length - 1; a++) {
      const from = distances([set[a]!]);
      for (let b = a + 1; b < set.length; b++) {
        if (from[terminals[set[b]!]![0]!]! >= original.size) return original;
      }
    }
    const required = set.slice(0, -1);
    const optimum = distances(required)[root]!;
    if (optimum >= original.size) return original;

    const selectedIds = new Set(set);
    const allowed = keys.map((_, v) => {
      const group = groupAt[v];
      return group !== undefined ? selectedIds.has(group) : adjacent[v]!.every(id => selectedIds.has(id));
    });
    const subsets = new Map<number, number[]>();
    function subset(mask: number): number[] {
      let members = subsets.get(mask);
      if (members === undefined) {
        members = required.filter((_, i) => (mask & (1 << i)) !== 0);
        subsets.set(mask, members);
      }
      return members;
    }
    // Different optimum trees may exist. Following a single predecessor can lead
    // through an unselected mine even when an equally cheap isolated route exists.
    const memo = new Map<number, number[] | null>();
    function recover(mask: number, vertex: number): number[] | null {
      const group = groupAt[vertex];
      const sites = group === undefined ? [vertex] : terminals[group]!;
      const key = mask * keys.length + sites[0]!;
      const saved = memo.get(key);
      if (saved !== undefined) return saved;
      const members = subset(mask);
      const dist = distances(members);
      const cost = dist[vertex]!;
      let path: number[] | null = null;
      if (members.length === 1 && group === members[0]) {
        path = [];
      } else {
        // Treat a connected compound of buildings as one zero-cost vertex. Every
        // walk around a cycle in the contracted graph costs at least one satellite.
        for (const site of sites) {
          for (const next of edges[site]!) {
            if (!allowed[next] || (group !== undefined && groupAt[next] === group)) continue;
            if (dist[next]! + weight[vertex]! !== cost) continue;
            const branch = recover(mask, next);
            if (branch !== null) {
              path = group === undefined ? [...branch, vertex] : branch;
              break;
            }
          }
          if (path !== null) break;
        }
        if (path === null) {
          for (let left = (mask - 1) & mask; left > 0; left = (left - 1) & mask) {
            const right = mask ^ left;
            if (left > right) continue;
            if (distances(subset(left))[vertex]! + distances(subset(right))[vertex]! - weight[vertex]! !== cost) continue;
            const a = recover(left, vertex);
            if (a === null) continue;
            const b = recover(right, vertex);
            if (b !== null) {
              path = [...a, ...b];
              break;
            }
          }
        }
      }
      memo.set(key, path);
      return path;
    }

    const path = recover((1 << required.length) - 1, root);
    return path === null ? original : new Set(path.map(v => keys[v]!));
  }

  return { isShortest, shorterRoute };
}
