import {
  applyAction,
  enumerateActions,
  type Action,
  type GameState,
  type PlayerIndex,
} from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { evalCtx } from './context.js';
import { evaluateState } from './position.js';
import { scoredActions } from './lookahead.js';
import { fastForwardToMe, skipTurnHold } from './selfsearch.js';

const EXPANSION_TYPES = new Set(['build-mine', 'upgrade']);

/** 推进到下一次可执行主行动；自己的 pending 按估价选择，对手沿用深搜占位。 */
function ownMainAfter(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg> | undefined,
): GameState | null {
  let current = state;
  for (let guard = 0; guard < 64; guard++) {
    if (current.phase === 'game-over') return null;
    if (current.turnHold === seat) {
      const next = skipTurnHold(current, seat);
      if (next === null) return null;
      current = next;
    }
    const pending = current.pending;
    if (pending !== null && (pending.kind === 'charge' ? pending.queue[0]?.player : pending.player) === seat) {
      const legal = enumerateActions(current, seat);
      if (legal.length === 0) return null;
      const action = scoredActions(evalCtx(current, seat, overrides), legal)[0]!.action;
      try {
        current = applyAction(current, action, { assumeLegal: true });
      } catch {
        return null;
      }
      continue;
    }
    const next = fastForwardToMe(current, seat);
    if (next === null || next.phase === 'game-over') return null;
    if (
      next.phase === 'action' && next.pending === null && next.turnHold === null &&
      next.currentPlayerIdx === seat && !next.passedPlayers.includes(seat)
    ) {
      return next;
    }
    current = next;
  }
  return null;
}

interface PlanContext {
  seat: PlayerIndex;
  overrides: DeepPartial<Cfg> | undefined;
  baseLeaf: number;
  leafWeight: number;
}

/** 当前主行动可直接组联邦，或在剩余扩张额度内继续建设并组后续联邦。 */
function bestFederationPlan(state: GameState, ctx: PlanContext, expansionsLeft: number): number | null {
  const legal = enumerateActions(state, ctx.seat);
  const evalContext = evalCtx(state, ctx.seat, ctx.overrides);
  let best = -Infinity;
  const formations = scoredActions(
    evalContext,
    legal.filter((a) => a.type === 'form-federation'),
  ).slice(0, 3);
  for (const candidate of formations) {
    try {
      const next = applyAction(state, candidate.action, { assumeLegal: true });
      const direct = candidate.score + ctx.leafWeight * (evaluateState(next, ctx.seat, ctx.overrides) - ctx.baseLeaf);
      let value = direct;
      if (expansionsLeft > 0) {
        const after = ownMainAfter(next, ctx.seat, ctx.overrides);
        if (after !== null) {
          const future = bestFederationPlan(after, ctx, expansionsLeft);
          if (future !== null) value = Math.max(value, candidate.score + future);
        }
      }
      if (value > best) best = value;
    } catch {
      // 跳过无法结算的形状。
    }
  }
  if (expansionsLeft > 0) {
    for (const type of EXPANSION_TYPES) {
      const targets = new Set<string>();
      const expansions = scoredActions(evalContext, legal.filter((a) => a.type === type))
        .filter((candidate) => {
          const action = candidate.action as { hex?: string; to?: string };
          const key = `${action.hex ?? ''}:${action.to ?? ''}`;
          if (targets.has(key)) return false;
          targets.add(key);
          return true;
        })
        .slice(0, 3);
      for (const candidate of expansions) {
        try {
          const after = applyAction(state, candidate.action, { assumeLegal: true });
          const next = ownMainAfter(after, ctx.seat, ctx.overrides);
          if (next === null) continue;
          const future = bestFederationPlan(next, ctx, expansionsLeft - 1);
          if (future !== null) best = Math.max(best, candidate.score * 0.5 + future);
        } catch {
          // 跳过无法结算的扩张。
        }
      }
    }
  }
  return Number.isFinite(best) ? best : null;
}

/** 根行动是建设／升级时，计算限定深度联邦链的额外价值。 */
export function federationPlanBonus(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg> | undefined,
  action: Action,
): number {
  if (!EXPANSION_TYPES.has(action.type)) return 0;
  const cfg = evalCtx(state, seat, overrides).cfg;
  if (cfg.federation.planWeight <= 0) return 0;
  const next = ownMainAfter(state, seat, overrides);
  if (next === null) return 0;
  const value = bestFederationPlan(next, {
    seat,
    overrides,
    baseLeaf: evaluateState(next, seat, overrides),
    leafWeight: cfg.lookahead.leafWeight,
  }, cfg.federation.planExpansions);
  return value === null ? 0 : Math.max(0, value) * cfg.federation.planWeight;
}
