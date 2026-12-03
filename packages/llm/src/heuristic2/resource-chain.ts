import { applyAction, BOARD_ACTIONS, enumerateActions, SHIP_ACTIONS, stableStringify, type Action, type GameState } from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { evalCtx, type EvalCtx } from './context.js';
import { closingValue } from './endgame.js';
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
  const isBoardGain = action.type === 'power-action' && BOARD_ACTIONS[action.action].effect.kind === 'gain';
  const isShipGain = action.type === 'ship-action' && SHIP_ACTIONS[action.action].effect.kind === 'gain';
  const mult = isBoardGain ? la.resourceUpgradeMult : isShipGain ? la.shipGainFollowUpMult : 0;
  if (mult <= 0 || applied.phase !== 'action') return null;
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
        mult * candidate.score * la.actionWeight +
        la.leafWeight * evaluateState(state, ctx.seat, overrides);
      if (best === null || value > best.value) best = { action: follow, state, value };
    } catch {
      // 只保留能真实结算的新升级。
    }
  }
  return best;
}

export interface ShipGainTechFollowUp {
  action: Extract<Action, { type: 'ship-action' }>;
  state: GameState;
  value: number;
}

/** 只评价 ship-2c1q 补足 QIC 后新解锁的叛乱号购片，拿板 pending 按真实候选结清。 */
export function bestShipGainTechFollowUp(
  ctx: EvalCtx,
  action: Action,
  applied: GameState,
  overrides?: DeepPartial<Cfg>,
): ShipGainTechFollowUp | null {
  const la = ctx.cfg.lookahead;
  if (
    la.shipGainFollowUpMult <= 0 || ctx.state.round > 4 ||
    action.type !== 'ship-action' || SHIP_ACTIONS[action.action].effect.kind !== 'gain' ||
    applied.phase !== 'action'
  ) return null;
  const existing = new Set(
    enumerateActions(ctx.state, ctx.seat)
      .filter((candidate) => candidate.type === 'ship-action' && candidate.action === 'ship-tech-tile')
      .map((candidate) => (candidate as Extract<Action, { type: 'ship-action' }>).ship),
  );
  let before: GameState | null;
  try {
    before = nextOwnMain(applied, ctx.seat);
  } catch {
    return null;
  }
  if (before === null) return null;
  const legal = enumerateActions(before, ctx.seat).filter(
    (candidate): candidate is Extract<Action, { type: 'ship-action' }> =>
      candidate.type === 'ship-action' && candidate.action === 'ship-tech-tile' && !existing.has(candidate.ship),
  );
  if (legal.length === 0) return null;
  const nextCtx = evalCtx(before, ctx.seat, overrides);
  const firstScore = safeScore(ctx, action);
  let best: ShipGainTechFollowUp | null = null;
  for (const candidate of scoredActions(nextCtx, legal, false)) {
    const follow = candidate.action as Extract<Action, { type: 'ship-action' }>;
    try {
      const s1 = applyAction(before, follow, { assumeLegal: true });
      let terminal = s1;
      if (s1.pending?.kind === 'gain-tech-tile') {
        const tileCtx = evalCtx(s1, ctx.seat, overrides);
        const choices = pruneCandidates(tileCtx, scoredActions(tileCtx, enumerateActions(s1, ctx.seat), false)).slice(0, 2);
        let bestTile: { state: GameState; value: number } | null = null;
        for (const choice of choices) {
          const next = applyAction(s1, choice.action, { assumeLegal: true });
          const value = choice.score + la.leafWeight * evaluateState(next, ctx.seat, overrides);
          if (bestTile === null || value > bestTile.value) bestTile = { state: next, value };
        }
        if (bestTile === null) continue;
        terminal = bestTile.state;
      }
      const value = firstScore * la.actionWeight +
        la.shipGainFollowUpMult * candidate.score * la.actionWeight +
        la.leafWeight * evaluateState(terminal, ctx.seat, overrides);
      if (best === null || value > best.value) best = { action: follow, state: terminal, value };
    } catch {
      // 只保留能真实结清的购片链。
    }
  }
  return best;
}

