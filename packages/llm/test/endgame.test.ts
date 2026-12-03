import { describe, expect, it } from 'vitest';
import { applyAction, BOARD_ACTIONS, computeMineTarget, enumerateFormFederation, FEDERATION_TOKENS, hexDistance, mapNeighbors, MAX_KNOWLEDGE, parseHexKey, ROUND_SCORING, cashOutVp, enumerateActions, newGame, type Action, type GameState, type HexKey } from '@gaia/engine';
import { afterOwnAction } from '../src/heuristic2/upgrade-chain.js';
import { remainingResearchValue } from '../src/heuristic2/research-budget.js';
import evalPlugin, { EVAL_OVERRIDES } from '../src/agents/eval.js';
import { mergeCfg } from '../src/heuristic2/cfg.js';
import { evalCtx } from '../src/heuristic2/context.js';
import { totalIncome } from '../src/heuristic2/values.js';
import { buildBeforeFederation, chooseWithLookahead, collectBeforePass, ivitsStationBeforeMineOrPass, researchBeforeOverflow, scoredActions } from '../src/heuristic2/lookahead.js';
import { bestClosingResourceBuildFollowUp } from '../src/heuristic2/resource-chain.js';
import { cashRecoverablePower, constructionPowerPurchase, fundArtifactBeforeFinalPass, reimbursedTechUpgrade, sellOverflowOreBeforeIncome, sellOverflowOreAtFinalPass, takePowerIncomeArtifact } from '../src/heuristic2/payment.js';
import { createEvalPlugin } from '../src/heuristic2/index.js';
import { closingValue, endgameValue, finalAcademyAction, pointTileBeforeFinalPass, tradingStationBeforeFinalPass } from '../src/heuristic2/endgame.js';

function lastRound(): GameState {
  const state = newGame({ playerCount: 2, seed: 7, factions: ['terrans', 'xenos'], lostFleet: true });
  state.phase = 'action';
  state.round = 6;
  state.setupStage = null;
  state.setupQueue = [];
  const p = state.players[0]!;
  p.resources = { credits: 0, ore: 0, knowledge: 0, qic: 1 };
  p.power = { ...p.power, bowl1: 0, bowl2: 0, bowl3: 4 };
  p.exploredShips = ['tfmars'];
  p.shuttles = [{ ship: 'tfmars', slot: 0 }];
  p.techTiles = ['tech1', 'tech2', 'tech4', 'tech5'];
  state.board.boardActionsUsed = Object.values(BOARD_ACTIONS).map(def => def.id);
  return state;
}

const pass = { type: 'pass', booster: null } as const;
const scoreSpace = { type: 'ship-action', ship: 'tfmars', action: 'ship-vp-per-tech' } as const;

describe('收官余矿 o-t 筹资成联报价', () => {
  it('循环魔豆不足但余矿可补足卫星费时计入净收益，矿不足不计，生产默认开启', () => {
    expect(EVAL_OVERRIDES.leaf?.endgameOreSatelliteMult).toBe(1);
    const s = lastRound();
    for (const cell of Object.values(s.map)) {
      delete cell.building;
      cell.federations = [];
      delete cell.satelliteOf;
    }
    s.board.ships = [];
    s.board.roundScoring = ['score1', 'score1', 'score1', 'score1', 'score1', 'score1'];
    for (const id of Object.keys(s.board.federationTokens)) s.board.federationTokens[id] = 0;
    s.board.federationTokens.fed2 = 1;
    const keys = Object.keys(s.map) as HexKey[];
    const bridge = keys.find(a => keys.some(b =>
      hexDistance(parseHexKey(a), parseHexKey(b)) === 3 &&
      mapNeighbors(s.map, a).filter(m => mapNeighbors(s.map, b).includes(m)).length === 0 &&
      mapNeighbors(s.map, a).length >= 3 && mapNeighbors(s.map, b).length >= 3,
    ))!;
    const bKey = keys.find(b =>
      hexDistance(parseHexKey(bridge), parseHexKey(b)) === 3 &&
      mapNeighbors(s.map, bridge).filter(m => mapNeighbors(s.map, b).includes(m)).length === 0 &&
      mapNeighbors(s.map, bridge).length >= 3 && mapNeighbors(s.map, b).length >= 3,
    )!;
    const between = mapNeighbors(s.map, bridge).find(m => hexDistance(parseHexKey(m), parseHexKey(bKey)) === 2)!;
    const between2 = mapNeighbors(s.map, between).find(m => m !== bridge && hexDistance(parseHexKey(m), parseHexKey(bKey)) === 1)!;
    for (const emptyHex of [between, between2]) {
      const c = s.map[emptyHex]!;
      c.planet = 'empty'; delete c.ship; delete c.building;
    }
    const aNb = mapNeighbors(s.map, bridge).filter(m => m !== between && hexDistance(parseHexKey(m), parseHexKey(bKey)) > 1);
    s.map[bridge]!.building = { type: 'ac1', player: 0 };
    s.map[aNb[0]!]!.building = { type: 'lab', player: 0 };
    s.map[bKey]!.building = { type: 'ts', player: 0 };
    const p = s.players[0]!;
    p.buildings.ac1 = 0;
    p.buildings.lab = 2;
    p.buildings.ts = 3;
    p.resources = { ore: 2, credits: 0, knowledge: 0, qic: 0 };
    p.power = { bowl1: 0, bowl2: 0, bowl3: 0, gaia: 0, brainstone: 'none' };
    expect(enumerateFormFederation(s, 0)).toEqual([]);

    const off = endgameValue(s, 0, s, true, 1, 0);
    const on = endgameValue(s, 0, s, true, 1, 1);
    expect(on - off).toBeCloseTo(8 - 2 / 3, 6);

    p.resources.ore = 1;
    expect(endgameValue(s, 0, s, true, 1, 1)).toBeCloseTo(endgameValue(s, 0, s, true, 1, 0), 6);

    p.power.bowl1 = 1;
    expect(endgameValue(s, 0, s, true, 1, 1) - endgameValue(s, 0, s, true, 1, 0)).toBeCloseTo(8 - 1 / 3, 6);
  });
});

describe('末轮首座学院', () => {
  it('从提供的合法集中匹配同格、同片、同研究及翻面载荷', async () => {
    const s = lastRound();
    const p = s.players[0]!;
    const home = Object.values(s.map).find(c => c.planet === 'terra')!;
    home.building = { type: 'lab', player: 0 };
    p.buildings.lab--;
    p.resources.ore = 6;
    p.resources.credits = 6;
    const legal = enumerateActions(s, 0);
    const selected = legal.find(a => a.type === 'upgrade' && a.to === 'ac1' && a.techTile)!;
    if (selected.type !== 'upgrade') throw Error('missing academy');
    const twin = { ...selected, to: 'ac2' } as const;
    expect(legal).toContainEqual(twin);
    expect(finalAcademyAction(s, 0, legal, selected)).toEqual(twin);
    const other = legal.find(a => a.type === 'upgrade' && a.to === 'ac2' && a.techTile !== selected.techTile)!;
    expect(other).toBeDefined();
    expect(finalAcademyAction(s, 0, [selected, other], selected)).toBeUndefined();
    const different = { ...twin, researchFlipToken: 'fed3' } as const;
    expect(finalAcademyAction(s, 0, [selected, different], selected)).toBeUndefined();
    const bot = evalPlugin.create({ seat: 0 });
    expect(await bot.decide({ state: s, seat: 0, legal: [selected, twin] })).toEqual(twin);
    s.round = 5;
    expect(finalAcademyAction(s, 0, legal, selected)).toBeUndefined();
    s.round = 6;
    p.faction = 'gleens';
    expect(finalAcademyAction(s, 0, legal, selected)).toBeUndefined();
  });
});

