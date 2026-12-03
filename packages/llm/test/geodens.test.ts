import { describe, expect, it } from 'vitest';
import {
  enumerateActions, mapNeighbors, newGame, stableStringify, type GameState, type HexKey,
} from '@gaia/engine';
import { geodensInstituteOptions } from '../src/heuristic2/geodens.js';

function geodensBoard(from: 'ts' | 'mine'): GameState {
  const state = newGame({ seed: 11, playerCount: 2, factions: ['geodens', 'xenos'], lostFleet: true });
  state.phase = 'action';
  state.round = 1;
  state.setupQueue = [];
  state.setupStage = null;
  state.currentPlayerIdx = 0;
  for (const cell of Object.values(state.map)) {
    cell.planet = 'empty';
    delete cell.building;
  }
  const source = (Object.keys(state.map) as HexKey[]).find(key => !state.map[key]!.ship &&
    mapNeighbors(state.map, key).some(h => !state.map[h]!.ship))!;
  const asteroid = mapNeighbors(state.map, source).find(h => !state.map[h]!.ship)!;
  state.map[source]!.planet = 'volcanic';
  state.map[source]!.building = { type: from, player: 0 };
  state.map[asteroid]!.planet = 'asteroid';
  const p = state.players[0]!;
  p.buildings[from]--;
  p.colonizedPlanetTypes = ['volcanic'];
  p.resources = { ore: 10, credits: 16, knowledge: 4, qic: 0 };
  return state;
}

describe('Geodens 研究所的新类型知识奖励', () => {
  it.each(['mine', 'ts'] as const)('从 %s 起算研究所费用，保留建成后能用的盖亚机', from => {
    const state = geodensBoard(from);
    const legal = enumerateActions(state, 0);
    const science = legal.find(a => a.type === 'research' && a.track === 'sci')!;
    const initial = stableStringify(state);
    expect(geodensInstituteOptions(state, 0, legal, science)).toEqual(
      legal.filter(a => a.type === 'upgrade' && a.to === (from === 'ts' ? 'pi' : 'ts')),
    );
    expect(geodensInstituteOptions(state, 0, legal, science)).toHaveLength(1);
    expect(stableStringify(state)).toBe(initial);
    state.players[0]!.resources.knowledge = 8;
    expect(geodensInstituteOptions(state, 0, enumerateActions(state, 0), science)).toEqual([]);
  });

  it('没有可兑现的异种矿或无法付清研究所时保留原行动', () => {
    const state = geodensBoard('mine');
    const options = () => {
      const legal = enumerateActions(state, 0);
      return geodensInstituteOptions(state, 0, legal, legal.find(a => a.type === 'pass')!);
    };
    state.players[0]!.resources.knowledge = 3;
    expect(options()).toHaveLength(0);
    const asteroid = Object.values(state.map).find(c => c.planet === 'asteroid')!;
    asteroid.planet = 'gaia';
    state.players[0]!.resources.qic = 1;
    expect(options()).toHaveLength(1);
    state.players[0]!.resources.credits = 6;
    expect(options()).toHaveLength(0);
  });
});
