import { describe, expect, it } from 'vitest';
import {
  applyAction, BOARD_ACTIONS, enumerateActions, hexDistance, mapNeighbors, newGame, parseHexKey, stableStringify,
  type Action, type GameState, type HexKey, type PlayerIndex,
} from '@gaia/engine';
import { EVAL_OVERRIDES } from '../src/agents/eval.js';
import { mergeCfg } from '../src/heuristic2/cfg.js';
import { evalCtx } from '../src/heuristic2/context.js';
import { betterShipVpBeforePass, chooseWithR6Rollout, playoutR6ToEnd, r6RolloutCandidates } from '../src/heuristic2/endgame-rollout.js';
import { createEvalPlugin } from '../src/heuristic2/index.js';

const pass: Action = { type: 'pass', booster: null };

function twoMineFederationRound6(): { state: GameState; mines: HexKey[] } {
  const state = newGame({ playerCount: 4, seed: 11, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
  state.phase = 'action';
  state.round = 6;
  state.setupStage = null;
  state.setupQueue = [];
  state.currentPlayerIdx = 0;
  state.passedPlayers = [1, 2, 3];
  state.turnHold = null;
  state.pending = null;
  for (const cell of Object.values(state.map)) {
    delete cell.building;
    cell.federations = [];
    delete cell.satelliteOf;
    delete cell.additionalMine;
  }
  state.board.ships = [];
  state.board.roundScoring = ['score1', 'score1', 'score1', 'score1', 'score1', 'score1'];
  state.board.boardActionsUsed = [];
  for (const id of Object.keys(state.board.federationTokens)) state.board.federationTokens[id] = 0;
  state.board.federationTokens.fed2 = 1;

  const keys = Object.keys(state.map) as HexKey[];
  const anchor = keys.find(k =>
    state.map[k]!.sector !== 'interspace' && !state.map[k]!.deepSpace &&
    mapNeighbors(state.map, k).length === 6 &&
    mapNeighbors(state.map, k).filter(n => state.map[n]!.sector !== 'interspace' && !state.map[n]!.deepSpace).length >= 5,
  )!;
  const ring = mapNeighbors(state.map, anchor).filter(n => state.map[n]!.sector !== 'interspace' && !state.map[n]!.deepSpace);
  const [labHex, tsHex, m1, m2] = [anchor, ring[0]!, ring[1]!, ring[2]!] as [HexKey, HexKey, HexKey, HexKey];
  for (const h of [labHex, tsHex, m1, m2]) {
    state.map[h]!.planet = 'terra';
    delete state.map[h]!.ship;
  }
  state.map[labHex]!.building = { type: 'lab', player: 0 };
  state.map[tsHex]!.building = { type: 'ts', player: 0 };
  expect(hexDistance(parseHexKey(m1), parseHexKey(m2))).toBeLessThanOrEqual(2);

  const p = state.players[0]!;
  p.vp = 40;
  p.buildings = { mine: 8, ts: 3, lab: 2, pi: 1, ac1: 1, ac2: 1 };
  p.resources = { ore: 6, credits: 10, knowledge: 0, qic: 0 };
  p.power = { bowl1: 0, bowl2: 0, bowl3: 0, gaia: 0, brainstone: 'none' };
  p.federationTokens = [];
  p.techTiles = [];
  p.advTechTiles = [];
  p.exploredShips = [];
  p.shuttles = [];
  p.research = { terra: 0, nav: 0, int: 0, gaia: 0, eco: 0, sci: 0 };
  return { state, mines: [m1, m2] };
}

describe('第六轮整段真实终局推演（endgameRollout）', () => {
  it('框架默认关闭、生产启用，开启后仅在完整终局严格更优时改选且不修改输入局面', () => {
    expect(evalCtx(newGame({ playerCount: 2, seed: 1, factions: ['terrans', 'xenos'], lostFleet: true }), 0).cfg.leaf.endgameRollout.enabled).toBe(false);
    const prodRollout = evalCtx(newGame({ playerCount: 2, seed: 1, factions: ['terrans', 'xenos'], lostFleet: true }), 0, EVAL_OVERRIDES).cfg.leaf.endgameRollout;
    expect(prodRollout.enabled).toBe(true);
    expect(prodRollout.minRound).toBe(5);
    expect(prodRollout.r5MaxTurns).toBe(1);
    expect(prodRollout.maxTurns).toBe(6);
    expect(prodRollout.verifyPayments).toBe('none');

    const { state } = twoMineFederationRound6();
    const before = stableStringify(state);
    const overrides = mergeCfg(EVAL_OVERRIDES, { leaf: { endgameRollout: { enabled: true } } });
    const basePlugin = createEvalPlugin({
      meta: { name: 'base', version: '0', description: 'base', author: 'test' },
      overrides: mergeCfg(overrides, { leaf: { endgameRollout: { enabled: false } } }),
    });
    let factoryCalls = 0;
    const factory = (s: PlayerIndex) => { factoryCalls++; return basePlugin.create({ seat: s }); };
    const ctx = evalCtx(state, 0, overrides);
    const cfg = ctx.cfg.leaf.endgameRollout;

    const passVp = playoutR6ToEnd(state, 0, factory, [pass]);
    const legal = enumerateActions(state, 0);
    const chosen = chooseWithR6Rollout(ctx, legal, [pass], overrides, cfg, factory);
    expect(chosen[0]!.type).toBe('build-mine');
    const chosenVp = playoutR6ToEnd(state, 0, factory, chosen);
    expect(chosenVp).toBeGreaterThan(passVp);
    expect(factoryCalls).toBeGreaterThan(0);
    expect(stableStringify(state)).toBe(before);
  });

  it('候选数上限生效，maxTurns=0 或 turnHold/pending 下插件不介入', () => {
    const { state } = twoMineFederationRound6();
    const overrides = mergeCfg(EVAL_OVERRIDES, { leaf: { endgameRollout: { enabled: true, maxTurns: 1, maxCandidates: 2 } } });
    const ctx = evalCtx(state, 0, overrides);
    const legal = enumerateActions(state, 0);
    expect(r6RolloutCandidates(ctx, legal, pass, overrides, 2).length).toBeLessThanOrEqual(2);

    const zeroTurns = createEvalPlugin({
      meta: { name: 'zero', version: '0', description: 'zero', author: 'test' },
      overrides: mergeCfg(EVAL_OVERRIDES, { leaf: { endgameRollout: { enabled: true, maxTurns: 0 } } }),
    }).create({ seat: 0 });
    const off = createEvalPlugin({
      meta: { name: 'off', version: '0', description: 'off', author: 'test' },
      overrides: mergeCfg(EVAL_OVERRIDES, { leaf: { endgameRollout: { enabled: false } } }),
    }).create({ seat: 0 });
    expect(stableStringify(zeroTurns.decide({ state, seat: 0, legal }) as Action)).toBe(
      stableStringify(off.decide({ state, seat: 0, legal }) as Action),
    );

    const held = structuredClone(state);
    held.turnHold = 0;
    const heldLegal = enumerateActions(held, 0);
    const on = createEvalPlugin({
      meta: { name: 'on', version: '0', description: 'on', author: 'test' },
      overrides,
    }).create({ seat: 0 });
    expect(stableStringify(on.decide({ state: held, seat: 0, legal: heldLegal }) as Action)).toBe(
      stableStringify(off.decide({ state: held, seat: 0, legal: heldLegal }) as Action),
    );
  });

  it('minRound=5 时支持第五轮跨轮终局推演，minRound=6 或 r5MaxTurns=0 在第五轮不介入', () => {
    const { state } = twoMineFederationRound6();
    state.round = 5;
    const before = stableStringify(state);
    const legal = enumerateActions(state, 0);
    const off = createEvalPlugin({
      meta: { name: 'off', version: '0', description: 'off', author: 'test' },
      overrides: mergeCfg(EVAL_OVERRIDES, { leaf: { endgameRollout: { enabled: false } } }),
    }).create({ seat: 0 });
    const expectedOff = stableStringify(off.decide({ state, seat: 0, legal }) as Action);

    for (const rollout of [{ enabled: true, minRound: 6 as const, r5MaxTurns: 1 }, { enabled: true, minRound: 5 as const, r5MaxTurns: 0 }]) {
      const agent = createEvalPlugin({
        meta: { name: 'gated', version: '0', description: 'gated', author: 'test' },
        overrides: mergeCfg(EVAL_OVERRIDES, { leaf: { endgameRollout: rollout } }),
      }).create({ seat: 0 });
      expect(stableStringify(agent.decide({ state, seat: 0, legal }) as Action)).toBe(expectedOff);
    }

    const overrides = mergeCfg(EVAL_OVERRIDES, { leaf: { endgameRollout: { enabled: true, minRound: 5, r5MaxTurns: 1 } } });
    const basePlugin = createEvalPlugin({
      meta: { name: 'base5', version: '0', description: 'base5', author: 'test' },
      overrides: mergeCfg(overrides, { leaf: { endgameRollout: { enabled: false } } }),
    });
    const factory = (s: PlayerIndex) => basePlugin.create({ seat: s });
    const ctx = evalCtx(state, 0, overrides);
    const passVp = playoutR6ToEnd(state, 0, factory, [pass]);
    const chosen = chooseWithR6Rollout(ctx, legal, [pass], overrides, ctx.cfg.leaf.endgameRollout, factory);
    expect(chosen[0]!.type).toBe('build-mine');
    expect(playoutR6ToEnd(state, 0, factory, chosen)).toBeGreaterThan(passVp);
    expect(stableStringify(state)).toBe(before);
  });

  it('进行中的多步筹资序列可正常续付并接受整段终局复核', () => {
    const { state } = twoMineFederationRound6();
    for (const cell of Object.values(state.map)) delete cell.building;
    const labHex = (Object.keys(state.map) as HexKey[]).find(k => state.map[k]!.planet === 'terra')!;
    state.map[labHex]!.building = { type: 'lab', player: 0 };
    const p = state.players[0]!;
    p.buildings = { mine: 0, ts: 4, lab: 2, pi: 1, ac1: 1, ac2: 1 };
    p.resources = { ore: 5, credits: 12, knowledge: 0, qic: 0 };
    p.power = { bowl1: 0, bowl2: 0, bowl3: 3, gaia: 0, brainstone: 'none' };
    state.board.boardActionsUsed = Object.values(BOARD_ACTIONS).map(def => def.id);
    for (const id of Object.keys(state.board.techTiles)) state.board.techTiles[id] = 0;
    state.board.techTiles.tech4 = 1;

    const agent = createEvalPlugin({
      meta: { name: 'pay', version: '0', description: 'pay', author: 'test' },
      overrides: mergeCfg(EVAL_OVERRIDES, { leaf: { endgameRollout: { enabled: true, minRound: 6, maxTurns: 3, verifyPayments: 'round6' } } }),
    }).create({ seat: 0 });
    const first = agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) }) as Action;
    expect(first.type === 'free-conversion' || first.type === 'upgrade').toBe(true);
    const s1 = applyAction(state, first);
    if (first.type === 'free-conversion') {
      const second = agent.decide({ state: s1, seat: 0, legal: enumerateActions(s1, 0) }) as Action;
      expect(second.type === 'upgrade' || second.type === 'confirm-turn').toBe(true);
    }
  });

  it('betterShipVpBeforePass 仅在 R5 Pass 前按真实终分仲裁飞船 VP 格，内部禁用 MPC 基线绝不嵌套触发', () => {
    const state = newGame({ playerCount: 4, seed: 11, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
    state.phase = 'action';
    state.round = 5;
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.turnHold = null;
    state.pending = null;
    for (const cell of Object.values(state.map)) delete cell.building;
    const p = state.players[0]!;
    p.resources = { ore: 0, credits: 0, knowledge: 0, qic: 2 };
    p.power = { bowl1: 0, bowl2: 0, bowl3: 0, gaia: 0, brainstone: 'none' };
    p.shuttles = [{ ship: 'eclipse', slot: 0 }];
    p.exploredShips = ['eclipse'];
    p.colonizedPlanetTypes = ['terra', 'desert', 'ice', 'oxide'];

    const basePlugin = createEvalPlugin({
      meta: { name: 'svb', version: '0', description: 'svb', author: 'test' },
      overrides: mergeCfg(EVAL_OVERRIDES, { leaf: { endgameRollout: { enabled: false } } }),
    });
    const factory = (s: PlayerIndex) => basePlugin.create({ seat: s });
    const legal = enumerateActions(state, 0);
    const passAction = legal.find(a => a.type === 'pass')!;
    const shipAction = legal.find(a => a.type === 'ship-action' && a.action === 'ship-vp-per-planet')!;
    expect(shipAction).toBeDefined();
    const before = stableStringify(state);

    const vpPass = playoutR6ToEnd(state, 0, factory, [passAction]);
    const vpShip = playoutR6ToEnd(state, 0, factory, [shipAction]);
    const picked = betterShipVpBeforePass(state, 0, passAction, legal, factory);
    expect(picked).toEqual(vpShip > vpPass ? shipAction : null);
    expect(stableStringify(state)).toBe(before);

    state.round = 4;
    expect(betterShipVpBeforePass(state, 0, passAction, legal, factory)).toBeNull();
    state.round = 6;
    expect(betterShipVpBeforePass(state, 0, passAction, legal, factory)).toBeNull();
    state.round = 5;
    state.board.shipActionsUsed = ['eclipse:ship-vp-per-planet'];
    const legalUsed = enumerateActions(state, 0);
    expect(betterShipVpBeforePass(state, 0, passAction, legalUsed, factory)).toBeNull();
    state.board.shipActionsUsed = [];

    const make = (cfg: { enabled: boolean; shipVpBeforePass: boolean }) => createEvalPlugin({
      meta: { name: 'guard', version: '0', description: 'guard', author: 'test' },
      overrides: mergeCfg(EVAL_OVERRIDES, { leaf: { endgameRollout: { r5MaxTurns: 0, ...cfg } } }),
    }).create({ seat: 0 });
    const off = make({ enabled: false, shipVpBeforePass: false }).decide({ state, seat: 0, legal: enumerateActions(state, 0) }) as Action;
    const baseLike = make({ enabled: false, shipVpBeforePass: true }).decide({ state, seat: 0, legal: enumerateActions(state, 0) }) as Action;
    expect(stableStringify(baseLike)).toBe(stableStringify(off));
    expect(evalCtx(state, 0).cfg.leaf.endgameRollout.shipVpBeforePass).toBe(false);
    expect(evalCtx(state, 0, EVAL_OVERRIDES).cfg.leaf.endgameRollout.shipVpBeforePass).toBe(true);
  });
});