describe('Pass 前兑现下轮会溢出的矿', () => {
  const ore: Action = { type: 'free-conversion', conversion: 'o-c' };
  const takeOre: Action = { type: 'pass', booster: 'booster6' };
  const takeCredits: Action = { type: 'pass', booster: 'booster10' };
  function incomeRound() {
    const s = lastRound();
    s.round = 4;
    s.players[0]!.techTiles = [];
    s.players[0]!.booster = 'booster9';
    s.players[0]!.resources = { ore: 15, knowledge: 15, credits: 27, qic: 0 };
    s.board.boosters = ['booster6', 'booster10'];
    return s;
  }

  it('同一推进片下，经过引擎结算只有信用增加，钱库也计入下轮收入', () => {
    const s = incomeRound();
    const plan = sellOverflowOreBeforeIncome(evalCtx(s, 0), enumerateActions(s, 0), takeOre);
    expect(plan).toEqual([ore, ore, takeOre]);
    function settle(steps: Action[]) {
      const passed = steps.reduce((state, step) => applyAction(state, step), s);
      return applyAction(passed, takeCredits).players[0]!.resources;
    }
    const before = settle([takeOre]);
    expect(settle(plan!)).toEqual({ ...before, credits: before.credits + 2 });
    expect(s.players[0]!.resources.credits).toBe(27);
    expect(sellOverflowOreBeforeIncome(evalCtx(s, 0), enumerateActions(s, 0), takeCredits)).toBeNull();
  });

  it('格伦人建 Q 学院前按矿结算，基础游戏和末轮沿用原决策', () => {
    const s = incomeRound();
    const p = s.players[0]!;
    p.faction = 'gleens';
    p.resources = { ore: 14, knowledge: 0, credits: 0, qic: 0 };
    const takeQ: Action = { type: 'pass', booster: 'booster3' };
    const quote = () => sellOverflowOreBeforeIncome(evalCtx(s, 0), [ore, takeQ], takeQ);
    expect(quote()).toEqual([ore, takeQ]);
    p.buildings.ac2 = 0;
    expect(quote()).toBeNull();
    p.buildings.ac2 = 1;
    s.config.lostFleet = false;
    expect(quote()).toBeNull();
    s.config.lostFleet = true;
    s.round = 6;
    expect(quote()).toBeNull();
  });

  it('连续提交免费兑换后仍拿原定推进片，状态改变时丢弃旧计划', async () => {
    let s = incomeRound();
    const agent = evalPlugin.create({ seat: 0 });
    const choose = (state: GameState, legal: Action[]) => agent.decide({ state, seat: 0, legal });
    const options = [ore, takeOre];
    expect(await choose(s, options)).toEqual(ore);
    s = applyAction(s, ore);
    expect(await choose(s, options)).toEqual(ore);
    s = applyAction(s, ore);
    expect(await choose(s, [takeCredits, takeOre])).toEqual(takeOre);
    s = incomeRound();
    expect(await choose(s, options)).toEqual(ore);
    s = applyAction(s, ore);
    s.players[0]!.resources.credits = 30;
    expect(await choose(s, options)).toEqual(takeOre);
  });
});

describe('末轮 Pass 前的七分科技片', () => {
  function academyChoice() {
    const state = lastRound();
    state.map = { '0,0': { sector: '1', planet: 'terra', federations: [], deepSpace: false, building: { player: 0, type: 'lab' } } };
    state.board.roundScoring[5] = 'score3';
    state.board.finalScoring = [];
    const p = state.players[0]!;
    p.techTiles = [];
    p.buildings.lab--;
    p.resources = { ore: 6, credits: 6, knowledge: 0, qic: 0 };
    p.power.bowl3 = 0;
    p.booster = null;
    const actions = enumerateActions(state, 0).filter(a =>
      a.type === 'upgrade' && a.to === 'ac1' && a.techTile === 'tech4' && !a.research);
    expect(actions).toHaveLength(1);
    return { state, action: actions[0]! };
  }

  it('计入升级费用与放弃的实验室 Pass 分，只有严格多得分才领取', () => {
    const { state, action } = academyChoice();
    const before = structuredClone(state);
    expect(cashOutVp(applyAction(state, action), 0) - cashOutVp(state, 0)).toBe(3);
    expect(pointTileBeforeFinalPass(state, 0, [pass, action])).toBe(action);
    expect(state).toEqual(before);
    state.players[0]!.booster = 'booster8';
    expect(cashOutVp(applyAction(state, action), 0)).toBe(cashOutVp(state, 0));
    expect(pointTileBeforeFinalPass(state, 0, [pass, action])).toBeNull();
  });

  it('比较同一科技片的免费研究选项，只在失落舰队终轮使用', () => {
    const { state, action } = academyChoice();
    state.board.roundScoring[5] = 'score2';
    const options = enumerateActions(state, 0).filter(a => a.type === 'upgrade' && a.to === 'ac1' && a.techTile === 'tech4');
    const best = pointTileBeforeFinalPass(state, 0, options)!;
    expect(cashOutVp(applyAction(state, best), 0)).toBeGreaterThan(cashOutVp(applyAction(state, action), 0));
    state.round = 5;
    expect(pointTileBeforeFinalPass(state, 0, options)).toBeNull();
    state.round = 6;
    state.config.lostFleet = false;
    expect(pointTileBeforeFinalPass(state, 0, options)).toBeNull();
  });
});

describe('末轮收回矿后再建矿', () => {
  function exhaustedMines() {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['terrans', 'xenos', 'firaks', 'ivits'], lostFleet: true });
    state.phase = 'action';
    state.round = 6;
    state.setupStage = null;
    state.setupQueue = [];
    const me = state.players[0]!;
    me.resources = { credits: 5, ore: 3, knowledge: 0, qic: 1 };
    me.power.bowl2 = 0;
    me.power.bowl3 = 0;
    me.techTiles = [];
    me.booster = 'booster7';
    me.buildings.mine = 0;
    state.board.finalScoring = [];
    state.board.roundScoring[5] = 'score6';
    state.map = {
      '1,0': { sector: '1', planet: 'gaia', federations: [], deepSpace: false },
      '0,1': { sector: '1', planet: 'desert', federations: [], deepSpace: false, building: { type: 'mine', player: 1 } },
    };
    for (let i = 0; i < 8; i++) {
      state.map[`${-i},0`] = { sector: '1', planet: 'terra', federations: [], deepSpace: false, building: { type: 'mine', player: 0 } };
    }
    return state;
  }

  it('按真实升级和建矿费用比较三种结果，报价保持原局面', () => {
    const state = exhaustedMines();
    const legal = enumerateActions(state, 0);
    const before = structuredClone(state);
    const station = tradingStationBeforeFinalPass(state, 0, legal);
    expect(station).toEqual({ type: 'upgrade', hex: '0,0', to: 'ts' });
    expect(state).toEqual(before);
    const after = afterOwnAction(state, 0, station!)!;
    const mine: Action = { type: 'build-mine', hex: '1,0' };
    expect(legal).not.toContainEqual(mine);
    expect(enumerateActions(after, 0)).toContainEqual(mine);
    const scores = [state, after, applyAction(after, mine)].map(s => cashOutVp(s, 0));
    expect(scores[2]).toBeGreaterThan(Math.max(scores[0]!, scores[1]!));
  });

  it('可以用已登船的叛乱号升站，计入船格的三魔力和一矿', () => {
    const state = exhaustedMines();
    const me = state.players[0]!;
    me.exploredShips = ['rebellion'];
    me.shuttles = [{ ship: 'rebellion', slot: 0 }];
    state.board.ships.find(ship => ship.id === 'rebellion')!.shuttleSlots[0] = 0;
    me.resources = { credits: 2, ore: 2, knowledge: 0, qic: 1 };
    me.power.bowl3 = 3;
    const choice = () => tradingStationBeforeFinalPass(state, 0, enumerateActions(state, 0));
    expect(choice()).toMatchObject({ type: 'ship-action', action: 'ship-upgrade-mine-ts', ship: 'rebellion' });
    me.power.bowl3 = 2;
    expect(choice()).toBeNull();
  });

  it('只升站有分、收回后不能建、仍有库存或尚未到末轮时保留 Pass', () => {
    const state = exhaustedMines();
    const choice = () => tradingStationBeforeFinalPass(state, 0, enumerateActions(state, 0));
    state.board.roundScoring[5] = 'score5';
    expect(choice()).toBeNull();
    state.board.roundScoring[5] = 'score6';
    state.players[0]!.resources.qic = 0;
    expect(choice()).toBeNull();
    state.players[0]!.resources.qic = 1;
    state.players[0]!.buildings.mine = 1;
    expect(choice()).toBeNull();
    state.players[0]!.buildings.mine = 0;
    state.round = 5;
    expect(choice()).toBeNull();
    state.round = 6;
    state.config.lostFleet = false;
    expect(choice()).toBeNull();
  });
});

