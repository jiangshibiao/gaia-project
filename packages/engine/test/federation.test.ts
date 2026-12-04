/**
 * form-federation 行为锚点：7pv 校验、卫星桥接与最少卫星、相邻约束、
 * 标记奖励（含 score4 触发）、xenos PI 阈值 6、ivits 扩展（7X）与卫星付 1q。
 */
import { describe, expect, it } from 'vitest';
import {
  applyAction,
  buildingPowerValue,
  createFederationQuote,
  federationSatelliteBudget,
  mapNeighbors,
  recordedGameConfig,
  enumerateFederationShapes,
  FEDERATION_TOKENS,
  type Action,
  type BuildingType,
  type GameConfig,
  type GameState,
  type HexKey,
} from '../src/index.js';
import { actionPhase, legalOf } from './helpers.js';

const CONFIG_2P: GameConfig = { playerCount: 2, seed: 42, factions: ['terrans', 'lantids'], lostFleet: true };

function rig(mutate: (s: GameState) => void, config: GameConfig = CONFIG_2P): GameState {
  const s = structuredClone(actionPhase(config));
  mutate(s);
  return s;
}

function fedsOf(state: GameState): Extract<Action, { type: 'form-federation' }>[] {
  return legalOf(state).filter((a): a is Extract<Action, { type: 'form-federation' }> => a.type === 'form-federation');
}

/** 清空场上全部建筑。 */
function clearBuildings(s: GameState): void {
  for (const hex of Object.values(s.map)) {
    delete hex.building;
  }
}

/** 在 key 放玩家 0 的建筑。 */
function put(s: GameState, key: HexKey, type: BuildingType): void {
  s.map[key]!.building = { type, player: 0 };
}

/** 找一条两两相邻的 3 格链（任意格，供手术放建筑）。 */
function findChain(s: GameState, len: number): HexKey[] {
  const keys = Object.keys(s.map) as HexKey[];
  for (const a of keys) {
    for (const b of mapNeighbors(s.map, a)) {
      for (const c of mapNeighbors(s.map, b)) {
        if (c !== a) {
          return [a, b, c].slice(0, len);
        }
      }
    }
  }
  throw new Error('未找到相邻链');
}

/** 找 empty 格 E 及其两个互不相邻的邻居（E 在 X-Y 最短路径上，dist=2）。 */
function findBridge(s: GameState): { x: HexKey; e: HexKey; y: HexKey } {
  for (const [e, hex] of Object.entries(s.map) as [HexKey, (typeof s.map)[HexKey]][]) {
    if (hex.planet !== 'empty' || hex.building !== undefined || hex.satelliteOf !== undefined) {
      continue;
    }
    const nbs = mapNeighbors(s.map, e);
    for (const x of nbs) {
      for (const y of nbs) {
        if (x !== y && !mapNeighbors(s.map, x).includes(y)) {
          return { x, e: e as HexKey, y };
        }
      }
    }
  }
  throw new Error('未找到桥接格');
}

describe('form-federation 校验与结算', () => {
  it('7pv 单组件联邦：拿标记立即得奖励（fed2=8vp+1q），score4 +5vp', () => {
    const state = rig((s) => {
      clearBuildings(s);
      const [a, b, c] = findChain(s, 3);
      put(s, a!, 'ts');
      put(s, b!, 'ts');
      put(s, c!, 'pi');
      s.board.roundScoring[s.round - 1] = 'score4';
    });
    const feds = fedsOf(state);
    const fed = feds.find((a) => a.satellites.length === 0 && a.token === 'fed2')!;
    expect(fed).toBeDefined();
    expect(fed.hexes).toHaveLength(3);
    const before = state.players[0]!;
    const vpBefore = before.vp;
    const qicBefore = before.resources.qic;
    const next = applyAction(state, fed);
    const p = next.players[0]!;
    const def = FEDERATION_TOKENS['fed2'];
    expect(p.vp).toBe(vpBefore + def.vp + 5); // 标记 8vp + score4 5vp
    expect(p.resources.qic).toBe(qicBefore + 1);
    expect(p.federationTokens).toContainEqual({ id: 'fed2', flipped: false });
    for (const h of fed.hexes) {
      expect(next.map[h]!.federations).toContain(0);
    }
  });

  it('fed1（12vp）无绿面：落袋即 flipped（参考 isGreen = token !== Fed1）', () => {
    const state = rig((s) => {
      clearBuildings(s);
      const [a, b, c] = findChain(s, 3);
      put(s, a!, 'ts');
      put(s, b!, 'ts');
      put(s, c!, 'pi');
    });
    const fed = fedsOf(state).find((a) => a.satellites.length === 0 && a.token === 'fed1')!;
    const next = applyAction(state, fed);
    expect(next.players[0]!.federationTokens).toContainEqual({ id: 'fed1', flipped: true });
  });

  it('pv 不足 7 不枚举（terrans 阈值 7）', () => {
    const state = rig((s) => {
      clearBuildings(s);
      const [a, b, c] = findChain(s, 3);
      put(s, a!, 'ts');
      put(s, b!, 'ts');
      put(s, c!, 'ts'); // 6pv
    });
    expect(fedsOf(state)).toHaveLength(0);
  });

  it('卫星桥接：两组距 2 的组件以 1 颗卫星连通，弃 1 power', () => {
    const state = rig((s) => {
      clearBuildings(s);
      const { x, y } = findBridge(s);
      const x2 = mapNeighbors(s.map, x).find((k) => k !== y && s.map[k]!.planet !== 'empty')!;
      put(s, x, 'ts');
      put(s, x2, 'pi'); // 组件 {x,x2} pv 5
      put(s, y, 'ts'); // 组件 {y} pv 2
    });
    const feds = fedsOf(state);
    expect(feds.length).toBeGreaterThan(0);
    // 形状卫星数恒为 1（最少）；无 0 颗或 ≥2 颗的形状
    const shapes = new Set(feds.map((a) => [...a.hexes].sort().join('|') + '#' + a.satellites.length));
    expect([...shapes].every((k) => k.endsWith('#1'))).toBe(true);
    const fed = feds.find((a) => a.token === 'fed1')!;
    const quote = createFederationQuote();
    expect(quote(state, 0)).toEqual({
      satellites: 1, tokens: [...new Set(feds.map(a => a.token))],
    });
    const emptyBowls = structuredClone(state);
    Object.assign(emptyBowls.players[0]!.power, { bowl1: 0, bowl2: 0, bowl3: 0 });
    expect(quote(emptyBowls, 0)).toBeNull();
    expect(quote(emptyBowls, 0, Infinity)).toEqual(quote(state, 0));
    const differentMap = structuredClone(state);
    delete differentMap.map[fed.hexes[0]!]!.building;
    expect(quote(differentMap, 0, Infinity)).toBeNull();
    expect(quote(differentMap, 0)).toBeNull();
    const bowlBefore = { ...state.players[0]!.power };
    const next = applyAction(state, fed);
    const p = next.players[0]!;
    // 弃 1 power token（规范化顺序 I→II→III）
    expect(bowlBefore.bowl1 - p.power.bowl1).toBe(1);
    expect(p.powerStats.discarded).toBe(state.players[0]!.powerStats.discarded + 1);
    expect(p.satellites).toBe(1);
    expect(next.map[fed.satellites[0]!]!.satelliteOf).toBe(0);
    expect(next.map[fed.satellites[0]!]!.federations).toContain(0);
  });

  it('相邻约束：与已有联邦相邻的组件不枚举', () => {
    const state = rig((s) => {
      clearBuildings(s);
      const [a, b, c] = findChain(s, 3);
      // 已有联邦：a,b（federations 已登记）
      put(s, a!, 'ts');
      put(s, b!, 'ts');
      s.map[a!]!.federations.push(0);
      s.map[b!]!.federations.push(0);
      // 新组件 c（与 b 相邻）+ 远处另一组件使其可达 7pv
      put(s, c!, 'pi');
    });
    // c 邻接已有联邦，被禁；场上无其它候选 → 无枚举
    expect(fedsOf(state)).toHaveLength(0);
  });

  it('每枚星球只属一个联邦：已入联邦的星球不再参与新联邦', () => {
    const state = rig((s) => {
      clearBuildings(s);
      const [a, b, c] = findChain(s, 3);
      put(s, a!, 'ts');
      put(s, b!, 'ts');
      put(s, c!, 'pi');
      s.map[a!]!.federations.push(0); // a 已在联邦
    });
    // b+c pv=5 <7，且 a 不可用 → 无枚举
    expect(fedsOf(state)).toHaveLength(0);
  });
});

