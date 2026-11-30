/**
 * 诊断工具：打一局 v2 内战，打印每座位终局面貌 + 行动类型直方图 +
 * 联邦/高级片的"枚举机会 vs 实际选择"统计，定位"分低在哪"。
 *
 *   npx vite-node packages/llm/bench/diagnose.ts [seed] [--no-lf] [--heuristic2] [--fed-trace] [--adv-trace]
 */
import {
  applyAction,
  federationPvOf,
  countUnits,
  enumerateActions,
  FEDERATION_TOKENS,
  FINAL_RANK_VP,
  FINAL_SCORING,
  finalCount,
  hexKey,
  hexNeighbors,
  newGame,
  parseHexKey,
  settleSetupSkips,
  type Action,
  type FactionId,
  type GameState,
  type HexKey,
  type PlayerIndex,
} from '@gaia/engine';
import { createAgent } from '../src/agents/registry.js';
import type { DecidingAgent } from '../src/decision.js';
import { EVAL_OVERRIDES } from '../src/agents/eval.js';
import { mergeCfg, type Cfg, type DeepPartial } from '../src/heuristic2/cfg.js';
import { evalCtx } from '../src/heuristic2/context.js';
import { scoredActions } from '../src/heuristic2/lookahead.js';
import { techOutletReadiness, unlockedAdvancedTileValue } from '../src/heuristic2/values.js';

function actingPlayer(state: GameState): PlayerIndex {
  const pending = state.pending;
  if (pending !== null) {
    return pending.kind === 'charge' ? pending.queue[0]!.player : pending.player;
  }
  if (state.turnHold !== null) return state.turnHold;
  if (state.phase === 'setup') return state.setupQueue[0]!;
  return state.currentPlayerIdx;
}

function seatReport(state: GameState, seat: PlayerIndex): string {
  const p = state.players[seat]!;
  const buildings =
    `M${8 - p.buildings.mine} TS${4 - p.buildings.ts} Lab${3 - p.buildings.lab}` +
    ` PI${p.buildings.pi === 0 ? 1 : 0} AC${(p.buildings.ac1 === 0 ? 1 : 0) + (p.buildings.ac2 === 0 ? 1 : 0)}`;
  const research = Object.entries(p.research)
    .map(([t, l]) => `${t}=${l}`)
    .join(' ');
  const r = p.resources;
  return (
    `P${seat} ${p.faction} VP=${p.vp}\n` +
    `  建筑: ${buildings} | 联邦: ${p.federationTokens.map((t) => `${t.id}${t.flipped ? '(翻)' : ''}`).join(',') || '无'} ` +
    `| 星球类型 ${countUnits(state, seat, 'planet-type')} 扇区 ${countUnits(state, seat, 'sector')} ` +
    `盖亚星 ${countUnits(state, seat, 'gaia-planet')} 卫星 ${p.satellites}\n` +
    `  研究: ${research}\n` +
    `  科技片: ${p.techTiles.join(',') || '无'} 高级片: ${p.advTechTiles.map((t) => t.id).join(',') || '无'}\n` +
    `  飞船: ${p.exploredShips.join(',') || '无'} | 圣器: ${p.artifacts.map((a) => a.id).join(',') || '无'}\n` +
    `  资源: ${r.ore}o ${r.credits}c ${r.knowledge}k ${r.qic}q | 魔力 ${p.power.bowl1}/${p.power.bowl2}/${p.power.bowl3} gaia=${p.power.gaia}`
  );
}

/** 终局每座位最大纯邻接联邦组 pv（不含卫星桥）与总 pv。 */
function fedGroupProbe(state: GameState, seat: PlayerIndex): string {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  const own: HexKey[] = [];
  for (const [key, hex] of Object.entries(state.map)) {
    if (hex.building?.player === seat || hex.additionalMine === seat || (hex.planet === 'lost' && hex.satelliteOf === seat)) own.push(key as HexKey);
  }
  for (const k of own) parent.set(k, k);
  for (const k of own) {
    for (const nb of hexNeighbors(parseHexKey(k))) {
      const nbKey = hexKey(nb);
      if (parent.has(nbKey)) parent.set(find(k), find(nbKey));
    }
  }
  const groups = new Map<string, number>();
  let total = 0;
  for (const k of own) {
    const hex = state.map[k]!;
    const pv = federationPvOf(state, seat, k);
    total += pv;
    const r = find(k);
    groups.set(r, (groups.get(r) ?? 0) + pv);
  }
  const max = Math.max(0, ...groups.values());
  return `总pv=${total} 最大邻接组pv=${max} 组数=${groups.size}`;
}