export interface ClosingResourceBuildFollowUp {
  action: Extract<Action, { type: 'upgrade' | 'build-mine' }>;
  state: GameState;
  value: number;
}

/** R5–R6 收官：只评价资源行动后新解锁的建矿/升级，两手终态统一用 closingValue 计价。 */
export function bestClosingResourceBuildFollowUp(
  ctx: EvalCtx,
  action: Action,
  applied: GameState,
  overrides?: DeepPartial<Cfg>,
): ClosingResourceBuildFollowUp | null {
  const la = ctx.cfg.lookahead;
  const mult = la.closingResourceChainMult;
  const isBoardGain = action.type === 'power-action' && BOARD_ACTIONS[action.action].effect.kind === 'gain';
  const isShipGain = action.type === 'ship-action' && SHIP_ACTIONS[action.action].effect.kind === 'gain';
  if (mult <= 0 || ctx.state.round < 5 || (!isBoardGain && !isShipGain) || applied.phase !== 'action') return null;
  const closingWeight = ctx.cfg.leaf.endgameActionWeight ?? 0;
  const evalClosing = (s: GameState): number => closingValue(
    s, ctx.seat, ctx.state, ctx.cfg.leaf.endgameResearchBudget, ctx.cfg.leaf.endgamePrivateActions, ctx.cfg.leaf.endgameFutureMult, ctx.cfg.leaf.endgameOreSatelliteMult,
  );
  const existing = new Set(
    enumerateActions(ctx.state, ctx.seat)
      .filter(c => c.type === 'upgrade' || c.type === 'build-mine')
      .map(c => stableStringify(c)),
  );
  let before: GameState | null;
  try {
    before = nextOwnMain(applied, ctx.seat);
  } catch {
    return null;
  }
  if (before === null) return null;
  const legal = enumerateActions(before, ctx.seat).filter(
    (c): c is Extract<Action, { type: 'upgrade' | 'build-mine' }> =>
      (c.type === 'upgrade' || c.type === 'build-mine') && !existing.has(stableStringify(c)),
  );
  if (legal.length === 0) return null;
  const nextCtx = evalCtx(before, ctx.seat, overrides);
  const firstScore = safeScore(ctx, action);
  let best: ClosingResourceBuildFollowUp | null = null;
  for (const candidate of pruneCandidates(nextCtx, scoredActions(nextCtx, legal, false)).slice(0, 4)) {
    const follow = candidate.action as Extract<Action, { type: 'upgrade' | 'build-mine' }>;
    try {
      let terminal = applyAction(before, follow, { assumeLegal: true });
      if (terminal.pending?.kind === 'gain-tech-tile') {
        const tileCtx = evalCtx(terminal, ctx.seat, overrides);
        const choices = pruneCandidates(tileCtx, scoredActions(tileCtx, enumerateActions(terminal, ctx.seat), false)).slice(0, 3);
        let bestTile: { state: GameState; value: number } | null = null;
        for (const choice of choices) {
          const next = applyAction(terminal, choice.action, { assumeLegal: true });
          const value = evalClosing(next) + closingWeight * choice.score;
          if (bestTile === null || value > bestTile.value) bestTile = { state: next, value };
        }
        if (bestTile === null) continue;
        terminal = bestTile.state;
      }
      for (let guard = 0; guard < 8 && terminal.pending?.kind === 'charge'; guard++) {
        const offer = terminal.pending.queue[0];
        if (offer === undefined) { terminal.pending = null; break; }
        if (offer.player !== ctx.seat) {
          terminal = applyAction(terminal, { type: 'decline-charge' }, { assumeLegal: true });
        } else {
          const chargeCtx = evalCtx(terminal, ctx.seat, overrides);
          const response = scoredActions(chargeCtx, enumerateActions(terminal, ctx.seat), false)[0]!.action;
          terminal = applyAction(terminal, response, { assumeLegal: true });
        }
      }
      if (terminal.pending !== null) continue;
      const value = evalClosing(terminal) + closingWeight * (firstScore + mult * candidate.score);
      if (best === null || value > best.value) best = { action: follow, state: terminal, value };
    } catch {
      // 只保留能真实结清的建设链。
    }
  }
  return best;
}
