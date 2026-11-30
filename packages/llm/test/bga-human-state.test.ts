import { describe, expect, it } from 'vitest';
import { BGA_BOOSTERS, BGA_RESEARCH_TRACKS, BGA_SHIPS, BGA_TECH_POSITIONS, BGA_TECH_TILES, bgaPlanetType, humanState } from '../../../reference/harness/bga-human-state.js';

describe('BGA 玩家面板与地图建筑还原', () => {
  it('7/8/9 号建筑分别还原为 AC1/AC2/PI', () => {
    const building = (buildingId: number) => ({ buildingId, playerId: 'human', isPartOfFed: 0 });
    const map = {
      '0': {
        '0': { q: 0, r: 0, planetType: 1, tileNum: 1, buildings: [building(7)] },
        '1': { q: 1, r: 0, planetType: 1, tileNum: 1, buildings: [building(8)] },
        '2': { q: 2, r: 0, planetType: 1, tileNum: 1, buildings: [building(9)] },
        '3': { q: 3, r: 0, planetType: 11, tileNum: 211 },
        '4': { q: 4, r: 0, planetType: 15, tileNum: 140 },
      },
    };
    const state = humanState(map, 'human', {
      raceId: 1,
      research: [0, 0, 0, 0, 0, 0],
      ore: 6,
      gold: 10,
      knowledge: 4,
      qic: 1,
      score: 20,
      buildings: { '4': 8, '5': 4, '6': 3, '7': 0, '8': 0, '9': 0 },
      power: [0, 4, 4, 0],
      numAvailGaiaformers: 0,
    }, ['human', 'a', 'b', 'c'], 0, 1);
    expect(state).not.toBeNull();
    expect(state!.map['0,0']!.building?.type).toBe('ac1');
    expect(state!.map['1,0']!.building?.type).toBe('ac2');
    expect(state!.map['2,0']!.building?.type).toBe('pi');
    expect(state!.players[0]!.buildings.pi).toBe(0);
    expect(state!.players[0]!.buildings.ac1).toBe(0);
    expect(state!.players[0]!.buildings.ac2).toBe(0);
    expect(state!.map['3,0']).toMatchObject({ planet: 'asteroid', sector: '11', deepSpace: true });
    expect(state!.map['4,0']).toMatchObject({ planet: 'empty', sector: 'interspace', ship: 'eclipse' });
  });

  it('按 BGA 的七项数组还原研究轨，并区分飞船与科技片编号', () => {
    const state = humanState({}, 'human', {
      raceId: 1,
      research: [0, 2, 3, 4, 5, 6, 7],
      ore: 6, gold: 10, knowledge: 4, qic: 1, score: 20,
      buildings: { '4': 8, '5': 4, '6': 3, '7': 1, '8': 1, '9': 1 },
      power: [0, 4, 4, 0], numAvailGaiaformers: 0,
    }, ['human', 'a', 'b', 'c'], 0, 1, { human: 1, a: 3, b: 4, c: 8 });
    expect(state?.players[0]!.research).toEqual({ terra: 2, nav: 3, int: 4, gaia: 5, eco: 6, sci: 7 });
    expect(state?.players.slice(1).map((player) => player.faction)).toEqual(['xenos', 'gleens', 'ivits']);
    expect(BGA_RESEARCH_TRACKS.indexOf('nav')).toBe(2);
    expect(BGA_RESEARCH_TRACKS.indexOf('int')).toBe(3);
    expect(BGA_RESEARCH_TRACKS.indexOf('gaia')).toBe(4);
    expect(BGA_RESEARCH_TRACKS.indexOf('eco')).toBe(5);
    expect(BGA_RESEARCH_TRACKS.indexOf('sci')).toBe(6);
    expect(Object.fromEntries(BGA_SHIPS)).toEqual({ 15: 'eclipse', 16: 'tfmars', 17: 'rebellion', 18: 'twilight' });
    expect(Object.fromEntries(BGA_TECH_TILES)).toEqual({ 40: 'techlf2', 41: 'techlf1', 42: 'techlf3' });
    expect(BGA_TECH_POSITIONS).toEqual(['terra', 'nav', 'int', 'gaia', 'eco', 'sci', 'free1', 'free2', 'free3']);
    expect([9, 10, 11, 12].map(bgaPlanetType)).toEqual(['transdim', 'lost', 'asteroid', 'proto']);
    expect(Object.fromEntries(BGA_BOOSTERS)).toEqual({
      1: 'booster4', 2: 'booster5', 3: 'booster1', 4: 'booster2', 5: 'booster3',
      6: 'booster6', 7: 'booster7', 8: 'booster8', 9: 'booster9', 10: 'booster10',
      11: 'boosterlf1', 12: 'boosterlf2', 13: 'boosterlf3', 14: 'boosterlf4',
    });
  });

  it('还原已知标准科技片，剔除含未实证高级片的快照', () => {
    const player = {
      raceId: 1,
      research: [0, 0, 0, 0, 0, 0, 0],
      ore: 6, gold: 10, knowledge: 4, qic: 1, score: 20,
      buildings: { '4': 8, '5': 4, '6': 3, '7': 1, '8': 1, '9': 1 },
      power: [0, 4, 4, 0], numAvailGaiaformers: 0,
      techs: [{ techId: 3, isCovered: 0, coveredTechId: 0 }, { techId: 42, isCovered: 0, coveredTechId: 0 }],
    };
    const state = humanState({}, 'human', player, ['human', 'a', 'b', 'c'], 0, 1);
    expect(state?.players[0]!.techTiles).toEqual(['tech3', 'techlf3']);
    expect(humanState({}, 'human', {
      ...player,
      techs: [...player.techs, { techId: 19, isCovered: 0, coveredTechId: 3 }],
    }, ['human', 'a', 'b', 'c'], 0, 1)).toBeNull();
  });
});