describe('收官时的个人资源行动', () => {
  const projected = (s: GameState) => closingValue(s, 0, s, true, true);

  it('学院的一个 QIC 可以补足一处船格的费用，领取前后只计一次', () => {
    const s = lastRound();
    s.players[0]!.buildings.ac2 = 0;
    const original = structuredClone(s);
    const claimed = applyAction(s, { type: 'special-action', action: 'ac2' });
    expect(projected(s)).toBeGreaterThan(endgameValue(s, 0));
    expect(projected(s)).toBe(endgameValue(claimed, 0));
    expect(projected(claimed)).toBe(endgameValue(claimed, 0));
    expect(s).toEqual(original);
    s.passedPlayers = [0];
    expect(projected(s)).toBe(cashOutVp(s, 0));
  });

  it('塔克隆末轮四充预算与按该局规则实际领取后的终局价值相同', () => {
    const s = lastRound();
    const p = s.players[0]!;
    p.faction = 'taklons';
    s.config.factions[0] = 'taklons';
    p.techTiles.push('tech9');
    p.resources = { ore: 0, credits: 0, knowledge: 0, qic: 0 };
    Object.assign(p.power, { bowl1: 2, bowl2: 1, bowl3: 0, brainstone: 'bowl1' });
    const values = [];
    for (const version of ['standard', 'active-choice'] as const) {
      s.config.taklonsChargeRules = version;
      const charge = applyAction(s, { type: 'special-action', action: 'tech9' });
      const actual = charge.pending?.kind === 'brainstone-charge'
        ? applyAction(charge, { type: 'brainstone-charge', destination: 'bowl3' }) : charge;
      expect(projected(s)).toBe(endgameValue(actual, 0));
      values.push(projected(s));
    }
    expect(values[1]! - values[0]!).toBeCloseTo(1);
  });

  it('四充片按碗移动，已用、已覆盖或本局关闭扩展时跳过', () => {
    const s = lastRound();
    const p = s.players[0]!;
    p.techTiles.push('tech9');
    p.resources.qic = 0;
    Object.assign(p.power, { bowl1: 0, bowl2: 4, bowl3: 0 });
    const actual = applyAction(s, { type: 'special-action', action: 'tech9' });
    expect(projected(s)).toBe(endgameValue(actual, 0));
    expect(projected(s)).toBeGreaterThan(endgameValue(s, 0));
    expect(projected(actual)).toBe(endgameValue(actual, 0));
    p.advTechTiles = [{ id: 'advtech4', covers: 'tech9' }];
    expect(projected(s)).toBe(endgameValue(s, 0));
    p.advTechTiles = [];
    s.config.lostFleet = false;
    expect(projected(s)).toBe(endgameValue(s, 0));
  });

  it('高级片的矿石受库存上限约束，获得的知识可用于真实的研究预算', () => {
    const s = lastRound();
    const p = s.players[0]!;
    p.advTechTiles = [{ id: 'advtech11', covers: 'tech1' }, { id: 'advtech13', covers: 'tech2' }];
    p.resources.ore = 14;
    p.resources.knowledge = 1;
    p.research.eco = 2;
    const ore = applyAction(s, { type: 'special-action', action: 'advtech11' });
    ore.turnHold = null;
    ore.currentPlayerIdx = 0;
    const both = applyAction(ore, { type: 'special-action', action: 'advtech13' });
    expect(both.players[0]!.resources).toMatchObject({ ore: 15, knowledge: 4 });
    expect(projected(s)).toBe(endgameValue(both, 0));
    expect(projected(ore)).toBe(endgameValue(both, 0));
  });

  it('格伦星人尚未建 Q 学院时，高级片给的 QIC 进矿库，钱受上限约束', () => {
    const s = lastRound(), p = s.players[0]!;
    p.faction = 'gleens';
    p.resources.credits = 29;
    p.advTechTiles = [{ id: 'advtech3', covers: 'tech1' }];
    const actual = applyAction(s, { type: 'special-action', action: 'advtech3' });
    expect(actual.players[0]!.resources).toEqual({ ore: 1, credits: 30, qic: 1, knowledge: 0 });
    expect(projected(s)).toBe(endgameValue(actual, 0));
  });

  it('第五轮已用的学院在预计的第六轮刷新，巴尔塔克学院按四钱结算', () => {
    const s = lastRound(), p = s.players[0]!;
    p.faction = 'baltaks';
    p.buildings.ac2 = 0;
    p.specialUsed = ['ac2'];
    s.round = 5;
    const passed = applyAction(s, { type: 'pass', booster: s.board.boosters[0]! });
    let next = applyAction(passed, { type: 'pass', booster: passed.board.boosters[0]! });
    while (next.pending?.kind === 'income-order') next = applyAction(next, { type: 'income-order', order: 'tokens-first' });
    expect(next.round).toBe(6);
    expect(next.players[0]!.specialUsed).toEqual([]);
    next.currentPlayerIdx = 0;
    const actual = applyAction(next, { type: 'special-action', action: 'ac2' });
    expect(actual.players[0]!.resources.qic).toBe(next.players[0]!.resources.qic);
    expect(actual.players[0]!.resources.credits).toBe(next.players[0]!.resources.credits + 4);
    expect(projected(passed)).toBe(endgameValue(actual, 0, passed));
  });
});

describe('Pass 后的付分充能', () => {
  function afterPass(): GameState {
    const state = lastRound();
    state.round = 4;
    state.passedPlayers = [0];
    const player = state.players[0]!;
    player.booster = 'booster5'; // 下轮充两步
    player.techTiles = [];
    player.power = { bowl1: 0, bowl2: 2, bowl3: 0, gaia: 3, brainstone: 'none' };
    state.pending = { kind: 'charge', queue: [{ player: 0, amount: 2, vpCost: 1 }] };
    return state;
  }

  async function response(fixture: GameState) {
    const state = structuredClone(fixture);
    const action = await evalPlugin.create({ seat: 0 }).decide({ state, seat: 0, legal: enumerateActions(state, 0) });
    return action.type;
  }

  it('轮初恰好能充满时省下费用，盖亚区的豆在收入之后才返回', async () => {
    const state = afterPass();
    expect(await response(state)).toBe('decline-charge');
    state.pending = { kind: 'charge', queue: [{ player: 0, amount: 1, vpCost: 0 }] };
    expect(await response(state)).toBe('charge');
  });

  it('未 Pass 或收入还要推动新豆时，保留原充能选择', async () => {
    const active = afterPass();
    active.passedPlayers = [];
    expect(await response(active)).toBe('charge');
    const itars = afterPass();
    itars.players[0]!.faction = 'itars';
    expect(await response(itars)).toBe('charge');
  });

  it('计入脑石尚需的步数，也保留 Taklons 研究所接受邀约所得的新豆', async () => {
    const state = afterPass();
    const p = state.players[0]!;
    p.faction = 'taklons';
    p.power.brainstone = 'bowl1';
    expect(await response(state)).toBe('charge');
    p.booster = 'booster9';
    expect(await response(state)).toBe('decline-charge');
    p.buildings.pi = 0;
    expect(await response(state)).toBe('charge');
  });
});

describe('末轮付分充能', () => {
  it.each([
    { round: 6, bowl1: 2, bowl2: 0, credits: 0, amount: 2, response: 'decline-charge' },
    { round: 6, bowl1: 2, bowl2: 0, credits: 2, amount: 2, response: 'charge' },
    { round: 6, bowl1: 0, bowl2: 2, credits: 0, amount: 2, response: 'charge' },
    { round: 6, bowl1: 2, bowl2: 0, credits: 0, amount: 1, response: 'charge' },
    { round: 5, bowl1: 2, bowl2: 0, credits: 0, amount: 2, response: 'charge' },
  ])('R$round、I 区 $bowl1 / II 区 $bowl2、$credits 钱，充 $amount 时选 $response', async (row) => {
    const state = lastRound();
    state.round = row.round;
    const p = state.players[0]!;
    p.resources = { credits: row.credits, ore: 0, knowledge: 0, qic: 0 };
    Object.assign(p.power, { bowl1: row.bowl1, bowl2: row.bowl2, bowl3: 0 });
    state.pending = { kind: 'charge', queue: [{ player: 0, amount: row.amount, vpCost: row.amount - 1 }] };
    const legal = enumerateActions(state, 0);
    const decision = await evalPlugin.create({ seat: 0 }).decide({ state, seat: 0, legal });
    expect(decision.type).toBe(row.response);
  });
});

