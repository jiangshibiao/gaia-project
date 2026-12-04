/**
 * form-federation 主行动：联邦形状枚举、校验与结算。
 *
 * 规则（gaia-base-rules "Form a Federation" + rules-summary §1）：
 * - 参与星球：己方已殖民星球（pv>0 建筑 / Lantids 附加矿 / Lost Planet /
 *   Ivits 空间站），不得已在其它联邦（Ivits 扩展除外）。
 * - 连通：相邻直连 + 卫星桥接。卫星格须为可放置空格（非星球、无建筑
 *   （对手空间站除外）、无飞船），与联邦星球/卫星相邻；每格可被多方联邦
 *   共用（参考引擎行为；satelliteOf 记首个放置者，federations 为多玩家列表）。
 * - power value 总和 ≥7（xenos PI ≥6；Ivits 扩展 ≥7X，X=已有标记数+1，
 *   不含 Terraforming L5 枚）；pv 含 tech3/bescods PI/Moweyds 环加成
 *   （charge.ts buildingPowerValue）+ 附加矿/Lost Planet/空间站各 1；卫星不计 pv。
 * - 卫星数必须最少（对所选星球集）；每枚星球/卫星只属一个联邦；
 *   新联邦不得与已有联邦相邻（Ivits 扩展恰好相反：必须连入已有联邦）。
 * - 卫星费用：每颗弃 1 power token（任意区，规范化顺序见 state.ts
 *   discardPowerTokens）；Ivits 付 1q 替代。
 * - 结算：hex.federations 登记（星球+卫星）、拿标记（绿面、立即得奖励）、
 *   触发 onFederationFormed（score4 +5vp）。
 *
 * 枚举策略（对齐参考引擎 possibleCombinationsForFederations）：
 * 对玩家未入联邦的已殖民星球按邻接聚成连通分量，枚举
 * (a) 每个 pv 达标且满足相邻约束的单分量联邦；
 * (b) 分量子集枚举（≤12 分量）：pv ≥ 阈值且**极小**（去掉任一分量即不达标，
 *     = "不得多用星球+卫星"），连通卫星取 Steiner 最少树（TM 启发式，
 *     路径共享格只计 1 颗，与参考引擎 spanningTree heuristic 同型）；
 * (c) 分量数 >12 时保留两两合并，并按剩余电力枚举必需分量组合；旧局只查两两和全体 MST。
 * 只做两两合并/全体 MST 会漏掉 3+ 分量部分合并解，故 (b) 必须枚举子集。
 */
import { IllegalActionError } from '../errors.js';
import type { Action, FederationTokenId, FreeMineOptions, GameState, PlayerIndex, PowerAreaAmounts } from '../types.js';
import { parseHexKey, type HexKey } from '../hex.js';
import { mapKeys, mapNeighbors } from '../map.js';
import { FEDERATION_TOKENS } from '../data/federations.js';
import { FEDERATION_MIN_POWER, SATELLITES_PER_PLAYER } from '../data/prices.js';
import { addVp, applyGain, discardPowerTokens, discardPowerTokensFrom, gainPowerTokensToBowl3, player, powerTokensInCycle, spendResources } from '../state.js';
import { onFederationFormed } from '../triggers.js';
import { buildingPowerValue } from './charge.js';
import { settlePendingAfter } from './tech.js';
import { federationRouteValidator } from './federation-distance.js';

export function usesStandardIvitsFederationRules(state: GameState): boolean {
  const rules = state.config.ivitsFederationRules;
  return rules === 'standard' || rules === 'minimal-extensions';
}

/** 一个联邦形状（参与星球 + 新建卫星）。 */
export interface FederationShape {
  planets: HexKey[];
  satellites: HexKey[];
}

/** hex 上该玩家的联邦 pv（建筑 pv + 附加矿/Lost Planet/空间站各 1；卫星 0）。 */
export function federationPvOf(state: GameState, idx: PlayerIndex, hexKey: HexKey): number {
  const hex = state.map[hexKey]!;
  let pv = buildingPowerValue(state, idx, hex);
  if (hex.additionalMine === idx) {
    pv += 1;
  }
  if (hex.planet === 'lost' && hex.satelliteOf === idx) {
    pv += 1;
  }
  if (hex.building?.type === 'sp' && hex.building.player === idx) {
    pv += 1;
  }
  return pv;
}

/**
 * 新建筑并入邻近联邦（参照参考引擎 player.ts addBuildingToNearbyFederation）：
 * 非 gf 建筑落在与己联邦相邻的格时，其"建筑群"（新格 + 经己联邦格/联邦价值>0
 * 的己建筑格连通扩展）全部登记进该玩家的联邦。建矿/升级/空间站均走此路径。
 */
export function nearbyFederationAdditions(state: GameState, idx: PlayerIndex, hexKey: HexKey): HexKey[] {
  const hex = state.map[hexKey]!;
  if (hex.federations.includes(idx)) {
    return [];
  }
  const hasFederationNeighbor = mapNeighbors(state.map, hexKey).some((nb) =>
    state.map[nb]!.federations.includes(idx),
  );
  if (!hasFederationNeighbor) {
    return [];
  }
  const group = new Set<HexKey>([hexKey]);
  const queue = [hexKey];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const nb of mapNeighbors(state.map, cur)) {
      if (group.has(nb)) {
        continue;
      }
      if (state.map[nb]!.federations.includes(idx) || federationPvOf(state, idx, nb) > 0) {
        group.add(nb);
        queue.push(nb);
      }
    }
  }
  return [...group].filter(key => !state.map[key]!.federations.includes(idx));
}

export function addBuildingToNearbyFederation(state: GameState, idx: PlayerIndex, hexKey: HexKey): void {
  for (const key of nearbyFederationAdditions(state, idx, hexKey)) {
    const hex = state.map[key]!;
    hex.federations = [...hex.federations, idx];
  }
}

/** 该玩家 hex 是否可作为联邦星球节点（pv>0）。 */
function isFederationPlanet(state: GameState, idx: PlayerIndex, hexKey: HexKey): boolean {
  return federationPvOf(state, idx, hexKey) > 0;
}

/** 联邦标记供应中该玩家可拿的 id（gleens 标记仅 gleens 可拿；LF 含已探索船上的金框标记）。 */
function availableTokenIds(state: GameState, idx: PlayerIndex): FederationTokenId[] {
  const p = state.players[idx]!;
  const supply = state.board.federationTokens;
  const out: FederationTokenId[] = [];
  for (const id in supply) {
    const tokenId = id as FederationTokenId;
    if ((supply[tokenId] ?? 0) <= 0) {
      continue;
    }
    const def = FEDERATION_TOKENS[tokenId];
    if (def.gleensOnly === true && p.faction !== 'gleens') {
      continue;
    }
    out.push(tokenId);
  }
  // LF：有穿梭机且仍有标记的船。
  for (const ship of state.board.ships) {
    if (ship.federationToken === null) continue;
    for (const shuttle of p.shuttles) {
      if (shuttle.ship === ship.id) {
        out.push(ship.federationToken);
        break;
      }
    }
  }
  return out;
}

