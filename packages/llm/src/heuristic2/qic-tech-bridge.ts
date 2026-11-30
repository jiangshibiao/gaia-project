import { applyAction, enumerateActions, type Action } from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { evalCtx, type EvalCtx } from './context.js';
import { evaluateState } from './position.js';
import { scoreAction } from './score.js';

export interface QicTechBridge {
  action: Extract<Action, { type: 'free-conversion' }>;
  value: number;
  staticScore: number;
}

/** 只评估 4pw→QIC 后的真实叛乱号科技出口，不展开其他主行动。 */
export function qicTechBridgeValue(
  ctx: EvalCtx,
  conversion: Extract<Action, { type: 'free-conversion' }>,
  overrides: DeepPartial<Cfg> | undefined,
): QicTechBridge | null {
  const { mult, maxRound } = ctx.cfg.lookahead.qicTechBridge;
  if (
    mult === 0 || conversion.conversion !== 'pw4-q' || ctx.state.phase !== 'action' ||
    (maxRound > 0 && ctx.state.round > maxRound) || ctx.state.pending !== null ||
    ctx.state.turnHold !== null || ctx.state.currentPlayerIdx !== ctx.seat ||
    ctx.state.passedPlayers.includes(ctx.seat)
  ) return null;
  const raw = scoreAction(ctx, conversion);
  for (let count = 1; count <= 3; count++) {
    let current = ctx.state;
    try {
      for (let i = 0; i < count; i++) current = applyAction(current, conversion, { assumeLegal: true });
      const explored = current.players[ctx.seat]!.exploredShips.includes('rebellion');
      const exploration = explored ? null : enumerateActions(current, ctx.seat).find((action) =>
        action.type === 'explore-ship' && action.ship === 'rebellion');
      if (!explored && exploration === null) continue;
      let explorationScore = 0;
      if (exploration !== null && exploration !== undefined) {
        explorationScore = scoreAction(evalCtx(current, ctx.seat, overrides), exploration);
        current = applyAction(current, exploration, { assumeLegal: true });
      }
      current.pending = null;
      current.turnHold = null;
      current.currentPlayerIdx = ctx.seat;
      current.passedPlayers = current.passedPlayers.filter((player) => player !== ctx.seat);
      const nextCtx = evalCtx(current, ctx.seat, overrides);
      let best = -Infinity;
      for (const candidate of enumerateActions(current, ctx.seat)) {
        if (candidate.type !== 'ship-action' || candidate.action !== 'ship-tech-tile' || candidate.payload?.techTile == null) continue;
        const staticScore = scoreAction(nextCtx, candidate);
        const next = applyAction(current, candidate, { assumeLegal: true });
        best = Math.max(best, staticScore + ctx.cfg.lookahead.leafWeight * evaluateState(next, ctx.seat, overrides));
      }
      if (Number.isFinite(best)) return { action: conversion, value: raw * count + (explorationScore + best) * mult, staticScore: raw };
    } catch {
      continue;
    }
  }
  return null;
}
