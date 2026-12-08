/**
 * 收入充能顺序响应（pending income-order）。
 *
 * 规则书：轮初收入按来源/图标逐项领取，顺序由玩家自定（例如「要塞 +1 豆 → 要塞充能 4
 * → 助推器充能 4 → 助推器 +2 豆」）。引擎只在不同领取顺序会产生不同终态魔力分布时
 * 才置 pending（全部排列终态一致则自动结清，不打扰玩家）：
 * - stepIndex：领取剩余第 N 项（单项结算后若仍有剩余则继续待决）；
 * - order（tokens-first / charge-first）：一键把剩余项按「先全拿豆 / 先全充能」结清，
 *   同时兼容无 steps 的旧日志整批待决。
 */
import { IllegalActionError } from '../errors.js';
import type { Action, GameState, IncomePowerStep, PlayerIndex, PlayerState } from '../types.js';
import { chargePower, gainPowerTokens, player, spendablePower } from '../state.js';
import { activateNextIncomePending } from '../turn.js';

type IncomeOrder = 'tokens-first' | 'charge-first';

function sumTokens(steps: readonly IncomePowerStep[]): number {
  let n = 0;
  for (const s of steps) n += s.powerToken ?? 0;
  return n;
}

function sumCharge(steps: readonly IncomePowerStep[]): number {
  let n = 0;
  for (const s of steps) n += s.chargePower ?? 0;
  return n;
}

/** 结算单项魔力收入，返回实际充入步数。 */
export function applyIncomeStep(p: PlayerState, step: IncomePowerStep): number {
  if (step.powerToken !== undefined) gainPowerTokens(p, step.powerToken);
  return step.chargePower !== undefined ? chargePower(p, step.chargePower) : 0;
}

/** 枚举剩余单项 + 两个整批快捷键。默认先拿豆快捷键排在单项之后。 */
export function enumerateIncomeOrder(state: GameState, idx: PlayerIndex): Action[] {
  const pending = state.pending;
  if (pending?.kind !== 'income-order' || pending.player !== idx) {
    return [];
  }
  const out: Action[] = [];
  if (pending.steps !== undefined) {
    for (let i = 0; i < pending.steps.length; i++) {
      out.push({ type: 'income-order', stepIndex: i });
    }
  }
  out.push(
    { type: 'income-order', order: 'tokens-first' },
    { type: 'income-order', order: 'charge-first' },
  );
  return out;
}

function settlePowerIncome(p: PlayerState, tokens: number, charge: number, order: IncomeOrder): number {
  if (order === 'tokens-first') {
    gainPowerTokens(p, tokens);
    return chargePower(p, charge);
  }
  const charged = chargePower(p, charge);
  gainPowerTokens(p, tokens);
  return charged;
}

/** 按整批顺序预览充入步数和可花魔力（兼容旧调用）。 */
export function previewIncomeOrder(p: PlayerState, tokens: number, charge: number, order: IncomeOrder) {
  const after = { ...p, power: { ...p.power }, powerStats: { ...p.powerStats } };
  const charged = settlePowerIncome(after, tokens, charge, order);
  return { charged, spendable: spendablePower(after) };
}

export interface IncomeStepAnalysis {
  /** 所有领取顺序产生的不同终态魔力分布数（≤1 时无需打扰玩家）。 */
  distinctOutcomes: number;
  /** 最优第一步下标（实充步数最多 → 当下可花魔力最多 → 先拿豆优先 → 原序）。 */
  bestFirstStep: number;
}

/**
 * 位掩码 DP 穷举全部领取顺序（≤8 项仅 256 子集；>8 项先合并相邻同类项）：
 * 统计不同终态魔力分布数，并求最优第一步（供「是否待决」与 AI 决策共用）。
 */