describe('魔力圣器的剩余收入', () => {
  const incomeArtifact: Action = { type: 'inspect-artifact', artifact: 'art-pwt' };
  const other: Action = { type: 'inspect-artifact', artifact: 'art-asteroid' };
  const token: Action = { type: 'free-conversion', conversion: 'o-t' };
  const ore: Action = { type: 'free-conversion', conversion: 'q-o' };
  const cash: Action = { type: 'free-conversion', conversion: 'pw1-c' };

  function docked() {
    const s = lastRound();
    s.round = 3;
    s.players[0]!.shuttles = [{ ship: 'twilight', slot: 0 }];
    s.players[0]!.exploredShips = ['twilight'];
    s.players[0]!.power = { ...s.players[0]!.power, bowl1: 4, bowl2: 1, bowl3: 1 };
    s.board.ships.find(ship => ship.id === 'twilight')!.artifacts = [{ id: 'art-asteroid' }, { id: 'art-pwt' }];
    return s;
  }
  function quote(s: GameState, chosen: Action) {
    return takePowerIncomeArtifact(evalCtx(s, 0, EVAL_OVERRIDES), enumerateActions(s, 0), chosen);
  }
  it('三次收入可返还六颗，先兑现弃豆前可用的魔力，再替换同价圣器', () => {
    const s = docked();
    expect(quote(s, other)).toEqual([cash, incomeArtifact]);
    expect(quote(s, incomeArtifact)).toBeNull();
    expect(quote(s, { type: 'research', track: 'sci' })).toBeNull();
    s.round = 4;
    expect(quote(s, other)).toBeNull();
  });
  it('准备 Pass 时按真实库存补足所缺魔豆，付款和领取逐步合法', () => {
    const s = docked();
    const p = s.players[0]!;
    p.power.bowl1 = 2;
    p.resources.ore = 1;
    p.resources.qic = 1;
    const passNow = enumerateActions(s, 0).find(a => a.type === 'pass')!;
    const steps = quote(s, passNow)!;
    expect(steps).toEqual([token, ore, token, cash, incomeArtifact]);
    let next = s;
    for (const action of steps) next = applyAction(next, action);
    expect(next.players[0]!.artifacts).toContainEqual({ id: 'art-pwt' });
    expect(s.players[0]!.artifacts).toEqual([]);
    p.resources.qic = 0;
    expect(quote(s, passNow)).toBeNull();
  });
  it('默认 AI 在连续兑换后仍提交对应圣器，每步都在当时的合法集中', async () => {
    const s = docked();
    s.players[0]!.power.bowl1 = 3;
    s.players[0]!.resources.ore = 1;
    const agent = evalPlugin.create({ seat: 0 });
    const passNow = enumerateActions(s, 0).find(a => a.type === 'pass')!;
    const legal = [token, passNow];
    const first = await agent.decide({ state: s, seat: 0, legal });
    expect(first).toEqual(token);
    let next = applyAction(s, first);
    for (const expected of [cash, incomeArtifact]) {
      const chosen = await agent.decide({ state: next, seat: 0, legal: enumerateActions(next, 0) });
      expect(chosen).toEqual(expected);
      next = applyAction(next, chosen);
    }
    expect(next.players[0]!.artifacts).toContainEqual({ id: 'art-pwt' });
  });
  it('只在有己方穿梭机、船上仍有魔力圣器的 LF 行动阶段报价', () => {
    const s = docked();
    s.config.lostFleet = false;
    expect(quote(s, other)).toBeNull();
    s.config.lostFleet = true;
    s.players[0]!.shuttles = [];
    expect(quote(s, other)).toBeNull();
    s.players[0]!.shuttles = [{ ship: 'twilight', slot: 0 }];
    s.board.ships.find(ship => ship.id === 'twilight')!.artifacts = [{ id: 'art-asteroid' }];
    expect(quote(s, other)).toBeNull();
  });
});

describe('末轮 Pass 前为圣器补足魔豆', () => {
  const ore: Action = { type: 'free-conversion', conversion: 'q-o' };
  const token: Action = { type: 'free-conversion', conversion: 'o-t' };
  const cash: Action = { type: 'free-conversion', conversion: 'pw1-c' };
  const artifact: Action = { type: 'inspect-artifact', artifact: 'art-sci' };

  function beforeClaim() {
    const state = lastRound();
    const p = state.players[0]!;
    p.shuttles = [{ ship: 'twilight', slot: 0 }];
    p.exploredShips = ['twilight'];
    p.resources = { ore: 1, qic: 2, credits: 0, knowledge: 0 };
    Object.assign(p.power, { bowl1: 1, bowl2: 1, bowl3: 1 });
    p.research.sci = 4;
    state.board.ships.find(ship => ship.id === 'twilight')!.artifacts = [{ id: 'art-1k1o' }, { id: 'art-sci' }];
    return state;
  }
  function plan(s: GameState) {
    return fundArtifactBeforeFinalPass(evalCtx(s, 0, EVAL_OVERRIDES), enumerateActions(s, 0));
  }

  it('先用库存矿，再逐颗以 QIC 补矿，弃豆前兑现可用魔力', () => {
    const state = beforeClaim();
    const before = structuredClone(state);
    const actions = plan(state)!;
    expect(actions).toEqual([token, ore, token, ore, token, cash, artifact]);
    expect(state).toEqual(before);
    let next = state;
    for (const action of actions) next = applyAction(next, action);
    expect(next.players[0]!.artifacts).toContainEqual({ id: 'art-sci' });
    expect(cashOutVp(next, 0)).toBeGreaterThan(cashOutVp(state, 0));
  });

  it('联邦圣器按实际持有的标记重结算，保留所选标记的载荷', () => {
    const state = beforeClaim();
    state.board.ships.find(ship => ship.id === 'twilight')!.artifacts = [{ id: 'art-fed' }];
    state.players[0]!.federationTokens = [{ id: 'fedlf3', flipped: false }, { id: 'fed1', flipped: true }];
    expect(plan(state)?.at(-1)).toEqual({ type: 'inspect-artifact', artifact: 'art-fed', federationToken: 'fed1' });
    state.players[0]!.federationTokens.pop();
    expect(plan(state)).toBeNull();
  });

  it('不把盖亚区的豆计入支付，矿和 QIC 不够时不开始兑换', () => {
    const state = beforeClaim();
    const p = state.players[0]!;
    p.power.bowl2 = 0;
    p.power.gaia = 4;
    expect(plan(state)).toBeNull();
    p.power.bowl1 += 4;
    expect(plan(state)).toBeNull();
  });

  it('圣器不增终分、玩家未登陆或尚未到末轮时保留 Pass', () => {
    const state = beforeClaim();
    const ship = state.board.ships.find(row => row.id === 'twilight')!;
    ship.artifacts = [{ id: 'art-1k1o' }];
    expect(plan(state)).toBeNull();
    ship.artifacts = [{ id: 'art-sci' }];
    state.round = 5;
    expect(plan(state)).toBeNull();
    state.round = 6;
    state.players[0]!.shuttles = [];
    expect(plan(state)).toBeNull();
  });
});

describe('支付实体魔豆之前的免费换钱', () => {
  const cash: Action = { type: 'free-conversion', conversion: 'pw1-c' };
  const inspect: Action = { type: 'inspect-artifact', artifact: 'art-1k1o' };
  function artifactRound(): GameState {
    const state = lastRound();
    state.round = 3;
    const p = state.players[0]!;
    p.shuttles = [{ ship: 'twilight', slot: 0 }];
    p.exploredShips = ['twilight'];
    state.board.ships.find(ship => ship.id === 'twilight')!.artifacts = [{ id: 'art-1k1o' }];
    Object.assign(p.power, { bowl1: 1, bowl2: 2, bowl3: 4 });
    return state;
  }

  it('弃六豆时可兑现三个 III 区豆，主行动、其余资源和全部魔力区逐项相同', async () => {
    const state = artifactRound();
    const legal = enumerateActions(state, 0);
    expect(legal).toContainEqual(inspect);
    const plan = cashRecoverablePower(evalCtx(state, 0), legal, inspect);
    expect(plan).toEqual([cash, cash, cash, inspect]);
    const direct = applyAction(state, inspect);
    const ai = evalPlugin.create({ seat: 0 });
    let live = state;
    for (const [i, expected] of plan!.entries()) {
      const action = await ai.decide({ state: live, seat: 0, legal: i === 0 ? [cash, inspect] : enumerateActions(live, 0) });
      expect(action).toEqual(expected);
      live = applyAction(live, action);
    }
    direct.players[0]!.resources.credits += 3;
    expect(live).toEqual(direct);
  });

  it('四充片与研究升三级按实际充能收回魔力，其他研究不提前兑换', () => {
    const state = lastRound();
    const p = state.players[0]!;
    p.resources.knowledge = 4;
    p.techTiles.push('tech9');
    p.research.sci = 2;
    const charge: Action = { type: 'special-action', action: 'tech9' };
    const science: Action = { type: 'research', track: 'sci' };
    const legal = enumerateActions(state, 0);
    for (const effect of [charge, science]) {
      expect(legal).toContainEqual(effect);
      const steps = cashRecoverablePower(evalCtx(state, 0), legal, effect)!;
      expect(steps.length).toBeGreaterThan(1);
      const after = steps.reduce((s, a) => applyAction(s, a), state);
      const direct = applyAction(state, effect);
      direct.players[0]!.resources.credits += steps.length - 1;
      expect(after).toEqual(direct);
    }
    p.research.sci = 1;
    expect(cashRecoverablePower(evalCtx(state, 0), enumerateActions(state, 0), science)).toBeNull();
  });

  it('火星改造号的即时盖亚保留印刷所需的两点魔力', () => {
    const s = lastRound();
    s.round = 3;
    s.map = {
      '0,0': { planet: 'terra', sector: '1', deepSpace: false, federations: [], building: { player: 0, type: 'mine' } },
      '1,0': { planet: 'transdim', sector: '1', deepSpace: false, federations: [] },
    };
    s.players[0]!.gaiaformers.available = 1;
    Object.assign(s.players[0]!.power, { bowl1: 1, bowl2: 0, bowl3: 2 });
    const legal = enumerateActions(s, 0);
    const immediate: Action = { type: 'ship-action', ship: 'tfmars', action: 'ship-instant-gaia', payload: { hex: '1,0' } };
    expect(legal).toContainEqual(immediate);
    expect(cashRecoverablePower(evalCtx(s, 0), legal, immediate)).toBeNull();
    expect(applyAction(s, immediate).map['1,0']!.planet).toBe('gaia');
  });

  it('库存上限和不必弃 III 区的支付均按实际收益停止', () => {
    const s = artifactRound();
    const p = s.players[0]!;
    p.resources.credits = 29;
    expect(cashRecoverablePower(evalCtx(s, 0), enumerateActions(s, 0), inspect)).toEqual([cash, inspect]);
    p.resources.credits = 30;
    expect(cashRecoverablePower(evalCtx(s, 0), enumerateActions(s, 0), inspect)).toBeNull();
    p.resources.credits = 0;
    p.power.bowl1 = 6;
    expect(cashRecoverablePower(evalCtx(s, 0), enumerateActions(s, 0), inspect)).toBeNull();
  });
});