describe('种族差异', () => {
  it('xenos PI：联邦阈值 6', () => {
    const config: GameConfig = { playerCount: 2, seed: 42, factions: ['xenos', 'lantids'], lostFleet: true };
    const state = rig((s) => {
      clearBuildings(s);
      s.players[0]!.buildings.pi = 0; // PI 已建
      const [a, b, c] = findChain(s, 3);
      put(s, a!, 'ts');
      put(s, b!, 'ts');
      put(s, c!, 'ts'); // 6pv
    }, config);
    expect(fedsOf(state).length).toBeGreaterThan(0);
  });

  it('ivits 扩展联邦：须连入已有联邦且总 pv ≥ 7X（X=标记数+1）', () => {
    const config: GameConfig = { playerCount: 2, seed: 42, factions: ['ivits', 'lantids'], lostFleet: true };
    const state = rig((s) => {
      clearBuildings(s);
      // 已有联邦 F0：pi(3)+ts(2)=5，federations 登记
      const [a, b] = findChain(s, 2);
      put(s, a!, 'pi');
      put(s, b!, 'ts');
      s.map[a!]!.federations.push(0);
      s.map[b!]!.federations.push(0);
      // 已有 1 枚标记 → X=2 → 阈值 14；新组件需 ≥9pv 且与 F0 直连
      s.players[0]!.federationTokens.push({ id: 'fed2', flipped: false });
      const nbs = mapNeighbors(s.map, b!).filter((k) => k !== a);
      const [c, d, e] = [nbs[0]!, ...findChain(s, 3).filter((k) => !nbs.includes(k))];
      // 用 b 的邻居 c 起步找一条 c-d-e-f 链
      const chain = [c, ...mapNeighbors(s.map, c).filter((k) => k !== b && k !== a)];
      put(s, chain[0]!, 'ac1');
      put(s, chain[1]!, 'ac2');
      const g = mapNeighbors(s.map, chain[1]!).find((k) => k !== chain[0] && k !== b && k !== a)!;
      put(s, g, 'ts');
      const h = mapNeighbors(s.map, g).find((k) => ![chain[0], chain[1], b, a].includes(k))!;
      put(s, h, 'mine'); // 新组件 3+3+2+1=9，经 c 与 b 直连
      void d;
      void e;
    }, config);
    const feds = fedsOf(state);
    expect(feds.length).toBeGreaterThan(0);
    // 扩展形状必须包含已有联邦 hex
    for (const f of feds) {
      expect(f.hexes.length).toBeGreaterThanOrEqual(6); // F0 2 格 + 新组件 4 格
    }
    const fed = feds.find((f) => f.token === 'fed1')!;
    const next = applyAction(state, fed);
    expect(next.players[0]!.federationTokens.map((t) => t.id)).toContain('fed1');
  });

  it('伊维茨空间站连接既有联邦和实验室后，可在下一手领取十四电力标记', () => {
    const state = rig(s => {
      s.map = {};
      const buildings: BuildingType[] = ['pi', 'ac1', 'lab', 'ts', 'mine'];
      for (const [q, type] of buildings.entries()) {
        const h: HexKey = `${q},0`;
        s.map[h] = { sector: '1', planet: 'oxide', deepSpace: false, federations: [0], building: { type, player: 0 } };
      }
      s.map['5,0'] = { sector: '1', planet: 'empty', deepSpace: false, federations: [1], satelliteOf: 1 };
      s.map['6,0'] = { sector: '1', planet: 'oxide', deepSpace: false, federations: [], building: { type: 'lab', player: 0 } };
      const p = s.players[0]!;
      p.buildings.pi = 0;
      p.resources.qic = 0;
      p.federationTokens = [{ id: 'fed4', flipped: false }, { id: 'fed2', flipped: true, fromTerraformingL5: true }];
      s.passedPlayers = [1];
    }, { ...CONFIG_2P, factions: ['ivits', 'terrans'] });
    const station: Action = { type: 'special-action', action: 'ivits-sp', payload: { hex: '5,0' } };
    const legacy = structuredClone(state);
    legacy.config.ivitsFederationRules = 'legacy';
    expect(legalOf(legacy)).not.toContainEqual(station);
    const shared = structuredClone(state);
    shared.map['5,0']!.federations.push(0);
    expect(legalOf(shared)).not.toContainEqual(station);
    const occupied = applyAction(state, station);
    expect(occupied.map['5,0']!.federations).toEqual([1, 0]);
    expect(occupied.map['5,0']!.satelliteOf).toBe(1);
    expect(occupied.map['6,0']!.federations).toEqual([0]);
    expect(occupied.players[0]!.federationTokens).toHaveLength(2);
    expect(occupied.players[0]!.resources.qic).toBe(0);

    const ready = applyAction(occupied, { type: 'confirm-turn' });
    const old = structuredClone(ready);
    old.config.ivitsFederationRules = 'legacy';
    const quote = createFederationQuote();
    expect(quote(old, 0, 0)).toBeNull();
    expect(quote(ready, 0, 0)?.satellites).toBe(0);
    const fed = fedsOf(ready).find(a => a.token === 'fed4')!;
    expect(fed.satellites).toEqual([]);
    expect(fed.hexes).toEqual(['0,0', '1,0', '2,0', '3,0', '4,0', '5,0', '6,0']);
    const next = applyAction(ready, fed);
    expect(next.players[0]!.federationTokens).toHaveLength(3);
    expect(next.players[0]!.resources.qic).toBe(0);
    expect(quote(next, 0, 0)).toBeNull();
  });

  it('伊维茨已有十四电力时，远处的矿无需再花 QIC 连入', () => {
    const state = rig(s => {
      s.map = {};
      const buildings: BuildingType[] = ['pi', 'ac1', 'ac2', 'lab', 'ts', 'mine'];
      for (const [q, type] of buildings.entries()) {
        s.map[`${q},0`] = { sector: '1', planet: 'oxide', deepSpace: false, federations: [0], building: { type, player: 0 } };
      }
      s.map['6,0'] = { sector: '1', planet: 'empty', deepSpace: false, federations: [] };
      s.map['7,0'] = { sector: '1', planet: 'oxide', deepSpace: false, federations: [], building: { type: 'mine', player: 0 } };
      s.players[0]!.federationTokens = [{ id: 'fed4', flipped: false }];
      s.players[0]!.resources.qic = 1;
    }, { ...CONFIG_2P, factions: ['ivits', 'terrans'] });
    const shapes = enumerateFederationShapes(state, 0);
    expect(shapes).toHaveLength(1);
    expect(shapes[0]!.satellites).toEqual([]);
    expect(shapes[0]!.planets).not.toContain('7,0');
    const old = structuredClone(state);
    old.config.ivitsFederationRules = 'legacy';
    const prior = fedsOf(old).find(a => a.token === 'fed4')!;
    expect(prior.satellites).toEqual(['6,0']);
    expect(applyAction(old, prior).players[0]!.resources.qic).toBe(0);
  });

  function ivitsExtensionBoard(cells: [HexKey, BuildingType | null][]): GameState {
    return rig(s => {
      s.map = {};
      const buildings: BuildingType[] = ['pi', 'ac1', 'ts', 'ts', 'mine', 'mine'];
      buildings.forEach((type, i) => {
        s.map[`${i - 5},0`] = { sector: '1', planet: 'oxide', deepSpace: false, federations: [0], building: { type, player: 0 } };
      });
      for (const [h, type] of cells) {
        s.map[h] = { sector: '1', planet: type && type !== 'sp' ? 'oxide' : 'empty', deepSpace: false, federations: [] };
        if (type) put(s, h, type);
      }
      s.players[0]!.federationTokens = [{ id: 'fed4', flipped: false }];
      s.players[0]!.resources.qic = 3;
    }, { ...CONFIG_2P, factions: ['ivits', 'terrans'] });
  }

  it('伊维茨扩建：达到 14 电力的子集少用一颗卫星时，拒绝较贵报价；standard 旧局仍可重放', () => {
    const state = ivitsExtensionBoard([['1,0', null], ['2,0', 'lab'], ['3,0', null], ['4,0', 'mine']]);
    const old = structuredClone(state);
    old.config.ivitsFederationRules = 'standard';
    const costly = fedsOf(old).find(a => a.token === 'fed4' && a.satellites.length === 2)!;
    expect(costly.hexes).toContain('4,0');
    expect(applyAction(old, costly).players[0]!.resources.qic).toBe(1);
    expect(() => applyAction(state, costly)).toThrow();
    const choices = fedsOf(state).filter(a => a.token === 'fed4');
    expect(choices).toHaveLength(1);
    expect(choices[0]!.satellites).toEqual(['1,0']);
    expect(choices[0]!.hexes).not.toContain('4,0');
    expect(applyAction(state, choices[0]!).players[0]!.resources.qic).toBe(2);
    const quote = createFederationQuote();
    expect(quote(state, 0, 0)).toBeNull();
    expect(quote(state, 0, 1)?.satellites).toBe(1);
  });

  it('伊维茨扩建：卫星旁的己方建筑整组入邦，相同坐标和费用只列一次', () => {
    const state = ivitsExtensionBoard([['1,0', null], ['2,0', null], ['3,0', 'lab'], ['1,1', 'mine']]);
    const old = structuredClone(state);
    old.config.ivitsFederationRules = 'standard';
    const missing = fedsOf(old).find(a => a.token === 'fed4' && !a.hexes.includes('1,1'))!;
    expect(missing.satellites).toEqual(['1,0', '2,0']);
    expect(() => applyAction(state, missing)).toThrow();
    const choices = fedsOf(state).filter(a => a.token === 'fed4');
    expect(choices).toHaveLength(1);
    expect(choices[0]!.hexes).toEqual([...missing.hexes, '1,1'].sort());
    expect(choices[0]!.satellites).toEqual(missing.satellites);
    const next = applyAction(state, choices[0]!);
    expect(next.map['1,1']!.federations).toEqual([0]);
    expect(next.players[0]!.resources.qic).toBe(1);
  });

  it('伊维茨扩建：自己的空间站作为建筑免费接入，另一侧同价的扩建仍可选', () => {
    const state = ivitsExtensionBoard([
      ['1,0', null], ['2,0', 'sp'], ['3,0', null], ['4,0', 'lab'],
      ['-6,0', null], ['-7,0', null], ['-8,0', 'lab'],
    ]);
    state.players[0]!.resources.qic = 2;
    const options = fedsOf(state).filter(a => a.token === 'fed4');
    expect(options).toHaveLength(2);
    const station = options.find(a => a.hexes.includes('2,0'))!;
    expect(station.satellites).toEqual(['1,0', '3,0']);
    const other = options.find(a => a.hexes.includes('-8,0'))!;
    expect(other.satellites).toEqual(['-6,0', '-7,0']);
    const next = applyAction(state, station);
    expect(next.map['2,0']!.satelliteOf).toBeUndefined();
    expect(next.map['2,0']!.federations).toEqual([0]);
    expect(next.players[0]!.resources.qic).toBe(0);
  });

  it('ivits 首次联邦卫星付 1q 替代弃 power', () => {
    const config: GameConfig = { playerCount: 2, seed: 42, factions: ['ivits', 'lantids'], lostFleet: true };
    const state = rig((s) => {
      clearBuildings(s);
      s.players[0]!.resources.qic = 3;
      const { x, y } = findBridge(s);
      const x2 = mapNeighbors(s.map, x).find((k) => k !== y)!;
      put(s, x, 'ts');
      put(s, x2, 'pi'); // pv 5
      put(s, y, 'ts'); // pv 2
    }, config);
    const feds = fedsOf(state);
    expect(feds.length).toBeGreaterThan(0);
    const fed = feds.find((f) => f.token === 'fed1' && f.satellites.length === 1)!;
    const before = state.players[0]!;
    const next = applyAction(state, fed);
    const p = next.players[0]!;
    expect(before.resources.qic - p.resources.qic).toBe(1);
    expect(p.power).toEqual(before.power); // power 不变
  });
});

