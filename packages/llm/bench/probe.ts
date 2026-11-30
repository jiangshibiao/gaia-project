/**
 * 决策探针：打印指定座位 R1-R3 每个主行动决策的 Top 候选及组 pv 分解，
 * 看清 AI 为什么选散点而不是聚拢。
 *
 *   npx vite-node packages/llm/bench/probe.ts [seed] [seat]
 */
import {
  applyAction,
  federationPvOf,
  enumerateActions,
  hexesWithin,
  colonizedHexes,
  minDistanceToAny,
  newGame,
  settleSetupSkips,
  stableStringify,
  type Action,
  type FactionId,
  type GameState,
  type HexKey,
  type PlayerIndex,
} from '@gaia/engine';
import { createAgent } from '../src/agents/registry.js';
import { EVAL_OVERRIDES } from '../src/agents/eval.js';
import type { DecidingAgent } from '../src/decision.js';
import { evalCtx } from '../src/heuristic2/context.js';
import { mergeCfg, type Cfg, type DeepPartial } from '../src/heuristic2/cfg.js';
import { advancedTileOpportunity } from '../src/heuristic2/position.js';
import { scoreAction } from '../src/heuristic2/score.js';
import { chooseWithLookahead, pruneCandidates, scoredActions } from '../src/heuristic2/lookahead.js';

function actingPlayer(state: GameState): PlayerIndex {
  const pending = state.pending;
  if (pending !== null) {
    return pending.kind === 'charge' ? pending.queue[0]!.player : pending.player;
  }
  if (state.turnHold !== null) return state.turnHold;
  if (state.phase === 'setup') return state.setupQueue[0]!;
  return state.currentPlayerIdx;
}

function groupPv(state: GameState, seat: PlayerIndex, hex: HexKey, extra: number): number {
  let pv = extra;
  for (const h of hexesWithin(state.map, hex, 2)) {
    pv += federationPvOf(state, seat, h);
  }
  return pv;
}