describe('中盘 Pass 前的公共格支付', () => {
  function constructionRound(): GameState {
    const state = newGame({ playerCount: 2, factions: ['terrans', 'xenos'], seed: 7, lostFleet: true });
    state.phase = 'action';
    state.setupQueue = [];
    state.setupStage = null;
    state.round = 2;
    state.map = {
      '0,0': { sector: '1', planet: 'terra', federations: [], deepSpace: false, building: { player: 0, type: 'ts' } },
      '1,0': { sector: '1', planet: 'desert', federations: [], deepSpace: false, building: { player: 1, type: 'ts' } },
      '0,1': { sector: '1', planet: 'terra', federations: [], deepSpace: false },
    };
    state.board.boardActionsUsed = Object.values(BOARD_ACTIONS)
      .filter(def => def.id !== 'power3' && def.id !== 'power4').map(def => def.id);
    for (const player of state.players) player.buildings.ts--;
    const p = state.players[0]!;
    p.resources = { ore: 3, credits: 0, qic: 0, knowledge: 0 };
    p.power = { ...p.power, bowl1: 0, bowl2: 8, bowl3: 0 };
    return state;
  }

  it('原本要 Pass 时，连续烧四次再拿七钱，可支付实验室', async () => {
    let state = constructionRound();
    const without = createEvalPlugin({ meta: evalPlugin.meta, overrides: {
      ...EVAL_OVERRIDES, lookahead: { ...EVAL_OVERRIDES.lookahead, burnForConstruction: false },
    } }).create({ seat: 0 });
    const initial = enumerateActions(state, 0);
    expect((await without.decide({ state, seat: 0, legal: initial })).type).toBe('pass');
    expect(initial.some(a => a.type === 'upgrade' && a.to === 'lab')).toBe(false);
    const agent = evalPlugin.create({ seat: 0 });
    for (let i = 0; i < 4; i++) {
      const burn = await agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) });
      expect(burn).toEqual({ type: 'burn' });
      state = applyAction(state, burn);
    }
    const resource = await agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) });
    expect(resource).toEqual({ type: 'power-action', action: 'power4' });
    state = applyAction(state, resource);
    expect(state.players[0]!.resources.credits).toBe(7);
    expect(state.players[0]!.power.bowl1).toBe(4);
    state.turnHold = null;
    state.currentPlayerIdx = 0;
    expect(enumerateActions(state, 0).some(a => a.type === 'upgrade' && a.to === 'lab' && a.hex === '0,0')).toBe(true);
  });

  it('付不完、资源格已占、获得资源仍无新建设时均不开始烧豆', () => {
    for (const setup of ['insufficient', 'occupied', 'no-site'] as const) {
      const state = constructionRound();
      if (setup === 'insufficient') state.players[0]!.power.bowl2 = 6;
      if (setup === 'occupied') state.board.boardActionsUsed.push('power3');
      if (setup === 'no-site') state.map = {};
      const before = structuredClone(state);
      const plan = constructionPowerPurchase(evalCtx(state, 0, EVAL_OVERRIDES), (_state, legal) =>
        legal.find(a => a.type === 'power-action' && a.action === 'power4')!);
      expect(plan).toBeNull();
      expect(state).toEqual(before);
    }
  });
});

describe('拿板升级立即补回兑换资源', () => {
  function academyRound(): GameState {
    const state = newGame({ seed: 7, playerCount: 2, factions: ['terrans', 'xenos'], lostFleet: true });
    state.phase = 'action';
    state.round = 2;
    state.setupStage = null;
    state.setupQueue = [];
    state.map = { '0,0': { sector: '1', planet: 'terra', federations: [], deepSpace: false, building: { player: 0, type: 'lab' } } };
    state.board.boardActionsUsed = Object.values(BOARD_ACTIONS).map(def => def.id);
    const p = state.players[0]!;
    p.buildings.lab--;
    p.resources = { ore: 5, credits: 6, qic: 1, knowledge: 0 };
    p.power = { ...p.power, bowl1: 0, bowl2: 0, bowl3: 0 };
    p.techTiles = Object.values(state.board.techTilePositions).filter(tile => tile !== 'tech1');
    return state;
  }

  it('最后一枚 QIC 换矿后升学院，原行动选择器按实际局面拿板并取回 QIC', async () => {
    const agent = evalPlugin.create({ seat: 0 });
    let state = academyRound();
    const first = await agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) });
    expect(first).toEqual({ type: 'free-conversion', conversion: 'q-o' });
    state = applyAction(state, first);
    expect(state.players[0]!.resources.qic).toBe(0);
    const target = await agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) });
    expect(target).toMatchObject({ type: 'upgrade', hex: '0,0', to: 'ac1', techTile: 'tech1' });
    state = applyAction(state, target);
    expect(state.players[0]!.resources.qic).toBe(1);
  });

  it('一钱可付实验室、两钱才可付学院时，每一座建筑只按最低笔数报价', () => {
    const state = academyRound();
    state.map['1,0'] = { sector: '1', planet: 'terra', federations: [], deepSpace: false, building: { player: 0, type: 'ts' } };
    const p = state.players[0]!;
    p.buildings.ts--;
    p.resources = { ore: 6, credits: 4, qic: 0, knowledge: 0 };
    p.power.bowl3 = 2;
    const power = enumerateActions(state, 0).filter(a => a.type === 'free-conversion' && a.conversion === 'pw1-c');
    const offers: [number, string[]][] = [];
    reimbursedTechUpgrade(evalCtx(state, 0, EVAL_OVERRIDES), power, 1, (paid, options) => {
      const targets = options.flatMap(a => a.type === 'upgrade' ? [a.to] : []);
      offers.push([paid.players[0]!.resources.credits, [...new Set(targets)].sort()]);
      return { action: options[0]!, value: 0 };
    });
    expect(offers).toEqual([[5, ['lab']], [6, ['ac1', 'ac2']]]);
  });

  it('升级必须新解锁、分值超过原选择，并在结算中补回实际支付的资源', () => {
    for (const reason of ['no-return', 'already-affordable', 'lower-value'] as const) {
      const state = academyRound();
      const p = state.players[0]!;
      p.techTiles = [];
      if (reason === 'already-affordable') p.resources.ore++;
      const before = structuredClone(state);
      const onlyQ = enumerateActions(state, 0).filter(a => a.type === 'free-conversion' && a.conversion === 'q-o');
      const plan = reimbursedTechUpgrade(evalCtx(state, 0, EVAL_OVERRIDES), onlyQ, 10, (_paid, upgrades) => {
        const tile = reason === 'no-return' ? 'tech4' : 'tech1';
        const target = upgrades.find(a => a.type === 'upgrade' && a.techTile === tile && a.research !== 'int');
        expect(target).toBeDefined();
        return { action: target!, value: reason === 'lower-value' ? 10 : 11 };
      });
      expect(plan).toBeNull();
      expect(state).toEqual(before);
    }
  });
});

function satelliteRound(): GameState {
  const state = lastRound();
  state.map = {};
  for (const hex of ['0,0', '1,0', '2,0', '3,0', '4,0'] as const) {
    state.map[hex] = { planet: 'empty', sector: '1', deepSpace: false, federations: [] };
  }
  for (const [hex, type] of [['0,0', 'ts'], ['1,0', 'pi'], ['4,0', 'ts']] as const) {
    state.map[hex]!.planet = 'terra';
    state.map[hex]!.building = { type, player: 0 };
  }
  const p = state.players[0]!;
  p.buildings.ts -= 2;
  p.buildings.pi = 0;
  p.power.bowl1 = p.power.bowl2 = p.power.bowl3 = 0;
  p.resources = { ore: 2, credits: 0, knowledge: 0, qic: 0 };
  p.shuttles = [];
  p.exploredShips = [];
  return state;
}

