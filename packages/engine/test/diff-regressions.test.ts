/**
 * 差分对拍（reference/harness）驱动的回归测试：每条用例对应一个真实对局
 * 回放中发现的引擎分歧。覆盖：
 * 起始资源、ivits 起始 power、setup 无充能、收入板不立即结算、pass 顺序、空碗无邀约、
 * brainstone burn、score1 免费步、terrans 盖亚兑换、共享卫星格、
 * 部分充能 amount、powerFrom、times/brainstone 兑换覆盖、Lost Planet 卫星计数。
 */
import { describe, expect, it } from 'vitest';
import {
  applyAction,
  enumerateActions,
  federationSatelliteBudget,
  recordedGameConfig,
  finalCount,
  hexDistance,
  lostPlanetCandidates,
  mapNeighbors,
  newGame,
  parseHexKey,
  passiveChargeQuote,
  previewPassiveCharge,
  terraformingSteps,
  type Action,
  type FactionId,
  type GameConfig,
  type GameState,
  type HexKey,
} from '../src/index.js';
import { actionPhase, completeSetup } from './helpers.js';

const CONFIG_2P: GameConfig = { playerCount: 2, seed: 42, factions: ['terrans', 'taklons'], lostFleet: false };
const CONFIG_3P: GameConfig = {
  playerCount: 3,
  seed: 7,
  factions: ['baltaks', 'bescods', 'ambas'],
  lostFleet: false,
};

/** 就地修改状态的 rig 辅助。 */
function rig(state: GameState, fn: (s: GameState) => void): GameState {
  fn(state);
  return state;
}

/** 两 hex 间距离（key 形式）。 */
function dist(a: HexKey, b: HexKey): number {
  return hexDistance(parseHexKey(a), parseHexKey(b));
}

/** 找一个 hex：无建筑、可建矿星球、距 playerA 建筑 ≤ rangeA、距 playerB 建筑 ≤ rangeB。 */
function findHex(
  state: GameState,
  opts: { planetIn?: string[]; nearA?: { player: number; range: number }; nearB?: { player: number; range: number } },
): HexKey | undefined {
  const planets = opts.planetIn ?? ['terra', 'desert', 'swamp', 'oxide', 'volcanic', 'titanium', 'ice', 'gaia'];
  const buildingsOf = (p: number): HexKey[] =>
    (Object.keys(state.map) as HexKey[]).filter((k) => state.map[k]!.building?.player === p);
  return (Object.keys(state.map) as HexKey[]).find((k) => {
    const h = state.map[k]!;
    if (!planets.includes(h.planet) || h.building !== undefined) {
      return false;
    }
    if (opts.nearA !== undefined && !buildingsOf(opts.nearA.player).some((b) => dist(b, k) <= opts.nearA!.range)) {
      return false;
    }
    if (opts.nearB !== undefined && !buildingsOf(opts.nearB.player).some((b) => dist(b, k) <= opts.nearB!.range)) {
      return false;
    }
    return true;
  });
}

describe('起始资源（fixture beginGame 核对）', () => {
  it('baltaks 起始 0q、bescods 起始 3k', () => {
    const s = newGame(CONFIG_3P);
    expect(s.players[0]!.resources.qic).toBe(0);
    expect(s.players[1]!.resources.knowledge).toBe(3);
  });

  it('ivits 起始 power 为 I 区 2 + II 区 2（基础局同 LF，参考 standard 板）', () => {
    for (const lostFleet of [false, true]) {
      const s = newGame({ playerCount: 2, seed: 42, factions: ['ivits', 'bescods'], lostFleet });
      expect([s.players[0]!.power.bowl1, s.players[0]!.power.bowl2]).toEqual([2, 2]);
    }
  });

  it('LF lantids +1 power token 是每轮收入而非起始 power（参考 lostFleetIncome "+t"）', () => {
    const total = (p: GameState['players'][number]): number =>
      p.power.bowl1 + p.power.bowl2 + p.power.bowl3 + p.power.gaia;
    const s0 = newGame({ playerCount: 2, seed: 42, factions: ['lantids', 'xenos'], lostFleet: true });
    expect(total(s0.players[0]!)).toBe(4); // 起始不加
    const s = completeSetup(s0); // setup 完成结算第 1 轮收入
    expect(total(s.players[0]!)).toBe(5); // 收入 +1t（充能只在碗间移动，总数不变）
    // 基础局无此收入
    const b = completeSetup(newGame({ playerCount: 2, seed: 42, factions: ['lantids', 'xenos'], lostFleet: false }));
    expect(total(b.players[0]!)).toBe(4);
  });
});

describe('setup 放置不产生被动充能邀约', () => {
  it('起始矿放置后 pending 为 null', () => {
    let s = newGame(CONFIG_2P);
    const legal0 = enumerateActions(s, s.setupQueue[0]!);
    expect(legal0.length).toBeGreaterThan(0);
    s = applyAction(s, legal0[0]!);
    expect(s.pending).toBeNull();
    const legal1 = enumerateActions(s, s.setupQueue[0]!);
    s = applyAction(s, legal1[0]!);
    expect(s.pending).toBeNull();
  });
});

describe('拿收入类科技板不立即结算', () => {
  it('qic1 拿 tech6（income +1k+1c）后资源不变', () => {
    let s = actionPhase(CONFIG_2P);
    const idx = s.currentPlayerIdx;
    s = rig(s, (st) => {
      st.board.techTilePositions.free1 = 'tech6';
      st.players[idx]!.resources.qic = 4;
    });
    const before = { ...s.players[idx]!.resources };
    const next = applyAction(
      s,
      { type: 'qic-action', action: 'qic1', payload: { techTile: 'tech6' } },
      { assumeLegal: true },
    );
    const after = next.players[idx]!.resources;
    // 只有 qic 成本 -4，无立即 +1k+1c（income 每轮才结算）
    expect(after.qic).toBe(before.qic - 4);
    expect(after.knowledge).toBe(before.knowledge);
    expect(after.credits).toBe(before.credits);
  });
});

describe('轮末顺序 = pass 顺序', () => {
  it('pass 顺序 [2,0,1] 成为下轮 turnOrder', () => {
    let s = actionPhase(CONFIG_3P);
    s = rig(s, (st) => {
      st.currentPlayerIdx = 2;
    });
    const takeBooster = (st: GameState): Action => ({ type: 'pass', booster: st.board.boosters[0]! });
    s = applyAction(s, takeBooster(s));
    expect(s.currentPlayerIdx).toBe(0);
    s = applyAction(s, takeBooster(s));
    expect(s.currentPlayerIdx).toBe(1);
    s = applyAction(s, takeBooster(s));
    expect(s.round).toBe(2);
    expect(s.turnOrder).toEqual([2, 0, 1]);
    expect(s.currentPlayerIdx).toBe(2);
  });
});