/** VP 构成粗拆（对照人类基准：Feds21/轨道24/高级片16/回合40/booster15/终局18）。 */
function vpBreakdown(state: GameState, seat: PlayerIndex): string {
  const p = state.players[seat]!;
  const trackMs = Object.values(p.research).reduce((sum, level) => sum + Math.max(0, level - 2) * 4, 0);
  let fedVp = 0;
  for (const t of p.federationTokens) fedVp += FEDERATION_TOKENS[t.id].vp;
  let finalVp = 0;
  for (const tileId of state.board.finalScoring) {
    const def = FINAL_SCORING[tileId];
    if (def === undefined) continue;
    const counts = state.players.map((_, i) => finalCount(state, i, def.condition));
    const mine = counts[seat]!;
    if (mine === 0) continue;
    const better = counts.filter((c) => c > mine).length;
    const ties = counts.filter((c) => c === mine).length;
    const slice = FINAL_RANK_VP.slice(better, better + ties);
    finalVp += Math.floor(slice.reduce((s, v) => s + v, 0) / Math.max(1, slice.length));
  }
  const resourceVp = Math.floor((p.resources.ore + p.resources.credits + p.resources.knowledge) / 3);
  const trickle = p.vp - trackMs - fedVp - finalVp - resourceVp;
  return (
    `VP构成: 局内(回合板/行动/QIC等)=${trickle} 联邦标记=${fedVp} 轨道里程碑=${trackMs} ` +
    `终局板=${finalVp} 资源折算=${resourceVp} | 合计=${p.vp}`
  );
}