describe('联邦子集合并枚举（3+ 分量）', () => {
  it('三座互不相邻的建筑共享第四颗卫星，旧记录仍按原先的五颗重放', () => {
    const state = rig(s => {
      s.map = {};
      const cells = ['4,3', '5,2', '6,1', '7,0', '7,1', '7,-1', '7,-2', '8,0', '8,-1', '8,-2'] as const;
      for (const hex of cells) s.map[hex] = { sector: '1', planet: 'empty', deepSpace: false, federations: [] };
      for (const [hex, type] of [['4,3', 'ts'], ['7,-2', 'pi'], ['8,0', 'lab']] as const) {
        s.map[hex]!.planet = 'terra';
        put(s, hex, type);
      }
      Object.assign(s.players[0]!.power, { bowl1: 5, bowl2: 0, bowl3: 0 });
    });
    const legacy = structuredClone(state);
    legacy.config.federationRoutes = recordedGameConfig(CONFIG_2P).federationRoutes!;
    const original = fedsOf(legacy).find(a => a.token === 'fed4')!;
    expect(original.satellites).toHaveLength(5);
    expect(applyAction(legacy, original).players[0]!.power.bowl1).toBe(0);

    const affordable = fedsOf(state).find(a => a.token === 'fed4')!;
    expect(affordable.satellites).toEqual(['5,2', '6,1', '7,-1', '7,0']);
    expect(applyAction(state, affordable).players[0]!.power.bowl1).toBe(1);
    const quote = createFederationQuote();
    expect(quote(legacy, 0, 4)).toBeNull();
    expect(quote(state, 0, 4)?.satellites).toBe(4);
  });

  function fiveGroups(): GameState {
    return rig(s => {
      s.map = {};
      const cells: HexKey[] = ['8,-10', '9,-10', '10,-7', '10,-8', '10,-9', '10,-10',
        '11,-8', '11,-9', '11,-10', '12,-8', '12,-10', '12,-7'];
      for (const hex of cells) s.map[hex] = { sector: '1', planet: 'empty', deepSpace: false, federations: [] };
      for (const [cell, type] of [['8,-10', 'mine'], ['10,-10', 'lab'], ['10,-7', 'mine'], ['12,-10', 'lab']] as const) {
        s.map[cell]!.planet = 'terra';
        put(s, cell, type);
      }
      s.map['12,-7']!.planet = 'lost';
      s.map['12,-7']!.satelliteOf = 0;
      s.players[0]!.lostPlanetPlaced = true;
      Object.assign(s.players[0]!.power, { bowl1: 5, bowl2: 0, bowl3: 0 });
    });
  }

  it('五个必需建筑群共用卫星，前版保存的六颗路线仍能按原价重放', () => {
    const state = fiveGroups();
    const prior = structuredClone(state);
    prior.config.federationRoutes = 'standard';
    const quote = createFederationQuote();
    expect(quote(prior, 0, 5)).toBeNull();
    prior.players[0]!.power.bowl1 = 6;
    const priorAction = fedsOf(prior).find(a => a.token === 'fed4')!;
    expect(priorAction.satellites).toHaveLength(6);
    expect(applyAction(prior, priorAction).players[0]!.power.bowl1).toBe(0);
    const current = structuredClone(prior);
    current.config.federationRoutes = 'multi-group';
    expect(() => applyAction(current, priorAction)).toThrow();
    expect(quote(state, 0, 5)?.satellites).toBe(5);
    const action = fedsOf(state).find(a => a.token === 'fed4')!;
    expect(action.hexes).toEqual(['10,-10', '10,-7', '12,-10', '12,-7', '8,-10']);
    expect(action.satellites).toHaveLength(5);
    const next = applyAction(state, action);
    expect(next.players[0]!.satellites).toBe(5);
    expect(next.players[0]!.power.bowl1).toBe(0);
  });

  it('最短路线即使有并列也不能经过或紧贴未选的己方建筑群', () => {
    const state = fiveGroups();
    state.map['9,-8'] = { sector: '1', planet: 'terra', deepSpace: false, federations: [], building: { type: 'mine', player: 0 } };
    const action = fedsOf(state).find(a => a.token === 'fed4' && a.hexes.length === 5 && !a.hexes.includes('9,-8'))!;
    expect(action.satellites).toHaveLength(5);
    expect(action.satellites).not.toContain('10,-8');
    expect(action.satellites).not.toContain('10,-9');
    expect(applyAction(state, action).map['9,-8']!.federations).toEqual([]);
  });

  it.each(['terrans', 'ivits'] as const)('已用卫星限制 %s 的实际支付和筹资后的报价', faction => {
    const state = fiveGroups();
    const p = state.players[0]!;
    p.faction = faction;
    p.resources.qic = 6;
    p.satellites = 20;
    const action = fedsOf(state).find(a => a.token === 'fed4')!;
    expect(applyAction(state, action).players[0]!.satellites).toBe(25);
    const short = structuredClone(state);
    short.players[0]!.satellites = 21;
    expect(federationSatelliteBudget(short, 0)).toBe(4);
    expect(createFederationQuote()(short, 0, Infinity)).toBeNull();
    expect(fedsOf(short)).toEqual([]);
    expect(() => applyAction(short, action, { assumeLegal: true })).toThrow(/剩余卫星/);
  });

  it('十四个分量中能选出恰好七点的四组，并按真实卫星预算付款', () => {
    const state = rig(s => {
      s.map = {};
      for (let q = 0; q <= 6; q++) {
        s.map[`${q},0`] = { sector: '1', planet: q % 2 === 0 ? 'terra' : 'empty', deepSpace: false, federations: [] };
      }
      put(s, '0,0', 'ts');
      put(s, '2,0', 'lab');
      put(s, '4,0', 'ts');
      put(s, '6,0', 'mine');
      for (let j = 0; j < 10; j++) {
        const hex: HexKey = `${j * 2},3`;
        s.map[hex] = { sector: '2', planet: 'terra', deepSpace: false, federations: [] };
        put(s, hex, j < 7 ? 'mine' : j < 9 ? 'lab' : 'ts');
      }
      Object.assign(s.players[0]!.power, { bowl1: 3, bowl2: 0, bowl3: 0 });
    });
    const options = fedsOf(state);
    const action = options.find(a => a.token === 'fed4')!;
    expect(action.hexes).toEqual(['0,0', '2,0', '4,0', '6,0']);
    expect(action.satellites).toEqual(['1,0', '3,0', '5,0']);
    expect(applyAction(state, action).players[0]!.power.bowl1).toBe(0);
    expect(createFederationQuote()(state, 0, 2)).toBeNull();
    const legacy = structuredClone(state);
    legacy.config.federationRoutes = 'legacy';
    expect(fedsOf(legacy)).toEqual([]);
  });

  it('分散建筑的联邦不能漏记紧贴新卫星的己方矿', () => {
    const state = rig(s => {
      s.map = {};
      for (let q = 0; q <= 9; q++) {
        s.map[`${q},0`] = { sector: '1', planet: q % 3 === 0 ? 'terra' : 'empty', deepSpace: false, federations: [] };
      }
      put(s, '0,0', 'ts');
      put(s, '3,0', 'lab');
      put(s, '6,0', 'ts');
      put(s, '9,0', 'mine');
      for (let j = 0; j < 10; j++) {
        const hex: HexKey = j === 0 ? '1,1' : `${j * 2},4`;
        s.map[hex] = { sector: '2', planet: 'terra', deepSpace: false, federations: [] };
        put(s, hex, j < 7 ? 'mine' : j < 9 ? 'lab' : 'ts');
      }
      Object.assign(s.players[0]!.power, { bowl1: 6, bowl2: 0, bowl3: 0 });
    });
    const goals = ['0,0', '3,0', '6,0', '9,0'];
    const original = fedsOf(state);
    expect(original.some(a => a.hexes.join('|') === goals.join('|'))).toBe(false);
    const isolated = structuredClone(state);
    isolated.map['0,4'] = isolated.map['1,1']!;
    delete isolated.map['1,1'];
    expect(fedsOf(isolated).some(a => a.hexes.join('|') === goals.join('|') && a.satellites.length === 6)).toBe(true);
  });

  it('即使绕行不接触额外建筑，也不能多付卫星避开一座免费通行的矿', () => {
    const state = rig(s => {
      s.map = {};
      const empty: HexKey[] = ['6,0', '8,0'];
      for (let q = 0; q < 5; q++) empty.push(`${q},1`, `${q + 1},-1`);
      for (const hex of empty) s.map[hex] = { sector: '1', planet: 'empty', deepSpace: false, federations: [] };
      const buildings: [HexKey, BuildingType][] = [['0,0', 'ts'], ['5,0', 'ts'], ['7,0', 'lab'], ['9,0', 'mine'], ['2,1', 'mine']];
      for (let j = 0; j < 9; j++) buildings.push([`${j * 2},5`, j < 6 ? 'mine' : j === 6 ? 'ts' : 'lab']);
      for (const [hex, type] of buildings) {
        s.map[hex] = { sector: '1', planet: 'terra', deepSpace: false, federations: [], building: { type, player: 0 } };
      }
      Object.assign(s.players[0]!.power, { bowl1: 7, bowl2: 0, bowl3: 0 });
    });
    const targets = '0,0|5,0|7,0|9,0';
    expect(fedsOf(state).some(a => a.hexes.join('|') === targets)).toBe(false);
    const emptyShortcut = structuredClone(state);
    delete emptyShortcut.map['2,1']!.building;
    expect(fedsOf(emptyShortcut).some(a => a.hexes.join('|') === targets && a.satellites.length === 7)).toBe(true);
  });

  it('五个星球的线路去掉绕路格后，保留连接两端的五颗必要卫星', () => {
    const state = rig(s => {
      s.map = {};
      for (let q = -3; q <= 3; q++) {
        for (let r = -3; r <= 3; r++) {
          if (Math.abs(q + r) <= 3) {
            s.map[`${q},${r}`] = { sector: '1', planet: 'empty', deepSpace: false, federations: [] };
          }
        }
      }
      for (const hex of ['-3,0', '-2,3', '-1,0', '1,1', '2,1', '3,-2'] as const) {
        s.map[hex]!.planet = 'terra';
        put(s, hex, hex === '-1,0' || hex === '2,1' ? 'ts' : 'mine');
      }
    });
    const shape = enumerateFederationShapes(state, 0).find(s => s.planets.length === 5 && !s.planets.includes('-3,0'));
    expect(shape?.satellites.slice().sort()).toEqual(['-1,1', '-1,2', '0,2', '2,0', '3,-1']);
  });

  /**
   * 三分量部分合并回归：分量 ac2+mine(4) / ts(2) / mine(1) 两两合并均不达标
   * （4+2=6、4+1=5），但三分量合并 4+2+1=7 合法——只做两两/全体合并会漏掉它。
   * 同时验证卫星最少性（1 格共享桥接，不多枚举同星球的多卫星形状）。
   */
  it('3 分量合并 4+2+1=7：枚举出 1 卫星共享桥形状且无多卫星重复', () => {
    const state = rig((s) => {
      clearBuildings(s);
      // 找 empty 格 E、E 的 3 个互不相邻的星球邻居 N1/N2/N3、
      // 以及 N1 的外侧邻居 M（不与 N2/N3 相邻）——用户局面同构
      const found = (() => {
        for (const [e, hex] of Object.entries(s.map) as [HexKey, (typeof s.map)[HexKey]][]) {
          if (hex.planet !== 'empty' || hex.building !== undefined || hex.ship !== undefined) continue;
          const nbs = mapNeighbors(s.map, e).filter(
            (k) => s.map[k]!.planet !== 'empty' && s.map[k]!.building === undefined,
          );
          for (let i = 0; i < nbs.length; i++) {
            for (let j = i + 1; j < nbs.length; j++) {
              for (let k = j + 1; k < nbs.length; k++) {
                const trio = [nbs[i]!, nbs[j]!, nbs[k]!];
                const independent = trio.every((a, x) =>
                  trio.every((b, y) => x === y || !mapNeighbors(s.map, a).includes(b)),
                );
                if (!independent) continue;
                const outer = mapNeighbors(s.map, trio[0]!).find(
                  (o) =>
                    o !== e &&
                    s.map[o]!.planet !== 'empty' &&
                    s.map[o]!.building === undefined &&
                    !mapNeighbors(s.map, o).includes(trio[1]!) &&
                    !mapNeighbors(s.map, o).includes(trio[2]!),
                );
                if (outer !== undefined) {
                  return { e: e as HexKey, trio: trio as HexKey[], outer };
                }
              }
            }
          }
        }
        throw new Error('未找到桥三格');
      })();
      put(s, found.trio[0]!, 'ac2'); // 3
      put(s, found.outer, 'mine'); // +1 → A 分量 = 4
      put(s, found.trio[1]!, 'ts'); // B = 2
      put(s, found.trio[2]!, 'mine'); // C = 1
      (s as { __fedProbe?: unknown }).__fedProbe = found;
    });
    const found = (state as unknown as { __fedProbe: { e: HexKey; trio: HexKey[]; outer: HexKey } }).__fedProbe;
    const planets = [found.trio[0], found.outer, found.trio[1], found.trio[2]].sort().join(',');
    const feds = fedsOf(state);
    expect(feds.length).toBeGreaterThan(0);
    // 该 4 星球的形状存在且卫星恰为 {E}（1 颗，共享桥接）
    const same = feds.filter((f) => [...f.hexes].sort().join(',') === planets);
    expect(same.length).toBeGreaterThan(0);
    for (const f of same) {
      expect([...f.satellites].sort()).toEqual([found.e]);
    }
  });

  it('极小性：达标分量不得再并入多余分量（{7} 与 {7,1} 不同时为候选）', () => {
    const state = rig((s) => {
      clearBuildings(s);
      const [a, b, c] = findChain(s, 3);
      put(s, a!, 'pi'); // 3
      put(s, b!, 'ts'); // 2
      put(s, c!, 'ts'); // 2 → 单分量 7（a-b-c 直连）
      // 远处的孤立 mine（经卫星可桥，但并入即"多用星球"）
      const far = (Object.keys(s.map) as HexKey[]).find(
        (k) =>
          ![a, b, c].includes(k) &&
          s.map[k]!.planet !== 'empty' &&
          s.map[k]!.building === undefined &&
          ![a, b, c].some((x) => mapNeighbors(s.map, k).includes(x!)),
      )!;
      put(s, far, 'mine');
      (s as { __fedProbe2?: unknown }).__fedProbe2 = { chain: [a, b, c], far };
    });
    const { chain, far } = (state as unknown as { __fedProbe2: { chain: HexKey[]; far: HexKey } }).__fedProbe2;
    const chainKey = [...chain].sort().join(',');
    const feds = fedsOf(state);
    // 单分量 7 是候选
    expect(feds.some((f) => [...f.hexes].sort().join(',') === chainKey)).toBe(true);
    // 含 far 矿的超集形状一律不得存在
    expect(feds.every((f) => !f.hexes.includes(far))).toBe(true);
  });

  it('形状枚举缓存返回独立数组，调用方修改不会污染后续结果', () => {
    const state = rig((s) => {
      clearBuildings(s);
      const [a, b, c] = findChain(s, 3);
      put(s, a!, 'ts');
      put(s, b!, 'ts');
      put(s, c!, 'pi');
    });
    const first = enumerateFederationShapes(state, 0);
    expect(first.length).toBeGreaterThan(0);
    const second = enumerateFederationShapes(state, 0);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(second[0]).not.toBe(first[0]);
    first[0]!.planets.push(first[0]!.planets[0]!);
    first[0]!.satellites.push(first[0]!.planets[0]!);
    expect(enumerateFederationShapes(state, 0)).toEqual(second);
  });

  it('拓扑缓存跨免费兑换新状态共享结果，并按地图变更与种族门槛正确隔离', () => {
    const state = rig((s) => {
      clearBuildings(s);
      const { x, e, y } = findBridge(s);
      for (const k of [x, e, y]) {
        delete s.map[k]!.ship;
        delete s.map[k]!.satelliteOf;
      }
      s.map[e]!.planet = 'empty';
      s.map[x]!.planet = 'terra';
      s.map[y]!.planet = 'terra';
      put(s, x, 'pi');
      put(s, y, 'ac1');
      s.players[0]!.power.bowl3 = 2;
    });
    const sixPv = enumerateFederationShapes(state, 0);
    expect(sixPv).toEqual([]);

    const afterFree = applyAction(state, { type: 'free-conversion', conversion: 'pw1-c' });
    expect(afterFree).not.toBe(state);
    expect(enumerateFederationShapes(afterFree, 0)).toEqual(sixPv);

    const xenos = structuredClone(state);
    xenos.players[0]!.faction = 'xenos';
    xenos.players[0]!.buildings.pi = 0;
    const xenosShapes = enumerateFederationShapes(xenos, 0);
    expect(xenosShapes).toHaveLength(1);
    expect(xenosShapes[0]!.satellites).toHaveLength(1);
    xenosShapes[0]!.planets.push('0,0');
    expect(enumerateFederationShapes(xenos, 0)[0]!.planets).toHaveLength(2);

    const sevenPv = structuredClone(afterFree);
    const acHex = (Object.keys(sevenPv.map) as HexKey[]).find(k => sevenPv.map[k]!.building?.type === 'ac1')!;
    const neighbor = mapNeighbors(sevenPv.map, acHex).find(h => sevenPv.map[h]!.building === undefined && sevenPv.map[h]!.planet !== 'empty')!;
    delete sevenPv.map[neighbor]!.ship;
    sevenPv.map[neighbor]!.planet = 'terra';
    put(sevenPv, neighbor, 'mine');
    const upgraded = enumerateFederationShapes(sevenPv, 0);
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]!.planets).toHaveLength(3);
    expect(enumerateFederationShapes(afterFree, 0)).toEqual([]);
  });

  it('极小性保留"桥"：分量在连通要道上（去掉后卫星变多），pv 富余也不算多余', () => {
    // 布局：ac2-ts-mine-ts 四格直连链（A={ac2,ts}=5、X={mine}=1、B={ts}=2，pv 8）。
    // 规则书 920-923：少 1 星球**且**少 1 卫星才算违规——{A,X,B} 去掉 X 后 {A,B}
    // pv 7 仍达标但需卫星绕路（X 是桥，卫星变多）→ X 不多余、形状合法。
    // （"pv 富余即多余"会误删此形状——极小性必须同时比较卫星数。）
    const state = rig((s) => {
      clearBuildings(s);
      const [a1, a2, x] = findChain(s, 3);
      const b = mapNeighbors(s.map, x!).find((k) => k !== a2 && s.map[k]!.planet !== 'empty')!;
      put(s, a1!, 'ac2');
      put(s, a2!, 'ts');
      put(s, x!, 'mine');
      put(s, b, 'ts');
      (s as { __fedBridge?: unknown }).__fedBridge = [a1, a2, x, b];
    });
    const [a1, a2, x, b] = (state as unknown as { __fedBridge: HexKey[] }).__fedBridge;
    const planets = [a1!, a2!, x!, b].sort().join(',');
    const shapes = fedsOf(state).filter((f) => [...f.hexes].sort().join(',') === planets);
    // 桥形状被枚举且 0 卫星（四格直连，X 在要道上）
    expect(shapes.length).toBeGreaterThan(0);
    for (const f of shapes) {
      expect(f.satellites).toEqual([]);
    }
  });

  it('createFederationQuote 同局面多预算重复查询一致且返回值隔离，跨克隆仍共享拓扑', () => {
    const state = rig((s) => {
      clearBuildings(s);
      const [a, b] = findChain(s, 2);
      put(s, a!, 'pi');
      put(s, b!, 'ts');
      const c = mapNeighbors(s.map, b!).find((k) => k !== a && s.map[k]!.planet !== 'empty')!;
      put(s, c, 'ts');
      s.players[0]!.power = { bowl1: 1, bowl2: 0, bowl3: 0, gaia: 0, brainstone: 'none' };
    });
    const quote = createFederationQuote();
    const full = quote(state, 0, Infinity);
    expect(full).not.toBeNull();
    const sats = full!.satellites;
    expect(quote(state, 0)).toEqual(full);
    expect(quote(state, 0, sats)).toEqual(full);
    if (sats > 0) expect(quote(state, 0, sats - 1)).toBeNull();
    full!.tokens.length = 0;
    expect(quote(state, 0, Infinity)!.tokens.length).toBeGreaterThan(0);
    const clone = structuredClone(state);
    expect(quote(clone, 0, Infinity)).toEqual(quote(state, 0, Infinity));
  });

  it('多分量 Steiner 与 >12 分量回退下同态直读、跨克隆拓扑缓存及资源无关性一致', () => {
    for (const count of [5, 14]) {
      const state = rig((s) => {
        clearBuildings(s);
        const planetKeys = (Object.keys(s.map) as HexKey[]).filter(
          (k) => s.map[k]!.planet !== 'empty' && s.map[k]!.ship === undefined,
        );
        let placed = 0;
        for (let i = 0; placed < count && i < planetKeys.length * 3; i++) {
          const key = planetKeys[(i * 17 + 5) % planetKeys.length]!;
          if (s.map[key]!.building !== undefined) continue;
          if (placed > 0 && mapNeighbors(s.map, key).some((nb) => s.map[nb]!.building?.player === 0)) continue;
          s.map[key]!.building = { type: placed % 3 === 0 ? 'ts' : 'mine', player: 0 };
          placed++;
        }
        s.players[0]!.power = { bowl1: 12, bowl2: 0, bowl3: 0, gaia: 0, brainstone: 'none' };
      });
      const quote = createFederationQuote();
      const firstShapes = enumerateFederationShapes(state, 0);
      const firstQuote = quote(state, 0, Infinity);
      expect(firstShapes.length).toBeGreaterThan(0);
      expect(firstQuote).not.toBeNull();
      expect(firstQuote!.satellites).toBe(Math.min(...firstShapes.map((sh) => sh.satellites.length)));

      // 同一 GameState 第二次查询走 (state, idx) 直读缓存；无关资源变化不改变拓扑结论。
      state.players[0]!.resources.credits += 3;
      expect(quote(state, 0, Infinity)).toEqual(firstQuote);
      expect(enumerateFederationShapes(state, 0)).toEqual(firstShapes);

      // 克隆体无直读缓存，按拓扑键命中并给出完全一致的有序形状与最少卫星数。
      const clone = structuredClone(state);
      expect(quote(clone, 0, Infinity)).toEqual(firstQuote);
      expect(enumerateFederationShapes(clone, 0)).toEqual(firstShapes);
      for (const sh of firstShapes) {
        const sats = new Set(sh.satellites);
        for (const p of sh.planets) expect(sats.has(p)).toBe(false);
      }
    }
  });

  it('零卫星预算报价只在单分量独立达标时返回 0 卫星，需卫星桥接的分量对直接判不可付', () => {
    const pairOnly = rig((s) => {
      s.map = {};
      const cells: [HexKey, 'terra' | 'oxide' | 'empty'][] = [
        ['0,0', 'terra'], ['1,0', 'empty'], ['2,0', 'oxide'],
        ['0,1', 'empty'], ['1,-1', 'empty'], ['2,-1', 'empty'],
      ];
      for (const [k, planet] of cells) s.map[k] = { sector: '1', planet, deepSpace: false, federations: [] };
      put(s, '0,0', 'pi');
      put(s, '2,0', 'ac2');
      s.players[0]!.techTiles.push('tech3');
      s.players[0]!.power = { bowl1: 0, bowl2: 0, bowl3: 0, gaia: 0, brainstone: 'none' };
    });
    const quote = createFederationQuote();
    expect(quote(pairOnly, 0, Infinity)?.satellites).toBe(1);
    expect(quote(pairOnly, 0, 0)).toBeNull();
    expect(quote(pairOnly, 0)).toBeNull();
    expect(quote(pairOnly, 0, 1)?.satellites).toBe(1);
    expect(quote(pairOnly, 0, -1)).toBeNull();

    const singleComp = rig((s) => {
      s.map = {};
      const cells: [HexKey, 'terra' | 'oxide' | 'empty'][] = [
        ['0,0', 'terra'], ['1,-1', 'oxide'], ['0,-1', 'terra'], ['1,0', 'empty'], ['0,1', 'empty'],
      ];
      for (const [k, planet] of cells) s.map[k] = { sector: '1', planet, deepSpace: false, federations: [] };
      put(s, '0,0', 'pi');
      put(s, '1,-1', 'ts');
      put(s, '0,-1', 'ts');
      s.players[0]!.power = { bowl1: 0, bowl2: 0, bowl3: 0, gaia: 0, brainstone: 'none' };
    });
    expect(quote(singleComp, 0, Infinity)?.satellites).toBe(0);
    expect(quote(singleComp, 0, 0)).toEqual(quote(singleComp, 0, Infinity));
    expect(quote(singleComp, 0)?.satellites).toBe(0);
  });

  it('buildingPowerValue 的 tech3 加成只作用于未被高级片覆盖的 PI/学院', () => {
    const state = rig((s) => {
      s.map = {};
      const line: HexKey[] = ['0,0', '1,0', '2,0', '3,0', '4,0'];
      for (const k of line) s.map[k] = { sector: '1', planet: 'terra', deepSpace: false, federations: [] };
      put(s, '0,0', 'mine');
      put(s, '1,0', 'ts');
      put(s, '2,0', 'lab');
      put(s, '3,0', 'pi');
      put(s, '4,0', 'ac2');
      (s as { __pvHexes?: HexKey[] }).__pvHexes = line;
    });
    const hexes = (state as unknown as { __pvHexes: HexKey[] }).__pvHexes;
    const pvs = () => hexes.map((h) => buildingPowerValue(state, 0, state.map[h]!));
    expect(pvs()).toEqual([1, 2, 2, 3, 3]);
    state.players[0]!.techTiles.push('tech3');
    expect(pvs()).toEqual([1, 2, 2, 4, 4]);
    state.players[0]!.advTechTiles.push({ id: 'advtech1', covers: 'tech3' });
    expect(pvs()).toEqual([1, 2, 2, 3, 3]);
  });

  it('打包拓扑键在不同坐标同构地图间不串缓存，越界坐标回退结果一致', () => {
    const buildAt = (dq: number) => rig((s) => {
      s.map = {};
      const second: [number, number] = dq === 0 ? [0, 1] : [2, 0];
      const cells: [number, number, 'terra' | 'oxide' | 'empty'][] = [
        [0, 0, 'terra'], [1, 0, 'empty'], [second[0], second[1], 'oxide'],
        [4, 0, 'terra'], [5, 0, 'empty'], [6, 0, 'oxide'],
      ];
      for (const [q, r, planet] of cells) {
        s.map[`${q + dq},${r}` as HexKey] = { sector: '1', planet, deepSpace: false, federations: [] };
      }
      // 图 A：左侧两建筑直连，4+4=8 PV 独立达标（0 卫星）；图 B：左侧 3 PV、右侧 6 PV，均须卫星桥接。
      const typeA = dq === 0 ? 'pi' : 'ts';
      s.map[`${0 + dq},0` as HexKey]!.building = { type: typeA, player: 0 };
      s.map[`${second[0] + dq},${second[1]}` as HexKey]!.building = { type: dq === 0 ? 'ac2' : 'mine', player: 0 };
      s.map[`${4 + dq},0` as HexKey]!.building = { type: 'pi', player: 0 };
      s.map[`${6 + dq},0` as HexKey]!.building = { type: 'lab', player: 0 };
      s.players[0]!.techTiles.push('tech3');
    });
    const a = buildAt(0);
    const b = buildAt(1);
    expect(createFederationQuote()(a, 0, Infinity)?.satellites).toBe(0);
    expect(createFederationQuote()(b, 0, Infinity)?.satellites).not.toBe(0);
    // 坐标越界（q=20 > 16）触发字符串回退，与平移回 [-15,16] 内的同构局面形状一致。
    const far = buildAt(20);
    const near = buildAt(1);
    const strip = (s: GameState) => enumerateFederationShapes(s, 0).map((sh) => ({
      planets: sh.planets.map((h) => {
        const [q, r] = h.split(',').map(Number);
        return `${q! - (s === far ? 20 : 1)},${r}`;
      }).sort(),
      satellites: sh.satellites.map((h) => {
        const [q, r] = h.split(',').map(Number);
        return `${q! - (s === far ? 20 : 1)},${r}`;
      }).sort(),
    }));
    expect(strip(far)).toEqual(strip(near));
    expect(createFederationQuote()(far, 0, Infinity)?.satellites).toBe(createFederationQuote()(near, 0, Infinity)?.satellites);
  });
});
