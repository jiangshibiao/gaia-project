/**
 * 收入充能顺序决策（pending income-order）：
 * 触发 = 收入同时含 token 与充能、充能 > I 区 token 且加完 token 后无法转满；
 * 其余情况按 tokens-first 自动结算；
 * 旧日志/失同步场景下遗留待决由后续非 income-order 行动自动冲刷（tokens-first）。
 */
import { describe, expect, it } from 'vitest';
import { analyzeIncomeSteps, applyAction, enumerateActions, previewIncomeOrder, spendablePower } from '../src/index.js';
import type { GameConfig, GameState } from '../src/index.js';
import { actionPhase, flushIncome } from './helpers.js';

const CFG: GameConfig = { playerCount: 2, seed: 42, factions: ['terrans', 'nevlas'], lostFleet: true };

function passActionOf(state: GameState) {
  return enumerateActions(state, state.currentPlayerIdx).find((a) => a.type === 'pass')!;
}

/** 全员 pass 进入下一轮；terrans PI 收入 = 1 token + 充能 4（豆量由 mutate 指定）。 */
function rigIncome(mutate: (s: GameState) => void): GameState {
  const s = structuredClone(actionPhase(CFG));
  s.players[0]!.buildings.pi = 0;
  s.players[0]!.power.gaia = 0; // 不触发 terrans-gaia pending
  mutate(s);
  const s1 = applyAction(s, passActionOf(s));
  return applyAction(s1, passActionOf(s1));
}

function bowls(s: GameState): [number, number, number] {
  const pw = s.players[0]!.power;
  return [pw.bowl1, pw.bowl2, pw.bowl3];
}

