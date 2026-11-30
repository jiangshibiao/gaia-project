import { applyAction, BOARD_ACTIONS, enumerateActions, stableStringify, type Action, type GameState } from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { evalCtx, type EvalCtx } from './context.js';
import { evaluateState } from './position.js';
import { pruneCandidates, safeScore, scoredActions } from './lookahead.js';
import { nextOwnMain } from './upgrade-pair.js';

export interface ResourceMineFollowUp {
  action: Extract<Action, { type: 'build-mine' }>;
  state: GameState;
  value: number;
}

/** 当前无矿可建时，评价 power3 后新出现的普通矿；替换静态解锁近似。 */
export function bestResourceMineFollowUp(
  ctx: EvalCtx,
  action: Action,
  applied: GameState,
  overrides?: DeepPartial<Cfg>,
): ResourceMineFollowUp | null {
  const la = ctx.cfg.lookahead;
  if (
    la.resourceMineMult <= 0 || ctx.state.round > 3 || action.type !== 'power-action' || action.action !== 'power3' ||
    applied.phase !== 'action' || enumerateActions(ctx.state, ctx.seat).some((candidate) => candidate.type === 'build-mine')
  ) return null;
  const existing = new Set(
    enumerateActions(ctx.state, ctx.seat)
      .filter((candidate) => candidate.type === 'build-mine')
      .map((candidate) => stableStringify(candidate)),
  );
  let before: GameState | null;
  try {
    before = nextOwnMain(applied, ctx.seat);
  } catch {
    return null;
  }
  if (before === null) return null;
  const legal = enumerateActions(before, ctx.seat).filter(
    (candidate): candidate is Extract<Action, { type: 'build-mine' }> =>
      candidate.type === 'build-mine' && !existing.has(stableStringify(candidate)),
  );
  const nextCtx = evalCtx(before, ctx.seat, overrides);
  const firstScore = safeScore(ctx, action);
  let best: ResourceMineFollowUp | null = null;
  for (const candidate of pruneCandidates(nextCtx, scoredActions(nextCtx, legal, false))) {
    const follow = candidate.action as Extract<Action, { type: 'build-mine' }>;
    try {
      const state = applyAction(before, follow, { assumeLegal: true });
      const value = firstScore * la.actionWeight +
        la.resourceMineMult * candidate.score * la.actionWeight +
        la.leafWeight * evaluateState(state, ctx.seat, overrides);
      if (best === null || value > best.value) best = { action: follow, state, value };
    } catch {
      // 只保留能真实结算的新矿。
    }
  }
  return best;
}

export interface ResourceFederationFollowUp {
  action: Extract<Action, { type: 'form-federation' }>;
  state: GameState;
  value: number;
}

/** 只评价 power7 补豆后新解锁的普通联邦，不给已有形状重复计值。 */
export function bestResourceFederationFollowUp(
  ctx: EvalCtx,
  action: Action,
  applied: GameState,
  overrides?: DeepPartial<Cfg>,
): ResourceFederationFollowUp | null {
  const la = ctx.cfg.lookahead;
  if (la.resourceFederationMult <= 0 || action.type !== 'power-action' || action.action !== 'power7' || applied.phase !== 'action') return null;
  const existing = new Set(
    enumerateActions(ctx.state, ctx.seat)
      .filter((candidate) => candidate.type === 'form-federation')
      .map((candidate) => stableStringify(candidate)),
  );
  let before: GameState | null;
  try {
    before = nextOwnMain(applied, ctx.seat);
  } catch {
    return null;
  }
  if (before === null) return null;
  const legal = enumerateActions(before, ctx.seat).filter(
    (candidate): candidate is Extract<Action, { type: 'form-federation' }> =>
      candidate.type === 'form-federation' && candidate.token !== 'gleens' && !existing.has(stableStringify(candidate)),
  );
  const nextCtx = evalCtx(before, ctx.seat, overrides);
  const firstScore = safeScore(ctx, action);
  let best: ResourceFederationFollowUp | null = null;
  for (const candidate of pruneCandidates(nextCtx, scoredActions(nextCtx, legal, false))) {
    const follow = candidate.action as Extract<Action, { type: 'form-federation' }>;
    try {
      const state = applyAction(before, follow, { assumeLegal: true });
      const value = firstScore * la.actionWeight +
        la.resourceFederationMult * candidate.score * la.actionWeight +
        la.leafWeight * evaluateState(state, ctx.seat, overrides);
      if (best === null || value > best.value) best = { action: follow, state, value };
    } catch {
      // 只保留能真实结算的新联邦。
    }
  }
  return best;
}

