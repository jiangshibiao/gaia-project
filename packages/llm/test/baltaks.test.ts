import { applyAction, enumerateActions, newGame, stableStringify, type Action, type FactionId, type GameState } from '@gaia/engine';
import { describe, expect, it } from 'vitest';
import production, { EVAL_OVERRIDES } from '../src/agents/eval.js';
import { baltaksResearchPair } from '../src/heuristic2/baltaks.js';
import { evalCtx } from '../src/heuristic2/context.js';
import { evaluateState } from '../src/heuristic2/position.js';
import { incomeNpv, researchLevelValue } from '../src/heuristic2/values.js';

function board(faction: FactionId = 'baltaks', lostFleet = true) {
  const state = newGame({ seed: 7, playerCount: 2, factions: [faction, 'xenos'], lostFleet });
  state.phase = 'action';
  state.setupStage = null;
  state.setupQueue = [];
  state.currentPlayerIdx = 0;
  state.round = 1;
  const p = state.players[0]!;
  p.resources = { credits: 6, ore: 3, knowledge: 4, qic: 0 };
  const home = faction === 'baltaks' ? 'volcanic' : 'terra';
  const planet = Object.values(state.map).find(hex => hex.planet === home)!;
  planet.building = { type: 'ts', player: 0 };
  p.buildings.ts--;
  p.colonizedPlanetTypes = [home];
  state.board.techTilePositions = {
    terra: 'tech1', int: 'tech2', nav: 'tech3', eco: 'tech4', sci: 'tech6',
    gaia: 'tech7', free1: 'tech8', free2: 'tech5', free3: 'tech9',
  };
  return state;
}
const off = { ...EVAL_OVERRIDES, research: { ...EVAL_OVERRIDES.research, baltaksMachineIncome: false } };
const premium = (state: GameState) => evaluateState(state, 0, EVAL_OVERRIDES) - evaluateState(state, 0, off);

describe('巴尔塔克改造单元的 QIC 收入', () => {
  it('在面板和盖亚区的机器下轮均可兑换，失去和留在地图上的机器没有这项收入', () => {
    const state = board();
    const ctx = evalCtx(state, 0, EVAL_OVERRIDES);
    const expected = incomeNpv(ctx, { qic: 1 }) * ctx.cfg.leaf.incomeMult;
    expect(expected).toBeGreaterThan(0);
    expect(premium(state)).toBeCloseTo(expected);
    const exchanged = applyAction(state, { type: 'free-conversion', conversion: 'baltaks-gf-q' });
    expect(exchanged.players[0]!.gaiaformers.inGaia).toBe(1);
    expect(premium(exchanged)).toBeCloseTo(expected);
    const machine = state.players[0]!.gaiaformers;
    machine.available = 0;
    const open = Object.values(state.map).find(h => h.planet === 'transdim')!;
    open.gaiaformerOf = 0;
    expect(premium(state)).toBeCloseTo(0);
    delete open.gaiaformerOf;
    machine.lost = 1;
    expect(premium(state)).toBeCloseTo(0);
  });

  it('只对实际发机器的研究计未来收入，末轮、基础版和其他种族均没有新增收益', () => {
    const state = board();
    const ctx = evalCtx(state, 0, EVAL_OVERRIDES), base = evalCtx(state, 0, off);
    for (const level of [2, 3, 4]) {
      expect(researchLevelValue(ctx, 'gaia', level) - researchLevelValue(base, 'gaia', level))
        .toBeCloseTo(level === 2 ? 0 : incomeNpv(ctx, { qic: 1 }) * ctx.cfg.research.incomeMult);
    }
    state.round = 6;
    expect(premium(state)).toBeCloseTo(0);
    const other = board('terrans');
    other.players[0]!.gaiaformers = { total: 1, available: 1, lost: 0, inGaia: 0 };
    expect(premium(other)).toBeCloseTo(0);
    expect(premium(board('baltaks', false))).toBeCloseTo(0);
  });

  it('同地点同片可改轨且两手均可付款时走两步研究，并在实际行动权返回后重验', async () => {
    const state = board();
    const legal = enumerateActions(state, 0);
    const choice = (track: 'gaia' | 'sci') => legal.find(a => a.type === 'upgrade' && a.to === 'lab' &&
      a.techTile === 'tech8' && a.research === track)!;
    const science = choice('sci'), gaia = choice('gaia');
    expect(science).toBeDefined();
    expect(gaia).toBeDefined();
    const ctx = evalCtx(state, 0, EVAL_OVERRIDES);
    const before = stableStringify(state);
    expect(baltaksResearchPair(ctx, science, legal, EVAL_OVERRIDES)).toEqual(gaia);
    expect(baltaksResearchPair(ctx, science, [science], EVAL_OVERRIDES)).toBeNull();
    expect(stableStringify(state)).toBe(before);
    const bot = production.create({ seat: 0 });
    const first = await bot.decide({ state, seat: 0, legal: [science, gaia] });
    expect(first).toEqual(gaia);
    const next = applyAction(state, first);
    if (next.turnHold !== null) {
      expect(await bot.decide({ state: next, seat: 0, legal: [{ type: 'confirm-turn' }] })).toEqual({ type: 'confirm-turn' });
    }
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    const research: Action = { type: 'research', track: 'gaia' };
    const take = () => bot.decide({ state: next, seat: 0, legal: enumerateActions(next, 0) });
    expect(await take()).toEqual(research);
    expect(await take()).toEqual(research);
    expect(applyAction(next, research).players[0]!.gaiaformers.total).toBe(2);
    next.players[0]!.resources.knowledge = 3;
    expect(await take()).not.toEqual(research);
    state.players[0]!.resources.knowledge = 3;
    expect(baltaksResearchPair(evalCtx(state, 0, EVAL_OVERRIDES), science, enumerateActions(state, 0), EVAL_OVERRIDES)).toBeNull();
  });
});
