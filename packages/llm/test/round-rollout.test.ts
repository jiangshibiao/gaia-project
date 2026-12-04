import { describe, expect, it } from 'vitest';
import {
  applyAction, createFederationQuote, createRng, enumerateActions, enumeratePass, newGame, settleSetupSkips, stableStringify,
  type Action, type FactionId, type GameState,
} from '@gaia/engine';
import { actorOf } from '@gaia/protocol';
import production, { EVAL_OVERRIDES } from '../src/agents/eval.js';
import { mergeCfg } from '../src/heuristic2/cfg.js';
import { evalCtx } from '../src/heuristic2/context.js';
import { closingValue } from '../src/heuristic2/endgame.js';
import { createEvalPlugin } from '../src/heuristic2/index.js';
import { chooseWithLookahead, scoredActions } from '../src/heuristic2/lookahead.js';
import { advancedTileOpportunity } from '../src/heuristic2/position.js';
import { reevaluateWithRoundRollout, roundHorizonValue } from '../src/heuristic2/round-rollout.js';

function midRound(round = 3): GameState {
  const s = newGame({ playerCount: 4, seed: 11, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
  s.phase = 'action';
  s.round = round;
  s.setupStage = null;
  s.setupQueue = [];
  s.currentPlayerIdx = 0;
  const p = s.players[0]!;
  p.resources = { ore: 6, credits: 12, knowledge: 6, qic: 2 };
  p.power = { ...p.power, bowl1: 3, bowl2: 2, bowl3: 1, gaia: 0, brainstone: 'none' };
  return s;
}

const OFF = mergeCfg(EVAL_OVERRIDES, { lookahead: { roundRollout: { enabled: false } } });
const ON = mergeCfg(EVAL_OVERRIDES, {
  lookahead: { roundRollout: { enabled: true, rootCap: 3, depth: 1, branch: 2, margin: 0 } },
});

describe('轮末推进的去重估值与安全护栏', () => {
  it('一次性与收入标准片不重复计持有价值，Pass 高级片按剩余轮次计价，第 6 轮复用收官估值', () => {
    const state = midRound(3);
    const cfg = evalCtx(state, 0, ON).cfg.lookahead.roundRollout;
    const quote = createFederationQuote();
    const base = structuredClone(state);
    base.players[0]!.techTiles = [];
    base.players[0]!.advTechTiles = [];
    const h0 = roundHorizonValue(base, 0, ON, cfg, quote);

    const onceTile = structuredClone(base);
    onceTile.players[0]!.techTiles = ['tech4'];
    expect(roundHorizonValue(onceTile, 0, ON, cfg, quote) - h0).toBeCloseTo(0, 6);

    const incomeTile = structuredClone(base);
    incomeTile.players[0]!.techTiles = ['tech8'];
    const incomeDelta = roundHorizonValue(incomeTile, 0, ON, cfg, quote) - h0;
    expect(incomeDelta).toBeCloseTo(4 * 3 * cfg.incomeMult, 6);

    const passAdv = structuredClone(base);
    const emptyPlanets = (Object.keys(passAdv.map) as (keyof typeof passAdv.map)[])
      .filter(k => passAdv.map[k]!.planet !== 'empty' && passAdv.map[k]!.building === undefined);
    for (const k of emptyPlanets.slice(0, 2)) passAdv.map[k]!.building = { type: 'lab', player: 0 };
    passAdv.players[0]!.buildings.lab = 1;
    const labValue = roundHorizonValue(passAdv, 0, ON, cfg, quote);
    expect(labValue - h0).toBeGreaterThan(0);
    const withPass = structuredClone(passAdv);
    withPass.players[0]!.advTechTiles = [{ id: 'advtech5', covers: 'tech4' }];
    const withoutOpportunity = (s: GameState) =>
      roundHorizonValue(s, 0, ON, cfg, quote) - advancedTileOpportunity(evalCtx(s, 0, ON)) * 0.5;
    const passValue = withoutOpportunity(withPass) - withoutOpportunity(passAdv);
    expect(passValue).toBeCloseTo(2 * 3 * (3 + 1) * 0.8, 6);

    const r6 = midRound(6);
    expect(roundHorizonValue(r6, 0, ON, cfg, quote)).toBeCloseTo(closingValue(r6, 0, r6, true, true), 6);
  });

  it('轮首估值按剩余轮次计入矿点结构资产，生产配置默认启用且支持行动域多样化根候选', () => {
    const state = midRound(3);
    const empty = (Object.keys(state.map) as (keyof typeof state.map)[])
      .find(k => state.map[k]!.planet !== 'empty' && state.map[k]!.building === undefined)!;
    state.map[empty]!.building = { type: 'mine', player: 0 };
    const quote = createFederationQuote();
    const noAsset = mergeCfg(ON, { lookahead: { roundRollout: { mineAssetMult: 0 } } });
    const withAsset = mergeCfg(ON, { lookahead: { roundRollout: { mineAssetMult: 0.5 } } });
    const c0 = evalCtx(state, 0, noAsset).cfg;
    const c1 = evalCtx(state, 0, withAsset).cfg;
    const delta = roundHorizonValue(state, 0, withAsset, c1.lookahead.roundRollout, quote) -
      roundHorizonValue(state, 0, noAsset, c0.lookahead.roundRollout, quote);
    expect(delta).toBeCloseTo(c0.mine.base * 0.5 * 1, 6);

    const r5 = midRound(5);
    r5.map[empty]!.building = { type: 'mine', player: 0 };
    const d5 = roundHorizonValue(r5, 0, withAsset, c1.lookahead.roundRollout, quote) -
      roundHorizonValue(r5, 0, noAsset, c0.lookahead.roundRollout, quote);
    expect(d5).toBeCloseTo(c0.mine.base * 0.5 / 3, 6);

    const prod = evalCtx(state, 0, EVAL_OVERRIDES).cfg.lookahead.roundRollout;
    expect(prod.mineAssetMult).toBe(0.5);
    expect(prod.diverseRoots).toBe(false);

    const div = mergeCfg(EVAL_OVERRIDES, { lookahead: { roundRollout: { diverseRoots: true } } });
    const divCtx = evalCtx(state, 0, div);
    const legal = enumerateActions(state, 0);
    const normal = chooseWithLookahead(divCtx, scoredActions(divCtx, legal), div);
    const reviewed = reevaluateWithRoundRollout(divCtx, scoredActions(divCtx, legal), normal, div);
    expect(legal.some(a => stableStringify(a) === stableStringify(reviewed.action))).toBe(true);
  });

  it('轮首估值按轨道 L2–L4 计入进度承诺（L5 封顶），默认关闭且生产启用', () => {
    const state = midRound(3);
    const p = state.players[0]!;
    p.research = { terra: 0, nav: 0, int: 0, gaia: 0, eco: 0, sci: 0 };
    const quote = createFederationQuote();
    const off = mergeCfg(ON, { lookahead: { roundRollout: { researchCommitMult: 0 } } });
    const on = mergeCfg(ON, { lookahead: { roundRollout: { researchCommitMult: 1 } } });
    const offCfg = evalCtx(state, 0, off).cfg;
    const onCfg = evalCtx(state, 0, on).cfg;
    const commit = onCfg.research.levelCommit;
    expect(commit).toBeGreaterThan(0);

    for (const [lvl, steps] of [[0, 0], [1, 0], [2, 1], [3, 2], [4, 3], [5, 3]] as const) {
      const s = structuredClone(state);
      s.players[0]!.research = { terra: lvl, nav: lvl, int: lvl, gaia: lvl, eco: lvl, sci: lvl };
      const delta = roundHorizonValue(s, 0, on, onCfg.lookahead.roundRollout, quote) -
        roundHorizonValue(s, 0, off, offCfg.lookahead.roundRollout, quote);
      expect(delta).toBeCloseTo(6 * steps * commit, 6);
    }

    expect(evalCtx(state, 0).cfg.lookahead.roundRollout.researchCommitMult).toBe(0);
    expect(evalCtx(state, 0, EVAL_OVERRIDES).cfg.lookahead.roundRollout.researchCommitMult).toBe(1);
  });

  it('默认关闭时原样返回；开启时仅在护栏内改选且不修改输入局面', () => {
    const state = midRound(3);
    const before = stableStringify(state);
    const legal = enumerateActions(state, 0);
    const offCtx = evalCtx(state, 0, OFF);
    const normal = chooseWithLookahead(offCtx, scoredActions(offCtx, legal), OFF);
    expect(reevaluateWithRoundRollout(offCtx, scoredActions(offCtx, legal), normal, OFF)).toBe(normal);

    const onCtx = evalCtx(state, 0, ON);
    const reviewed = reevaluateWithRoundRollout(onCtx, scoredActions(onCtx, legal), normal, ON);
    expect(legal.some(a => stableStringify(a) === stableStringify(reviewed.action))).toBe(true);
    expect(stableStringify(state)).toBe(before);

    const hugeMargin = mergeCfg(EVAL_OVERRIDES, {
      lookahead: { roundRollout: { enabled: true, margin: 1e9 } },
    });
    const marginCtx = evalCtx(state, 0, hugeMargin);
    expect(reevaluateWithRoundRollout(marginCtx, scoredActions(marginCtx, legal), normal, hugeMargin)).toBe(normal);

    const zeroLoss = mergeCfg(EVAL_OVERRIDES, {
      lookahead: { roundRollout: { enabled: true, rootCap: 4, depth: 1, branch: 2, margin: 0, maxLoss: 0 } },
    });
    const lossCtx = evalCtx(state, 0, zeroLoss);
    const guarded = reevaluateWithRoundRollout(lossCtx, scoredActions(lossCtx, legal), normal, zeroLoss);
    expect(guarded.value).toBeGreaterThanOrEqual(normal.value);
  });

  it('maxLoss=20 护栏保留单步损失 8–20 的多手铺垫候选（真实对局 R1 Xenos 爬 eco 案例）', async () => {
    expect(evalCtx(midRound(3), 0, EVAL_OVERRIDES).cfg.lookahead.roundRollout.maxLoss).toBe(20);
    const pool: FactionId[] = [
      'terrans', 'lantids', 'xenos', 'gleens', 'taklons', 'ambas', 'hadsch-hallas',
      'ivits', 'geodens', 'baltaks', 'firaks', 'bescods', 'nevlas', 'itars',
      'tinkeroids', 'darkanians', 'moweyds', 'space-giants',
    ];
    let state = settleSetupSkips(newGame({
      playerCount: 4, seed: 230101, factions: createRng(230101 * 7919 + 17).shuffle(pool).slice(0, 4), lostFleet: true,
    }));
    const depthTwoPlugin = createEvalPlugin({
      meta: { name: 'eval-depth2-fixture', version: '0.0.0', description: 'maxLoss fixture', author: 'test' },
      overrides: mergeCfg(EVAL_OVERRIDES, { lookahead: { roundRollout: { depth: 2 } } }),
    });
    const agents = state.players.map((_, seat) => depthTwoPlugin.create({ seat }));
    for (let step = 0; step < 59; step++) {
      const seat = actorOf(state)!;
      const legal = enumerateActions(state, seat);
      state = applyAction(state, await agents[seat]!.decide({ state, seat, legal }), { assumeLegal: true });
    }
    expect(state.round).toBe(1);
    expect(actorOf(state)).toBe(1);
    const before = stableStringify(state);
    const legal = enumerateActions(state, 1);
    const zeroMargin = mergeCfg(EVAL_OVERRIDES, { lookahead: { roundRollout: { margin: 0 } } });
    const tight = mergeCfg(zeroMargin, { lookahead: { roundRollout: { maxLoss: 8 } } });
    const relaxed = mergeCfg(zeroMargin, { lookahead: { roundRollout: { maxLoss: 20 } } });
    const normal = chooseWithLookahead(evalCtx(state, 1, zeroMargin), scoredActions(evalCtx(state, 1, zeroMargin), legal), zeroMargin);
    expect(normal.action.type).toBe('explore-ship');
    const tightChoice = reevaluateWithRoundRollout(evalCtx(state, 1, tight), scoredActions(evalCtx(state, 1, tight), legal), normal, tight);
    const relaxedChoice = reevaluateWithRoundRollout(evalCtx(state, 1, relaxed), scoredActions(evalCtx(state, 1, relaxed), legal), normal, relaxed);
    expect(tightChoice.action.type).toBe('explore-ship');
    expect(relaxedChoice.action).toEqual({ type: 'research', track: 'eco' });
    expect(stableStringify(state)).toBe(before);
  });

  it('正式生产配置已从第 1 轮启用轮末推进，且入口返回可执行合法行动', async () => {
    const state = midRound(3);
    const prodRollout = evalCtx(state, 0, EVAL_OVERRIDES).cfg.lookahead.roundRollout;
    expect(prodRollout.enabled).toBe(true);
    expect(prodRollout.minRound).toBe(1);
    expect(prodRollout.depth).toBe(3);

    const r1 = midRound(1);
    const r1Legal = enumerateActions(r1, 0);
    const r1Ctx = evalCtx(r1, 0, EVAL_OVERRIDES);
    const r1Normal = chooseWithLookahead(r1Ctx, scoredActions(r1Ctx, r1Legal), EVAL_OVERRIDES);
    const r1Reviewed = reevaluateWithRoundRollout(r1Ctx, scoredActions(r1Ctx, r1Legal), r1Normal, EVAL_OVERRIDES);
    expect(r1Legal.some(a => stableStringify(a) === stableStringify(r1Reviewed.action))).toBe(true);

    const legal = enumerateActions(state, 0);
    const agent = production.create({ seat: 0 });
    const action: Action = await agent.decide({ state, seat: 0, legal });
    expect(legal.some(a => stableStringify(a) === stableStringify(action))).toBe(true);
    expect(() => applyAction(state, action)).not.toThrow();
  });

  it('enumeratePass 在干净、持闸、待决与已跳过局面下与全量枚举的 pass 子集完全一致', () => {
    const clean = midRound(3);
    const passSubset = (s: GameState) => enumerateActions(s, 0).filter(a => a.type === 'pass');
    expect(enumeratePass(clean, 0)).toEqual(passSubset(clean));
    expect(enumeratePass(clean, 0).length).toBeGreaterThan(0);

    const held = structuredClone(clean);
    held.turnHold = 0;
    expect(passSubset(held)).toEqual([]);

    const pending = structuredClone(clean);
    pending.pending = { kind: 'charge', queue: [{ player: 0, amount: 1, vpCost: 0 }] };
    expect(passSubset(pending)).toEqual([]);

    const passed = structuredClone(clean);
    passed.passedPlayers = [0];
    expect(passSubset(passed)).toEqual([]);

    const r6 = midRound(6);
    expect(enumeratePass(r6, 0)).toEqual([{ type: 'pass', booster: null }]);
    expect(enumeratePass(r6, 0)).toEqual(passSubset(r6));
  });
});
