import { applyAction, enumerateActions, SHIP_ACTIONS, type Action, type GameState } from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { evalCtx, type EvalCtx } from './context.js';
import { evaluateState } from './position.js';
import { pruneCandidates, safeScore, scoredActions } from './lookahead.js';

export interface ShipDevelopmentFollowUp {
  action: Extract<Action, { type: 'ship-action' }>;
  state: GameState;
  value: number;
}

/** 探索后只看新船当前可支付的科研/免费升级，不模拟对手或展开第三步。 */
export function bestShipDevelopmentFollowUp(
  ctx: EvalCtx,
  action: Action,
  applied: GameState,
  overrides?: DeepPartial<Cfg>,
): ShipDevelopmentFollowUp | null {
  const la = ctx.cfg.lookahead;
  if (
    la.exploreDevelopmentMult <= 0 || action.type !== 'explore-ship' || applied.phase !== 'action' ||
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
    (candidate): candidate is Extract<Action, { type: 'ship-action' }> => {
      if (candidate.type !== 'ship-action' || candidate.ship !== action.ship) return false;
      const effect = SHIP_ACTIONS[candidate.action].effect;
      return (effect.kind === 'research' && candidate.payload?.track !== undefined) ||
        (effect.kind === 'free-upgrade' && candidate.payload?.hex !== undefined);
    },
  );
  const nextCtx = evalCtx(before, ctx.seat, overrides);
  const firstScore = safeScore(ctx, action);
  let best: ShipDevelopmentFollowUp | null = null;
  for (const candidate of pruneCandidates(nextCtx, scoredActions(nextCtx, legal, false))) {
    const follow = candidate.action as Extract<Action, { type: 'ship-action' }>;
    try {
      const state = applyAction(before, follow, { assumeLegal: true });
      const value = firstScore * la.actionWeight +
        la.exploreDevelopmentMult * candidate.score * la.actionWeight +
        la.leafWeight * evaluateState(state, ctx.seat, overrides);
      if (best === null || value > best.value) best = { action: follow, state, value };
    } catch {
      // 只保留能真实结算的新船发展行动。
    }
  }
  return best;
}