async function main(): Promise<void> {
  const seed = Number(process.argv[2] ?? 8);
  const target = Number(process.argv[3] ?? 3) as PlayerIndex;
  const maxRound = Number(process.argv[4] ?? 3);
  const rawTune = process.env['GAIA_TUNE_EVAL'];
  const overrides = mergeCfg(
    EVAL_OVERRIDES,
    rawTune !== undefined && rawTune !== '' ? JSON.parse(rawTune) as DeepPartial<Cfg> : {},
  );
  const factions = (process.env['GAIA_BENCH_FACTIONS']?.split(',') ??
    ['terrans', 'xenos', 'geodens', 'itars']) as FactionId[];
  let state = newGame({
    playerCount: 4,
    seed,
    factions,
    lostFleet: true,
  });
  const agents: DecidingAgent[] = [0, 1, 2, 3].map((seat) =>
    createAgent('builtin:eval', { seat: seat as PlayerIndex }),
  );
  for (let steps = 0; steps < 20000; steps++) {
    if (state.phase === 'game-over') break;
    if (state.round > maxRound) break;
    const actor = actingPlayer(state);
    const legal = enumerateActions(state, actor);
    if (legal.length === 0) {
      const settled = settleSetupSkips(state);
      if (settled === state) break;
      state = settled;
      continue;
    }
    if (actor === target) {
      const ctx = evalCtx(state, actor, overrides);
      if (process.env.SETUP_DETAIL === '1' && state.phase === 'setup') {
        const own = colonizedHexes(state.map, actor);
        console.log('SETUP_DETAIL', JSON.stringify(legal.flatMap((candidate) => {
          if (candidate.type !== 'place-initial-mine') return [];
          const distance = own.length === 0 ? null : minDistanceToAny(state.map, own, candidate.hex);
          const opponents = hexesWithin(state.map, candidate.hex, 2).filter((hex) =>
            state.map[hex]?.building !== undefined && state.map[hex]?.building?.player !== actor,
          ).length;
          return [{ hex: candidate.hex, distance, opponents, nearPv: groupPv(state, actor, candidate.hex, 1) }];
        })));
      }
      const scored = scoredActions(ctx, legal);
      const main = scored.filter(
        (s) => !['free-conversion', 'burn', 'charge', 'decline-charge'].includes(s.action.type),
      ).slice(0, 5);
      console.log(`\n[R${state.round}] P${actor} 资源 ${JSON.stringify(ctx.me.resources)} 魔力 ${ctx.me.power.bowl1}/${ctx.me.power.bowl2}/${ctx.me.power.bowl3}`);
      for (const s of main.slice(0, 4)) {
        const a = s.action as Action & { hex?: HexKey; to?: string };
        const gpv = a.hex !== undefined ? ` 组pv=${groupPv(state, actor, a.hex, 1)}` : '';
        const look = chooseWithLookahead(ctx, [s], overrides).value;
        console.log(`  ${s.action.type}${a.hex !== undefined ? `@${a.hex}` : ''}${a.to !== undefined ? `→${a.to}` : ''}${gpv} 分=${s.score.toFixed(1)} 前瞻=${look.toFixed(1)}`);
      }
      for (const s of scoredActions(ctx, legal).filter((x) => x.action.type === 'upgrade' && x.action.to === 'pi').slice(0, 2)) {
        const look = chooseWithLookahead(ctx, [s], overrides).value;
        console.log(`  [PI候选] ${(s.action as { hex: HexKey }).hex} 分=${s.score.toFixed(1)} 前瞻=${look.toFixed(1)}`);
      }
      if (process.env.AUDIT_AMBAS === '1') {
        const best = chooseWithLookahead(ctx, scored, overrides).value;
        for (const s of scoredActions(ctx, legal).filter((x) => x.action.type === 'special-action' && x.action.action === 'ambas-swap')) {
          const look = chooseWithLookahead(ctx, [s], overrides).value;
          console.log(`  [Ambas swap] ${stableStringify(s.action)} 分=${s.score.toFixed(1)} 前瞻=${look.toFixed(1)} 差距=${(best - look).toFixed(1)}`);
        }
      }
      if (process.argv.includes('--academy')) {
        const all = scoredActions(ctx, legal);
        const kept = new Set(pruneCandidates(ctx, all).map((s) => s.index));
        for (const to of ['ac1', 'ac2'] as const) {
          const s = all.find((x) => x.action.type === 'upgrade' && x.action.to === to);
          if (s === undefined) continue;
          const look = chooseWithLookahead(ctx, [s], overrides).value;
          console.log(`  [学院候选] ${to} 分=${s.score.toFixed(1)} 前瞻=${look.toFixed(1)} 被剪枝=${!kept.has(s.index)}`);
        }
      }
      if (process.argv.includes('--pi-bridge') && state.pending === null && state.turnHold === null && ctx.me.buildings.pi > 0) {
        for (const conversion of ['q-o', 'pw3-o'] as const) {
          const free: Action = { type: 'free-conversion', conversion };
          if (!legal.some((a) => a.type === 'free-conversion' && a.conversion === conversion)) continue;
          const next = applyAction(state, free);
          const nextCtx = evalCtx(next, actor, overrides);
          const pi = scoredActions(nextCtx, enumerateActions(next, actor))
            .filter((s) => s.action.type === 'upgrade' && s.action.to === 'pi')[0];
          if (pi === undefined) continue;
          const look = chooseWithLookahead(nextCtx, [pi], overrides).value;
          const current = chooseWithLookahead(ctx, scoredActions(ctx, legal), overrides).value;
          const bridge = scoreAction(ctx, free) + look;
          console.log(`  [PI桥] ${conversion} 免费分=${scoreAction(ctx, free).toFixed(1)} PI分=${pi.score.toFixed(1)} 桥值=${bridge.toFixed(1)} 当前=${current.toFixed(1)} ${stableStringify(pi.action)}`);
        }
      }
      // 联邦候选单独打印（看被什么压过）。
      const feds = scored.filter((x) => x.action.type === 'form-federation');
      for (const f of feds.slice(0, 3)) {
        const a = f.action as { hexes?: unknown[]; satellites?: unknown[]; token?: string };
        console.log(`  [联邦候选] ${a.token} 组=${a.hexes?.length}hex 卫星=${a.satellites?.length} 分=${f.score.toFixed(1)}`);
      }
      // 高级片候选单独打印（看被什么压过）。
      const advs = scoredActions(ctx, legal).filter(
        (s) => (s.action as { advTechTile?: unknown }).advTechTile !== undefined,
      );
      for (const s of advs.slice(0, 3)) {
        const look = chooseWithLookahead(ctx, [s], overrides).value;
        console.log(`  [高级片候选] ${stableStringify(s.action)} 分=${s.score.toFixed(1)} 前瞻=${look.toFixed(1)}`);
      }
      if (advs.length > 0) {
        const advancedNext = applyAction(state, advs[0]!.action, { assumeLegal: true });
        console.log(`  [高级机会叶值] ${advancedTileOpportunity(evalCtx(advancedNext, actor, overrides)).toFixed(2)}`);
        const alternatives = scoredActions(ctx, legal)
          .filter((s) => (s.action as { techTile?: string | null }).techTile != null)
          .map((s) => ({ s, look: chooseWithLookahead(ctx, [s], overrides).value }))
          .sort((a, b) => b.look - a.look)
          .slice(0, 2);
        for (const { s, look } of alternatives) {
          const next = applyAction(state, s.action, { assumeLegal: true });
          const option = advancedTileOpportunity(evalCtx(next, actor, overrides));
          console.log(`  [标准片替代] ${stableStringify(s.action)} 分=${s.score.toFixed(1)} 前瞻=${look.toFixed(1)} 高级机会叶值=${option.toFixed(2)}`);
        }
      }
    }
    const d = await agents[actor]!.decide(state, actor, legal);
    if (actor === target) {
      const a = d.action as Action & { advTechTile?: string; techTile?: string | null; research?: string | null };
      const extra =
        a.advTechTile !== undefined ? ` 高级片=${a.advTechTile}` :
        a.techTile !== undefined && a.techTile !== null ? ` 标准片=${a.techTile}` : '';
      console.log(`  → 选择: ${d.action.type}${extra}${a.research != null ? ` 升轨=${a.research}` : ''} ${stableStringify(d.action)}`);
    }
    state = applyAction(state, d.action);
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