describe('被动充能邀约：无 token 可充不生成', () => {
  it('塔克隆两种同区顺序均须先清空 I；旧记录复现旧脑石位置', () => {
    const state = actionPhase(CONFIG_2P);
    const p = state.players[1]!;
    Object.assign(p.power, { bowl1: 0, bowl2: 2, bowl3: 0, brainstone: 'bowl1' });
    p.buildings.pi = 1;
    state.pending = { kind: 'charge', queue: [{ player: 1, amount: 2, vpCost: 1 }] };
    const legal = enumerateActions(state, 1);
    expect(legal).toEqual([{ type: 'charge' }, { type: 'charge', brainstoneFirst: true }, { type: 'decline-charge' }]);
    const after = legal.slice(0, 2).map(action => applyAction(state, action).players[1]!.power);
    expect(after[0]).toMatchObject({ bowl2: 1, bowl3: 1, brainstone: 'bowl2' });
    expect(after[1]).toMatchObject({ bowl2: 2, bowl3: 0, brainstone: 'bowl3' });
    state.config.taklonsChargeRules = recordedGameConfig(CONFIG_2P).taklonsChargeRules!;
    expect(enumerateActions(state, 1)).toEqual([{ type: 'charge' }, { type: 'decline-charge' }]);
    expect(applyAction(state, { type: 'charge' }).players[1]!.power).toMatchObject({ bowl2: 0, bowl3: 2, brainstone: 'bowl1' });
  });

  it('塔克隆研究所可以先充零再得豆，重合的脑石选择只枚举一次', () => {
    const state = actionPhase(CONFIG_2P);
    const p = state.players[1]!;
    Object.assign(p.power, { bowl1: 0, bowl2: 0, bowl3: 3, brainstone: 'bowl3' });
    p.buildings.pi = 0;
    state.pending = { kind: 'charge', queue: [{ player: 1, amount: 3, vpCost: 2 }] };
    expect(enumerateActions(state, 1)).toEqual([{ type: 'charge' }, { type: 'charge', tokenAfterCharge: true }, { type: 'decline-charge' }]);
    for (const action of enumerateActions(state, 1)) {
      if (action.type !== 'charge') continue;
      const next = applyAction(state, action).players[1]!;
      const quote = previewPassiveCharge(p, 3, action);
      expect(next).toEqual(quote.player);
      expect(quote.amount).toBe(action.tokenAfterCharge ? 0 : 2);
      expect(next.vp).toBe(p.vp - (action.tokenAfterCharge ? 0 : 1));
      expect(next.powerStats.gained).toBe(p.powerStats.gained + 1);
      expect(next.power.bowl3).toBe(action.tokenAfterCharge ? 3 : 4);
    }
    const referenceZero = applyAction(state, { type: 'charge', amount: 0, tokenAfterCharge: true }, { assumeLegal: true });
    expect(referenceZero.players[1]).toEqual(applyAction(state, { type: 'charge', tokenAfterCharge: true }).players[1]);
  });

  it('被动充能报价与实付相符，包含 I 区的两段、脑石、新豆和 VP 上限', () => {
    const cases = [
      { seat: 0, first: 1, second: 0, stone: 'none', pi: 1, vp: 8, amount: 2 },
      { seat: 0, first: 1, second: 2, stone: 'none', pi: 1, vp: 0, amount: 1 },
      { seat: 1, first: 0, second: 0, stone: 'bowl1', pi: 1, vp: 8, amount: 2 },
      { seat: 1, first: 0, second: 0, stone: 'gaia', pi: 0, vp: 8, amount: 2 },
      { seat: 1, first: 0, second: 0, stone: 'bowl3', pi: 1, vp: 8, amount: 0 },
    ] as const;
    for (const row of cases) {
      const state = actionPhase(CONFIG_2P);
      const p = state.players[row.seat]!;
      Object.assign(p.power, { bowl1: row.first, bowl2: row.second, brainstone: row.stone });
      p.vp = row.vp;
      p.buildings.pi = row.pi;
      state.pending = { kind: 'charge', queue: [{ player: row.seat, amount: 5, vpCost: 4 }] };
      const before = structuredClone(p);
      const quote = passiveChargeQuote(p, 5);
      const preview = previewPassiveCharge(p, 5);
      expect(p).toEqual(before);
      expect(quote).toEqual({ amount: row.amount, vpCost: Math.max(0, row.amount - 1) });
      const after = applyAction(state, { type: 'charge' }, { assumeLegal: true }).players[row.seat]!;
      expect(preview.player).toEqual(after);
      expect(p.vp - after.vp).toBe(quote.vpCost);
    }
  });

  it('对手碗空 → 无邀约；taklons 已建 PI 例外', () => {
    let s = actionPhase(CONFIG_2P);
    // terrans 在 taklons 建筑 2 格内、自己射程 1 内建矿（先在 terrans 矿旁摆一颗 taklons 矿）
    s = rig(s, (st) => {
      const t = st.players[1]!;
      t.power.bowl1 = 0;
      t.power.bowl2 = 0;
      t.power.bowl3 = 3;
      t.power.brainstone = 'bowl3';
      st.players[0]!.resources.ore = 15;
      st.players[0]!.resources.credits = 30;
      st.currentPlayerIdx = 0;
      const t0 = (Object.keys(st.map) as HexKey[]).find((k) => st.map[k]!.building?.player === 0)!;
      const spot = (Object.keys(st.map) as HexKey[]).find(
        (k) => st.map[k]!.planet !== 'empty' && st.map[k]!.building === undefined && dist(k, t0) === 1,
      )!;
      st.map[spot]!.building = { type: 'mine', player: 1 };
      st.players[0]!.research.nav = 2; // 射程 2，保证有候选格
    });
    const target = findHex(s, { nearA: { player: 0, range: 2 }, nearB: { player: 1, range: 2 } });
    expect(target).toBeDefined();
    let next = applyAction(s, { type: 'build-mine', hex: target! }, { assumeLegal: true });
    expect(next.pending).toBeNull();

    // taklons 已建 PI：同样空碗也生成邀约（可为 PI 的 +1 token 接受）
    next = rig(next, (st) => {
      st.players[1]!.buildings.pi = 0;
      st.players[0]!.resources.ore = 15;
      st.players[0]!.resources.credits = 30;
      st.currentPlayerIdx = 0;
      // 清掉刚才建的矿以便复用同一目标
      delete st.map[target!]!.building;
      st.players[0]!.buildings.mine += 1;
    });
    next = applyAction(next, { type: 'build-mine', hex: target! }, { assumeLegal: true });
    expect(next.pending?.kind).toBe('charge');
  });
});

