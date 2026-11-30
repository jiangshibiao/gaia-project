import {
  applyAction,
  createRng,
  enumerateActions,
  settleSetupSkips,
  type Action,
  type GameState,
  type PlayerIndex,
} from '@gaia/engine';
import type { Cfg, DeepPartial } from './cfg.js';
import { evalCtx } from './context.js';
import { evaluateState } from './position.js';
import { chooseWithLookahead, pruneCandidates, scoredActions, type ScoredAction } from './lookahead.js';

interface RootStats {
  action: Action;
  staticScore: number;
  prior: number;
  visits: number;
  total: number;
}

function actorOf(state: GameState): PlayerIndex | null {
  if (state.phase === 'game-over') return null;
  const pending = state.pending;
  if (pending !== null) return pending.kind === 'charge' ? pending.queue[0]?.player ?? null : pending.player;
  if (state.turnHold !== null) return state.turnHold;
  if (state.phase === 'setup') return state.setupQueue[0] ?? null;
  return state.currentPlayerIdx;
}

function utility(state: GameState, seat: PlayerIndex, overrides: DeepPartial<Cfg> | undefined): number {
  const p = state.players[seat]!;
  const cfg = evalCtx(state, seat, overrides).cfg.mcts;
  const federations = p.federationTokens.filter((t) => t.id !== 'gleens' && t.fromTerraformingL5 !== true).length;
  return evaluateState(state, seat, overrides) +
    federations * cfg.federationWeight +
    (p.techTiles.length + p.advTechTiles.length) * cfg.techWeight +
    p.advTechTiles.length * cfg.advancedWeight;
}

export function selectRolloutAction(
  state: GameState,
  actor: PlayerIndex,
  candidates: ScoredAction[],
  rng: ReturnType<typeof createRng>,
  overrides: DeepPartial<Cfg> | undefined,
  policy: Cfg['mcts']['rolloutPolicy'],
): Action | null {
  if (candidates.length === 0) return null;
  if (policy === 'greedy') return candidates[0]!.action;
  if (policy === 'lookahead') return chooseWithLookahead(evalCtx(state, actor, overrides), candidates, overrides).action;
  return candidates[rng.nextInt(candidates.length)]!.action;
}

function rollout(
  state: GameState,
  seat: PlayerIndex,
  overrides: DeepPartial<Cfg> | undefined,
  rng: ReturnType<typeof createRng>,
): number {
  const cfg = evalCtx(state, seat, overrides).cfg.mcts;
  let current = state;
  for (let ply = 0; ply < cfg.depth && current.phase !== 'game-over'; ply++) {
    const actor = actorOf(current);
    if (actor === null) break;
    if (current.pending?.kind === 'charge') {
      current = applyAction(current, { type: 'decline-charge' }, { assumeLegal: true });
      continue;
    }
    if (current.turnHold !== null) {
      current = applyAction(current, { type: 'confirm-turn' }, { assumeLegal: true });
      continue;
    }
    if (actor !== seat && cfg.opponentMode === 'pass' && current.phase === 'action') {
      const currentBooster = current.players[actor]!.booster;
      const booster = current.round >= 6
        ? null
        : current.board.boosters.find((id) => id !== currentBooster) ?? null;
      current = applyAction(current, { type: 'pass', booster }, { assumeLegal: true });
      continue;
    }
    const legal = enumerateActions(current, actor);
    if (legal.length === 0) {
      const settled = settleSetupSkips(current);
      if (settled === current) break;
      current = settled;
      continue;
    }
    const candidates = pruneCandidates(
      evalCtx(current, actor, overrides),
      scoredActions(evalCtx(current, actor, overrides), legal),
    ).slice(0, cfg.rolloutBranch);
    const action = selectRolloutAction(current, actor, candidates, rng, overrides, cfg.rolloutPolicy) ?? legal[0]!;
    try {
      current = applyAction(current, action, { assumeLegal: true });
    } catch {
      break;
    }
  }
  return utility(current, seat, overrides);
}

export function mctsWindowEnabled(state: GameState, cfg: Cfg): boolean {
  return cfg.mcts.enabled && state.phase === 'action' && state.pending === null && state.turnHold === null &&
    (cfg.mcts.maxRound === 0 || state.round <= cfg.mcts.maxRound);
}

