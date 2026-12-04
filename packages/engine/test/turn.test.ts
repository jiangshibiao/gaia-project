/**
 * 回合/轮次推进与终局锚点：首 pass 先手、pass 顺序推进、全员 pass 进下一轮、
 * 第 1 轮收入结算、盖亚阶段（转化 + gaia 区移动）、round 6 全员 pass 终局计分。
 */
import { describe, expect, it } from 'vitest';
import {
  ADV_TECH_TILES,
  applyAction,
  BOOSTERS,
  cashOutVp,
  countUnits,
  enumerateActions,
  FACTIONS,
  FINAL_RANK_VP,
  FINAL_SCORING,
  finalCount,
  finalCounts,
  finalResourceVp,
  RESEARCH_TRACKS,
  roundPassVp,
  type Action,
  type FinalCondition,
  type GameConfig,
  type GameState,
  type HexKey,
  type ResourceGain,
} from '../src/index.js';
import { actionPhase, completeSetup, legalOf } from './helpers.js';
import { newGame } from '../src/index.js';

const CONFIG_2P: GameConfig = { playerCount: 2, seed: 42, factions: ['terrans', 'lantids'], lostFleet: true };
const CONFIG_4P: GameConfig = {
  playerCount: 4,
  seed: 42,
  factions: ['terrans', 'taklons', 'nevlas', 'itars'],
  lostFleet: true,
};

function passAction(state: GameState): Action {
  const a = legalOf(state).find((x) => x.type === 'pass');
  if (a === undefined) {
    throw new Error('无 pass 行动');
  }
  return a;
}

describe('pass 与回合推进', () => {
  it('首个 pass 者设为 firstPlayer；pass 后顺移跳过已 pass 玩家', () => {
    let state = actionPhase(CONFIG_4P);
    state = structuredClone(state);
    state.firstPlayer = 3; // 手术：区分"初始值"与"首 pass 者赋值"
    state = applyAction(state, passAction(state)); // p0 pass
    expect(state.firstPlayer).toBe(0);
    expect(state.passedPlayers).toEqual([0]);
    expect(state.currentPlayerIdx).toBe(1);
    state = applyAction(state, passAction(state)); // p1 pass
    expect(state.currentPlayerIdx).toBe(2);
    expect(state.firstPlayer).toBe(0); // 不再变更
  });

  it('全员 pass → 整理 → round++ → currentPlayer=firstPlayer', () => {
    let state = actionPhase(CONFIG_2P);
    state = applyAction(state, passAction(state)); // p0
    state = applyAction(state, passAction(state)); // p1 → 进入第 2 轮
    expect(state.round).toBe(2);
    expect(state.passedPlayers).toEqual([]);
    expect(state.currentPlayerIdx).toBe(state.firstPlayer);
    expect(state.lastEvents).toContain('round-1-end');
    expect(state.lastEvents).toContain('round-2-start');
  });

  it('末轮结算估价与逐人 Pass 同分，支持并列、中立位及只收一次的 Pass 奖励', () => {
    const state = actionPhase(CONFIG_2P);
    state.round = 6;
    state.board.finalScoring = ['structure', 'gaia'];
    state.players[0]!.booster = 'booster6';
    state.players[0]!.techTiles = ['tech1'];
    state.players[0]!.advTechTiles = [{ id: 'advtech7', covers: 'tech1' }];
    state.players[0]!.research.terra = 4;
    const before = structuredClone(state);
    // 两个玩家都只有两矿，在中立位之后平分第二和第三名 (12+6)/2。
    const expected = state.players.map((_, i) => cashOutVp(state, i));
    expect(expected[0]).toBe(state.players[0]!.vp + 2 + 1 + 9 + 8 + finalResourceVp(state.players[0]!));
    expect(state).toEqual(before);
    const passed = applyAction(state, { type: 'pass', booster: null });
    expect(passed.players[0]!.vp).toBe(state.players[0]!.vp + 3);
    expect(cashOutVp(passed, 0)).toBe(expected[0]);
    const over = applyAction(passed, { type: 'pass', booster: null });
    expect(over.phase).toBe('game-over');
    expect(over.players.map(p => p.vp)).toEqual(expected);
    expect(over.players.map((_, i) => cashOutVp(over, i))).toEqual(expected);
  });

  it('第 6 轮 pass 的 booster 必须为 null', () => {
    let state = actionPhase(CONFIG_2P);
    state = structuredClone(state);
    state.round = 6;
    const passes = legalOf(state).filter((a) => a.type === 'pass');
    expect(passes).toEqual([{ type: 'pass', booster: null }]);
    state = applyAction(state, passes[0]!);
    expect(state.players[0]!.booster).toBeNull();
  });

  it('pass 还旧 booster 拿新 booster；passVp 按场上矿数结算', () => {
    const state0 = actionPhase(CONFIG_2P);
    // 手术：让玩家 0 拿 booster6（pass 时每矿 +1vp）
    const state = structuredClone(state0);
    const old = state.players[0]!.booster!;
    state.board.boosters.push(old);
    state.players[0]!.booster = 'booster6';
    const mines = 8 - state.players[0]!.buildings.mine;
    const vpBefore = state.players[0]!.vp;
    const supplyBefore = state.board.boosters.length;
    const take = state.board.boosters[0]!;
    const next = applyAction(state, { type: 'pass', booster: take });
    expect(next.players[0]!.vp).toBe(vpBefore + mines);
    expect(next.players[0]!.booster).toBe(take);
    expect(next.board.boosters).toContain('booster6'); // 旧的已还回
    expect(next.board.boosters).not.toContain(take);
    expect(next.board.boosters.length).toBe(supplyBefore); // 拿 1 还 1
  });
});