describe('塔克隆主动充能', () => {
  function beforeCharge() {
    const state = actionPhase({ ...CONFIG_2P, factions: ['taklons', 'terrans'] });
    const p = state.players[0]!;
    Object.assign(p.power, { bowl1: 0, bowl2: 3, bowl3: 0, brainstone: 'bowl1' });
    p.resources.knowledge = 4;
    p.research.terra = 2;
    return state;
  }

  it('升到三级时选脑石位置，结算一次奖励、一次回合，旧规则继续按原顺序', () => {
    const state = beforeCharge();
    const action = { type: 'research', track: 'terra' } as const;
    const charged = applyAction(state, action);
    expect(charged.pending?.kind).toBe('brainstone-charge');
    expect(enumerateActions(charged, 1)).toEqual([]);
    expect(enumerateActions(charged, 0)).toEqual([
      { type: 'brainstone-charge', destination: 'bowl3' },
      { type: 'brainstone-charge', destination: 'bowl2' },
    ]);
    expect(() => applyAction(charged, { type: 'brainstone-charge', destination: 'bowl1' })).toThrow();
    for (const choice of enumerateActions(charged, 0)) {
      if (choice.type !== 'brainstone-charge') continue;
      const next = applyAction(charged, choice);
      expect(next.players[0]!.power).toMatchObject(choice.destination === 'bowl3'
        ? { bowl2: 2, bowl3: 1, brainstone: 'bowl3' } : { bowl2: 1, bowl3: 2, brainstone: 'bowl2' });
      expect(next.players[0]!.research.terra).toBe(3);
      expect(next.players[0]!.resources.knowledge).toBe(0);
      expect(next.turnHold).toBe(0);
      expect(next.currentPlayerIdx).toBe(1);
    }
    state.config.taklonsChargeRules = 'standard';
    const historical = applyAction(state, action);
    expect(historical.pending).toBeNull();
    expect(historical.players[0]!.power).toMatchObject({ bowl2: 0, bowl3: 3, brainstone: 'bowl1' });
  });

  it('拿片升轨的脑石决定先于原有的被动邀约', () => {
    const state = beforeCharge();
    const p = state.players[0]!;
    for (const track of ['terra', 'nav', 'int', 'gaia', 'eco', 'sci'] as const) p.research[track] = 2;
    const queue = [{ player: 1, amount: 1, vpCost: 0 }];
    state.pending = { kind: 'gain-tech-tile', player: 0, fromShips: false, thenCharge: queue };
    const take = enumerateActions(state, 0).find(a => a.type === 'gain-tech-tile' && a.techTile === 'tech1' && a.research != null)!;
    const charged = applyAction(state, take);
    expect(charged.pending).toMatchObject({ kind: 'brainstone-charge', then: { kind: 'charge', queue } });
    const waiting = applyAction(charged, { type: 'brainstone-charge', destination: 'bowl2' });
    expect(waiting.pending).toEqual({ kind: 'charge', queue });
    expect(waiting.turnHold).toBeNull();
    expect(applyAction(waiting, { type: 'decline-charge' }).turnHold).toBe(0);
  });
});

describe('brainstone 在 II 区的 burn', () => {
  it('弃 1 普通 token，brainstone→III（参考 burnPower）', () => {
    let s = actionPhase(CONFIG_2P);
    s = rig(s, (st) => {
      const t = st.players[1]!;
      t.power.bowl1 = 0;
      t.power.bowl2 = 5;
      t.power.bowl3 = 0;
      t.power.brainstone = 'bowl2';
      st.currentPlayerIdx = 1;
    });
    const next = applyAction(s, { type: 'burn' });
    const pw = next.players[1]!.power;
    expect(pw.bowl2).toBe(4);
    expect(pw.brainstone).toBe('bowl3');
    expect(pw.bowl3).toBe(0);
  });
});

describe('score1：免费 terraform 步也计分', () => {
  it('power2 建矿（2 免费步）在 2 步星球上 +4vp', () => {
    let s = actionPhase(CONFIG_2P);
    const idx = s.currentPlayerIdx;
    s = rig(s, (st) => {
      st.board.roundScoring = ['score1', 'score2', 'score3', 'score4', 'score5', 'score6'];
      const p = st.players[idx]!;
      p.power.bowl3 = 5;
      p.resources.ore = 15;
      p.resources.credits = 30;
    });
    const home = s.players[idx]!.faction;
    const legal = enumerateActions(s, idx).filter(
      (a): a is Extract<Action, { type: 'power-action' }> => a.type === 'power-action' && a.action === 'power2',
    );
    // 找一个恰好 2 terraform 步的目标
    const twoStep = legal.find((a) => {
      const hex = a.payload?.hex;
      return hex !== undefined && terraformingSteps(home === 'terrans' ? 'terra' : 'swamp', s.map[hex]!.planet as never) === 2;
    });
    expect(twoStep).toBeDefined();
    const vpBefore = s.players[idx]!.vp;
    const next = applyAction(s, twoStep!);
    // 2 步（含免费步）× 2vp
    expect(next.players[idx]!.vp).toBe(vpBefore + 4);
  });
});

describe('terrans PI 盖亚兑换：花掉的 gaia power 入 II 区', () => {
  it('terrans-gaia-o：3 gaia → bowl2（非弃置）', () => {
    let s = actionPhase(CONFIG_2P);
    s = rig(s, (st) => {
      const t = st.players[0]!;
      t.power.gaia = 6;
      t.power.bowl2 = 0;
    });
    const next = applyAction(
      s,
      { type: 'free-conversion', conversion: 'terrans-gaia-o', actor: 0 },
      { assumeLegal: true },
    );
    const pw = next.players[0]!.power;
    expect(pw.gaia).toBe(3);
    expect(pw.bowl2).toBe(3);
    expect(next.players[0]!.powerStats.discarded).toBe(0);
  });
});

describe('共享卫星格（参考 excludedHexes 只排除己方联邦格）', () => {
  it('对手卫星格可再作卫星，satelliteOf 记首个放置者', () => {
    let s = actionPhase(CONFIG_2P);
    // 找一颗双方都能搭桥的空格：两侧各放一矿
    const sat = (Object.keys(s.map) as HexKey[]).find((k) => s.map[k]!.planet === 'empty')!;
    const adjacent = (Object.keys(s.map) as HexKey[]).filter((k) => dist(k, sat) === 1);
    const [a, b] = adjacent;
    s = rig(s, (st) => {
      st.map[a!]!.building = { type: 'mine', player: 0 };
      st.map[b!]!.building = { type: 'mine', player: 1 };
      st.players[0]!.power.bowl1 = 6;
      st.players[1]!.power.bowl1 = 6;
      st.currentPlayerIdx = 0;
    });
    let next = applyAction(
      s,
      { type: 'form-federation', hexes: [a!], satellites: [sat], token: 'fed1' },
      { assumeLegal: true },
    );
    expect(next.map[sat]!.satelliteOf).toBe(0);
    expect(next.map[sat]!.federations).toEqual([0]);
    next = rig(next, (st) => {
      st.currentPlayerIdx = 1;
    });
    next = applyAction(
      next,
      { type: 'form-federation', hexes: [b!], satellites: [sat], token: 'fed1' },
      { assumeLegal: true },
    );
    expect(next.map[sat]!.satelliteOf).toBe(0); // 首个放置者保留
    expect(next.map[sat]!.federations).toEqual([0, 1]);
    expect(next.players[0]!.satellites).toBe(1);
    expect(next.players[1]!.satellites).toBe(1);
  });
});

