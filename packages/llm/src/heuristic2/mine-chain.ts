import { applyAction, enumerateActions, type Action, type GameState } from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { evalCtx, type EvalCtx } from './context.js';
import { evaluateState } from './position.js';
import { safeScore, scoredActions } from './lookahead.js';

/** 不模拟对手，在首矿真实结算后的同一棋盘上看下一次我方主行动。 */
export interface MineFollowUp {
  action: Extract<Action, { type: 'build-mine' }>;
  state: GameState;
  value: number;
}

export function bestMineFollowUp(
  ctx: EvalCtx,
  action: Action,
  applied: GameState,
  overrides?: DeepPartial<Cfg>,
): MineFollowUp | null {
  const la = ctx.cfg.lookahead;
  if (
    la.mineFollowUpMult <= 0 || action.type !== 'build-mine' || applied.phase !== 'action' ||
    applied.pending !== null || applied.turnHold !== ctx.seat
  ) return null;
  let before: GameState;
  try {
    before = applyAction(applied, { type: 'confirm-turn' }, { assumeLegal: true });
  } catch {
    return null;
  }
  if (before.phase !== 'action' || before.pending !== null || before.turnHold !== null) return null;
  before.currentPlayerIdx = ctx.seat;
  before.passedPlayers = before.passedPlayers.filter((player) => player !== ctx.seat);
  const legal = enumerateActions(before, ctx.seat).filter(
    (candidate): candidate is Extract<Action, { type: 'build-mine' }> => candidate.type === 'build-mine',
  );
  const nextCtx = evalCtx(before, ctx.seat, overrides);
  const firstScore = safeScore(ctx, action);
  let best: MineFollowUp | null = null;
  for (const candidate of scoredActions(nextCtx, legal, false)) {
    const follow = candidate.action as Extract<Action, { type: 'build-mine' }>;
    try {
      const state = applyAction(before, follow, { assumeLegal: true });
      const value = firstScore * la.actionWeight +
        la.mineFollowUpMult * candidate.score * la.actionWeight +
        la.leafWeight * evaluateState(state, ctx.seat, overrides);
      if (best === null || value > best.value) best = { action: follow, state, value };
    } catch {
      // 只保留能真实结算的第二座普通矿。
    }
  }
  return best;
}