/**
 * 联邦标记奖励结算（拿标记与"重结算"共用；原地修改）。
 * 返回需要转 pending 的即时效果（fedlf2 拿板 / fedlf3、fedlf4 免费建矿）。
 */
export function applyFederationTokenReward(
  state: GameState,
  idx: PlayerIndex,
  tokenId: FederationTokenId,
): { freeMine?: FreeMineOptions; gainTechTile?: boolean } {
  const p = player(state, idx);
  const def = FEDERATION_TOKENS[tokenId];
  addVp(p, def.vp);
  if (def.other !== undefined) {
    applyGain(state, idx, def.other);
  }
  switch (def.immediate) {
    case 'tech-tile':
      return { gainTechTile: true };
    case 'free-mine-unlimited-range':
      // 无限射程、免矿费；terraform 步 ore 照付、Gaia 星球 qic 照付。
      return { freeMine: { unlimitedRange: true, waiveMineCost: true } };
    case 'free-mine-3-steps':
      // 3 免费步、免矿费；可 qic 加程。
      return { freeMine: { freeTerraformSteps: 3, waiveMineCost: true } };
    case 'power-tokens-bowl3':
      // fedlf8：2 个 power token 直接 III 区。
      gainPowerTokensToBowl3(p, 2);
      return {};
    default:
      return {};
  }
}

/** 该玩家的联邦 pv 阈值（xenos PI 6；Ivits 扩展 7X；其余 7）。 */
function federationThreshold(state: GameState, idx: PlayerIndex, extending: boolean): number {
  const p = state.players[idx]!;
  if (p.faction === 'ivits' && extending) {
    const owned = p.federationTokens.filter((t) => t.fromTerraformingL5 !== true).length;
    return FEDERATION_MIN_POWER * (owned + 1);
  }
  if (p.faction === 'xenos' && p.buildings.pi === 0) {
    return 6;
  }
  return FEDERATION_MIN_POWER;
}

/** 玩家已有联邦的全部 hex（星球+卫星+空间站；federations 登记）。 */
function existingFederationHexes(state: GameState, idx: PlayerIndex): Set<HexKey> {
  const out = new Set<HexKey>();
  for (const key of mapKeys(state.map)) {
    if (state.map[key]!.federations.includes(idx)) {
      out.add(key);
    }
  }
  return out;
}

/** 卫星可放置格：非星球、无建筑（空间站格可放）、无飞船。
 * 已有卫星（对手）的格可再放（参考引擎：excludedHexes 只排除己方联邦格；
 * hex.federations 是多玩家列表，satelliteOf 记录首个放置者）。 */
function satellitePlaceable(state: GameState, hexKey: HexKey): boolean {
  const hex = state.map[hexKey]!;
  if (hex.planet !== 'empty' || hex.ship !== undefined) {
    return false;
  }
  return hex.building === undefined || hex.building.type === 'sp';
}

/**
 * 两组 hex 之间的最少卫星路径（BFS；中间格须可放置卫星）。
 * forbidden 为不可经过的格（已有联邦格及其邻格——相邻约束）。
 * 返回中间卫星格列表；不可达返回 null。
 */
function satellitePath(
  state: GameState,
  from: HexKey[],
  to: HexKey[],
  forbidden: Set<HexKey>,
): HexKey[] | null {
  const target = new Set(to);
  const prev = new Map<HexKey, HexKey | null>();
  const queue: HexKey[] = [];
  for (const h of from) {
    prev.set(h, null);
    queue.push(h);
  }
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    if (target.has(cur)) {
      // 回溯路径，去掉两端星球格，剩下的即卫星格。
      const path: HexKey[] = [];
      let node: HexKey | null = cur;
      while (node !== null) {
        path.unshift(node);
        node = prev.get(node) ?? null;
      }
      return path.slice(1, -1);
    }
    for (const nb of mapNeighbors(state.map, cur)) {
      if (prev.has(nb) || forbidden.has(nb)) {
        continue;
      }
      if (!target.has(nb) && !satellitePlaceable(state, nb)) {
        continue;
      }
      prev.set(nb, cur);
      queue.push(nb);
    }
  }
  return null;
}

/**
 * 按起点组共享一次 BFS 计算组间最少卫星路径：他组非空格星球仅作终端叶子入队、不扩展邻边，
 * 因此到达任一组首个节点的弹出顺序与 prev 回溯链与逐组调用 satellitePath 完全一致。
 */
function createGroupPairPath(
  state: GameState,
  groups: HexKey[][],
  forbidden: Set<HexKey>,
): (i: number, j: number) => HexKey[] | null {
  const owner = new Map<HexKey, number>();
  groups.forEach((group, id) => group.forEach(h => owner.set(h, id)));
  const byRoot = new Map<number, { prev: Map<HexKey, HexKey | null>; hit: Map<number, HexKey> }>();
  return (i, j) => {
    let bfs = byRoot.get(i);
    if (bfs === undefined) {
      const from = groups[i]!;
      const prev = new Map<HexKey, HexKey | null>();
      const hit = new Map<number, HexKey>();
      const queue: HexKey[] = [];
      for (const h of from) {
        prev.set(h, null);
        queue.push(h);
      }
      for (let head = 0; head < queue.length; head++) {
        const cur = queue[head]!;
        const curGroup = owner.get(cur);
        if (curGroup !== undefined && curGroup !== i && !hit.has(curGroup)) hit.set(curGroup, cur);
        if (curGroup !== undefined && curGroup !== i && !satellitePlaceable(state, cur)) continue;
        for (const nb of mapNeighbors(state.map, cur)) {
          if (prev.has(nb) || forbidden.has(nb)) continue;
          if (!owner.has(nb) && !satellitePlaceable(state, nb)) continue;
          prev.set(nb, cur);
          queue.push(nb);
        }
      }
      bfs = { prev, hit };
      byRoot.set(i, bfs);
    }
    const node = bfs.hit.get(j);
    if (node === undefined) return null;
    const path: HexKey[] = [];
    for (let cur: HexKey | null = node; cur !== null; cur = bfs.prev.get(cur) ?? null) path.unshift(cur);
    return path.slice(1, -1);
  };
}

/** 邻接连通分量（星球节点间仅按直接相邻聚类）。 */
function connectedComponents(state: GameState, hexes: HexKey[]): HexKey[][] {
  const remaining = new Set(hexes);
  const out: HexKey[][] = [];
  while (remaining.size > 0) {
    const start = remaining.values().next().value as HexKey;
    remaining.delete(start);
    const comp = [start];
    for (let head = 0; head < comp.length; head++) {
      const cur = comp[head]!;
      for (const nb of mapNeighbors(state.map, cur)) {
        if (remaining.has(nb)) {
          remaining.delete(nb);
          comp.push(nb);
        }
      }
    }
    out.push(comp);
  }
  return out;
}