describe('对拍覆盖字段', () => {
  it('部分充能 charge.amount', () => {
    let s = actionPhase(CONFIG_2P);
    s = rig(s, (st) => {
      const t = st.players[1]!;
      t.power.bowl1 = 0;
      t.power.bowl2 = 2;
      t.power.bowl3 = 0;
      t.power.brainstone = 'bowl3'; // 避免 brainstone 参与充能，简化断言
      st.players[0]!.resources.ore = 15;
      st.players[0]!.resources.credits = 30;
      st.currentPlayerIdx = 0;
      // 在 terrans 矿旁摆一颗 taklons ts（pv 2，邀约 2pw）
      const t0 = (Object.keys(st.map) as HexKey[]).find((k) => st.map[k]!.building?.player === 0)!;
      const spot = (Object.keys(st.map) as HexKey[]).find(
        (k) => st.map[k]!.planet !== 'empty' && st.map[k]!.building === undefined && dist(k, t0) === 1,
      )!;
      st.map[spot]!.building = { type: 'ts', player: 1 };
      st.players[0]!.research.nav = 2; // 射程 2，保证有候选格
    });
    const near = findHex(s, { nearA: { player: 0, range: 2 }, nearB: { player: 1, range: 2 } });
    expect(near).toBeDefined();
    let next = applyAction(s, { type: 'build-mine', hex: near! }, { assumeLegal: true });
    expect(next.pending?.kind).toBe('charge');
    const offer = (next.pending as { kind: 'charge'; queue: { player: number; amount: number }[] }).queue[0]!;
    expect(offer.amount).toBeGreaterThan(1);
    const vpBefore = next.players[offer.player]!.vp;
    next = applyAction(next, { type: 'charge', amount: 1 }, { assumeLegal: true });
    // 1pw：vp 代价 0，充 1（II→III）
    expect(next.players[offer.player]!.vp).toBe(vpBefore);
    expect(next.players[offer.player]!.power.bowl2).toBe(1);
    expect(next.players[offer.player]!.power.bowl3).toBe(1);
  });

  it('盖亚计划和卫星只使用循环里的实体脑石，未标版本的历史记录保留旧支付', () => {
    const s = actionPhase(CONFIG_2P);
    s.currentPlayerIdx = 1;
    const p = s.players[1]!;
    p.research.gaia = 1;
    p.gaiaformers.available = 1;
    p.resources.qic = 10;
    p.power = { bowl1: 3, bowl2: 0, bowl3: 0, gaia: 0, brainstone: 'bowl3' };
    const gaia = (state: GameState) => enumerateActions(state, 1).find(a => a.type === 'start-gaia-project');
    expect(gaia(s)).toBeUndefined();
    const legacy = { ...s, config: { ...s.config, powerTokenRules: recordedGameConfig(CONFIG_2P).powerTokenRules! } };
    const historical = gaia(legacy)!;
    expect(applyAction(legacy, historical).players[1]!.power).toMatchObject({ gaia: 3, brainstone: 'gaia' });
    p.power.bowl1 = 5;
    const action = gaia(s)!;
    expect(applyAction(s, action).players[1]!.power).toMatchObject({ gaia: 5, brainstone: 'gaia' });
    p.power.brainstone = 'gaia';
    expect(gaia(s)).toBeUndefined();
    expect(federationSatelliteBudget(s, 1)).toBe(5);
    expect(federationSatelliteBudget(legacy, 1)).toBe(6);
    expect(() => applyAction(s, action)).toThrow();
  });

  it('盖亚计划优先移走低区普通豆，旧对局仍从 III 区支付', () => {
    for (const rules of ['standard', 'legacy'] as const) {
      const s = actionPhase({ ...CONFIG_2P, powerTokenRules: rules });
      const p = s.players[s.currentPlayerIdx]!;
      p.research.gaia = 1;
      p.gaiaformers.available = 1;
      p.resources.qic = 10;
      p.power = { bowl1: 4, bowl2: 4, bowl3: 4, gaia: 0, brainstone: 'none' };
      const action = enumerateActions(s, s.currentPlayerIdx).find(a => a.type === 'start-gaia-project')!;
      const after = applyAction(s, action).players[s.currentPlayerIdx]!.power;
      expect([after.bowl1, after.bowl2, after.bowl3, after.gaia]).toEqual(
        rules === 'standard' ? [0, 2, 4, 6] : [4, 2, 0, 6],
      );
    }
  });

  it('start-gaia-project powerFrom 覆盖', () => {
    let s = actionPhase(CONFIG_2P);
    const idx = s.currentPlayerIdx;
    s = rig(s, (st) => {
      const p = st.players[idx]!;
      p.research.gaia = 1;
      p.gaiaformers = { total: 1, available: 1, lost: 0, inGaia: 0 };
      p.power.bowl1 = 3;
      p.power.bowl2 = 3;
      p.power.bowl3 = 0;
    });
    // 任意 transdim：qic 补程保证可达
    s = rig(s, (st) => {
      st.players[idx]!.resources.qic = 10;
    });
    const transdim = (Object.keys(s.map) as HexKey[]).find((k) => s.map[k]!.planet === 'transdim')!;
    expect(transdim).toBeDefined();
    const next = applyAction(
      s,
      { type: 'start-gaia-project', hex: transdim, powerFrom: { area1: 3, area2: 3 } },
      { assumeLegal: true },
    );
    const pw = next.players[idx]!.power;
    expect(pw.bowl1).toBe(0);
    expect(pw.bowl2).toBe(0);
    expect(pw.gaia).toBe(6);
  });

  it('free-conversion times + brainstone 覆盖', () => {
    let s = actionPhase(CONFIG_2P);
    const before = s.players[1]!.resources.credits;
    s = rig(s, (st) => {
      const t = st.players[1]!;
      t.power.bowl1 = 0;
      t.power.bowl2 = 0;
      t.power.bowl3 = 0;
      t.power.brainstone = 'bowl3';
      st.currentPlayerIdx = 1;
    });
    const next = applyAction(
      s,
      { type: 'free-conversion', conversion: 'pw1-c', actor: 1, times: 3, brainstone: true },
      { assumeLegal: true },
    );
    const pw = next.players[1]!.power;
    expect(pw.brainstone).toBe('bowl1');
    expect(next.players[1]!.resources.credits).toBe(before + 3);
  });

  it('主行动后的免费行动归属 actor（不随回合推进错位）', () => {
    let s = actionPhase(CONFIG_2P);
    const idx = s.currentPlayerIdx;
    const other = (idx + 1) % 2;
    s = rig(s, (st) => {
      const p = st.players[idx]!;
      p.resources.knowledge = 8;
      p.power.bowl3 = 1;
    });
    const c0 = s.players[idx]!.resources.credits;
    const c1 = s.players[other]!.resources.credits;
    // research 主行动（回合推进）后再做 pw→c 兑换：应仍属 idx
    let next = applyAction(s, { type: 'research', track: 'eco' });
    expect(next.currentPlayerIdx).toBe(other);
    next = applyAction(next, { type: 'free-conversion', conversion: 'pw1-c', actor: idx }, { assumeLegal: true });
    expect(next.players[idx]!.resources.credits).toBe(c0 + 1);
    expect(next.players[other]!.resources.credits).toBe(c1);
  });
});

