import { describe, expect, it } from 'vitest';
import {
  applyAction, cloneState, enumerateActions, newGame, parseHexKey, settleSetupSkips, stableStringify,
  type GameState, type HexKey, type PendingDecision,
} from '../src/index.js';

function exactEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!exactEq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

function assertIsolatedClone(state: GameState): void {
  const native = structuredClone(state);
  const cloned = cloneState(state);
  expect(exactEq(cloned, native)).toBe(true);
  expect(stableStringify(cloned)).toBe(stableStringify(state));

  cloned.config.lostFleet = !cloned.config.lostFleet;
  cloned.config.factions.push('terrans');
  if (cloned.config.preset) cloned.config.preset.roundScoring.push('score1');
  const hexKey = Object.keys(cloned.map)[0] as HexKey;
  cloned.map[hexKey]!.federations.push(0);
  cloned.map[hexKey]!.building = { type: 'mine', player: 0 };
  const p = cloned.players[0]!;
  p.resources.ore = 99;
  p.power.bowl1 = 99;
  p.research.nav = 5;
  p.techTiles.push('tech4');
  p.advTechTiles.push({ id: 'advtech1', covers: 'tech4' });
  p.federationTokens.push({ id: 'fed1', flipped: false });
  p.acquisitions.push({ kind: 'tech', id: 'tech4' });
  p.buildings.mine = 0;
  p.gaiaformers.total = 99;
  p.specialUsed.push('ac2');
  p.roundAbilityUsed.push('x');
  p.colonizedPlanetTypes.push('gaia');
  p.colonizedSectors.push('99');
  p.shuttles.push({ ship: 'twilight', slot: 0 });
  p.artifacts.push({ id: 'art-pwt' });
  p.terraformThreeStep.push('terra');
  p.tinkering.pool.push('tink1');
  p.geodensTriggered.push('gaia');
  p.darkaniansTriggered.push('99');
  p.exploredShips.push('twilight');
  p.powerStats.gained = 99;
  if (cloned.board.ships[0]) {
    cloned.board.ships[0]!.techTiles.push('tech4');
    cloned.board.ships[0]!.techTileClaims.push(0);
    cloned.board.ships[0]!.artifacts.push({ id: 'art-pwt' });
    cloned.board.ships[0]!.shuttleSlots.push(0);
  }
  cloned.board.boosters.push('booster1');
  cloned.board.boardActionsUsed.push('power3');
  cloned.board.shipActionsUsed.push('x');
  cloned.board.researchLevel5.nav = 0;
  cloned.board.techTiles.tech4 = 0;
  cloned.board.federationTokens.fed1 = 0;
  cloned.setupQueue.push(0);
  cloned.turnOrder.push(0);
  cloned.passedPlayers.push(0);
  cloned.gaiaProjectsInProgress.push({ player: 0, hex: hexKey });
  cloned.gaiaPhaseQueue.push(0);
  cloned.incomeQueue.push({ player: 0, tokens: 1, charge: 1 });
  cloned.lastEvents.push('x');
  if (cloned.winner) cloned.winner.push(1);
  if (cloned.pending?.kind === 'charge') cloned.pending.queue.push({ player: 0, amount: 1, vpCost: 0 });
  if (cloned.pending?.kind === 'gain-tech-tile') cloned.pending.thenCharge.push({ player: 0, amount: 1, vpCost: 0 });
  if (cloned.pending?.kind === 'free-mine') {
    cloned.pending.opts.freeTerraformSteps = 9;
    cloned.pending.thenCharge.push({ player: 0, amount: 1, vpCost: 0 });
  }
  if (cloned.pending?.kind === 'brainstone-charge') {
    cloned.pending.alternative.bowl3 = 99;
    if (cloned.pending.then?.kind === 'charge') cloned.pending.then.queue.push({ player: 0, amount: 1, vpCost: 0 });
  }
  expect(stableStringify(state)).toBe(stableStringify(native));
}