/** 分量 pv 总和。 */
function componentPv(state: GameState, idx: PlayerIndex, comp: HexKey[]): number {
  return comp.reduce((s, h) => s + federationPvOf(state, idx, h), 0);
}

interface FederationMapGraph {
  keys: HexKey[];
  index: Map<HexKey, number>;
  neighbors: Int32Array;
  degrees: Uint8Array;
  /** 所有坐标均在 [-15,16] 时预存 (q+15)|((r+15)<<5)，否则为 null（拓扑键回退字符串）。 */
  coordBase: Int32Array | null;
}

const federationGraphByMap = new WeakMap<GameState['map'], FederationMapGraph>();

/** 仅依赖建图后恒定的格集合与邻接关系（与 map.ts 的 mapKeys/mapNeighbors 缓存同不变量）。 */
function federationMapGraph(map: GameState['map']): FederationMapGraph {
  let graph = federationGraphByMap.get(map);
  if (graph !== undefined) return graph;
  const keys = mapKeys(map);
  const index = new Map<HexKey, number>(keys.map((key, i) => [key, i]));
  const neighbors = new Int32Array(keys.length * 6);
  const degrees = new Uint8Array(keys.length);
  let coordBase: Int32Array | null = new Int32Array(keys.length);
  for (let i = 0; i < keys.length; i++) {
    const nb = mapNeighbors(map, keys[i]!);
    degrees[i] = nb.length;
    for (let j = 0; j < nb.length; j++) neighbors[i * 6 + j] = index.get(nb[j]!)!;
    if (coordBase !== null) {
      const { q, r } = parseHexKey(keys[i]!);
      if (Number.isInteger(q) && Number.isInteger(r) && q >= -15 && q <= 16 && r >= -15 && r <= 16) {
        coordBase[i] = (q + 15) | ((r + 15) << 5);
      } else {
        coordBase = null;
      }
    }
  }
  graph = { keys, index, neighbors, degrees, coordBase };
  federationGraphByMap.set(map, graph);
  return graph;
}

/**
 * 星球集的最少卫星连接（Takahashi–Matsuyama Steiner 启发式，与参考引擎
 * spanningTree "heuristic" 同型）：多源 BFS 逐次把最近的未接入星球格并入树。
 * 返回所需卫星格集合；不可达（forbidden 阻挡）返回 null。
 * 注：按格共享去重——多条连接路径共用同一空格时只计 1 颗卫星（最少性）。
 * treeList 严格保持原 Set 的插入顺序（回溯依次入树、已在树中不动位），确保同长路径选择一致。
 */
function satelliteConnector(state: GameState, forbidden: Set<HexKey>): (planets: HexKey[]) => Set<HexKey> | null {
  const { keys, index, neighbors: allNeighbors, degrees: allDegrees } = federationMapGraph(state.map);
  const n = keys.length;
  const neighbors = new Int32Array(n * 6);
  const degrees = new Uint8Array(n);
  const placeable = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    placeable[i] = satellitePlaceable(state, keys[i]!) ? 1 : 0;
    let deg = 0;
    const degAll = allDegrees[i]!;
    for (let j = 0; j < degAll; j++) {
      const nb = allNeighbors[i * 6 + j]!;
      if (!forbidden.has(keys[nb]!)) neighbors[i * 6 + deg++] = nb;
    }
    degrees[i] = deg;
  }
  const queue = new Int32Array(n);
  const parent = new Int32Array(n);
  const treeList = new Int32Array(n);
  const visited = new Uint32Array(n);
  const inTree = new Uint32Array(n);
  const isTarget = new Uint8Array(n);
  const isRemaining = new Uint8Array(n);
  let generation = 0;
  let treeStamp = 0;

  return planets => {
    treeStamp++;
    let remainingCount = 0;
    for (const hex of planets) {
      const id = index.get(hex)!;
      if (isTarget[id] === 0) {
        isTarget[id] = 1;
        isRemaining[id] = 1;
        remainingCount++;
      }
    }
    const first = index.get(planets[0]!)!;
    isRemaining[first] = 0;
    remainingCount--;
    inTree[first] = treeStamp;
    treeList[0] = first;
    let treeCount = 1;
    let reachable = true;
    while (remainingCount > 0) {
      // 若存在与树直接相邻的待接星球，原 BFS 必先命中字典序首个 (树节点, 邻格) 且仅把该格入树，无需写队列。
      let adjacentHit = -1;
      for (let t = 0; t < treeCount && adjacentHit === -1; t++) {
        const cur = treeList[t]!;
        const base = cur * 6;
        const deg = degrees[cur]!;
        for (let j = 0; j < deg; j++) {
          const next = neighbors[base + j]!;
          if (isRemaining[next] === 1) {
            adjacentHit = next;
            break;
          }
        }
      }
      if (adjacentHit !== -1) {
        inTree[adjacentHit] = treeStamp;
        treeList[treeCount++] = adjacentHit;
        isRemaining[adjacentHit] = 0;
        remainingCount--;
        continue;
      }
      generation++;
      let length = 0;
      for (let t = 0; t < treeCount; t++) {
        const node = treeList[t]!;
        visited[node] = generation;
        parent[node] = -1;
        queue[length++] = node;
      }
      let hit = -1;
      for (let i = 0; i < length && hit === -1; i++) {
        const current = queue[i]!;
        const base = current * 6;
        const deg = degrees[current]!;
        for (let j = 0; j < deg; j++) {
          const next = neighbors[base + j]!;
          if (visited[next] === generation) continue;
          if (isRemaining[next] === 1) {
            parent[next] = current;
            hit = next;
            break;
          }
          if (placeable[next] === 1) {
            visited[next] = generation;
            parent[next] = current;
            queue[length++] = next;
          }
        }
      }
      if (hit === -1) {
        reachable = false;
        break;
      }
      // 从命中星球回溯入树，沿用原有同长路径及多源 BFS 的插入顺序。
      for (let node = hit; node !== -1; node = parent[node]!) {
        if (inTree[node] !== treeStamp) {
          inTree[node] = treeStamp;
          treeList[treeCount++] = node;
        }
        if (isRemaining[node] === 1) {
          isRemaining[node] = 0;
          remainingCount--;
        }
      }
    }
    let satellites: Set<HexKey> | null = null;
    if (reachable) {
      satellites = new Set<HexKey>();
      for (let t = 0; t < treeCount; t++) {
        const node = treeList[t]!;
        if (isTarget[node] === 0) satellites.add(keys[node]!);
      }
    }
    for (const hex of planets) {
      const id = index.get(hex)!;
      isTarget[id] = 0;
      isRemaining[id] = 0;
    }
    return satellites;
  };
}

/**
 * 三个连通分量的最短树有一个汇合点：一颗卫星或一个建筑分量。
 * 各分量先独立广搜可放卫星的空格；同一分量的建筑可以从不同位置免费出入。
 */
