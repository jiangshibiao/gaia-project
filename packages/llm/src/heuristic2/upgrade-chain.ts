import {
  applyAction,
  applyGain,
  enumerateActions,
  gainPowerTokensToBowl3,
  type Action,
  type GameState,
} from '@gaia/engine';
import type { EvalCtx } from './context.js';
import { totalIncome } from './values.js';

export interface UpgradeContinuation {
  before: GameState;
  action: Action;
  state: GameState;
}

/** 只展开建设行动后的实验室/PI；可选地先结算一次轮首收入，不递归展开后续行动。 */
export function upgradeContinuations(
  ctx: EvalCtx,
  action: Action,
  applied?: GameState,
): UpgradeContinuation[] {
  let next: GameState;
  try {
    next = applied ?? applyAction(ctx.state, action, { assumeLegal: true });
  } catch {
    return [];
  }
  if (next.phase !== 'action') return [];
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
  const out: UpgradeContinuation[] = [];
  for (const candidate of enumerateActions(next, ctx.seat)) {
    if (candidate.type !== 'upgrade' || (candidate.to !== 'lab' && candidate.to !== 'pi')) continue;
    try {
      out.push({ before: next, action: candidate, state: applyAction(next, candidate, { assumeLegal: true }) });
    } catch {
      // 跳过无法真实结算的后续载荷。
    }
  }
  return out;
}