export function analyzeIncomeSteps(p: PlayerState, rawSteps: readonly IncomePowerStep[]): IncomeStepAnalysis {
  if (rawSteps.length <= 1) return { distinctOutcomes: 1, bestFirstStep: 0 };
  let steps = rawSteps;
  if (steps.length > 8) {
    const merged: IncomePowerStep[] = [];
    for (const s of steps) {
      const prev = merged[merged.length - 1];
      if (prev !== undefined && prev.source === s.source && ((prev.powerToken !== undefined) === (s.powerToken !== undefined))) {
        merged[merged.length - 1] = prev.powerToken !== undefined
          ? { source: prev.source, powerToken: prev.powerToken + (s.powerToken ?? 0) }
          : { source: prev.source, chargePower: (prev.chargePower ?? 0) + (s.chargePower ?? 0) };
      } else {
        merged.push({ ...s });
      }
    }
    if (merged.length <= 8 && merged.length !== steps.length) return analyzeIncomeSteps(p, merged);
    // 极端 >8 个不同来源：比较整批两序与交替序即可判定是否同态
    const tf = previewIncomeOrder(p, sumTokens(steps), sumCharge(steps), 'tokens-first');
    const cf = previewIncomeOrder(p, sumTokens(steps), sumCharge(steps), 'charge-first');
    const same = tf.charged === cf.charged && tf.spendable === cf.spendable;
    return { distinctOutcomes: same ? 1 : 2, bestFirstStep: steps.findIndex((s) => (tf.charged >= cf.charged ? s.powerToken !== undefined : s.chargePower !== undefined)) || 0 };
  }

  const n = steps.length;
  const nevlasMult = p.faction === 'nevlas' && p.buildings.pi === 0 ? 2 : 1;
  interface Sim { b1: number; b2: number; b3: number; bs: PlayerState['power']['brainstone']; charged: number }
  const stepOn = (st: Sim, s: IncomePowerStep): Sim => {
    let { b1, b2, b3, bs } = st;
    let charged = st.charged;
    if (s.powerToken !== undefined) b1 += s.powerToken;
    let rem = s.chargePower ?? 0;
    while (rem > 0) {
      if (b1 > 0) { b1--; b2++; }
      else if (b2 > 0) { b2--; b3++; }
      else if (bs === 'bowl1') { bs = 'bowl2'; }
      else if (bs === 'bowl2') { bs = 'bowl3'; }
      else break;
      charged++;
      rem--;
    }
    return { b1, b2, b3, bs, charged };
  };

  // 相同效果（同为 +k 豆或同为充能 m）的项互换不影响结果，按组去重穷举所有不同序列
  const groups: { step: IncomePowerStep; indices: number[] }[] = [];
  for (let i = 0; i < n; i++) {
    const s = steps[i]!;
    const g = groups.find((x) => (x.step.powerToken ?? 0) === (s.powerToken ?? 0) && (x.step.chargePower ?? 0) === (s.chargePower ?? 0));
    if (g !== undefined) g.indices.push(i);
    else groups.push({ step: { ...s }, indices: [i] });
  }
  const remaining = groups.map((g) => g.indices.length);
  const seq: number[] = [];
  const outcomes = new Map<string, { charged: number; spendable: number; seq: number[] }>();

  const preferSeq = (a: readonly number[], b: readonly number[]): boolean => {
    for (let k = 0; k < Math.min(a.length, b.length); k++) {
      const at = steps[a[k]!]!.powerToken !== undefined ? 1 : 0;
      const bt = steps[b[k]!]!.powerToken !== undefined ? 1 : 0;
      if (at !== bt) return at > bt;
      if (a[k] !== b[k]) return a[k]! < b[k]!;
    }
    return false;
  };

  const dfs = (st: Sim): void => {
    if (seq.length === n) {
      const key = `${st.b1},${st.b2},${st.b3},${st.bs}`;
      const spendable = st.b3 * nevlasMult + (st.bs === 'bowl3' ? 3 : 0);
      const prev = outcomes.get(key);
      if (
        prev === undefined ||
        st.charged > prev.charged ||
        (st.charged === prev.charged && spendable > prev.spendable) ||
        (st.charged === prev.charged && spendable === prev.spendable && preferSeq(seq, prev.seq))
      ) {
        outcomes.set(key, { charged: st.charged, spendable, seq: [...seq] });
      }
      return;
    }
    for (let g = 0; g < groups.length; g++) {
      if (remaining[g]! <= 0) continue;
      remaining[g]!--;
      seq.push(groups[g]!.indices[remaining[g]!]!);
      dfs(stepOn(st, groups[g]!.step));
      seq.pop();
      remaining[g]!++;
    }
  };
  dfs({ b1: p.power.bowl1, b2: p.power.bowl2, b3: p.power.bowl3, bs: p.power.brainstone, charged: 0 });

  let best: { charged: number; spendable: number; seq: number[] } | null = null;
  for (const cand of outcomes.values()) {
    if (
      best === null ||
      cand.charged > best.charged ||
      (cand.charged === best.charged && cand.spendable > best.spendable) ||
      (cand.charged === best.charged && cand.spendable === best.spendable && preferSeq(cand.seq, best.seq))
    ) {
      best = cand;
    }
  }
  return { distinctOutcomes: outcomes.size, bestFirstStep: best?.seq[0] ?? 0 };
}

/** 应用收入顺序选择（单项领取或整批结清），剩余为空时串联下一个收入/盖亚待决。 */
export function applyIncomeOrder(state: GameState, action: Extract<Action, { type: 'income-order' }>): void {
  const pending = state.pending;
  if (pending?.kind !== 'income-order') {
    throw new IllegalActionError('no-such-pending', `当前无收入顺序待决: ${state.pending?.kind ?? 'null'}`);
  }
  const p = player(state, pending.player);

  if (action.stepIndex !== undefined) {
    const steps = pending.steps;
    const i = action.stepIndex;
    if (steps === undefined || !Number.isInteger(i) || i < 0 || i >= steps.length) {
      throw new IllegalActionError('illegal-action', `非法收入项下标: ${String(i)}`);
    }
    applyIncomeStep(p, steps[i]!);
    const remaining = steps.filter((_, k) => k !== i);
    if (remaining.length === 0) {
      activateNextIncomePending(state);
    } else {
      state.pending = {
        kind: 'income-order',
        player: pending.player,
        tokens: sumTokens(remaining),
        charge: sumCharge(remaining),
        steps: remaining,
      };
    }
    return;
  }

  if (action.order === undefined) {
    throw new IllegalActionError('illegal-action', 'income-order 需要 order 或 stepIndex');
  }
  if (pending.steps !== undefined) {
    const ordered = action.order === 'tokens-first'
      ? [...pending.steps.filter((s) => s.powerToken !== undefined), ...pending.steps.filter((s) => s.powerToken === undefined)]
      : [...pending.steps.filter((s) => s.powerToken === undefined), ...pending.steps.filter((s) => s.powerToken !== undefined)];
    for (const s of ordered) applyIncomeStep(p, s);
  } else {
    settlePowerIncome(p, pending.tokens, pending.charge, action.order);
  }
  activateNextIncomePending(state);
}