function threeGroupConnector(state: GameState, forbidden: Set<HexKey>) {
  const routes = new Map<HexKey[], Map<HexKey, { cost: number; previous?: HexKey }>>();
  function routesFrom(group: HexKey[]) {
    const cached = routes.get(group);
    if (cached !== undefined) return cached;
    const paths = new Map<HexKey, { cost: number; previous?: HexKey }>();
    const queue = [...group];
    for (const key of group) paths.set(key, { cost: 0 });
    for (let i = 0; i < queue.length; i++) {
      const key = queue[i]!;
      const cost = paths.get(key)!.cost + 1;
      for (const next of mapNeighbors(state.map, key)) {
        if (paths.has(next) || forbidden.has(next) || !satellitePlaceable(state, next)) continue;
        queue.push(next);
        paths.set(next, { cost, previous: key });
      }
    }
    routes.set(group, paths);
    return paths;
  }

  return (groups: HexKey[][], current: Set<HexKey>): Set<HexKey> => {
    const paths = groups.map(routesFrom);
    let best = current.size;
    let ends: (HexKey | undefined)[] | undefined;
    // 汇合点是某分量时，另两支仅需各走到该分量边缘。
    for (let center = 0; center < groups.length; center++) {
      const points: (HexKey | undefined)[] = [];
      let total = 0;
      for (let other = 0; other < groups.length; other++) {
        if (other === center) continue;
        const arm = paths[other]!;
        let cheapest = Infinity;
        for (const home of groups[center]!) {
          for (const nb of mapNeighbors(state.map, home)) {
            const cost = arm.get(nb)?.cost;
            if (cost !== undefined && cost < cheapest) {
              cheapest = cost;
              points[other] = nb;
            }
          }
        }
        total += cheapest;
      }
      if (total < best) {
        best = total;
        ends = points;
      }
    }
    // 汇合点是空格时，三个最短路都包含该卫星，只付一次。
    for (const [key, first] of paths[0]!) {
      if (first.cost === 0) continue;
      const second = paths[1]!.get(key)?.cost;
      const third = paths[2]!.get(key)?.cost;
      if (!second || !third) continue;
      const size = first.cost + second + third - 2;
      if (size < best) {
        best = size;
        ends = [key, key, key];
      }
    }
    if (ends === undefined) return current;
    const satellites = new Set<HexKey>();
    for (let i = 0; i < paths.length; i++) {
      let key = ends[i];
      while (key !== undefined) {
        const previous: HexKey | undefined = paths[i]!.get(key)!.previous;
        if (previous === undefined) break;
        satellites.add(key);
        key = previous;
      }
    }
    return satellites;
  };
}

/** 子集枚举的分量数护栏（超出回退 (b) 两两 + (c) 全体，防组合爆炸）。 */
const MAX_SUBSET_COMPONENTS = 12;

/**
 * 卫星集最少化后处理（规则"卫星数必须最少"）：TM 启发式按接入顺序选路径，
 * 可能给出非最少卫星集（如先经 -6,1 接入，错过一格共享的 -6,2 解）。
 * 逐格试删：删除后星球集仍经"星球+剩余卫星格"连通则删（局部最优贪心）。
 */
function minimizeSatellites(
  state: GameState,
  planetHexes: HexKey[],
  sats: Set<HexKey>,
  forbidden: Set<HexKey>,
): Set<HexKey> {
  const result = new Set(sats);
  if (result.size === 0) return result;
  const planets = new Set(planetHexes);
  const walkList = [...new Set([...planets, ...sats])];
  const w = walkList.length;
  const localIndex = new Map<HexKey, number>(walkList.map((h, i) => [h, i]));
  const isPlanet = new Uint8Array(w);
  for (const h of planets) isPlanet[localIndex.get(h)!] = 1;
  const adj: number[][] = walkList.map(hex => {
    const out: number[] = [];
    for (const n of mapNeighbors(state.map, hex)) {
      if (forbidden.has(n)) continue;
      const j = localIndex.get(n);
      if (j !== undefined) out.push(j);
    }
    return out;
  });
  const alive = new Uint8Array(w).fill(1);
  const seen = new Uint32Array(w);
  const queue = new Int32Array(w);
  const start = localIndex.get(planetHexes[0]!)!;
  const totalPlanets = planets.size;
  let generation = 0;

  // 删除其他卫星只会减少路径。某颗卫星首次试删时已不可缺，后续也必不可缺。
  for (const satellite of sats) {
    const si = localIndex.get(satellite)!;
    alive[si] = 0;
    generation++;
    seen[start] = generation;
    queue[0] = start;
    let length = 1;
    let remaining = totalPlanets - 1;
    for (let i = 0; i < length && remaining > 0; i++) {
      for (const neighbor of adj[queue[i]!]!) {
        if (seen[neighbor] === generation || alive[neighbor] === 0) continue;
        seen[neighbor] = generation;
        queue[length++] = neighbor;
        if (isPlanet[neighbor] === 1) remaining--;
      }
    }
    if (remaining === 0) result.delete(satellite);
    else alive[si] = 1;
  }
  return result;
}

/**
 * An Ivits extension takes in every own building connected to its route. Compare
 * the resulting colonized planets: space stations supply power but are not planets.
 * All candidates already contain the old federation, so only new planets matter.
 */
function minimalIvitsExtensions(
  state: GameState, shapes: FederationShape[], base: HexKey[], components: HexKey[][], forbidden: Set<HexKey>,
): FederationShape[] {
  if (shapes.length === 0) return shapes;
  const touching = new Map<HexKey, Set<HexKey[]>>();
  const planetBits = new Map<HexKey, bigint>();
  for (const group of components) {
    for (const h of group) {
      if (state.map[h]!.planet !== 'empty') planetBits.set(h, 1n << BigInt(planetBits.size));
      for (const neighbor of [h, ...mapNeighbors(state.map, h)]) {
        let groups = touching.get(neighbor);
        if (!groups) {
          groups = new Set();
          touching.set(neighbor, groups);
        }
        groups.add(group);
      }
    }
  }
  const borderingBase = new Set(base.flatMap(h => [...(touching.get(h) ?? [])]));
  const cheapest = new Map<bigint, number>();
  const candidates = new Map<string, { shape: FederationShape; mask: bigint }>();
  for (const shape of shapes) {
    const members = new Set(shape.planets);
    const additions = new Set(borderingBase);
    for (const satellite of shape.satellites) {
      for (const group of touching.get(satellite) ?? []) additions.add(group);
    }
    for (const group of additions) {
      for (const h of group) members.add(h);
    }
    const planets = [...members];
    const newSatellites = shape.satellites.filter(h => !members.has(h));
    const membershipChanged = members.size !== shape.planets.length || newSatellites.length !== shape.satellites.length;
    const satellites = membershipChanged
      ? [...minimizeSatellites(state, planets, new Set(newSatellites), forbidden)]
      : shape.satellites;
    const key = [...planets].sort().join('|') + '#' + [...satellites].sort().join('|');
    if (candidates.has(key)) {
      if (membershipChanged) continue;
      // Keep the original position of an already complete route when an earlier
      // proposal expands to the exact same members and satellites.
      candidates.delete(key);
    }
    let mask = 0n;
    for (const h of planets) mask |= planetBits.get(h) ?? 0n;
    cheapest.set(mask, Math.min(cheapest.get(mask) ?? Infinity, satellites.length));
    candidates.set(key, { shape: { planets, satellites }, mask });
  }

  // A cheaper route through a subset also beats any superset of that subset.
  // Equal-cost routes can include different planets and remain legal.
  const retained = new Map<bigint, number>();
  for (const [mask, cost] of [...cheapest].sort((a, b) => a[1] - b[1])) {
    let outclassed = false;
    for (const [other, price] of retained) {
      if (price === cost) break;
      if ((other & mask) === other) {
        outclassed = true;
        break;
      }
    }
    if (!outclassed) retained.set(mask, cost);
  }
  return [...candidates.values()].filter(({ mask, shape }) =>
    retained.get(mask) === shape.satellites.length).map(({ shape }) => shape);
}