describe('cloneState 与 parseHexKey', () => {
  it('各 pending 分支、显式 undefined 键与 preset 均与 structuredClone 完全等价且深层隔离', () => {
    const lf = settleSetupSkips(newGame({
      playerCount: 4, seed: 230101, lostFleet: true, factions: ['taklons', 'lantids', 'tinkeroids', 'ivits'],
    }));
    const withUndef = cloneState(lf);
    (withUndef.map[Object.keys(withUndef.map)[0] as HexKey] as { building?: unknown }).building = undefined;
    assertIsolatedClone(withUndef);

    const pendings: PendingDecision[] = [
      { kind: 'charge', queue: [{ player: 1, amount: 2, vpCost: 1 }] },
      {
        kind: 'brainstone-charge', player: 0,
        alternative: { bowl1: 1, bowl2: 2, bowl3: 3, gaia: 0, brainstone: 'bowl2' },
        then: { kind: 'charge', queue: [{ player: 2, amount: 1, vpCost: 0 }] },
      },
      { kind: 'itars-gaia', player: 0 },
      { kind: 'terrans-gaia', player: 0 },
      { kind: 'tinkering', player: 0 },
      { kind: 'gain-tech-tile', player: 0, fromShips: true, thenCharge: [{ player: 1, amount: 1, vpCost: 0 }] },
      {
        kind: 'free-mine', player: 0, opts: { freeTerraformSteps: 2, waiveMineCost: true },
        thenCharge: [{ player: 1, amount: 1, vpCost: 0 }],
      },
      { kind: 'income-order', player: 0, tokens: 1, charge: 3 },
    ];
    for (const pending of pendings) {
      const s = cloneState(lf);
      s.pending = pending;
      assertIsolatedClone(s);
    }

    const withPreset = newGame({
      playerCount: 2, seed: 7, lostFleet: false, factions: ['terrans', 'xenos'],
      preset: {
        map: { sectors: [{ id: '1', rotation: 0, center: { q: 0, r: 0 } }] },
        roundScoring: ['score1', 'score2', 'score3', 'score4', 'score5', 'score6'],
        finalScoring: ['structure', 'planetType'],
        advTechTiles: ['advtech1', 'advtech2', 'advtech3', 'advtech4', 'advtech5', 'advtech6'],
        techTilePositions: {
          terra: 'tech1', nav: 'tech2', int: 'tech3', gaia: 'tech4', eco: 'tech5', sci: 'tech6',
          free1: 'tech7', free2: 'tech8', free3: 'tech9',
        },
        boosters: ['booster1', 'booster2', 'booster3'],
        terraformingL5Token: 'fed2',
      },
    });
    assertIsolatedClone(withPreset);
  });

  it('真实对局多步 applyAction 后原局面不被修改且与 structuredClone 逐步一致', () => {
    let state = settleSetupSkips(newGame({
      playerCount: 4, seed: 230103, lostFleet: true, factions: ['terrans', 'gleens', 'baltaks', 'geodens'],
    }));
    for (let step = 0; step < 120 && state.phase !== 'game-over'; step++) {
      const before = stableStringify(state);
      const actor = state.pending !== null
        ? (state.pending.kind === 'charge' ? state.pending.queue[0]?.player : state.pending.player)
        : (state.turnHold ?? (state.phase === 'setup' ? state.setupQueue[0] : state.currentPlayerIdx));
      if (actor === undefined || actor === null) break;
      const legal = enumerateActions(state, actor);
      if (legal.length === 0) break;
      const next = applyAction(state, legal[step % legal.length]!, { assumeLegal: true });
      expect(stableStringify(state)).toBe(before);
      expect(exactEq(next, structuredClone(next))).toBe(true);
      if (step % 20 === 0) assertIsolatedClone(next);
      state = next;
    }
  });

  it('parseHexKey 返回独立坐标对象，调用方修改不污染缓存', () => {
    const a = parseHexKey('-3,7');
    expect(a).toEqual({ q: -3, r: 7 });
    a.q = 999;
    a.r = -999;
    expect(parseHexKey('-3,7')).toEqual({ q: -3, r: 7 });
    expect(parseHexKey('0,0')).toEqual({ q: 0, r: 0 });
    expect(parseHexKey('600,-700')).toEqual({ q: 600, r: -700 });
  });
});

describe('stableStringify 单次递归序列化逐字节等价', () => {
  function legacyStableStringify(value: unknown): string | undefined {
    const sortValue = (v: any): any => {
      if (Array.isArray(v)) return v.map(sortValue);
      if (v !== null && typeof v === 'object') {
        if (typeof v.toJSON === 'function') return sortValue(v.toJSON());
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(v).sort()) out[k] = sortValue(v[k]);
        return out;
      }
      return v;
    };
    return JSON.stringify(sortValue(value));
  }

  it('对象键排序、显式 undefined、数组空位/undefined、NaN/Infinity、-0、toJSON、unicode 与根 undefined 全部与 JSON.stringify(sortValue) 一致', () => {
    const sparse = [1, , undefined, NaN, Infinity, -0, 'a"b\n中😀', null, true];
    const cases: unknown[] = [
      { z: 1, a: { d: undefined, b: [3, { y: 2, x: 1 }] }, u: undefined, n: NaN, inf: -Infinity, negZero: -0 },
      sparse,
      { toJSON: () => ({ z: 9, a: [undefined, { c: 1, b: undefined }] }) },
      { arr: [{ k: 'v', u: undefined }, { toJSON: () => [3, 2, 1] }], empty: {}, emptyArr: [] },
      'unicode "引号" \\ 换行\n\t😀',
      0, -0, NaN, Infinity, true, false, null,
    ];
    for (const c of cases) {
      expect(stableStringify(c)).toBe(legacyStableStringify(c));
    }
    expect(stableStringify(undefined)).toBe(legacyStableStringify(undefined));
  });
});