export interface ResourceResearchFollowUp {
  action: Extract<Action, { type: 'research' }>;
  state: GameState;
  value: number;
}

/** 前三轮只评价 power1/5 后新解锁的研究，不给已有轨道重复计值。 */
export function bestResourceResearchFollowUp(
  ctx: EvalCtx,
  action: Action,
  applied: GameState,
  overrides?: DeepPartial<Cfg>,
): ResourceResearchFollowUp | null {
  const la = ctx.cfg.lookahead;
  if (
    la.resourceResearchMult <= 0 || ctx.state.round > 3 || action.type !== 'power-action' ||
    (action.action !== 'power1' && action.action !== 'power5') || applied.phase !== 'action'
  ) return null;
  const existing = new Set(
    enumerateActions(ctx.state, ctx.seat)
      .filter((candidate) => candidate.type === 'research')
      .map((candidate) => stableStringify(candidate)),
  );
  let before: GameState | null;
  try {
    before = nextOwnMain(applied, ctx.seat);
  } catch {
    return null;
  }
  if (before === null) return null;
  const legal = enumerateActions(before, ctx.seat).filter(
    (candidate): candidate is Extract<Action, { type: 'research' }> =>
      candidate.type === 'research' && !existing.has(stableStringify(candidate)),
  );
  const nextCtx = evalCtx(before, ctx.seat, overrides);
  const firstScore = safeScore(ctx, action);
  let best: ResourceResearchFollowUp | null = null;
  for (const candidate of pruneCandidates(nextCtx, scoredActions(nextCtx, legal, false))) {
    const follow = candidate.action as Extract<Action, { type: 'research' }>;
    try {
      const state = applyAction(before, follow, { assumeLegal: true });
      const value = firstScore * la.actionWeight +
        la.resourceResearchMult * candidate.score * la.actionWeight +
        la.leafWeight * evaluateState(state, ctx.seat, overrides);
      if (best === null || value > best.value) best = { action: follow, state, value };
    } catch {
      // 只保留能真实结算的新研究。
    }
  }
  return best;
}

export interface ResourceUpgradeFollowUp {
  action: Extract<Action, { type: 'upgrade' }>;
  state: GameState;
  value: number;
}

/** 只评价研究板资源行动后新解锁的升级，不给已经合法的升级重复计值。 */
export function bestResourceUpgradeFollowUp(
  ctx: EvalCtx,
  action: Action,
  applied: GameState,
  overrides?: DeepPartial<Cfg>,
): ResourceUpgradeFollowUp | null {
  const la = ctx.cfg.lookahead;
  if (
    la.resourceUpgradeMult <= 0 || action.type !== 'power-action' ||
    BOARD_ACTIONS[action.action].effect.kind !== 'gain' || applied.phase !== 'action'
  ) return null;
  const existing = new Set(
    enumerateActions(ctx.state, ctx.seat)
      .filter((candidate) => candidate.type === 'upgrade')
      .map((candidate) => stableStringify(candidate)),
  );
  let before: GameState | null;
  try {
    before = nextOwnMain(applied, ctx.seat);
  } catch {
    return null;
  }
  if (before === null) return null;
  const legal = enumerateActions(before, ctx.seat).filter(
    (candidate): candidate is Extract<Action, { type: 'upgrade' }> =>
      candidate.type === 'upgrade' && !existing.has(stableStringify(candidate)),
  );
  const nextCtx = evalCtx(before, ctx.seat, overrides);
  const firstScore = safeScore(ctx, action);
  let best: ResourceUpgradeFollowUp | null = null;
  for (const candidate of pruneCandidates(nextCtx, scoredActions(nextCtx, legal, false))) {
    const follow = candidate.action as Extract<Action, { type: 'upgrade' }>;
    try {
      const state = applyAction(before, follow, { assumeLegal: true });
      const value = firstScore * la.actionWeight +
        la.resourceUpgradeMult * candidate.score * la.actionWeight +
        la.leafWeight * evaluateState(state, ctx.seat, overrides);
      if (best === null || value > best.value) best = { action: follow, state, value };
    } catch {
      // 只保留能真实结算的新升级。
    }
  }
  return best;
}