/**
 * 枚举联邦形状（见文件头策略说明）。
 * Ivits 已有联邦时进入扩展模式：候选 = 已有联邦 + 新分量（≥1），
 * pv 阈值为 7X 且按扩展后全联邦建筑计算。
 */
interface FederationShapesEntry {
  shapes: readonly FederationShape[];
  minSatellites: number;
}

const FEDERATION_SHAPES_CACHE = new WeakMap<GameState, Map<PlayerIndex, FederationShapesEntry>>();

function computeFederationShapes(state: GameState, idx: PlayerIndex): FederationShape[] {
  const p = state.players[idx]!;
  const fedHexes = p.faction === 'ivits' ? existingFederationHexes(state, idx) : null;
  const ivitsExtending = fedHexes !== null && fedHexes.size > 0;

  // 相邻约束的禁格：已有联邦格 + 其邻格（Ivits 扩展模式豁免——必须连入已有联邦）。
  const forbidden = new Set<HexKey>();
  if (!ivitsExtending) {
    const { keys, neighbors, degrees } = federationMapGraph(state.map);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (!state.map[key]!.federations.includes(idx)) continue;
      forbidden.add(key);
      const deg = degrees[i]!;
      for (let j = 0; j < deg; j++) forbidden.add(keys[neighbors[i * 6 + j]!]!);
    }
  }

  // 候选星球：己方联邦节点、未入联邦、不在禁格。
  const candidates: HexKey[] = [];
  for (const key of mapKeys(state.map)) {
    if (!isFederationPlanet(state, idx, key)) {
      continue;
    }
    if (state.map[key]!.federations.includes(idx) || forbidden.has(key)) {
      continue;
    }
    candidates.push(key);
  }
  const threshold = federationThreshold(state, idx, ivitsExtending);
  const baseHexes = fedHexes !== null && ivitsExtending ? [...fedHexes] : [];
  const basePv = baseHexes.reduce((s, h) => s + federationPvOf(state, idx, h), 0);
  // Newly joined buildings and upgrades can bring the existing federation to 7X
  // before the player takes the main action to claim the next token.
  if (ivitsExtending && usesStandardIvitsFederationRules(state) && basePv >= threshold) {
    return [{ planets: baseHexes, satellites: [] }];
  }
  const components = connectedComponents(state, candidates);
  if (components.length === 0) return [];

  const finish = (shapes: FederationShape[]) => ivitsExtending && state.config.ivitsFederationRules === 'minimal-extensions'
    ? minimalIvitsExtensions(state, shapes, baseHexes, components, forbidden) : shapes;
  const multiGroup = state.config.federationRoutes === 'multi-group';
  const modern = multiGroup || state.config.federationRoutes === 'standard';
  let validate: ReturnType<typeof federationRouteValidator> | undefined;
  function routeValidator() {
    validate ??= federationRouteValidator(state, groups, forbidden, h => satellitePlaceable(state, h));
    return validate;
  }
  // 伊维茨能从已有卫星和空间站免费穿过，沿用能处理这些节点的原有连接器。
  let three: ReturnType<typeof threeGroupConnector> | undefined;
  function shorter(selected: HexKey[][], path: Set<HexKey>): Set<HexKey> {
    if (!modern || ivitsExtending || path.size < 2) return path;
    if (multiGroup && selected.length >= 4 && selected.length <= threshold) {
      const power = selected.map(group => pvByGroup.get(group)!);
      // If every group is necessary to reach the threshold, the subset is minimal
      // regardless of the chosen route. This also bounds the number of terminals.
      if (power.reduce((a, b) => a + b, 0) - Math.min(...power) < threshold) {
        const candidate = routeValidator().shorterRoute(selected, path);
        if (candidate === path) return path;
        const original = minimizeSatellites(state, selected.flat(), path, forbidden);
        return candidate.size < original.size ? candidate : path;
      }
    }
    if (selected.length !== 3 || p.faction === 'ivits') return path;
    three ??= threeGroupConnector(state, forbidden);
    const candidate = three(selected, path);
    return candidate !== path && routeValidator().isShortest(selected, candidate) ? candidate : path;
  }
  const shapes: FederationShape[] = [];
  const seen = new Set<string>();
  const push = (planets: HexKey[], satellites: HexKey[]): void => {
    const key = [...planets].sort().join('|') + '#' + [...satellites].sort().join('|');
    if (!seen.has(key)) {
      seen.add(key);
      shapes.push({ planets, satellites });
    }
  };

  // (a) 单分量（Ivits 扩展模式下须连入已有联邦，走 (b) 路径）。
  if (!ivitsExtending) {
    for (const comp of components) {
      if (componentPv(state, idx, comp) >= threshold) {
        push(comp, []);
      }
    }
  }

  // (b)+(c) 统一：分量子集枚举（对齐参考引擎 possibleCombinationsForFederations 的
  // "极小达标组合"）——任意分量子集，pv ≥ 阈值且去掉任一分量即不达标（"不得多用
  // 星球+卫星"），连通卫星取 Steiner 最少树。只做两两合并/全体 MST 会漏掉
  // 3+ 分量的部分合并解（如 4+2+1 三组合），必须枚举子集。
  const groups: HexKey[][] = ivitsExtending ? [baseHexes, ...components] : components;
  const pvs = groups.map((g, i) => (i === 0 && ivitsExtending ? basePv : componentPv(state, idx, g)));
  let totalCandidatePv = 0;
  for (const pv of pvs) totalCandidatePv += pv;
  // 所有候选形状均为整分量并集（含 Ivits 扩建吸收的邻接分量）；总电力不足时任何子集都不达标。
  if (totalCandidatePv < threshold) return finish(shapes);
  const pvByGroup = new Map(groups.map((group, i) => [group, pvs[i]!]));
  if (groups.length >= 2 && groups.length <= MAX_SUBSET_COMPONENTS) {
    const n = groups.length;
    const maskCount = 1 << n;
    const pvByMask = new Int32Array(maskCount);
    for (let mask = 1; mask < maskCount; mask++) {
      const low = mask & -mask;
      pvByMask[mask] = pvByMask[mask ^ low]! + pvs[31 - Math.clz32(low)]!;
    }
    // 同一子集既作为主候选，也作为多个更大候选的极小性检查项。
    const paths: (Set<HexKey> | null | undefined)[] = new Array(maskCount);
    let connect: ReturnType<typeof satelliteConnector> | undefined;
    function pathFor(mask: number): Set<HexKey> | null {
      const cached = paths[mask];
      if (cached !== undefined) return cached;
      const planets: HexKey[] = [];
      const selected: HexKey[][] = [];
      for (let i = 0; i < n; i++) {
        if ((mask & (1 << i)) !== 0) {
          selected.push(groups[i]!);
          for (const h of groups[i]!) planets.push(h);
        }
      }
      connect ??= satelliteConnector(state, forbidden);
      const original = connect(planets);
      const path = original === null ? null : shorter(selected, original);
      paths[mask] = path;
      return path;
    }
    for (let mask = 1; mask < maskCount; mask++) {
      if ((mask & (mask - 1)) === 0) continue; // 单分量已在 (a) 处理
      if (ivitsExtending && (mask & 1) === 0) continue; // Ivits 扩展必含已有联邦
      const pv = pvByMask[mask]!;
      if (pv < threshold) continue;
      const sats = pathFor(mask);
      if (sats === null) continue;
      // 极小性（规则书 920-923："不得用超出必需的星球**和**卫星组建联邦——
      // 若少 1 星球**且**少 1 卫星后联邦仍成立，则必须改"）：形状违规 ⟺
      // 存在某分量，去掉它之后剩余 pv 仍达标、连通、且卫星**严格更少**。
      // 桥特例：该分量位于连通要道上（去掉后卫星变多）→ 不多余；
      // 卫星数相同（只多星球）→ 规则同样允许（对齐参考 isOutclassedBy 的
      // "星球+卫星都更多才删除"）。Ivits 扩展与原 pairOk 同口径不查；
      // 已有联邦分量必含，不参与移除。
      if (!ivitsExtending) {
        let redundant = false;
        for (let i = 0; i < n; i++) {
          if (((mask >> i) & 1) !== 1) continue;
          if (pv - pvs[i]! < threshold) continue;
          const restSats = pathFor(mask ^ (1 << i));
          if (restSats !== null && restSats.size < sats.size) {
            redundant = true;
            break;
          }
        }
        if (redundant) continue;
      }
      const planetSet = groups.flatMap((g, i) => (((mask >> i) & 1) === 1 ? g : []));
      push(planetSet, [...minimizeSatellites(state, planetSet, sats, forbidden)]);
    }
    return finish(shapes);
  }

  // ---- 护栏回退（分量数 > MAX_SUBSET_COMPONENTS）：两两合并 + 全体 MST ----
  const pairOk = (i: number, j: number): boolean => {
    const pvI = pvs[i]!;
    const pvJ = pvs[j]!;
    const total = pvI + pvJ;
    if (total < threshold) {
      return false;
    }
    // "不得多用星球+卫星"：任一侧单独达标时合并即违规（Ivits 基础侧不参与此判定）。
    if (!ivitsExtending && (pvI >= threshold || pvJ >= threshold)) {
      return false;
    }
    return true;
  };
  const pairPath = createGroupPairPath(state, groups, forbidden);
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      // Ivits 扩展：候选必须包含第 0 分量（已有联邦）。
      if (ivitsExtending && i !== 0) {
        continue;
      }
      if (!pairOk(i, j)) {
        continue;
      }
      const path = pairPath(i, j);
      if (path !== null) {
        push([...groups[i]!, ...groups[j]!], path);
      }
    }
  }

  // 大局面只扩展仍缺电力的组合，达标就停止。按电力降序时，移走最后
  // 一个分量即不达标，移走更高电力的分量也一样。没有 2^n 的掩码表。
  const hasLegacyShape = shapes.length > 0;
  if (modern) {
    const pool = groups.map((hexes, i) => ({ hexes, pv: pvs[i]! }))
      .slice(ivitsExtending ? 1 : 0).sort((a, b) => b.pv - a.pv);
    const selected = ivitsExtending ? [groups[0]!] : [];
    const suffix = new Array<number>(pool.length + 1).fill(0);
    for (let i = pool.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1]! + pool[i]!.pv;
    let connect: ReturnType<typeof satelliteConnector> | undefined;
    function visit(from: number, needed: number): void {
      if (needed > suffix[from]!) return;
      for (let i = from; i < pool.length; i++) {
        if (suffix[i]! < needed) break;
        const item = pool[i]!;
        selected.push(item.hexes);
        if (item.pv < needed) {
          visit(i + 1, needed - item.pv);
        } else if (selected.length > 2) {
          const planets = selected.flat();
          connect ??= satelliteConnector(state, forbidden);
          const path = connect(planets);
          if (path !== null) {
            const route = minimizeSatellites(state, planets, shorter(selected, path), forbidden);
            if (routeValidator().isShortest(selected, route)) push(planets, [...route]);
          }
        }
        selected.pop();
      }
    }
    const needed = threshold - (ivitsExtending ? basePv : 0);
    if (needed > 0) visit(0, needed);
  }

  // (c) 全体分量 MST 合并：仅当 (a)(b) 无候选（否则更大联邦必然违规）。
  if (!hasLegacyShape && groups.length >= 2) {
    // Prim：边权 = 分量间最少卫星数。
    const inTree = new Set<number>([0]);
    const mstSatellites = new Set<HexKey>();
    let feasible = true;
    while (inTree.size < groups.length) {
      let best: { j: number; path: HexKey[] } | null = null;
      for (const i of inTree) {
        for (let j = 0; j < groups.length; j++) {
          if (inTree.has(j)) {
            continue;
          }
          const path = pairPath(i, j);
          if (path !== null && (best === null || path.length < best.path.length)) {
            best = { j, path };
          }
        }
      }
      if (best === null) {
        feasible = false;
        break;
      }
      inTree.add(best.j);
      for (const h of best.path) {
        mstSatellites.add(h);
      }
    }
    const allPlanets = groups.flat();
    const totalPv = ivitsExtending
      ? basePv + components.reduce((s, c) => s + componentPv(state, idx, c), 0)
      : componentPv(state, idx, allPlanets);
    if (feasible && totalPv >= threshold && !shapes.some(shape =>
      shape.planets.length < allPlanets.length && shape.satellites.length < mstSatellites.size)) {
      push(allPlanets, [...mstSatellites]);
    }
  }

  return finish(shapes);
}