describe('失落星按放置时的射程和库存计费', () => {
  function position(lostFleet: boolean) {
    const s = actionPhase({ seed: 42, playerCount: 3, factions: ['terrans', 'taklons', 'ambas'], lostFleet });
    const p = s.players[0]!;
    p.research.nav = 4;
    p.resources = { ore: 10, credits: 10, knowledge: 4, qic: 0 };
    p.federationTokens = [{ id: 'fed2', flipped: false }, { id: 'fed2', flipped: false }];
    s.currentPlayerIdx = 0;
    s.board.techTilePositions = { nav: 'tech1', free1: 'tech2', terra: 'tech3', int: 'tech4',
      gaia: 'tech5', eco: 'tech6', sci: 'tech7', free2: 'tech8', free3: 'tech9' };
    const empty = { planet: 'empty' as const, sector: '1', deepSpace: false, federations: [] };
    s.map = {
      '0,0': { ...empty, planet: 'terra', building: { player: 0, type: 'lab' } },
      '4,0': { ...empty }, '5,0': { ...empty }, '6,0': { ...empty }, '7,0': { ...empty },
    };
    return s;
  }

  it('失落星连上己方联邦卫星时，失落星和新连通的建筑一并入邦', () => {
    const s = position(true);
    const empty = s.map['4,0']!;
    s.map['2,0'] = { ...empty, satelliteOf: 1, federations: [1, 0] };
    s.map['3,0'] = { ...empty };
    s.map['4,0'] = { ...empty, planet: 'terra', building: { player: 0, type: 'mine' } };
    const move: Action = { type: 'research', track: 'nav', hex: '3,0', flipToken: 'fed2' };
    const next = applyAction(s, move);
    expect(next.map['3,0']!.federations).toEqual([0]);
    expect(next.map['4,0']!.federations).toEqual([0]);
    expect(next.map['2,0']!.federations).toEqual([1, 0]);
    expect(finalCount(next, 0, 'structure-fed')).toBe(2);
    expect(next.players[0]!.federationTokens).toHaveLength(2);
    const foreign = structuredClone(s);
    foreign.map['2,0']!.federations = [1];
    expect(finalCount(applyAction(foreign, move), 0, 'structure-fed')).toBe(0);
    s.config.lostPlanetRules = 'legacy';
    expect(finalCount(applyAction(s, move), 0, 'structure-fed')).toBe(0);
  });

  it('射程片生效时七格只补 1 QIC，未标记的旧局照收 2 QIC', () => {
    const s = position(true);
    const p = s.players[0]!;
    p.techTiles.push('techlf2');
    p.resources.qic = 1;
    const move: Action = { type: 'research', track: 'nav', hex: '7,0', flipToken: 'fed2' };
    expect(applyAction(s, move).players[0]!.resources.qic).toBe(0);
    p.advTechTiles = [{ id: 'advtech2', covers: 'techlf2' }];
    expect(enumerateActions(s, 0)).not.toContainEqual(move);
    p.advTechTiles = [];
    s.config.lostPlanetRules = recordedGameConfig(CONFIG_2P).lostPlanetRules!;
    expect(enumerateActions(s, 0)).not.toContainEqual(move);
    p.resources.qic = 2;
    expect(applyAction(s, move).players[0]!.resources.qic).toBe(0);
  });

  it('拿船上射程片立即加程，改拿高级片覆盖它会立即失去加程', () => {
    const s = position(true);
    const p = s.players[0]!;
    const ship = s.board.ships.find(x => x.id === 'eclipse')!;
    ship.techTiles = ['techlf2'];
    p.shuttles = [{ ship: ship.id, slot: 0 }];
    s.pending = { kind: 'gain-tech-tile', player: 0, fromShips: true, thenCharge: [] };
    const take: Action = { type: 'gain-tech-tile', techTile: 'techlf2', ship: ship.id, research: 'nav', flipToken: 'fed2', lostPlanetHex: '5,0' };
    expect(applyAction(s, take).map['5,0']!.planet).toBe('lost');
    p.techTiles = ['techlf2', 'tech2'];
    s.board.advTechTiles[1] = 'advtech2';
    const cover: Action = { type: 'gain-tech-tile', techTile: null, advTechTile: 'advtech2',
      coverTechTile: 'techlf2', flipToken: 'fed2', researchFlipToken: 'fed2', research: 'nav', lostPlanetHex: '5,0' };
    expect(enumerateActions(s, 0)).not.toContainEqual(cover);
    expect(applyAction(s, { ...cover, coverTechTile: 'tech2' }).map['5,0']!.planet).toBe('lost');
    p.resources.qic = 1;
    const covered = applyAction(s, cover);
    expect(covered.players[0]!.resources.qic).toBe(0);
    expect(covered.players[0]!.federationTokens.every(token => token.flipped)).toBe(true);
  });

  it('伊塔盖亚换高级片后只列出该响应能结算的升轨', () => {
    const s = position(true);
    const p = s.players[0]!;
    p.faction = 'itars';
    p.techTiles = ['tech2'];
    p.power.gaia = 4;
    s.board.advTechTiles[1] = 'advtech2';
    s.pending = { kind: 'itars-gaia', player: 0 };
    const offers = enumerateActions(s, 0).filter(a => a.type === 'itars-gaia-tech' && a.advTechTile === 'advtech2');
    expect(offers.some(a => a.type === 'itars-gaia-tech' && a.research === 'nav')).toBe(false);
    const science = offers.find(a => a.type === 'itars-gaia-tech' && a.research === 'sci')!;
    expect(applyAction(s, science).players[0]!.research.sci).toBe(p.research.sci + 1);
  });

  it.each([false, true])('付清拿板费用后才能用剩余库存与科技片收入补程（LF=%s）', lostFleet => {
    const s = position(lostFleet);
    const p = s.players[0]!;
    p.resources.qic = lostFleet ? 3 : 4;
    p.shuttles = lostFleet ? [{ ship: 'rebellion', slot: 0 }] : [];
    const choice = (techTile: 'tech1' | 'tech2', lostPlanetHex: HexKey): Action => {
      const payload = { techTile, lostPlanetHex, track: 'nav' as const, flipToken: 'fed2' as const };
      return lostFleet ? { type: 'ship-action', action: 'ship-tech-tile', ship: 'rebellion', payload } :
        { type: 'qic-action', action: 'qic1', payload };
    };
    const legal = enumerateActions(s, 0);
    expect(legal).not.toContainEqual(choice('tech2', '5,0'));
    expect(legal).not.toContainEqual(choice('tech1', '7,0'));
    expect(applyAction(s, choice('tech2', '4,0')).players[0]!.resources.qic).toBe(0);
    expect(applyAction(s, choice('tech1', '6,0')).players[0]!.resources.qic).toBe(0);
  });

  it('格伦人拿科技片的 QIC 转矿，建成 QIC 学院的当手起可以支付补程', () => {
    const s = position(true);
    const p = s.players[0]!;
    p.faction = 'gleens';
    const upgrade: Action = { type: 'upgrade', hex: '0,0', to: 'ac2', techTile: 'tech1',
      research: 'nav', flipToken: 'fed2', lostPlanetHex: '6,0' };
    expect(enumerateActions(s, 0)).not.toContainEqual({ ...upgrade, to: 'ac1' });
    const next = applyAction(s, upgrade);
    expect(next.map['6,0']!.planet).toBe('lost');
    expect(next.players[0]!.resources.qic).toBe(0);
  });
});