describe('收入与盖亚阶段', () => {
  it('setup 完成时结算第 1 轮收入（base + 建筑轨 + 研究轨 + 助推器）', () => {
    // 在最后一个 choose-booster 前捕获双方资源
    let s = newGame(CONFIG_2P);
    let before: GameState | null = null;
    s = completeSetup(s, (legal, cur) => {
      if (cur.setupStage === 'boosters' && cur.setupQueue.length === 1) {
        before = cur;
      }
      return legal[0]!;
    });
    expect(before).not.toBeNull();
    const pre = before as unknown as GameState;
    for (let idx = 0; idx < 2; idx++) {
      const preP = pre.players[idx]!;
      const postP = s.players[idx]!;
      // 测试侧独立复算收入
      const def = FACTIONS[postP.faction];
      const gains: ResourceGain[] = [def.baseIncome];
      const revealed = 8 - preP.buildings.mine;
      for (let i = 0; i < revealed; i++) {
        const g = def.incomeTrack.mine[i];
        if (g != null) {
          gains.push(g);
        }
      }
      for (const t of ['eco', 'sci'] as const) {
        const lvl = preP.research[t];
        if (lvl > 0) {
          const inc = RESEARCH_TRACKS[t].levels[lvl - 1]?.income;
          if (inc !== undefined) {
            gains.push(inc);
          }
        }
      }
      gains.push(BOOSTERS[postP.booster!].income);
      const exp = { ...preP.resources };
      for (const g of gains) {
        exp.ore = Math.min(15, exp.ore + (g.ore ?? 0));
        exp.credits = Math.min(30, exp.credits + (g.credits ?? 0));
        exp.knowledge = Math.min(15, exp.knowledge + (g.knowledge ?? 0));
        exp.qic += g.qic ?? 0;
      }
      expect(postP.resources).toEqual(exp);
    }
  });

  it('盖亚阶段：盖亚计划转化（transdim→gaia、gaiaformer 留置）；gaia 区 power 移动（terrans→II 区）', () => {
    const state0 = actionPhase(CONFIG_2P);
    const transdim = Object.keys(state0.map).find((k) => state0.map[k as `${number},${number}`]!.planet === 'transdim') as `${number},${number}`;
    const state = structuredClone(state0);
    state.gaiaProjectsInProgress.push({ player: 0, hex: transdim });
    state.players[0]!.power.gaia = 2; // terrans → II 区
    state.players[1]!.power.gaia = 1; // lantids → I 区
    // 固定助推器供应，避免第 2 轮收入的 power 项干扰断言
    state.board.boosters = ['booster1', 'booster1'];
    const b0 = { ...state.players[0]!.power };
    const b1 = { ...state.players[1]!.power };
    let next = applyAction(state, passAction(state));
    next = applyAction(next, passAction(next)); // 全员 pass → 第 2 轮
    expect(next.round).toBe(2);
    expect(next.map[transdim]!.planet).toBe('gaia');
    expect(next.map[transdim]!.gaiaformerOf).toBe(0);
    expect(next.gaiaProjectsInProgress).toEqual([]);
    expect(next.players[0]!.power.gaia).toBe(0);
    expect(next.players[0]!.power.bowl2).toBe(b0.bowl2 + 2);
    expect(next.players[1]!.power.gaia).toBe(0);
    // lantids gaia 区 1 → I 区；另 LF 基本收入 +1t（第 2 轮收入）也入 I 区
    expect(next.players[1]!.power.bowl1).toBe(b1.bowl1 + 2);
  });
});