const MAX_TOPOLOGY_SHAPES_CACHE = 4096;
const TOPOLOGY_SHAPES_CACHE = new Map<string, FederationShapesEntry>();
const TOPOLOGY_KEY_CACHE = new WeakMap<GameState, Map<PlayerIndex, string>>();

/**
 * 形状与最少卫星只依赖规则配置、种族、联邦门槛及各格 PV/入邦/可放卫星/是否空格，
 * 与资源、魔力、分数无关；pv=0 且未入邦且不可放卫星的格在形状算法中完全惰性，无需编码。
 */
let topologyPackBuf = new Uint16Array(256);

function federationTopologyKey(state: GameState, idx: PlayerIndex): string {
  let bySeat = TOPOLOGY_KEY_CACHE.get(state);
  if (bySeat === undefined) {
    bySeat = new Map();
    TOPOLOGY_KEY_CACHE.set(state, bySeat);
  }
  const hit = bySeat.get(idx);
  if (hit !== undefined) return hit;
  const p = state.players[idx]!;
  const extending = p.faction === 'ivits' && existingFederationHexes(state, idx).size > 0;
  const head = `${state.config.federationRoutes ?? 'legacy'}|${state.config.ivitsFederationRules ?? 'legacy'}|${p.faction}|${federationThreshold(state, idx, extending)}|${extending}|`;
  const graph = federationMapGraph(state.map);
  const { keys, coordBase } = graph;
  if (topologyPackBuf.length < keys.length) topologyPackBuf = new Uint16Array(keys.length);
  let len = 0;
  let overflow = false;
  if (coordBase !== null) {
    for (let i = 0; i < keys.length; i++) {
      const cell = state.map[keys[i]!]!;
      const pv = federationPvOf(state, idx, keys[i]!);
      const inFed = cell.federations.includes(idx);
      const placeable = satellitePlaceable(state, keys[i]!);
      if (pv === 0 && !inFed && !placeable) continue;
      if (pv > 7) {
        overflow = true;
        break;
      }
      const bits = 8 * pv + 4 * Number(inFed) + 2 * Number(placeable) + Number(cell.planet === 'empty');
      topologyPackBuf[len++] = coordBase[i]! | (bits << 10);
    }
  }
  let key: string;
  if (coordBase !== null && !overflow) {
    key = head + String.fromCharCode(...topologyPackBuf.subarray(0, len));
  } else {
    const parts: string[] = [];
    for (const hex of keys) {
      const cell = state.map[hex]!;
      const pv = federationPvOf(state, idx, hex);
      const inFed = cell.federations.includes(idx);
      const placeable = satellitePlaceable(state, hex);
      if (pv === 0 && !inFed && !placeable) continue;
      const bits = 8 * pv + 4 * Number(inFed) + 2 * Number(placeable) + Number(cell.planet === 'empty');
      parts.push(hex + ':' + bits);
    }
    key = head + parts.join('|');
  }
  bySeat.set(idx, key);
  return key;
}

