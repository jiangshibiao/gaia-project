import { describe, expect, it } from 'vitest';
import { BOARD_ACTIONS, newGame, TECH_TILES } from '@gaia/engine';
import { bgaAdvancedTileId, bgaExplorationShip, bgaArtifactId, bgaFederationTokenId, bgaPowerActionId, bgaRoundScoring, bgaTechTileId, bgaThreeStepPlanets, bgaTinkeringTileId } from '../../../tools/bga/component-ids.js';
import { BGA_BOOSTERS, BGA_RESEARCH_TRACKS, BGA_SHIPS, BGA_TECH_POSITIONS, BGA_TECH_TILES, applyBgaAmbasSwap, bgaPlanetType, humanState, restoreBgaColonies } from '../../../tools/bga/human-state.js';

describe('BGA 研究板公共行动', () => {
  it('2、3、4 号的实际奖励依次为 2 矿、7 钱、2 知识', () => {
    for (const [raw, gain] of [[2, { ore: 2 }], [3, { credits: 7 }], [4, { knowledge: 2 }]] as const) {
      const action = BOARD_ACTIONS[bgaPowerActionId(raw)!];
      expect(action.cost).toEqual({ power: 4 });
      expect(action.effect).toEqual({ kind: 'gain', gain });
    }
    expect([1, 5, 11, 12].map(bgaPowerActionId)).toEqual(['power7', 'power1', 'power6', 'power2']);
    expect(bgaPowerActionId(8)).toBeUndefined();
  });
});

describe('BGA 飞船探索通知', () => {
  const log = '${player_name} pays ${payStr} to explore [SHIP${shipType}]';
  it('按探索通知识别四艘船，排除公共地改行动和检视圣器', () => {
    expect([15, 16, 17, 18].map(shipType => bgaExplorationShip({ type: 'notifyGeneric', log, args: { shipType } })))
      .toEqual(['eclipse', 'tfmars', 'rebellion', 'twilight']);
    expect(bgaExplorationShip({ type: 'notifyAction', args: { actionId: 11 } })).toBeUndefined();
    expect(bgaExplorationShip({ type: 'notifyDiscard', args: { artifactTokenId: 12 } })).toBeUndefined();
    expect(bgaExplorationShip({ type: 'notifyGeneric', log, args: { shipType: 14 } })).toBeUndefined();
    expect(bgaExplorationShip({ type: 'notifyGeneric', args: { shipType: 16 } })).toBeUndefined();
  });
});