async function main(): Promise<void> {
  const seed = Number(process.argv[2] ?? 1);
  const lostFleet = !process.argv.includes('--no-lf');
  const factions = (process.env['GAIA_BENCH_FACTIONS']?.split(',') ??
    ['terrans', 'xenos', 'geodens', 'itars']) as FactionId[];
  let state = newGame({
    playerCount: 4,
    seed,
    factions,
    lostFleet,
  });
  const agent = process.argv.includes('--heuristic2') ? 'heuristic2' : 'eval';
  const rawTune = process.env['GAIA_TUNE_EVAL'];
  const overrides = mergeCfg(
    EVAL_OVERRIDES,
    rawTune !== undefined && rawTune !== '' ? JSON.parse(rawTune) as DeepPartial<Cfg> : {},
  );
  const fedTrace = agent === 'eval' && process.argv.includes('--fed-trace');
  const advTrace = agent === 'eval' && process.argv.includes('--adv-trace');
  const agents: DecidingAgent[] = [0, 1, 2, 3].map((seat) =>
    createAgent(`builtin:${agent}`, { seat: seat as PlayerIndex }),
  );
  // 统计：每座位行动类型计数；联邦/高级片的枚举机会 vs 选择。
  const hist: Record<string, number>[] = [{}, {}, {}, {}];
  const fedChance = [0, 0, 0, 0];
  const fedTaken = [0, 0, 0, 0];
  const advChance = [0, 0, 0, 0];
  const advTaken = [0, 0, 0, 0];
  const gaiaChance = [0, 0, 0, 0];
  const gaiaTaken = [0, 0, 0, 0];
  const shipChance = [0, 0, 0, 0];
  const shipTaken = [0, 0, 0, 0];
  const firstGreen: (number | null)[] = [null, null, null, null];
  const greenAtR4 = [false, false, false, false];
  const firstL4: (number | null)[] = [null, null, null, null];
  let steps = 0;
  let lastRound = 0;
  for (; steps < 20000; steps++) {
    if (state.phase === 'game-over') break;
    if (state.round !== lastRound) {
      lastRound = state.round;
      const pw = state.players
        .map((p) => `b${p.power.bowl1 + p.power.bowl2 + p.power.bowl3}${p.power.gaia > 0 ? `+g${p.power.gaia}` : ''}`)
        .join(' ');
      console.log(`[R${state.round}] 魔力总存量: ${pw}`);
    }
    for (const p of state.players) {
      const seat = state.players.indexOf(p);
      if (firstGreen[seat] === null && p.federationTokens.some((t) => !t.flipped && FEDERATION_TOKENS[t.id].flippable)) {
        firstGreen[seat] = state.round;
      }
      if (state.round >= 4 && p.federationTokens.some((t) => !t.flipped && FEDERATION_TOKENS[t.id].flippable)) {
        greenAtR4[seat] = true;
      }
      if (firstL4[seat] === null && Object.values(p.research).some((level) => level >= 4)) {
        firstL4[seat] = state.round;
      }
    }
    const actor = actingPlayer(state);
    const legal = enumerateActions(state, actor);
    if (legal.length === 0) {
      const settled = settleSetupSkips(state);
      if (settled === state) break;
      state = settled;
      continue;
    }
    if (legal.some((a: Action) => a.type === 'form-federation')) fedChance[actor]!++;
    if (legal.some((a: Action) => (a as { advTechTile?: unknown }).advTechTile !== undefined)) advChance[actor]!++;
    if (legal.some((a: Action) => a.type === 'start-gaia-project')) gaiaChance[actor]!++;
    if (legal.some((a: Action) => a.type === 'explore-ship')) shipChance[actor]!++;
    if (advTrace && state.round <= 3) {
      const p = state.players[actor]!;
      const l4 = Object.values(p.research).some((level) => level >= 4);
      const flip = p.federationTokens.some((t) => !t.flipped && FEDERATION_TOKENS[t.id].flippable);
      const covered = new Set(p.advTechTiles.map((t) => t.covers));
      const cover = p.techTiles.some((t) => !covered.has(t));
      const advanced = legal.filter((a) => (a as { advTechTile?: unknown }).advTechTile !== undefined);
      if ([l4, flip, cover].filter(Boolean).length >= 2 || advanced.length > 0) {
        const ctx = evalCtx(state, actor, overrides);
        const scored = scoredActions(ctx, legal);
        const best = scored.find((s) => !['free-conversion', 'burn', 'charge', 'decline-charge', 'confirm-turn'].includes(s.action.type));
        const adv = scored.find((s) => (s.action as { advTechTile?: unknown }).advTechTile !== undefined);
        console.log(
          `[高级前置] R${state.round} P${actor} L4=${Number(l4)} 票=${Number(flip)} 盖=${Number(cover)} ` +
          `候选=${advanced.length} 高级分=${adv?.score.toFixed(1) ?? '-'} | 首选=${best?.action.type} ${best?.score.toFixed(1)}`,
        );
        if (l4 && flip && cover && advanced.length === 0) {
          console.log(
            `  [高级缺出口] 已解锁板值=${unlockedAdvancedTileValue(ctx).toFixed(1)} ` +
            `出口=${techOutletReadiness(ctx)} 资源=${JSON.stringify(p.resources)}`,
          );
        }
      }
    }
    if (fedTrace && legal.some((a) => a.type === 'form-federation')) {
      const scored = scoredActions(evalCtx(state, actor, overrides), legal);
      const best = scored.find((s) => !['free-conversion', 'burn', 'charge', 'decline-charge', 'confirm-turn'].includes(s.action.type));
      const fed = scored.find((s) => s.action.type === 'form-federation')!;
      const a = fed.action as Extract<Action, { type: 'form-federation' }>;
      console.log(
        `[联邦机会] R${state.round} P${actor} ${a.token} ${a.hexes.length}hex/${a.satellites.length}卫星 ` +
        `联邦分=${fed.score.toFixed(1)} | 首选=${best?.action.type} ${best?.score.toFixed(1)}`,
      );
    }
    const d = await agents[actor]!.decide(state, actor, legal);
    const t = d.action.type;
    hist[actor]![t] = (hist[actor]![t] ?? 0) + 1;
    if (t === 'form-federation') fedTaken[actor]!++;
    if ((d.action as { advTechTile?: unknown }).advTechTile !== undefined) advTaken[actor]!++;
    if (t === 'start-gaia-project') gaiaTaken[actor]!++;
    if (t === 'explore-ship') shipTaken[actor]!++;
    state = applyAction(state, d.action);
  }
  console.log(`seed=${seed} lostFleet=${lostFleet} 步数=${steps}`);
  for (let seat = 0; seat < 4; seat++) {
    console.log(`${seatReport(state, seat)} | 首绿面R${firstGreen[seat] ?? '-'} R4有绿面=${Number(greenAtR4[seat])} 首L4R${firstL4[seat] ?? '-'}`);
    const top = Object.entries(hist[seat]!)
      .sort((a, b) => b[1] - a[1])
      .map(([t, n]) => `${t}×${n}`)
      .join(' ');
    console.log(`  行动: ${top}`);
    console.log(
      `  机会vs选择: 联邦 ${fedChance[seat]}/${fedTaken[seat]} 高级片 ${advChance[seat]}/${advTaken[seat]} 盖亚计划 ${gaiaChance[seat]}/${gaiaTaken[seat]} 上船 ${shipChance[seat]}/${shipTaken[seat]} | ${fedGroupProbe(state, seat)}`,
    );
    console.log(`  ${vpBreakdown(state, seat)}`);
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
