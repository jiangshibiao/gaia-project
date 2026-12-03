import { describe, expect, it } from 'vitest';
import { applyAction, enumerateActions, newGame, stableStringify, type Action, type GameState } from '@gaia/engine';
import { firaksInstituteExchange, firaksInstituteOptions } from '../src/heuristic2/firaks.js';

function firaksBoard(from: 'ts' | 'mine' = 'ts'): GameState {
  const s = newGame({ seed: 11, playerCount: 3, factions: ['firaks', 'xenos', 'terrans'], lostFleet: true });
  s.phase = 'action';
  s.round = 2;
  s.setupQueue = [];
  s.setupStage = null;
  s.currentPlayerIdx = 0;
  const p = s.players[0]!;
  const cells = Object.values(s.map).filter(c => c.ship === undefined && c.planet === 'titanium');
  cells[0]!.building = { type: from, player: 0 };
  cells[1]!.building = { type: 'lab', player: 0 };
  p.buildings[from]--;
  p.buildings.lab--;
  p.colonizedPlanetTypes = ['titanium'];
  p.resources = { ore: 4, credits: 6, knowledge: 0, qic: 0 };
  p.power.bowl3 = 0;
  return s;
}

function beforePass(s: GameState) {
  const legal = enumerateActions(s, 0);
  return firaksInstituteOptions(s, 0, legal, legal.find(a => a.type === 'pass')!);
}

describe('Firaks 研究所与可用实验室', () => {
  it('有可降级的实验室才保留研究所，仍可支付的原行动照走', () => {
    const s = firaksBoard();
    s.players[0]!.resources.knowledge = 4;
    const initial = stableStringify(s);
    const legal = enumerateActions(s, 0);
    expect(beforePass(s)).toEqual(legal.filter(a => a.type === 'upgrade' && a.to === 'pi'));
    expect(beforePass(s)).toHaveLength(1);
    const research = legal.find(a => a.type === 'research' && a.track === 'sci')!;
    expect(firaksInstituteOptions(s, 0, legal, research)).toEqual([]);
    expect(stableStringify(s)).toBe(initial);
    s.players[0]!.specialUsed.push('firaks-down');
    expect(beforePass(s)).toEqual([]);
    s.players[0]!.specialUsed = [];
    for (const cell of Object.values(s.map)) if (cell.building?.type === 'lab') delete cell.building;
    s.players[0]!.buildings.lab++;
    expect(beforePass(s)).toEqual([]);
  });

  it('地改一级和单次 QIC 兑换按实付矿数区分', () => {
    const s = firaksBoard();
    const p = s.players[0]!;
    p.resources = { ore: 2, credits: 6, knowledge: 4, qic: 1 };
    expect(beforePass(s)).toEqual([{ type: 'research', track: 'terra' }]);
    p.resources.ore++;
    expect(beforePass(s)).toContainEqual({ type: 'free-conversion', conversion: 'q-o' });
    p.resources.knowledge = 0;
    p.resources.qic = 0;
    expect(beforePass(s)).toEqual([]);
  });

  it('船格省下的费用足以继续升研究所时，允许先把矿升级成贸易站', () => {
    const s = firaksBoard('mine');
    const p = s.players[0]!;
    p.shuttles.push({ ship: 'rebellion', slot: 0 });
    p.resources.ore = 5;
    p.power.bowl3 = 3;
    const legal = enumerateActions(s, 0);
    expect(beforePass(s)).toEqual(legal.filter(a => a.type === 'ship-action' && a.action === 'ship-upgrade-mine-ts'));
    expect(beforePass(s)).toHaveLength(1);
    p.power.bowl3--;
    expect(beforePass(s)).toEqual([]);
  });

  it('补齐矿和钱的多笔兑换只在能建研究所并降级时启动', () => {
    let s = firaksBoard();
    s.passedPlayers = [1, 2];
    s.players[0]!.resources = { ore: 2, credits: 4, knowledge: 0, qic: 2 };
    s.players[0]!.power.bowl3 = 2;
    const key = stableStringify(s);
    const legal = enumerateActions(s, 0);
    const pass = legal.find(a => a.type === 'pass')!;
    expect(beforePass(s)).toEqual([]);
    const withoutQic = legal.filter(a => a.type !== 'free-conversion' || a.conversion !== 'q-o');
    expect(firaksInstituteExchange(s, 0, withoutQic, pass)).toBeUndefined();
    expect(stableStringify(s)).toBe(key);

    for (const conversion of ['q-o', 'q-o', 'pw1-c', 'pw1-c'] as const) {
      const choices = enumerateActions(s, 0);
      const expected: Action = { type: 'free-conversion', conversion };
      const single = beforePass(s);
      if (single.length) expect(single).toContainEqual(expected);
      else expect(firaksInstituteExchange(s, 0, choices, pass)).toEqual(expected);
      s = applyAction(s, expected);
    }
    const institute = beforePass(s).find(a => a.type === 'upgrade' && a.to === 'pi')!;
    s = applyAction(s, institute);
    s = applyAction(s, { type: 'confirm-turn' });
    const downgrade = enumerateActions(s, 0).find(a =>
      a.type === 'special-action' && a.action === 'firaks-down' && a.payload?.track === 'eco')!;
    s = applyAction(s, downgrade);
    expect(s.players[0]!.research.eco).toBe(1);
    expect(s.players[0]!.buildings.lab).toBe(3);
  });

  it('预留叛乱号的三魔力，缺矿时保留库存；超过第四轮不再筹款', () => {
    const s = firaksBoard('mine');
    const p = s.players[0]!;
    p.shuttles.push({ ship: 'rebellion', slot: 0 });
    p.resources = { ore: 3, credits: 6, knowledge: 0, qic: 2 };
    p.power.bowl3 = 3;
    const offer = () => {
      const legal = enumerateActions(s, 0);
      return firaksInstituteExchange(s, 0, legal, legal.find(a => a.type === 'pass')!);
    };
    expect(offer()).toEqual({ type: 'free-conversion', conversion: 'q-o' });
    p.resources.qic = 1;
    expect(offer()).toBeUndefined();
    p.resources.qic = 2;
    s.round = 5;
    expect(offer()).toBeUndefined();
  });
});