describe('终轮飞船的 QIC 预算', () => {
  it('重结算翻面的标记后，返还的 QIC 可以继续支付科技计分格', () => {
    const state = lastRound();
    const p = state.players[0]!;
    p.shuttles.push({ ship: 'twilight', slot: 0 });
    p.federationTokens = [{ id: 'fed2', flipped: true }, { id: 'fed6', flipped: false }];
    const projected = () => (endgameValue(state, 0) - cashOutVp(state, 0)) / 0.7;
    p.resources.qic = 4;
    expect(projected()).toBeCloseTo(8 + (1 - 3) / 3 + 6 - 2 / 3);
    p.resources.qic = 3;
    expect(projected()).toBeCloseTo(8 + (1 - 3) / 3);
    p.resources.qic = 2;
    expect(projected()).toBeCloseTo(6 - 2 / 3);
    p.resources.qic = 6;
    state.board.shipActionsUsed.push('twilight:ship-rescore-fed');
    expect(projected()).toBeCloseTo(6 - 2 / 3);
    state.board.shipActionsUsed = [];
    p.shuttles = p.shuttles.filter(s => s.ship !== 'twilight');
    expect(projected()).toBeCloseTo(6 - 2 / 3);
  });

  it('一次行动只能重结算一枚标记，库存满时只计印刷分', () => {
    const state = lastRound();
    const p = state.players[0]!;
    p.shuttles = [{ ship: 'twilight', slot: 0 }];
    p.federationTokens = [{ id: 'fed5', flipped: false }, { id: 'fed5', flipped: true }];
    p.resources.credits = 30;
    p.resources.qic = 6;
    expect(endgameValue(state, 0) - cashOutVp(state, 0)).toBeCloseTo(0.7 * (7 - 3 / 3));
    p.federationTokens = [];
    expect(endgameValue(state, 0)).toBe(cashOutVp(state, 0));
  });
});

describe('建设与联邦的行动顺序', () => {
  it('用近侧贸易站免去两颗卫星，保留相同标记，远侧升级则不改变顺序', () => {
    const state = satelliteRound();
    state.round = 3;
    state.map['2,0'] = { planet: 'terra', sector: '1', deepSpace: false, federations: [], building: { type: 'mine', player: 0 } };
    state.map['4,0'] = { planet: 'empty', sector: '1', deepSpace: false, federations: [] };
    state.map['5,0'] = { planet: 'terra', sector: '1', deepSpace: false, federations: [], building: { type: 'mine', player: 0 } };
    const p = state.players[0]!;
    p.buildings.mine = 6;
    p.buildings.ts = 3;
    p.power.bowl1 = 2;
    p.resources = { ore: 2, credits: 6, knowledge: 0, qic: 0 };
    const legal = enumerateActions(state, 0);
    const fed = legal.find(a => a.type === 'form-federation' && a.satellites.length === 2)!;
    const near = legal.find(a => a.type === 'upgrade' && a.hex === '2,0' && a.to === 'ts')!;
    const far = legal.find(a => a.type === 'upgrade' && a.hex === '5,0' && a.to === 'ts')!;
    expect([fed, near, far]).not.toContain(undefined);
    const ctx = evalCtx(state, 0, EVAL_OVERRIDES);
    expect(buildBeforeFederation(ctx, [near, far, fed], fed)?.action).toEqual(near);
    expect(buildBeforeFederation(ctx, [far, fed], fed)).toBeNull();
    const base = { ...state, config: { ...state.config, lostFleet: false } };
    expect(buildBeforeFederation(evalCtx(base, 0, EVAL_OVERRIDES), [near, fed], fed)).toBeNull();
    state.round = 5;
    expect(buildBeforeFederation(evalCtx(state, 0, EVAL_OVERRIDES), [near, fed], fed)).toBeNull();
  });
});

describe('终局 Pass 前腾出 QIC 折矿的空间', () => {
  function beforePass() {
    const state = lastRound();
    const p = state.players[0]!;
    p.resources = { ore: 15, credits: 22, knowledge: 1, qic: 2 };
    p.power = { bowl1: 0, bowl2: 4, bowl3: 0, gaia: 0, brainstone: 'none' };
    p.exploredShips = [];
    p.shuttles = [];
    state.passedPlayers = [1];
    return state;
  }

  it('从普通决策入口连续卖两矿，再执行原定 Pass，终分多 1 VP', async () => {
    let state = beforePass();
    const direct = applyAction(state, pass);
    const agent = evalPlugin.create({ seat: 0 });
    const sale = { type: 'free-conversion', conversion: 'o-c' } as const;
    for (const expected of [sale, sale, pass]) {
      const action = await agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) });
      expect(action).toEqual(expected);
      state = applyAction(state, action);
    }
    expect(state.phase).toBe('game-over');
    expect(state.players[0]!.vp).toBe(direct.players[0]!.vp + 1);
    expect(state.players[1]!.vp).toBe(direct.players[1]!.vp);
  });

  it('只卖到能取得最高整分的第一档，未到整分、钱已满或早于终轮时保留原行动', () => {
    const state = beforePass();
    const p = state.players[0]!;
    const quote = () => sellOverflowOreAtFinalPass(evalCtx(state, 0, EVAL_OVERRIDES), enumerateActions(state, 0), pass);
    p.resources.credits = 23;
    expect(quote()).toEqual([{ type: 'free-conversion', conversion: 'o-c' }, pass]);
    p.resources.credits = 22;
    p.resources.qic = 1;
    expect(quote()).toBeNull();
    p.resources.qic = 4;
    p.power.bowl3 = 10;
    expect(quote()).toBeNull();
    p.power.bowl3 = 0;
    state.round = 5;
    expect(quote()).toBeNull();
  });
});

describe('末轮支付与计分', () => {
  it('末轮用两枚矿补足两颗卫星，逐步提交同一个可负担的联邦', async () => {
    let state = satelliteRound();
    const agent = evalPlugin.create({ seat: 0 });
    const choose = async () => {
      const legal = enumerateActions(state, 0);
      const action = await agent.decide({ state, seat: 0, legal });
      expect(legal).toContainEqual(action);
      return action;
    };
    expect(enumerateActions(state, 0).some(a => a.type === 'form-federation')).toBe(false);
    const short = structuredClone(state);
    short.players[0]!.resources.ore = 1;
    const input = { state: short, seat: 0, legal: enumerateActions(short, 0) };
    expect(await evalPlugin.create({ seat: 0 }).decide(input)).not.toEqual({ type: 'free-conversion', conversion: 'o-t' });
    for (let n = 0; n < 2; n++) {
      const token = await choose();
      expect(token).toEqual({ type: 'free-conversion', conversion: 'o-t' });
      state = applyAction(state, token);
    }
    const federation = await choose();
    expect(federation).toMatchObject({ type: 'form-federation', satellites: ['2,0', '3,0'] });
    expect(applyAction(state, federation).players[0]!.federationTokens).toHaveLength(1);
  });

  it('伊维茨末轮优先用免费空间站省一颗卫星，保留四点魔力结算', async () => {
    let state = satelliteRound();
    const player = state.players[0]!;
    player.faction = 'ivits';
    player.resources.ore = 0;
    player.resources.qic = 1;
    player.power.bowl3 = 4;

    const initial = structuredClone(state);
    const agent = evalPlugin.create({ seat: 0 });
    const choose = () => agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) });
    const station = await choose();
    expect(station).toMatchObject({ type: 'special-action', action: 'ivits-sp' });
    state = applyAction(state, station);
    if (state.turnHold === 0) {
      state = applyAction(state, { type: 'confirm-turn' });
      state.currentPlayerIdx = 0;
    }
    const federation = await choose();
    expect(federation.type).toBe('form-federation');
    if (federation.type !== 'form-federation') throw Error('expected federation');
    expect(federation.satellites).toHaveLength(1);
    const after = applyAction(state, federation);
    expect(after.players[0]!.federationTokens).toHaveLength(1);
    expect(after.players[0]!.power.bowl3).toBe(4);

    const oldLine = applyAction(initial, { type: 'free-conversion', conversion: 'pw4-q' });
    const oldFed = enumerateActions(oldLine, 0).find(a => a.type === 'form-federation' && a.token === federation.token)!;
    const oldScore = cashOutVp(applyAction(oldLine, oldFed), 0);
    expect(cashOutVp(after, 0)).toBeGreaterThan(oldScore);
  });

  it('为已探索飞船补足 1Q，每一个支付步骤都在引擎的合法集合中', async () => {
    let state = lastRound();
    const seat = 0;
    const agent = evalPlugin.create({ seat });
    const initial = structuredClone(state);
    const choose = async (): Promise<Action> => {
      const legal = enumerateActions(state, seat);
      const action = await agent.decide({ state, seat, legal });
      expect(legal).toContainEqual(action);
      return action;
    };
    expect(enumerateActions(state, seat)).not.toContainEqual(scoreSpace);
    const payment = await choose();
    expect(payment).toEqual({ type: 'free-conversion', conversion: 'pw4-q' });
    expect(state).toEqual(initial);
    state = applyAction(state, payment);
    expect(endgameValue(state, seat)).toBeGreaterThan(cashOutVp(state, seat));
    const purchase = await choose();
    expect(purchase).toEqual(scoreSpace);
    const after = applyAction(state, purchase);
    expect(after.players[seat]!.vp - state.players[seat]!.vp).toBe(6);
    expect(endgameValue(after, seat)).toBe(cashOutVp(after, seat));
  });

  it('同轮撤销和局面变化会丢弃旧的支付计划', async () => {
    const seat = 0;
    const agent = evalPlugin.create({ seat });
    const root = lastRound();
    const decide = (state: GameState) => agent.decide({ state, seat, legal: enumerateActions(state, seat) });
    const payment = await decide(root);
    expect(await decide(structuredClone(root))).toEqual(payment);
    const next = applyAction(root, payment);
    next.players[0]!.vp += 1;
    expect(await decide(next)).toEqual(await evalPlugin.create({ seat }).decide({ state: next, seat, legal: enumerateActions(next, seat) }));
    expect(agent.explain?.()).not.toContain('支付后执行');
  });

  it('第五轮 Pass 后预计的最后一次收入、换片和船格刷新与真实换轮一致', () => {
    const state = lastRound();
    state.round = 5;
    state.board.boosters = ['booster1', 'booster6', 'booster3'];
    state.board.shipActionsUsed = ['tfmars:ship-vp-per-tech'];
    state.players[0]!.booster = 'booster10';
    state.players[0]!.resources.qic = 2;
    const passed = applyAction(state, { type: 'pass', booster: 'booster6' });
    const initial = structuredClone(passed);
    const predicted = closingValue(passed, 0);
    expect(passed).toEqual(initial);
    let next = applyAction(passed, { type: 'pass', booster: 'booster1' });
    while (next.pending?.kind === 'income-order') {
      next = applyAction(next, { type: 'income-order', order: 'tokens-first' });
    }
    expect(next.round).toBe(6);
    expect(next.board.shipActionsUsed).toEqual([]);
    expect(predicted).toBe(endgameValue(next, 0));
  });

  it('无法执行首步兑换时仍从传入的合法行动里选择', async () => {
    const state = lastRound();
    const seat = 0;
    const legal = [pass, { type: 'free-conversion', conversion: 'q-o' }] satisfies Action[];
    expect(legal).toContainEqual(await evalPlugin.create({ seat }).decide({ state, seat, legal }));
  });
});