function federationShapesEntryCached(state: GameState, idx: PlayerIndex): FederationShapesEntry {
  let bySeat = FEDERATION_SHAPES_CACHE.get(state);
  if (bySeat === undefined) {
    bySeat = new Map();
    FEDERATION_SHAPES_CACHE.set(state, bySeat);
  }
  let cached = bySeat.get(idx);
  if (cached === undefined) {
    const key = federationTopologyKey(state, idx);
    cached = TOPOLOGY_SHAPES_CACHE.get(key);
    if (cached !== undefined) {
      TOPOLOGY_SHAPES_CACHE.delete(key);
      TOPOLOGY_SHAPES_CACHE.set(key, cached);
    } else {
      const shapes = computeFederationShapes(state, idx);
      let minSatellites = Infinity;
      for (const shape of shapes) {
        if (shape.satellites.length < minSatellites) minSatellites = shape.satellites.length;
      }
      cached = { shapes, minSatellites };
      TOPOLOGY_SHAPES_CACHE.set(key, cached);
      if (TOPOLOGY_SHAPES_CACHE.size > MAX_TOPOLOGY_SHAPES_CACHE) {
        const oldest = TOPOLOGY_SHAPES_CACHE.keys().next().value;
        if (oldest !== undefined) TOPOLOGY_SHAPES_CACHE.delete(oldest);
      }
    }
    bySeat.set(idx, cached);
  }
  return cached;
}

function federationShapesCached(state: GameState, idx: PlayerIndex): readonly FederationShape[] {
  return federationShapesEntryCached(state, idx).shapes;
}

/** GameState 在引擎接口内不可变；缓存只共享计算结果，返回数组由调用方独立持有。 */
export function enumerateFederationShapes(state: GameState, idx: PlayerIndex): FederationShape[] {
  return federationShapesCached(state, idx).map((shape) => ({ planets: [...shape.planets], satellites: [...shape.satellites] }));
}

function satelliteSupply(state: GameState, idx: PlayerIndex): number {
  return state.config.federationRoutes === 'multi-group'
    ? Math.max(0, SATELLITES_PER_PLAYER - state.players[idx]!.satellites)
    : Infinity;
}

export function federationSatelliteBudget(state: GameState, idx: PlayerIndex): number {
  const p = state.players[idx]!;
  const resources = p.faction === 'ivits' ? p.resources.qic : powerTokensInCycle(p, state.config.powerTokenRules);
  return Math.min(resources, satelliteSupply(state, idx));
}

/** 查询可拿的标记和最少卫星数。同一次选行动共用路径缓存，传入预算可估算还差几颗卫星。 */
export function createFederationQuote() {
  const distances = new Map<string, number>();
  return (state: GameState, idx: PlayerIndex, budget = federationSatelliteBudget(state, idx)) =>
    cheapestFederation(state, idx, distances, budget);
}

// hasZeroSatelliteComponent 非递归，可安全复用按容量增长的模块级时间戳暂存数组，免去每次分配与清零。
let zeroCapScratch = { blocked: new Uint32Array(0), seen: new Uint32Array(0), queue: new Int32Array(0), stamp: 0 };

