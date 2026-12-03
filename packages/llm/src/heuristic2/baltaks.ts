import { applyAction, enumerateResearch, stableStringify, type Action } from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { evalCtx, type EvalCtx } from './context.js';
import { evaluateState } from './position.js';
import { scoreAction } from './score.js';
import { afterOwnAction } from './upgrade-chain.js';
import { lookaheadActionWeight } from './lookahead.js';

/** 保留原研究来源、建筑、科技片及付款字段；改轨后的完整载荷仍须在合法集中。 */
function onGaiaTrack(selected: Action): Action | null {
  if (selected.type === 'research' && selected.track !== 'gaia') return { type: 'research', track: 'gaia' };
  if (selected.type === 'upgrade' && selected.research && selected.research !== 'gaia') {
    return { ...selected, research: 'gaia' };
  }
  if ((selected.type === 'ship-action' || selected.type === 'qic-action') &&
      selected.payload?.track && selected.payload.track !== 'gaia') {
    return { ...selected, payload: { ...selected.payload, track: 'gaia' } };
  }
  return null;
}

function pairValue(ctx: EvalCtx, first: Action, secondOnGaia: boolean, overrides: DeepPartial<Cfg>): number | null {
  const after = afterOwnAction(ctx.state, ctx.seat, first);
  if (!after || after.players[ctx.seat]!.resources.knowledge < 4) return null;
  const nextCtx = evalCtx(after, ctx.seat, overrides);
  const firstScore = scoreAction(ctx, first) * lookaheadActionWeight(ctx, first);
  let best = -Infinity;
  for (const next of enumerateResearch(after, ctx.seat)) {
    if (next.type !== 'research' || (secondOnGaia && next.track !== 'gaia')) continue;
    const end = applyAction(after, next, { assumeLegal: true });
    const score = firstScore + scoreAction(nextCtx, next) * lookaheadActionWeight(nextCtx, next) +
      ctx.cfg.lookahead.leafWeight * evaluateState(end, ctx.seat, overrides);
    best = Math.max(best, score);
  }
  return Number.isFinite(best) ? best : null;
}

/** 只有原手和改轨后都能再付一次研究，才比较两个同样长度的计划。 */
export function baltaksResearchPair(ctx: EvalCtx, selected: Action, legal: readonly Action[], overrides: DeepPartial<Cfg>): Action | null {
  if (!ctx.cfg.research.baltaksMachineIncome || ctx.variant !== 'lostFleet' || ctx.me.faction !== 'baltaks' ||
      ctx.me.research.gaia !== 1 || ctx.state.phase !== 'action' || ctx.state.pending || ctx.state.turnHold !== null ||
      ctx.state.round >= ctx.cfg.leaf.endgameFromRound) return null;
  const replacement = onGaiaTrack(selected);
  if (!replacement) return null;
  const key = stableStringify(replacement);
  const alternative = legal.find(a => a.type === replacement.type && stableStringify(a) === key);
  if (!alternative) return null;
  const original = pairValue(ctx, selected, false, overrides);
  if (original === null) return null;
  const pair = pairValue(ctx, alternative, true, overrides);
  return pair !== null && pair > original ? alternative : null;
}