describe('末轮剩余知识的计分机会', () => {
  function researchState(): GameState {
    const state = lastRound();
    const player = state.players[0]!;
    player.research = { terra: 5, nav: 5, int: 5, gaia: 5, eco: 2, sci: 2 };
    player.federationTokens = [];
    state.board.researchLevel5 = {};
    return state;
  }

  it('同一笔 8 知可以兑现两次里程碑，4 知只能支付一次', () => {
    const state = researchState();
    state.players[0]!.resources.knowledge = 8;
    const initial = structuredClone(state);
    expect(remainingResearchValue(state, 0, 0, 0, () => 0)).toBeCloseTo(8 - 8 / 3);
    expect(state).toEqual(initial);
    state.players[0]!.resources.knowledge = 4;
    expect(remainingResearchValue(state, 0, 0, 0, () => 0)).toBeCloseTo(4 - 4 / 3);
  });

  it('科学 L5 退款可以继续研究，已占顶或翻面的票均不能预支退款', () => {
    const state = researchState();
    const p = state.players[0]!;
    p.resources.knowledge = 4;
    p.research.sci = 4;
    p.federationTokens.push({ id: 'fed2', flipped: false });
    expect(remainingResearchValue(state, 0, 0, 0, () => 0)).toBeCloseTo(11);
    state.board.researchLevel5.sci = 1;
    expect(remainingResearchValue(state, 0, 0, 0, () => 0)).toBeCloseTo(4 - 4 / 3);
    delete state.board.researchLevel5.sci;
    p.federationTokens[0]!.flipped = true;
    expect(remainingResearchValue(state, 0, 0, 0, () => 0)).toBeCloseTo(4 - 4 / 3);
  });

  it('导航五级可以用前一次研究刚获得的 QIC 补足射程', () => {
    const state = researchState();
    const p = state.players[0]!;
    p.research = { terra: 5, nav: 4, int: 0, gaia: 5, eco: 5, sci: 5 };
    p.resources.qic = 0;
    p.resources.knowledge = 8;
    p.federationTokens.push({ id: 'fed2', flipped: false });
    state.map = {
      '0,0': { sector: '1', planet: 'terra', deepSpace: false, federations: [], building: { player: 0, type: 'mine' } },
      '6,0': { sector: '2', planet: 'empty', deepSpace: false, federations: [] },
    };
    expect(remainingResearchValue(state, 0, 3, 0, () => 0)).toBeCloseTo(10 - 8 / 3);
  });

  it('人工智能轨发放的 QIC 可以补足船费，格伦星人建 Q 学院前按矿处理', () => {
    const state = researchState();
    const p = state.players[0]!;
    p.research = { terra: 5, nav: 5, int: 0, gaia: 5, eco: 5, sci: 5 };
    p.resources.knowledge = 4;
    const ship = (qic: number) => qic >= 2 ? 8 : 0;
    expect(remainingResearchValue(state, 0, 0, 0, ship)).toBeCloseTo(7);
    p.faction = 'gleens';
    expect(remainingResearchValue(state, 0, 0, 0, ship)).toBe(0);
  });
});

describe('Pass 前领取本轮个人行动的资源', () => {
  const pass: Action = { type: 'pass', booster: null };
  const academy: Action = { type: 'special-action', action: 'ac2' };
  const charge: Action = { type: 'special-action', action: 'tech9' };

  it('学院奖励取到后用本轮已占用状态重新决策', () => {
    const state = lastRound();
    state.players[0]!.buildings.ac2 = 0;
    const ctx = evalCtx(state, 0, EVAL_OVERRIDES);
    expect(collectBeforePass(ctx, [academy, pass], academy)).toBeNull();
    expect(collectBeforePass(ctx, [academy, pass], pass)?.action).toEqual(academy);
    const taken = applyAction(state, academy);
    expect(taken.players[0]!.resources.qic).toBe(state.players[0]!.resources.qic + 1);
    taken.turnHold = null;
    taken.currentPlayerIdx = 0;
    const legal = enumerateActions(taken, 0);
    expect(legal).not.toContainEqual(academy);
    expect(collectBeforePass(evalCtx(taken, 0, EVAL_OVERRIDES), legal, pass)).toBeNull();
  });

  it('空碗和已满的钱轨不拦截 Pass，仍在二区的脑石可以充能', () => {
    const s = lastRound();
    const p = s.players[0]!;
    p.faction = 'baltaks';
    p.buildings.ac2 = 0;
    p.techTiles.push('tech9');
    p.resources.credits = 30;
    const result = () => collectBeforePass(evalCtx(s, 0, EVAL_OVERRIDES), [academy, charge, pass], pass);
    expect(result()).toBeNull();
    p.resources.credits--;
    expect(result()?.action).toEqual(academy);
    p.faction = 'taklons';
    p.power.brainstone = 'bowl2';
    expect(collectBeforePass(evalCtx(s, 0, EVAL_OVERRIDES), [charge, pass], pass)?.action).toEqual(charge);
  });

  it('高级片按实际可入库的奖励判断，包含格伦星人的 QIC 转矿', () => {
    const s = lastRound();
    const p = s.players[0]!;
    p.faction = 'gleens';
    p.buildings.ac2 = 1;
    p.resources = { credits: 30, ore: 15, knowledge: 15, qic: 0 };
    const tiles = [['advtech3', 'tech1'], ['advtech11', 'tech2'], ['advtech13', 'tech4']] as const;
    const actions: Action[] = tiles.map(([id, covers]) => {
      p.advTechTiles.push({ id, covers });
      return { type: 'special-action', action: id };
    });
    expect(collectBeforePass(evalCtx(s, 0, EVAL_OVERRIDES), actions, pass)).toBeNull();
    p.resources.knowledge--;
    expect(collectBeforePass(evalCtx(s, 0, EVAL_OVERRIDES), actions, pass)?.action)
      .toEqual({ type: 'special-action', action: 'advtech13' });
  });
});