describe('Lost Planet 不占卫星计数', () => {
  it('枚举与直接放置使用相同的空格限制及最小补程费用', () => {
    const s = actionPhase(CONFIG_2P);
    const seat = s.currentPlayerIdx;
    const p = s.players[seat]!;
    p.research.nav = 4;
    p.resources.knowledge = 4;
    p.resources.qic = 1;
    p.federationTokens = [{ id: 'fed2', flipped: false }];
    const empty = { planet: 'empty' as const, sector: '1', deepSpace: false, federations: [] };
    s.map = {
      '0,0': { ...empty, planet: 'terra', building: { player: seat, type: 'mine' } },
      '1,0': { ...empty, ship: 'eclipse' },
      '2,0': { ...empty, satelliteOf: seat },
      '4,0': { ...empty },
      '5,0': { ...empty },
      '6,0': { ...empty },
      '7,0': { ...empty },
    };
    const candidates = lostPlanetCandidates(s, seat);
    expect(candidates).toEqual([{ hex: '4,0', qic: 0 }, { hex: '5,0', qic: 1 }, { hex: '6,0', qic: 1 }]);
    const research = (hex: HexKey): Action => ({ type: 'research', track: 'nav', flipToken: 'fed2', hex });
    for (const { hex, qic } of candidates) {
      const next = applyAction(s, research(hex));
      expect(next.players[seat]!.resources.qic).toBe(1 - qic);
      expect(next.map[hex]!.planet).toBe('lost');
    }
    for (const hex of ['0,0', '1,0', '2,0', '7,0', '8,0'] as const) {
      expect(() => applyAction(s, research(hex), { assumeLegal: true })).toThrow(/Lost Planet/);
    }
    delete s.map['0,0']!.building;
    expect(lostPlanetCandidates(s, seat, Infinity)).toEqual([]);
  });

  it('nav L5 放 Lost Planet 后 satellites 不变', () => {
    let s = actionPhase(CONFIG_2P);
    const idx = s.currentPlayerIdx;
    s = rig(s, (st) => {
      const p = st.players[idx]!;
      p.research.nav = 4;
      p.resources.knowledge = 8;
      p.federationTokens.push({ id: 'fed2', flipped: false });
    });
    const legal = enumerateActions(s, idx).filter(
      (a): a is Extract<Action, { type: 'research' }> => a.type === 'research' && a.track === 'nav',
    );
    expect(legal.length).toBeGreaterThan(0);
    const satBefore = s.players[idx]!.satellites;
    const next = applyAction(s, legal[0]!);
    expect(next.players[idx]!.research.nav).toBe(5);
    expect(next.players[idx]!.satellites).toBe(satBefore);
  });
});

// ---------------------------------------------------------------------------
// Lost Fleet 对拍（lf-fixture-1/2）驱动的回归
// ---------------------------------------------------------------------------

const CONFIG_LF: GameConfig = {
  playerCount: 4,
  seed: 42,
  factions: ['tinkeroids', 'moweyds', 'baltaks', 'taklons'],
  lostFleet: true,
};

/** 在飞船上直接放穿梭机（绕过探索流程）。 */
function rigShuttleLf(state: GameState, ship: 'twilight' | 'rebellion' | 'tfmars' | 'eclipse', idx: number): void {
  const s = state.board.ships.find((x) => x.id === ship)!;
  const slot = s.shuttleSlots.indexOf(null);
  s.shuttleSlots[slot] = idx;
  state.players[idx]!.shuttles.push({ ship, slot });
  if (!state.players[idx]!.exploredShips.includes(ship)) {
    state.players[idx]!.exploredShips.push(ship);
  }
}

describe('LF：booster5 射程 +3 可用于探索飞船', () => {
  it('special-action booster5 payload.ship 触发探索（参考 qicForExplorationDistance 用 temporaryRange）', () => {
    let s = actionPhase(CONFIG_LF);
    const idx = s.currentPlayerIdx;
    const ship = s.board.ships.find((x) => x.id === 'twilight')!;
    s = rig(s, (st) => {
      st.pending = null; // 清掉 Tinkeroids 的 tinkering 待决
      const p = st.players[idx]!;
      p.booster = 'booster5';
      p.resources.qic = 0;
      // 在 Twilight 附近 3 格放一矿，使 range+3 可达（基础射程 1 + 3 = 4）
      const near = (Object.keys(st.map) as HexKey[]).find(
        (k) => st.map[k]!.building === undefined && st.map[k]!.planet !== 'empty' && dist(k, ship.hex) <= 3,
      )!;
      st.map[near]!.building = { type: 'mine', player: idx };
    });
    const legal = enumerateActions(s, idx).filter(
      (a): a is Extract<Action, { type: 'special-action' }> =>
        a.type === 'special-action' && a.action === 'booster5' && a.payload?.ship === 'twilight',
    );
    expect(legal.length).toBeGreaterThan(0);
    const next = applyAction(s, legal[0]!);
    expect(next.players[idx]!.shuttles.some((x) => x.ship === 'twilight')).toBe(true);
  });
});