export interface MctsResult {
  action: Action;
  value: number;
  nodes: number;
  staticScore: number;
  baselineVisits: number;
}

/** 根节点 UCB + 固定种子的引导式 rollout；可选真实前瞻先验与同口径模拟回退。 */
export function chooseWithMcts(
  state: GameState,
  seat: PlayerIndex,
  scored: ScoredAction[],
  overrides?: DeepPartial<Cfg>,
): MctsResult {
  const cfg = evalCtx(state, seat, overrides).cfg.mcts;
  const candidates = pruneCandidates(evalCtx(state, seat, overrides), scored).slice(0, cfg.rootCap);
  const firstFederation = scored.find((s) => s.action.type === 'form-federation');
  if (firstFederation !== undefined && !candidates.some((s) => s.action === firstFederation.action)) {
    candidates.push(firstFederation);
  }
  const ctx = evalCtx(state, seat, overrides);
  const stats: RootStats[] = candidates.map((c) => ({
    action: c.action,
    staticScore: c.score,
    prior: cfg.priorWeight > 0 || cfg.baselineGuard
      ? chooseWithLookahead(ctx, [c], overrides).value
      : 0,
    visits: 0,
    total: 0,
  }));
  const baseline = cfg.baselineGuard ? chooseWithLookahead(ctx, scored, overrides) : null;
  if (baseline !== null && !stats.some((candidate) => candidate.action === baseline.action)) {
    stats.push({ action: baseline.action, staticScore: baseline.staticScore, prior: baseline.value, visits: 0, total: 0 });
  }
  const baselineCandidate = baseline === null ? undefined : stats.find((candidate) => candidate.action === baseline.action)!;
  const rootStates = new Map<Action, GameState>();
  const rootOutcomes = cfg.rolloutPolicy === 'random' ? null : new Map<Action, number>();
  const mean = (candidate: RootStats): number =>
    (candidate.total + candidate.prior * cfg.priorWeight) / (candidate.visits + cfg.priorWeight);
  let completed = 0;
  for (let iteration = 0; iteration < cfg.iterations && stats.length > 0; iteration++) {
    let selected = stats.find((s) => s.visits === 0);
    if (selected === undefined) {
      let bestUcb = -Infinity;
      for (const candidate of stats) {
        const ucb = mean(candidate) + cfg.exploration * Math.sqrt(Math.log(iteration + 1) / candidate.visits);
        if (ucb > bestUcb) {
          bestUcb = ucb;
          selected = candidate;
        }
      }
    }
    const root = selected!;
    try {
      let after = rootStates.get(root.action);
      if (after === undefined) {
        after = applyAction(state, root.action, { assumeLegal: true });
        rootStates.set(root.action, after);
      }
      const seed = (
        state.rngState ^ Math.imul(iteration + 17, 0x85ebca6b) ^ Math.imul(seat + 1, 0x9e3779b9)
      ) >>> 0;
      let value = rootOutcomes?.get(root.action);
      if (value === undefined) {
        value = rollout(after, seat, overrides, createRng(seed));
        rootOutcomes?.set(root.action, value);
      }
      root.visits++;
      root.total += value;
      completed++;
    } catch {
      root.visits++;
      root.total -= 1_000_000;
    }
  }
  let best: RootStats | undefined;
  let bestValue = -Infinity;
  for (const candidate of stats) {
    if (candidate.visits === 0) continue;
    const value = mean(candidate) + candidate.staticScore * cfg.rootStaticWeight;
    if (value > bestValue || (value === bestValue && candidate.staticScore > (best?.staticScore ?? -Infinity))) {
      best = candidate;
      bestValue = value;
    }
  }
  if (baseline !== null && baselineCandidate !== undefined && (best === undefined || mean(best) < mean(baselineCandidate) + cfg.baselineMargin)) {
    return { action: baseline.action, value: baseline.value, nodes: completed, staticScore: baseline.staticScore, baselineVisits: baselineCandidate.visits };
  }
  const fallback = scored[0]!;
  return best === undefined
    ? { action: fallback.action, value: fallback.score, nodes: completed, staticScore: fallback.score, baselineVisits: baselineCandidate?.visits ?? 0 }
    : { action: best.action, value: bestValue, nodes: completed, staticScore: best.staticScore, baselineVisits: baselineCandidate?.visits ?? 0 };
}