/** 非 Ivits 扩建时，0 卫星联邦存在 ⟺ 某个未入邦且不在禁区的连通分量自身 pv ≥ 门槛。 */
function hasZeroSatelliteComponent(state: GameState, idx: PlayerIndex): boolean {
  const p = state.players[idx]!;
  if (p.faction === 'ivits' && existingFederationHexes(state, idx).size > 0) {
    return federationShapesEntryCached(state, idx).minSatellites === 0;
  }
  const { keys, neighbors, degrees } = federationMapGraph(state.map);
  const n = keys.length;
  if (zeroCapScratch.queue.length < n) {
    zeroCapScratch = { blocked: new Uint32Array(n), seen: new Uint32Array(n), queue: new Int32Array(n), stamp: 0 };
  }
  const { blocked, seen, queue } = zeroCapScratch;
  const stamp = ++zeroCapScratch.stamp;
  for (let i = 0; i < n; i++) {
    const cell = state.map[keys[i]!]!;
    if (!cell.federations.includes(idx)) continue;
    blocked[i] = stamp;
    const deg = degrees[i]!;
    for (let j = 0; j < deg; j++) blocked[neighbors[i * 6 + j]!] = stamp;
  }
  const threshold = federationThreshold(state, idx, false);
  for (let i = 0; i < n; i++) {
    if (blocked[i] === stamp || seen[i] === stamp) continue;
    const pvStart = federationPvOf(state, idx, keys[i]!);
    if (pvStart === 0) continue;
    seen[i] = stamp;
    queue[0] = i;
    let length = 1;
    let pv = pvStart;
    for (let head = 0; head < length; head++) {
      if (pv >= threshold) return true;
      const cur = queue[head]!;
      const deg = degrees[cur]!;
      for (let j = 0; j < deg; j++) {
        const nb = neighbors[cur * 6 + j]!;
        if (blocked[nb] === stamp || seen[nb] === stamp) continue;
        seen[nb] = stamp;
        const pvNb = federationPvOf(state, idx, keys[nb]!);
        if (pvNb === 0) continue;
        pv += pvNb;
        queue[length++] = nb;
      }
    }
    if (pv >= threshold) return true;
  }
  return false;
}

function cheapestFederation(
  state: GameState, idx: PlayerIndex, distances: Map<string, number>, budget: number,
): { satellites: number; tokens: FederationTokenId[] } | null {
  const cap = Math.min(budget, satelliteSupply(state, idx));
  if (cap <= 0) {
    if (cap < 0 || !hasZeroSatelliteComponent(state, idx)) return null;
    const zeroTokens = availableTokenIds(state, idx);
    return zeroTokens.length > 0 ? { satellites: 0, tokens: zeroTokens } : null;
  }
  const direct = FEDERATION_SHAPES_CACHE.get(state)?.get(idx);
  let satellites: number;
  if (direct !== undefined) {
    satellites = direct.minSatellites;
  } else {
    const key = federationTopologyKey(state, idx);
    const hit = distances.get(key);
    if (hit !== undefined) {
      satellites = hit;
    } else {
      satellites = federationShapesEntryCached(state, idx).minSatellites;
      distances.set(key, satellites);
    }
  }
  if (!Number.isFinite(satellites) || satellites > cap) return null;
  const tokens = availableTokenIds(state, idx);
  return tokens.length > 0 ? { satellites, tokens } : null;
}

/** 枚举 form-federation 行动（形状 × 可拿标记；卫星费用负担得起的才枚举）。 */
export function enumerateFormFederation(state: GameState, idx: PlayerIndex): Action[] {
  const budget = federationSatelliteBudget(state, idx);
  const tokens = availableTokenIds(state, idx);
  if (tokens.length === 0) {
    return [];
  }
  const out: Action[] = [];
  for (const shape of federationShapesCached(state, idx)) {
    // 卫星费用：Ivits 付 1q/颗；其余弃 1 power token/颗。
    if (budget < shape.satellites.length) continue;
    const hexes = [...shape.planets].sort();
    const satellites = [...shape.satellites].sort();
    for (const token of tokens) {
      out.push({
        type: 'form-federation',
        hexes: hexes.slice(),
        satellites: satellites.slice(),
        token,
      });
    }
  }
  return out;
}

/** 应用 form-federation（原地修改）。trustShape=true（assumeLegal）时跳过形状防御校验
 * （harness 对拍：卫星集由参考对局给出，可能不在我们的枚举形状内）。 */
export function applyFormFederation(
  state: GameState,
  idx: PlayerIndex,
  action: { hexes: HexKey[]; satellites: HexKey[]; token: FederationTokenId; powerFrom?: PowerAreaAmounts },
  trustShape = false,
): void {
  const p = player(state, idx);
  // 形状须与枚举一致（排序后比较；合法性框架已保证，此为防御性校验）。
  const sortedPlanets = [...action.hexes].sort();
  const sortedSatellites = [...action.satellites].sort();
  if (!trustShape) {
    // This state is the mutable applyAction clone. Its public geometry cache must
    // describe the board after the token and satellites have been registered.
    const match = computeFederationShapes(state, idx).some(
      (shape) =>
        [...shape.planets].sort().join('|') === sortedPlanets.join('|') &&
        [...shape.satellites].sort().join('|') === sortedSatellites.join('|'),
    );
    if (!match) {
      throw new IllegalActionError('illegal-federation', `非法联邦形状: ${sortedPlanets.join(',')}`);
    }
  }
  const def = FEDERATION_TOKENS[action.token];
  const fromShip = state.board.ships.find(
    (s) => s.federationToken === action.token && p.shuttles.some((sh) => sh.ship === s.id),
  );
  if (fromShip === undefined) {
    if ((state.board.federationTokens[action.token] ?? 0) <= 0 || (def.gleensOnly === true && p.faction !== 'gleens')) {
      throw new IllegalActionError('token-unavailable', `联邦标记不可拿: ${action.token}`);
    }
  }

  if (action.satellites.length > satelliteSupply(state, idx)) {
    throw new IllegalActionError('insufficient-satellites', '剩余卫星不足以组建此联邦');
  }
  // 卫星费用。
  if (p.faction === 'ivits') {
    spendResources(p, { qic: action.satellites.length });
  } else if (action.powerFrom !== undefined) {
    discardPowerTokensFrom(p, action.powerFrom);
  } else {
    discardPowerTokens(p, action.satellites.length, state.config.powerTokenRules);
  }

  // 登记联邦（星球 + 卫星；Ivits 扩展时旧格已登记，跳过）。
  for (const h of sortedPlanets) {
    const hex = state.map[h]!;
    if (!hex.federations.includes(idx)) {
      hex.federations.push(idx);
    }
  }
  for (const h of sortedSatellites) {
    const hex = state.map[h]!;
    // satelliteOf 记录首个放置者（参考 federations[0]）；多方共用卫星格时保留。
    if (hex.satelliteOf === undefined) {
      hex.satelliteOf = idx;
    }
    hex.federations.push(idx);
    p.satellites += 1;
  }

  // 拿标记（绿面、立即得奖励；fedlf 即时效果转 pending）。
  // 注意：fed1（12vp）无绿面，参考 isGreen = token !== Fed1，落袋即灰面（flipped）。
  if (fromShip !== undefined) {
    fromShip.federationToken = null;
  } else {
    state.board.federationTokens[action.token] = state.board.federationTokens[action.token]! - 1;
  }
  p.federationTokens.push({ id: action.token, flipped: fromShip === undefined && action.token === 'fed1' });
  p.acquisitions.push({ kind: 'fed', id: action.token });
  const effect = applyFederationTokenReward(state, idx, action.token);
  onFederationFormed(state, idx);
  settlePendingAfter(state, idx, [], {
    freeMine: effect.freeMine ?? null,
    ...(effect.gainTechTile === true ? { gainTechTileFromShips: true } : {}),
  });
}