describe('LF：船上科技板 count 模型（每名玩家可拿 1 份）', () => {
  it('同一艘船的科技板可被两名玩家先后拿走（参考 spaceshipTechs count=人数）', () => {
    let s = actionPhase(CONFIG_LF);
    s = rig(s, (st) => {
      st.pending = null;
      rigShuttleLf(st, 'rebellion', 0);
      rigShuttleLf(st, 'rebellion', 1);
      st.players[0]!.resources.qic = 3;
      st.players[1]!.resources.ore = 15;
      st.players[1]!.resources.credits = 30;
      const ship = st.board.ships.find((x) => x.id === 'rebellion')!;
      ship.techTiles = ['techlf2'];
      // 玩家 1 放一个 lab 供升级拿板用
      const labHex = (Object.keys(st.map) as HexKey[]).find(
        (k) => st.map[k]!.building === undefined && st.map[k]!.planet !== 'empty',
      )!;
      st.map[labHex]!.building = { type: 'lab', player: 1 };
    });
    // 玩家 0 拿板（ship-action ship-tech-tile payload.ship=rebellion）
    const a0: Action = {
      type: 'ship-action',
      action: 'ship-tech-tile',
      ship: 'rebellion',
      payload: { techTile: 'techlf2', ship: 'rebellion' },
    };
    let next = applyAction(s, a0, { assumeLegal: true });
    expect(next.players[0]!.techTiles).toContain('techlf2');
    const ship = next.board.ships.find((x) => x.id === 'rebellion')!;
    expect(ship.techTiles).toEqual(['techlf2']); // 板仍留船上
    expect(ship.techTileClaims).toEqual([0]);
    // 玩家 1（回合已推进到 1）经升级拿板上同一块（板留船上，可被多名玩家先后拿取）
    const labHex = (Object.keys(next.map) as HexKey[]).find(
      (k) => next.map[k]!.building?.type === 'lab' && next.map[k]!.building.player === 1,
    )!;
    const a1: Action = { type: 'upgrade', hex: labHex, to: 'ac1', techTile: 'techlf2', ship: 'rebellion' };
    const next2 = applyAction(next, a1, { assumeLegal: true });
    expect(next2.players[1]!.techTiles).toContain('techlf2');
    expect(next2.board.ships.find((x) => x.id === 'rebellion')!.techTileClaims).toEqual([0, 1]);
  });
});

describe('LF：Twilight 免费升 ts→lab 与正常升级一样拿科技板', () => {
  it('ship-upgrade-ts-lab 的 payload 科技链生效（参考 placeBuilding 的 ChooseTechTile 流程）', () => {
    let s = actionPhase(CONFIG_LF);
    let tsHex!: HexKey;
    s = rig(s, (st) => {
      st.pending = null;
      rigShuttleLf(st, 'twilight', 0);
      st.players[0]!.power.bowl3 = 3;
      st.players[0]!.resources.ore = 4;
      tsHex = (Object.keys(st.map) as HexKey[]).find(
        (k) => st.map[k]!.building === undefined && st.map[k]!.planet !== 'empty',
      )!;
      st.map[tsHex]!.building = { type: 'ts', player: 0 };
    });
    const a: Action = {
      type: 'ship-action',
      action: 'ship-upgrade-ts-lab',
      ship: 'twilight',
      payload: { hex: tsHex, techTile: s.board.techTilePositions.sci },
    };
    const next = applyAction(s, a, { assumeLegal: true });
    expect(next.map[tsHex]!.building?.type).toBe('lab');
    expect(next.players[0]!.techTiles).toContain(s.board.techTilePositions.sci);
  });
});

describe('LF：新建筑并入邻近联邦', () => {
  it('建矿落在己联邦相邻格时该矿登记进联邦（参考 addBuildingToNearbyFederation）', () => {
    let s = actionPhase(CONFIG_LF);
    let h2!: HexKey;
    s = rig(s, (st) => {
      st.pending = null;
      // 手术构造三连格（直接改星球类型）：h0/h1 放矿组联邦，h2 建矿
      const anyPlanets = (Object.keys(st.map) as HexKey[]).filter((k) => st.map[k]!.building === undefined);
      const h0 = anyPlanets.find((k) => anyPlanets.filter((k2) => k2 !== k && dist(k, k2) <= 1).length >= 2)!;
      const pair = anyPlanets.filter((k) => k !== h0 && dist(k, h0) <= 1);
      const h1 = pair[0]!;
      const h3 = pair[1]!;
      for (const k of [h0, h1, h3] as HexKey[]) {
        st.map[k]!.planet = 'terra';
      }
      st.map[h0]!.building = { type: 'mine', player: 0 };
      st.map[h1]!.building = { type: 'mine', player: 0 };
      st.map[h0]!.federations = [0];
      st.map[h1]!.federations = [0];
      st.players[0]!.resources.ore = 15;
      st.players[0]!.resources.credits = 30;
      h2 = h3!;
    });
    const next = applyAction(s, { type: 'build-mine', hex: h2 }, { assumeLegal: true });
    expect(next.map[h2]!.federations).toContain(0);
  });

  it('联邦卫星邻接星球上建矿同样并入，且终局 structure-fed 计入新矿', () => {
    let s = actionPhase(CONFIG_LF);
    let sat!: HexKey;
    let target!: HexKey;
    let h0!: HexKey;
    let h1!: HexKey;
    s = rig(s, (st) => {
      st.pending = null;
      const anyPlanets = (Object.keys(st.map) as HexKey[]).filter((k) => st.map[k]!.building === undefined);
      const a = anyPlanets.find((k) => anyPlanets.filter((k2) => k2 !== k && dist(k, k2) <= 1).length >= 1)!;
      const b = anyPlanets.find((k) => k !== a && dist(k, a) <= 1)!;
      for (const k of [a, b] as HexKey[]) {
        st.map[k]!.planet = 'terra';
      }
      st.map[a]!.building = { type: 'ts', player: 0 };
      st.map[b]!.building = { type: 'ts', player: 0 };
      st.map[a]!.federations = [0];
      st.map[b]!.federations = [0];
      // 卫星格：b 的 empty 邻格（登记 federations + satelliteOf，模拟组联邦时的卫星）
      const satKey = mapNeighbors(st.map, b).find(
        (k) => st.map[k]!.planet === 'empty' && st.map[k]!.building === undefined && st.map[k]!.ship === undefined,
      )!;
      st.map[satKey]!.federations = [0];
      st.map[satKey]!.satelliteOf = 0;
      // 目标星球：卫星格的邻格（不邻 a/b，保持"经卫星挨着"）
      const t = mapNeighbors(st.map, satKey).find(
        (k) => k !== b && st.map[k]!.planet !== 'empty' && st.map[k]!.building === undefined && dist(k, a) > 1 && dist(k, b) > 1,
      )!;
      st.map[t]!.planet = 'terra';
      st.players[0]!.resources.ore = 15;
      st.players[0]!.resources.credits = 30;
      h0 = a;
      h1 = b;
      sat = satKey;
      target = t;
    });
    const next = applyAction(s, { type: 'build-mine', hex: target }, { assumeLegal: true });
    // 新矿并入联邦（卫星邻格同样触发 addBuildingToNearbyFederation）
    expect(next.map[target]!.federations).toContain(0);
    // 终局「联邦内建筑最多」：h0/h1/新矿 = 3（卫星格非建筑不计）
    expect(finalCount(next, 0, 'structure-fed')).toBe(3);
    void h0;
    void h1;
    void sat;
  });
});