describe('BGA 玩家面板与地图建筑还原', () => {
  it('附加矿只记扇区，Lost Planet 卫星与圣器分别记入所属玩家的星球类型', () => {
    const state = newGame({ seed: 1, playerCount: 2, factions: ['lantids', 'terrans'], lostFleet: true });
    state.map = {
      '0,0': { planet: 'gaia', sector: '1', deepSpace: false, federations: [], building: { player: 1, type: 'lab' }, additionalMine: 0 },
      '1,0': { planet: 'lost', sector: '2', deepSpace: false, federations: [], satelliteOf: 1, additionalMine: 0 },
      '2,0': { planet: 'terra', sector: '3', deepSpace: false, federations: [], building: { player: 0, type: 'mine' } },
    };
    state.players[0]!.artifacts = [{ id: 'art-asteroid' }];
    restoreBgaColonies(state, 0);
    restoreBgaColonies(state, 1);
    expect(state.players[0]!.colonizedPlanetTypes).toEqual(['terra', 'asteroid']);
    expect(state.players[0]!.colonizedSectors).toEqual(['1', '2', '3']);
    expect(state.players[1]!.colonizedPlanetTypes).toEqual(['gaia', 'lost']);
  });

  it('两次完整地图之间的换位按所有者更新，保留附加矿和各格的联邦归属', () => {
    const mine = { buildingId: 4, playerId: 'ambas', isPartOfFed: 1 };
    const extra = { buildingId: 4, playerId: 'lantids', isPartOfFed: 0 };
    const pi = { buildingId: 9, playerId: 'ambas', isPartOfFed: 0 };
    const cells = [
      { q: 2, r: 1, planetType: 5, buildings: [extra, mine] },
      { q: 0, r: 3, planetType: 5, buildings: [pi] },
    ];
    const swap = { playerId: 'ambas', mineQ: 2, mineR: 1, piQ: 0, piR: 3 };
    expect(applyBgaAmbasSwap(cells, { ...swap, piR: 99 })).toBe(false);
    expect(mine.buildingId).toBe(4);
    expect(applyBgaAmbasSwap(cells, swap)).toBe(true);
    expect(applyBgaAmbasSwap(cells, swap)).toBe(true);
    expect([mine.buildingId, pi.buildingId, extra.buildingId]).toEqual([9, 4, 4]);
    expect([mine.isPartOfFed, pi.isPartOfFed]).toEqual([1, 0]);
  });

  it('同格建筑的通知顺序不改变兰提达附加矿归属', () => {
    const mine = { buildingId: 4, playerId: 'lantids', isPartOfFed: 0 };
    const lab = { buildingId: 6, playerId: 'terrans', isPartOfFed: 0 };
    for (const buildings of [[mine, lab], [lab, mine]]) {
      const map = { a: { b: { q: 0, r: 1, planetType: 8, buildings } } };
      const state = humanState(map, 'lantids', { raceId: 2, research: [], buildings: { 4: 7, 5: 4, 6: 3, 7: 1, 8: 1, 9: 1 } },
        ['lantids', 'terrans', 'xenos', 'gleens'], 0, 2);
      expect(state?.map['0,1']?.building).toEqual({ type: 'lab', player: 1 });
      expect(state?.map['0,1']?.additionalMine).toBe(0);
      expect(state?.players[0]!.colonizedPlanetTypes).toEqual([]);
    }
  });

  it('船载 40 号在升轨前建矿，41 号持续加射程，42 号立即给矿和知识', () => {
    expect([40, 41, 42].map(id => TECH_TILES[bgaTechTileId(id)!].effect)).toEqual([
      { kind: 'once', freeMine: { freeTerraformSteps: 2, mayBuyExtraStep: true } },
      { kind: 'passive', passive: 'range-plus-1' },
      { kind: 'once', gain: { ore: 1, knowledge: 3 } },
    ]);
  });

  it('BGA 3 至 7 号片按拿片、建矿、建筑电力和收入效果映射', () => {
    const effects = [3, 4, 5, 6, 7].map(id => TECH_TILES[bgaTechTileId(id)!].effect);
    expect(effects).toEqual([
      { kind: 'once', gain: { vp: 7 } },
      { kind: 'trigger', on: 'build-mine-gaia', gain: { vp: 3 } },
      { kind: 'passive', passive: 'pi-academy-pv4' },
      { kind: 'income', gain: { ore: 1, chargePower: 1 } },
      { kind: 'income', gain: { knowledge: 1, credits: 1 } },
    ]);
    expect(bgaTechTileId(10)).toBeUndefined();
  });
  it('联邦次数、高级片行动、圣器收入及回合计分按 BGA 奖励辨认', () => {
    expect([10, 11, 12, 17, 19, 22, 33, 35].map(bgaAdvancedTileId)).toEqual([
      'advtech3', 'advtech11', 'advtech13', 'advtech12', 'advtech1', 'advtech2', 'advtechlf3', 'advtechlf5',
    ]);
    expect([1, 2, 8, 11, 12, 13].map(bgaArtifactId)).toEqual([
      'art-asteroid', 'art-proto', 'art-3k1q', 'art-fed', 'art-pwt', 'art-1k1o',
    ]);
    expect([14, 15, 16].map(bgaFederationTokenId)).toEqual(['fedlf7', 'fedlf5', 'fedlf6']);
    expect([1, 2, 5, 6, 7, 9].map(id => bgaRoundScoring.get(id))).toEqual([
      'score1', 'score2', 'score8', 'score5', 'score9', 'score7',
    ]);
  });
  it('从玩家面板恢复三步星球和当前 Tinkering 片，拒绝残缺和重复的星球', () => {
    expect(bgaThreeStepPlanets([7, 4, 5])).toEqual([bgaPlanetType(7), bgaPlanetType(4), bgaPlanetType(5)]);
    for (const bad of [[1, 1, 2], [1, 2], [0, 2, 3], ['1', 2, 3], undefined]) {
      expect(bgaThreeStepPlanets(bad)).toBeUndefined();
    }
    expect([1, 4, 6, 7].map(bgaTinkeringTileId)).toEqual(['tink1', 'tink4', 'tink6', undefined]);
  });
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
    expect(Object.fromEntries(BGA_TECH_TILES)).toEqual({ 40: 'techlf1', 41: 'techlf2', 42: 'techlf3' });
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
    expect(state?.players[0]!.techTiles).toEqual(['tech4', 'techlf3']);
    expect(humanState({}, 'human', {
      ...player,
      techs: [...player.techs, { techId: 19, isCovered: 0, coveredTechId: 3 }],
    }, ['human', 'a', 'b', 'c'], 0, 1)).toBeNull();
  });
});