describe('终局计分', () => {
  it('round 6 全员 pass → game-over；终局板排名 + 研究轨 + 资源 vp', () => {
    const state0 = actionPhase(CONFIG_2P);
    // 手术：round 6、只剩玩家 0 未 pass、终局板固定、玩家 0 多一个建筑
    const state = structuredClone(state0);
    state.round = 6;
    state.passedPlayers = [1];
    state.currentPlayerIdx = 0;
    state.board.finalScoring = ['structure', 'satellite'];
    // 把玩家 0 的 booster 换成无 passVp 的，简化 vp 预期
    state.board.boosters.push(state.players[0]!.booster!);
    state.players[0]!.booster = 'booster1';
    const extraHex = (Object.keys(state.map) as `${number},${number}`[]).find(
      (k) => state.map[k]!.building === undefined,
    )!;
    state.map[extraHex]!.building = { type: 'mine', player: 0 };

    const p0Before = state.players[0]!;
    const p1Before = state.players[1]!;
    const structures0 = 8 - p0Before.buildings.mine + 1; // 含手术多放的 1 个
    const structures1 = 8 - p1Before.buildings.mine;
    // structure：中立 11 第一；p0 第二 12vp；p1 第三 6vp
    expect(structures0).toBeGreaterThan(structures1);
    // satellite：双方 0 → count 0 不得分
    const researchVp = (p: typeof p0Before): number =>
      Object.values(p.research).reduce((s, l) => s + (l >= 3 ? (l - 2) * 4 : 0), 0);
    // 终局资源结算后的资源 vp（burn → III 区换 credits → qic 换 ore，参照 score.ts）
    const resourceVp = (p: typeof p0Before): number => finalResourceVp(p);
    // pass 本身的 passVp（若旧 booster 带 passVp，按场上矿数等结算）
    const passVp = (p: typeof p0Before): number => {
      const def = p.booster !== null ? BOOSTERS[p.booster] : null;
      if (def?.passVp === undefined) {
        return 0;
      }
      if (def.passVp.per === 'mine') {
        return (8 - p.buildings.mine + 1) * def.passVp.vp; // 含手术多放的 1 个
      }
      throw new Error(`测试未覆盖的 passVp 单位: ${def.passVp.per}`);
    };
    const exp0 = p0Before.vp + passVp(p0Before) + 12 + researchVp(p0Before) + resourceVp(p0Before);
    const exp1 = p1Before.vp + 6 + researchVp(p1Before) + resourceVp(p1Before);

    const next = applyAction(state, { type: 'pass', booster: null });
    expect(next.phase).toBe('game-over');
    expect(next.players[0]!.vp).toBe(exp0);
    expect(next.players[1]!.vp).toBe(exp1);
    expect(next.winner).toEqual(next.players[0]!.vp >= next.players[1]!.vp ? [0] : [1]);
    expect(next.lastEvents).toContain('game-over');
  });

  it('终局资源函数覆盖 II 区、脑石、Nevlas 与上限，且不修改输入', () => {
    const state = actionPhase(CONFIG_4P);
    const ordinary = state.players[0]!;
    ordinary.resources = { ore: 0, credits: 0, knowledge: 2, qic: 0 };
    ordinary.power = { ...ordinary.power, bowl1: 0, bowl2: 2, bowl3: 0, brainstone: 'none' };
    expect(finalResourceVp(ordinary)).toBe(1);

    const nevlas = state.players[2]!;
    nevlas.buildings.pi = 0;
    nevlas.resources = { ore: 14, credits: 28, knowledge: 0, qic: 3 };
    nevlas.power = { ...nevlas.power, bowl1: 0, bowl2: 1, bowl3: 2, brainstone: 'bowl2' };
    const before = structuredClone(nevlas);
    expect(finalResourceVp(nevlas)).toBe(15);
    expect(nevlas).toEqual(before);
  });
});