describe('伊维茨空间站补程与轮末研究', () => {
  function stationState(): GameState {
    const state = newGame({ playerCount: 2, seed: 7, factions: ['ivits', 'xenos'], lostFleet: true });
    state.phase = 'action';
    state.round = 3;
    state.setupStage = null;
    state.setupQueue = [];
    state.players[0]!.buildings.pi = 0;
    state.players[0]!.resources = { qic: 3, credits: 8, ore: 5, knowledge: 0 };
    state.map = {
      '0,0': { sector: '1', planet: 'oxide', federations: [], deepSpace: false, building: { player: 0, type: 'pi' } },
      '1,0': { sector: '1', planet: 'empty', federations: [], deepSpace: false },
      '2,0': { sector: '1', planet: 'gaia', federations: [], deepSpace: false },
      '3,0': { sector: '1', planet: 'empty', federations: [], deepSpace: false },
    };
    return state;
  }

  const freeStation: Action = { type: 'special-action', action: 'ivits-sp', payload: { hex: '1,0' } };
  const paidStation: Action = { type: 'special-action', action: 'ivits-sp', payload: { hex: '3,0' } };
  const mine: Action = { type: 'build-mine', hex: '2,0' };

  it('同一盖亚矿比较两次补程的总价，并保留居住费', () => {
    const state = stationState();
    const legal = enumerateActions(state, 0);
    for (const a of [freeStation, paidStation, mine]) expect(legal).toContainEqual(a);
    const ctx = evalCtx(state, 0, EVAL_OVERRIDES);
    expect(ivitsStationBeforeMineOrPass(ctx, legal, mine)?.action).toEqual(freeStation);
    expect(ivitsStationBeforeMineOrPass(ctx, [mine, paidStation], mine)).toBeNull();
    expect(computeMineTarget(state, 0, '2,0')?.qic).toBe(2);
    const stationed = applyAction(state, freeStation);
    expect(computeMineTarget(stationed, 0, '2,0')?.qic).toBe(1);
    state.players[0]!.research.nav = 2;
    expect(ivitsStationBeforeMineOrPass(evalCtx(state, 0, EVAL_OVERRIDES), legal, mine)).toBeNull();
  });

  it('准备 Pass 时只使用无需补程的站位', () => {
    const state = stationState();
    const pass = enumerateActions(state, 0).find(a => a.type === 'pass')!;
    const ctx = evalCtx(state, 0, EVAL_OVERRIDES);
    expect(ivitsStationBeforeMineOrPass(ctx, [paidStation, freeStation, pass], pass)?.action).toEqual(freeStation);
    expect(ivitsStationBeforeMineOrPass(ctx, [paidStation, pass], pass)).toBeNull();
  });

  it('按即将拿到的推进片计入知识收入，刚到上限或末轮时仍可直接 Pass', () => {
    const state = lastRound();
    state.round = 4;
    const p = state.players[0]!;
    p.booster = 'booster8';
    const withoutKnowledge: Action = { type: 'pass', booster: 'booster2' };
    const withKnowledge: Action = { type: 'pass', booster: 'booster1' };
    const research: Action = { type: 'research', track: 'sci' };
    const income = totalIncome(state, { ...p, booster: 'booster2' }).knowledge ?? 0;
    p.resources.knowledge = MAX_KNOWLEDGE - income;
    const ctx = evalCtx(state, 0, EVAL_OVERRIDES);
    expect(enumerateActions(state, 0)).toContainEqual(research);
    expect(researchBeforeOverflow(ctx, [research, withoutKnowledge], withoutKnowledge)).toBeNull();
    expect(researchBeforeOverflow(ctx, [research, withKnowledge], withKnowledge)?.action).toEqual(research);
    expect(researchBeforeOverflow(ctx, [withKnowledge], withKnowledge)).toBeNull();
    state.round = 6;
    expect(researchBeforeOverflow(evalCtx(state, 0, EVAL_OVERRIDES), [research, withKnowledge], withKnowledge)).toBeNull();
  });
});

describe('收官估值中下一手可兑现联邦的折算系数', () => {
  it('endgameValue 按 futureMult 计入现有建筑已达标联邦，生产配置取消七折折损', () => {
    const state = lastRound();
    for (const cell of Object.values(state.map)) {
      delete cell.building;
      cell.federations = [];
    }
    const start = (Object.keys(state.map) as HexKey[]).find(k => state.map[k]!.planet !== 'empty' && state.map[k]!.ship === undefined)!;
    const cluster: HexKey[] = [start];
    const seen = new Set<HexKey>([start]);
    for (let i = 0; i < cluster.length && cluster.length < 7; i++) {
      for (const nb of mapNeighbors(state.map, cluster[i]!)) {
        if (seen.has(nb) || state.map[nb]!.ship !== undefined) continue;
        seen.add(nb);
        cluster.push(nb);
        if (cluster.length === 7) break;
      }
    }
    expect(cluster.length).toBe(7);
    for (const k of cluster) {
      state.map[k]!.planet = 'terra';
      state.map[k]!.building = { type: 'mine', player: 0 };
    }
    const p = state.players[0]!;
    p.buildings.mine = 1;
    p.resources = { credits: 0, ore: 0, knowledge: 0, qic: 0 };
    p.exploredShips = [];
    p.shuttles = [];
    p.federationTokens = [];

    const scoring = ROUND_SCORING[state.board.roundScoring[5]!]!.trigger;
    const roundFed = scoring?.on === 'form-federation' ? scoring.vp : 0;
    const bestToken = Math.max(...Object.entries(state.board.federationTokens)
      .filter(([, count]) => (count ?? 0) > 0)
      .map(([id]) => FEDERATION_TOKENS[id as keyof typeof FEDERATION_TOKENS].vp + roundFed));
    const base = cashOutVp(state, 0);
    expect(endgameValue(state, 0, state, false, 0)).toBeCloseTo(base, 6);
    expect(endgameValue(state, 0, state, false, 0.7)).toBeCloseTo(base + 0.7 * bestToken, 6);
    expect(endgameValue(state, 0, state, false, 1)).toBeCloseTo(base + bestToken, 6);
    expect(evalCtx(state, 0, EVAL_OVERRIDES).cfg.leaf.endgameFutureMult).toBe(1);
  });
});

describe('收官分支中资源行动后的真实新建设', () => {
  it('R5 资源格只评价新解锁的建设并以 closingValue 计价，默认关闭或已合法时不重复计值', () => {
    const state = lastRound();
    state.round = 5;
    state.board.boardActionsUsed = [];
    for (const cell of Object.values(state.map)) {
      delete cell.building;
      cell.federations = [];
    }
    const source = (Object.keys(state.map) as HexKey[]).find(k => state.map[k]!.ship === undefined)!;
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    p.buildings.mine = 7;
    p.resources = { ore: 0, credits: 6, knowledge: 0, qic: 0 };
    p.power.bowl3 = 4;
    p.exploredShips = [];
    p.shuttles = [];
    const action: Action = { type: 'power-action', action: 'power3' };
    expect(enumerateActions(state, 0).some(a => a.type === 'upgrade')).toBe(false);

    const off = mergeCfg(EVAL_OVERRIDES, { lookahead: { closingResourceChainMult: 0 } });
    const tune = mergeCfg(EVAL_OVERRIDES, { lookahead: { closingResourceChainMult: 1 } });
    const offCtx = evalCtx(state, 0, off);
    expect(bestClosingResourceBuildFollowUp(offCtx, action, applyAction(state, action), off)).toBeNull();

    const ctx = evalCtx(state, 0, tune);
    const follow = bestClosingResourceBuildFollowUp(ctx, action, applyAction(state, action), tune);
    expect(follow).not.toBeNull();
    expect(follow!.action.type).toBe('upgrade');
    if (follow!.action.type !== 'upgrade') throw Error('expected upgrade');
    expect(follow!.action.to).toBe('ts');
    const plainValue = closingValue(applyAction(state, action), 0, state, true, true, 1) + 0.2 * scoredActions(ctx, [action])[0]!.score;
    expect(chooseWithLookahead(ctx, scoredActions(ctx, [action]), tune).value)
      .toBeCloseTo(Math.max(plainValue, follow!.value), 6);

    const r4 = structuredClone(state);
    r4.round = 4;
    const r4Ctx = evalCtx(r4, 0, tune);
    expect(bestClosingResourceBuildFollowUp(r4Ctx, action, applyAction(r4, action), tune)).toBeNull();

    const rich = structuredClone(state);
    rich.players[0]!.resources.ore = 2;
    const richCtx = evalCtx(rich, 0, tune);
    expect(enumerateActions(rich, 0).some(a => a.type === 'upgrade')).toBe(true);
    expect(bestClosingResourceBuildFollowUp(richCtx, action, applyAction(rich, action), tune)).toBeNull();

    expect(EVAL_OVERRIDES.lookahead?.closingResourceChainMult).toBe(1);
  });
});