describe('LF：终局资源结算（burn → III 区换 credits → qic 换 ore）', () => {
  it('finalScoring 后 III 区清空、credits 按 spendablePower 增加（上限 30）、qic 归零', () => {
    let s = actionPhase(CONFIG_LF);
    const idx = 0;
    const bowl1Before = s.players[idx]!.power.bowl1;
    s = rig(s, (st) => {
      st.pending = null;
      const p = st.players[idx]!;
      p.power.bowl2 = 4;
      p.power.bowl3 = 5;
      p.resources.qic = 3;
      p.resources.credits = 28;
      p.resources.ore = 2;
      st.round = 6;
      st.passedPlayers = [1, 2, 3];
      st.currentPlayerIdx = idx;
    });
    const next = applyAction(s, { type: 'pass', booster: null });
    expect(next.phase).toBe('game-over');
    const p = next.players[idx]!;
    // burn 2（II 区 4 → III +2）：bowl3 5→7；III 区 7 → credits（28+7=35 → 上限 30）
    expect(p.power.bowl2).toBe(0);
    expect(p.power.bowl3).toBe(0);
    expect(p.power.bowl1).toBe(bowl1Before + 7); // 回流的 7 个 token
    expect(p.resources.credits).toBe(30);
    expect(p.resources.qic).toBe(0);
    expect(p.resources.ore).toBe(2 + 3);
  });
});

describe('LF：ship-terraform-step 走参考 spaceship 建矿路径（shipCreditBuild）', () => {
  /** 己方矿邻格（无建筑/飞船），改造成指定星球类型。 */
  function rigNeighborPlanet(st: GameState, idx: number, planet: 'gaia' | 'proto' | 'asteroid'): HexKey {
    const colony = (Object.keys(st.map) as HexKey[]).find((k) => st.map[k]!.building?.player === idx)!;
    const near = (Object.keys(st.map) as HexKey[]).find(
      (k) =>
        st.map[k]!.building === undefined &&
        st.map[k]!.ship === undefined &&
        st.map[k]!.gaiaformerOf === undefined &&
        dist(k, colony) <= 1,
    )!;
    st.map[near]!.planet = planet;
    return near;
  }

  function rigTfmars(st: GameState, idx: number): void {
    st.pending = null;
    rigShuttleLf(st, 'tfmars', idx);
    const p = st.players[idx]!;
    p.resources = { ore: 12, credits: 12, knowledge: 0, qic: 0 };
    // 回合板换成与研究无关的，避免建矿 vp 干扰断言。
    st.board.roundScoring = ['score2', 'score2', 'score2', 'score2', 'score2', 'score2'];
  }

  it('Gaia 星球建矿不收居住费（qic=0 也可建；对比普通建矿收 1q）', () => {
    let s = actionPhase(CONFIG_LF);
    const idx = s.currentPlayerIdx;
    let gaiaHex!: HexKey;
    s = rig(s, (st) => {
      rigTfmars(st, idx);
      gaiaHex = rigNeighborPlanet(st, idx, 'gaia');
    });
    // 枚举应包含该 Gaia 目标（qic=0 也负担得起：无居住费、无补程）。
    const acts = enumerateActions(s, idx).filter(
      (a): a is Extract<Action, { type: 'ship-action' }> =>
        a.type === 'ship-action' && a.action === 'ship-terraform-step' && a.payload?.hex === gaiaHex,
    );
    expect(acts).toHaveLength(1);
    const next = applyAction(s, acts[0]!);
    const p = next.players[idx]!;
    expect(next.map[gaiaHex]!.building?.type).toBe('mine');
    expect(p.resources.qic).toBe(0); // 未收 1q 居住费
    expect(p.resources.ore).toBe(12 - 1); // 仅矿费 1o
    expect(p.resources.credits).toBe(12 - 3 - 2); // 船费 3c + 矿费 2c

    // 对照：同一局面普通 build-mine 仍收 1q（qic=0 不在枚举内）。
    const normalMines = enumerateActions(s, idx).filter(
      (a) => a.type === 'build-mine' && a.hex === gaiaHex,
    );
    expect(normalMines).toHaveLength(0);
  });

  it('proto 星球建矿不得 +6vp（普通建矿仍得）', () => {
    let s = actionPhase(CONFIG_LF);
    const idx = s.currentPlayerIdx;
    let protoHex!: HexKey;
    s = rig(s, (st) => {
      rigTfmars(st, idx);
      protoHex = rigNeighborPlanet(st, idx, 'proto');
    });
    const vpBefore = s.players[idx]!.vp;
    const act = enumerateActions(s, idx).find(
      (a): a is Extract<Action, { type: 'ship-action' }> =>
        a.type === 'ship-action' && a.action === 'ship-terraform-step' && a.payload?.hex === protoHex,
    );
    expect(act).toBeDefined();
    // proto 3 步 terraform，1 免费步 → 付 2 步 ×3o = 6o + 矿费 1o+2c。
    const next = applyAction(s, act!);
    const p = next.players[idx]!;
    expect(next.map[protoHex]!.building?.type).toBe('mine');
    expect(p.resources.ore).toBe(12 - 6 - 1);
    expect(p.vp).toBe(vpBefore); // 不得 proto +6vp

    // 对照：普通 build-mine 在 proto 上 +6vp（资源与 3 步费用备足）。
    let s2 = rig(s, (st) => {
      st.players[idx]!.resources = { ore: 20, credits: 12, knowledge: 0, qic: 0 };
    });
    s2 = applyAction(s2, { type: 'build-mine', hex: protoHex });
    expect(s2.players[idx]!.vp).toBe(vpBefore + 6);
  });

  it('asteroid 不可作为目标（即使有可用 gaiaformer）', () => {
    let s = actionPhase(CONFIG_LF);
    const idx = s.currentPlayerIdx;
    let astHex!: HexKey;
    s = rig(s, (st) => {
      rigTfmars(st, idx);
      astHex = rigNeighborPlanet(st, idx, 'asteroid');
      st.players[idx]!.gaiaformers = { total: 1, available: 1, lost: 0, inGaia: 0 };
    });
    const acts = enumerateActions(s, idx).filter(
      (a) => a.type === 'ship-action' && a.action === 'ship-terraform-step' && a.payload?.hex === astHex,
    );
    expect(acts).toHaveLength(0);
  });
});