describe('setupTurnHold（setup 阶段确认闸）', () => {
  const setupLegal = (s: GameState): Action[] =>
    enumerateActions(s, s.turnHold ?? s.setupQueue[0] ?? s.currentPlayerIdx);

  it('开启后每步 setup 放置须 confirm-turn 才放行下一位，枚举与 actorOf 一致且可逐字节重放', () => {
    const cfg: GameConfig = { ...CONFIG_2P, seed: 2, turnOrder: [0, 1], setupTurnHold: true };
    let s = newGame(cfg);
    const m0 = setupLegal(s).find((a) => a.type === 'place-initial-mine')!;
    s = applyAction(s, m0);
    expect(s.phase).toBe('setup');
    expect(s.turnHold).toBe(0);
    // 持闸玩家仅可 confirm-turn；下一位 setup 玩家枚举为空（实时由 server actorOf 拦截非持闸提交）
    expect(setupLegal(s)).toEqual([{ type: 'confirm-turn' }]);
    expect(enumerateActions(s, 1)).toEqual([]);
    const m1 = applyAction(s, { type: 'confirm-turn' });
    expect(m1.turnHold).toBeNull();
    // 确认后下一位正常获得 setup 行动，未被 settleSetupSkips 误跳过
    expect(m1.setupQueue[0]).toBe(1);
    expect(setupLegal(m1).some((a) => a.type === 'place-initial-mine')).toBe(true);

    // 逐步重放整个 setup：每个 setup 子步都停闸，最后一步进入第 1 轮时不残留 turnHold
    let cur = newGame(cfg);
    const log: Action[] = [];
    let setupHolds = 0;
    for (let guard = 0; guard < 30 && cur.phase === 'setup'; guard++) {
      if (cur.turnHold !== null) {
        setupHolds++;
        cur = applyAction(cur, { type: 'confirm-turn' });
        log.push({ type: 'confirm-turn' });
      } else {
        const a = setupLegal(cur)[0]!;
        cur = applyAction(cur, a);
        log.push(a);
      }
    }
    expect(cur.phase).toBe('action');
    expect(cur.turnHold).toBeNull();
    expect(setupHolds).toBeGreaterThanOrEqual(3); // 2p 至少 3 次矿 + 2 次助推器中的 setup 内步骤
    let replay = newGame(cfg);
    for (const a of log) replay = applyAction(replay, a);
    expect(replay).toEqual(cur);
  });

  it('缺省关闭：setup 放置直接推进给下一位（保持旧记录与 bench 口径）', () => {
    let s = newGame({ ...CONFIG_2P, seed: 2, turnOrder: [0, 1] });
    s = applyAction(s, setupLegal(s).find((a) => a.type === 'place-initial-mine')!);
    expect(s.turnHold).toBeNull();
    expect(s.setupQueue[0]).toBe(1);
    expect(setupLegal(s).some((a) => a.type === 'place-initial-mine')).toBe(true);
  });
});