describe('收入充能顺序（income-order）', () => {
  it('充能超过 I 区豆数且加豆后无法转满时，两种顺序产生不同分布', () => {
    const s = rigIncome((x) => {
      x.players[0]!.power.bowl1 = 1;
      x.players[0]!.power.bowl2 = 1;
      x.players[0]!.power.bowl3 = 0;
    });
    expect(s.pending).toMatchObject({ kind: 'income-order', player: 0, tokens: 1, charge: 4 });
    // tokens-first：I=2 II=1 充 4（I→II 优先）→ I 全 2 个到 II，再 II→III 2 个
    const tf = flushIncome(applyAction(s, { type: 'income-order', order: 'tokens-first' }));
    expect(bowls(tf)).toEqual([0, 1, 2]);
    expect(tf.pending).toBeNull();
    // charge-first：I→II 1、II→III 2（1 点浪费），token 后落 I 区
    const cf = flushIncome(applyAction(s, { type: 'income-order', order: 'charge-first' }));
    expect(bowls(cf)).toEqual([1, 0, 2]);
  });

  it('充能不超 I 区（charge ≤ I 区 token；顺序结果一致）→ 自动结算不待决', () => {
    // I=4 充 4：charge 全落 I 区，新 token 与 II 区旧 token 命运与顺序无关。
    const s = rigIncome((x) => {
      x.players[0]!.power.bowl1 = 4;
      x.players[0]!.power.bowl2 = 4;
      x.players[0]!.power.bowl3 = 0;
    });
    expect(s.pending?.kind).not.toBe('income-order');
    expect(s.players[0]!.power.bowl1).toBe(1); // I=5 充 4 → 余 1
    expect(s.players[0]!.power.bowl2).toBe(8); // I→II 4 个
    expect(s.players[0]!.power.bowl3).toBe(0);
  });

  it('充能 > I 区且无法转满（两序分布不同）→ 待决', () => {
    const s = rigIncome((x) => {
      x.players[0]!.power.bowl1 = 0;
      x.players[0]!.power.bowl2 = 4;
      x.players[0]!.power.bowl3 = 0;
    });
    expect(s.pending).toMatchObject({ kind: 'income-order', player: 0, tokens: 1, charge: 4 });
    // tokens-first：I=1 充 4 → I→II 1 个、II→III 3 个
    const tf = flushIncome(applyAction(s, { type: 'income-order', order: 'tokens-first' }));
    expect(bowls(tf)).toEqual([0, 2, 3]);
    // charge-first：II 4 个全转 III，token 后落 I 区
    const cf = flushIncome(applyAction(s, { type: 'income-order', order: 'charge-first' }));
    expect(bowls(cf)).toEqual([1, 0, 4]);
  });

  it('两种收入的预览与实际结算一致，预览不改动魔豆库存或统计', () => {
    const state = rigIncome(s => {
      Object.assign(s.players[0]!.power, { bowl1: 1, bowl2: 1, bowl3: 0 });
    });
    const p = state.players[0]!;
    const before = structuredClone(p);
    for (const order of ['tokens-first', 'charge-first'] as const) {
      const estimate = previewIncomeOrder(p, 1, 4, order);
      const after = applyAction(state, { type: 'income-order', order }).players[0]!;
      expect(estimate).toEqual({ charged: order === 'tokens-first' ? 4 : 3, spendable: spendablePower(after) });
    }
    expect(p).toEqual(before);
  });

  it('能转满但先充能会少推豆（两序终态不同）→ 待决；选先拿豆则全部推入 III', () => {
    const s = rigIncome((x) => {
      x.players[0]!.power.bowl1 = 1;
      x.players[0]!.power.bowl2 = 0;
      x.players[0]!.power.bowl3 = 0;
    });
    // 先拿豆得 (0,0,2)，先充能得 (1,0,1)——终态不同，交由玩家定夺
    expect(s.pending?.kind).toBe('income-order');
    const tf = flushIncome(applyAction(s, { type: 'income-order', order: 'tokens-first' }));
    expect(tf.players[0]!.power.bowl3).toBe(2); // 2 token 连跳共 4 步
  });

  it('按来源逐项交错领取：3 豆开局 +3 豆/转 8 下「要塞 +1 豆 → 要塞充能 4 → 经济轨充能 3 → 科技板充能 1 → 助推器 +2 豆」严格优于整批两序', () => {
    const s = rigIncome((x) => {
      const p = x.players[0]!;
      Object.assign(p.power, { bowl1: 3, bowl2: 0, bowl3: 0 });
      x.board.economyOverlay = 'pw';
      x.board.boosters = ['booster2', 'booster1', 'booster3']; // pass 自动换片取池内首项 booster2（+1o +2 魔力豆）
      p.research.eco = 3; // +3 充能
      p.techTiles = ['tech5']; // +1o +1 充能
    });
    expect(s.pending?.kind).toBe('income-order');
    const steps = s.pending?.kind === 'income-order' ? s.pending.steps : undefined;
    expect(steps).toEqual([
      { source: '星际要塞', powerToken: 1 },
      { source: '星际要塞', chargePower: 4 },
      { source: '经济轨', chargePower: 3 },
      { source: '科技板', chargePower: 1 },
      { source: '助推器', powerToken: 2 },
    ]);
    // AI 最优分析同样应选择先拿要塞 +1 豆
    expect(analyzeIncomeSteps(s.players[0]!, steps!)).toMatchObject({ bestFirstStep: 0 });

    // 整批两序：(0,4,2) 与 (3,0,3)
    const tf = applyAction(s, { type: 'income-order', order: 'tokens-first' });
    const cf = applyAction(s, { type: 'income-order', order: 'charge-first' });
    expect(bowls(tf)).toEqual([0, 4, 2]);
    expect(bowls(cf)).toEqual([3, 0, 3]);

    // 逐项交错：每次取当前剩余列表中对应来源项（下标随删除前移）
    let cur = s;
    for (const src of ['星际要塞:token', '星际要塞:charge', '经济轨:charge', '科技板:charge', '助推器:token']) {
      expect(cur.pending?.kind).toBe('income-order');
      if (cur.pending?.kind !== 'income-order') break;
      const idx = cur.pending.steps!.findIndex((st) =>
        src.endsWith(':token') ? st.source === src.slice(0, -6) && st.powerToken !== undefined : st.source === src.slice(0, -7) && st.chargePower !== undefined,
      );
      const legal = enumerateActions(cur, 0).find((a) => a.type === 'income-order' && a.stepIndex === idx);
      expect(legal).toBeDefined();
      cur = applyAction(cur, legal!);
    }
    expect(bowls(cur)).toEqual([2, 0, 4]);
    expect(cur.pending).toBeNull();
  });

  it('旧日志整批 income-order（无 steps）重放兼容', () => {
    const s = rigIncome((x) => {
      x.players[0]!.power.bowl1 = 1;
      x.players[0]!.power.bowl2 = 1;
      x.players[0]!.power.bowl3 = 0;
    });
    // 模拟旧记录中的整批待决（剥掉 steps）
    if (s.pending?.kind === 'income-order') delete s.pending.steps;
    const cf = flushIncome(applyAction(s, { type: 'income-order', order: 'charge-first' }));
    expect(bowls(cf)).toEqual([1, 0, 2]);
  });

  it('遗留待决：非 income-order 行动到来时自动按 tokens-first 结清（旧日志重放兼容）', () => {
    const s = rigIncome((x) => {
      x.players[0]!.power.bowl1 = 1;
      x.players[0]!.power.bowl2 = 1;
      x.players[0]!.power.bowl3 = 0;
    });
    expect(s.pending?.kind).toBe('income-order');
    // 旧日志里紧随其后的正常行动（重放走 assumeLegal）
    const next = applyAction(s, { type: 'pass', booster: s.board.boosters[0]! }, { assumeLegal: true });
    // 已按 tokens-first 结清：I0 II1 III2；pass 照常生效
    expect(next.players[0]!.power.bowl3).toBe(2);
    expect(next.pending?.kind).not.toBe('income-order');
    expect(next.passedPlayers).toContain(0);
  });
});
