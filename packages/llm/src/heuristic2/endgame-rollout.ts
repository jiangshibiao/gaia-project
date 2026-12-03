import {
  applyAction, cashOutVp, enumerateActions, stableStringify,
  type Action, type GameState, type PlayerIndex,
} from '@gaia/engine';
import { actorOf } from '@gaia/protocol';
import type { AgentInstance, DecideInput } from '../agents/contract.js';
import type { Cfg, DeepPartial } from './cfg.js';
import type { EvalCtx } from './context.js';
import { chooseWithLookahead, pruneCandidates, scoredActions } from './lookahead.js';
import { endgamePurchase } from './payment.js';

export type R6RolloutCfg = Cfg['leaf']['endgameRollout'];
type BaseAgentFactory = (seat: PlayerIndex) => AgentInstance;

function decideSync(agent: AgentInstance, input: DecideInput): Action {
  const result = agent.decide(input);
  if (result instanceof Promise) throw new Error('endgameRollout 仅支持同步估价插件');
  return result;
}

/** R5 已决定直接 Pass 且飞船 VP 计分格仍合法时，比较立即兑现与留 QIC 到 R6 的真实终分；仅严格更高才改选。 */
export function betterShipVpBeforePass(
  state: GameState,
  seat: PlayerIndex,
  selectedPass: Action,
  legal: readonly Action[],
  createBaseAgent: BaseAgentFactory,
): Action | null {
  if (state.round !== 5 || !state.config.lostFleet || state.phase !== 'action' ||
      state.pending !== null || state.turnHold !== null || selectedPass.type !== 'pass') return null;
  const shipVps = legal.filter(a =>
    a.type === 'ship-action' && (a.action === 'ship-vp-per-tech' || a.action === 'ship-vp-per-planet'));
  if (shipVps.length === 0) return null;
  const vpPass = playoutR6ToEnd(state, seat, createBaseAgent, [selectedPass]);
  let best: Action | null = null;
  let bestVp = vpPass;
  for (const candidate of shipVps) {
    const vp = playoutR6ToEnd(state, seat, createBaseAgent, [candidate]);
    if (vp > bestVp + 1e-6) {
      bestVp = vp;
      best = candidate;
    }
  }
  return best;
}

/** 从当前局面真实推演到终局（先强制执行前缀序列，随后四家均走基线策略），返回 seat 的精确终分。 */
export function playoutR6ToEnd(
  start: GameState,
  seat: PlayerIndex,
  createBaseAgent: BaseAgentFactory,
  first?: Action | readonly Action[],
): number {
  let s = start;
  const agents = s.players.map((_, i) => createBaseAgent(i as PlayerIndex));
  if (first !== undefined) {
    const prefix = Array.isArray(first) ? first : [first];
    for (const stepAction of prefix) s = applyAction(s, stepAction, { assumeLegal: true });
  }
  for (let step = 0; step < 600 && s.phase !== 'game-over'; step++) {
    const actor = actorOf(s);
    if (actor === null) break;
    const legal = enumerateActions(s, actor);
    if (legal.length === 0) break;
    const action = decideSync(agents[actor]!, { state: s, seat: actor, legal });
    s = applyAction(s, action, { assumeLegal: true });
  }
  return cashOutVp(s, seat);
}

/** 收官单步候选：单步收官前 3、Pass/非 Pass 对照、静态最佳建设与联邦、最佳资源格与船格。 */
export function r6RolloutCandidates(
  ctx: EvalCtx,
  legal: readonly Action[],
  selected: Action,
  overrides: DeepPartial<Cfg> | undefined,
  cap: number,
): Action[] {
  const out: Action[] = [];
  const seen = new Set<string>([stableStringify(selected)]);
  const push = (a: Action | undefined) => {
    if (a === undefined || out.length >= cap) return;
    const key = stableStringify(a);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(a);
    }
  };
  const scored = scoredActions(ctx, [...legal]);
  const ranked = pruneCandidates(ctx, scored)
    .map(c => ({ action: c.action, value: chooseWithLookahead(ctx, [c], overrides).value }))
    .sort((a, b) => b.value - a.value);
  for (const r of ranked.slice(0, 3)) push(r.action);
  const pass = ranked.find(r => r.action.type === 'pass')?.action ?? legal.find(a => a.type === 'pass');
  if (selected.type === 'pass') {
    push(ranked.find(r => r.action.type !== 'pass')?.action);
  } else {
    push(pass);
  }
  push(scored.find(s => s.action.type === 'build-mine' || s.action.type === 'upgrade')?.action);
  push(scored.find(s => s.action.type === 'form-federation')?.action);
  push(scored.find(s => s.action.type === 'power-action' && ['power3', 'power4', 'power5', 'power7'].includes(s.action.action))?.action);
  push(scored.find(s => s.action.type === 'ship-action')?.action);
  return out;
}

/** 单步候选包装为前缀序列；开启 fundedPrefixes 时追加纯收官口径的「免费兑换 → 主行动」筹资链。 */
export function r6RolloutSequences(
  ctx: EvalCtx,
  legal: readonly Action[],
  selectedPrefix: readonly Action[],
  overrides: DeepPartial<Cfg> | undefined,
  cfg: R6RolloutCfg,
): Action[][] {
  const selected = selectedPrefix[0]!;
  const seen = new Set<string>([stableStringify(selectedPrefix)]);
  const out: Action[][] = [];
  for (const a of r6RolloutCandidates(ctx, legal, selected, overrides, cfg.maxCandidates)) {
    const seq = [a];
    const key = stableStringify(seq);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(seq);
    }
  }
  if (cfg.fundedPrefixes) {
    const funded = endgamePurchase(ctx, 0, undefined);
    if (funded !== null && funded.length > 1) {
      const key = stableStringify(funded);
      if (!seen.has(key)) out.push(funded);
    }
  }
  return out;
}

/** 只有当候选前缀序列在完整真实终局推演中严格高于原选序列时才改选。 */
export function chooseWithR6Rollout(
  ctx: EvalCtx,
  legal: readonly Action[],
  selectedPrefix: readonly Action[],
  overrides: DeepPartial<Cfg> | undefined,
  cfg: R6RolloutCfg,
  createBaseAgent: BaseAgentFactory,
): Action[] {
  const candidates = r6RolloutSequences(ctx, legal, selectedPrefix, overrides, cfg);
  if (candidates.length === 0) return [...selectedPrefix];
  const { state, seat } = ctx;
  let bestVp = playoutR6ToEnd(state, seat, createBaseAgent, selectedPrefix);
  let best: Action[] = [...selectedPrefix];
  for (const candidate of candidates) {
    const vp = playoutR6ToEnd(state, seat, createBaseAgent, candidate);
    if (vp > bestVp + 1e-6) {
      bestVp = vp;
      best = candidate;
    }
  }
  return best;
}