describe('finalCounts 单次扫图批量终局计数', () => {
  const ALL_CONDITIONS = [...new Set(Object.values(FINAL_SCORING).map(d => d.condition))] as FinalCondition[];

  it('与逐座 finalCount 在全部终局条件下逐值一致（含兰提达附加矿、Lost Planet、PI-学院距离），原地修改后无陈旧缓存', () => {
    const state = newGame({ ...CONFIG_4P, factions: ['lantids', 'taklons', 'nevlas', 'itars'] });
    state.phase = 'action';
    state.round = 4;
    state.setupStage = null;
    state.setupQueue = [];
    const keys = (Object.keys(state.map) as HexKey[]).filter(k => state.map[k]!.ship === undefined && state.map[k]!.sector !== 'interspace');

    const assertAllMatch = () => {
      const batch = finalCounts(state, ALL_CONDITIONS);
      for (let seat = 0; seat < 4; seat++) {
        for (let c = 0; c < ALL_CONDITIONS.length; c++) {
          expect(batch[seat]![c], `seat=${seat} cond=${ALL_CONDITIONS[c]}`).toBe(finalCount(state, seat as 0 | 1 | 2 | 3, ALL_CONDITIONS[c]!));
        }
      }
    };
    assertAllMatch();

    // 手术构造：PI + 两座学院距离、深空建筑、兰提达附加矿（对手建筑主与附加矿主双方计数）、Lost Planet、联邦标记
    const [h0, h1, h2, h3, h4] = keys;
    state.map[h0!]!.building = { type: 'pi', player: 1 };
    state.map[h1!]!.building = { type: 'ac1', player: 1 };
    state.map[h2!]!.building = { type: 'ac2', player: 1 };
    const deep = keys.find(k => state.map[k]!.deepSpace)!;
    state.map[deep]!.building = { type: 'mine', player: 2 };
    state.map[h3!]!.building = { type: 'ts', player: 1 };
    state.map[h3!]!.additionalMine = 0; // 兰提达在座 1 TS 上放附加矿
    state.map[h3!]!.federations = [0, 1];
    state.map[h4!]!.planet = 'lost';
    state.map[h4!]!.satelliteOf = 3;
    state.players[3]!.lostPlanetPlaced = true;
    state.players[0]!.artifacts.push({ id: 'art-asteroid' } as never);
    assertAllMatch();
    expect(finalCounts(state, ['structure'])[0]![0]).toBe(finalCount(state, 0, 'structure'));
    expect(finalCounts(state, ['structure'])[1]![0]).toBe(finalCount(state, 1, 'structure'));

    // 同一 state 原地再改：扇区/距离/计数必须立即反映新状态
    state.map[h2!]!.building = { type: 'mine', player: 0 };
    delete state.map[h3!]!.additionalMine;
    assertAllMatch();
  });

  it('roundPassVp 多片单遍扫描与逐项 countUnits 求和逐值一致（含附加矿、失落星、圣器矿、深空与盖亚星）', () => {
    const state = actionPhase({ playerCount: 4, seed: 42, factions: ['lantids', 'terrans', 'xenos', 'itars'], lostFleet: true });
    for (const cell of Object.values(state.map)) {
      delete cell.building;
      delete cell.additionalMine;
    }
    const keys = Object.keys(state.map) as HexKey[];
    const put = (pred: (k: HexKey) => boolean, patch: Partial<GameState['map'][HexKey]>) => {
      const k = keys.find(pred)!;
      state.map[k] = { ...state.map[k]!, ...patch };
    };
    put(k => !state.map[k]!.deepSpace, { planet: 'terra', building: { type: 'mine', player: 0 } });
    put(k => state.map[k]!.building === undefined && !state.map[k]!.deepSpace, { planet: 'terra', building: { type: 'mine', player: 0 } });
    put(k => state.map[k]!.building === undefined && !state.map[k]!.deepSpace, { planet: 'desert', building: { type: 'ts', player: 1 }, additionalMine: 0 });
    put(k => state.map[k]!.building === undefined && !state.map[k]!.deepSpace, { planet: 'swamp', building: { type: 'ts', player: 0 } });
    put(k => state.map[k]!.building === undefined && !state.map[k]!.deepSpace, { planet: 'oxide', building: { type: 'lab', player: 0 } });
    put(k => state.map[k]!.building === undefined && !state.map[k]!.deepSpace, { planet: 'ice', building: { type: 'pi', player: 0 } });
    put(k => state.map[k]!.building === undefined && !state.map[k]!.deepSpace, { planet: 'titanium', building: { type: 'ac1', player: 0 } });
    put(k => state.map[k]!.building === undefined && !state.map[k]!.deepSpace, { planet: 'gaia', building: { type: 'mine', player: 0 } });
    put(k => state.map[k]!.building === undefined && !state.map[k]!.deepSpace, { planet: 'gaia', building: { type: 'mine', player: 1 }, additionalMine: 0 });
    put(k => state.map[k]!.deepSpace && state.map[k]!.building === undefined, { planet: 'asteroid', building: { type: 'mine', player: 0 } });
    put(k => state.map[k]!.building === undefined && !state.map[k]!.deepSpace, { planet: 'lost', satelliteOf: 0 });
    const p = state.players[0]!;
    p.lostPlanetPlaced = true;
    p.artifacts = [{ id: 'art-asteroid' }, { id: 'art-proto' }];
    p.federationTokens = [{ id: 'fed1', flipped: false }];
    p.advTechTiles = [
      { id: 'advtech5', covers: 'tech1' },
      { id: 'advtechlf3', covers: 'tech2' },
      { id: 'advtechlf4', covers: 'tech3' },
      { id: 'advtech1', covers: 'tech4' },
    ];
    const naive = (s: GameState): number => {
      const pl = s.players[0]!;
      const b = pl.booster === null ? undefined : BOOSTERS[pl.booster].passVp;
      let vp = b === undefined ? 0 : countUnits(s, 0, b.per) * b.vp;
      for (const tile of pl.advTechTiles) {
        const e = ADV_TECH_TILES[tile.id].effect;
        if (e.kind === 'pass' && e.per !== undefined) vp += countUnits(s, 0, e.per) * (e.perGain?.vp ?? 0);
      }
      return vp;
    };
    expect(naive(state)).toBeGreaterThan(0);
    for (const def of Object.values(BOOSTERS)) {
      p.booster = def.id;
      expect(roundPassVp(state, 0)).toBe(naive(state));
    }
    p.advTechTiles = [];
    p.booster = 'booster6';
    expect(roundPassVp(state, 0)).toBe(naive(state));
  });

  it('cashOutVp 与原全量排名公式逐值一致（全部终局条件、2 人中立位、并列、零计数与原地换板）', () => {
    const referenceCashOut = (state: GameState, seat: number): number => {
      const p = state.players[seat]!;
      if (state.phase === 'game-over') return p.vp;
      const pass = state.passedPlayers.includes(seat) ? 0 : roundPassVp(state, seat as 0);
      let ranking = 0;
      for (const tile of state.board.finalScoring) {
        const def = FINAL_SCORING[tile];
        const counts = state.players.map((_, i) => finalCount(state, i as 0, def.condition));
        const field = state.config.playerCount <= 2 && def.neutralValue !== null ? [...counts, def.neutralValue] : counts;
        const mine = counts[seat]!;
        if (mine === 0) continue;
        const better = field.filter(n => n > mine).length;
        const ties = field.filter(n => n === mine).length;
        const total = FINAL_RANK_VP.slice(better, better + ties).reduce((s, n) => s + n, 0);
        ranking += Math.floor(total / ties);
      }
      const research = Object.values(p.research).reduce((s, l) => s + 4 * Math.max(0, l - 2), 0);
      return p.vp + pass + ranking + research + finalResourceVp(p);
    };
    const tileIds = Object.keys(FINAL_SCORING) as GameState['board']['finalScoring'][number][];
    for (const cfg of [CONFIG_2P, CONFIG_4P]) {
      const state = newGame(cfg);
      state.phase = 'action';
      state.round = 6;
      state.setupStage = null;
      state.setupQueue = [];
      const keys = (Object.keys(state.map) as HexKey[]).filter(k => state.map[k]!.sector !== 'interspace' && state.map[k]!.ship === undefined);
      keys.slice(0, 4).forEach((k, i) => {
        state.map[k]!.building = { type: 'mine', player: (i % state.players.length) as 0 };
        state.map[k]!.federations = [i % state.players.length];
      });
      state.players[0]!.booster = 'booster9';
      state.players[0]!.research.sci = 4;
      for (let i = 0; i < tileIds.length; i++) {
        state.board.finalScoring = [tileIds[i]!, tileIds[(i + 3) % tileIds.length]!];
        for (let seat = 0; seat < state.players.length; seat++) {
          expect(cashOutVp(state, seat as 0)).toBe(referenceCashOut(state, seat));
        }
      }
      // 同一 finalScoring 数组原地替换元素，不得命中陈旧条件缓存
      const structureTile = tileIds.find(id => FINAL_SCORING[id].condition === 'structure')!;
      const typeTile = tileIds.find(id => FINAL_SCORING[id].condition === 'planet-type')!;
      const p0 = keys[0]!, p1 = keys[1]!;
      state.map[p0]!.planet = 'terra';
      state.map[p0]!.building = { type: 'mine', player: 0 };
      state.map[p1]!.planet = 'oxide';
      state.map[p1]!.building = { type: 'mine', player: 0 };
      state.players[0]!.colonizedPlanetTypes = ['terra', 'oxide'];
      const tiles = state.board.finalScoring;
      tiles[0] = structureTile;
      const before = state.players.map((_, s) => cashOutVp(state, s as 0));
      tiles[0] = typeTile;
      for (let seat = 0; seat < state.players.length; seat++) {
        expect(cashOutVp(state, seat as 0)).toBe(referenceCashOut(state, seat));
      }
      expect(before).not.toEqual(state.players.map((_, s) => cashOutVp(state, s as 0)));
    }
  });

  it('finalResourceVp 纯算术与逐次 burnPower 结算全分支一致（脑石位置、Nevlas PI、Itars 与库存上限）', () => {
    const state = newGame(CONFIG_4P);
    const reference = (src: GameState['players'][number]): number => {
      const after = structuredClone(src);
      const burnable = Math.floor((after.power.bowl2 + (after.power.brainstone === 'bowl2' ? 1 : 0)) / 2);
      for (let i = 0; i < burnable; i++) {
        const pw = after.power;
        if (pw.brainstone === 'bowl2' && pw.bowl2 >= 1) {
          pw.bowl2 -= 1; pw.brainstone = 'bowl3';
        } else {
          pw.bowl2 -= 2; pw.bowl3 += 1;
        }
        if (after.faction === 'itars') pw.gaia += 1; else after.powerStats.discarded += 1;
      }
      const nevlasPi = after.faction === 'nevlas' && after.buildings.pi === 0;
      const spend = after.power.bowl3 * (nevlasPi ? 2 : 1) + (after.power.brainstone === 'bowl3' ? 3 : 0);
      const credits = Math.min(30, after.resources.credits + spend);
      const ore = Math.min(15, after.resources.ore + after.resources.qic);
      return Math.floor((ore + credits + after.resources.knowledge) / 3);
    };
    for (const faction of ['taklons', 'nevlas', 'itars'] as const) {
      for (const piLeft of [0, 1]) {
        for (const brainstone of ['none', 'bowl1', 'bowl2', 'bowl3', 'gaia'] as const) {
          for (let b2 = 0; b2 <= 7; b2++) {
            for (const [credits, ore, qic] of [[0, 0, 0], [13, 7, 5], [29, 14, 3]] as const) {
              const p = structuredClone(state.players[0]!);
              p.faction = faction;
              p.buildings.pi = piLeft;
              p.power = { bowl1: 1, bowl2: b2, bowl3: 2, gaia: 1, brainstone };
              p.resources = { credits, ore, knowledge: 4, qic };
              const snapshot = structuredClone(p);
              expect(finalResourceVp(p), `${faction} pi=${piLeft} bs=${brainstone} b2=${b2} c=${credits}`).toBe(reference(p));
              expect(p).toEqual(snapshot);
            }
          }
        }
      }
    }
  });
});
