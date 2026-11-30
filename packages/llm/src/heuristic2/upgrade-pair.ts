import { applyAction, enumerateActions, type Action, type GameState, type PlayerIndex } from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { evalCtx, type EvalCtx } from './context.js';
import { evaluateState } from './position.js';
import { pruneCandidates, safeScore, scoredActions } from './lookahead.js';

export function nextOwnMain(state: GameState, seat: PlayerIndex): GameState | null {
  let current = state;
  for (let guard = 0; guard < 8 && current.pending?.kind === 'charge'; guard++) {
    current = applyAction(current, { type: 'decline-charge' }, { assumeLegal: true });
  }
  if (current.phase !== 'action' || current.pending !== null || current.turnHold !== seat) return null;
  const next = applyAction(current, { type: 'confirm-turn' }, { assumeLegal: true });
  next.currentPlayerIdx = seat;
  next.passedPlayers = next.passedPlayers.filter((player) => player !== seat);
  return next;
}

export interface UpgradeOrderFollowUp {
  action: Extract<Action, { type: 'upgrade' }>;
  state: GameState;
  value: number;
}

/** 对手充能统一拒绝，在同一棋盘上比较实验室与 TS 的两种真实执行顺序。 */
export function bestUpgradeOrderFollowUp(
  ctx: EvalCtx,
  action: Action,
  applied: GameState,
  overrides?: DeepPartial<Cfg>,
): UpgradeOrderFollowUp | null {
  const la = ctx.cfg.lookahead;
  if (
    la.upgradeOrderMult <= 0 || action.type !== 'upgrade' ||
    (action.to !== 'lab' && action.to !== 'ts') || applied.phase !== 'action'
  ) return null;
  const target = action.to === 'lab' ? 'ts' : 'lab';
  let before: GameState | null;
  try {
    before = nextOwnMain(applied, ctx.seat);
  } catch {
    return null;
  }
  if (before === null) return null;
  const legal = enumerateActions(before, ctx.seat).filter(
    (candidate): candidate is Extract<Action, { type: 'upgrade' }> => candidate.type === 'upgrade' && candidate.to === target,
  );
  const nextCtx = evalCtx(before, ctx.seat, overrides);
  const firstScore = safeScore(ctx, action);
  let best: UpgradeOrderFollowUp | null = null;
  for (const candidate of pruneCandidates(nextCtx, scoredActions(nextCtx, legal, false))) {
    const follow = candidate.action as Extract<Action, { type: 'upgrade' }>;
    try {
      const state = applyAction(before, follow, { assumeLegal: true });
      const value = firstScore * la.actionWeight +
        la.upgradeOrderMult * candidate.score * la.actionWeight +
        la.leafWeight * evaluateState(state, ctx.seat, overrides);
      if (best === null || value > best.value) best = { action: follow, state, value };
    } catch {
      // 只保留能真实结算的第二种升级。
    }
  }
  return best;
}
