import {
  applyAction,
  applyGain,
  enumerateUpgrade,
  gainPowerTokensToBowl3,
  type Action,
  type GameState,
  type PlayerIndex,
} from '@gaia/engine';
import type { EvalCtx } from './context.js';
import { totalIncome } from './values.js';

/** 只比较本人的建设费用。对手的充能响应不改变本座库存。 */
export function afterOwnAction(state: GameState, seat: PlayerIndex, action: Action): GameState | null {
  const next = applyAction(state, action, { assumeLegal: true });
  if (next.phase !== 'action' || next.round !== state.round || (next.pending && next.pending.kind !== 'charge')) return null;
  next.pending = null;
  next.turnHold = null;
  next.currentPlayerIdx = seat;
  return next;
}

export interface UpgradeContinuation {
  before: GameState;
  action: Action;
  state: GameState;
}

/** 枚举建设后可支付的实验室和研究所升级。启用跨轮估价时先结算一次收入。 */
export function upgradeOptionsAfter(
  ctx: EvalCtx,
  action: Action,
  applied?: GameState,
): { before: GameState; actions: Action[] } | null {
  let next: GameState;
  try {
    next = applied ?? applyAction(ctx.state, action, { assumeLegal: true });
  } catch {
    return null;
  }
  if (next.phase !== 'action') return null;
  if (ctx.cfg.upgrade.followUpNextRound && next.round < 6) {
    next.round++;
    applyGain(next, ctx.seat, totalIncome(next, next.players[ctx.seat]!));
    const artifactPower = next.players[ctx.seat]!.artifacts.filter((artifact) => artifact.id === 'art-pwt').length * 2;
    if (artifactPower > 0) gainPowerTokensToBowl3(next.players[ctx.seat]!, artifactPower);
  }
  next.pending = null;
  next.turnHold = null;
  next.currentPlayerIdx = ctx.seat;
  next.passedPlayers = next.passedPlayers.filter((player) => player !== ctx.seat);
  const actions = enumerateUpgrade(next, ctx.seat).filter(
    candidate => candidate.type === 'upgrade' && (candidate.to === 'lab' || candidate.to === 'pi'),
  );
  return { before: next, actions };
}

/** 为使用局面估值的调用方结算每个后续升级。 */
export function upgradeContinuations(ctx: EvalCtx, action: Action, applied?: GameState): UpgradeContinuation[] {
  const options = upgradeOptionsAfter(ctx, action, applied);
  if (options === null) return [];
  const { before, actions } = options;
  const out: UpgradeContinuation[] = [];
  for (const candidate of actions) {
    try {
      out.push({ before, action: candidate, state: applyAction(before, candidate, { assumeLegal: true }) });
    } catch {
      // 跳过无法真实结算的后续载荷。
    }
  }
  return out;
}
