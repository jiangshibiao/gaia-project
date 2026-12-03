import { preserveLantidsMine } from '../src/heuristic2/factions.js';
/**
 * 估价机制定向测试：
 * - vpPullMult：LF 登船费门槛拉力（vp<5 且有穿梭机 → VP 收益加权）；
 * - federationPotential：分量感知多簇并行（第 2 簇按 fedGroup2Mult 加权）。
 * 全部手术构造状态，不靠随机对局命中。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  applyAction,
  ADV_TECH_TILES,
  countUnits,
  createRng,
  enumerateActions,
  enumerateBoardActions,
  enumerateShipActions,
  enumerateFederationShapes,
  FACTIONS,
  FEDERATION_TOKENS,
  FINAL_RANK_VP,
  finalCount,
  gainResources,
  hexDistance,
  hexesWithin,
  lostPlanetCandidates,
  mapNeighbors,
  minDistanceToAny,
  newGame,
  parseHexKey,
  rangeOf,
  stableStringify,
  terraformStepsFor,
  upgradeCost,
  type Action,
  type AdvTechTileId,
  type GameState,
  type HexKey,
} from '@gaia/engine';
import { createAgent } from '../src/agents/registry.js';
import { createEvalPlugin } from '../src/heuristic2/index.js';
import { EVAL_OVERRIDES } from '../src/agents/eval.js';
import { mergeCfg } from '../src/heuristic2/cfg.js';
import { evalCtx } from '../src/heuristic2/context.js';
import { chooseWithLookahead, intTechChainValue, pruneCandidates, safeScore, scoredActions, shipQicUnlockValue } from '../src/heuristic2/lookahead.js';
import { upgradeContinuations, upgradeOptionsAfter } from '../src/heuristic2/upgrade-chain.js';
import { bestMineFollowUp } from '../src/heuristic2/mine-chain.js';
import { bestShipDevelopmentFollowUp } from '../src/heuristic2/ship-chain.js';
import { bestUpgradeOrderFollowUp } from '../src/heuristic2/upgrade-pair.js';
import { bestResourceFederationFollowUp, bestResourceMineFollowUp, bestResourceResearchFollowUp, bestResourceUpgradeFollowUp, bestShipGainTechFollowUp } from '../src/heuristic2/resource-chain.js';
import { qicTechBridgeValue } from '../src/heuristic2/qic-tech-bridge.js';
import { federationPlanBonus } from '../src/heuristic2/federation-plan.js';
import { adjustOpeningPlan, assessOpeningPlan, openingPlanApplies, openingPlanBonus, openingPlanBudget, openingPlanBudgetCoverage, selectOpeningPlan } from '../src/heuristic2/opening-plan.js';
import { federationComponentShapes, federationComponentTriples, federationSatelliteDistance, fewestFederationSatellites } from '../src/heuristic2/federation-connectivity.js';
import { chooseWithMcts, mctsWindowEnabled, selectRolloutAction } from '../src/heuristic2/mcts.js';
import { fastForwardToMe } from '../src/heuristic2/selfsearch.js';
import { advancedTileOpportunity, evaluateState, federationPlans, firaksRealPiValuePerRound, hadschPiValuePerRound } from '../src/heuristic2/position.js';
import { advancedTrackFit, trackContextValue } from '../src/heuristic2/track-synergy.js';
import { ac2QicOutletValue, bestPowerRingValue, exploreShipActionUnlockValue, factionMineValue, fedComponentValue, federationPlacementValue, leechOfferValue, ownComponents, powerSavingOpportunity, scoreAction, standardShipTechOption } from '../src/heuristic2/score.js';
import { ac2SpecialValue, advTechTileValue, advancedOutletPreparationValue, artifactPowerCost, artifactResourceGain, boosterValue, costValue, creditStockValue, developmentBundleCoverage, federationTokenValue, gainValue, incomeNpv, ongoingTechTileValue, ownedTechTriggerVp, rangeSources, reachablePlanets, researchIncomeAt, researchLevelValue, scoringVp, shipUnlockValue, techOutletReadiness, techTileValue, terransGaiaStepValue, totalIncome, vpPullMult } from '../src/heuristic2/values.js';

function lfState(seed = 7): GameState {
  return newGame({ playerCount: 2, seed, factions: ['terrans', 'xenos'], lostFleet: true });
}

describe('标准科技持续收入估值', () => {
  it('incomeMult 只缩放 income 型科技片，一次性片与默认口径不变', () => {
    const state = lfState();
    const ctx = evalCtx(state, 0, {});
    const base = techTileValue(ctx, 'tech6');
    const income = incomeNpv(ctx, { knowledge: 1, credits: 1 });
    expect(techTileValue(evalCtx(state, 0, { tech: { incomeMult: 0.5 } }), 'tech6')).toBeCloseTo(base - income * 0.5, 6);
    expect(techTileValue(evalCtx(state, 0, { tech: { incomeMult: 0.5 } }), 'tech1')).toBe(techTileValue(ctx, 'tech1'));
    expect(techTileValue(evalCtx(state, 0, { tech: { incomeMult: 1 } }), 'tech6')).toBe(base);
  });
});

describe('科技＋研究组合的根静态权重', () => {
  it('只增加组合候选的一份静态分，普通研究与默认权重不变', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    for (const hex of Object.values(state.map)) delete hex.building;
    const hex = (Object.keys(state.map) as HexKey[]).find((key) => state.map[key]!.ship === undefined)!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    state.players[0]!.buildings.ts = 3;
    state.players[0]!.resources = { ore: 30, credits: 30, knowledge: 30, qic: 10 };
    const legal = enumerateActions(state, 0);
    const bundle = legal.find((action) => action.type === 'upgrade' && action.to === 'lab' &&
      action.techTile !== undefined && action.advTechTile === undefined && action.research !== null)!;
    const research = legal.find((action) => action.type === 'research')!;
    const baseCtx = evalCtx(state, 0, EVAL_OVERRIDES);
    const tunedOverrides = mergeCfg(EVAL_OVERRIDES, { lookahead: { techResearchActionWeight: 2 } });
    const tunedCtx = evalCtx(state, 0, tunedOverrides);
    const base = chooseWithLookahead(baseCtx, scoredActions(baseCtx, [bundle]), EVAL_OVERRIDES).value;
    const tuned = chooseWithLookahead(tunedCtx, scoredActions(tunedCtx, [bundle]), tunedOverrides).value;
    expect(tuned - base).toBeCloseTo(scoredActions(baseCtx, [bundle])[0]!.score, 6);
    const baseResearch = chooseWithLookahead(baseCtx, scoredActions(baseCtx, [research]), EVAL_OVERRIDES).value;
    const tunedResearch = chooseWithLookahead(tunedCtx, scoredActions(tunedCtx, [research]), tunedOverrides).value;
    expect(tunedResearch).toBe(baseResearch);
    const defaultOverrides = mergeCfg(EVAL_OVERRIDES, { lookahead: { techResearchActionWeight: 1 } });
    expect(chooseWithLookahead(evalCtx(state, 0, defaultOverrides), scoredActions(evalCtx(state, 0, defaultOverrides), [bundle]), defaultOverrides).value).toBe(base);
  });
});

describe('动态开局计划', () => {
  function actionState(): GameState {
    const state = lfState();
    state.phase = 'action';
    state.setupQueue = [];
    state.setupStage = null;
    state.currentPlayerIdx = 0;
    state.players[0]!.resources = { ore: 15, credits: 30, knowledge: 15, qic: 4 };
    return state;
  }

  it('无建筑时选择扩矿，有矿后按可行性转向学院链', () => {
    const state = actionState();
    expect(evalCtx(state, 0, {}).cfg.lookahead.openingPlan).toBe(false);
    expect(adjustOpeningPlan(state, 0, null, []).plan).toBe('mine-spread');
    const hex = (Object.keys(state.map) as HexKey[]).find((key) => state.map[key]!.planet === 'terra')!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.mine = 7;
    expect(selectOpeningPlan(state, 0, null)).toBe('academy-engine');
    state.round = 3;
    expect(adjustOpeningPlan(state, 0, 'mine-spread', []).plan).toBe('mine-spread');
  });

  it('Hadsch 扩矿计划不再获得额外族属优先级', () => {
    const state = actionState();
    state.players[0]!.faction = 'hadsch-hallas';
    const hadsch = assessOpeningPlan(state, 0, 'mine-spread').priority;
    state.players[0]!.faction = 'terrans';
    expect(assessOpeningPlan(state, 0, 'mine-spread').priority).toBeCloseTo(hadsch, 6);
  });

  it('Xenos 扩矿计划不再获得额外族属优先级', () => {
    const state = actionState();
    const xenos = assessOpeningPlan(state, 0, 'mine-spread').priority;
    state.players[0]!.faction = 'terrans';
    expect(assessOpeningPlan(state, 0, 'mine-spread').priority).toBeCloseTo(xenos, 6);
  });

  it('匹配计划的升级获得进展分，完成后保留计划', () => {
    const state = actionState();
    const hex = (Object.keys(state.map) as HexKey[]).find((key) => state.map[key]!.planet === 'terra')!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.mine = 7;
    const action = enumerateActions(state, 0).find((candidate) => candidate.type === 'upgrade' && candidate.to === 'ts')!;
    const academy = openingPlanBonus(state, 0, 'academy-engine', action, false);
    const spread = openingPlanBonus(state, 0, 'mine-spread', action, false);
    expect(academy).toBeGreaterThan(spread);
    expect(academy).toBeCloseTo(14 * 0.33, 6);
    const next = applyAction(state, action);
    expect(assessOpeningPlan(next, 0, 'academy-engine').progress).toBeCloseTo(0.33, 6);
    expect(selectOpeningPlan(next, 0, 'academy-engine')).toBe('academy-engine');
    const adjusted = adjustOpeningPlan(state, 0, 'academy-engine', [{ action, index: 0, score: 0 }]);
    expect(adjusted.scored[0]!.score).toBeCloseTo(academy, 6);
    state.round = 3;
    expect(adjustOpeningPlan(state, 0, 'academy-engine', [{ action, index: 0, score: 0 }]).scored[0]!.score).toBe(0);
  });

  it.each(['ac1', 'ac2'] as const)('首座%s建成即完成学院计划并获得完成奖励', (to) => {
    const state = actionState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'lab', player: 0 };
    state.players[0]!.buildings.lab = 2;
    state.players[0]!.resources = { ore: 6, credits: 6, knowledge: 0, qic: 0 };
    const action = enumerateActions(state, 0).find((candidate): candidate is Extract<Action, { type: 'upgrade' }> =>
      candidate.type === 'upgrade' && candidate.to === to && candidate.techTile !== undefined &&
      candidate.advTechTile === undefined && candidate.research === null,
    )!;
    const next = applyAction(state, action);
    expect(assessOpeningPlan(next, 0, 'academy-engine').complete).toBe(true);
    expect(selectOpeningPlan(next, 0, 'academy-engine')).not.toBe('academy-engine');
    expect(openingPlanBonus(state, 0, 'academy-engine', action, true)).toBeCloseTo(14 * 0.33 + 4, 6);
  });

  it('关闭扩矿计划只移除计划加成，不强制选择其他建筑链', () => {
    const state = actionState();
    expect(selectOpeningPlan(state, 0, null, false)).toBeNull();
    expect(adjustOpeningPlan(state, 0, null, [], false, false).plan).toBeNull();
    const hex = (Object.keys(state.map) as HexKey[]).find((key) => state.map[key]!.planet === 'terra')!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.mine = 7;
    expect(selectOpeningPlan(state, 0, null, false)).toBe('academy-engine');
    expect(selectOpeningPlan(state, 0, 'mine-spread', false)).toBe('academy-engine');
    expect(selectOpeningPlan(state, 0, 'mine-spread', true)).toBe('mine-spread');
  });

  it('计分板门控只在明确要求时排除无组联邦计分的对局', () => {
    const state = actionState();
    state.board.roundScoring = ['score1', 'score2', 'score3', 'score5', 'score6', 'score7'];
    expect(openingPlanApplies(state)).toBe(true);
    expect(openingPlanApplies(state, false)).toBe(true);
    expect(openingPlanApplies(state, true)).toBe(false);
    state.board.roundScoring[3] = 'score4';
    expect(openingPlanApplies(state, true)).toBe(true);
    state.round = 3;
    expect(openingPlanApplies(state)).toBe(false);
    expect(openingPlanApplies(state, true)).toBe(false);
  });

  it('整轮经济只追加计划建筑链的组合覆盖，默认零增量', () => {
    const state = actionState();
    const hex = (Object.keys(state.map) as HexKey[]).find((key) => state.map[key]!.planet === 'terra')!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.mine = 7;
    state.players[0]!.resources.ore = 5;
    state.players[0]!.resources.credits = 8;
    expect(openingPlanBudget(state, 0, 'academy-engine')).toEqual({ ore: 11, credits: 17 });
    const action = enumerateActions(state, 0).find((candidate) => candidate.type === 'upgrade' && candidate.to === 'ts')!;
    const next = applyAction(state, action);
    const before = openingPlanBudgetCoverage(state, 0, 'academy-engine');
    const after = openingPlanBudgetCoverage(next, 0, 'academy-engine');
    expect(after).toBeLessThan(before);
    const plain = openingPlanBonus(state, 0, 'academy-engine', action, false);
    const economy = openingPlanBonus(state, 0, 'academy-engine', action, false, true);
    expect(economy - plain).toBeCloseTo((after - before) * 6, 6);
    expect(openingPlanBonus(state, 0, 'academy-engine', action, false, false)).toBe(plain);
  });

  it('计划预算使用最便宜的邻接贸易站，并保持 Bescods 升级链', () => {
    const state = actionState();
    const keys = Object.keys(state.map) as HexKey[];
    const near = keys[0]!;
    const far = keys[1]!;
    state.map[near]!.building = { type: 'mine', player: 0 };
    state.map[far]!.building = { type: 'mine', player: 0 };
    const opponent = hexesWithin(state.map, near, 2).find((hex) => hex !== near && hex !== far)!;
    state.map[opponent]!.building = { type: 'mine', player: 1 };
    expect(upgradeCost(state, 0, near, 'ts').credits).toBe(3);
    expect(openingPlanBudget(state, 0, 'academy-engine')).toEqual({ ore: 11, credits: 14 });
    state.players[0]!.faction = 'bescods';
    state.map[near]!.building = { type: 'lab', player: 0 };
    state.map[far]!.building = { type: 'ts', player: 0 };
    expect(openingPlanBudget(state, 0, 'planetary-institute-engine')).toEqual({ ore: 4, credits: 6 });
  });

  it.each([false, true])('Pass 只在同组有可推进计划的主行动时扣分，预算估价 %s', (includeEconomy) => {
    const state = actionState();
    const hex = (Object.keys(state.map) as HexKey[]).find(key => state.map[key]!.planet === 'terra')!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.mine = 7;
    const legal = enumerateActions(state, 0);
    const pass = legal.find(action => action.type === 'pass')!;
    const conversion = legal.find(action => action.type === 'free-conversion')!;
    const upgrade = legal.find(action => action.type === 'upgrade' && action.to === 'ts')!;
    const scorePass = (actions: Action[]) => {
      const ranked = adjustOpeningPlan(state, 0, 'academy-engine',
        actions.map((action, index) => ({ action, index, score: 0 })), includeEconomy);
      expect(ranked.plan).toBe('academy-engine');
      return ranked.scored.find(candidate => candidate.action === pass)!.score;
    };
    const alone = openingPlanBonus(state, 0, 'academy-engine', pass, false, includeEconomy);
    expect(scorePass([pass, conversion])).toBe(alone);
    expect(scorePass([pass, conversion, upgrade])).toBeCloseTo(alone - 8, 10);
    expect(scorePass([upgrade, pass, conversion])).toBeCloseTo(alone - 8, 10);
  });

  it('开局计划加成后按新分数重排，topK 使用同一顺序', () => {
    const state = actionState();
    state.players[0]!.faction = 'hadsch-hallas';
    const hex = (Object.keys(state.map) as HexKey[]).find((key) => state.map[key]!.planet === 'terra')!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.mine = 7;
    const ctx = evalCtx(state, 0, EVAL_OVERRIDES);
    const legal = enumerateActions(state, 0).filter((action) => action.type === 'upgrade' || action.type === 'research');
    const scored = scoredActions(ctx, legal)
      .map((candidate) => ({ ...candidate, score: candidate.action.type === 'upgrade' ? 15 : 16 }))
      .sort((a, b) => b.score - a.score || stableStringify(a.action).localeCompare(stableStringify(b.action)) || a.index - b.index);
    const adjusted = adjustOpeningPlan(state, 0, 'academy-engine', scored);
    const scores = adjusted.scored.map((candidate) => candidate.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    const kept = pruneCandidates(ctx, adjusted.scored);
    expect(kept.map((candidate) => candidate.action)).toEqual(adjusted.scored.slice(0, kept.length).map((candidate) => candidate.action));
  });

});

describe('加程特殊建矿基底', () => {
  it('只调整 Booster5/Gleens 普通建矿，普通建矿与探索不变', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupQueue = [];
    state.setupStage = null;
    state.currentPlayerIdx = 0;
    for (const [, hex] of Object.entries(state.map).filter(([, hex]) => hex.planet === 'terra').slice(0, 2)) {
      hex.building = { type: 'mine', player: 0 };
    }
    state.players[0]!.buildings.mine = 6;
    state.players[0]!.colonizedPlanetTypes = ['terra'];
    Object.assign(state.players[0]!.resources, { ore: 15, credits: 30, knowledge: 15, qic: 7 });
    const base = evalCtx(state, 0, {});
    const tuned = evalCtx(state, 0, { ship: { specialMineBase: 7 } });
    const normal = enumerateActions(state, 0).find((action) => action.type === 'build-mine')!;
    const normalScore = scoreAction(base, normal);
    expect(scoreAction(tuned, normal)).toBe(normalScore);
    state.players[0]!.booster = 'booster5';
    const special = enumerateActions(state, 0).find((action) =>
      action.type === 'special-action' && action.action === 'booster5' &&
      action.payload?.hex !== undefined && state.map[action.payload.hex]!.planet !== 'transdim',
    )!;
    const before = scoreAction(base, special);
    expect(scoreAction(tuned, special) - before).toBe(5);
    expect(scoreAction(evalCtx(state, 0, { ship: { specialMineBase: 2 } }), special)).toBe(before);
    const explore = enumerateActions(state, 0).find((action) =>
      action.type === 'special-action' && action.action === 'booster5' && action.payload?.ship !== undefined,
    )!;
    expect(scoreAction(tuned, explore)).toBe(scoreAction(base, explore));
    state.players[0]!.faction = 'gleens';
    state.players[0]!.booster = null;
    const gleens = enumerateActions(state, 0).find((action) =>
      action.type === 'special-action' && action.action === 'gleens-range' &&
      action.payload?.hex !== undefined && state.map[action.payload.hex]!.planet !== 'transdim',
    )!;
    const gleensBase = evalCtx(state, 0, {});
    expect(scoreAction(evalCtx(state, 0, { ship: { specialMineBase: 7 } }), gleens) - scoreAction(gleensBase, gleens)).toBe(5);
  });
});

describe('vpPullMult（LF 登船费门槛拉力）', () => {
  // 机制默认中性（vpDeficitPull=0），测试显式注入 0.8 验证机制本身。
  const PULL = { explore: { vpDeficitPull: 0.8 } } as const;

  it('vp≥5 → 1；vp<5 且有剩余穿梭机 → >1 且随缺口增大', () => {
    const state = lfState();
    const ctx = evalCtx(state, 0, PULL);
    expect(vpPullMult(ctx)).toBe(1); // 初始 vp ≥ 5
    state.players[0]!.vp = 4;
    const m4 = vpPullMult(ctx);
    expect(m4).toBeGreaterThan(1);
    state.players[0]!.vp = 2;
    const m2 = vpPullMult(ctx);
    expect(m2).toBeGreaterThan(m4);
    // 精确公式：1 + pull×(cost−vp)/cost（cost=5）
    expect(m2).toBeCloseTo(1 + (0.8 * 3) / 5, 6);
  });

  it('穿梭机用完 → 1；基础变体 → 1；pull=0（默认）→ 1', () => {
    const state = lfState();
    const ctx = evalCtx(state, 0, PULL);
    state.players[0]!.vp = 3;
    expect(vpPullMult(ctx)).toBeGreaterThan(1);
    const [s0, s1] = state.board.ships;
    state.players[0]!.shuttles.push({ ship: s0!.id, slot: 1 }, { ship: s1!.id, slot: 1 }); // 2p 共 2 架
    expect(vpPullMult(ctx)).toBe(1);
    // 默认 cfg（pull=0）即使 vp<5 也是 1
    expect(vpPullMult(evalCtx(state, 0))).toBe(1);

    const base = newGame({ playerCount: 2, seed: 7, factions: ['terrans', 'xenos'], lostFleet: false });
    base.players[0]!.vp = 3;
    expect(vpPullMult(evalCtx(base, 0, PULL))).toBe(1);
  });
});

describe('低 VP 前期登船折扣', () => {
  it('只降低前三轮低 VP 的估价成本，默认与满门槛不变', () => {
    const state = lfState();
    state.players[0]!.vp = 5;
    const action: Action = { type: 'explore-ship', ship: 'twilight' };
    const base = scoreAction(evalCtx(state, 0, {}), action);
    const tune = { explore: { lowVpCostDiscount: 1 } } as const;
    expect(scoreAction(evalCtx(state, 0, tune), action) - base).toBeCloseTo(2.5, 6);
    expect(scoreAction(evalCtx(state, 0, {}), action)).toBe(base);
    state.players[0]!.vp = 10;
    expect(scoreAction(evalCtx(state, 0, tune), action)).toBe(scoreAction(evalCtx(state, 0, {}), action));
    state.players[0]!.vp = 5;
    state.round = 4;
    expect(scoreAction(evalCtx(state, 0, tune), action) - scoreAction(evalCtx(state, 0, {}), action)).toBe(0);
  });
});

describe('Terrans PI 盖亚回收', () => {
  it('回到 II 区的剩余魔力按节省的一步计值，其他族与未建 PI 不受影响', () => {
    const state = lfState();
    state.round = 2;
    state.players[0]!.buildings.pi = 0;
    state.players[0]!.power.gaia = 3;
    const tune = { leaf: { terransGaiaRecoveryMult: 1 } } as const;
    const ctx = evalCtx(state, 0, tune);
    expect(terransGaiaStepValue(ctx)).toBeCloseTo(3.15, 6);
    expect(scoreAction(ctx, { type: 'terrans-gaia-done' })).toBeCloseTo(3.15, 6);
    expect(evaluateState(state, 0, tune) - evaluateState(state, 0, {})).toBeCloseTo(1.575, 6);
    state.players[0]!.buildings.pi = 1;
    expect(terransGaiaStepValue(ctx)).toBe(0);
    expect(evaluateState(state, 1, tune)).toBe(evaluateState(state, 1, {}));
  });
});

describe('federationPotential（分量感知多簇并行）', () => {
  /** 找两对互不相邻的相邻格（两簇种子）。 */
  function twoClusterPairs(state: GameState): [HexKey, HexKey, HexKey, HexKey] {
    const keys = Object.keys(state.map) as HexKey[];
    const hA = keys[0]!;
    const nA = mapNeighbors(state.map, hA)[0]!;
    const near = new Set<HexKey>([...hexesWithin(state.map, hA, 2), ...hexesWithin(state.map, nA, 2)]);
    const hB = keys.find((k) => !near.has(k))!;
    const nB = mapNeighbors(state.map, hB).find((k) => !near.has(k))!;
    return [hA, nA, hB, nB];
  }

  function withMines(state: GameState, hexes: HexKey[]): GameState {
    const s = structuredClone(state);
    for (const h of hexes) {
      s.map[h]!.building = { type: 'mine', player: 0 };
    }
    return s;
  }

  it('第 2 簇按 fedGroup2Mult 加权进入叶估值；mult=0 时消失', () => {
    const base = lfState(11);
    const [hA, nA, hB, nB] = twoClusterPairs(base);
    const oneCluster = withMines(base, [hA, nA]);
    const twoClusters = withMines(base, [hA, nA, hB, nB]);
    // 显式注入 mult=0.7（默认值随调参变化，机制测试不动）
    const noFinal = { final: { weight: 0 }, leaf: { fedGroup2Mult: 0.7 } } as const;
    const v1 = evaluateState(oneCluster, 0, noFinal);
    const v2 = evaluateState(twoClusters, 0, noFinal);
    // 两枚新矿另有扩张价值 2 × mine.base(9) × mineMult(0.5)。
    const mineValue = 2 * 9 * 0.5;
    const expected = (2 / 7) ** 2 * 20 * 0.7 + mineValue;
    expect(v2 - v1).toBeCloseTo(expected, 3);
    // fedGroup2Mult=0 → 第 2 簇只保留矿的扩张价值，不再有簇潜力。
    const v1z = evaluateState(oneCluster, 0, { final: { weight: 0 }, leaf: { fedGroup2Mult: 0 } });
    const v2z = evaluateState(twoClusters, 0, { final: { weight: 0 }, leaf: { fedGroup2Mult: 0 } });
    expect(v2z - v1z).toBeCloseTo(mineValue, 6);
    // 单簇自身价值 = fedComponentValue(2, 20) + 两枚矿。
    const v0 = evaluateState(base, 0, noFinal);
    expect(v1 - v0).toBeCloseTo((2 / 7) ** 2 * 20 + mineValue, 3);
  });

  it('ownComponents excludeFedAdjacent：联邦邻格被排除', () => {
    const base = lfState(11);
    const [hA, nA] = twoClusterPairs(base);
    const s = withMines(base, [hA, nA]);
    expect(ownComponents(s, 0).pvs).toEqual([2]);
    const fed = structuredClone(s);
    fed.map[hA]!.federations.push(0);
    expect(ownComponents(fed, 0).pvs).toEqual([1]); // 联邦格自身永远排除
    expect(ownComponents(fed, 0, { excludeFedAdjacent: true }).pvs).toEqual([]); // 邻格是禁入区
    const ivits = structuredClone(fed);
    ivits.players[0]!.faction = 'ivits';
    expect(ownComponents(ivits, 0, { excludeFedAdjacent: true }).pvs).toEqual([1]);
  });

  it('fedComponentValue 超 7 贬值（贴大惩罚）', () => {
    expect(fedComponentValue(8, 40)).toBeLessThan(fedComponentValue(7, 40));
    expect(fedComponentValue(7, 40)).toBe(40);
  });
});


describe('Nevlas PI 的真实双倍电力', () => {
  it('建 PI 后名义 5pw 只消耗 3 个 III 区 token', () => {
    const state = lfState();
    state.players[0]!.faction = 'nevlas';
    const tune = { resources: { spendPower: 1.8 } } as const;
    expect(costValue(evalCtx(state, 0, tune), { power: 5 })).toBeCloseTo(9, 6);
    state.players[0]!.buildings.pi = 0;
    expect(costValue(evalCtx(state, 0, tune), { power: 5 })).toBeCloseTo(5.4, 6);
    state.players[0]!.faction = 'terrans';
    expect(costValue(evalCtx(state, 0, tune), { power: 5 })).toBeCloseTo(9, 6);
  });

  it('叶估值计入 PI 新增免费兑换的每轮 token 节省', () => {
    const state = lfState();
    state.players[0]!.faction = 'nevlas';
    const tune = { resources: { spendPower: 1.8 }, final: { weight: 0 }, leaf: { piAbilityMult: 0.5 } } as const;
    state.players[0]!.buildings.pi = 0;
    const withPotential = evaluateState(state, 0, tune);
    const withoutPotential = evaluateState(state, 0, { ...tune, leaf: { piAbilityMult: 0 } });
    expect(withPotential - withoutPotential).toBeCloseTo(3 * 1.8 * 5 * 0.5, 6);
  });

});


describe('Hadsch Hallas PI 的兑换价值', () => {
  it('叶估值按同收益普通兑换计算每轮最大节省', () => {
    const state = lfState();
    state.players[0]!.faction = 'hadsch-hallas';
    state.players[0]!.buildings.pi = 0;
    const tune = { resources: { spendPower: 1.8 }, final: { weight: 0 }, leaf: { piAbilityMult: 0.5 } } as const;
    expect(hadschPiValuePerRound(evalCtx(state, 0, tune))).toBeCloseTo(3.2, 6);
    const withPotential = evaluateState(state, 0, tune);
    const withoutPotential = evaluateState(state, 0, { ...tune, leaf: { piAbilityMult: 0 } });
    expect(withPotential - withoutPotential).toBeCloseTo(3.2 * 5 * 0.5, 6);
  });
});


describe('Moweyds Power Ring 的真实电力价值', () => {
  it('Ring 按落点的 +2pv 联邦增量评分，旧联邦邻格不为下一联邦计值', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const first = (Object.keys(state.map) as HexKey[])[0]!;
    const second = mapNeighbors(state.map, first)[0]!;
    state.map[first]!.building = { type: 'ts', player: 0 };
    state.map[second]!.building = { type: 'mine', player: 0 };
    state.players[0]!.faction = 'moweyds';
    state.players[0]!.buildings.pi = 0;
    const action: Action = { type: 'special-action', action: 'moweyds-ring', payload: { hex: second } };
    const ctx = evalCtx(state, 0, {});
    const expected = federationPlacementValue(ctx, second, 2) - federationPlacementValue(ctx, second, 0);
    expect(scoreAction(ctx, action)).toBeCloseTo(expected, 6);
    state.map[second]!.federations.push(0);
    expect(scoreAction(evalCtx(state, 0, {}), action)).toBe(0);
  });

  it('叶估值按剩余 Ring 数和最优落点计持续联邦潜力', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const first = (Object.keys(state.map) as HexKey[])[0]!;
    const second = mapNeighbors(state.map, first)[0]!;
    state.map[first]!.building = { type: 'ts', player: 0 };
    state.map[second]!.building = { type: 'mine', player: 0 };
    state.players[0]!.faction = 'moweyds';
    state.players[0]!.buildings.pi = 0;
    state.players[0]!.powerRings = 6;
    const tune = { final: { weight: 0 }, leaf: { piAbilityMult: 0.5 } } as const;
    const best = bestPowerRingValue(evalCtx(state, 0, tune));
    const withPotential = evaluateState(state, 0, tune);
    const withoutPotential = evaluateState(state, 0, { ...tune, leaf: { piAbilityMult: 0 } });
    expect(best).toBeGreaterThan(0);
    expect(withPotential - withoutPotential).toBeCloseTo(best * 5 * 0.5, 6);
    state.players[0]!.roundAbilityUsed = ['moweyds-ring'];
    const usedWithPotential = evaluateState(state, 0, tune);
    const usedWithoutPotential = evaluateState(state, 0, { ...tune, leaf: { piAbilityMult: 0 } });
    expect(usedWithPotential - usedWithoutPotential).toBeCloseTo(best * 4 * 0.5, 6);
  });
});


describe('Nevlas 换知识的 III 区机会成本', () => {
  it('普通 token 有移出成本，PI 双倍支付能力不被免费换知识浪费', () => {
    const state = lfState();
    state.players[0]!.faction = 'nevlas';
    state.players[0]!.power.bowl3 = 1;
    const tune = { resources: { spendPower: 1.8 } } as const;
    const action: Action = { type: 'free-conversion', conversion: 'nevlas-pw-k' };
    const before = scoreAction(evalCtx(state, 0, tune), action);
    expect(before).toBeCloseTo(0.5, 6);
    expect(pruneCandidates(evalCtx(state, 0, tune), [{ action, index: 0, score: before }])).toHaveLength(1);
    state.players[0]!.buildings.pi = 0;
    const after = scoreAction(evalCtx(state, 0, tune), action);
    expect(after).toBeCloseTo(-0.1, 6);
    expect(pruneCandidates(evalCtx(state, 0, tune), [{ action, index: 0, score: after }])).toHaveLength(0);
    expect(costValue(evalCtx(state, 0, tune), { gaiaPower: 3 })).toBeCloseTo(6, 6);
  });
});


describe('Ambas 交换 PI 的联邦收益', () => {
  it('交换使建筑组达到 7pv 时，按交换后的最优合法联邦评分', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    for (const hex of Object.values(state.map)) delete hex.building;
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 4) {
      const next = mapNeighbors(state.map, path[path.length - 1]!).find((h) => !path.includes(h))!;
      path.push(next);
    }
    const piHex = (Object.keys(state.map) as HexKey[]).find((h) =>
      path.every((p) => !hexesWithin(state.map, p, 2).includes(h)),
    )!;
    state.map[piHex]!.building = { type: 'pi', player: 0 };
    for (const [h, type] of [[path[0]!, 'mine'], [path[1]!, 'ts'], [path[2]!, 'lab'], [path[3]!, 'mine']] as const) {
      state.map[h]!.building = { type, player: 0 };
    }
    state.players[0]!.faction = 'ambas';
    state.players[0]!.buildings.pi = 0;
    state.players[0]!.power.bowl1 = 0;
    state.players[0]!.power.bowl2 = 0;
    state.players[0]!.power.bowl3 = 0;
    state.players[0]!.power.brainstone = 'none';
    expect(enumerateActions(state, 0).some((a) => a.type === 'form-federation')).toBe(false);
    const action: Action = { type: 'special-action', action: 'ambas-swap', payload: { hex: path[0]! } };
    const ctx = evalCtx(state, 0, { federation: { tokenOutletMult: 0.25 } });
    const next = applyAction(state, action);
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    expect(enumerateActions(next, 0).some(a => a.type === 'special-action' && a.action === 'ambas-swap')).toBe(false);
    const best = Math.max(...enumerateActions(next, 0).filter((a) => a.type === 'form-federation').map((a) =>
      scoreAction(evalCtx(next, 0, ctx.cfg), a),
    ));
    expect(best).toBeGreaterThan(0);
    expect(scoreAction(ctx, action)).toBeCloseTo(best, 6);
    expect(state.players[0]!.roundAbilityUsed).not.toContain('ambas-swap');
  });
});


describe('候选级科技链与 Lost Fleet 规划', () => {
  it('飞船爬轨按 payload.track 评分，不再所有轨道同分', () => {
    const state = lfState();
    const ctx = evalCtx(state, 0);
    const terra = scoreAction(ctx, {
      type: 'ship-action', action: 'ship-research', ship: 'eclipse', payload: { track: 'terra' },
    });
    const nav = scoreAction(ctx, {
      type: 'ship-action', action: 'ship-research', ship: 'eclipse', payload: { track: 'nav' },
    });
    const decline = scoreAction(ctx, {
      type: 'ship-action', action: 'ship-research', ship: 'eclipse',
    });
    expect(terra).not.toBe(nav);
    expect(decline).toBeLessThan(terra);
    expect(decline).toBeLessThan(nav);
  });

  it('飞船拿板区分高级片，并扣除被覆盖收入片的持续价值', () => {
    const state = lfState();
    state.round = 2;
    state.players[0]!.techTiles = ['tech4', 'tech8'];
    state.players[0]!.federationTokens = [{ id: 'fed2', flipped: false }];
    const ctx = evalCtx(state, 0);
    const action = (coverTechTile: 'tech4' | 'tech8'): Action => ({
      type: 'ship-action', action: 'ship-tech-tile', ship: 'rebellion',
      payload: { advTechTile: 'advtech13', coverTechTile, flipToken: 'fed2' },
    });
    expect(scoreAction(ctx, action('tech4'))).toBeGreaterThan(scoreAction(ctx, action('tech8')));
    const scoring = scoreAction(ctx, {
      type: 'ship-action', action: 'ship-tech-tile', ship: 'rebellion',
      payload: { advTechTile: 'advtech1', coverTechTile: 'tech4', flipToken: 'fed2' },
    });
    expect(scoreAction(ctx, action('tech4'))).toBeGreaterThan(scoring);
  });

  it('高级片门票期望按 L4 解锁，而不是 L3', () => {
    const state = lfState();
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[2] = 'advtech13';
    state.players[0]!.federationTokens = [];
    state.players[0]!.research.int = 3;
    const at3 = federationTokenValue(evalCtx(state, 0), 'fed2');
    state.players[0]!.research.int = 4;
    const at4 = federationTokenValue(evalCtx(state, 0), 'fed2');
    expect(at4).toBeGreaterThan(at3);
  });

  it('小行星终局提高 Eclipse 建矿，第三艘船提供扩展高级槽价值', () => {
    const state = lfState();
    const source = (Object.keys(state.map) as HexKey[]).find((h) => state.map[h]!.planet === 'terra')!;
    state.map[source]!.building = { type: 'mine', player: 0 };
    const asteroid = (Object.keys(state.map) as HexKey[]).find((h) => state.map[h]!.planet === 'asteroid')!;
    const mine: Action = {
      type: 'ship-action', action: 'ship-asteroid-mine', ship: 'eclipse', payload: { hex: asteroid },
    };
    state.board.finalScoring = ['gaia'];
    const withoutAsteroidFinal = scoreAction(evalCtx(state, 0, {}), mine);
    state.board.finalScoring = ['asteroid'];
    expect(scoreAction(evalCtx(state, 0, {}), mine)).toBeGreaterThan(withoutAsteroidFinal);

    const p = state.players[0]!;
    p.shuttles = [{ ship: 'twilight', slot: 0 }, { ship: 'rebellion', slot: 0 }];
    p.federationTokens = [{ id: 'fed2', flipped: false }];
    p.techTiles = ['tech4'];
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[6] = 'advtech13';
    const explore: Action = { type: 'explore-ship', ship: 'tfmars' };
    state.board.scoringExtension = 'vp';
    const vpExtension = scoreAction(evalCtx(state, 0), explore);
    state.board.scoringExtension = 'ships';
    expect(scoreAction(evalCtx(state, 0), explore)).toBeGreaterThan(vpExtension);
  });

  it('圣器按实际弃豆区计费，前期资源圣器有 tempo 溢价', () => {
    const state = lfState();
    const action: Action = { type: 'inspect-artifact', artifact: 'art-3c3o' };
    state.players[0]!.power.bowl1 = 6;
    state.players[0]!.power.bowl2 = 0;
    state.players[0]!.power.bowl3 = 0;
    const bowl1Score = scoreAction(evalCtx(state, 0), action);
    state.players[0]!.power.bowl1 = 0;
    state.players[0]!.power.bowl3 = 6;
    const bowl3Score = scoreAction(evalCtx(state, 0), action);
    expect(bowl3Score).toBeGreaterThan(bowl1Score);
    state.round = 3;
    expect(scoreAction(evalCtx(state, 0), action)).toBe(bowl3Score - 3);
  });

  it('Taklons 检视圣器优先弃普通豆，最后一枚脑石从循环移出', () => {
    const action: Action = { type: 'inspect-artifact', artifact: 'art-3c3o' };
    for (const brainstone of ['bowl1', 'bowl2', 'bowl3'] as const) {
      const state = lfState();
      const p = state.players[0]!;
      p.faction = 'taklons';
      p.power = { ...p.power, bowl1: 0, bowl2: 0, bowl3: 5, brainstone };
      const ctx = evalCtx(state, 0);
      const expectedCost = 5 * ctx.cfg.resources.spendPower + (brainstone === 'bowl3' ? 3 * ctx.cfg.resources.spendPower : ctx.cfg.resources.powerToken);
      expect(artifactPowerCost(ctx)).toBeCloseTo(expectedCost, 6);
      expect(scoreAction(ctx, action)).toBeCloseTo(
        gainValue(ctx, { credits: 3, ore: 3 }) + ctx.cfg.artifact.earlyResourceBonus - expectedCost,
        6,
      );
      if (brainstone !== 'bowl3') continue;
      state.phase = 'action';
      state.setupStage = null;
      state.setupQueue = [];
      state.currentPlayerIdx = 0;
      state.board.ships.find((s) => s.id === 'twilight')!.artifacts = [{ id: 'art-3c3o' }];
      p.shuttles = [{ ship: 'twilight', slot: 0 }];
      p.power.brainstone = 'gaia';
      expect(() => applyAction(state, action)).toThrow();
      p.power.brainstone = brainstone;
      const next = applyAction(state, action);
      expect(next.players[0]!.power.bowl3).toBe(0);
      expect(next.players[0]!.power.brainstone).toBe('none');
      expect(next.players[0]!.powerStats.discarded - p.powerStats.discarded).toBe(6);
    }
  });

  it('第 5 座可升级矿后才给首 TS 追赶估值，后续 TS 不重复计', () => {
    const state = lfState();
    const p = state.players[0]!;
    const hexes = Object.keys(state.map) as HexKey[];
    const action: Action = { type: 'upgrade', hex: hexes[0]!, to: 'ts' };
    for (const hex of hexes.slice(0, 4)) state.map[hex]!.building = { type: 'mine', player: 0 };
    p.buildings.mine = 4;
    const tune = { upgrade: { firstTsCatchUp: 6 } } as const;
    expect(scoreAction(evalCtx(state, 0, tune), action)).toBeCloseTo(scoreAction(evalCtx(state, 0), action), 6);
    state.map[hexes[4]!]!.building = { type: 'mine', player: 0 };
    p.buildings.mine = 3;
    expect(scoreAction(evalCtx(state, 0, tune), action) - scoreAction(evalCtx(state, 0), action)).toBeCloseTo(6, 6);
    state.map[hexes[4]!]!.gaiaformerOf = 0;
    state.map[hexes[4]!]!.planet = 'asteroid';
    delete state.map[hexes[4]!]!.building;
    expect(scoreAction(evalCtx(state, 0, tune), action)).toBeCloseTo(scoreAction(evalCtx(state, 0), action), 6);
    state.map[hexes[4]!]!.building = { type: 'mine', player: 0 };
    p.buildings.ts = 3;
    expect(scoreAction(evalCtx(state, 0, tune), action)).toBeCloseTo(scoreAction(evalCtx(state, 0), action), 6);
  });

  it('已有升级但未扩张时才计 TS/实验室的未扩张成本', () => {
    const state = lfState();
    const p = state.players[0]!;
    const hexes = Object.keys(state.map) as HexKey[];
    for (const hex of hexes.slice(0, 2)) state.map[hex]!.building = { type: 'mine', player: 0 };
    p.buildings.mine = 6;
    const tune = { upgrade: { beforeExpansionPenalty: 20 } } as const;
    const ts: Action = { type: 'upgrade', hex: hexes[0]!, to: 'ts' };
    const lab: Action = { type: 'upgrade', hex: hexes[0]!, to: 'lab', techTile: 'tech4', research: null };
    expect(scoreAction(evalCtx(state, 0, tune), ts)).toBeCloseTo(scoreAction(evalCtx(state, 0), ts), 6);
    p.buildings.ts = 3;
    expect(scoreAction(evalCtx(state, 0, tune), ts) - scoreAction(evalCtx(state, 0), ts)).toBeCloseTo(-20, 6);
    expect(scoreAction(evalCtx(state, 0, tune), lab) - scoreAction(evalCtx(state, 0), lab)).toBeCloseTo(-20, 6);
    state.map[hexes[2]!]!.building = { type: 'mine', player: 0 };
    p.buildings.mine = 5;
    expect(scoreAction(evalCtx(state, 0, tune), lab)).toBeCloseTo(scoreAction(evalCtx(state, 0), lab), 6);
    state.map[hexes[2]!]!.building = { type: 'ts', player: 0 };
    p.buildings.mine = 6;
    const late = structuredClone(state);
    late.round = 4;
    expect(scoreAction(evalCtx(late, 0, tune), lab) - scoreAction(evalCtx(late, 0), lab)).toBeCloseTo(0, 6);
    state.round = 1;
    expect(scoreAction(evalCtx(state, 0, { upgrade: { beforeExpansionPenalty: 0 } }), lab)).toBeCloseTo(scoreAction(evalCtx(state, 0), lab), 6);
  });

  it('一次性圣器按实际上限与 Gleens QIC→矿计价，探索预期共用', () => {
    const state = lfState();
    const p = state.players[0]!;
    p.resources = { ore: 14, credits: 29, knowledge: 14, qic: 0 };
    expect(artifactResourceGain(evalCtx(state, 0), 'art-3c3o')).toEqual({ credits: 1, ore: 1, knowledge: 0, qic: 0 });
    p.faction = 'gleens';
    expect(artifactResourceGain(evalCtx(state, 0), 'art-3k1q')).toEqual({ credits: 0, ore: 1, knowledge: 1, qic: 0 });
    p.buildings.ac2 = 0;
    expect(artifactResourceGain(evalCtx(state, 0), 'art-3k1q')).toEqual({ credits: 0, ore: 0, knowledge: 1, qic: 1 });

    p.resources = { ore: 0, credits: 10, knowledge: 0, qic: 0 };
    p.power = { ...p.power, bowl1: 0, bowl2: 0, bowl3: 6 };
    state.board.ships.find((s) => s.id === 'twilight')!.artifacts = [{ id: 'art-3k1q' }];
    const action: Action = { type: 'inspect-artifact', artifact: 'art-3k1q' };
    const ctx = evalCtx(state, 0, { explore: { shipSpecificMult: 1 } });
    const afterAc2 = scoreAction(ctx, action);
    const unlockAfterAc2 = shipUnlockValue(ctx, 'twilight');
    p.buildings.ac2 = 1;
    const convertedCtx = evalCtx(state, 0, { explore: { shipSpecificMult: 1 } });
    expect(afterAc2 - scoreAction(convertedCtx, action)).toBeCloseTo(ctx.cfg.resources.qic - ctx.cfg.resources.ore, 6);
    expect((unlockAfterAc2 - shipUnlockValue(convertedCtx, 'twilight')) * (1 / 0.35)).toBeCloseTo(ctx.cfg.resources.qic - ctx.cfg.resources.ore, 6);
  });

  it('新类型圣器只在首次殖民时计当轮新类型得分', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    state.board.ships.find((s) => s.id === 'twilight')!.artifacts = [{ id: 'art-proto' }];
    const p = state.players[0]!;
    p.shuttles = [{ ship: 'twilight', slot: 0 }];
    p.power.bowl1 = 6;
    state.board.roundScoring[0] = 'scorelf2';
    state.board.finalScoring = [];
    const action: Action = { type: 'inspect-artifact', artifact: 'art-proto' };
    const ctx = evalCtx(state, 0, {});
    const first = scoreAction(ctx, action);
    p.colonizedPlanetTypes.push('proto');
    expect(scoreAction(ctx, action)).toBe(first - scoringVp(ctx, 'build-mine-new-planet-type', 1, false));
    p.colonizedPlanetTypes.pop();
    expect(applyAction(state, action).players[0]!.vp - p.vp).toBe(10);
  });

  it('小行星圣器计小行星终局边际收益，原行星期望不变', () => {
    const state = lfState();
    state.players[0]!.colonizedPlanetTypes.push('asteroid', 'proto');
    state.board.finalScoring = ['gaia'];
    const asteroid: Action = { type: 'inspect-artifact', artifact: 'art-asteroid' };
    const proto: Action = { type: 'inspect-artifact', artifact: 'art-proto' };
    expect(scoreAction(evalCtx(state, 0), asteroid)).toBe(scoreAction(evalCtx(state, 0), proto));
    const withAsteroidFinal = structuredClone(state);
    withAsteroidFinal.board.finalScoring = ['asteroid'];
    expect(scoreAction(evalCtx(withAsteroidFinal, 0), asteroid)).toBeGreaterThan(
      scoreAction(evalCtx(withAsteroidFinal, 0), proto),
    );
  });

  it('充能按实际可充入量与实付 VP 计分', () => {
    const state = lfState();
    const p = state.players[0]!;
    p.power.bowl1 = 1;
    p.power.bowl2 = 0;
    p.power.bowl3 = 0;
    p.vp = 10;
    state.pending = { kind: 'charge', queue: [{ player: 0, amount: 4, vpCost: 3 }] };
    const score = scoreAction(evalCtx(state, 0), { type: 'charge' });
    expect(score).toBeCloseTo(2 * 0.75 * 1.4 - evalCtx(state, 0).cfg.charge.vpCostRate, 6);
    p.power.bowl1 = 2;
    expect(scoreAction(evalCtx(state, 0), { type: 'charge' })).toBeGreaterThan(0);
  });

  it('叶估值移除被覆盖科技片收入，并计入圣器收入', () => {
    const state = lfState();
    const p = state.players[0]!;
    p.techTiles = ['tech8'];
    const overrides = { final: { weight: 0 }, leaf: { techTileMult: 0.5, advTileMult: 0 } } as const;
    const before = evaluateState(state, 0, overrides);
    p.advTechTiles = [{ id: 'advtech4', covers: 'tech8' }];
    const covered = evaluateState(state, 0, overrides);
    expect(before - covered).toBeCloseTo(20, 6);
    p.artifacts = [{ id: 'art-1k1o' }];
    expect(evaluateState(state, 0, overrides) - covered).toBeCloseTo(12.5, 6);
  });

  it('一次性科技片可不重复折算，收入片仍保留长期价值', () => {
    const state = lfState();
    const p = state.players[0]!;
    p.techTiles = ['tech4'];
    expect(evaluateState(state, 0, { leaf: { onceTechMult: 1 } }) - evaluateState(state, 0, { leaf: { onceTechMult: 0 } })).toBeCloseTo(3.5, 6);
    p.techTiles = ['tech8'];
    expect(evaluateState(state, 0, { leaf: { onceTechMult: 1 } })).toBeCloseTo(evaluateState(state, 0, { leaf: { onceTechMult: 0 } }), 6);
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    p.advTechTiles = [{ id: 'advtech4', covers: 'tech8' }];
    expect(evaluateState(state, 0, { leaf: { onceTechMult: 1 } }) - evaluateState(state, 0, { leaf: { onceTechMult: 0 } })).toBeCloseTo(1, 6);
  });
});


describe('推进片阶段选择', () => {
  it('前期偏资源收入，末轮偏 Pass 得分', () => {
    const state = lfState();
    state.players[0]!.buildings.mine = 4;
    state.round = 1;
    const early = evalCtx(state, 0, {});
    expect(boosterValue(early, 'booster1')).toBeGreaterThan(boosterValue(early, 'booster6'));
    state.round = 6;
    const late = evalCtx(state, 0, {});
    expect(boosterValue(late, 'booster6')).toBeGreaterThan(boosterValue(late, 'booster1'));
  });

  it('开局建矿/射程行动的成长倍率不影响普通换片和收入片', () => {
    const state = lfState();
    const tune = { scoring: { setupSpecialMult: 2 } } as const;
    const before = boosterValue(evalCtx(state, 0, {}), 'booster4', { forSetup: true });
    const after = boosterValue(evalCtx(state, 0, tune), 'booster4', { forSetup: true });
    expect(after - before).toBeCloseTo(12, 6);
    expect(boosterValue(evalCtx(state, 0, tune), 'booster4')).toBeCloseTo(boosterValue(evalCtx(state, 0, {}), 'booster4'), 6);
    expect(boosterValue(evalCtx(state, 0, tune), 'booster1', { forSetup: true })).toBeCloseTo(boosterValue(evalCtx(state, 0, {}), 'booster1', { forSetup: true }), 6);
  });

  it('普通换片可读取真实特殊行动，开局仍用原估值', () => {
    const state = lfState();
    for (const [, hex] of Object.entries(state.map).filter(([, hex]) => hex.planet === 'terra').slice(0, 2)) {
      hex.building = { type: 'mine', player: 0 };
    }
    state.players[0]!.buildings.mine = 6;
    state.players[0]!.colonizedPlanetTypes = ['terra'];
    state.phase = 'action';
    state.setupQueue = [];
    state.setupStage = null;
    state.currentPlayerIdx = 0;
    Object.assign(state.players[0]!.resources, { ore: 15, credits: 30, knowledge: 15, qic: 7 });
    const tune = { scoring: { passSpecialRealMult: 1 } } as const;
    const options = { evaluateSpecialAction: scoreAction };
    const fixed = boosterValue(evalCtx(state, 0, {}), 'booster5', options);
    const real = boosterValue(evalCtx(state, 0, tune), 'booster5', options);
    const projected = structuredClone(state);
    projected.players[0]!.booster = 'booster5';
    const legal = enumerateActions(projected, 0).filter((action) => action.type === 'special-action' && action.action === 'booster5');
    const actual = Math.max(0, ...legal.map((action) => scoreAction(evalCtx(projected, 0, {}), action)));
    expect(legal.length).toBeGreaterThan(0);
    expect(actual).toBeGreaterThan(4);
    expect(real - fixed).toBeCloseTo((actual - 4) * 5 * 0.6, 6);
    expect(boosterValue(evalCtx(state, 0, tune), 'booster5', { forSetup: true, ...options }))
      .toBe(boosterValue(evalCtx(state, 0, {}), 'booster5', { forSetup: true, ...options }));
    expect(boosterValue(evalCtx(state, 0, {}), 'booster5', options)).toBe(fixed);
  });

  it('开局收入倍率只调收入 NPV，不影响普通换片和特殊行动', () => {
    const state = lfState();
    const tune = { scoring: { setupIncomeMult: 0.75 } } as const;
    const ctx = evalCtx(state, 0, {});
    const before = boosterValue(ctx, 'booster1', { forSetup: true });
    const after = boosterValue(evalCtx(state, 0, tune), 'booster1', { forSetup: true });
    const expected = gainValue(ctx, { ore: 1, knowledge: 1 }) * 5 * ctx.cfg.phase[ctx.phase].incomeMult * 0.25;
    expect(before - after).toBeCloseTo(expected, 6);
    expect(boosterValue(evalCtx(state, 0, tune), 'booster1')).toBeCloseTo(boosterValue(ctx, 'booster1'), 6);
    const specialBefore = boosterValue(ctx, 'booster4', { forSetup: true });
    const specialAfter = boosterValue(evalCtx(state, 0, tune), 'booster4', { forSetup: true });
    expect(specialBefore - specialAfter).toBeCloseTo(gainValue(ctx, { credits: 2 }) * 5 * ctx.cfg.phase[ctx.phase].incomeMult * 0.25, 6);
  });

  it('开局与 R1 收入次数相同时使用同一阶段 Pass 权重', () => {
    const state = lfState();
    state.round = 1;
    const ctx = evalCtx(state, 0, {});
    expect(boosterValue(ctx, 'booster9', { forSetup: true })).toBeCloseTo(boosterValue(ctx, 'booster9'), 6);
  });

});


describe('收入科技的建设出口', () => {
  it('一次轮首收入后才可升的 TS 计值，缺信用收入与后期不加', () => {
    const state = lfState();
    let lab: HexKey | null = null;
    for (const [key, hex] of Object.entries(state.map)) {
      if (hex.planet !== 'terra') continue;
      if (lab === null) {
        lab = key as HexKey;
        hex.building = { type: 'ts', player: 0 };
      } else {
        hex.building = { type: 'mine', player: 0 };
        break;
      }
    }
    expect(lab).not.toBeNull();
    for (const hex of Object.values(state.map)) {
      if (hex.building === undefined) hex.planet = 'empty';
    }
    state.players[0]!.buildings.mine = 6;
    state.players[0]!.buildings.ts = 3;
    state.players[0]!.colonizedPlanetTypes = ['terra'];
    state.players[0]!.booster = 'booster3';
    Object.assign(state.players[0]!.resources, { ore: 4, credits: 6, knowledge: 0, qic: 0 });
    state.board.techTilePositions = {
      terra: 'tech1', int: 'tech2', nav: 'tech3', eco: 'tech4', sci: 'tech6',
      gaia: 'tech7', free1: 'tech8', free2: 'tech5', free3: 'tech9',
    };
    state.board.techTiles = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`tech${index + 1}`, 1]));
    state.phase = 'action';
    state.setupQueue = [];
    state.setupStage = null;
    state.currentPlayerIdx = 0;
    const action: Action = { type: 'upgrade', hex: lab!, to: 'lab', techTile: 'tech8', research: null };
    expect(enumerateActions(state, 0)).toContainEqual(action);
    const base = scoreAction(evalCtx(state, 0, {}), action);
    const tune = { tech: { incomeOutletMult: 1 } } as const;
    expect(scoreAction(evalCtx(state, 0, tune), action)).toBeGreaterThan(base);
    expect(scoreAction(evalCtx(state, 0), action)).toBe(base);
    const tech5: Action = { ...action, techTile: 'tech5' };
    expect(scoreAction(evalCtx(state, 0, tune), tech5)).toBe(scoreAction(evalCtx(state, 0, {}), tech5));
    state.round = 4;
    expect(scoreAction(evalCtx(state, 0, tune), action) - scoreAction(evalCtx(state, 0, {}), action)).toBe(0);
  });
});

describe('Tinkering 充能阶段估价', () => {
  it('开启后与 leech 共用阶段倍率，默认及 QIC 片不变', () => {
    const state = lfState();
    state.players[0]!.faction = 'tinkeroids';
    const charge: Action = { type: 'choose-tinkering', tile: 'tink2' };
    const qic: Action = { type: 'choose-tinkering', tile: 'tink3' };
    state.round = 2;
    expect(scoreAction(evalCtx(state, 0, {}), charge)).toBeCloseTo(3, 6);
    expect(scoreAction(evalCtx(state, 0, { charge: { tinkeringPhaseMult: true } }), charge)).toBeCloseTo(4.2, 6);
    expect(scoreAction(evalCtx(state, 0, { charge: { tinkeringPhaseMult: true } }), qic)).toBeCloseTo(4, 6);
    state.round = 3;
    expect(scoreAction(evalCtx(state, 0, { charge: { tinkeringPhaseMult: true } }), charge)).toBeCloseTo(3.3, 6);
  });
});

describe('可研究时的 Pass 惩罚', () => {
  it('只在仍有合法研究时扣减，轨道全满不影响', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.players[0]!.resources.knowledge = 4;
    const action: Action = { type: 'pass', booster: null };
    expect(enumerateActions(state, 0).some((a) => a.type === 'research')).toBe(true);
    const baseline = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { pass: { researchAvailablePenalty: 2 } }), action))
      .toBeCloseTo(baseline - 2, 6);
    for (const track of Object.keys(state.players[0]!.research) as (keyof GameState['players'][number]['research'])[]) {
      state.players[0]!.research[track] = 5;
    }
    expect(enumerateActions(state, 0).some((a) => a.type === 'research')).toBe(false);
    expect(scoreAction(evalCtx(state, 0, { pass: { researchAvailablePenalty: 2 } }), action))
      .toBeCloseTo(baseline, 6);
  });
});

describe('初始矿的终局进程', () => {
  it('只在开启时复用普通建矿的终局边际公式，默认无影响', () => {
    const state = lfState();
    state.players[0]!.colonizedPlanetTypes = [];
    state.players[0]!.colonizedSectors = [];
    state.board.finalScoring = ['planetType'];
    const hex = (Object.keys(state.map) as HexKey[]).find((key) => state.map[key]!.planet === 'terra')!;
    const action: Action = { type: 'place-initial-mine', hex };
    const baseline = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { setup: { finalProgressMult: 0 } }), action)).toBeCloseTo(baseline, 6);
    const tuned = { setup: { finalProgressMult: 1 } } as const;
    const withProgress = scoreAction(evalCtx(state, 0, tuned), action);
    const withoutActionWeight = scoreAction(evalCtx(state, 0, { ...tuned, final: { actionWeight: 0 } }), action);
    const progress = withProgress - withoutActionWeight;
    expect(progress).not.toBe(0);
    expect(withProgress - baseline).toBeCloseTo(progress, 6);
  });
});

describe('PI 与学院距离终局', () => {
  it('远处学院升级按真实距离差计位次收益，默认不改变评分', () => {
    const state = lfState();
    const keys = Object.keys(state.map) as HexKey[];
    for (const hex of Object.values(state.map)) delete hex.building;
    const pi = keys[0]!;
    const near = keys.slice(1).reduce((best, hex) =>
      minDistanceToAny(state.map, [pi], hex) < minDistanceToAny(state.map, [pi], best) ? hex : best,
    );
    const far = keys.slice(1).reduce((best, hex) =>
      minDistanceToAny(state.map, [pi], hex) > minDistanceToAny(state.map, [pi], best) ? hex : best,
    );
    state.map[pi]!.building = { type: 'pi', player: 0 };
    state.map[near]!.building = { type: 'ac1', player: 0 };
    state.map[far]!.building = { type: 'lab', player: 0 };
    state.board.finalScoring = ['piAcademyDistance'];
    const next = structuredClone(state);
    next.map[far]!.building!.type = 'ac2';
    const beforeDistance = finalCount(state, 0, 'pi-academy-distance');
    const afterDistance = finalCount(next, 0, 'pi-academy-distance');
    expect(afterDistance).toBeGreaterThan(beforeDistance);

    let opponentPlaced = false;
    outer: for (const opponentPi of keys) {
      if (opponentPi === pi || opponentPi === near || opponentPi === far) continue;
      for (const opponentAcademy of keys) {
        if (opponentAcademy === pi || opponentAcademy === near || opponentAcademy === far || opponentAcademy === opponentPi) continue;
        state.map[opponentPi]!.building = { type: 'pi', player: 1 };
        state.map[opponentAcademy]!.building = { type: 'ac1', player: 1 };
        const count = finalCount(state, 1, 'pi-academy-distance');
        if (count > beforeDistance && count < afterDistance) {
          opponentPlaced = true;
          break outer;
        }
        delete state.map[opponentPi]!.building;
        delete state.map[opponentAcademy]!.building;
      }
    }
    expect(opponentPlaced).toBe(true);

    const action: Action = { type: 'upgrade', hex: far, to: 'ac2', techTile: 'tech1', research: null };
    const baseline = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { final: { distanceProgressMult: 0 } }), action)).toBeCloseTo(baseline, 6);
    const tuned = { final: { distanceProgressMult: 1, actionWeight: 0.5 } } as const;
    const withProgress = scoreAction(evalCtx(state, 0, tuned), action);
    const withoutActionWeight = scoreAction(
      evalCtx(state, 0, { final: { distanceProgressMult: 1, actionWeight: 0 } }),
      action,
    );
    const before = state.players.map((_, seat) => finalCount(state, seat, 'pi-academy-distance'));
    const after = [...before];
    after[0] = afterDistance;
    const rankVp = (counts: number[]): number => {
      const mine = counts[0]!;
      const better = counts.filter((count) => count > mine).length;
      const ties = counts.filter((count) => count === mine).length;
      const rewards = FINAL_RANK_VP.slice(better, better + ties);
      return rewards.reduce((sum, vp) => sum + vp, 0) / ties;
    };
    const expected = (rankVp(after) - rankVp(before)) * 0.5;
    expect(expected).toBeGreaterThan(0);
    expect(withProgress - withoutActionWeight).toBeCloseTo(expected, 6);
    expect(withProgress - baseline).toBeCloseTo(expected, 6);
  });
});

describe('叶估值的收入库存上限', () => {
  it('下一次收入只按实际可得资源计值，默认不变', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.mine = 7;
    state.players[0]!.resources.ore = 14;
    const baseline = evaluateState(state, 0, {});
    expect(evaluateState(state, 0, { leaf: { incomeCapMult: 1 } }) - baseline).toBeCloseTo(-6.25, 6);
    expect(evaluateState(state, 0, { leaf: { incomeCapMult: 0 } })).toBe(baseline);
  });
});

describe('开局后续建矿估值', () => {
  it('按真实开局结算后的最佳后续建矿计值，默认不改变落点评分', () => {
    const state = lfState();
    const action = enumerateActions(state, 0).find((a): a is Extract<Action, { type: 'place-initial-mine' }> => a.type === 'place-initial-mine')!;
    const hex = action.hex;
    const nextPlanet = mapNeighbors(state.map, hex).find((h) => state.map[h]!.ship === undefined)!;
    state.map[nextPlanet]!.planet = 'terra';
    const baseline = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { setup: { futureMineMult: 0 } }), action)).toBe(baseline);
    const next = applyAction(state, action);
    const best = Math.max(...(Object.keys(next.map) as HexKey[]).map((target) =>
      scoreAction(evalCtx(next, 0, {}), { type: 'build-mine', hex: target }),
    ));
    expect(best).toBeGreaterThan(0);
    expect(scoreAction(evalCtx(state, 0, { setup: { futureMineMult: 0.25 } }), action) - baseline)
      .toBeCloseTo(best * 0.25, 6);
  });
  it('开局按 1–3 格递减计算飞船可达性', () => {
    const state = lfState();
    const actions = enumerateActions(state, 0).filter((a): a is Extract<Action, { type: 'place-initial-mine' }> => a.type === 'place-initial-mine');
    let action = actions[0]!;
    let nearest = Infinity;
    for (const candidate of actions) {
      const distance = Math.min(...state.board.ships.map((ship) => minDistanceToAny(state.map, [candidate.hex], ship.hex)));
      if (distance < nearest) {
        nearest = distance;
        action = candidate;
      }
    }
    expect(nearest).toBeLessThanOrEqual(3);
    const expected = state.board.ships.reduce((sum, ship) => {
      const distance = minDistanceToAny(state.map, [action.hex], ship.hex);
      return sum + (distance >= 1 && distance <= 3 ? 4 - distance : 0);
    }, 0);
    expect(expected).toBeGreaterThan(0);
    const baseline = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { setup: { shipAccess: 1 } }), action) - baseline)
      .toBeCloseTo(expected, 6);
  });
});


describe('弱族候选语义', () => {
  it('兰提达前五轮保留最后一枚可升级矿，普通建矿和推进片均检查真实落点', async () => {
    const state = newGame({ playerCount: 2, seed: 101, factions: ['lantids', 'terrans'], lostFleet: true });
    state.phase = 'action';
    state.round = 4;
    state.setupStage = null;
    state.setupQueue = [];
    const p = state.players[0]!;
    p.buildings.mine = 1;
    p.buildings.lab--;
    p.booster = 'booster5';
    p.resources = { ore: 6, credits: 10, knowledge: 0, qic: 2 };
    const hex = { sector: '1', planet: 'terra', federations: [], deepSpace: false } as const;
    state.map = {
      '0,0': { ...hex, federations: [], building: { type: 'lab', player: 0 } },
      '1,0': { ...hex, federations: [], building: { type: 'mine', player: 1 } },
      '0,1': { ...hex, federations: [] },
      '-1,0': { ...hex, planet: 'lost', federations: [], satelliteOf: 1 },
    };
    for (let q = 2; q < 9; q++) {
      state.map[`${q},0`] = { ...hex, federations: [], additionalMine: 0, building: { type: 'mine', player: 1 } };
    }
    const lastShared: Action = { type: 'build-mine', hex: '1,0' };
    const boosted: Action = { type: 'special-action', action: 'booster5', payload: { hex: '1,0' } };
    const ordinary: Action = { type: 'build-mine', hex: '0,1' };
    const legal = enumerateActions(state, 0);
    const onLost: Action = { type: 'build-mine', hex: '-1,0' };
    const options = [lastShared, boosted, onLost, ordinary];
    for (const a of options) expect(legal).toContainEqual(a);
    const kept = () => preserveLantidsMine(evalCtx(state, 0), options);
    expect(kept()).toEqual([ordinary]);
    const agent = createAgent('builtin:eval', { seat: 0 });
    expect((await agent.decide(state, 0, options)).action).toEqual(ordinary);
    expect(preserveLantidsMine(evalCtx(state, 0), [boosted])).toEqual([boosted]);
    state.pending = { kind: 'free-mine', player: 0, opts: {}, thenCharge: [] };
    const freeMine: Action = { type: 'free-mine', hex: '0,1' };
    const freeLost: Action = { type: 'free-mine', hex: '-1,0' };
    const choices = enumerateActions(state, 0);
    expect(choices).toContainEqual(freeLost);
    expect(choices).toContainEqual(freeMine);
    expect(preserveLantidsMine(evalCtx(state, 0), choices)).toEqual([freeMine]);
    expect(preserveLantidsMine(evalCtx(state, 0), [freeLost])).toEqual([freeLost]);
    state.pending = null;
    state.round = 6;
    expect(kept()).toBe(options);
    state.round = 5;
    delete state.map['2,0']!.additionalMine;
    p.buildings.mine = 2;
    expect(kept()).toBe(options);
  });

  it('Lantids 附加矿不收改造费、不计新星球类型', () => {
    const state = newGame({ playerCount: 4, seed: 101, factions: ['lantids', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    const keys = Object.keys(state.map) as HexKey[];
    const own = keys.find((h) => state.map[h]!.planet === 'terra')!;
    const target = keys.find((h) => state.map[h]!.planet === 'titanium')!;
    state.map[own]!.building = { type: 'mine', player: 0 };
    state.map[target]!.building = { type: 'mine', player: 1 };
    const action: Action = { type: 'build-mine', hex: target };
    state.players[0]!.research.terra = 0;
    const terra0 = scoreAction(evalCtx(state, 0, {}), action);
    state.players[0]!.research.terra = 3;
    expect(scoreAction(evalCtx(state, 0, {}), action)).toBeCloseTo(terra0, 6);
    state.board.finalScoring = ['planetType'];
    const planetFinal = scoreAction(evalCtx(state, 0, {}), action);
    state.board.finalScoring = ['gaia'];
    expect(scoreAction(evalCtx(state, 0, {}), action)).toBeCloseTo(planetFinal, 6);
  });

  it('Ivits 空间站吃卫星终局与联邦连接价值', () => {
    const state = newGame({ playerCount: 4, seed: 102, factions: ['ivits', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    const hex = (Object.keys(state.map) as HexKey[]).find((h) => state.map[h]!.planet === 'empty')!;
    const action: Action = { type: 'special-action', action: 'ivits-sp', payload: { hex } };
    state.board.finalScoring = ['structure'];
    const withoutSatellite = scoreAction(evalCtx(state, 0, {}), action);
    state.board.finalScoring = ['satellite'];
    expect(scoreAction(evalCtx(state, 0, {}), action)).toBeGreaterThan(withoutSatellite);
  });

  it('Ivits 空间站自身贡献 1 点联邦电力', () => {
    const state = newGame({ playerCount: 4, seed: 102, factions: ['ivits', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    state.board.finalScoring = [];
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[source]!.building = { type: 'ts', player: 0 };
    const hex = mapNeighbors(state.map, source).find((h) => state.map[h]!.planet === 'empty' && state.map[h]!.ship === undefined)!;
    const action: Action = { type: 'special-action', action: 'ivits-sp', payload: { hex } };
    const ctx = evalCtx(state, 0, { federation: { spaceStationPvMult: 1 } });
    expect(scoreAction(ctx, action)).toBeCloseTo(3 + federationPlacementValue(ctx, hex, 1), 6);
    expect(scoreAction(ctx, action)).toBeGreaterThan(3 + federationPlacementValue(ctx, hex, 0));
    expect(scoreAction(evalCtx(state, 0, {}), action)).toBeCloseTo(3 + federationPlacementValue(evalCtx(state, 0, {}), hex, 0), 6);
  });
});


describe('深搜叶估值的发展项', () => {
  it('飞船与研究能力进入叶估值，不再只看见登船扣分', () => {
    const state = lfState();
    const before = evaluateState(state, 0);
    state.players[0]!.exploredShips = ['twilight'];
    const withShip = evaluateState(state, 0);
    expect(withShip - before).toBeGreaterThanOrEqual(10);
    state.players[0]!.research.terra = 3;
    expect(evaluateState(state, 0)).toBeGreaterThan(withShip);
  });

  it('末轮推进片的 Pass 潜力进入叶估值', () => {
    const state = lfState();
    state.round = 6;
    state.players[0]!.buildings.mine = 4;
    for (const h of (Object.keys(state.map) as HexKey[]).slice(0, 4)) {
      state.map[h]!.building = { type: 'mine', player: 0 };
    }
    const without = evaluateState(state, 0);
    state.players[0]!.booster = 'booster6';
    expect(evaluateState(state, 0) - without).toBeCloseTo(4 * 0.8 * 1.2, 6);
  });
});


describe('地球人盖亚阶段兑换', () => {
  function phase(tokens: number, credits: number) {
    const state = newGame({ playerCount: 2, seed: 7, lostFleet: true, factions: ['terrans', 'itars'] });
    state.phase = 'action';
    state.setupQueue = [];
    state.setupStage = null;
    state.round = 3;
    state.players[0]!.buildings.pi = 0;
    state.players[0]!.resources = { ore: 15, knowledge: 15, credits, qic: 0 };
    state.players[0]!.power.gaia = tokens;
    state.players[1]!.buildings.pi = 0;
    state.players[1]!.power.gaia = 4;
    state.pending = { kind: 'terrans-gaia', player: 0 };
    state.gaiaPhaseQueue = [1];
    return state;
  }
  const choose = async (state: GameState) =>
    (await createAgent('builtin:eval', { seat: 0 }).decide(state, 0, enumerateActions(state, 0))).action;

  it('先领取最后一钱，在库存满后结束，余豆归 II 区并交给下一座位', async () => {
    const state = phase(3, 29);
    const direct = applyAction(state, { type: 'terrans-gaia-done' });
    const credit = await choose(state);
    expect(credit).toEqual({ type: 'free-conversion', conversion: 'terrans-gaia-c' });
    const next = applyAction(state, credit);
    const done = await choose(next);
    expect(done).toEqual({ type: 'terrans-gaia-done' });
    const end = applyAction(next, done);
    expect(end.pending).toEqual({ kind: 'itars-gaia', player: 1 });
    direct.players[0]!.resources.credits++;
    expect(end).toEqual(direct);
  });

  it('钱与知识已满时按实际魔豆数领取矿或无上限的 QIC', async () => {
    const three = phase(3, 30);
    three.players[0]!.resources.ore = 14;
    expect(await choose(three)).toEqual({ type: 'free-conversion', conversion: 'terrans-gaia-o' });
    const four = phase(4, 30);
    const qic = await choose(four);
    expect(qic).toEqual({ type: 'free-conversion', conversion: 'terrans-gaia-q' });
    const next = applyAction(four, qic);
    expect(next.players[0]!.resources.qic).toBe(1);
    expect(await choose(next)).toEqual({ type: 'terrans-gaia-done' });
  });
});

describe('充能响应决策路径', () => {
  it('LF 轮初收入先取最多实充步数，同步数优先保留可立即花费的魔力', async () => {
    const state = lfState();
    state.phase = 'action';
    const p = state.players[0]!;
    Object.assign(p.power, { bowl1: 0, bowl2: 4, bowl3: 0, brainstone: 'none' });
    state.pending = { kind: 'income-order', player: 0, tokens: 1, charge: 4 };
    const agent = createAgent('builtin:eval', { seat: 0 });
    const pick = async () => (await agent.decide(state, 0, enumerateActions(state, 0).reverse())).action;
    // 两种均实充四步。先充能让四颗旧豆进 III，先拿新豆只有三颗进 III。
    expect(await pick()).toEqual({ type: 'income-order', order: 'charge-first' });

    // 先充能虽能立即花三点，却浪费两步。先拿三豆可充满五步，有两颗豆进 III。
    p.power.bowl2 = 3;
    state.pending = { kind: 'income-order', player: 0, tokens: 3, charge: 5 };
    expect(await pick()).toEqual({ type: 'income-order', order: 'tokens-first' });
  });

  it('主动充能选择可到达的最远脑石位置', async () => {
    const state = newGame({ playerCount: 2, seed: 7, factions: ['taklons', 'terrans'] });
    const p = state.players[0]!;
    Object.assign(p.power, { bowl1: 0, bowl2: 2, bowl3: 1, brainstone: 'bowl3' });
    state.pending = { kind: 'brainstone-charge', player: 0, then: null,
      alternative: { ...p.power, bowl2: 1, bowl3: 2, brainstone: 'bowl2' } };
    const decision = await createAgent('builtin:eval', { seat: 0 }).decide(state, 0, enumerateActions(state, 0).reverse());
    expect(decision.action).toEqual({ type: 'brainstone-charge', destination: 'bowl3' });
  });
  it('塔克隆研究所先用邀约把脑石充进 III，再获得新豆', async () => {
    const state = newGame({ playerCount: 2, seed: 7, factions: ['taklons', 'xenos'], lostFleet: true });
    const p = state.players[0]!;
    p.buildings.pi = 0;
    Object.assign(p.power, { bowl1: 0, bowl2: 1, bowl3: 0, brainstone: 'bowl2' });
    state.round = 2;
    state.pending = { kind: 'charge', queue: [{ player: 0, amount: 1, vpCost: 0 }] };
    const legal = enumerateActions(state, 0);
    const decision = await createAgent('builtin:eval', { seat: 0 }).decide(state, 0, legal);
    expect(decision.action).toEqual({ type: 'charge', tokenAfterCharge: true, brainstoneFirst: true });
  });
  it('前期即使扣 1vp 也接受 2pw，不被深搜库存折价否决', async () => {
    const state = lfState();
    const p = state.players[0]!;
    p.power.bowl1 = 2;
    p.power.bowl2 = 0;
    p.power.bowl3 = 0;
    p.vp = 10;
    state.pending = { kind: 'charge', queue: [{ player: 0, amount: 2, vpCost: 1 }] };
    const legal: Action[] = [{ type: 'charge' }, { type: 'decline-charge' }];
    const agent = createAgent('builtin:heuristic2', { seat: 0 });
    const decision = await agent.decide(state, 0, legal);
    expect(decision.action.type).toBe('charge');
  });
});


describe('地图联邦目标计数', () => {
  it('gleens 私有联邦与地形 L5 标记不占地图联邦目标名额', () => {
    const state = lfState();
    state.board.advTechTiles.fill(null);
    const overrides = { final: { weight: 0 }, leaf: { federationValue: 0 } } as const;
    const before = evaluateState(state, 0, overrides);
    state.players[0]!.federationTokens = [
      { id: 'gleens', flipped: false },
      { id: 'fed2', flipped: false, fromTerraformingL5: true },
    ];
    expect(evaluateState(state, 0, overrides)).toBeCloseTo(before, 6);
  });
});


describe('飞船解锁选择', () => {
  it('前期有六豆与收入圣器时优先 Twilight，而非按船名同分', () => {
    const state = lfState();
    state.board.finalScoring = ['structure'];
    const twilight = state.board.ships.find((s) => s.id === 'twilight')!;
    twilight.artifacts = [{ id: 'art-1k1o' }];
    state.players[0]!.power.bowl1 = 6;
    const ctx = evalCtx(state, 0, { explore: { shipSpecificMult: 1 } });
    const twilightScore = scoreAction(ctx, { type: 'explore-ship', ship: 'twilight' });
    const eclipseScore = scoreAction(ctx, { type: 'explore-ship', ship: 'eclipse' });
    expect(twilightScore).toBeGreaterThan(eclipseScore);
  });
});


describe('Firaks PI 能力', () => {
  it('已建 PI 的每轮降级爬轨进入叶估值', () => {
    const state = newGame({ playerCount: 4, seed: 202, factions: ['firaks', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    const before = evaluateState(state, 0);
    state.players[0]!.buildings.pi = 0;
    expect(evaluateState(state, 0) - before).toBeGreaterThanOrEqual(6 * 5 * 0.7);
  });

  it('降级行动同时计算升级贸易站与研究计分', () => {
    const state = newGame({ playerCount: 4, seed: 202, factions: ['firaks', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    state.round = 1;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    const action: Action = { type: 'special-action', action: 'firaks-down', payload: { hex, track: 'terra' } };
    state.board.roundScoring = ['score1', 'score3', 'score4', 'score5', 'score6', 'score7'];
    const without = scoreAction(evalCtx(state, 0, { research: { synergy: { round: 0 } } }), action);
    state.board.roundScoring = ['score5', 'score2', 'score4', 'score1', 'score6', 'score7'];
    expect(scoreAction(evalCtx(state, 0, { research: { synergy: { round: 0 } } }), action) - without).toBeCloseTo(4 + 2 * 0.8, 6);
  });
});


describe('充能 pending 的叶估值', () => {
  it('只计当前队列中自己的可接受邀约', () => {
    const state = lfState();
    state.phase = 'action';
    const p = state.players[0]!;
    p.power.bowl1 = 0;
    p.power.bowl2 = 2;
    p.power.brainstone = 'none';
    state.pending = { kind: 'charge', queue: [{ player: 0, amount: 2, vpCost: 1 }] };
    const ctx = evalCtx(state, 0);
    const expected = 2 * ctx.cfg.resources.chargePower * ctx.cfg.phase[ctx.phase].chargeMult - ctx.cfg.charge.vpCostRate;
    const without = structuredClone(state);
    without.pending = null;
    expect(evaluateState(state, 0) - evaluateState(without, 0)).toBeCloseTo(expected, 6);
    const other = structuredClone(state);
    other.pending = { kind: 'charge', queue: [{ player: 1, amount: 2, vpCost: 1 }] };
    expect(evaluateState(other, 0)).toBeCloseTo(evaluateState(without, 0), 6);
  });
});

describe('研究里程碑叶估值', () => {
  it('L3/L4/L5 每级都计 4vp，而非每轨只计一次', () => {
    const state = lfState();
    state.board.advTechTiles.fill(null);
    state.players[0]!.research.terra = 3;
    const at3 = evaluateState(state, 0);
    state.players[0]!.research.terra = 5;
    expect(evaluateState(state, 0) - at3).toBeCloseTo(8, 6);
  });
});


describe('LF 经济覆盖板收入', () => {
  it('L3/L4 按实际 pw/vp 覆盖面估值', () => {
    const state = lfState();
    state.board.economyOverlay = 'pw';
    expect(researchIncomeAt(state, 'eco', 3)).toEqual({ ore: 1, credits: 2, chargePower: 3 });
    state.board.economyOverlay = 'vp';
    expect(researchIncomeAt(state, 'eco', 4)).toEqual({ ore: 2, credits: 4, vp: 1 });
  });

  it('研究收入差倍率不影响非收入轨或统一资源价格', () => {
    const state = lfState();
    state.round = 2;
    state.players[0]!.research.eco = 1;
    const ctx = evalCtx(state, 0, {});
    const incomeDelta = incomeNpv(ctx, researchIncomeAt(state, 'eco', 2)!) -
      incomeNpv(ctx, researchIncomeAt(state, 'eco', 1)!);
    expect(incomeDelta).toBeGreaterThan(0);
    const baseline = researchLevelValue(ctx, 'eco', 2);
    const boosted = researchLevelValue(evalCtx(state, 0, { research: { incomeMult: 1.5 } }), 'eco', 2);
    expect(boosted - baseline).toBeCloseTo(incomeDelta * 0.5, 6);
    expect(researchLevelValue(evalCtx(state, 0, { research: { incomeMult: 1.5 } }), 'terra', 1))
      .toBeCloseTo(researchLevelValue(ctx, 'terra', 1), 6);
    expect(ctx.cfg.resources.ore).toBe(evalCtx(state, 0, { research: { incomeMult: 1.5 } }).cfg.resources.ore);
  });
});


describe('tech3 联邦电力', () => {
  it('补足联邦时按电力曲线计价，覆盖时扣除同等收益', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 3) {
      const previous = path[path.length - 1]!;
      const next = mapNeighbors(state.map, previous).find((h) => !path.includes(h))!;
      path.push(next);
    }
    state.map[path[0]!]!.building = { type: 'ts', player: 0 };
    state.map[path[1]!]!.building = { type: 'pi', player: 0 };
    state.map[path[2]!]!.building = { type: 'mine', player: 0 };
    state.players[0]!.techTiles = ['tech1'];
    expect(enumerateFederationShapes(state, 0)).toHaveLength(0);
    const expected = 2 + (1 - (6 / 7) ** 2) * 40;
    const tune = { tech: { federationPassiveMult: 1 } } as const;
    expect(techTileValue(evalCtx(state, 0, tune), 'tech3')).toBeCloseTo(expected, 6);
    expect(techTileValue(evalCtx(state, 0, {}), 'tech3')).toBe(2);
    const withTech = structuredClone(state);
    withTech.players[0]!.techTiles.push('tech3');
    expect(enumerateFederationShapes(withTech, 0).some((shape) => shape.satellites.length === 0)).toBe(true);
    expect(ongoingTechTileValue(evalCtx(withTech, 0, tune), 'tech3')).toBeCloseTo(expected, 6);
    expect(techTileValue(evalCtx(withTech, 0, {}), 'tech3')).toBe(2);
  });

  it('新建学院本身的第 4 电计入联邦收益', () => {
    const state = newGame({ playerCount: 4, seed: 101, factions: ['bescods', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 3) {
      path.push(mapNeighbors(state.map, path[path.length - 1]!).find((hex) => !path.includes(hex))!);
    }
    state.map[path[0]!]!.planet = 'terra';
    state.map[path[0]!]!.building = { type: 'ts', player: 0 };
    state.map[path[1]!]!.planet = 'empty';
    state.map[path[2]!]!.planet = 'terra';
    state.map[path[2]!]!.building = { type: 'ac1', player: 0 };
    const p = state.players[0]!;
    p.buildings.ts = 3;
    p.buildings.ac1 = 1;
    p.resources = { ore: 20, credits: 20, knowledge: 0, qic: 0 };
    const previous = state.board.techTilePositions.terra;
    const oldPosition = (Object.keys(state.board.techTilePositions) as (keyof typeof state.board.techTilePositions)[])
      .find((position) => state.board.techTilePositions[position] === 'tech3');
    if (oldPosition !== undefined) state.board.techTilePositions[oldPosition] = previous;
    state.board.techTilePositions.terra = 'tech3';
    const action: Action = { type: 'upgrade', hex: path[0]!, to: 'ac1', techTile: 'tech3', research: 'terra' };
    const next = applyAction(state, action);
    const without = structuredClone(next);
    without.players[0]!.techTiles = without.players[0]!.techTiles.filter((tile) => tile !== 'tech3');
    expect(fewestFederationSatellites(without, 0)).toBeNull();
    expect(fewestFederationSatellites(next, 0)).not.toBeNull();
    const baseline = scoreAction(evalCtx(state, 0, {}), action);
    const tuned = scoreAction(evalCtx(state, 0, { tech: { federationPassiveMult: 1 } }), action);
    expect(tuned - baseline).toBeCloseTo(40 * (1 - (6 / 7) ** 2), 6);

    const distant = structuredClone(state);
    while (path.length < 5) {
      const previous = path[path.length - 1]!;
      const nextHex = mapNeighbors(distant.map, previous).find((hex) =>
        !path.includes(hex) && path.slice(0, -1).every((earlier) => !mapNeighbors(distant.map, earlier).includes(hex)),
      )!;
      path.push(nextHex);
    }
    for (let i = 2; i < path.length; i++) {
      distant.map[path[i]!]!.planet = 'empty';
      delete distant.map[path[i]!]!.building;
    }
    distant.map[path[0]!]!.building!.type = 'lab';
    distant.map[path[4]!]!.planet = 'terra';
    distant.map[path[4]!]!.building = { type: 'ac1', player: 0 };
    distant.players[0]!.faction = 'terrans';
    distant.players[0]!.buildings.lab = 2;
    distant.players[0]!.buildings.ts = 4;
    const withTile = applyAction(distant, action);
    const withoutTile = structuredClone(withTile);
    withoutTile.players[0]!.techTiles = withoutTile.players[0]!.techTiles.filter((tile) => tile !== 'tech3');
    expect(fewestFederationSatellites(withoutTile, 0)).toBeNull();
    expect(fewestFederationSatellites(withTile, 0)).toBe(3);
    const expensiveBaseline = scoreAction(evalCtx(distant, 0, {}), action);
    expect(scoreAction(evalCtx(distant, 0, { tech: { federationPassiveMult: 1 } }), action)).toBeCloseTo(expensiveBaseline, 6);
    expect(scoreAction(evalCtx(distant, 0, { tech: { federationPassiveMult: 1, sourceFederationMaxSatellites: 0 } }), action))
      .toBeGreaterThan(expensiveBaseline);
  });
});


describe('种族能力计分语义', () => {
  it('Bescods 按 payload 轨道并计研究轮次分', () => {
    const state = newGame({ playerCount: 4, seed: 101, factions: ['bescods', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    state.round = 1;
    const action: Action = { type: 'special-action', action: 'bescods-up', payload: { track: 'terra' } };
    state.board.roundScoring = ['score1', 'score3', 'score4', 'score5', 'score6', 'score7'];
    const without = scoreAction(evalCtx(state, 0, { research: { synergy: { round: 0 } } }), action);
    state.board.roundScoring = ['score2', 'score3', 'score4', 'score5', 'score6', 'score7'];
    expect(scoreAction(evalCtx(state, 0, { research: { synergy: { round: 0 } } }), action) - without).toBeCloseTo(2, 6);
  });

  it('Bescods PI 的钛星新矿按 2 电计联邦潜力', () => {
    const state = newGame({ playerCount: 4, seed: 101, factions: ['bescods', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    const keys = Object.keys(state.map) as HexKey[];
    const target = keys.find((h) => state.map[h]!.planet === 'titanium')!;
    const source = keys.find((h) => h !== target)!;
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    const active = structuredClone(state);
    active.players[0]!.buildings.pi = 0;
    const ctx = evalCtx(active, 0, {});
    const expected = federationPlacementValue(ctx, target, 2) - federationPlacementValue(ctx, target, 1);
    const action: Action = { type: 'build-mine', hex: target };
    expect(scoreAction(ctx, action) - scoreAction(evalCtx(state, 0, {}), action)).toBeCloseTo(expected, 6);
  });

  it('Space Giants 建矿免两步改造费', () => {
    const state = newGame({ playerCount: 4, seed: 201, factions: ['space-giants', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    const keys = Object.keys(state.map) as HexKey[];
    const own = keys.find((h) => state.map[h]!.planet === 'proto')!;
    const target = keys.find((h) => state.map[h]!.planet === 'terra')!;
    state.map[own]!.building = { type: 'mine', player: 0 };
    const giants = scoreAction(evalCtx(state, 0, {}), {
      type: 'special-action', action: 'space-giants-mine', payload: { hex: target },
    });
    const booster = scoreAction(evalCtx(state, 0, {}), {
      type: 'special-action', action: 'booster4', payload: { hex: target },
    });
    expect(giants - booster).toBeCloseTo(3 * 2.5, 6);
  });

  it('Space Giants PI 计入立即获得的最佳科技片', () => {
    const state = newGame({ playerCount: 4, seed: 201, factions: ['space-giants', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    state.players[0]!.buildings.ts = 3;
    state.players[0]!.resources.ore = 10;
    state.players[0]!.resources.credits = 10;
    const action: Action = { type: 'upgrade', hex, to: 'pi' };
    const next = applyAction(state, action);
    expect(next.pending?.kind).toBe('gain-tech-tile');
    const best = Math.max(...enumerateActions(next, 0).map((follow) => scoreAction(evalCtx(next, 0, {}), follow)));
    const withoutTech = structuredClone(state);
    withoutTech.board.techTiles = {};
    withoutTech.board.advTechTiles.fill(null);
    for (const ship of withoutTech.board.ships) ship.techTiles = [];
    const gain = scoreAction(evalCtx(state, 0, {}), action) - scoreAction(evalCtx(withoutTech, 0, {}), action);
    expect(best).toBeGreaterThan(0);
    expect(gain).toBeCloseTo(best, 6);
  });

  it('Gleens PI 计入专属联邦标记与本轮联邦得分', () => {
    const state = newGame({ playerCount: 4, seed: 201, factions: ['gleens', 'space-giants', 'xenos', 'terrans'], lostFleet: true });
    state.round = 2;
    state.board.roundScoring[1] = 'score4';
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const action: Action = { type: 'upgrade', hex, to: 'pi' };
    const ctx = evalCtx(state, 0, {});
    const withoutToken = structuredClone(state);
    withoutToken.board.federationTokens.gleens = 0;
    const expected = federationTokenValue(ctx, 'gleens') + scoringVp(ctx, 'form-federation', 1, false);
    expect(scoreAction(ctx, action) - scoreAction(evalCtx(withoutToken, 0, {}), action)).toBeCloseTo(expected, 6);
  });
});


describe('free-mine 成本与科技片估值', () => {
  function pendingMine(opts: { freeTerraformSteps?: number; waiveMineCost?: boolean; unlimitedRange?: boolean }): {
    state: GameState;
    source: HexKey;
    target: HexKey;
  } {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    for (const hex of Object.values(state.map)) delete hex.building;
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    const target = mapNeighbors(state.map, source)[0]!;
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    state.map[target]!.planet = 'oxide';
    state.players[0]!.resources = { ore: 20, credits: 20, knowledge: 0, qic: 2 };
    state.pending = { kind: 'free-mine', player: 0, opts, thenCharge: [] };
    return { state, source, target };
  }

  it('免矿费不免改造费，免费步与加程 QIC 按 pending 选项计算', () => {
    const { state, source, target } = pendingMine({ freeTerraformSteps: 1, waiveMineCost: true });
    const action: Action = { type: 'free-mine', hex: target };
    const normal: Action = { type: 'build-mine', hex: target };
    const score = scoreAction(evalCtx(state, 0, {}), action);
    expect(score - scoreAction(evalCtx(state, 0, {}), normal)).toBeCloseTo(4 * 2.5 + 2, 6);
    const after = applyAction(state, action);
    expect(after.players[0]!.resources).toMatchObject({ ore: 20, credits: 20, qic: 2 });

    const far = (Object.keys(state.map) as HexKey[]).find((h) => minDistanceToAny(state.map, [source], h) === 3)!;
    state.map[far]!.planet = 'oxide';
    const distant: Action = { type: 'free-mine', hex: far };
    state.pending = { kind: 'free-mine', player: 0, opts: { waiveMineCost: true }, thenCharge: [] };
    const limited = scoreAction(evalCtx(state, 0, {}), distant);
    expect(limited - scoreAction(evalCtx(state, 0, {}), { type: 'build-mine', hex: far })).toBeCloseTo(2.5 + 2, 6);
    const unlimited = structuredClone(state);
    if (unlimited.pending?.kind !== 'free-mine') throw new Error('预期 free-mine pending');
    unlimited.pending.opts.unlimitedRange = true;
    expect(scoreAction(evalCtx(unlimited, 0, {}), distant) - limited).toBeCloseTo(4, 6);
  });

  it('techlf1 使用后续免费矿的最佳真实落点估值', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    for (const hex of Object.values(state.map)) delete hex.building;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const target = mapNeighbors(state.map, hex).find((h) => state.map[h]!.ship === undefined)!;
    state.map[target]!.planet = 'terra';
    const p = state.players[0]!;
    p.buildings.ts = 3;
    p.resources = { ore: 20, credits: 20, knowledge: 0, qic: 0 };
    p.shuttles = [{ ship: 'tfmars', slot: 0 }];
    state.board.ships.find((s) => s.id === 'tfmars')!.techTiles = ['techlf1'];
    const action: Action = { type: 'upgrade', hex, to: 'lab', techTile: 'techlf1', ship: 'tfmars', research: null };
    const ordinary: Action = { type: 'upgrade', hex, to: 'lab', techTile: 'tech4', ship: 'tfmars', research: null };
    const next = applyAction(state, action);
    expect(next.pending?.kind).toBe('free-mine');
    const best = Math.max(...enumerateActions(next, 0)
      .filter((follow) => follow.type === 'free-mine')
      .map((follow) => scoreAction(evalCtx(next, 0, {}), follow)));
    const ctx = evalCtx(state, 0, {});
    expect(best).toBeGreaterThan(5);
    expect(scoreAction(ctx, action) - scoreAction(ctx, ordinary)).toBeCloseTo(
      best + techTileValue(ctx, 'techlf1') - 5 - techTileValue(ctx, 'tech4'),
      6,
    );
  });
});


describe('舰载射程科技估值', () => {
  it('techlf2 与导航一样计新增可及星球，持有时不重复加射程', () => {
    const state = lfState();
    const source = (Object.keys(state.map) as HexKey[]).find((h) => state.map[h]!.ship === undefined)!;
    state.map[source]!.building = { type: 'mine', player: 0 };
    const target = (Object.keys(state.map) as HexKey[]).find((h) =>
      minDistanceToAny(state.map, [source], h) === 2 && state.map[h]!.ship === undefined,
    )!;
    state.map[target]!.planet = 'terra';
    expect(techTileValue(evalCtx(state, 0, {}), 'techlf2')).toBe(2.5 + 1.5);
    const tune = { tech: { rangePassiveMult: 1 } } as const;
    const ctx = evalCtx(state, 0, tune);
    const added = reachablePlanets(state, 0, 2) - reachablePlanets(state, 0, 1);
    expect(added).toBeGreaterThan(0);
    const expected = ctx.cfg.research.rangePerStep + added * 3 + ctx.cfg.tech.coverOption;
    expect(techTileValue(ctx, 'techlf2')).toBeCloseTo(expected, 6);
    const holding = structuredClone(state);
    holding.players[0]!.techTiles = ['techlf2'];
    expect(rangeOf(holding.players[0]!)).toBe(2);
    expect(techTileValue(evalCtx(holding, 0, tune), 'techlf2')).toBeCloseTo(expected - ctx.cfg.tech.coverOption, 6);
  });
});


describe('升级充能邀约', () => {
  it('普通与飞船升级都按接收者最高建筑重复计对手收益', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    const opponentHex = hexesWithin(state.map, hex, 2).find((key) => key !== hex)!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    state.map[opponentHex]!.building = { type: 'mine', player: 1 };
    const action: Action = { type: 'upgrade', hex, to: 'ts' };
    expect(scoreAction(evalCtx(state, 0, {}), action) - scoreAction(evalCtx(state, 0, { upgrade: { chargeOfferMult: 1 } }), action)).toBeCloseTo(1.05, 6);
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const lab: Action = { type: 'upgrade', hex, to: 'lab', techTile: 'tech4', research: null };
    expect(scoreAction(evalCtx(state, 0, {}), lab) - scoreAction(evalCtx(state, 0, { upgrade: { chargeOfferMult: 1 } }), lab)).toBeCloseTo(1.05, 6);
    state.map[hex]!.building = { type: 'ts', player: 0 };
    state.players[0]!.exploredShips = ['twilight'];
    state.players[0]!.shuttles = [{ ship: 'twilight', slot: 0 }];
    state.players[0]!.power.bowl3 = 3;
    state.board.ships.find((ship) => ship.id === 'twilight')!.shuttleSlots[0] = 0;
    const ship: Action = { type: 'ship-action', action: 'ship-upgrade-ts-lab', ship: 'twilight', payload: { hex, techTile: 'tech4' } };
    expect(scoreAction(evalCtx(state, 0, {}), ship) - scoreAction(evalCtx(state, 0, { upgrade: { chargeOfferMult: 1 } }), ship)).toBeCloseTo(1.05, 6);
  });
});

describe('新矿加入既有联邦的终局边际', () => {
  it('按邻接既有联邦后的真实建筑计数差估值', () => {
    const state = lfState();
    const keys = Object.keys(state.map) as HexKey[];
    const target = keys[0]!;
    const anchor = mapNeighbors(state.map, target)[0]!;
    state.map[target]!.planet = 'terra';
    state.map[anchor]!.building = { type: 'mine', player: 0 };
    state.map[anchor]!.federations = [0];
    const opponents = keys.filter((key) => key !== target && key !== anchor);
    state.map[opponents[0]!]!.building = { type: 'mine', player: 1 };
    state.map[opponents[0]!]!.federations = [1];
    state.map[opponents[1]!]!.building = { type: 'mine', player: 1 };
    state.map[opponents[1]!]!.federations = [1];
    state.board.finalScoring = ['structureFed'];
    const action: Action = { type: 'build-mine', hex: target };
    const without = structuredClone(state);
    without.board.finalScoring = [];
    expect(scoreAction(evalCtx(state, 0), action) - scoreAction(evalCtx(without, 0), action))
      .toBeCloseTo(3 * evalCtx(state, 0).cfg.final.actionWeight, 6);
  });
});

describe('Lost Planet 的真实终局边际', () => {
  it('计建筑、Lost 类型和所在深空扇区，但不增加卫星数', () => {
    const state = lfState();
    const target = (Object.keys(state.map) as HexKey[]).find((hex) =>
      state.map[hex]!.ship === undefined && state.map[hex]!.planet === 'empty',
    )!;
    state.map[target]!.deepSpace = true;
    state.map[mapNeighbors(state.map, target)[0]!]!.building = { type: 'sp', player: 0 };
    state.players[0]!.research.nav = 4;
    state.players[0]!.resources.knowledge = 4;
    state.players[0]!.federationTokens = [{ id: 'fed5', flipped: false }];
    state.board.finalScoring = ['structure', 'planetType', 'deepSpace', 'sector', 'satellite'];
    const action: Action = { type: 'research', track: 'nav', hex: target, flipToken: 'fed5' };
    const without = structuredClone(state);
    without.board.finalScoring = [];
    const tune = { research: { synergy: { final: 0 } } } as const;
    const original = structuredClone(state);
    const ctx = evalCtx(state, 0, tune);
    const value = scoreAction(ctx, action);
    expect(scoreAction(ctx, action)).toBe(value);
    expect(state).toEqual(original);
    expect(value - scoreAction(evalCtx(without, 0, tune), action))
      .toBeCloseTo(3 * 18 * ctx.cfg.final.actionWeight, 6);
    const next = applyAction(state, action, { assumeLegal: true });
    expect(finalCount(next, 0, 'structure')).toBe(1);
    expect(finalCount(next, 0, 'planet-type')).toBe(1);
    expect(finalCount(next, 0, 'deep-space')).toBe(1);
    expect(finalCount(next, 0, 'sector')).toBe(0);
    expect(finalCount(next, 0, 'satellite')).toBe(0);
  });
});

describe('Lost Planet 的即时建矿触发', () => {
  it('计建矿、新类型、新扇区与持有科技触发', () => {
    const state = lfState();
    const target = (Object.keys(state.map) as HexKey[]).find((hex) =>
      state.map[hex]!.ship === undefined && state.map[hex]!.planet === 'empty',
    )!;
    state.map[target]!.deepSpace = true;
    state.map[mapNeighbors(state.map, target)[0]!]!.building = { type: 'sp', player: 0 };
    const p = state.players[0]!;
    p.research.nav = 4;
    p.resources.knowledge = 4;
    p.federationTokens = [{ id: 'fed5', flipped: false }];
    p.advTechTiles = [{ id: 'advtech14', covers: 'tech1' }];
    state.round = 2;
    state.board.roundScoring = ['score3', 'scorelf1', 'scorelf2', 'score3', 'score3', 'score3'];
    state.board.finalScoring = [];
    const action: Action = { type: 'research', track: 'nav', hex: target, flipToken: 'fed5' };
    const without = structuredClone(state);
    without.board.roundScoring = [];
    const tune = { research: { synergy: { round: 0 } } } as const;
    const ctx = evalCtx(state, 0, tune);
    const expected = scoringVp(ctx, 'build-mine') +
      scoringVp(ctx, 'build-mine-new-planet-type') + scoringVp(ctx, 'build-mine-new-sector');
    expect(scoreAction(ctx, action) - scoreAction(evalCtx(without, 0, tune), action)).toBeCloseTo(expected, 6);
    const vp = p.vp;
    const next = applyAction(state, action, { assumeLegal: true });
    expect(next.players[0]!.vp - vp).toBe(6);
  });
});

describe('Lost Planet 的种族建矿收益', () => {
  it.each(['geodens', 'darkanians'] as const)('%s 的 Lost Planet 使用与普通建矿相同的种族收益', (faction) => {
    const state = lfState();
    const target = (Object.keys(state.map) as HexKey[]).find((hex) =>
      state.map[hex]!.ship === undefined && state.map[hex]!.planet === 'empty',
    )!;
    const p = state.players[0]!;
    p.faction = faction;
    p.buildings.pi = 0;
    p.research.nav = 4;
    p.resources.knowledge = 4;
    p.federationTokens = [{ id: 'fed5', flipped: false }];
    const action: Action = { type: 'research', track: 'nav', hex: target, flipToken: 'fed5' };
    const other = structuredClone(state);
    other.players[0]!.faction = 'terrans';
    const expected = faction === 'geodens' ? { knowledge: 3 } : { credits: 2, knowledge: 1 };
    const tune = { research: { synergy: { faction: 0 } } } as const;
    expect(scoreAction(evalCtx(state, 0, tune), action) - scoreAction(evalCtx(other, 0, tune), action))
      .toBeCloseTo(gainValue(evalCtx(state, 0, tune), expected), 6);
  });
});

describe('Lost Planet 的补程费用', () => {
  it('失落星补进联邦的整组建筑计入终局位次，估价保留输入地图', () => {
    const s = newGame({ playerCount: 4, seed: 3, factions: ['terrans', 'xenos', 'ambas', 'taklons'], lostFleet: true });
    const p = s.players[0]!;
    p.research.nav = 4;
    p.federationTokens = [{ id: 'fed2', flipped: false }];
    const empty = { planet: 'empty' as const, sector: '1', deepSpace: false, federations: [] };
    s.map = {
      '0,0': { ...empty, planet: 'terra', building: { player: 0, type: 'mine' } },
      '2,0': { ...empty, satelliteOf: 0, federations: [0] },
      '3,0': { ...empty }, '0,2': { ...empty },
      '4,0': { ...empty, planet: 'terra', building: { player: 0, type: 'mine' } },
      '8,0': { ...empty, planet: 'desert', building: { player: 1, type: 'mine' }, federations: [1] },
    };
    s.board.finalScoring = ['structureFed'];
    s.board.roundScoring = [];
    const original = structuredClone(s.map);
    const ctx = evalCtx(s, 0, { research: { lostPlanetShapeMult: 0 }, final: { actionWeight: 1 } });
    const score = (hex: HexKey) => scoreAction(ctx, { type: 'research', track: 'nav', flipToken: 'fed2', hex });
    expect(score('3,0') - score('0,2')).toBeCloseTo(18, 6);
    expect(s.map).toEqual(original);
  });

  it('同一决策中按拿片和盖片后的射程计价，含用即时收入才付得起的格', () => {
    const s = lfState();
    const p = s.players[0]!;
    p.research.nav = 4;
    p.resources.qic = 0;
    p.federationTokens = [{ id: 'fed2', flipped: false }, { id: 'fed2', flipped: false }];
    s.board.finalScoring = [];
    s.board.roundScoring = [];
    const empty = { planet: 'empty' as const, sector: '1', deepSpace: false, federations: [] };
    s.map = { '0,0': { ...empty, planet: 'terra', building: { player: 0, type: 'mine' } },
      '4,0': { ...empty }, '5,0': { ...empty } };
    const difference = (ctx: ReturnType<typeof evalCtx>, choice: Extract<Action, {type: 'gain-tech-tile'}>) =>
      scoreAction(ctx, { ...choice, lostPlanetHex: '4,0' }) - scoreAction(ctx, { ...choice, lostPlanetHex: '5,0' });
    const tune = { research: { lostPlanetShapeMult: 0 } } as const;
    const take: Extract<Action, {type: 'gain-tech-tile'}> = { type: 'gain-tech-tile', techTile: 'techlf2',
      research: 'nav', flipToken: 'fed2' };
    const ctx = evalCtx(s, 0, tune);
    expect(difference(ctx, take)).toBeCloseTo(0, 6);
    expect(difference(ctx, { ...take, techTile: 'tech1' })).toBeCloseTo(costValue(ctx, { qic: 1 }), 6);
    p.techTiles = ['techlf2', 'tech2'];
    p.resources.qic = 1;
    const coverCtx = evalCtx(s, 0, tune);
    const cover = { ...take, techTile: null, advTechTile: 'advtech2', coverTechTile: 'techlf2', researchFlipToken: 'fed2' } as const;
    expect(difference(coverCtx, cover)).toBeCloseTo(costValue(coverCtx, { qic: 1 }), 6);
    expect(difference(coverCtx, { ...cover, coverTechTile: 'tech2' })).toBeCloseTo(0, 6);
  });

  it('按真实候选 QIC 成本区分远格与近格', () => {
    const state = lfState();
    const target = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.planet === 'empty')!;
    state.map[mapNeighbors(state.map, target)[0]!]!.building = { type: 'sp', player: 0 };
    const p = state.players[0]!;
    p.research.nav = 4;
    p.resources.knowledge = 4;
    p.resources.qic = 15;
    p.federationTokens = [{ id: 'fed5', flipped: false }];
    const candidates = lostPlanetCandidates(state, 0);
    const cheap = candidates.find((candidate) => candidate.qic === 0)!;
    const expensive = candidates.find((candidate) => candidate.qic > 0)!;
    state.board.finalScoring = [];
    state.board.roundScoring = [];
    const tune = { research: { lostPlanetShapeMult: 0 } } as const;
    const cheapAction: Action = { type: 'research', track: 'nav', hex: cheap.hex, flipToken: 'fed5' };
    const expensiveAction: Action = { type: 'research', track: 'nav', hex: expensive.hex, flipToken: 'fed5' };
    const ctx = evalCtx(state, 0, tune);
    expect(scoreAction(ctx, cheapAction) - scoreAction(ctx, expensiveAction))
      .toBeCloseTo(costValue(ctx, { qic: expensive.qic }), 6);
  });
});

describe('联邦分量选址', () => {
  it('7pv 后价值下降但仍保留完成高密度联邦的集聚奖励', () => {
    const state = lfState();
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 4) {
      const previous = path[path.length - 1]!;
      const next = mapNeighbors(state.map, previous).find((h) => !path.includes(h))!;
      path.push(next);
    }
    state.map[path[0]!]!.building = { type: 'ac1', player: 0 };
    state.map[path[1]!]!.building = { type: 'pi', player: 0 };
    state.map[path[2]!]!.building = { type: 'mine', player: 0 };
    expect(ownComponents(state, 0).pvs).toEqual([7]);
    expect(federationPlacementValue(evalCtx(state, 0, {}), path[3]!)).toBeCloseTo(38, 6);
  });

  it('合流达到门槛按完成组估值，未达门槛默认轻罚且可配置正价值', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    for (const hex of Object.values(state.map)) delete hex.building;
    const target = (Object.keys(state.map) as HexKey[]).find((center) => {
      if (state.map[center]!.ship !== undefined) return false;
      const ns = mapNeighbors(state.map, center).filter((h) => state.map[h]!.ship === undefined);
      return ns.some((a, i) => ns.slice(i + 1).some((b) => !mapNeighbors(state.map, a).includes(b)));
    })!;
    const neighbors = mapNeighbors(state.map, target).filter((h) => state.map[h]!.ship === undefined);
    const left = neighbors[0]!;
    const right = neighbors.find((h) => h !== left && !mapNeighbors(state.map, left).includes(h))!;
    state.map[target]!.planet = 'terra';
    state.map[left]!.planet = 'terra';
    state.map[right]!.planet = 'terra';
    state.map[left]!.building = { type: 'pi', player: 0 };
    state.map[right]!.building = { type: 'ac1', player: 0 };
    state.players[0]!.resources.ore = 10;
    state.players[0]!.resources.credits = 10;
    expect([...ownComponents(state, 0).pvs].sort((a, b) => a - b)).toEqual([3, 3]);
    expect(federationPlacementValue(evalCtx(state, 0), target)).toBeCloseTo(40, 6);
    const action: Action = { type: 'build-mine', hex: target };
    const next = applyAction(state, action);
    expect(enumerateFederationShapes(next, 0).some((shape) => shape.satellites.length === 0 && shape.planets.length === 3)).toBe(true);
    const baseline = scoreAction(evalCtx(state, 0, {}), action);
    const tuned = scoreAction(evalCtx(state, 0, { mine: { federationReadiness: 2 } }), action);
    expect(tuned - baseline).toBeCloseTo(12, 6);
    const insufficient = structuredClone(state);
    insufficient.map[right]!.building!.type = 'mine';
    expect(federationPlacementValue(evalCtx(insufficient, 0), target)).toBeLessThan(0);
    expect(
      federationPlacementValue(
        evalCtx(insufficient, 0, { federation: { pairMergeMult: 0.5 } }),
        target,
      ),
    ).toBeCloseTo(fedComponentValue(5, 40) * 0.5, 6);
  });

  it('普通联邦只惩罚第三及以后分量，正常双分量与 Ivits 扩展不受影响', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 3;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 5) path.push(mapNeighbors(state.map, path[path.length - 1]!).find((hex) => !path.includes(hex))!);
    for (const index of [0, 2, 4]) {
      state.map[path[index]!]!.planet = 'terra';
      state.map[path[index]!]!.building = { type: index === 0 ? 'ac1' : index === 2 ? 'lab' : 'mine', player: 0 };
    }
    state.map[path[1]!]!.planet = 'empty';
    state.map[path[3]!]!.planet = 'empty';
    state.players[0]!.techTiles = ['tech3'];
    expect(ownComponents(state, 0).pvs).toEqual([4, 2, 1]);
    state.players[0]!.power = { ...state.players[0]!.power, bowl1: 4, bowl2: 0, bowl3: 0, brainstone: 'none' };
    const actions = enumerateActions(state, 0).filter((a): a is Extract<Action, { type: 'form-federation' }> => a.type === 'form-federation' && a.token === 'fed5');
    const triple = actions.find((a) => a.hexes.length === 3 && a.satellites.length === 2)!;
    expect(triple).toBeDefined();
    const pairState = structuredClone(state);
    pairState.map[path[2]!]!.building!.type = 'ac2';
    delete pairState.map[path[4]!]!.building;
    const pair = enumerateActions(pairState, 0).find((a): a is Extract<Action, { type: 'form-federation' }> =>
      a.type === 'form-federation' && a.token === 'fed5' && a.hexes.length === 2 && a.satellites.length === 1)!;
    expect(pair).toBeDefined();
    const tune = { federation: { componentCost: 4 } } as const;
    expect(scoreAction(evalCtx(state, 0, {}), triple) - scoreAction(evalCtx(state, 0, tune), triple)).toBeCloseTo(4, 6);
    expect(scoreAction(evalCtx(pairState, 0, tune), pair)).toBeCloseTo(scoreAction(evalCtx(pairState, 0, {}), pair), 6);
    state.players[0]!.faction = 'ivits';
    expect(scoreAction(evalCtx(state, 0, tune), triple)).toBeCloseTo(scoreAction(evalCtx(state, 0, {}), triple), 6);
  });
});


describe('leech 位置叶估值', () => {
  it('己方建筑 2 格内的每个对手建筑计入早期充能期望', () => {
    const state = lfState();
    const own = (Object.keys(state.map) as HexKey[])[0]!;
    const opponent = mapNeighbors(state.map, own)[0]!;
    state.map[own]!.building = { type: 'mine', player: 0 };
    const overrides = { final: { weight: 0 } } as const;
    const before = evaluateState(state, 0, overrides);
    state.map[opponent]!.building = { type: 'mine', player: 1 };
    expect(evaluateState(state, 0, overrides) - before).toBeCloseTo(1.2 * 1.4, 6);
  });

  it('去重模式不按己方建筑数重复计算同一对手建筑', () => {
    const state = lfState();
    const first = (Object.keys(state.map) as HexKey[])[0]!;
    const neighbors = mapNeighbors(state.map, first);
    const second = neighbors[0]!;
    const opponent = neighbors[1]!;
    state.map[first]!.building = { type: 'mine', player: 0 };
    state.map[second]!.building = { type: 'mine', player: 0 };
    const overrides = { final: { weight: 0 } } as const;
    const uniqueOverrides = { final: { weight: 0 }, leaf: { leechUnique: true } } as const;
    const before = evaluateState(state, 0, overrides);
    const uniqueBefore = evaluateState(state, 0, uniqueOverrides);
    state.map[opponent]!.building = { type: 'mine', player: 1 };
    expect(evaluateState(state, 0, overrides) - before).toBeCloseTo(2 * 1.2 * 1.4, 6);
    expect(evaluateState(state, 0, uniqueOverrides) - uniqueBefore).toBeCloseTo(1.2 * 1.4, 6);
  });

  it('按对手玩家封顶时使用最高建筑净充能，行动与叶估值同口径', () => {
    const state = lfState();
    state.round = 1;
    for (const hex of Object.values(state.map)) delete hex.building;
    const target = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    const opponents = mapNeighbors(state.map, target).filter((hex) => state.map[hex]!.ship === undefined).slice(0, 2);
    expect(opponents).toHaveLength(2);
    state.map[target]!.planet = 'terra';
    for (const hex of opponents) state.map[hex]!.building = { type: 'ts', player: 1 };
    const ownSource = (Object.keys(state.map) as HexKey[]).find((hex) =>
      hex !== target && !opponents.includes(hex) && state.map[hex]!.ship === undefined &&
      minDistanceToAny(state.map, [hex], target) > 2 && minDistanceToAny(state.map, [hex], target) <= 4)!;
    state.map[ownSource]!.building = { type: 'mine', player: 0 };
    state.players[0]!.research.nav = 5;
    const base = evalCtx(state, 0);
    const tuned = evalCtx(state, 0, { mine: { leechPerPlayer: true, leechPerPlayerNet: true } });
    const action: Action = { type: 'build-mine', hex: target };
    const noOpponents = structuredClone(state);
    for (const hex of opponents) delete noOpponents.map[hex]!.building;
    expect(scoreAction(evalCtx(noOpponents, 0, { mine: { leechPull: 0 } }), action))
      .toBeCloseTo(scoreAction(evalCtx(noOpponents, 0), action), 6);
    const oldValue = 2 * 1.2 * 1.4;
    const newValue = (2 * 0.75 * 1.4 - 1) * 1.2;
    expect(leechOfferValue(base, target)).toBeCloseTo(oldValue, 6);
    expect(leechOfferValue(tuned, target)).toBeCloseTo(newValue, 6);
    expect(leechOfferValue(evalCtx(state, 0, { mine: { leechPerPlayer: true } }), target)).toBeCloseTo(1.2 * 1.4, 6);
    expect(scoreAction(tuned, action) - scoreAction(base, action)).toBeCloseTo(newValue - oldValue, 6);
    const next = structuredClone(state);
    next.map[target]!.building = { type: 'mine', player: 0 };
    const oldPotential = leechOfferValue(base, target) + leechOfferValue(base, ownSource);
    const newPotential = leechOfferValue(tuned, target) + leechOfferValue(tuned, ownSource);
    expect(evaluateState(next, 0, { mine: { leechPerPlayer: true, leechPerPlayerNet: true } }) - evaluateState(next, 0)).toBeCloseTo(newPotential - oldPotential, 6);
  });

  it('第六轮已 Pass 对手不再计蹭电收益或送电惩罚，非终轮仍保留', () => {
    const state = lfState();
    state.round = 5;
    for (const hex of Object.values(state.map)) delete hex.building;
    const target = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    const opponents = mapNeighbors(state.map, target).filter((hex) => state.map[hex]!.ship === undefined).slice(0, 2);
    expect(opponents).toHaveLength(2);
    state.map[target]!.planet = 'terra';
    for (const hex of opponents) state.map[hex]!.building = { type: 'ts', player: 1 };
    state.passedPlayers = [1];
    expect(leechOfferValue(evalCtx(state, 0), target)).toBeGreaterThan(0);
    expect(leechOfferValue(evalCtx(state, 0, { mine: { leechPerPlayer: true } }), target)).toBeGreaterThan(0);
    state.round = 6;
    expect(leechOfferValue(evalCtx(state, 0), target)).toBe(0);
    expect(leechOfferValue(evalCtx(state, 0, { mine: { leechPerPlayer: true } }), target)).toBe(0);
    expect(leechOfferValue(evalCtx(state, 0, { mine: { leechPerPlayer: true, leechPerPlayerNet: true } }), target)).toBe(0);
    const withoutOpponents = structuredClone(state);
    for (const hex of opponents) delete withoutOpponents.map[hex]!.building;
    const overrides = { final: { weight: 0, actionWeight: 0 } } as const;
    const action: Action = { type: 'build-mine', hex: target };
    expect(scoreAction(evalCtx(state, 0, overrides), action))
      .toBeCloseTo(scoreAction(evalCtx(withoutOpponents, 0, overrides), action), 6);
  });

  it('附加矿与 Lost Planet 按实际邀约所有者计入行动和叶估值', () => {
    const state = newGame({ playerCount: 3, seed: 7, factions: ['terrans', 'xenos', 'lantids'], lostFleet: true });
    for (const hex of Object.values(state.map)) delete hex.building;
    const target = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    const [shared, lost] = mapNeighbors(state.map, target).filter((hex) => state.map[hex]!.ship === undefined).slice(0, 2);
    expect(lost).toBeDefined();
    state.map[target]!.building = { type: 'mine', player: 0 };
    const before = evaluateState(state, 0, { final: { weight: 0 } });
    state.map[shared!]!.building = { type: 'ts', player: 1 };
    state.map[shared!]!.additionalMine = 2;
    state.map[lost!]!.planet = 'lost';
    state.map[lost!]!.satelliteOf = 2;
    expect(leechOfferValue(evalCtx(state, 0), target)).toBeCloseTo(3 * 1.2 * 1.4, 6);
    expect(leechOfferValue(evalCtx(state, 0, { mine: { leechPerPlayer: true } }), target)).toBeCloseTo(2 * 1.2 * 1.4, 6);
    expect(evaluateState(state, 0, { final: { weight: 0 } }) - before).toBeCloseTo(3 * 1.2 * 1.4, 6);
  });
});


describe('烧脑解锁价值', () => {
  it('III 区差一步到行动门槛时 burn 按新解锁行动计正分', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.players[0]!.power.bowl2 = 2;
    state.players[0]!.power.bowl3 = 2;
    const score = scoreAction(evalCtx(state, 0, {}), { type: 'burn' });
    expect(score).toBeGreaterThan(0);
    expect(pruneCandidates(evalCtx(state, 0, {}), [{ action: { type: 'burn' }, index: 0, score }])).toHaveLength(1);
  });

  it('烧脑评估新解锁的 Twilight 升级与真实科技链', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    const p = state.players[0]!;
    p.power.bowl2 = 2;
    p.power.bowl3 = 2;
    p.shuttles = [{ ship: 'twilight', slot: 1 }];
    p.exploredShips = ['twilight'];
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    p.buildings.ts = 3;
    state.board.boardActionsUsed.push('power1', 'power2', 'power3', 'power4', 'power5', 'power6', 'power7');
    const tune = { ship: { burnUnlockMult: 1 } } as const;
    const score = scoreAction(evalCtx(state, 0, tune), { type: 'burn' });
    expect(score).toBeGreaterThan(0);
    state.board.shipActionsUsed.push('twilight:ship-upgrade-ts-lab');
    expect(scoreAction(evalCtx(state, 0, tune), { type: 'burn' })).toBeLessThan(0);
  });

  it('Nevlas PI 按实际双倍魔力计算烧脑后的行动门槛', () => {
    const state = newGame({ playerCount: 2, seed: 7, factions: ['nevlas', 'terrans'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    const p = state.players[0]!;
    p.buildings.pi = 0;
    p.power.bowl2 = 2;
    p.power.bowl3 = 3;
    state.board.boardActionsUsed.push('power2', 'power3', 'power4', 'power5', 'power6', 'power7');
    expect(scoreAction(evalCtx(state, 0, {}), { type: 'burn' })).toBeGreaterThan(0);
  });
});


describe('联邦卫星桥接规划', () => {
  it('三分量共享真实卫星路径，默认关闭且启用后进入叶估值', () => {
    const state = lfState(11);
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
      hex.planet = 'empty';
    }
    const path: HexKey[] = [];
    const extend = (hex: HexKey): boolean => {
      path.push(hex);
      if (path.length === 6) return true;
      for (const nb of mapNeighbors(state.map, hex)) {
        if (path.includes(nb) || state.map[nb]!.ship !== undefined) continue;
        if (path.slice(0, -1).some((previous) => mapNeighbors(state.map, previous).includes(nb))) continue;
        if (extend(nb)) return true;
      }
      path.pop();
      return false;
    };
    const found = (Object.keys(state.map) as HexKey[]).some((hex) => {
      path.length = 0;
      return state.map[hex]!.ship === undefined && extend(hex);
    });
    expect(found).toBe(true);
    state.map[path[0]!]!.building = { type: 'ts', player: 0 };
    state.map[path[1]!]!.building = { type: 'mine', player: 0 };
    state.map[path[3]!]!.building = { type: 'ts', player: 0 };
    state.map[path[5]!]!.building = { type: 'ts', player: 0 };
    const comps = ownComponents(state, 0);
    expect(comps.pvs).toEqual([3, 2, 2]);
    const triples = federationComponentTriples(state, 0, comps.compOf, comps.pvs);
    expect(triples).toContainEqual({ members: [0, 1, 2], satellites: 2 });
    expect(federationComponentTriples(state, 0, comps.compOf, comps.pvs)).toBe(triples);
    expect(federationPlans(evalCtx(state, 0), comps.compOf, comps.pvs)
      .some((plan) => plan.members.length === 3)).toBe(false);
    const plan = federationPlans(evalCtx(state, 0, { federation: { tripleShapeMult: 1 } }), comps.compOf, comps.pvs)
      .find((candidate) => candidate.members.length === 3);
    expect(plan?.value).toBeCloseTo(20 - 2 * 4, 6);
  });

  it('两个 2pv 分量相隔 2 格时，配对潜力高于孤立分量', () => {
    const state = lfState(11);
    const hA = (Object.keys(state.map) as HexKey[])[0]!;
    const nA = mapNeighbors(state.map, hA)[0]!;
    const first = new Set<HexKey>([hA, nA]);
    const hB = hexesWithin(state.map, hA, 2).find((h) =>
      !first.has(h) &&
      mapNeighbors(state.map, hA).every((nb) => nb !== h) &&
      mapNeighbors(state.map, nA).every((nb) => nb !== h),
    )!;
    const nB = mapNeighbors(state.map, hB).find((h) => !first.has(h) && h !== hA && h !== nA)!;
    const one = structuredClone(state);
    one.map[hA]!.building = { type: 'mine', player: 0 };
    one.map[nA]!.building = { type: 'mine', player: 0 };
    const two = structuredClone(one);
    two.map[hB]!.building = { type: 'mine', player: 0 };
    two.map[nB]!.building = { type: 'mine', player: 0 };
    expect(ownComponents(two, 0).pvs).toHaveLength(2);
    const overrides = { final: { weight: 0 }, leaf: { fedGroup2Mult: 0.7 } } as const;
    const gain = evaluateState(two, 0, overrides) - evaluateState(one, 0, overrides);
    expect(gain).toBeGreaterThan(2 * 9 * 0.5);
  });

  it('分量间距离使用两边最近的建筑，而不是第二分量的首个建筑', () => {
    const state = lfState(11);
    const keys = Object.keys(state.map) as HexKey[];
    const first = [keys[0]!, mapNeighbors(state.map, keys[0]!)[0]!] as HexKey[];
    let second: HexKey[] | undefined;
    for (const b0 of keys) {
      if (first.includes(b0)) continue;
      for (const b1 of mapNeighbors(state.map, b0)) {
        if (first.includes(b1)) continue;
        if (minDistanceToAny(state.map, first, b0) === 4 && minDistanceToAny(state.map, first, b1) === 3) {
          second = [b0, b1];
          break;
        }
      }
      if (second !== undefined) break;
    }
    if (second === undefined) throw new Error('测试地图缺少指定距离的组件对');
    for (const h of first) state.map[h]!.building = { type: 'mine', player: 0 };
    state.map[second[0]!]!.building = { type: 'mine', player: 0 };
    state.map[second[1]!]!.building = { type: 'ts', player: 0 };
    const comps = ownComponents(state, 0);
    expect(comps.pvs).toEqual([2, 3]);
    const plans = federationPlans(evalCtx(state, 0), comps.compOf, comps.pvs);
    const bridge = plans.find((plan) => plan.members.length === 2);
    expect(bridge?.members).toEqual([0, 1]);
    expect(bridge?.value).toBeCloseTo((5 / 7) ** 2 * 20 - 8, 6);
  });
  it('完整联邦期权改善半成品倒挂，已持联邦保留相同价值', () => {
    const state = lfState(11);
    const first = (Object.keys(state.map) as HexKey[])[0]!;
    const adjacent = mapNeighbors(state.map, first)[0]!;
    const second = hexesWithin(state.map, first, 2).find((h) =>
      h !== first && h !== adjacent && !mapNeighbors(state.map, first).includes(h) &&
      !mapNeighbors(state.map, adjacent).includes(h) && minDistanceToAny(state.map, [first, adjacent], h) === 2,
    )!;
    state.map[first]!.building = { type: 'mine', player: 0 };
    state.map[adjacent]!.building = { type: 'pi', player: 0 };
    state.map[second]!.building = { type: 'ac1', player: 0 };
    const comps = ownComponents(state, 0);
    expect(comps.pvs).toEqual([4, 3]);
    const baseline = federationPlans(evalCtx(state, 0), comps.compOf, comps.pvs)
      .find((plan) => plan.members.length === 2);
    expect(baseline?.value).toBeCloseTo(20 - 4, 6);
    const tuned = federationPlans(evalCtx(state, 0, { federation: { completionOption: 6 } }), comps.compOf, comps.pvs)
      .find((plan) => plan.members.length === 2);
    expect(tuned?.value).toBeCloseTo(20 - 4 + 6, 6);

    const held = structuredClone(state);
    for (const hex of [first, adjacent, second]) held.map[hex]!.federations = [0];
    held.players[0]!.federationTokens = [{ id: 'fed5', flipped: false }];
    const gain = evaluateState(held, 0, { final: { weight: 0 }, federation: { completionOption: 6 } }) -
      evaluateState(held, 0, { final: { weight: 0 } });
    expect(gain).toBeCloseTo(6, 6);
  });

  it('未满 7 电时按真实可桥接形状评价升级，不等待完整联邦出现', () => {
    const base = lfState(11);
    for (const hex of Object.values(base.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const keys = Object.keys(base.map) as HexKey[];
    let state: GameState | undefined;
    let bridge: HexKey | undefined;
    let upgraded: HexKey | undefined;
    for (let i = 0; i < keys.length && state === undefined; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const a = keys[i]!;
        const b = keys[j]!;
        if (mapNeighbors(base.map, a).includes(b)) continue;
        const common = mapNeighbors(base.map, a).filter((h) => mapNeighbors(base.map, b).includes(h));
        const empty = common.find((h) => base.map[h]!.planet === 'empty' && base.map[h]!.ship === undefined);
        if (empty === undefined) continue;
        const candidate = structuredClone(base);
        for (const h of common) candidate.map[h]!.planet = 'terra';
        candidate.map[a]!.building = { type: 'ts', player: 0 };
        candidate.map[b]!.building = { type: 'ts', player: 0 };
        if (federationSatelliteDistance(candidate, 0, [a], [b], 3) !== null) continue;
        candidate.map[empty]!.planet = 'empty';
        if (federationSatelliteDistance(candidate, 0, [a], [b], 3) !== 1) continue;
        state = candidate;
        bridge = empty;
        upgraded = b;
        break;
      }
    }
    expect(state).toBeDefined();
    const open = state!;
    const blocked = structuredClone(open);
    blocked.map[bridge!]!.planet = 'terra';
    expect(enumerateFederationShapes(open, 0)).toHaveLength(0);
    const action: Action = { type: 'upgrade', hex: upgraded!, to: 'pi' };
    const tune = { federation: { bridgeReadiness: 2 } } as const;
    const delta = scoreAction(evalCtx(open, 0, tune), action) - scoreAction(evalCtx(open, 0, {}), action);
    expect(delta).toBeCloseTo((fedComponentValue(5, 20) - fedComponentValue(4, 20)) * 2, 6);
    const blockedDelta = scoreAction(evalCtx(blocked, 0, tune), action) - scoreAction(evalCtx(blocked, 0, {}), action);
    expect(blockedDelta).toBeLessThan(delta);
  });
});


describe('远期联邦形状', () => {
  it('仍缺电力时识别远距双组，新矿改善后获得可配置的增量', () => {
    const state = lfState(11);
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
      hex.planet = 'terra';
    }
    const path: HexKey[] = [];
    const extend = (hex: HexKey): boolean => {
      path.push(hex);
      if (path.length === 5) return true;
      for (const nb of mapNeighbors(state.map, hex)) {
        if (path.includes(nb) || state.map[nb]!.ship !== undefined) continue;
        if (path.slice(0, -1).some((previous) => mapNeighbors(state.map, previous).includes(nb))) continue;
        if (extend(nb)) return true;
      }
      path.pop();
      return false;
    };
    expect((Object.keys(state.map) as HexKey[]).some((hex) => state.map[hex]!.ship === undefined && extend(hex))).toBe(true);
    for (const hex of path.slice(1, -1)) state.map[hex]!.planet = 'empty';
    state.map[path[0]!]!.building = { type: 'lab', player: 0 };
    state.map[path[4]!]!.building = { type: 'pi', player: 0 };
    const comps = ownComponents(state, 0);
    expect(comps.pvs).toHaveLength(2);
    expect(federationComponentShapes(state, 0, comps.compOf, comps.pvs).every((shape) => shape.members.length === 1)).toBe(true);
    const distant = federationComponentShapes(state, 0, comps.compOf, comps.pvs, 4)
      .find((shape) => shape.members.length === 2);
    expect(distant?.satellites).toBe(3);

    const target = path[1]!;
    state.map[target]!.planet = 'terra';
    const action: Action = { type: 'build-mine', hex: target };
    const baseline = scoreAction(evalCtx(state, 0), action);
    expect(scoreAction(evalCtx(state, 0, { federation: { futureShapeReadiness: 0 } }), action)).toBe(baseline);
    expect(scoreAction(evalCtx(state, 0, { federation: { futureShapeReadiness: 1 } }), action) - baseline)
      .toBeCloseTo(fedComponentValue(6, 20) - 8 - fedComponentValue(3, 20), 6);
  });
});


describe('终局资源结算', () => {
  it('game-over 直接返回引擎真实 VP，不重复计资源与终局', () => {
    const state = lfState();
    state.phase = 'game-over';
    state.players[0]!.vp = 100;
    state.players[0]!.resources.ore = 30;
    state.players[0]!.research.terra = 5;
    expect(evaluateState(state, 0)).toBe(100);
  });

  it('第 6 轮矿钱知按 3:1 折算', () => {
    const state = lfState();
    state.round = 6;
    const p = state.players[0]!;
    p.resources = { ore: 0, credits: 0, knowledge: 0, qic: 0 };
    p.power.bowl1 = 0;
    p.power.bowl2 = 0;
    p.power.bowl3 = 0;
    p.gaiaformers.lost = p.gaiaformers.total;
    const overrides = { final: { weight: 0 } } as const;
    const before = evaluateState(state, 0, overrides);
    p.resources = { ore: 3, credits: 3, knowledge: 3, qic: 0 };
    expect(evaluateState(state, 0, overrides) - before).toBeCloseTo(3, 6);
  });

  it('精确第六轮叶值计入 II 区与 Nevlas PI 的终局收益', () => {
    const state = lfState();
    state.round = 6;
    const p = state.players[0]!;
    p.resources = { ore: 0, credits: 0, knowledge: 2, qic: 0 };
    p.power = { ...p.power, bowl1: 0, bowl2: 2, bowl3: 0, brainstone: 'none' };
    const legacy = { final: { weight: 0 }, leaf: { exactRound6Resources: false } } as const;
    const exact = { final: { weight: 0 }, leaf: { exactRound6Resources: true } } as const;
    expect(evaluateState(state, 0, exact) - evaluateState(state, 0, legacy)).toBe(1);
    p.faction = 'nevlas';
    p.buildings.pi = 0;
    p.resources = { ore: 0, credits: 0, knowledge: 0, qic: 0 };
    p.power = { ...p.power, bowl2: 0, bowl3: 2 };
    expect(evaluateState(state, 0, exact) - evaluateState(state, 0, legacy)).toBe(1);
  });
});


describe('联邦禁入区选址', () => {
  it('已入联邦格的邻格按配置直接惩罚', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[mapNeighbors(state.map, hex)[0]!]!.federations.push(0);
    const value = federationPlacementValue(
      evalCtx(state, 0, { federation: { adjacentPenalty: 10 } }),
      hex,
    );
    expect(value).toBe(-10);
    const ivits = structuredClone(state);
    ivits.players[0]!.faction = 'ivits';
    ivits.players[0]!.federationTokens = [{ id: 'fed5', flipped: false }];
    expect(federationPlacementValue(
      evalCtx(ivits, 0, { federation: { adjacentPenalty: 10 } }),
      hex,
    )).toBeCloseTo((1 / 7) ** 2 * 40, 6);
  });
});


describe('AC2 特殊行动估值', () => {
  it('升级 AC2 时计入后续每轮特殊行动', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const lab = (Object.keys(state.map) as HexKey[])[0]!;
    const academy = mapNeighbors(state.map, lab)[0]!;
    state.map[lab]!.building = { type: 'lab', player: 0 };
    state.map[academy]!.building = { type: 'ac1', player: 0 };
    const p = state.players[0]!;
    p.buildings.lab = 2;
    p.buildings.ac1 = 0;
    p.buildings.ac2 = 1;
    const action: Action = { type: 'upgrade', hex: lab, to: 'ac2', techTile: 'tech4', research: null };
    const ctx = evalCtx(state, 0, {});
    const ac2 = scoreAction(ctx, action);
    const ac1 = scoreAction(ctx, { ...action, to: 'ac1' });
    expect(ac2 - ac1 + incomeNpv(ctx, FACTIONS[p.faction].incomeTrack.ac1)).toBeCloseTo(ac2SpecialValue(ctx), 6);
  });

  it('已建 AC2 在叶估值中保留持续特殊行动价值', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ac2', player: 0 };
    state.map[hex]!.federations.push(0);
    state.players[0]!.federationTokens = [{ id: 'fed5', flipped: false }];
    state.players[0]!.buildings.ac2 = 0;
    state.board.finalScoring = [];
    const withoutAcademy = structuredClone(state);
    withoutAcademy.players[0]!.buildings.ac2 = 1;
    const diff = evaluateState(state, 0, { final: { weight: 0 } }) -
      evaluateState(withoutAcademy, 0, { final: { weight: 0 } });
    expect(diff).toBeCloseTo(ac2SpecialValue(evalCtx(state, 0, {})) * 0.7, 6);
  });

  it('tech9 估值倍率只影响充能科技片，不影响收入片', () => {
    const state = lfState();
    const baseline = evalCtx(state, 0);
    const tuned = evalCtx(state, 0, { tech: { tech9ActionMult: 2 } });
    const actionValue = 4 * 0.75 * 5 * 0.6;
    expect(techTileValue(baseline, 'tech9')).toBeCloseTo(actionValue + baseline.cfg.tech.coverOption, 6);
    expect(techTileValue(tuned, 'tech9') - techTileValue(baseline, 'tech9')).toBeCloseTo(actionValue, 6);
    expect(techTileValue(tuned, 'tech8')).toBeCloseTo(techTileValue(baseline, 'tech8'), 6);
    expect(evalCtx(state, 0, {}).cfg.tech.tech9ActionMult).toBe(1);
  });

  it('特殊行动的剩余次数包含仍可用的本轮，已用后则不重复计算', () => {
    const state = lfState();
    state.round = 6;
    const tune = { tech: { currentRoundActionMult: 1 } } as const;
    expect(advTechTileValue(evalCtx(state, 0), 'advtech11')).toBe(0);
    expect(advTechTileValue(evalCtx(state, 0, tune), 'advtech11')).toBeCloseTo(4.5, 6);
    expect(ac2SpecialValue(evalCtx(state, 0, tune))).toBeCloseTo(2.4, 6);
    state.players[0]!.specialUsed = ['advtech11', 'ac2'];
    expect(advTechTileValue(evalCtx(state, 0, tune), 'advtech11')).toBe(0);
    expect(ac2SpecialValue(evalCtx(state, 0, tune))).toBe(0);
  });
});


describe('联邦卫星资源预留', () => {
  it('真实形状已具备但缺少卫星资源时惩罚缺口，补齐后不罚', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
    }
    const first = (Object.keys(state.map) as HexKey[]).find((h) => state.map[h]!.ship === undefined)!;
    const second = (Object.keys(state.map) as HexKey[]).find((h) =>
      state.map[h]!.ship === undefined && minDistanceToAny(state.map, [first], h) === 3,
    )!;
    const third = mapNeighbors(state.map, second).find((h) => minDistanceToAny(state.map, [first], h) === 3)!;
    state.map[first]!.building = { type: 'pi', player: 0 };
    state.map[second]!.building = { type: 'ac1', player: 0 };
    state.map[third]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    p.power.bowl1 = 0;
    p.power.bowl2 = 0;
    p.power.bowl3 = 0;
    p.power.brainstone = 'none';
    state.board.finalScoring = [];
    expect(Math.min(...enumerateFederationShapes(state, 0).map((s) => s.satellites.length))).toBe(2);
    const baseline = evaluateState(state, 0, { final: { weight: 0 } });
    const tuned = evaluateState(state, 0, { final: { weight: 0 }, federation: { reserveWeight: 4 } });
    expect(tuned - baseline).toBeCloseTo(-8, 6);
    p.power.bowl1 = 2;
    expect(evaluateState(state, 0, { final: { weight: 0 }, federation: { reserveWeight: 4 } }) -
      evaluateState(state, 0, { final: { weight: 0 } })).toBeCloseTo(0, 6);
  });
});


describe('射程补 QIC 成本', () => {
  it('Ivits 空间站与普通/加程探索都按相同距离公式扣费', () => {
    const state = newGame({ playerCount: 4, seed: 102, factions: ['ivits', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    state.board.finalScoring = [];
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[source]!.building = { type: 'ts', player: 0 };
    const target = (Object.keys(state.map) as HexKey[])
      .filter((hex) => state.map[hex]!.planet === 'empty' && state.map[hex]!.ship === undefined)
      .reduce((best, hex) => {
        const distance = minDistanceToAny(state.map, rangeSources(state, 0), hex);
        return distance > minDistanceToAny(state.map, rangeSources(state, 0), best) ? hex : best;
      });
    const qic = Math.max(0, Math.ceil((minDistanceToAny(state.map, rangeSources(state, 0), target) - rangeOf(state.players[0]!)) / 2));
    expect(qic).toBeGreaterThan(0);
    const action: Action = { type: 'special-action', action: 'ivits-sp', payload: { hex: target } };
    const ctx = evalCtx(state, 0, {});
    expect(scoreAction(ctx, action)).toBeCloseTo(
      3 + federationPlacementValue(ctx, target, 0) - costValue(ctx, { qic }),
      6,
    );

    const exploration = lfState();
    exploration.players[0]!.resources.qic = 10;
    exploration.map[source]!.building = { type: 'mine', player: 0 };
    const ship = exploration.board.ships.reduce((best, candidate) => {
      const distance = minDistanceToAny(exploration.map, rangeSources(exploration, 0), candidate.hex);
      return distance > minDistanceToAny(exploration.map, rangeSources(exploration, 0), best.hex) ? candidate : best;
    });
    const exploreCtx = evalCtx(exploration, 0, {});
    const exploreQic = Math.max(0, Math.ceil((minDistanceToAny(exploration.map, rangeSources(exploration, 0), ship.hex) - rangeOf(exploration.players[0]!)) / 2));
    expect(exploreQic).toBeGreaterThan(0);
    expect(scoreAction(exploreCtx, { type: 'explore-ship', ship: ship.id })).toBeCloseTo(
      shipUnlockValue(exploreCtx, ship.id) - 5 - costValue(exploreCtx, { qic: exploreQic }),
      6,
    );
    const boostedQic = Math.max(0, Math.ceil((minDistanceToAny(exploration.map, rangeSources(exploration, 0), ship.hex) - rangeOf(exploration.players[0]!) - 3) / 2));
    expect(boostedQic).toBeLessThan(exploreQic);
    expect(scoreAction(exploreCtx, { type: 'ship-action', action: 'ship-range3', ship: ship.id, payload: { ship: ship.id } })).toBeCloseTo(
      shipUnlockValue(exploreCtx, ship.id) - 5 - costValue(exploreCtx, { qic: boostedQic }) - 2.5 - 0.1 * exploration.round,
      6,
    );
  });
  it('盖亚计划按当前与临时射程扣除补程费用', () => {
    const state = lfState();
    state.round = 1;
    state.players[0]!.resources.qic = 10;
    state.players[0]!.gaiaformers.available = 1;
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[source]!.building = { type: 'mine', player: 0 };
    const target = (Object.keys(state.map) as HexKey[])
      .filter((hex) => state.map[hex]!.planet === 'transdim' && state.map[hex]!.ship === undefined)
      .reduce((best, hex) => {
        const distance = minDistanceToAny(state.map, rangeSources(state, 0), hex);
        return distance > minDistanceToAny(state.map, rangeSources(state, 0), best) ? hex : best;
      });
    const distance = minDistanceToAny(state.map, rangeSources(state, 0), target);
    const range = rangeOf(state.players[0]!);
    const qic = Math.max(0, Math.ceil((distance - range) / 2));
    const boostedQic = Math.max(0, Math.ceil((distance - range - 3) / 2));
    expect(qic).toBeGreaterThan(boostedQic);
    const ctx = evalCtx(state, 0, {});
    const ordinary = scoreAction(ctx, { type: 'start-gaia-project', hex: target });
    const boosted = scoreAction(ctx, { type: 'ship-action', action: 'ship-range3', ship: 'tfmars', payload: { hex: target } });
    expect(boosted - ordinary).toBeCloseTo((qic - boostedQic) * 4 - 2.5 - 0.1 * state.round, 6);
  });

  it.each([
    ['gleens', 2],
    ['space-giants', 1],
    ['geodens', 7.5],
    ['darkanians', 4.5],
  ] as const)('盖亚计划计入 %s 的预期建矿种族收益', (faction, expected) => {
    const state = lfState();
    state.round = 1;
    state.board.finalScoring = [];
    state.board.roundScoring = [];
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[source]!.building = { type: 'mine', player: 0 };
    const target = (Object.keys(state.map) as HexKey[]).find((hex) =>
      state.map[hex]!.planet === 'transdim' && state.map[hex]!.ship === undefined,
    )!;
    state.map[target]!.sector = '1';
    const p = state.players[0]!;
    p.resources.qic = 10;
    p.gaiaformers.available = 1;
    p.colonizedSectors = [];
    p.colonizedPlanetTypes = [];
    const action: Action = { type: 'start-gaia-project', hex: target };
    const immediate: Action = { type: 'ship-action', action: 'ship-instant-gaia', ship: 'tfmars', payload: { hex: target } };
    const baseline = scoreAction(evalCtx(state, 0), action);
    const immediateBaseline = scoreAction(evalCtx(state, 0), immediate);
    p.faction = faction;
    p.buildings.pi = 0;
    expect(scoreAction(evalCtx(state, 0), action) - baseline).toBeCloseTo(expected * 0.3, 6);
    expect(scoreAction(evalCtx(state, 0), immediate) - immediateBaseline).toBeCloseTo(expected * 0.5, 6);
  });
});

describe('共享收入结算', () => {
  it('包含种族基础收入与 LF Lantids 的额外 token', () => {
    const state = lfState();
    expect(totalIncome(state, state.players[0]!)).toMatchObject({ ore: 1, knowledge: 1 });
    expect(totalIncome(state, state.players[0]!).powerToken).toBe(0);
    const lantids = newGame({ playerCount: 2, seed: 7, factions: ['lantids', 'terrans'], lostFleet: true });
    expect(totalIncome(lantids, lantids.players[0]!)).toMatchObject({ ore: 1, knowledge: 1, powerToken: 1 });
    const base = newGame({ playerCount: 2, seed: 7, factions: ['lantids', 'terrans'], lostFleet: false });
    expect(totalIncome(base, base.players[0]!).powerToken).toBe(0);
  });
});

describe('早期矿石稀缺估价', () => {
  it('缺矿时获得与花费同步升值，足矿和后期保持基础单价', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const p = state.players[0]!;
    p.resources.ore = 0;
    const tune = { resources: { oreScarcity: 1 } } as const;
    const ctx = evalCtx(state, 0, tune);
    expect(gainValue(ctx, { ore: 1 })).toBeCloseTo(5, 6);
    expect(costValue(ctx, { ore: 1 })).toBeCloseTo(5, 6);
    p.resources.ore = 3;
    expect(gainValue(ctx, { ore: 1 })).toBeCloseTo(2.5, 6);
    expect(costValue(ctx, { ore: 1 })).toBeCloseTo(2.5, 6);
    p.resources.ore = 0;
    state.round = 4;
    expect(gainValue(ctx, { ore: 1 })).toBeCloseTo(2.5, 6);
    expect(costValue(ctx, { ore: 1 })).toBeCloseTo(2.5, 6);
  });
});


describe('前期 QIC 阶段估价', () => {
  it('R1–R2 的获得、花费与库存共用倍率，默认及 R3 起不变', () => {
    const state = lfState();
    state.round = 2;
    state.players[0]!.resources.qic = 2;
    const baseline = evalCtx(state, 0, {});
    const tune = { phase: { early: { qicMult: 0.625 } } } as const;
    const tuned = evalCtx(state, 0, tune);
    expect(gainValue(baseline, { qic: 1 })).toBeCloseTo(4, 6);
    expect(costValue(baseline, { qic: 1 })).toBeCloseTo(4, 6);
    expect(gainValue(tuned, { qic: 1 })).toBeCloseTo(2.5, 6);
    expect(costValue(tuned, { qic: 1 })).toBeCloseTo(2.5, 6);
    expect(evaluateState(state, 0, tune) - evaluateState(state, 0, {})).toBeCloseTo(-3, 6);
    state.round = 3;
    const mid = evalCtx(state, 0, tune);
    expect(gainValue(mid, { qic: 1 })).toBeCloseTo(4, 6);
    expect(costValue(mid, { qic: 1 })).toBeCloseTo(4, 6);
    expect(evaluateState(state, 0, tune)).toBeCloseTo(evaluateState(state, 0, {}), 6);
  });
});

describe('早期信用过剩估价', () => {
  it('超过阈值的信用按同一边际折价计获得、花费和库存，默认与后期不变', () => {
    const state = lfState();
    state.players[0]!.resources.credits = 12;
    const baseline = evalCtx(state, 0, {});
    const tuned = evalCtx(state, 0, { resources: { creditGlutDiscount: 0.5 } });
    expect(creditStockValue(baseline)).toBeCloseTo(12, 6);
    expect(gainValue(baseline, { credits: 7 })).toBeCloseTo(7, 6);
    expect(costValue(baseline, { credits: 6 })).toBeCloseTo(6, 6);
    expect(creditStockValue(tuned)).toBeCloseTo(9, 6);
    expect(gainValue(tuned, { credits: 7 })).toBeCloseTo(3.5, 6);
    expect(costValue(tuned, { credits: 6 })).toBeCloseTo(3, 6);
    state.players[0]!.resources.credits = 6;
    expect(creditStockValue(tuned)).toBeCloseTo(6, 6);
    expect(gainValue(tuned, { credits: 1 })).toBeCloseTo(0.5, 6);
    state.round = 4;
    const late = evalCtx(state, 0, { resources: { creditGlutDiscount: 0.5 } });
    expect(creditStockValue(late)).toBeCloseTo(6, 6);
    expect(gainValue(late, { credits: 7 })).toBeCloseTo(7, 6);
    expect(costValue(late, { credits: 6 })).toBeCloseTo(6, 6);
  });
});

describe('导航研究的实际射程增量', () => {
  it('生产配置下 L0→L1 不计虚构射程，L1→L2 才计入新可及星球', () => {
    const state = lfState();
    state.phase = 'action';
    state.round = 2;
    const p = state.players[0]!;
    p.resources.knowledge = 8;
    for (const cell of Object.values(state.map)) {
      if (cell.building?.player === 0) delete cell.building;
    }
    const origin = (Object.keys(state.map) as HexKey[]).find(h => state.map[h]!.planet === 'terra')!;
    state.map[origin]!.building = { type: 'mine', player: 0 };
    const target = (Object.keys(state.map) as HexKey[]).find(h =>
      h !== origin && state.map[h]!.planet === 'empty' && state.map[h]!.ship === undefined &&
      hexDistance(parseHexKey(origin), parseHexKey(h)) === 2,
    )!;

    const scoreWithTarget = (level: number, planet: 'terra' | 'empty') => {
      const s = structuredClone(state);
      s.players[0]!.research.nav = level;
      s.map[target]!.planet = planet;
      return scoreAction(evalCtx(s, 0, EVAL_OVERRIDES), { type: 'research', track: 'nav' });
    };
    expect(scoreWithTarget(0, 'terra') - scoreWithTarget(0, 'empty')).toBe(0);
    expect(scoreWithTarget(1, 'terra') - scoreWithTarget(1, 'empty')).toBeGreaterThan(0);
  });

  it('只有 L2/L4 增加可及星球价值，L1/L3 不虚构射程', () => {
    for (const [currentLevel, targetDistance, expected, navNonRangeMult] of [
      [0, 2, 0, 0], [1, 2, 3, 0], [2, 3, 0, 0], [3, 3, 3, 0],
      [0, 2, 3, 1], [0, 2, 1.5, 0.5], [1, 2, 3, 0.5], [2, 3, 1.5, 0.5],
    ] as const) {
      const state = lfState();
      for (const hex of Object.values(state.map)) delete hex.building;
      const source = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
      state.map[source]!.building = { type: 'mine', player: 0 };
      state.players[0]!.research.nav = currentLevel;
      state.players[0]!.resources.knowledge = 20;
      const target = (Object.keys(state.map) as HexKey[]).find((hex) =>
        state.map[hex]!.ship === undefined && minDistanceToAny(state.map, [source], hex) === targetDistance,
      )!;
      const reachable = structuredClone(state);
      const blocked = structuredClone(state);
      reachable.map[target]!.planet = 'terra';
      blocked.map[target]!.planet = 'empty';
      const action: Action = { type: 'research', track: 'nav' };
      expect(scoreAction(evalCtx(reachable, 0, { research: { navNonRangeMult } }), action) -
        scoreAction(evalCtx(blocked, 0, { research: { navNonRangeMult } }), action))
        .toBeCloseTo(expected, 6);
    }
  });
});

describe('研究轨局面适配', () => {
  it('终局类型改变地形/导航/盖亚权重，推进片提供替代或协同', () => {
    const state = lfState();
    state.players[0]!.booster = null;
    const score = (_on: string): number => 0;
    state.board.finalScoring = ['structure'];
    expect(trackContextValue(evalCtx(state, 0), 'terra', 4, score)).toBeGreaterThan(
      trackContextValue(evalCtx(state, 0), 'nav', 4, score),
    );
    state.board.finalScoring = ['planetType'];
    expect(trackContextValue(evalCtx(state, 0), 'nav', 4, score)).toBeGreaterThan(
      trackContextValue(evalCtx(state, 0), 'terra', 4, score),
    );
    state.board.finalScoring = ['gaia'];
    expect(trackContextValue(evalCtx(state, 0), 'gaia', 4, score)).toBeGreaterThan(
      trackContextValue(evalCtx(state, 0), 'nav', 4, score),
    );
    state.players[0]!.booster = 'booster4';
    expect(trackContextValue(evalCtx(state, 0), 'terra', 4, score)).toBeLessThan(0);
    state.players[0]!.booster = 'booster5';
    state.board.finalScoring = ['structure'];
    expect(trackContextValue(evalCtx(state, 0), 'nav', 4, score)).toBeLessThanOrEqual(0);
  });

  it('种族、轮次和具体高级片按轨道适配', () => {
    const state = newGame({ playerCount: 4, seed: 101, factions: ['gleens', 'darkanians', 'terrans', 'xenos'], lostFleet: true });
    state.board.finalScoring = [];
    state.board.roundScoring = ['score1', 'score3', 'score4', 'score5', 'score6', 'score7'];
    const scoring = (_on: string): number => 0;
    const gleensNav = trackContextValue(evalCtx(state, 0), 'nav', 4, scoring);
    const darkaniansTerra = trackContextValue(evalCtx(state, 1), 'terra', 4, scoring);
    expect(gleensNav).toBeGreaterThan(darkaniansTerra);
    expect(trackContextValue(evalCtx(state, 2), 'terra', 4, (on) => on === 'terraform-step' ? 2 : 0)).toBeGreaterThan(
      trackContextValue(evalCtx(state, 2), 'nav', 4, scoring),
    );
    expect(advancedTrackFit(evalCtx(state, 0), 'advtechlf6', 'terra')).toBeGreaterThan(
      advancedTrackFit(evalCtx(state, 0), 'advtechlf6', 'nav'),
    );
    expect(advancedTrackFit(evalCtx(state, 0), 'advtech13', 'sci')).toBeGreaterThan(
      advancedTrackFit(evalCtx(state, 0), 'advtech13', 'int'),
    );
  });
});


describe('推进片终局适配', () => {
  it('小行星终局提高 gaiaformer 计分片价值', () => {
    const state = lfState();
    state.round = 6;
    state.players[0]!.gaiaformers.total = 4;
    state.players[0]!.gaiaformers.lost = 0;
    state.board.finalScoring = ['structure'];
    const baseline = boosterValue(evalCtx(state, 0, {}), 'boosterlf1');
    state.board.finalScoring = ['asteroid'];
    expect(boosterValue(evalCtx(state, 0, {}), 'boosterlf1')).toBeCloseTo(baseline * 1.3, 6);
  });
});


describe('种族建矿能力真实收益', () => {
  it('Darkanians 新扇区建矿计 +2c+1k，Geodens 新类型计 +3k', () => {
    const state = newGame({ playerCount: 4, seed: 201, factions: ['darkanians', 'geodens', 'xenos', 'terrans'], lostFleet: true });
    const keys = Object.keys(state.map) as HexKey[];
    const source = keys.find((h) => state.map[h]!.planet === 'asteroid')!;
    const target = keys.find((h) => state.map[h]!.planet === 'terra')!;
    state.map[source]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.pi = 0;
    state.players[0]!.darkaniansTriggered = [];
    const action: Action = { type: 'build-mine', hex: target };
    const before = scoreAction(evalCtx(state, 0, {}), action);
    state.players[0]!.darkaniansTriggered = [state.map[target]!.sector];
    expect(before - scoreAction(evalCtx(state, 0, {}), action)).toBeCloseTo(2 + 2.5, 6);

    const geodensState = newGame({ playerCount: 4, seed: 201, factions: ['geodens', 'darkanians', 'xenos', 'terrans'], lostFleet: true });
    geodensState.board.finalScoring = [];
    geodensState.map[source]!.building = { type: 'mine', player: 0 };
    geodensState.players[0]!.buildings.pi = 0;
    const shipAction: Action = { type: 'ship-action', action: 'ship-terraform-step', ship: 'tfmars', payload: { hex: target } };
    const geodensBefore = scoreAction(evalCtx(geodensState, 0, {}), shipAction);
    geodensState.players[0]!.colonizedPlanetTypes.push('terra');
    expect(geodensBefore - scoreAction(evalCtx(geodensState, 0, {}), shipAction)).toBeCloseTo(7.5 + 5, 6);
  });

  it('Gleens 与 Space Giants 的盖亚建矿能力使用统一增量', () => {
    const state = newGame({ playerCount: 4, seed: 201, factions: ['gleens', 'space-giants', 'xenos', 'terrans'], lostFleet: true });
    expect(factionMineValue(evalCtx(state, 0, {}), 'gaia', false)).toBe(2);
    expect(factionMineValue(evalCtx(state, 1, {}), 'gaia', false)).toBe(1);
    expect(factionMineValue(evalCtx(state, 0, {}), 'terra', false)).toBe(0);
  });

});


describe('高级片兑现后的机会价值', () => {
  it('持续型高级片从供应移入玩家持有后，机会价值不因翻面/覆盖而清零', () => {
    const state = lfState();
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[2] = 'advtech13';
    const p = state.players[0]!;
    p.research.int = 4;
    p.techTiles = ['tech8'];
    p.federationTokens = [{ id: 'fed5', flipped: false }];
    const before = advancedTileOpportunity(evalCtx(state, 0));
    expect(before).toBeGreaterThan(0);
    const after = structuredClone(state);
    after.board.advTechTiles[2] = null;
    after.players[0]!.techTiles = ['tech8'];
    after.players[0]!.advTechTiles = [{ id: 'advtech13', covers: 'tech8' }];
    after.players[0]!.federationTokens = [{ id: 'fed5', flipped: true }];
    expect(advancedTileOpportunity(evalCtx(after, 0))).toBeCloseTo(before, 6);
    after.players[0]!.advTechTiles = [{ id: 'advtech4', covers: 'tech8' }];
    expect(advancedTileOpportunity(evalCtx(after, 0))).toBe(0);
  });
});


describe('主行动后的 pending 前瞻', () => {
  it('联邦给绿面票后，把后续免费拿高级片计入真实结算价值', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    for (const hex of Object.values(state.map)) delete hex.building;
    const first = (Object.keys(state.map) as HexKey[])[0]!;
    const second = mapNeighbors(state.map, first)[0]!;
    const third = mapNeighbors(state.map, second).find((h) => h !== first)!;
    for (const h of [first, second, third]) state.map[h]!.planet = 'terra';
    state.map[first]!.building = { type: 'pi', player: 0 };
    state.map[second]!.building = { type: 'ac1', player: 0 };
    state.map[third]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    p.research.sci = 4;
    p.techTiles = ['tech4'];
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[5] = 'advtech13';
    const ship = state.board.ships[0]!;
    ship.federationToken = 'fedlf2';
    p.shuttles = [{ ship: ship.id, slot: 0 }];
    const legal = enumerateActions(state, 0);
    const candidate = scoredActions(evalCtx(state, 0), legal).find((s) =>
      s.action.type === 'form-federation' && s.action.token === 'fedlf2',
    )!;
    expect(candidate).toBeDefined();
    const on = { selfSearch: { enabled: false }, lookahead: { alpha: 0, realFollowUp: true, resourceBridge: { advancedOnly: true } }, tech: { advPremium: 1000 } } as const;
    const off = { ...on, lookahead: { alpha: 0, realFollowUp: false } } as const;
    const ctx = evalCtx(state, 0, on);
    const followed = chooseWithLookahead(ctx, [candidate], on);
    const notFollowed = chooseWithLookahead(evalCtx(state, 0, off), [candidate], off);
    expect(followed.value).toBeGreaterThan(notFollowed.value);
    const next = applyAction(state, followed.action);
    expect(next.pending?.kind).toBe('gain-tech-tile');
    const nextCtx = evalCtx(next, 0, on);
    const tech = chooseWithLookahead(nextCtx, scoredActions(nextCtx, enumerateActions(next, 0)), on);
    expect(tech.action.type === 'gain-tech-tile' && tech.action.advTechTile).toBe('advtech13');
  });
  function federationImmediateState(token: 'fedlf2' | 'fedlf3' | 'fedlf4'): GameState {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    for (const hex of Object.values(state.map)) delete hex.building;
    const first = (Object.keys(state.map) as HexKey[])[0]!;
    const second = mapNeighbors(state.map, first)[0]!;
    const third = mapNeighbors(state.map, second).find((h) => h !== first)!;
    for (const h of [first, second, third]) state.map[h]!.planet = 'terra';
    state.map[first]!.building = { type: 'pi', player: 0 };
    state.map[second]!.building = { type: 'ac1', player: 0 };
    state.map[third]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    p.resources = { ore: 20, credits: 20, knowledge: 0, qic: 0 };
    const ship = state.board.ships[0]!;
    ship.federationToken = token;
    p.shuttles = [{ ship: ship.id, slot: 0 }];
    return state;
  }

  it('fedlf2 按实际最佳科技片而不是固定近似值计分', () => {
    const state = federationImmediateState('fedlf2');
    state.board.techTiles = { tech4: 2 };
    state.board.advTechTiles.fill(null);
    for (const ship of state.board.ships) ship.techTiles = [];
    const action = enumerateActions(state, 0).find((a): a is Extract<Action, { type: 'form-federation' }> => a.type === 'form-federation' && a.token === 'fedlf2')!;
    const next = applyAction(state, action);
    expect(next.pending?.kind).toBe('gain-tech-tile');
    const best = Math.max(...enumerateActions(next, 0).map((follow) => scoreAction(evalCtx(next, 0, {}), follow)));
    const baseline: Action = { ...action, token: 'fed1' };
    const ctx = evalCtx(state, 0, {});
    expect(best).toBeGreaterThan(6);
    expect(scoreAction(ctx, action) - scoreAction(ctx, baseline)).toBeCloseTo(
      federationTokenValue(ctx, 'fedlf2') - federationTokenValue(ctx, 'fed1') + best - 6,
      6,
    );
  });

  it('fedlf3/4 按实际最佳免费矿计分并保留各自结算选项', () => {
    for (const token of ['fedlf3', 'fedlf4'] as const) {
      const state = federationImmediateState(token);
      const action = enumerateActions(state, 0).find((a): a is Extract<Action, { type: 'form-federation' }> => a.type === 'form-federation' && a.token === token)!;
      const next = applyAction(state, action);
      expect(next.pending?.kind).toBe('free-mine');
      if (next.pending?.kind !== 'free-mine') throw new Error('预期 free-mine pending');
      expect(next.pending.opts).toMatchObject(token === 'fedlf3'
        ? { unlimitedRange: true, waiveMineCost: true }
        : { freeTerraformSteps: 3, waiveMineCost: true });
      const best = Math.max(...enumerateActions(next, 0).map((follow) => scoreAction(evalCtx(next, 0, {}), follow)));
      const baseline: Action = { ...action, token: 'fed1' };
      const ctx = evalCtx(state, 0, {});
      expect(best).toBeGreaterThan(5.5);
      expect(scoreAction(ctx, action) - scoreAction(ctx, baseline)).toBeCloseTo(
        federationTokenValue(ctx, token) - federationTokenValue(ctx, 'fed1') + best - 5.5,
        6,
      );
    }
  });
  it('免费矿在实际落点结算后再取叶估值，不重复加静态分', () => {
    const state = federationImmediateState('fedlf4');
    const action = enumerateActions(state, 0).find((a): a is Extract<Action, { type: 'form-federation' }> => a.type === 'form-federation' && a.token === 'fedlf4')!;
    const tune = { lookahead: { alpha: 0, freeMineFollowUp: true } } as const;
    const off = { lookahead: { alpha: 0, freeMineFollowUp: false } } as const;
    const ctx = evalCtx(state, 0, tune);
    const candidate = { action, index: 0, score: scoreAction(ctx, action) };
    const followed = chooseWithLookahead(ctx, [candidate], tune);
    const notFollowed = chooseWithLookahead(evalCtx(state, 0, off), [candidate], off);
    const pending = applyAction(state, action);
    expect(pending.pending?.kind).toBe('free-mine');
    const nextCtx = evalCtx(pending, 0, tune);
    const follow = chooseWithLookahead(nextCtx, scoredActions(nextCtx, enumerateActions(pending, 0)), tune);
    const terminal = applyAction(pending, follow.action);
    expect(countUnits(terminal, 0, 'mine')).toBeGreaterThan(countUnits(pending, 0, 'mine'));
    expect(followed.value).toBeCloseTo(candidate.score + ctx.cfg.lookahead.leafWeight * evaluateState(terminal, 0, tune), 6);
    expect(notFollowed.value).toBeCloseTo(candidate.score + ctx.cfg.lookahead.leafWeight * evaluateState(pending, 0, off), 6);
  });

  it('art-fed 重触发 fedlf2 时按真实最佳科技片计值', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    const p = state.players[0]!;
    p.shuttles = [{ ship: 'twilight', slot: 0 }];
    p.federationTokens = [{ id: 'fedlf2', flipped: false }];
    p.power.bowl1 = 6;
    p.power.bowl2 = 0;
    p.power.bowl3 = 0;
    state.board.ships.find((s) => s.id === 'twilight')!.artifacts = [{ id: 'art-fed' }];
    state.board.techTiles = { tech4: 2 };
    state.board.advTechTiles.fill(null);
    for (const ship of state.board.ships) ship.techTiles = [];
    const action: Action = { type: 'inspect-artifact', artifact: 'art-fed', federationToken: 'fedlf2' };
    const next = applyAction(state, action);
    expect(next.pending?.kind).toBe('gain-tech-tile');
    const best = Math.max(...enumerateActions(next, 0).map((follow) => scoreAction(evalCtx(next, 0, {}), follow)));
    const baseline: Action = { ...action, federationToken: 'fed1' };
    const ctx = evalCtx(state, 0, {});
    const reward = (id: 'fedlf2' | 'fed1'): number => {
      const def = FEDERATION_TOKENS[id];
      return def.vp + (def.other !== undefined ? gainValue(ctx, def.other) : 0);
    };
    expect(best).toBeGreaterThan(6);
    expect(scoreAction(ctx, action) - scoreAction(ctx, baseline)).toBeCloseTo(
      reward('fedlf2') - reward('fed1') + best,
      6,
    );
  });
});


describe('TS 后的双建筑后续估值', () => {
  it('只在费用后仍能继续升实验室或 PI 时生效', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    const p = state.players[0]!;
    p.resources = { ore: 20, credits: 20, knowledge: 3, qic: 1 };
    p.buildings.mine = 7;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    const action: Action = { type: 'upgrade', hex, to: 'ts' };
    const base = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { upgrade: { followUpMult: 0.25 } }), action)).toBeGreaterThan(base);
    p.resources.ore = 2;
    p.resources.credits = 6;
    expect(scoreAction(evalCtx(state, 0, { upgrade: { followUpMult: 0.25 } }), action)).toBe(base);
    p.resources.ore = 20;
    p.resources.credits = 20;
    state.round = 4;
    const lateBase = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { upgrade: { followUpMult: 0.25, followUpMaxRound: 3 } }), action)).toBe(lateBase);
  });

  it('相对模式只惩罚后续资源较差的 TS，不给最佳后续链统一加分', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    const p = state.players[0]!;
    p.resources = { ore: 7, credits: 8, knowledge: 3, qic: 1 };
    p.buildings.mine = 6;
    const keys = Object.keys(state.map) as HexKey[];
    const cheapHex = keys[0]!;
    const opponentHex = mapNeighbors(state.map, cheapHex)[0]!;
    const expensiveHex = keys.find((hex) => !hexesWithin(state.map, cheapHex, 2).includes(hex))!;
    state.map[cheapHex]!.building = { type: 'mine', player: 0 };
    state.map[expensiveHex]!.building = { type: 'mine', player: 0 };
    state.map[opponentHex]!.building = { type: 'mine', player: 1 };
    const cheap: Action = { type: 'upgrade', hex: cheapHex, to: 'ts' };
    const expensive: Action = { type: 'upgrade', hex: expensiveHex, to: 'ts' };
    const tune = { upgrade: { followUpMult: 1, followUpRelative: true } } as const;
    expect(upgradeCost(state, 0, cheapHex, 'ts').credits).toBe(3);
    expect(upgradeCost(state, 0, expensiveHex, 'ts').credits).toBe(6);
    expect(scoreAction(evalCtx(state, 0, tune), cheap)).toBe(scoreAction(evalCtx(state, 0, {}), cheap));
    expect(scoreAction(evalCtx(state, 0, tune), expensive)).toBeLessThan(scoreAction(evalCtx(state, 0, {}), expensive));
  });
});


describe('实验室科技后的 PI 时机', () => {
  it('条件奖励只在已有实验室且前三轮生效', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.resources = { ore: 10, credits: 15, knowledge: 3, qic: 1 };
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    p.buildings.ts = 3;
    const action: Action = { type: 'upgrade', hex, to: 'pi' };
    const base = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { upgrade: { postLabPiBonus: 12 } }), action) - base).toBe(0);
    p.buildings.lab = 2;
    expect(scoreAction(evalCtx(state, 0, { upgrade: { postLabPiBonus: 12 } }), action) - base).toBe(12);
    state.round = 4;
    const lateBase = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { upgrade: { postLabPiBonus: 12 } }), action) - lateBase).toBe(0);
  });
  it('Itars 的 PI 加成不影响其他种族', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const action: Action = { type: 'upgrade', hex, to: 'pi' };
    const baseline = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { upgrade: { itarsPiBonus: 8 } }), action)).toBeCloseTo(baseline, 6);
    state.players[0]!.faction = 'itars';
    const itarsBaseline = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { upgrade: { itarsPiBonus: 8 } }), action) - itarsBaseline).toBeCloseTo(8, 6);
  });
});


describe('飞船升级的联邦电力口径', () => {
  it('矿升 TS 补足 7 电时可切回普通升级的全额口径', () => {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 3) {
      const used = new Set(path);
      path.push(mapNeighbors(state.map, path[path.length - 1]!).find((hex) => !used.has(hex))!);
    }
    state.map[path[0]!]!.building = { type: 'mine', player: 0 };
    state.map[path[1]!]!.building = { type: 'ts', player: 0 };
    state.map[path[2]!]!.building = { type: 'pi', player: 0 };
    const p = state.players[0]!;
    p.buildings.mine = 7;
    p.buildings.ts = 3;
    p.buildings.pi = 0;
    p.resources = { ore: 1, credits: 0, knowledge: 0, qic: 0 };
    p.power = { ...p.power, bowl1: 0, bowl2: 0, bowl3: 3 };
    p.shuttles = [{ ship: 'rebellion', slot: 0 }];
    const action: Action = { type: 'ship-action', ship: 'rebellion', action: 'ship-upgrade-mine-ts', payload: { hex: path[0]! } };
    expect(enumerateActions(state, 0)).toContainEqual(action);
    const baseline = scoreAction(evalCtx(state, 0), action);
    expect(scoreAction(evalCtx(state, 0, { ship: { freeUpgradeFederationMult: 0.5 } }), action)).toBe(baseline);
    expect(scoreAction(evalCtx(state, 0, { ship: { freeUpgradeFederationMult: 1 } }), action)).toBeGreaterThan(baseline);
  });
});


describe('联邦标记的建设出口', () => {
  it('fed4 只在矿石解锁升级时反超 fed5，已有升级则不额外加值', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 4) {
      const used = new Set(path);
      path.push(mapNeighbors(state.map, path[path.length - 1]!).find((hex) => !used.has(hex))!);
    }
    for (const [index, hex] of path.entries()) {
      state.map[hex]!.building = { type: index < 2 ? 'ts' : index === 2 ? 'lab' : 'mine', player: 0 };
    }
    const remote = (Object.keys(state.map) as HexKey[]).find((hex) =>
      !path.includes(hex) && !hexesWithin(state.map, path[0]!, 3).includes(hex),
    )!;
    state.map[remote]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    p.buildings.mine = 5;
    p.buildings.ts = 2;
    p.buildings.lab = 2;
    p.resources = { ore: 0, credits: 6, knowledge: 0, qic: 0 };
    const fed4 = enumerateActions(state, 0).find((a): a is Extract<Action, { type: 'form-federation' }> => a.type === 'form-federation' && a.token === 'fed4');
    expect(fed4).toBeDefined();
    const fed5: Action = { ...fed4!, token: 'fed5' };
    const tune = { federation: { tokenOutletMult: 1 } } as const;
    expect(scoreAction(evalCtx(state, 0), fed5)).toBeGreaterThan(scoreAction(evalCtx(state, 0), fed4!));
    expect(scoreAction(evalCtx(state, 0, tune), fed4!)).toBeGreaterThan(scoreAction(evalCtx(state, 0, tune), fed5));
    expect(applyAction(state, fed4!).players[0]!.resources.ore).toBe(2);
    const next = applyAction(state, fed4!);
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    next.passedPlayers = next.passedPlayers.filter((player) => player !== 0);
    const currentUpgrades = new Set(enumerateActions(state, 0)
      .filter((candidate) => candidate.type === 'upgrade')
      .map((candidate) => stableStringify(candidate)));
    const nextCtx = evalCtx(next, 0, tune);
    let bestExisting = 0;
    let bestUnlocked = 0;
    for (const candidate of enumerateActions(next, 0)) {
      if (candidate.type === 'upgrade' && !currentUpgrades.has(stableStringify(candidate))) {
        bestUnlocked = Math.max(bestUnlocked, scoreAction(nextCtx, candidate));
      } else if (candidate.type !== 'form-federation' && candidate.type !== 'pass') {
        bestExisting = Math.max(bestExisting, scoreAction(nextCtx, candidate));
      }
    }
    const marginalGain = Math.max(0, bestUnlocked - bestExisting);
    expect(bestExisting).toBeGreaterThan(0);
    expect(marginalGain).toBeGreaterThan(0);
    expect(scoreAction(evalCtx(state, 0, tune), fed4!) - scoreAction(evalCtx(state, 0), fed4!))
      .toBeCloseTo(marginalGain, 6);
    p.resources.ore = 6;
    expect(scoreAction(evalCtx(state, 0, tune), fed5)).toBeGreaterThan(scoreAction(evalCtx(state, 0, tune), fed4!));
    // 联邦前已付得起所有升级，但第一枚绿面让拿板升级有了全新的导航五级落点。
    const rich = structuredClone(state);
    rich.players[0]!.research.nav = 4;
    rich.players[0]!.resources = { ore: 6, credits: 6, knowledge: 0, qic: 1 };
    rich.players[0]!.federationTokens = [];
    const hasNavUpgrade = (s: GameState) => enumerateActions(s, 0)
      .some(a => a.type === 'upgrade' && a.research === 'nav' && a.lostPlanetHex !== undefined);
    expect(hasNavUpgrade(rich)).toBe(false);
    const withTicket = applyAction(rich, fed4!);
    withTicket.turnHold = null;
    withTicket.currentPlayerIdx = 0;
    expect(hasNavUpgrade(withTicket)).toBe(true);
    expect(scoreAction(evalCtx(rich, 0, tune), fed4!)).toBe(scoreAction(evalCtx(rich, 0), fed4!));
  });

  it('fed4 只计算前四轮新矿的净增益，已有矿与 fed5 不额外加值', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 4) {
      const used = new Set(path);
      path.push(mapNeighbors(state.map, path[path.length - 1]!).find((hex) => !used.has(hex))!);
    }
    for (const [index, hex] of path.entries()) {
      state.map[hex]!.building = { type: index < 2 ? 'ts' : index === 2 ? 'lab' : 'mine', player: 0 };
    }
    const p = state.players[0]!;
    p.buildings.mine = 6;
    p.buildings.ts = 2;
    p.buildings.lab = 2;
    p.resources = { ore: 0, credits: 6, knowledge: 0, qic: 0 };
    const target = mapNeighbors(state.map, path[3]!).find((hex) => !path.includes(hex) && state.map[hex]!.ship === undefined)!;
    state.map[target]!.planet = 'terra';
    delete state.map[target]!.building;
    const fed4 = enumerateActions(state, 0).find((a): a is Extract<Action, { type: 'form-federation' }> => a.type === 'form-federation' && a.token === 'fed4')!;
    const fed5: Action = { ...fed4, token: 'fed5' };
    const tune = { federation: { mineTokenOutletMult: 1 } } as const;
    const currentMines = new Set(enumerateActions(state, 0)
      .filter((candidate) => candidate.type === 'build-mine')
      .map((candidate) => stableStringify(candidate)));
    const next = applyAction(state, fed4);
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    next.passedPlayers = next.passedPlayers.filter((player) => player !== 0);
    const nextCtx = evalCtx(next, 0, tune);
    let bestExisting = 0;
    let bestNew = 0;
    let newMineCount = 0;
    for (const candidate of enumerateActions(next, 0)) {
      if (candidate.type === 'build-mine' && !currentMines.has(stableStringify(candidate))) {
        newMineCount++;
        bestNew = Math.max(bestNew, scoreAction(nextCtx, candidate));
      } else if (candidate.type !== 'form-federation' && candidate.type !== 'pass') {
        bestExisting = Math.max(bestExisting, scoreAction(nextCtx, candidate));
      }
    }
    const marginalGain = Math.max(0, bestNew - bestExisting);
    expect(newMineCount).toBeGreaterThan(0);
    expect(marginalGain).toBeGreaterThan(0);
    expect(scoreAction(evalCtx(state, 0, tune), fed4) - scoreAction(evalCtx(state, 0), fed4))
      .toBeCloseTo(marginalGain, 6);
    expect(scoreAction(evalCtx(state, 0, tune), fed5)).toBeCloseTo(scoreAction(evalCtx(state, 0), fed5), 6);
    p.resources.ore = 6;
    expect(scoreAction(evalCtx(state, 0, tune), fed4) - scoreAction(evalCtx(state, 0), fed4)).toBeCloseTo(0, 6);
    p.resources.ore = 0;
    const late = structuredClone(state);
    late.round = 5;
    expect(scoreAction(evalCtx(late, 0, tune), fed4) - scoreAction(evalCtx(late, 0, {}), fed4)).toBeCloseTo(0, 6);
  });
});


describe('魔力联邦标记的后续储备', () => {
  it('低魔力时只给 fed3/fedlf8 补储备价值，足魔力与 Ivits 不变', () => {
    const state = lfState();
    const p = state.players[0]!;
    p.federationTokens = [];
    p.power = { ...p.power, bowl1: 0, bowl2: 0, bowl3: 0, brainstone: 'none' };
    const fed3: Action = { type: 'form-federation', hexes: [], satellites: [], token: 'fed3' };
    const fed2: Action = { ...fed3, token: 'fed2' };
    const fedlf8: Action = { ...fed3, token: 'fedlf8' };
    const baseline = scoreAction(evalCtx(state, 0, {}), fed3);
    expect(scoreAction(evalCtx(state, 0, {}), fed2)).toBeCloseTo(baseline, 6);
    const tune = { federation: { powerTokenReserveMult: 1 } } as const;
    expect(scoreAction(evalCtx(state, 0, tune), fed3) - baseline).toBeCloseTo(2, 6);
    expect(scoreAction(evalCtx(state, 0, tune), fed2)).toBeCloseTo(scoreAction(evalCtx(state, 0, {}), fed2), 6);
    expect(scoreAction(evalCtx(state, 0, tune), fedlf8) - scoreAction(evalCtx(state, 0, {}), fedlf8)).toBeCloseTo(2, 6);
    p.power.bowl1 = 4;
    expect(scoreAction(evalCtx(state, 0, tune), fed3)).toBeCloseTo(baseline, 6);
    p.power.bowl1 = 0;
    p.faction = 'ivits';
    const ivitsBaseline = scoreAction(evalCtx(state, 0, {}), fed3);
    expect(scoreAction(evalCtx(state, 0, tune), fed3)).toBeCloseTo(ivitsBaseline, 6);
  });
});

describe('知识联邦标记的研究出口', () => {
  it('fed6 只计算新研究的净增益，其他标记不受影响且第四轮后关闭', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 4) {
      const used = new Set(path);
      path.push(mapNeighbors(state.map, path[path.length - 1]!).find((hex) => !used.has(hex))!);
    }
    for (const [index, hex] of path.entries()) {
      state.map[hex]!.building = { type: index < 2 ? 'ts' : index === 2 ? 'lab' : 'mine', player: 0 };
    }
    const p = state.players[0]!;
    p.buildings.mine = 6;
    p.buildings.ts = 2;
    p.buildings.lab = 2;
    p.resources = { ore: 0, credits: 6, knowledge: 2, qic: 0 };
    const fed6 = enumerateActions(state, 0).find((a): a is Extract<Action, { type: 'form-federation' }> =>
      a.type === 'form-federation' && a.token === 'fed6')!;
    expect(fed6).toBeDefined();
    const fed5: Action = { ...fed6, token: 'fed5' };
    const base = scoreAction(evalCtx(state, 0, {}), fed6);
    const next = applyAction(state, fed6);
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    next.passedPlayers = next.passedPlayers.filter((player) => player !== 0);
    const currentResearch = new Set(enumerateActions(state, 0)
      .filter((candidate) => candidate.type === 'research')
      .map((candidate) => stableStringify(candidate)));
    const nextCtx = evalCtx(next, 0);
    let bestExisting = 0;
    let bestNew = 0;
    for (const candidate of enumerateActions(next, 0)) {
      if (candidate.type === 'research' && !currentResearch.has(stableStringify(candidate))) {
        bestNew = Math.max(bestNew, scoreAction(nextCtx, candidate));
      } else if (candidate.type !== 'form-federation' && candidate.type !== 'pass') {
        bestExisting = Math.max(bestExisting, scoreAction(nextCtx, candidate));
      }
    }
    const expected = Math.max(0, bestNew - bestExisting);
    expect(expected).toBeGreaterThan(0);
    const tune = { federation: { knowledgeTokenOutletMult: 1 } } as const;
    expect(scoreAction(evalCtx(state, 0, tune), fed6) - base).toBeCloseTo(expected, 6);
    expect(scoreAction(evalCtx(state, 0, tune), fed5)).toBeCloseTo(scoreAction(evalCtx(state, 0, {}), fed5), 6);
    state.round = 5;
    expect(scoreAction(evalCtx(state, 0, tune), fed6)).toBeCloseTo(scoreAction(evalCtx(state, 0, {}), fed6), 6);
  });
});

describe('收入顺序的真实行动门槛', () => {
  it('另一种顺序能解锁 power1 时按后续主行动价值选择，而非固定 tokens-first', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.resources = { ore: 0, credits: 0, knowledge: 0, qic: 0 };
    p.power.bowl1 = 0;
    p.power.bowl2 = 6;
    p.power.bowl3 = 1;
    p.booster = null;
    state.board.boosters = [];
    state.board.boardActionsUsed = ['power2', 'power3', 'power4', 'power5', 'power6', 'power7'];
    state.pending = { kind: 'income-order', player: 0, tokens: 1, charge: 6 };
    const legal = enumerateActions(state, 0);
    expect(chooseWithLookahead(evalCtx(state, 0), scoredActions(evalCtx(state, 0), legal)).action).toEqual({
      type: 'income-order', order: 'tokens-first',
    });
    const tune = { charge: { incomeOrderMainMult: 1 }, resources: { spendPower: 0 } } as const;
    const ctx = evalCtx(state, 0, tune);
    expect(chooseWithLookahead(ctx, scoredActions(ctx, legal), tune).action).toEqual({
      type: 'income-order', order: 'charge-first',
    });
    const realTune = { ...tune, charge: { ...tune.charge, incomeOrderRealMain: true } };
    const realCtx = evalCtx(state, 0, realTune);
    expect(chooseWithLookahead(realCtx, scoredActions(realCtx, legal), realTune).action).toEqual({
      type: 'income-order', order: 'charge-first',
    });
  });
});


describe('评分异常诊断', () => {
  it('默认静默兜底，显式开关输出行动与真实异常', () => {
    const state = lfState();
    const ctx = {
      ...evalCtx(state, 0),
      get me(): never { throw new Error('injected score failure'); },
    };
    const action: Action = { type: 'burn' };
    const previous = process.env.GAIA_DEBUG_EVAL_ERRORS;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      delete process.env.GAIA_DEBUG_EVAL_ERRORS;
      expect(safeScore(ctx, action)).toBe(-1e9);
      expect(errors).not.toHaveBeenCalled();
      process.env.GAIA_DEBUG_EVAL_ERRORS = '1';
      expect(safeScore(ctx, action)).toBe(-1e9);
      expect(errors).toHaveBeenCalledOnce();
      expect(errors.mock.calls[0]).toEqual([
        '[eval-score-error]',
        0,
        '{"type":"burn"}',
        expect.stringContaining('injected score failure'),
      ]);
    } finally {
      if (previous === undefined) delete process.env.GAIA_DEBUG_EVAL_ERRORS;
      else process.env.GAIA_DEBUG_EVAL_ERRORS = previous;
      errors.mockRestore();
    }
  });
});


describe('建矿的科技链机会成本', () => {
  it('R1 仅在耗尽现有 TS→lab/PI 支付能力时扣分', () => {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    for (const hex of Object.values(state.map)) delete hex.building;
    const source = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    const target = mapNeighbors(state.map, source).find((hex) => state.map[hex]!.ship === undefined)!;
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    p.buildings.mine = 7;
    p.resources = { ore: 7, credits: 17, knowledge: 0, qic: 0 };
    state.map[target]!.planet = (['desert', 'swamp', 'oxide', 'volcanic', 'titanium', 'ice'] as const)
      .find((planet) => terraformStepsFor(p, planet) === 1)!;
    const action: Action = { type: 'build-mine', hex: target };
    const baseline = scoreAction(evalCtx(state, 0, {}), action);
    const tune = { mine: { techChainLossMult: 1 } } as const;
    expect(scoreAction(evalCtx(state, 0, tune), action)).toBeLessThan(baseline);
    const rich = structuredClone(state);
    rich.players[0]!.resources.ore = 10;
    expect(scoreAction(evalCtx(rich, 0, tune), action)).toBeCloseTo(scoreAction(evalCtx(rich, 0, {}), action), 6);
    const noTs = structuredClone(state);
    noTs.players[0]!.buildings.ts = 0;
    expect(scoreAction(evalCtx(noTs, 0, tune), action)).toBeCloseTo(scoreAction(evalCtx(noTs, 0, {}), action), 6);
    const withIncome = { mine: { techChainLossMult: 1 }, upgrade: { followUpNextRound: true } } as const;
    expect(scoreAction(evalCtx(state, 0, withIncome), action)).toBeCloseTo(baseline, 6);
    const powerMine: Action = { type: 'power-action', action: 'power2', payload: { hex: target } };
    expect(scoreAction(evalCtx(state, 0, tune), powerMine)).toBeCloseTo(scoreAction(evalCtx(state, 0, {}), powerMine), 6);
    state.round = 2;
    expect(scoreAction(evalCtx(state, 0, tune), action)).toBeCloseTo(scoreAction(evalCtx(state, 0, {}), action), 6);
    const through3 = { mine: { techChainLossMult: 1, techChainLossMaxRound: 3 } } as const;
    expect(scoreAction(evalCtx(state, 0, through3), action)).toBeLessThan(scoreAction(evalCtx(state, 0, {}), action));
    state.round = 4;
    expect(scoreAction(evalCtx(state, 0, through3), action)).toBeCloseTo(scoreAction(evalCtx(state, 0, {}), action), 6);
  });
});


describe('Lantids 对手星球的扩张空间', () => {
  it('邻域与真实建矿目标一致，其他族及已有附加矿不重复计数', () => {
    const state = lfState(11);
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
      hex.federations = [];
    }
    const keys = (Object.keys(state.map) as HexKey[]).filter((hex) => state.map[hex]!.ship === undefined);
    const source = keys[0]!;
    const target = mapNeighbors(state.map, source).find((hex) => state.map[hex]!.ship === undefined)!;
    const origin = keys.find((hex) => !hexesWithin(state.map, source, 3).includes(hex))!;
    state.map[source]!.planet = 'terra';
    state.map[target]!.planet = 'terra';
    state.map[origin]!.planet = 'terra';
    state.map[origin]!.building = { type: 'mine', player: 0 };
    state.map[target]!.building = { type: 'mine', player: 1 };
    const action: Action = { type: 'build-mine', hex: source };
    const roomValue = (sample: GameState, faction: 'lantids' | 'terrans'): number => {
      sample.players[0]!.faction = faction;
      return scoreAction(evalCtx(sample, 0, { mine: { growthRoom: 1 } }), action)
        - scoreAction(evalCtx(sample, 0, { mine: { growthRoom: 0 } }), action);
    };
    const empty = structuredClone(state);
    delete empty.map[target]!.building;
    expect(roomValue(empty, 'lantids')).toBe(roomValue(empty, 'terrans'));
    expect(roomValue(state, 'lantids') - roomValue(state, 'terrans')).toBe(1);
    const occupied = structuredClone(state);
    occupied.map[target]!.additionalMine = 0;
    expect(roomValue(occupied, 'lantids') - roomValue(occupied, 'terrans')).toBe(0);
    const lost = structuredClone(state);
    delete lost.map[target]!.building;
    lost.map[target]!.planet = 'lost';
    lost.map[target]!.satelliteOf = 1;
    expect(roomValue(lost, 'lantids') - roomValue(lost, 'terrans')).toBe(1);
  });
});


describe('升级位置的扩张空间', () => {
  it('相同分量电力下只区分真实可殖民邻域，默认不改变评分', () => {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
      hex.federations = [];
    }
    const keys = (Object.keys(state.map) as HexKey[]).filter((hex) => state.map[hex]!.ship === undefined);
    const source = keys.find((hex) => keys.some((other) => !hexesWithin(state.map, other, 3).includes(hex)))!;
    const remote = keys.find((hex) => !hexesWithin(state.map, source, 3).includes(hex))!;
    const neighbor = mapNeighbors(state.map, source)[0]!;
    state.map[source]!.planet = 'terra';
    state.map[remote]!.planet = 'terra';
    state.map[neighbor]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    state.map[remote]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.mine = 6;
    const sourceAction: Action = { type: 'upgrade', hex: source, to: 'ts' };
    const remoteAction: Action = { type: 'upgrade', hex: remote, to: 'ts' };
    const baseSource = scoreAction(evalCtx(state, 0, {}), sourceAction);
    const baseRemote = scoreAction(evalCtx(state, 0, {}), remoteAction);
    expect(baseSource).toBeCloseTo(baseRemote, 6);
    const tune = { upgrade: { locationRoomMult: 1 } } as const;
    expect(scoreAction(evalCtx(state, 0, tune), sourceAction)).toBeCloseTo(baseSource, 6);
    expect(scoreAction(evalCtx(state, 0, tune), remoteAction) - baseRemote).toBeCloseTo(-1, 6);
    expect(scoreAction(evalCtx(state, 0, tune), sourceAction)).toBeGreaterThan(scoreAction(evalCtx(state, 0, tune), remoteAction));
  });

});


describe('TS 后续实验室的真实局面', () => {
  it.each([false, true])('后续升级与完整合法枚举和逐手结算一致（跨轮收入 %s）', (followUpNextRound) => {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    const source = (Object.keys(state.map) as HexKey[]).find(hex => state.map[hex]!.planet === 'terra')!;
    state.map[source]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.mine--;
    state.players[0]!.resources = { ore: 15, credits: 30, knowledge: 0, qic: 0 };
    const ctx = evalCtx(state, 0, { upgrade: { followUpNextRound } });
    const action: Action = { type: 'upgrade', hex: source, to: 'ts' };
    const initial = stableStringify(state);
    const { before, actions } = upgradeOptionsAfter(ctx, action)!;
    expect(before.round).toBe(followUpNextRound ? 2 : 1);
    const expected = enumerateActions(before, 0).filter(a => a.type === 'upgrade' && (a.to === 'lab' || a.to === 'pi'));
    expect(actions).toEqual(expected);
    expect(new Set(expected.map(a => a.type === 'upgrade' && a.to))).toEqual(new Set(['lab', 'pi']));
    const full = upgradeContinuations(ctx, action);
    expect(full.map(c => c.action)).toEqual(expected);
    for (const continuation of full) {
      expect(continuation.state).toEqual(applyAction(before, continuation.action));
    }
    expect(stableStringify(state)).toBe(initial);
  });

  it('开启后使用升完实验室的叶估值，默认保持原前瞻', () => {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    for (const hex of Object.values(state.map)) delete hex.building;
    const source = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.mine = 7;
    state.players[0]!.resources = { ore: 7, credits: 17, knowledge: 0, qic: 0 };
    const action: Action = { type: 'upgrade', hex: source, to: 'ts' };
    const off = { lookahead: { upgradeChain: false } } as const;
    const plainCtx = evalCtx(state, 0, off);
    const plain = chooseWithLookahead(plainCtx, scoredActions(plainCtx, [action]), off);
    expect(plain.value).toBeCloseTo(
      scoreAction(plainCtx, action) + 1.2 * evaluateState(applyAction(state, action), 0, off), 6,
    );
    const tune = { lookahead: { upgradeChain: true, alpha: 0 }, upgrade: { followUpNextRound: true } } as const;
    const ctx = evalCtx(state, 0, tune);
    const continuations = upgradeContinuations(ctx, action, applyAction(state, action))
      .filter((continuation) => continuation.action.type === 'upgrade' && continuation.action.to === 'lab');
    expect(continuations.length).toBeGreaterThan(0);
    const bestLeaf = Math.max(...continuations.map((continuation) => evaluateState(continuation.state, 0, tune)));
    const result = chooseWithLookahead(ctx, scoredActions(ctx, [action]), tune);
    expect(result.value).toBeCloseTo(scoreAction(ctx, action) + 1.2 * bestLeaf, 6);
    expect(result.value).not.toBeCloseTo(plain.value, 6);
  });
});


describe('补矿后的真实新矿', () => {
  function stateWithOreMine(): { state: GameState; action: Action } {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
      hex.federations = [];
    }
    const source = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    const target = mapNeighbors(state.map, source).find((hex) => state.map[hex]!.ship === undefined)!;
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    state.map[target]!.planet = 'terra';
    const p = state.players[0]!;
    p.buildings.mine = 7;
    p.resources = { ore: 0, credits: 6, knowledge: 0, qic: 0 };
    p.power.bowl3 = 4;
    return { state, action: { type: 'power-action', action: 'power3' } };
  }

  it('替换静态近似并真实结算新矿，已有矿或默认关闭时不生效', () => {
    const { state, action } = stateWithOreMine();
    expect(enumerateActions(state, 0).some((candidate) => candidate.type === 'build-mine')).toBe(false);
    const off = { boardAction: { oreMineUnlockMult: 0.5 }, lookahead: { alpha: 0, resourceMineMult: 0 } } as const;
    const plainCtx = evalCtx(state, 0, off);
    const plain = chooseWithLookahead(plainCtx, scoredActions(plainCtx, [action]), off);
    expect(plain.value).toBeCloseTo(
      scoreAction(plainCtx, action) + 1.2 * evaluateState(applyAction(state, action), 0, off), 6,
    );

    const tune = { boardAction: { oreMineUnlockMult: 0.5 }, lookahead: { alpha: 0, resourceMineMult: 1, resourceUpgradeMult: 1 } } as const;
    const ctx = evalCtx(state, 0, tune);
    const noApprox = evalCtx(state, 0, { ...tune, boardAction: { oreMineUnlockMult: 0 } });
    expect(scoreAction(ctx, action)).toBeCloseTo(scoreAction(noApprox, action), 6);
    const applied = applyAction(state, action);
    const follow = bestResourceMineFollowUp(ctx, action, applied, tune);
    expect(follow).not.toBeNull();
    expect(follow!.action.type).toBe('build-mine');
    const before = applyAction(applied, { type: 'confirm-turn' });
    before.currentPlayerIdx = 0;
    expect(follow!.state).toEqual(applyAction(before, follow!.action));
    expect(follow!.value).toBeCloseTo(
      scoreAction(ctx, action) + scoreAction(evalCtx(before, 0, tune), follow!.action) +
        1.2 * evaluateState(follow!.state, 0, tune), 6,
    );
    const upgrade = bestResourceUpgradeFollowUp(ctx, action, applied, tune);
    expect(upgrade).not.toBeNull();
    expect(chooseWithLookahead(ctx, scoredActions(ctx, [action]), tune).value).toBe(
      Math.max(follow!.value, upgrade!.value),
    );

    const rich = structuredClone(state);
    rich.players[0]!.resources.ore = 2;
    const richCtx = evalCtx(rich, 0, tune);
    expect(enumerateActions(rich, 0).some((candidate) => candidate.type === 'build-mine')).toBe(true);
    expect(bestResourceMineFollowUp(richCtx, action, applyAction(rich, action), tune)).toBeNull();
  });
});


describe('补知识后的真实新研究', () => {
  function stateWithKnowledgeResearch(): { state: GameState; action: Action } {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 3;
    state.players[0]!.resources.knowledge = 2;
    state.players[0]!.power.bowl3 = 4;
    return { state, action: { type: 'power-action', action: 'power5' } };
  }

  it('真实结算补知识与新研究，已有研究、第四轮或默认关闭时不生效', () => {
    const { state, action } = stateWithKnowledgeResearch();
    expect(enumerateActions(state, 0).some((candidate) => candidate.type === 'research')).toBe(false);
    const off = { lookahead: { alpha: 0, resourceResearchMult: 0 } } as const;
    const plainCtx = evalCtx(state, 0, off);
    const plain = chooseWithLookahead(plainCtx, scoredActions(plainCtx, [action]), off);
    expect(plain.value).toBeCloseTo(
      scoreAction(plainCtx, action) + 1.2 * evaluateState(applyAction(state, action), 0, off), 6,
    );

    const tune = { lookahead: { alpha: 0, resourceResearchMult: 1 } } as const;
    const ctx = evalCtx(state, 0, tune);
    const applied = applyAction(state, action);
    const follow = bestResourceResearchFollowUp(ctx, action, applied, tune);
    expect(follow).not.toBeNull();
    expect(follow!.action.type).toBe('research');
    const before = applyAction(applied, { type: 'confirm-turn' });
    before.currentPlayerIdx = 0;
    expect(follow!.state).toEqual(applyAction(before, follow!.action));
    expect(follow!.value).toBeCloseTo(
      scoreAction(ctx, action) + scoreAction(evalCtx(before, 0, tune), follow!.action) +
        1.2 * evaluateState(follow!.state, 0, tune), 6,
    );
    expect(chooseWithLookahead(ctx, scoredActions(ctx, [action]), tune).value).toBe(follow!.value);

    const rich = structuredClone(state);
    rich.players[0]!.resources.knowledge = 4;
    const richCtx = evalCtx(rich, 0, tune);
    expect(enumerateActions(rich, 0).some((candidate) => candidate.type === 'research')).toBe(true);
    expect(bestResourceResearchFollowUp(richCtx, action, applyAction(rich, action), tune)).toBeNull();
    const late = structuredClone(state);
    late.round = 4;
    const lateCtx = evalCtx(late, 0, tune);
    expect(bestResourceResearchFollowUp(lateCtx, action, applyAction(late, action), tune)).toBeNull();
  });

});


describe('power7 后的真实新联邦', () => {
  function stateWithPowerFederation(): { state: GameState; action: Action } {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
      hex.federations = [];
    }
    const first = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    const path: HexKey[] = [first];
    while (path.length < 9) {
      path.push(mapNeighbors(state.map, path[path.length - 1]!).find((hex) => !path.includes(hex) && state.map[hex]!.ship === undefined)!);
    }
    state.map[path[0]!]!.planet = 'terra';
    state.map[path[0]!]!.building = { type: 'ts', player: 0 };
    state.map[path[7]!]!.planet = 'terra';
    state.map[path[7]!]!.building = { type: 'ts', player: 0 };
    state.map[path[8]!]!.planet = 'terra';
    state.map[path[8]!]!.building = { type: 'pi', player: 0 };
    const p = state.players[0]!;
    p.buildings.ts = 2;
    p.buildings.pi = 0;
    p.power = { ...p.power, bowl1: 0, bowl2: 0, bowl3: 3, brainstone: 'none' };
    p.booster = null;
    state.board.boosters = [];
    return { state, action: { type: 'power-action', action: 'power7' } };
  }

  it('真实结算补豆与新联邦，已有可组形状或默认关闭时不重复计值', () => {
    const { state, action } = stateWithPowerFederation();
    expect(enumerateActions(state, 0).some((candidate) => candidate.type === 'form-federation')).toBe(false);
    const off = { lookahead: { alpha: 0, resourceFederationMult: 0 } } as const;
    const plainCtx = evalCtx(state, 0, off);
    const plain = chooseWithLookahead(plainCtx, scoredActions(plainCtx, [action]), off);
    expect(plain.value).toBeCloseTo(
      scoreAction(plainCtx, action) + 1.2 * evaluateState(applyAction(state, action), 0, off), 6,
    );

    const tune = { lookahead: { alpha: 0, resourceFederationMult: 1 } } as const;
    const ctx = evalCtx(state, 0, tune);
    const applied = applyAction(state, action);
    expect(enumerateActions(applied, 0).some((candidate) => candidate.type === 'form-federation')).toBe(false);
    const follow = bestResourceFederationFollowUp(ctx, action, applied, tune);
    expect(follow).not.toBeNull();
    expect(follow!.action.type).toBe('form-federation');
    const before = applyAction(applied, { type: 'confirm-turn' });
    before.currentPlayerIdx = 0;
    expect(enumerateActions(before, 0).some((candidate) => candidate.type === 'form-federation')).toBe(true);
    expect(follow!.state).toEqual(applyAction(before, follow!.action));
    expect(follow!.value).toBeCloseTo(
      scoreAction(ctx, action) + scoreAction(evalCtx(before, 0, tune), follow!.action) +
        1.2 * evaluateState(follow!.state, 0, tune), 6,
    );
    expect(chooseWithLookahead(ctx, scoredActions(ctx, [action]), tune).value).toBe(follow!.value);

    const rich = structuredClone(state);
    rich.players[0]!.power.bowl1 = 5;
    const richCtx = evalCtx(rich, 0, tune);
    expect(enumerateActions(rich, 0).some((candidate) => candidate.type === 'form-federation')).toBe(true);
    expect(bestResourceFederationFollowUp(richCtx, action, applyAction(rich, action), tune)).toBeNull();
  });
});


describe('资源行动后的真实新升级', () => {
  function stateWithOreUpgrade(): { state: GameState; action: Action } {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
      hex.federations = [];
    }
    const source = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    p.buildings.mine = 7;
    p.resources = { ore: 0, credits: 6, knowledge: 0, qic: 0 };
    p.power.bowl3 = 4;
    return { state, action: { type: 'power-action', action: 'power3' } };
  }

  it('只评价新解锁的真实升级，已有升级或默认关闭时不重复计值', () => {
    const { state, action } = stateWithOreUpgrade();
    expect(enumerateActions(state, 0).some((candidate) => candidate.type === 'upgrade')).toBe(false);
    const off = { lookahead: { alpha: 0, resourceUpgradeMult: 0 } } as const;
    const plainCtx = evalCtx(state, 0, off);
    const plain = chooseWithLookahead(plainCtx, scoredActions(plainCtx, [action]), off);
    expect(plain.value).toBeCloseTo(
      scoreAction(plainCtx, action) + 1.2 * evaluateState(applyAction(state, action), 0, off), 6,
    );

    const tune = { lookahead: { alpha: 0, resourceUpgradeMult: 1 } } as const;
    const ctx = evalCtx(state, 0, tune);
    const applied = applyAction(state, action);
    const follow = bestResourceUpgradeFollowUp(ctx, action, applied, tune);
    expect(follow).not.toBeNull();
    expect(follow!.action.to).toBe('ts');
    const before = applyAction(applied, { type: 'confirm-turn' });
    before.currentPlayerIdx = 0;
    expect(follow!.state).toEqual(applyAction(before, follow!.action));
    expect(follow!.value).toBeCloseTo(
      scoreAction(ctx, action) + scoreAction(evalCtx(before, 0, tune), follow!.action) +
        1.2 * evaluateState(follow!.state, 0, tune), 6,
    );
    expect(chooseWithLookahead(ctx, scoredActions(ctx, [action]), tune).value).toBe(follow!.value);

    const rich = structuredClone(state);
    rich.players[0]!.resources.ore = 2;
    const richCtx = evalCtx(rich, 0, tune);
    expect(enumerateActions(rich, 0).some((candidate) => candidate.type === 'upgrade')).toBe(true);
    expect(bestResourceUpgradeFollowUp(richCtx, action, applyAction(rich, action), tune)).toBeNull();
  });


});

describe('船上资源行动后的真实新升级与购片', () => {
  function stateWithRebellion(resources: { ore: number; credits: number; knowledge: number; qic: number }): GameState {
    const state = newGame({ playerCount: 4, seed: 11, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const source = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    p.buildings.mine = 7;
    p.resources = resources;
    p.shuttles = [{ ship: 'rebellion', slot: 0 }];
    p.exploredShips = ['rebellion'];
    const rebellion = state.board.ships.find((s) => s.id === 'rebellion')!;
    rebellion.shuttleSlots = [0, null, null, null];
    return state;
  }

  it('ship-2c1q 只评价新解锁的升级与叛乱号购片，默认关闭或已合法时不重复计值', () => {
    const action: Action = { type: 'ship-action', ship: 'rebellion', action: 'ship-2c1q' };
    const off = { lookahead: { alpha: 0, shipGainFollowUpMult: 0 } } as const;
    const tune = { lookahead: { alpha: 0, shipGainFollowUpMult: 1 } } as const;

    const upgState = stateWithRebellion({ ore: 2, credits: 4, knowledge: 2, qic: 0 });
    expect(enumerateActions(upgState, 0).some((a) => a.type === 'upgrade')).toBe(false);
    const offUpgCtx = evalCtx(upgState, 0, off);
    expect(bestResourceUpgradeFollowUp(offUpgCtx, action, applyAction(upgState, action), off)).toBeNull();
    const upgCtx = evalCtx(upgState, 0, tune);
    const upgFollow = bestResourceUpgradeFollowUp(upgCtx, action, applyAction(upgState, action), tune);
    expect(upgFollow).not.toBeNull();
    expect(upgFollow!.action.to).toBe('ts');
    expect(chooseWithLookahead(upgCtx, scoredActions(upgCtx, [action]), tune).value).toBe(upgFollow!.value);

    const richUpg = structuredClone(upgState);
    richUpg.players[0]!.resources.credits = 6;
    const richUpgCtx = evalCtx(richUpg, 0, tune);
    expect(enumerateActions(richUpg, 0).some((a) => a.type === 'upgrade')).toBe(true);
    expect(bestResourceUpgradeFollowUp(richUpgCtx, action, applyAction(richUpg, action), tune)).toBeNull();

    const techState = stateWithRebellion({ ore: 0, credits: 0, knowledge: 2, qic: 2 });
    expect(enumerateActions(techState, 0).some((a) => a.type === 'ship-action' && a.action === 'ship-tech-tile')).toBe(false);
    const offTechCtx = evalCtx(techState, 0, off);
    expect(bestShipGainTechFollowUp(offTechCtx, action, applyAction(techState, action), off)).toBeNull();
    const techCtx = evalCtx(techState, 0, tune);
    const techFollow = bestShipGainTechFollowUp(techCtx, action, applyAction(techState, action), tune);
    expect(techFollow).not.toBeNull();
    expect(techFollow!.action.action).toBe('ship-tech-tile');
    expect(techFollow!.state.pending === null || techFollow!.state.pending.kind !== 'gain-tech-tile').toBe(true);
    expect(techFollow!.state.players[0]!.resources.qic).toBe(0);
    expect(chooseWithLookahead(techCtx, scoredActions(techCtx, [action]), tune).value).toBe(techFollow!.value);

    const richTech = structuredClone(techState);
    richTech.players[0]!.resources.qic = 3;
    const richTechCtx = evalCtx(richTech, 0, tune);
    expect(enumerateActions(richTech, 0).some((a) => a.type === 'ship-action' && a.action === 'ship-tech-tile')).toBe(true);
    expect(bestShipGainTechFollowUp(richTechCtx, action, applyAction(richTech, action), tune)).toBeNull();

    expect(EVAL_OVERRIDES.lookahead?.shipGainFollowUpMult).toBe(1);
  });
});


describe('实验室与 TS 的真实执行顺序', () => {
  function stateWithUpgradeOrder(): { state: GameState; lab: Action; ts: Action } {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
      hex.federations = [];
    }
    const source = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    const target = mapNeighbors(state.map, source).find((hex) => state.map[hex]!.ship === undefined)!;
    for (const hex of [source, target]) state.map[hex]!.planet = 'terra';
    state.map[source]!.building = { type: 'ts', player: 0 };
    state.map[target]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    p.buildings.mine = 7;
    p.buildings.ts = 3;
    p.resources = { ore: 10, credits: 22, knowledge: 15, qic: 0 };
    return {
      state,
      lab: { type: 'upgrade', hex: source, to: 'lab', techTile: 'tech4', research: null },
      ts: { type: 'upgrade', hex: target, to: 'ts' },
    };
  }

  it('比较两种真实升级顺序，第二段不可支付或默认关闭时不生效', () => {
    const { state, lab, ts } = stateWithUpgradeOrder();
    const off = { lookahead: { alpha: 0, upgradeOrderMult: 0 } } as const;
    const plainCtx = evalCtx(state, 0, off);
    const plain = chooseWithLookahead(plainCtx, scoredActions(plainCtx, [lab]), off);
    expect(plain.value).toBeCloseTo(
      scoreAction(plainCtx, lab) + 1.2 * evaluateState(applyAction(state, lab), 0, off), 6,
    );

    const tune = { lookahead: { alpha: 0, upgradeOrderMult: 1 } } as const;
    for (const [first, target] of [[lab, 'ts'], [ts, 'lab']] as const) {
      const ctx = evalCtx(state, 0, tune);
      const follow = bestUpgradeOrderFollowUp(ctx, first, applyAction(state, first), tune);
      expect(follow).not.toBeNull();
      expect(follow!.action.to).toBe(target);
      const settled = applyAction(applyAction(state, first), { type: 'confirm-turn' });
      settled.currentPlayerIdx = 0;
      expect(follow!.state).toEqual(applyAction(settled, follow!.action));
      expect(follow!.value).toBeCloseTo(
        scoreAction(ctx, first) + scoreAction(evalCtx(settled, 0, tune), follow!.action) +
          1.2 * evaluateState(follow!.state, 0, tune), 6,
      );
      expect(chooseWithLookahead(ctx, scoredActions(ctx, [first]), tune).value).toBe(follow!.value);
    }

    const poor = structuredClone(state);
    poor.players[0]!.resources.ore = 4;
    for (const first of [lab, ts]) {
      const ctx = evalCtx(poor, 0, tune);
      expect(bestUpgradeOrderFollowUp(ctx, first, applyAction(poor, first), tune)).toBeNull();
    }
  });
});


describe('R1 建矿后续实验室的真实局面', () => {
  it('只替换仍可支付实验室的 R1 建矿终态，默认、R2 与不可支付时不变', () => {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    for (const hex of Object.values(state.map)) delete hex.building;
    const source = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    const target = mapNeighbors(state.map, source).find((hex) => state.map[hex]!.ship === undefined)!;
    state.map[source]!.planet = 'terra';
    state.map[target]!.planet = 'terra';
    state.map[source]!.building = { type: 'ts', player: 0 };
    const p = state.players[0]!;
    p.buildings.ts = 3;
    p.resources = { ore: 10, credits: 20, knowledge: 4, qic: 0 };
    const action: Action = { type: 'build-mine', hex: target };
    const off = { lookahead: { mineLabChain: false } } as const;
    const plainCtx = evalCtx(state, 0, off);
    const plain = chooseWithLookahead(plainCtx, scoredActions(plainCtx, [action]), off);
    const tune = { lookahead: { mineLabChain: true, alpha: 0 } } as const;
    const ctx = evalCtx(state, 0, tune);
    const continuations = upgradeContinuations(ctx, action, applyAction(state, action))
      .filter((continuation) => continuation.action.type === 'upgrade' && continuation.action.to === 'lab');
    expect(continuations.length).toBeGreaterThan(0);
    const continuationCtx = evalCtx(continuations[0]!.before, 0, tune);
    const bestLeaf = Math.max(...scoredActions(continuationCtx, continuations.map((continuation) => continuation.action))
      .slice(0, 2).map((candidate) => {
        const continuation = continuations.find((item) => item.action === candidate.action)!;
        return evaluateState(continuation.state, 0, tune);
      }));
    const result = chooseWithLookahead(ctx, scoredActions(ctx, [action]), tune);
    expect(result.value).toBeCloseTo(scoreAction(ctx, action) + 1.2 * bestLeaf, 6);
    expect(result.value).not.toBeCloseTo(plain.value, 6);
    state.round = 2;
    expect(chooseWithLookahead(evalCtx(state, 0, tune), scoredActions(evalCtx(state, 0, tune), [action]), tune).value)
      .toBeCloseTo(chooseWithLookahead(evalCtx(state, 0, off), scoredActions(evalCtx(state, 0, off), [action]), off).value, 6);
    state.round = 1;
    p.resources = { ore: 1, credits: 2, knowledge: 4, qic: 0 };
    expect(chooseWithLookahead(evalCtx(state, 0, tune), scoredActions(evalCtx(state, 0, tune), [action]), tune).value)
      .toBeCloseTo(chooseWithLookahead(evalCtx(state, 0, off), scoredActions(evalCtx(state, 0, off), [action]), off).value, 6);
  });
});


describe('连续两次真实建矿', () => {
  function stateWithMineTargets(): { state: GameState; action: Extract<Action, { type: 'build-mine' }> } {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
      hex.federations = [];
    }
    const source = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined)!;
    const targets = mapNeighbors(state.map, source).filter((hex) => state.map[hex]!.ship === undefined);
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    for (const target of targets) state.map[target]!.planet = 'terra';
    state.players[0]!.buildings.mine = 7;
    state.players[0]!.resources = { ore: 4, credits: 4, knowledge: 4, qic: 0 };
    return { state, action: { type: 'build-mine', hex: targets[0]! } };
  }

  it('使用两次实际结算后的完整叶值，第二矿费用不足或默认关闭时不生效', () => {
    const { state, action } = stateWithMineTargets();
    const off = { lookahead: { alpha: 0, mineFollowUpMult: 0 } } as const;
    const plainCtx = evalCtx(state, 0, off);
    const plain = chooseWithLookahead(plainCtx, scoredActions(plainCtx, [action]), off);
    expect(plain.value).toBeCloseTo(
      scoreAction(plainCtx, action) + 1.2 * evaluateState(applyAction(state, action), 0, off), 6,
    );

    const tune = { lookahead: { alpha: 0, mineFollowUpMult: 1 } } as const;
    const ctx = evalCtx(state, 0, tune);
    const applied = applyAction(state, action);
    const follow = bestMineFollowUp(ctx, action, applied, tune);
    expect(follow).not.toBeNull();
    const before = applyAction(applied, { type: 'confirm-turn' });
    before.currentPlayerIdx = 0;
    expect(follow!.state).toEqual(applyAction(before, follow!.action));
    expect(follow!.value).toBeCloseTo(
      scoreAction(ctx, action) + scoreAction(evalCtx(before, 0, tune), follow!.action) +
        1.2 * evaluateState(follow!.state, 0, tune), 6,
    );
    const result = chooseWithLookahead(ctx, scoredActions(ctx, [action]), tune);
    expect(result.value).toBe(follow!.value);

    const poor = structuredClone(state);
    poor.players[0]!.resources = { ore: 2, credits: 3, knowledge: 4, qic: 0 };
    const poorCtx = evalCtx(poor, 0, tune);
    const first = applyAction(poor, action);
    const poorBefore = applyAction(first, { type: 'confirm-turn' });
    poorBefore.currentPlayerIdx = 0;
    expect(enumerateActions(poorBefore, 0).some((a) => a.type === 'build-mine')).toBe(false);
    expect(bestMineFollowUp(poorCtx, action, first, tune)).toBeNull();
    expect(chooseWithLookahead(poorCtx, scoredActions(poorCtx, [action]), tune).value).toBeCloseTo(
      scoreAction(poorCtx, action) + 1.2 * evaluateState(first, 0, tune), 6,
    );
  });
});


describe('探索后的船上发展行动', () => {
  function stateWithTwilightUpgrade(): { state: GameState; action: Extract<Action, { type: 'explore-ship' }> } {
    const state = newGame({ playerCount: 4, seed: 11, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const ship = state.board.ships.find((candidate) => candidate.id === 'twilight')!;
    const nearby = mapNeighbors(state.map, ship.hex).find((hex) => state.map[hex]!.ship === undefined)!;
    state.map[nearby]!.building = { type: 'mine', player: 0 };
    const ts = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.ship === undefined && hex !== nearby)!;
    state.map[ts]!.building = { type: 'ts', player: 0 };
    const p = state.players[0]!;
    p.buildings.mine = 7;
    p.buildings.ts = 3;
    p.resources = { ore: 10, credits: 20, knowledge: 15, qic: 4 };
    p.power.bowl3 = 6;
    p.vp = 20;
    const action = enumerateActions(state, 0).find(
      (candidate): candidate is Extract<Action, { type: 'explore-ship' }> => candidate.type === 'explore-ship' && candidate.ship === 'twilight',
    )!;
    expect(action).toBeDefined();
    return { state, action };
  }

  it('真实结算新船实验室及科技载荷，资源不足或默认关闭时不生效', () => {
    const { state, action } = stateWithTwilightUpgrade();
    const off = { lookahead: { alpha: 0, exploreDevelopmentMult: 0 } } as const;
    const plainCtx = evalCtx(state, 0, off);
    const plain = chooseWithLookahead(plainCtx, scoredActions(plainCtx, [action]), off);
    expect(plain.value).toBeCloseTo(
      scoreAction(plainCtx, action) + 1.2 * evaluateState(applyAction(state, action), 0, off), 6,
    );

    const tune = { lookahead: { alpha: 0, exploreDevelopmentMult: 1 } } as const;
    const ctx = evalCtx(state, 0, tune);
    const applied = applyAction(state, action);
    const follow = bestShipDevelopmentFollowUp(ctx, action, applied, tune);
    expect(follow).not.toBeNull();
    expect(follow!.action.action).toBe('ship-upgrade-ts-lab');
    expect(follow!.action.payload?.techTile).toBeDefined();
    const before = applyAction(applied, { type: 'confirm-turn' });
    before.currentPlayerIdx = 0;
    expect(follow!.state).toEqual(applyAction(before, follow!.action));
    expect(follow!.value).toBeCloseTo(
      scoreAction(ctx, action) + scoreAction(evalCtx(before, 0, tune), follow!.action) +
        1.2 * evaluateState(follow!.state, 0, tune), 6,
    );
    expect(chooseWithLookahead(ctx, scoredActions(ctx, [action]), tune).value).toBe(follow!.value);

    const poor = structuredClone(state);
    poor.players[0]!.resources.ore = 1;
    const poorCtx = evalCtx(poor, 0, tune);
    const first = applyAction(poor, action);
    expect(bestShipDevelopmentFollowUp(poorCtx, action, first, tune)).toBeNull();
    expect(chooseWithLookahead(poorCtx, scoredActions(poorCtx, [action]), tune).value).toBeCloseTo(
      scoreAction(poorCtx, action) + 1.2 * evaluateState(first, 0, tune), 6,
    );
  });
});


describe('真实建筑电力扩张节奏', () => {
  it('按实际电力增量和剩余轮数加值，研究等非建设行动不受影响', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.resources = { ore: 10, credits: 15, knowledge: 8, qic: 1 };
    p.buildings.mine = 7;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    const tune = { lookahead: { actionPvTempo: 2 } } as const;
    const value = (action: Action, overrides: typeof tune | Record<string, never>): number => {
      const ctx = evalCtx(state, 0, overrides);
      return chooseWithLookahead(ctx, scoredActions(ctx, [action]), overrides).value;
    };
    const upgrade: Action = { type: 'upgrade', hex, to: 'ts' };
    expect(value(upgrade, tune) - value(upgrade, {})).toBeCloseTo(2 * Math.min(1, evalCtx(state, 0).roundsLeft / 5), 6);
    const research: Action = { type: 'research', track: 'terra' };
    expect(value(research, tune) - value(research, {})).toBeCloseTo(0, 6);
  });
});


describe('本族 PI 兑换建设桥', () => {
  function hadschBridgeState(): GameState {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.faction = 'hadsch-hallas';
    p.buildings.pi = 0;
    p.buildings.mine = 7;
    p.resources = { ore: 0, credits: 12, knowledge: 0, qic: 1 };
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    return state;
  }

  const tune = {
    selfSearch: { enabled: false },
    lookahead: { alpha: 0, resourceBridge: { factionPiOnly: true } },
    upgrade: { tsBonus: 1000 },
  } as const;

  it('只用本族 PI 兑换连续补两矿并升级，不用通用 QIC 兑换', () => {
    const state = hadschBridgeState();
    const legal = enumerateActions(state, 0);
    expect(legal.some((a) => a.type === 'upgrade' && a.to === 'ts')).toBe(false);
    const first = chooseWithLookahead(evalCtx(state, 0, tune), scoredActions(evalCtx(state, 0, tune), legal), tune);
    expect(first.action).toEqual({ type: 'free-conversion', conversion: 'hadsch-c3-o' });
    const secondState = applyAction(state, first.action);
    const second = chooseWithLookahead(
      evalCtx(secondState, 0, tune),
      scoredActions(evalCtx(secondState, 0, tune), enumerateActions(secondState, 0)),
      tune,
    );
    expect(second.action).toEqual(first.action);
    const thirdState = applyAction(secondState, second.action);
    const third = chooseWithLookahead(
      evalCtx(thirdState, 0, tune),
      scoredActions(evalCtx(thirdState, 0, tune), enumerateActions(thirdState, 0)),
      tune,
    );
    expect(third.action.type).toBe('upgrade');
    expect(third.action.type === 'upgrade' && third.action.to).toBe('ts');
  });

  it('默认关闭，且不给其他种族或普通兑换开放负分桥接', () => {
    const state = hadschBridgeState();
    const off = {
      ...tune,
      lookahead: { ...tune.lookahead, resourceBridge: { factionPiOnly: false } },
    } as const;
    expect(chooseWithLookahead(
      evalCtx(state, 0, off), scoredActions(evalCtx(state, 0, off), enumerateActions(state, 0)), off,
    ).action.type).not.toBe('free-conversion');
    state.players[0]!.faction = 'terrans';
    expect(chooseWithLookahead(
      evalCtx(state, 0, tune), scoredActions(evalCtx(state, 0, tune), enumerateActions(state, 0)), tune,
    ).action.type).not.toBe('free-conversion');
  });
});


describe('矿石换魔力豆组联邦', () => {
  function bridgeState(): { state: GameState; satellite: HexKey } {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 4) {
      path.push(mapNeighbors(state.map, path[path.length - 1]!).find((hex) => !path.includes(hex))!);
    }
    state.map[path[0]!]!.planet = 'terra';
    state.map[path[0]!]!.building = { type: 'ts', player: 0 };
    state.map[path[1]!]!.planet = 'empty';
    state.map[path[2]!]!.planet = 'terra';
    state.map[path[2]!]!.building = { type: 'ts', player: 0 };
    state.map[path[3]!]!.planet = 'terra';
    state.map[path[3]!]!.building = { type: 'pi', player: 0 };
    const p = state.players[0]!;
    p.buildings.ts = 2;
    p.buildings.pi = 0;
    p.resources = { ore: 1, credits: 10, knowledge: 0, qic: 0 };
    p.booster = null;
    state.board.boosters = [];
    p.power = { ...p.power, bowl1: 0, bowl2: 0, bowl3: 0, brainstone: 'none' };
    return { state, satellite: path[1]! };
  }

  const tune = { lookahead: { alpha: 0, resourceBridge: { enabled: true, federationOnly: true } } } as const;
  function choose(state: GameState, overrides: Parameters<typeof evalCtx>[2]): Action {
    const ctx = evalCtx(state, 0, overrides);
    return chooseWithLookahead(ctx, scoredActions(ctx, enumerateActions(state, 0)), overrides).action;
  }

  it('缺一颗豆时用 1 矿解锁联邦，其他情况不浪费矿石', () => {
    const { state } = bridgeState();
    expect(enumerateActions(state, 0).some((a) => a.type === 'form-federation')).toBe(false);
    const converted = applyAction(state, { type: 'free-conversion', conversion: 'o-t' });
    expect(enumerateActions(converted, 0).some((a) => a.type === 'form-federation')).toBe(true);
    const action = choose(state, tune);
    expect(action).toEqual({ type: 'free-conversion', conversion: 'o-t' });
    expect(enumerateActions(applyAction(state, action), 0).some((a) => a.type === 'form-federation')).toBe(true);
    const off = { lookahead: { ...tune.lookahead, resourceBridge: { enabled: false, federationOnly: true } } } as const;
    expect(choose(state, off).type).not.toBe('free-conversion');
    const affordable = structuredClone(state);
    affordable.players[0]!.power.bowl1 = 1;
    expect(choose(affordable, tune).type).not.toBe('free-conversion');
    const noShape = structuredClone(state);
    const pi = (Object.keys(noShape.map) as HexKey[]).find((hex) => noShape.map[hex]!.building?.type === 'pi')!;
    noShape.map[pi]!.building!.type = 'mine';
    expect(choose(noShape, tune).type).not.toBe('free-conversion');
  });
});


describe('兑换后立即使用资源', () => {
  it('差 1 矿时先兑换再升 PI，关闭桥接则不会兑换', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.resources = { ore: 3, credits: 10, knowledge: 0, qic: 1 };
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    p.buildings.ts = 3;
    const legal = enumerateActions(state, 0);
    expect(legal.some((a) => a.type === 'upgrade' && a.to === 'pi')).toBe(false);
    const tune = {
      selfSearch: { enabled: false },
      lookahead: { alpha: 0, resourceBridge: { enabled: true } },
      upgrade: { piUnlock: 1000 },
    } as const;
    const ctx = evalCtx(state, 0, tune);
    const first = chooseWithLookahead(ctx, scoredActions(ctx, legal), tune);
    expect(first.action).toEqual({ type: 'free-conversion', conversion: 'q-o' });
    const next = applyAction(state, first.action);
    const nextCtx = evalCtx(next, 0, tune);
    const second = chooseWithLookahead(nextCtx, scoredActions(nextCtx, enumerateActions(next, 0)), tune);
    expect(second.action.type).toBe('upgrade');
    expect(second.action.type === 'upgrade' && second.action.to).toBe('pi');
    const off = { ...tune, lookahead: { ...tune.lookahead, resourceBridge: { enabled: false } } };
    expect(chooseWithLookahead(evalCtx(state, 0, off), scoredActions(evalCtx(state, 0, off), legal), off).action.type).not.toBe('free-conversion');
    state.round = 4;
    const early = { ...tune, lookahead: { ...tune.lookahead, resourceBridge: { enabled: true, maxRound: 3 } } };
    const earlyCtx = evalCtx(state, 0, early);
    expect(chooseWithLookahead(earlyCtx, scoredActions(earlyCtx, enumerateActions(state, 0)), early).action.type).not.toBe('free-conversion');
  });

  it('高级片出口缺矿时可窄兑换，但不给普通升级放开负兑换', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.resources = { ore: 2, credits: 5, knowledge: 0, qic: 1 };
    p.research.terra = 4;
    p.techTiles = ['tech4'];
    p.federationTokens = [{ id: 'fed5', flipped: false }];
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[0] = 'advtech13';
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    p.buildings.ts = 3;
    const tune = {
      selfSearch: { enabled: false },
      lookahead: { alpha: 0, resourceBridge: { enabled: true, advancedOnly: true } },
      tech: { advPremium: 1000 },
    } as const;
    const ctx = evalCtx(state, 0, tune);
    const legal = enumerateActions(state, 0);
    expect(legal.some((a) => a.type === 'upgrade' && a.advTechTile !== undefined)).toBe(false);
    const first = chooseWithLookahead(ctx, scoredActions(ctx, legal), tune);
    expect(first.action).toEqual({ type: 'free-conversion', conversion: 'q-o' });
    const next = applyAction(state, first.action);
    const nextCtx = evalCtx(next, 0, tune);
    const second = chooseWithLookahead(nextCtx, scoredActions(nextCtx, enumerateActions(next, 0)), tune);
    expect(second.action.type).toBe('upgrade');
    expect(second.action.type === 'upgrade' && second.action.advTechTile).toBe('advtech13');

    const noAdvanced = structuredClone(state);
    noAdvanced.board.advTechTiles.fill(null);
    const ordinary = {
      ...tune,
      tech: { advPremium: 8 },
      upgrade: { piUnlock: 1000 },
    } as const;
    const ordinaryCtx = evalCtx(noAdvanced, 0, ordinary);
    expect(chooseWithLookahead(ordinaryCtx, scoredActions(ordinaryCtx, enumerateActions(noAdvanced, 0)), ordinary).action.type).not.toBe('free-conversion');
  });

  it('高级片资格齐备时可用免费兑换补足飞船拿板 QIC', () => {
    const state = newGame({ playerCount: 4, seed: 1, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.shuttles = [{ ship: 'rebellion', slot: 0 }];
    p.exploredShips = ['rebellion'];
    p.resources = { ore: 0, credits: 5, knowledge: 0, qic: 2 };
    p.power.bowl3 = 4;
    p.research.sci = 4;
    p.techTiles = ['tech4'];
    p.federationTokens = [{ id: 'fed5', flipped: false }];
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[5] = 'advtech13';
    const tune = {
      selfSearch: { enabled: false },
      lookahead: { alpha: 0, resourceBridge: { enabled: true, advancedOnly: true } },
      tech: { advPremium: 1000 },
      resources: { spendPower: 1.8 },
    } as const;
    const ctx = evalCtx(state, 0, tune);
    const legal = enumerateActions(state, 0);
    expect(legal.some((a) => a.type === 'ship-action' && a.payload?.advTechTile !== undefined)).toBe(false);
    const converted = applyAction(state, { type: 'free-conversion', conversion: 'pw4-q' });
    expect(enumerateActions(converted, 0).some((a) => a.type === 'ship-action' && a.payload?.advTechTile !== undefined)).toBe(true);
    const first = chooseWithLookahead(ctx, scoredActions(ctx, legal), tune);
    expect(first.action).toEqual({ type: 'free-conversion', conversion: 'pw4-q' });
    const next = applyAction(state, first.action);
    const nextCtx = evalCtx(next, 0, tune);
    const second = chooseWithLookahead(nextCtx, scoredActions(nextCtx, enumerateActions(next, 0)), tune);
    expect(second.action.type).toBe('ship-action');
    expect(second.action.type === 'ship-action' && second.action.payload?.advTechTile).toBe('advtech13');
  });

  it('研究本来就合法时不为爬轨倾倒魔力', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.resources = { ore: 3, credits: 10, knowledge: 4, qic: 1 };
    p.power.bowl3 = 4;
    const tune = { selfSearch: { enabled: false }, lookahead: { alpha: 0, resourceBridge: { enabled: true } } } as const;
    const ctx = evalCtx(state, 0, tune);
    const legal = enumerateActions(state, 0);
    expect(legal.some((a) => a.type === 'research')).toBe(true);
    const chosen = chooseWithLookahead(ctx, scoredActions(ctx, legal), tune);
    expect(chosen.action).not.toEqual({ type: 'free-conversion', conversion: 'pw4-k' });
  });

  it('没有新增更优主行动时不做负分兑换', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    state.players[0]!.resources = { ore: 3, credits: 10, knowledge: 0, qic: 1 };
    const tune = {
      selfSearch: { enabled: false },
      lookahead: { alpha: 0, resourceBridge: { enabled: true } },
    } as const;
    const off = { ...tune, lookahead: { ...tune.lookahead, resourceBridge: { enabled: false } } };
    const onCtx = evalCtx(state, 0, tune);
    const offCtx = evalCtx(state, 0, off);
    const legal = enumerateActions(state, 0);
    const on = chooseWithLookahead(onCtx, scoredActions(onCtx, legal), tune);
    const baseline = chooseWithLookahead(offCtx, scoredActions(offCtx, legal), off);
    expect(on.action).toEqual(baseline.action);
  });
  it('同种免费兑换可连续组合解锁学院，并在后续决策继续执行', () => {
    let state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.resources = { ore: 3, credits: 12, knowledge: 0, qic: 3 };
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'lab', player: 0 };
    p.buildings.lab = 2;
    expect(enumerateActions(state, 0).some((a) => a.type === 'upgrade' && a.to === 'ac1')).toBe(false);
    const tune = {
      selfSearch: { enabled: false },
      lookahead: { alpha: 0, resourceBridge: { enabled: true, scope: 'academy', maxConversions: 3 } },
      upgrade: { academyBonus: 1000 },
    } as const;
    const one = {
      ...tune,
      lookahead: { ...tune.lookahead, resourceBridge: { enabled: true, scope: 'academy', maxConversions: 1 } },
    } as const;
    const oneCtx = evalCtx(state, 0, one);
    expect(chooseWithLookahead(oneCtx, scoredActions(oneCtx, enumerateActions(state, 0)), one).action)
      .not.toEqual({ type: 'free-conversion', conversion: 'q-o' });
    for (let step = 0; step < 3; step++) {
      const ctx = evalCtx(state, 0, tune);
      const chosen = chooseWithLookahead(ctx, scoredActions(ctx, enumerateActions(state, 0)), tune);
      expect(chosen.action).toEqual({ type: 'free-conversion', conversion: 'q-o' });
      state = applyAction(state, chosen.action);
    }
    const ctx = evalCtx(state, 0, tune);
    const chosen = chooseWithLookahead(ctx, scoredActions(ctx, enumerateActions(state, 0)), tune);
    expect(chosen.action.type).toBe('upgrade');
    expect(chosen.action.type === 'upgrade' && chosen.action.to).toBe('ac1');
  });
  it('academy 桥接不为普通建矿解锁消耗资源', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    state.players[0]!.resources = { ore: 0, credits: 10, knowledge: 0, qic: 1 };
    const tune = {
      selfSearch: { enabled: false },
      lookahead: { alpha: 0, resourceBridge: { enabled: true, scope: 'academy', maxConversions: 3 } },
      mine: { base: 1000 },
    } as const;
    const ctx = evalCtx(state, 0, tune);
    const chosen = chooseWithLookahead(ctx, scoredActions(ctx, enumerateActions(state, 0)), tune);
    expect(chosen.action).not.toEqual({ type: 'free-conversion', conversion: 'q-o' });
  });
});


describe('浅层规划的轮次窗口', () => {
  it('只在窗口内的正式主行动搜索，窗口外退回快速静态估价', async () => {
    const plugin = createEvalPlugin({
      meta: { name: 'early-plan-test', version: '1', description: 'test' },
      overrides: {
        lookahead: { enabled: false },
        selfSearch: { enabled: true, depth: 1, nodeBudget: 1, caps: [1], maxRound: 3 },
      },
    });
    const agent = plugin.create({ seat: 0 });
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 3;
    await agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) });
    expect(agent.explain?.()).toContain('自我深搜');
    state.round = 4;
    await agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) });
    expect(agent.explain?.()).toContain('静态 Top-1');
  });

  it('only 模式只搜索 setup，正式行动回退快速估价', async () => {
    const plugin = createEvalPlugin({
      meta: { name: 'setup-plan-test', version: '1', description: 'test' },
      overrides: {
        lookahead: { enabled: false },
        selfSearch: { enabled: true, depth: 1, nodeBudget: 1, caps: [1], maxRound: 3, setupMode: 'only' },
      },
    });
    const agent = plugin.create({ seat: 0 });
    const state = lfState();
    await agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) });
    expect(agent.explain?.()).toContain('自我深搜');
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    await agent.decide({ state, seat: 0, legal: enumerateActions(state, 0) });
    expect(agent.explain?.()).toContain('静态 Top-1');
  });
});


describe('自我深搜对手模型', () => {
  it('guided 由估价选择对手行动并确认回合，再回到己方下一决策点', () => {
    const state = newGame({
      playerCount: 4,
      seed: 11,
      factions: ['terrans', 'xenos', 'bescods', 'geodens'],
      lostFleet: true,
    });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 1;
    state.round = 2;
    const guided = fastForwardToMe(state, 0, { pass: { tempoPenaltyPerRound: 1000 } }, 'guided');
    const passing = fastForwardToMe(state, 0, undefined, 'pass');
    expect(guided).not.toBeNull();
    expect(guided!.currentPlayerIdx).toBe(0);
    expect(guided!.turnHold).toBeNull();
    expect(guided!.passedPlayers.length).toBeLessThan(3);
    expect(passing?.currentPlayerIdx).toBe(0);
    expect(passing?.passedPlayers).toEqual([1, 2, 3]);
    expect(guided!.passedPlayers).not.toEqual(passing!.passedPlayers);
  });
});


describe('特殊联邦电力', () => {
  it('Lost Planet 与空间站都计入相邻分量', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      delete hex.additionalMine;
      delete hex.satelliteOf;
      hex.planet = 'empty';
    }
    const hA = (Object.keys(state.map) as HexKey[])[0]!;
    const hB = mapNeighbors(state.map, hA)[0]!;
    state.map[hA]!.building = { type: 'pi', player: 0 };
    state.map[hB]!.planet = 'lost';
    state.map[hB]!.satelliteOf = 0;
    const lost = ownComponents(state, 0);
    expect(lost.compOf.has(hB)).toBe(true);
    expect(lost.pvs[lost.compOf.get(hA)!]).toBe(4);
    const spState = structuredClone(state);
    spState.map[hB]!.planet = 'empty';
    delete spState.map[hB]!.satelliteOf;
    spState.map[hB]!.building = { type: 'sp', player: 0 };
    const sp = ownComponents(spState, 0);
    expect(sp.pvs[sp.compOf.get(hA)!]).toBe(4);
  });

  it('距离两格的 Lost Planet 计入新桥接组电力', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      delete hex.additionalMine;
      delete hex.satelliteOf;
      hex.planet = 'empty';
    }
    const lost = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[lost]!.planet = 'lost';
    state.map[lost]!.satelliteOf = 0;
    const target = (Object.keys(state.map) as HexKey[]).find((h) =>
      h !== lost && !mapNeighbors(state.map, lost).includes(h) && hexesWithin(state.map, h, 2).includes(lost)
    )!;
    state.map[target]!.planet = 'terra';
    expect(federationPlacementValue(evalCtx(state, 0), target)).toBeCloseTo((2 / 7) ** 2 * 40, 6);
  });

  it('未直接相邻的低电力组扣除真实桥接成本并保留新组底价', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
      hex.federations = [];
    }
    const keys = Object.keys(state.map) as HexKey[];
    const source = keys[0]!;
    const target = keys.find((h) => h !== source && !mapNeighbors(state.map, source).includes(h) && hexesWithin(state.map, h, 2).includes(source))!;
    const bridge = mapNeighbors(state.map, source).find((h) => mapNeighbors(state.map, target).includes(h))!;
    state.map[source]!.building = { type: 'pi', player: 0 };
    expect(federationSatelliteDistance(state, 0, [target], [source])).toBe(1);
    expect(state.map[bridge]!.planet).toBe('empty');
    const before = federationPlacementValue(evalCtx(state, 0, {}), target);
    expect(before).toBeCloseTo((4 / 7) ** 2 * 40, 6);
    expect(federationPlacementValue(evalCtx(state, 0, { mine: { bridgeCostRate: 1 } }), target)).toBeCloseTo(
      Math.max((1 / 7) ** 2 * 40, (4 / 7) ** 2 * 40 - 4), 6,
    );
  });
});


describe('起始建筑到舰队的补程费', () => {
  it.each([
    { playerCount: 4 as const, first: 4 / 3, second: 1 / 3 },
    { playerCount: 2 as const, first: 1 / 2, second: 0 },
  ])('$playerCount 人局从所有已有建筑计算距离，并按穿梭机数量取最近的船', ({ playerCount, first, second }) => {
    let state = newGame({
      playerCount, seed: 7, lostFleet: true,
      factions: playerCount === 2 ? ['terrans', 'xenos'] : ['terrans', 'xenos', 'firaks', 'geodens'],
    });
    const sites: HexKey[] = ['1,0', '3,0', '7,0', '11,0'];
    state.map = {
      '0,0': { planet: 'terra', sector: '1', deepSpace: false, federations: [] },
      '6,0': { planet: 'terra', sector: '2', deepSpace: false, federations: [] },
    };
    for (const [index, ship] of state.board.ships.entries()) {
      ship.hex = sites[index]!;
      state.map[ship.hex] = { planet: 'empty', sector: 'interspace', deepSpace: false, federations: [], ship: ship.id };
    }
    const action: Action = { type: 'place-initial-mine', hex: '0,0' };
    const checkFee = (expected: number) => {
      const off = evalCtx(state, 0, { setup: { fleetRangeCost: false } });
      const on = evalCtx(state, 0, { setup: { fleetRangeCost: true } });
      expect(scoreAction(on, action) - scoreAction(off, action)).toBeCloseTo(-expected * on.cfg.resources.qic);
    };
    checkFee(first);
    state = structuredClone(state);
    state.map['6,0']!.building = { player: 0, type: 'mine' };
    checkFee(second);
  });
});

describe('开局区域联邦潜力', () => {
  it('优先可直接连接的两个殖民目标，不奖励卫星不可达的远星', () => {
    const state = lfState(11);
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
      hex.deepSpace = false;
    }
    const start = (Object.keys(state.map) as HexKey[])[0]!;
    const near = mapNeighbors(state.map, start).slice(0, 2);
    const far = (Object.keys(state.map) as HexKey[]).find((h) => !hexesWithin(state.map, start, 3).includes(h))!;
    for (const h of [start, ...near, far]) state.map[h]!.planet = 'terra';
    const base = evalCtx(state, 0, {});
    const tuned = evalCtx(state, 0, { setup: { regionCluster: 1 } });
    const action = (hex: HexKey): Action => ({ type: 'place-initial-mine', hex });
    expect(scoreAction(tuned, action(start)) - scoreAction(base, action(start))).toBe(4);
    expect(scoreAction(tuned, action(far)) - scoreAction(base, action(far))).toBe(0);
    expect(scoreAction(tuned, action(start))).toBeGreaterThan(scoreAction(tuned, action(far)));
  });
});


describe('Xenos 联邦门槛', () => {
  it('PI 后按 6 电完成联邦并用于后续规划', () => {
    const state = newGame({ playerCount: 4, seed: 101, factions: ['xenos', 'terrans', 'bescods', 'geodens'], lostFleet: true });
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 3) {
      const previous = path[path.length - 1]!;
      const next = mapNeighbors(state.map, previous).find((h) => !path.includes(h))!;
      path.push(next);
    }
    state.map[path[0]!]!.building = { type: 'ts', player: 0 };
    state.map[path[1]!]!.building = { type: 'pi', player: 0 };
    state.players[0]!.buildings.pi = 0;
    expect(fedComponentValue(6, 40, 6)).toBe(40);
    expect(federationPlacementValue(evalCtx(state, 0, {}), path[2]!)).toBe(40);
    const next = structuredClone(state);
    next.map[path[2]!]!.building = { type: 'mine', player: 0 };
    expect(enumerateFederationShapes(next, 0).some((shape) => shape.satellites.length === 0)).toBe(true);
    const comps = ownComponents(next, 0);
    expect(comps.pvs).toEqual([6]);
    const plan = federationPlans(evalCtx(next, 0, {}), comps.compOf, comps.pvs)[0];
    expect(plan?.value).toBe(20);
  });

  it('6 电后继续升级也按 PI 门槛扣分，未建 PI 时仍按 7 电', () => {
    const state = newGame({ playerCount: 4, seed: 101, factions: ['xenos', 'terrans', 'bescods', 'geodens'], lostFleet: true });
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const path: HexKey[] = [(Object.keys(state.map) as HexKey[])[0]!];
    while (path.length < 4) {
      const previous = path[path.length - 1]!;
      const next = mapNeighbors(state.map, previous).find((h) => !path.includes(h))!;
      path.push(next);
    }
    state.map[path[0]!]!.building = { type: 'ts', player: 0 };
    state.map[path[1]!]!.building = { type: 'ts', player: 0 };
    state.map[path[2]!]!.building = { type: 'mine', player: 0 };
    state.map[path[3]!]!.building = { type: 'mine', player: 0 };
    state.players[0]!.buildings.pi = 0;
    state.players[0]!.buildings.ts = 2;
    const withoutPi = structuredClone(state);
    withoutPi.players[0]!.buildings.pi = 1;
    const action: Action = { type: 'upgrade', hex: path[3]!, to: 'ts' };
    const tune = { mine: { clusterPv: 0 }, upgrade: { pvGain: 0 } } as const;
    expect(scoreAction(evalCtx(state, 0, tune), action) - scoreAction(evalCtx(withoutPi, 0, tune), action)).toBeCloseTo(-2, 6);
  });
});


describe('首联邦卫星成本', () => {
  it('只调整首个普通联邦的卫星成本，不影响后续联邦和 Gleens 私有联邦', () => {
    const state = lfState();
    const hexes = Object.keys(state.map) as HexKey[];
    const action: Action = {
      type: 'form-federation', hexes: hexes.slice(0, 2), satellites: hexes.slice(2, 5), token: 'fed5',
    };
    const tune = { federation: { firstSatelliteCost: 3 } } as const;
    expect(scoreAction(evalCtx(state, 0), action) - scoreAction(evalCtx(state, 0, tune), action)).toBeCloseTo(9, 6);
    state.players[0]!.federationTokens = [{ id: 'fed4', flipped: false }];
    expect(scoreAction(evalCtx(state, 0), action)).toBeCloseTo(scoreAction(evalCtx(state, 0, tune), action), 6);
    state.players[0]!.federationTokens = [];
    const gleens: Action = { ...action, token: 'gleens' };
    expect(scoreAction(evalCtx(state, 0), gleens)).toBeCloseTo(scoreAction(evalCtx(state, 0, tune), gleens), 6);
    const discount = { federation: { firstSatelliteCost: -2 } } as const;
    expect(scoreAction(evalCtx(state, 0, discount), action) - scoreAction(evalCtx(state, 0), action)).toBeCloseTo(6, 6);
  });
});


describe('高级片拿板出口', () => {
  it('区分无出口、有建筑但缺资源、当前可升级三种状态', () => {
    const state = lfState();
    const p = state.players[0]!;
    for (const hex of Object.values(state.map)) delete hex.building;
    expect(techOutletReadiness(evalCtx(state, 0))).toBeCloseTo(0.3, 6);
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    p.resources = { ore: 2, credits: 4, knowledge: 0, qic: 0 };
    expect(techOutletReadiness(evalCtx(state, 0))).toBeCloseTo(0.65, 6);
    p.resources = { ore: 3, credits: 5, knowledge: 0, qic: 0 };
    expect(techOutletReadiness(evalCtx(state, 0))).toBe(1);
  });

  it('飞船拿板行动与基础局 QIC 行动也算出口', () => {
    const state = lfState();
    const p = state.players[0]!;
    for (const hex of Object.values(state.map)) delete hex.building;
    p.exploredShips = ['rebellion'];
    p.resources.qic = 3;
    expect(techOutletReadiness(evalCtx(state, 0))).toBe(1);
    state.board.shipActionsUsed.push('rebellion:ship-tech-tile');
    expect(techOutletReadiness(evalCtx(state, 0))).toBeCloseTo(0.3, 6);
    state.config.lostFleet = false;
    p.resources.qic = 4;
    expect(techOutletReadiness(evalCtx(state, 0))).toBe(1);
  });

  it('Twilight 免费实验室也是真实高级片出口', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    const p = state.players[0]!;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    p.buildings.ts = 3;
    p.resources = { ore: 2, credits: 0, knowledge: 0, qic: 0 };
    p.power.bowl3 = 3;
    p.shuttles = [{ ship: 'twilight', slot: 0 }];
    p.exploredShips = ['twilight'];
    expect(techOutletReadiness(evalCtx(state, 0))).toBe(1);
    expect(enumerateActions(state, 0).some(
      (a) => a.type === 'ship-action' && a.action === 'ship-upgrade-ts-lab' && a.payload?.techTile != null,
    )).toBe(true);
    state.board.shipActionsUsed.push('twilight:ship-upgrade-ts-lab');
    expect(techOutletReadiness(evalCtx(state, 0))).toBeCloseTo(0.65, 6);
    state.board.shipActionsUsed = [];
    p.power.bowl3 = 2;
    expect(techOutletReadiness(evalCtx(state, 0))).toBeCloseTo(0.65, 6);
  });

  it('Twilight 免费实验室后按真实科技响应评价 AC1 出口', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const p = state.players[0]!;
    p.buildings.ts = 3;
    p.resources = { ore: 8, credits: 10, knowledge: 0, qic: 0 };
    p.power = { ...p.power, bowl1: 0, bowl2: 0, bowl3: 3 };
    p.shuttles = [{ ship: 'twilight', slot: 0 }];
    state.board.techTiles = { tech4: 2 };
    const previousTile = state.board.techTilePositions.eco;
    const oldPosition = (Object.keys(state.board.techTilePositions) as (keyof typeof state.board.techTilePositions)[])
      .find((position) => state.board.techTilePositions[position] === 'tech4');
    if (oldPosition !== undefined) state.board.techTilePositions[oldPosition] = previousTile;
    state.board.techTilePositions.eco = 'tech4';
    state.board.advTechTiles.fill(null);
    for (const ship of state.board.ships) ship.techTiles = [];
    const action: Action = {
      type: 'ship-action', ship: 'twilight', action: 'ship-upgrade-ts-lab',
      payload: { hex, techTile: 'tech4', track: 'eco' },
    };
    const baseline = scoreAction(evalCtx(state, 0), action);
    expect(scoreAction(evalCtx(state, 0, { ship: { academyFollowUpMult: 1 } }), action)).toBeGreaterThan(baseline);
    expect(enumerateActions(state, 0)).toContainEqual(action);
    const next = applyAction(state, action);
    expect(next.pending).toBeNull();
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    expect(next.players[0]!.resources.ore).toBe(6);
    expect(enumerateActions(next, 0).some((a) => a.type === 'upgrade' && a.to === 'ac1')).toBe(true);
    p.resources.ore = 7;
    expect(scoreAction(evalCtx(state, 0, { ship: { academyFollowUpMult: 1 } }), action)).toBe(scoreAction(evalCtx(state, 0), action));
  });

  it('出口准备度按实际升级资源覆盖率递增', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const p = state.players[0]!;
    p.resources = { ore: 2, credits: 20, knowledge: 0, qic: 0 };
    p.power.bowl3 = 0;
    expect(techOutletReadiness(evalCtx(state, 0))).toBeCloseTo(0.65, 6);
    expect(techOutletReadiness(evalCtx(state, 0, { tech: { outletDiscount: 0.25 } }))).toBeCloseTo(5 / 6, 6);
    p.resources.ore = 0;
    expect(techOutletReadiness(evalCtx(state, 0, { tech: { outletDiscount: 0.25 } }))).toBeCloseTo(0.65, 6);
  });

  it('贸易站只在高级片资格齐备且缺出口时获得准备价值', () => {
    const state = lfState();
    const p = state.players[0]!;
    for (const hex of Object.values(state.map)) delete hex.building;
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[0] = 'advtech13';
    p.research.terra = 4;
    p.techTiles = ['tech4'];
    p.federationTokens = [{ id: 'fed5', flipped: false }];
    const ctx = evalCtx(state, 0, { tech: { outletWeight: 1 } });
    expect(advancedOutletPreparationValue(ctx, 'ts')).toBeGreaterThan(0);
    expect(advancedOutletPreparationValue(ctx, 'lab')).toBe(0);
    expect(advancedOutletPreparationValue(evalCtx(state, 0), 'ts')).toBe(0);
    p.resources = { ore: 3, credits: 5, knowledge: 0, qic: 0 };
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    expect(advancedOutletPreparationValue(evalCtx(state, 0, { tech: { outletWeight: 1 } }), 'ts')).toBe(0);
  });
});


describe('R3 前 L4 目标', () => {
  it('earlyL4Bonus 只在 R1–R3 到达 L4 时生效', () => {
    const state = lfState();
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[0] = 'advtech4';
    state.players[0]!.research.terra = 3;
    state.round = 3;
    const early = researchLevelValue(evalCtx(state, 0, { research: { earlyL4Bonus: 15, synergy: { round: 0 } } }), 'terra', 4);
    state.round = 4;
    const late = researchLevelValue(evalCtx(state, 0, { research: { earlyL4Bonus: 15, synergy: { round: 0 } } }), 'terra', 4);
    expect(early - late).toBeCloseTo(15, 6);
  });

  it('同一行动取得首张标准片时可计入高级片覆盖资格，默认不改变旧口径', () => {
    const state = lfState();
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[5] = 'advtech13';
    const p = state.players[0]!;
    p.research.sci = 3;
    p.techTiles = [];
    p.federationTokens = [{ id: 'fed5', flipped: false }];
    const ctx = evalCtx(state, 0);
    const baseline = researchLevelValue(ctx, 'sci', 4);
    const expected = advTechTileValue(ctx, 'advtech13') * ctx.cfg.tech.unlockMult *
      advancedTrackFit(ctx, 'advtech13', 'sci') * 0.3;
    expect(researchLevelValue(ctx, 'sci', 4, true) - baseline).toBeCloseTo(expected, 6);
    expect(researchLevelValue(evalCtx(state, 0, { tech: { acquiredCover: true } }), 'sci', 4)).toBe(baseline);
    p.techTiles = ['tech4'];
    expect(researchLevelValue(ctx, 'sci', 4, true)).toBe(researchLevelValue(ctx, 'sci', 4));
  });
});


describe('前三轮科技片目标', () => {
  it('标准片和高级片只在实际拿片时获得 R1–R3 目标分', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    const tune = { tech: { earlyTileBonus: 7, earlyAdvancedBonus: 11 } } as const;
    const standard: Action = { type: 'upgrade', hex, to: 'lab', techTile: 'tech4', research: null };
    const advanced: Action = {
      type: 'upgrade', hex, to: 'lab', advTechTile: 'advtech4', coverTechTile: 'tech4',
      flipToken: 'fed2', research: null,
    };
    state.round = 3;
    const standardBonus = scoreAction(evalCtx(state, 0, tune), standard) -
      scoreAction(evalCtx(state, 0, {}), standard);
    const advancedBonus = scoreAction(evalCtx(state, 0, tune), advanced) -
      scoreAction(evalCtx(state, 0, {}), advanced);
    expect(standardBonus).toBeCloseTo(7, 6);
    expect(advancedBonus).toBeCloseTo(11, 6);
    state.round = 4;
    expect(scoreAction(evalCtx(state, 0, tune), standard)).toBeCloseTo(scoreAction(evalCtx(state, 0, {}), standard), 6);
    expect(scoreAction(evalCtx(state, 0, tune), advanced)).toBeCloseTo(scoreAction(evalCtx(state, 0, {}), advanced), 6);
  });

  it('Itars 换片走同一候选级科技目标分', () => {
    const state = lfState();
    state.round = 2;
    const action: Action = { type: 'itars-gaia-tech', techTile: 'tech4' };
    const score = scoreAction(evalCtx(state, 0, { tech: { earlyTileBonus: 7 } }), action);
    expect(scoreAction(evalCtx(state, 0), action)).toBeCloseTo(score - 7, 6);
  });
});


describe('Itars 盖亚存量换科技', () => {
  it('建 PI 或烧脑凑够 4 个时评价实际科技入口，存量不足则不变', () => {
    const state = lfState();
    state.players[0]!.faction = 'itars';
    state.players[0]!.buildings.pi = 1;
    state.players[0]!.power.gaia = 4;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const action: Action = { type: 'upgrade', hex, to: 'pi' };
    const enabled = evalCtx(state, 0, { upgrade: { itarsGaiaTechMult: 1 } });
    const disabled = evalCtx(state, 0, {});
    expect(scoreAction(enabled, action)).toBeGreaterThan(scoreAction(disabled, action));
    state.players[0]!.buildings.pi = 0;
    state.players[0]!.power.bowl1 = 0;
    state.players[0]!.power.bowl2 = 2;
    state.players[0]!.power.bowl3 = 0;
    state.players[0]!.power.gaia = 3;
    expect(scoreAction(enabled, { type: 'burn' })).toBeGreaterThan(0);
    expect(scoreAction(disabled, { type: 'burn' })).toBeCloseTo(-0.3, 6);
    state.players[0]!.buildings.pi = 1;
    state.players[0]!.power.gaia = 0;
    expect(scoreAction(enabled, action)).toBeCloseTo(scoreAction(disabled, action), 6);
  });
});

describe('前三轮保留高级片门票', () => {
  it('有可用高级槽时，L5 烧票承担额外成本；没有可用槽时不误罚', () => {
    const state = lfState();
    const p = state.players[0]!;
    state.round = 3;
    p.research.terra = 4;
    p.federationTokens = [{ id: 'fed2', flipped: false }];
    p.techTiles = ['tech4'];
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[0] = 'advtech4';
    const action: Action = { type: 'research', track: 'terra', flipToken: 'fed2' };
    const withTile = scoreAction(evalCtx(state, 0, {}), action) -
      scoreAction(evalCtx(state, 0, { tech: { earlyL5Penalty: 13 } }), action);
    expect(withTile).toBeCloseTo(13, 6);
    state.board.advTechTiles[0] = null;
    expect(scoreAction(evalCtx(state, 0, {}), action)).toBeCloseTo(
      scoreAction(evalCtx(state, 0, { tech: { earlyL5Penalty: 13 } }), action), 6,
    );
  });
});


describe('升级费用与引擎一致', () => {
  it('对手附加矿与 Lost Planet 都给 TS 邻近折扣', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      delete hex.additionalMine;
      delete hex.satelliteOf;
      hex.planet = 'empty';
    }
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    const near = hexesWithin(state.map, hex, 2).find((h) => h !== hex)!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    const action: Action = { type: 'upgrade', hex, to: 'ts' };
    const before = scoreAction(evalCtx(state, 0), action);
    state.map[near]!.additionalMine = 1;
    const after = scoreAction(evalCtx(state, 0), action);
    expect(upgradeCost(state, 0, hex, 'ts')).toEqual({ ore: 2, credits: 3 });
    expect(after - before).toBeCloseTo(3, 6);
    delete state.map[near]!.additionalMine;
    state.map[near]!.planet = 'lost';
    state.map[near]!.satelliteOf = 1;
    expect(scoreAction(evalCtx(state, 0), action) - before).toBeCloseTo(3, 6);
  });
});


describe('旧联邦扩张不计入新联邦电力', () => {
  it('升级已入联邦的矿时，不再获得新组电力奖励', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    const neighbor = mapNeighbors(state.map, hex)[0]!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    state.map[neighbor]!.building = { type: 'mine', player: 0 };
    const action: Action = { type: 'upgrade', hex, to: 'ts' };
    const withoutFederation = scoreAction(evalCtx(state, 0, {}), action);
    const expanded = structuredClone(state);
    expanded.map[hex]!.federations.push(0);
    expect(withoutFederation - scoreAction(evalCtx(expanded, 0, {}), action))
      .toBeCloseTo((3 / 7) ** 2 * 40, 6);
  });
});


describe('限定深度联邦行动规划', () => {
  it('识别建矿到 6 电力、再升贸易站到 7 后组联邦的链路', () => {
    const state = lfState(11);
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.resources = { ore: 20, credits: 20, knowledge: 20, qic: 5 };
    p.power.bowl1 = 4;
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
    }
    const target = (Object.keys(state.map) as HexKey[]).find((h) => mapNeighbors(state.map, h).length >= 2)!;
    const [a, b] = mapNeighbors(state.map, target);
    for (const [hex, type] of [[a!, 'pi'], [b!, 'ts']] as const) {
      state.map[hex]!.planet = 'terra';
      state.map[hex]!.building = { type, player: 0 };
    }
    state.map[target]!.planet = 'gaia';
    state.map[target]!.gaiaformerOf = 0;
    const build: Action = { type: 'build-mine', hex: target };
    const research: Action = { type: 'research', track: 'sci' };
    const tune = { federation: { planWeight: 1 } } as const;
    const after = applyAction(state, build);
    const bonus = federationPlanBonus(after, 0, tune, build);
    expect(bonus).toBeGreaterThan(10);
    const twoGroups = structuredClone(state);
    const firstGroup = [target, a!, b!];
    const secondCenter = (Object.keys(twoGroups.map) as HexKey[]).find((h) =>
      mapNeighbors(twoGroups.map, h).length >= 2 &&
      firstGroup.every((hex) => !hexesWithin(twoGroups.map, hex, 2).includes(h)),
    )!;
    const [c, d] = mapNeighbors(twoGroups.map, secondCenter);
    for (const [hex, type] of [[secondCenter, 'pi'], [c!, 'ts'], [d!, 'mine']] as const) {
      twoGroups.map[hex]!.planet = 'terra';
      twoGroups.map[hex]!.building = { type, player: 0 };
    }
    const twoGroupBonus = federationPlanBonus(
      applyAction(twoGroups, build), 0, { federation: { planWeight: 1, planExpansions: 2 } }, build,
    );
    expect(twoGroupBonus).toBeGreaterThan(bonus + 10);
    const withPlan = chooseWithLookahead(
      evalCtx(state, 0, tune),
      scoredActions(evalCtx(state, 0, tune), [build, research]),
      tune,
      (next, action) => federationPlanBonus(next, 0, tune, action),
    );
    const withoutPlan = chooseWithLookahead(
      evalCtx(state, 0, tune), scoredActions(evalCtx(state, 0, tune), [build]), tune,
    );
    expect(withPlan.action).toEqual(build);
    expect(withPlan.value).toBeCloseTo(withoutPlan.value + bonus, 6);
  });

});


describe('首联邦前的升级聚焦', () => {
  it('只惩罚与主分量需要超过两颗卫星的位置，首联邦后和 Ivits 豁免', () => {
    const state = lfState(11);
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.planet = 'empty';
      hex.deepSpace = false;
    }
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    const neighbor = mapNeighbors(state.map, source)[0]!;
    const remote = (Object.keys(state.map) as HexKey[]).find((h) =>
      !hexesWithin(state.map, source, 3).includes(h)
    )!;
    for (const h of [source, neighbor, remote]) {
      state.map[h]!.planet = 'terra';
      state.map[h]!.building = { type: 'mine', player: 0 };
    }
    const distance = federationSatelliteDistance(state, 0, [remote], [source, neighbor])!;
    expect(distance).toBeGreaterThan(2);
    const base = evalCtx(state, 0, {});
    const tuned = evalCtx(state, 0, { upgrade: { firstFederationFocus: 1 } });
    const action = (hex: HexKey): Action => ({ type: 'upgrade', hex, to: 'ts' });
    expect(scoreAction(tuned, action(remote)) - scoreAction(base, action(remote))).toBeCloseTo(2 - distance, 6);
    expect(scoreAction(tuned, action(source))).toBeCloseTo(scoreAction(base, action(source)), 6);
    state.players[0]!.federationTokens = [{ id: 'fed1', flipped: false }];
    expect(scoreAction(tuned, action(remote))).toBeCloseTo(scoreAction(base, action(remote)), 6);
    state.players[0]!.federationTokens = [];
    state.players[0]!.faction = 'ivits';
    expect(scoreAction(tuned, action(remote))).toBeCloseTo(scoreAction(base, action(remote)), 6);
  });
});


describe('升级的真实联邦电力增量', () => {
  it('贸易站升实验室不增加电力，升 PI 只增加 1 电力', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    const neighbor = mapNeighbors(state.map, hex)[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    state.map[neighbor]!.building = { type: 'mine', player: 0 };
    for (const [to, groupPv] of [['lab', 3], ['pi', 4]] as const) {
      const action: Action = { type: 'upgrade', hex, to };
      const withPower = scoreAction(evalCtx(state, 0, {}), action);
      const withoutPower = scoreAction(evalCtx(state, 0, { upgrade: { pvGain: 0 } }), action);
      expect(withPower - withoutPower).toBeCloseTo((groupPv / 7) ** 2 * 40, 6);
    }
  });

  it('增量口径不把既有整组电力记给升级行动', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    const neighbor = mapNeighbors(state.map, hex)[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    state.map[neighbor]!.building = { type: 'mine', player: 0 };
    for (const [to, beforePv, afterPv] of [['lab', 3, 3], ['pi', 3, 4]] as const) {
      const action: Action = { type: 'upgrade', hex, to };
      const withPower = scoreAction(evalCtx(state, 0, { upgrade: { pvGainDelta: true } }), action);
      const withoutPower = scoreAction(evalCtx(state, 0, { upgrade: { pvGain: 0, pvGainDelta: true } }), action);
      expect(withPower - withoutPower).toBeCloseTo(((afterPv / 7) ** 2 - (beforePv / 7) ** 2) * 40, 6);
    }
    state.map[hex]!.building = { type: 'mine', player: 0 };
    const action: Action = { type: 'upgrade', hex, to: 'ts' };
    const withPower = scoreAction(evalCtx(state, 0, { upgrade: { pvGainDelta: true } }), action);
    const withoutPower = scoreAction(evalCtx(state, 0, { upgrade: { pvGain: 0, pvGainDelta: true } }), action);
    expect(withPower - withoutPower).toBeCloseTo(((3 / 7) ** 2 - (2 / 7) ** 2) * 40, 6);
  });

  it('升级把 5pv 提到 7pv 时，按真实联邦形状减少的卫星需求加分', () => {
    const state = lfState(11);
    for (const hex of Object.values(state.map)) delete hex.building;
    const first = [(Object.keys(state.map) as HexKey[])[0]!] as HexKey[];
    first.push(mapNeighbors(state.map, first[0]!)[0]!);
    const nearFirst = new Set(first.flatMap((h) => [h, ...mapNeighbors(state.map, h)]));
    const second = (Object.keys(state.map) as HexKey[]).find((h) =>
      !nearFirst.has(h) && minDistanceToAny(state.map, first, h) === 2 &&
      mapNeighbors(state.map, h).some((nb) => !nearFirst.has(nb) && minDistanceToAny(state.map, first, nb) === 2),
    )!;
    const secondNeighbor = mapNeighbors(state.map, second).find((h) =>
      !nearFirst.has(h) && minDistanceToAny(state.map, first, h) === 2,
    )!;
    state.map[first[0]!]!.building = { type: 'mine', player: 0 };
    state.map[first[1]!]!.building = { type: 'ts', player: 0 };
    state.map[second]!.building = { type: 'mine', player: 0 };
    state.map[secondNeighbor]!.building = { type: 'mine', player: 0 };
    const action: Action = { type: 'upgrade', hex: second, to: 'pi' };
    const without = scoreAction(evalCtx(state, 0, {}), action);
    const withReadiness = scoreAction(evalCtx(state, 0, { upgrade: { federationReadiness: 3 } }), action);
    expect(withReadiness - without).toBeCloseTo(15, 6);
  });
});


describe('BGA 约束残差与盖亚居住费', () => {
  it('残差只计入未入联邦近邻电力、最近距离和盖亚星', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    const target = (Object.keys(state.map) as HexKey[]).find((h) =>
      !hexesWithin(state.map, source, 2).includes(h),
    )!;
    const neighbor = mapNeighbors(state.map, target)[0]!;
    state.map[source]!.building = { type: 'mine', player: 0 };
    state.map[target]!.planet = 'gaia';
    const action: Action = { type: 'build-mine', hex: target };
    const tune = {
      mine: { humanResidual: { unfedNearPv: -0.3468, nearestDistance: -0.4774, gaia: 1.7507 } },
    } as const;
    const residual = (): number => scoreAction(evalCtx(state, 0, tune), action) -
      scoreAction(evalCtx(state, 0, {}), action);
    expect(residual()).toBeCloseTo(1.7507 - 3 * 0.4774, 6);
    state.map[neighbor]!.building = { type: 'ts', player: 0 };
    expect(residual()).toBeCloseTo(1.7507 - 0.4774 - 2 * 0.3468, 6);
  });

  it('Tinkeroids 的盖亚居住费为 1Q，Darkanians 为 2Q', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    const target = mapNeighbors(state.map, source)[0]!;
    state.map[source]!.building = { type: 'mine', player: 0 };
    state.map[target]!.planet = 'gaia';
    state.players[0]!.faction = 'tinkeroids';
    state.players[0]!.resources.qic = 10;
    const action: Action = { type: 'build-mine', hex: target };
    const tinkeroids = scoreAction(evalCtx(state, 0, {}), action);
    const darkanians = structuredClone(state);
    darkanians.players[0]!.faction = 'darkanians';
    expect(tinkeroids - scoreAction(evalCtx(darkanians, 0, {}), action)).toBeCloseTo(4, 6);
  });
});


describe('小预算确定性 MCTS', () => {
  it('只在配置的轮次窗口启用', () => {
    const state = lfState();
    const cfg = evalCtx(state, 0, { mcts: { enabled: true, maxRound: 3 } }).cfg;
    state.phase = 'action';
    state.round = 3;
    expect(mctsWindowEnabled(state, cfg)).toBe(true);
    state.round = 4;
    expect(mctsWindowEnabled(state, cfg)).toBe(false);
    state.round = 6;
    expect(mctsWindowEnabled(state, evalCtx(state, 0, { mcts: { enabled: true } }).cfg)).toBe(true);
  });

  it('同局面同决策并返回合法行动', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.resources = { ore: 0, credits: 0, knowledge: 0, qic: 0 };
    p.power.bowl3 = 0;
    p.shuttles = [];
    p.vp = 0;
    for (const hex of Object.values(state.map)) delete hex.building;
    const center = (Object.keys(state.map) as HexKey[]).find((h) => mapNeighbors(state.map, h).length >= 2)!;
    const [a, b] = mapNeighbors(state.map, center);
    for (const [hex, type] of [[center, 'pi'], [a!, 'ts'], [b!, 'ts']] as const) {
      state.map[hex]!.building = { type, player: 0 };
    }
    const tune = {
      mcts: {
        enabled: true, iterations: 24, depth: 4, exploration: 1.4, rootCap: 8,
        rolloutBranch: 2, opponentMode: 'pass', federationWeight: 40, techWeight: 1, advancedWeight: 8,
      },
    } as const;
    const legal = enumerateActions(state, 0);
    expect(legal.some((a) => a.type === 'form-federation')).toBe(true);
    const scored = scoredActions(evalCtx(state, 0, tune), legal);
    const first = chooseWithMcts(state, 0, scored, tune);
    const second = chooseWithMcts(state, 0, scored, tune);
    expect(first.action).toEqual(second.action);
    expect(first.value).toBeCloseTo(second.value, 10);
    expect(first.nodes).toBe(24);
    expect(legal).toContainEqual(first.action);
    const guarded = { ...tune, mcts: { ...tune.mcts, iterations: 0, baselineGuard: true } } as const;
    const guardedCtx = evalCtx(state, 0, guarded);
    const baseline = chooseWithLookahead(guardedCtx, scoredActions(guardedCtx, legal), guarded);
    const fallback = chooseWithMcts(state, 0, scoredActions(guardedCtx, legal), guarded);
    expect(fallback.action).toEqual(baseline.action);
    expect(fallback.value).toBeCloseTo(baseline.value, 10);
    expect(fallback.nodes).toBe(0);
    expect(fallback.baselineVisits).toBe(0);
    const simulatedBaseline = chooseWithMcts(state, 0, scoredActions(guardedCtx, legal), {
      ...guarded, mcts: { ...guarded.mcts, iterations: 4, rootCap: 0 },
    });
    expect(simulatedBaseline.baselineVisits).toBeGreaterThan(0);
    expect(simulatedBaseline.action).toEqual(baseline.action);
    const significant = chooseWithMcts(state, 0, scoredActions(guardedCtx, legal), {
      ...guarded, mcts: { ...guarded.mcts, iterations: 4, baselineMargin: 1_000_000 },
    });
    expect(significant.action).toEqual(baseline.action);
    expect(significant.baselineVisits).toBeGreaterThan(0);
  });

  it('rollout 的真实前瞻策略与单步估价一致', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    for (const hex of Object.values(state.map)) delete hex.building;
    const center = (Object.keys(state.map) as HexKey[]).find((h) => mapNeighbors(state.map, h).length >= 2)!;
    const [a, b] = mapNeighbors(state.map, center);
    for (const [hex, type] of [[center, 'pi'], [a!, 'ts'], [b!, 'ts']] as const) {
      state.map[hex]!.building = { type, player: 0 };
    }
    const tune = { mcts: { rolloutPolicy: 'lookahead' } } as const;
    const ctx = evalCtx(state, 0, tune);
    const candidates = pruneCandidates(ctx, scoredActions(ctx, enumerateActions(state, 0))).slice(0, 2);
    const expected = chooseWithLookahead(ctx, candidates, tune).action;
    expect(selectRolloutAction(state, 0, candidates, createRng(1), tune, 'lookahead')).toEqual(expected);
    expect(selectRolloutAction(state, 0, candidates, createRng(1), tune, 'greedy')).toEqual(candidates[0]!.action);
    const scored = scoredActions(ctx, enumerateActions(state, 0));
    const first = chooseWithMcts(state, 0, scored, tune);
    const second = chooseWithMcts(state, 0, scored, tune);
    expect(first.action).toEqual(second.action);
    expect(first.value).toBeCloseTo(second.value, 10);
  });
});


describe('学院建设溢价', () => {
  it('只作用于学院，不改变其他升级的估价', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'lab', player: 0 };
    const academy: Action = { type: 'upgrade', hex, to: 'ac1' };
    const tuned = scoreAction(evalCtx(state, 0, { upgrade: { academyBonus: 8 } }), academy);
    expect(tuned - scoreAction(evalCtx(state, 0, {}), academy)).toBeCloseTo(8, 6);
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const pi: Action = { type: 'upgrade', hex, to: 'pi' };
    expect(scoreAction(evalCtx(state, 0, { upgrade: { academyBonus: 8 } }), pi))
      .toBeCloseTo(scoreAction(evalCtx(state, 0, {}), pi), 6);
  });
});


describe('后续联邦独立种子', () => {
  it('只在旧联邦已吃完可用组时奖励第一枚新种子', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const oldFed = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[oldFed]!.building = { type: 'pi', player: 0 };
    state.map[oldFed]!.federations.push(0);
    state.players[0]!.federationTokens = [{ id: 'fed5', flipped: false }];
    const target = (Object.keys(state.map) as HexKey[]).find((h) => !hexesWithin(state.map, oldFed, 2).includes(h))!;
    const tuned = federationPlacementValue(evalCtx(state, 0, { mine: { clusterFlat: 8 } }), target);
    expect(tuned - federationPlacementValue(evalCtx(state, 0, {}), target)).toBeCloseTo(8, 6);
    const withSeed = structuredClone(state);
    const existing = (Object.keys(withSeed.map) as HexKey[]).find((h) =>
      mapNeighbors(withSeed.map, h).every((nb) =>
        !hexesWithin(withSeed.map, oldFed, 2).includes(nb) && !hexesWithin(withSeed.map, target, 2).includes(nb),
      ),
    )!;
    withSeed.map[existing]!.building = { type: 'ts', player: 0 };
    withSeed.map[mapNeighbors(withSeed.map, existing)[0]!]!.building = { type: 'mine', player: 0 };
    expect(federationPlacementValue(evalCtx(withSeed, 0, { mine: { clusterFlat: 8 } }), target))
      .toBeCloseTo(federationPlacementValue(evalCtx(withSeed, 0, {}), target), 6);
  });
});


describe('贸易站收入估值', () => {
  it('第一座和第二座贸易站按 3 钱与 4 钱计算揭开收入差', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    const action: Action = { type: 'upgrade', hex, to: 'ts' };
    const first = scoreAction(evalCtx(state, 0, {}), action);
    const afterFirst = structuredClone(state);
    afterFirst.players[0]!.buildings.ts = 3;
    const second = scoreAction(evalCtx(afterFirst, 0, {}), action);
    expect(second - first).toBeCloseTo(5, 6);
  });

  it('可选净差分扣除旧建筑收入，空格矿和不同贸易站格不虚构损失', () => {
    const tune = { upgrade: { replacedIncomeMult: 1 } } as const;
    const state = lfState();
    state.round = 2;
    for (const hex of Object.values(state.map)) delete hex.building;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    const upgrade: Action = { type: 'upgrade', hex, to: 'ts' };
    p.buildings.mine = 6;
    const oreIncome = scoreAction(evalCtx(state, 0, tune), upgrade);
    p.buildings.mine = 5;
    const blankMine = scoreAction(evalCtx(state, 0, tune), upgrade);
    expect(blankMine - oreIncome).toBeCloseTo(10, 6);
    const legacy = { upgrade: { replacedIncomeMult: 0 } } as const;
    p.buildings.mine = 6;
    const legacyOre = scoreAction(evalCtx(state, 0, legacy), upgrade);
    p.buildings.mine = 5;
    expect(scoreAction(evalCtx(state, 0, legacy), upgrade)).toBeCloseTo(legacyOre, 6);
    const ship: Action = { type: 'ship-action', ship: 'rebellion', action: 'ship-upgrade-mine-ts', payload: { hex } };
    p.buildings.mine = 6;
    const shipOreIncome = scoreAction(evalCtx(state, 0, tune), ship);
    p.buildings.mine = 5;
    expect(scoreAction(evalCtx(state, 0, tune), ship) - shipOreIncome).toBeCloseTo(10, 6);
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const lab: Action = { type: 'upgrade', hex, to: 'lab' };
    p.buildings.ts = 3;
    const threeCredits = scoreAction(evalCtx(state, 0, tune), lab);
    p.buildings.ts = 2;
    expect(scoreAction(evalCtx(state, 0, tune), lab) - threeCredits).toBeCloseTo(-4, 6);
  });

  it('叶估值收入倍率可独立消融，且不改变行动分中的新增收入', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'mine', player: 0 };
    const action: Action = { type: 'upgrade', hex, to: 'ts' };
    expect(scoreAction(evalCtx(state, 0, { leaf: { incomeMult: 0 } }), action))
      .toBeCloseTo(scoreAction(evalCtx(state, 0), action), 6);
    const off = evaluateState(state, 0, { leaf: { incomeMult: 0 } });
    const full = evaluateState(state, 0, { leaf: { incomeMult: 1 } });
    expect(evaluateState(state, 0) - off).toBeCloseTo((full - off) * 0.5, 6);
  });
});


describe('实验室后的铺矿回切', () => {
  it('按已有矿完成度加分，未建实验室、已满五矿或第四轮后不加分', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const start = (Object.keys(state.map) as HexKey[]).find((hex) => state.map[hex]!.planet !== 'empty' && state.map[hex]!.ship === undefined)!;
    const target = mapNeighbors(state.map, start).find((hex) => {
      const planet = state.map[hex]!.planet;
      return planet !== 'empty' && planet !== 'transdim' && state.map[hex]!.building === undefined && state.map[hex]!.ship === undefined;
    })!;
    state.map[start]!.building = { type: 'mine', player: 0 };
    const p = state.players[0]!;
    p.buildings.mine = 6;
    p.buildings.lab = 2;
    p.resources = { ore: 15, credits: 20, knowledge: 0, qic: 4 };
    const action: Action = { type: 'build-mine', hex: target };
    const base = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { mine: { spreadPlanBonus: 10 } }), action) - base).toBeCloseTo(4, 6);
    p.buildings.lab = 3;
    expect(scoreAction(evalCtx(state, 0, { mine: { spreadPlanBonus: 10 } }), action)).toBeCloseTo(base, 6);
    p.buildings.lab = 2;
    p.buildings.mine = 3;
    const fiveMines = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { mine: { spreadPlanBonus: 10 } }), action)).toBeCloseTo(fiveMines, 6);
    p.buildings.mine = 6;
    state.round = 3;
    const thirdRound = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { mine: { spreadPlanBonus: 10 } }), action)).toBeCloseTo(thirdRound, 6);
    state.round = 4;
    const fourthRound = scoreAction(evalCtx(state, 0, {}), action);
    expect(scoreAction(evalCtx(state, 0, { mine: { spreadPlanBonus: 10 } }), action)).toBeCloseTo(fourthRound, 6);
  });
});

describe('盖亚碗回收估值', () => {
  it('R1–R5 可按全额回收计价，R6 不给无法回收的 token 计值', () => {
    const state = lfState();
    state.round = 2;
    state.players[0]!.power.gaia = 4;
    const baseline = evaluateState(state, 0);
    expect(evaluateState(state, 0, { leaf: { gaiaRecoveryMult: 1 } }) - baseline).toBeCloseTo(4, 6);
    state.round = 6;
    const final = evaluateState(state, 0, {});
    expect(evaluateState(state, 0, { leaf: { gaiaRecoveryMult: 1 } })).toBeCloseTo(final, 6);
  });
});

describe('资源行动的建设解锁期权', () => {
  function resourceState(): { state: GameState; power: Extract<Action, { type: 'power-action' }>; mine: Action } {
    let state = lfState();
    for (let guard = 0; state.phase === 'setup' && guard < 20; guard++) {
      const actor = state.setupQueue[0]!;
      const legal = enumerateActions(state, actor);
      const action = legal.find((a) => a.type === 'place-initial-mine') ?? legal[0]!;
      state = applyAction(state, action);
    }
    state.currentPlayerIdx = 0;
    state.turnHold = null;
    state.pending = null;
    state.passedPlayers = [];
    const p = state.players[0]!;
    p.resources = { ore: 20, credits: 20, knowledge: 0, qic: 0 };
    p.power.bowl1 = 0;
    p.power.bowl2 = 0;
    p.power.bowl3 = 4;
    p.power.gaia = 0;
    p.power.brainstone = 'none';
    const legal = enumerateActions(state, 0);
    const power = legal.find((a): a is Extract<Action, { type: 'power-action' }> => a.type === 'power-action' && a.action === 'power3')!;
    const mine = legal.find((a) => a.type === 'build-mine')!;
    p.resources.ore = 0;
    expect(enumerateActions(state, 0)).not.toContainEqual(mine);
    return { state, power, mine };
  }

  it('缺矿时按新合法建矿加分，默认关闭则不加分', () => {
    const { state, power, mine } = resourceState();
    const base = scoreAction(evalCtx(state, 0, {}), power);
    const tuned = scoreAction(evalCtx(state, 0, { boardAction: { futureUnlockMult: 0.5 } }), power);
    expect(tuned).toBeGreaterThan(base);
    expect(scoreAction(evalCtx(state, 0, { boardAction: { futureUnlockMult: 0 } }), power)).toBeCloseTo(base, 6);
    const next = applyAction(state, power);
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    expect(enumerateActions(next, 0).some((a) => a.type === 'build-mine')).toBe(true);
  });

  it('建设本已合法时不重复加期权分', () => {
    const { state, power } = resourceState();
    state.players[0]!.resources.ore = 20;
    const base = scoreAction(evalCtx(state, 0, {}), power);
    const tuned = scoreAction(evalCtx(state, 0, { boardAction: { futureUnlockMult: 0.5 } }), power);
    expect(tuned).toBeCloseTo(base, 6);
  });

  it('power3 只给新解锁升级计值，不把建矿或其他资源行动混入', () => {
    const { state, power } = resourceState();
    state.players[0]!.resources.ore = 1;
    const before = new Set(enumerateActions(state, 0)
      .filter((a) => a.type === 'upgrade')
      .map((a) => stableStringify(a)));
    const next = applyAction(state, power);
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    const unlocked = enumerateActions(next, 0)
      .filter((a) => a.type === 'upgrade' && !before.has(stableStringify(a)));
    expect(unlocked.length).toBeGreaterThan(0);
    const expected = Math.max(...unlocked.map((a) => scoreAction(evalCtx(next, 0), a))) * 0.1;
    const base = scoreAction(evalCtx(state, 0, {}), power);
    const tuned = scoreAction(evalCtx(state, 0, { boardAction: { oreUpgradeUnlockMult: 0.1 } }), power);
    expect(tuned - base).toBeCloseTo(expected, 6);
    const power4 = enumerateActions(state, 0).find((a) => a.type === 'power-action' && a.action === 'power4')!;
    expect(scoreAction(evalCtx(state, 0, { boardAction: { oreUpgradeUnlockMult: 0.1 } }), power4))
      .toBeCloseTo(scoreAction(evalCtx(state, 0, {}), power4), 6);
  });

  it('power3 新建矿只计相对当前最佳主行动的净差', () => {
    const { state, power } = resourceState();
    state.map['-2,-4']!.planet = 'terra';
    const before = new Set(enumerateActions(state, 0).filter((a) => a.type === 'build-mine').map((a) => stableStringify(a)));
    const next = applyAction(state, power);
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    const nextCtx = evalCtx(next, 0, {});
    const unlocked = enumerateActions(next, 0).filter((a) => a.type === 'build-mine' && !before.has(stableStringify(a)));
    expect(unlocked.length).toBeGreaterThan(0);
    const bestMine = Math.max(...unlocked.map((a) => scoreAction(nextCtx, a)));
    const currentCtx = evalCtx(state, 0, {});
    const bestAlternative = Math.max(...enumerateActions(state, 0)
      .filter((a) => a.type !== 'power-action' || a.action !== 'power3')
      .map((a) => scoreAction(currentCtx, a)));
    const base = scoreAction(currentCtx, power);
    const tunedCtx = evalCtx(state, 0, { boardAction: { oreMineUnlockMult: 0.5 } });
    const tuned = scoreAction(tunedCtx, power);
    expect(tuned - base).toBeCloseTo(Math.max(0, bestMine - bestAlternative) * 0.5, 6);
    expect(tuned).toBeGreaterThan(base);
    expect(scoreAction(tunedCtx, power)).toBeCloseTo(tuned, 6);
    const power4 = enumerateActions(state, 0).find((a): a is Extract<Action, { type: 'power-action' }> => a.type === 'power-action' && a.action === 'power4')!;
    expect(scoreAction(evalCtx(state, 0, { boardAction: { oreMineUnlockMult: 0.5 } }), power4))
      .toBeCloseTo(scoreAction(currentCtx, power4), 6);
  });

  it('限定无矿可建时，已有其他矿不加分，缺矿才启用', () => {
    const { state, power } = resourceState();
    const base = scoreAction(evalCtx(state, 0, {}), power);
    const tune = { boardAction: { oreMineUnlockMult: 0.5 } } as const;
    expect(scoreAction(evalCtx(state, 0, tune), power)).toBeCloseTo(base, 6);
    state.map['-2,-4']!.planet = 'terra';
    expect(scoreAction(evalCtx(state, 0, tune), power)).toBeGreaterThan(base);
  });

  it('新建矿净差不重复计算已有矿，也不延伸到第四轮', () => {
    const { state, power } = resourceState();
    state.players[0]!.resources.ore = 20;
    const before = scoreAction(evalCtx(state, 0, {}), power);
    expect(scoreAction(evalCtx(state, 0, { boardAction: { oreMineUnlockMult: 0.5 } }), power)).toBeCloseTo(before, 6);
    state.players[0]!.resources.ore = 0;
    state.round = 4;
    const late = scoreAction(evalCtx(state, 0, {}), power);
    expect(scoreAction(evalCtx(state, 0, { boardAction: { oreMineUnlockMult: 0.5 } }), power)).toBeCloseTo(late, 6);
  });

  it('只有换钱后会 Pass 时才给换矿的新发展计净收益', () => {
    const { state, power } = resourceState();
    state.players[0]!.exploredShips = state.board.ships.map((ship) => ship.id);
    state.players[0]!.gaiaformers.available = 0;
    state.players[0]!.buildings.mine = 5;
    const power4 = enumerateActions(state, 0).find((a): a is Extract<Action, { type: 'power-action' }> =>
      a.type === 'power-action' && a.action === 'power4')!;
    const base = scoreAction(evalCtx(state, 0, {}), power);
    const tuned = scoreAction(evalCtx(state, 0, { boardAction: { strandedOreMult: 0.25 } }), power);
    expect(tuned).toBeGreaterThan(base);
    expect(scoreAction(evalCtx(state, 0, { boardAction: { strandedOreMult: 0.25 } }), power4))
      .toBeCloseTo(scoreAction(evalCtx(state, 0, {}), power4), 6);
    state.players[0]!.resources.ore = 20;
    expect(scoreAction(evalCtx(state, 0, { boardAction: { strandedOreMult: 0.25 } }), power))
      .toBeCloseTo(scoreAction(evalCtx(state, 0, {}), power), 6);
  });

  it('资源行动只按组合覆盖增量加分，不折减已有库存', () => {
    const { state, power } = resourceState();
    const before = developmentBundleCoverage(evalCtx(state, 0));
    const next = applyAction(state, power);
    const after = developmentBundleCoverage(evalCtx(next, 0));
    expect(before).toBeCloseTo(0.25, 6);
    expect(after).toBeCloseTo(0.5, 6);
    const base = scoreAction(evalCtx(state, 0, {}), power);
    const tuned = scoreAction(evalCtx(state, 0, { boardAction: { bundleCoverageMult: 6 } }), power);
    expect(tuned - base).toBeCloseTo((after - before) * 6, 6);
    const power4 = enumerateActions(state, 0).find((a) => a.type === 'power-action' && a.action === 'power4')!;
    expect(scoreAction(evalCtx(state, 0, { boardAction: { bundleCoverageMult: 6 } }), power4))
      .toBeCloseTo(scoreAction(evalCtx(state, 0, {}), power4), 6);
    state.round = 4;
    expect(scoreAction(evalCtx(state, 0, { boardAction: { bundleCoverageMult: 6 } }), power))
      .toBeCloseTo(scoreAction(evalCtx(state, 0, {}), power), 6);
  });

  it('知识行动只给新解锁的研究计期权，已合法轨道不重复计', () => {
    const { state } = resourceState();
    const p = state.players[0]!;
    p.resources.knowledge = 1;
    p.power.bowl3 = 7;
    p.research.int = 3;
    p.techTiles = ['tech4'];
    p.federationTokens = [{ id: 'fed2', flipped: false }];
    state.board.advTechTiles[2] = 'advtech13';
    const action: Action = { type: 'power-action', action: 'power1' };
    expect(enumerateActions(state, 0).some((a) => a.type === 'research' && a.track === 'int')).toBe(false);
    const base = scoreAction(evalCtx(state, 0), action);
    const tuned = scoreAction(evalCtx(state, 0, { boardAction: { researchUnlockMult: 0.5 } }), action);
    const next = applyAction(state, action);
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    const expected = Math.max(...enumerateActions(next, 0)
      .filter((a) => a.type === 'research')
      .map((a) => scoreAction(evalCtx(next, 0), a))) * 0.5;
    expect(expected).toBeGreaterThan(0);
    expect(tuned - base).toBeCloseTo(expected, 6);

    const rich = structuredClone(state);
    rich.players[0]!.resources.knowledge = 4;
    const richBase = scoreAction(evalCtx(rich, 0), action);
    expect(scoreAction(evalCtx(rich, 0, { boardAction: { researchUnlockMult: 0.5 } }), action))
      .toBeCloseTo(richBase, 6);
  });

  it('零知识换三知识后，轮首基础收入可补足研究门槛且不重复计即时出口', () => {
    const { state } = resourceState();
    const p = state.players[0]!;
    p.resources.knowledge = 0;
    p.power.bowl3 = 7;
    const action: Action = { type: 'power-action', action: 'power1' };
    expect(enumerateActions(state, 0).some((a) => a.type === 'research')).toBe(false);
    const base = scoreAction(evalCtx(state, 0), action);
    expect(scoreAction(evalCtx(state, 0, { boardAction: { researchUnlockMult: 0.5 } }), action)).toBeCloseTo(base, 6);
    const next = applyAction(state, action);
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    expect(next.players[0]!.resources.knowledge).toBe(3);
    expect(enumerateActions(next, 0).some((a) => a.type === 'research')).toBe(false);
    const deferred = structuredClone(next);
    deferred.round++;
    deferred.players[0]!.resources.knowledge += FACTIONS[p.faction].baseIncome.knowledge ?? 0;
    const expected = Math.max(...enumerateActions(deferred, 0)
      .filter((a) => a.type === 'research')
      .map((a) => scoreAction(evalCtx(deferred, 0), a))) * 0.5;
    expect(expected).toBeGreaterThan(0);
    expect(scoreAction(evalCtx(state, 0, { boardAction: { incomeResearchMult: 0.5 } }), action) - base)
      .toBeCloseTo(expected, 6);
    const rich = structuredClone(state);
    rich.players[0]!.resources.knowledge = 4;
    const richBase = scoreAction(evalCtx(rich, 0), action);
    expect(scoreAction(evalCtx(rich, 0, { boardAction: { incomeResearchMult: 0.5 } }), action))
      .toBeCloseTo(richBase, 6);
  });

  it('换矿后按轮首收入评价新升级出口，换钱或已可升级不重复加分', () => {
    const { state } = resourceState();
    state.round = 2;
    for (const hex of Object.values(state.map)) delete hex.building;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    const p = state.players[0]!;
    p.faction = 'ivits';
    p.buildings.ts = 3;
    p.buildings.mine = 8;
    p.resources = { ore: 0, credits: 25, knowledge: 0, qic: 0 };
    p.power.bowl3 = 4;
    const action: Action = { type: 'power-action', action: 'power3' };
    expect(enumerateActions(state, 0).some((a) => a.type === 'upgrade')).toBe(false);
    const base = scoreAction(evalCtx(state, 0), action);
    const next = applyAction(state, action);
    next.turnHold = null;
    next.currentPlayerIdx = 0;
    expect(next.players[0]!.resources.ore).toBe(2);
    expect(enumerateActions(next, 0).some((a) => a.type === 'upgrade')).toBe(false);
    const deferred = structuredClone(next);
    deferred.round++;
    const income = totalIncome(deferred, deferred.players[0]!);
    gainResources(deferred.players[0]!, { ore: income.ore ?? 0, credits: income.credits ?? 0 });
    const upgrades = enumerateActions(deferred, 0).filter((a) => a.type === 'upgrade');
    expect(upgrades.some((a) => a.type === 'upgrade' && a.to === 'lab')).toBe(true);
    const expected = Math.max(...upgrades.map((a) => scoreAction(evalCtx(deferred, 0), a))) * 0.5;
    expect(scoreAction(evalCtx(state, 0, { boardAction: { incomeUpgradeMult: 0.5 } }), action) - base)
      .toBeCloseTo(expected, 6);
    const power4: Action = { type: 'power-action', action: 'power4' };
    expect(scoreAction(evalCtx(state, 0, { boardAction: { incomeUpgradeMult: 0.5 } }), power4))
      .toBeCloseTo(scoreAction(evalCtx(state, 0), power4), 6);
    p.resources.ore = 20;
    expect(scoreAction(evalCtx(state, 0, { boardAction: { incomeUpgradeMult: 0.5 } }), action)).toBe(base);
  });

  it('研究板资源行动按库存上限计价，并与真实结算一致', () => {
    const { state } = resourceState();
    const capped = structuredClone(state);
    capped.players[0]!.resources = { ore: 14, credits: 29, knowledge: 14, qic: 0 };
    capped.players[0]!.power.bowl3 = 7;
    const baseline = structuredClone(state);
    baseline.players[0]!.resources = { ore: 0, credits: 0, knowledge: 0, qic: 0 };
    baseline.players[0]!.power.bowl3 = 7;
    const power4: Action = { type: 'power-action', action: 'power4' };
    const power3: Action = { type: 'power-action', action: 'power3' };
    const power1: Action = { type: 'power-action', action: 'power1' };
    expect(scoreAction(evalCtx(capped, 0), power4)).toBeCloseTo(scoreAction(evalCtx(baseline, 0), power4), 6);
    const tune = { boardAction: { capResourceGains: true } } as const;
    for (const [action, lost] of [[power4, -6], [power3, -2.5], [power1, -5]] as const) {
      expect(scoreAction(evalCtx(capped, 0, tune), action) - scoreAction(evalCtx(baseline, 0, tune), action))
        .toBeCloseTo(lost, 6);
    }
    expect(applyAction(capped, power4).players[0]!.resources.credits).toBe(30);
  });
});


describe('联邦卫星连通估值', () => {
  it('只有真实可放置卫星的两格桥才计入多簇规划', () => {
    const state = lfState(11);
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const keys = Object.keys(state.map) as HexKey[];
    let pair: { a: HexKey; b: HexKey; common: HexKey[] } | null = null;
    for (let i = 0; i < keys.length && pair === null; i++) {
      for (let j = i + 1; j < keys.length && pair === null; j++) {
        const a = keys[i]!;
        const b = keys[j]!;
        if (mapNeighbors(state.map, a).includes(b)) continue;
        const common = mapNeighbors(state.map, a).filter((h) => mapNeighbors(state.map, b).includes(h));
        if (common.length > 0 && common.every((h) => state.map[h]!.planet !== 'empty')) pair = { a, b, common };
      }
    }
    expect(pair).not.toBeNull();
    const { a, b, common } = pair!;
    state.map[a]!.building = { type: 'mine', player: 0 };
    expect(federationSatelliteDistance(state, 0, [b], [a], 2)).toBeNull();
    const blockedComponents = ownComponents(state, 0);
    expect(federationPlans(evalCtx(state, 0, {}), blockedComponents.compOf, blockedComponents.pvs)
      .some((plan) => plan.members.length > 1)).toBe(false);

    state.map[common[0]!]!.planet = 'empty';
    expect(federationSatelliteDistance(state, 0, [b], [a], 2)).toBe(1);
    state.map[b]!.building = { type: 'mine', player: 0 };
    const bridgedState = structuredClone(state);
    const bridgedComponents = ownComponents(bridgedState, 0);
    expect(federationPlans(evalCtx(bridgedState, 0, {}), bridgedComponents.compOf, bridgedComponents.pvs)
      .some((plan) => plan.members.length > 1)).toBe(true);

    state.map[common[0]!]!.federations = [0];
    expect(federationSatelliteDistance(state, 0, [b], [a], 2)).toBeNull();
  });
});


describe('高级片 Pass 得分', () => {
  it('五类高级片都按实际计数结算，且与引擎入账一致', () => {
    const state = lfState();
    state.round = 3;
    state.players[0]!.federationTokens = [{ id: 'fed1', flipped: false }, { id: 'fed2', flipped: false }];
    state.players[0]!.colonizedPlanetTypes = ['terra', 'asteroid'];
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[source]!.planet = 'asteroid';
    state.map[source]!.deepSpace = true;
    state.map[source]!.building = { type: 'lab', player: 0 };
    const baseline = structuredClone(state);
    const action: Action = { type: 'pass', booster: null };
    for (const id of ['advtech1', 'advtech5', 'advtech7', 'advtechlf3', 'advtechlf4'] as const) {
      const withTile = structuredClone(state);
      withTile.players[0]!.advTechTiles = [{ id, covers: 'tech1' }];
      const effect = ADV_TECH_TILES[id].effect;
      const expected = effect.kind === 'pass' && effect.per !== undefined
        ? countUnits(state, 0, effect.per) * (effect.perGain?.vp ?? 0)
        : 0;
      expect(expected).toBeGreaterThan(0);
      expect(scoreAction(evalCtx(withTile, 0, { scoring: { advancedPassMult: 1 } }), action) - scoreAction(evalCtx(baseline, 0, {}), action)).toBeCloseTo(expected, 6);
      expect(scoreAction(evalCtx(withTile, 0, {}), action) - scoreAction(evalCtx(baseline, 0, {}), action)).toBeCloseTo(0, 6);
    }
    state.players[0]!.advTechTiles = [{ id: 'advtech1', covers: 'tech1' }];
    const actual = applyAction(state, action, { assumeLegal: true });
    expect(actual.players[0]!.vp - baseline.players[0]!.vp).toBe(6);
  });
});


describe('已持有科技片的即时触发', () => {
  function triggerState(): { state: GameState; source: HexKey; target: HexKey } {
    const state = lfState(11);
    const keys = Object.keys(state.map) as HexKey[];
    const source = keys[0]!;
    const target = keys[1]!;
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    state.map[target]!.planet = 'terra';
    return { state, source, target };
  }

  function advancedState(id: AdvTechTileId): GameState {
    const { state } = triggerState();
    state.players[0]!.techTiles = ['tech1'];
    state.players[0]!.advTechTiles = [{ id, covers: 'tech1' }];
    return state;
  }

  it('建矿、改造步和盖亚殖民都计当前科技触发，覆盖标准片后失效', () => {
    for (const [tile, planet, expected] of [['advtech14', 'terra', 3], ['advtechlf6', 'desert', 2]] as const) {
      const state = advancedState(tile);
      const baseline = triggerState().state;
      const target = (Object.keys(state.map) as HexKey[])[1]!;
      state.map[target]!.planet = planet;
      baseline.map[target]!.planet = planet;
      const action: Action = { type: 'build-mine', hex: target };
      const expectedVp = tile === 'advtechlf6' ? 2 * terraformStepsFor(state.players[0]!, planet) : expected;
      expect(scoreAction(evalCtx(state, 0, {}), action) - scoreAction(evalCtx(baseline, 0, {}), action)).toBeCloseTo(expectedVp, 6);
    }
    const active = triggerState().state;
    active.players[0]!.techTiles = ['tech7'];
    const covered = structuredClone(active);
    covered.players[0]!.advTechTiles = [{ id: 'advtech1', covers: 'tech7' }];
    const baseline = triggerState().state;
    const target = (Object.keys(active.map) as HexKey[])[1]!;
    for (const state of [active, covered, baseline]) state.map[target]!.planet = 'gaia';
    const action: Action = { type: 'build-mine', hex: target };
    expect(scoreAction(evalCtx(active, 0, {}), action) - scoreAction(evalCtx(baseline, 0, {}), action)).toBeCloseTo(3, 6);
    expect(scoreAction(evalCtx(covered, 0, {}), action) - scoreAction(evalCtx(baseline, 0, {}), action)).toBeCloseTo(0, 6);
  });

  it('升贸易站、研究及飞船 QIC 行动计当前高级片触发', () => {
    const { source } = triggerState();
    for (const [tile, action, expected] of [
      ['advtech15', { type: 'upgrade', hex: source, to: 'ts' }, 3],
      ['advtech2', { type: 'research', track: 'terra' }, 2],
      ['advtech2', { type: 'gain-tech-tile', techTile: 'tech1', research: 'terra' }, 2],
      ['advtechlf5', { type: 'ship-action', action: 'ship-tech-tile', ship: 'rebellion', payload: { techTile: 'tech1' } }, 4],
    ] as const) {
      const state = advancedState(tile);
      const baseline = triggerState().state;
      expect(scoreAction(evalCtx(state, 0, {}), action) - scoreAction(evalCtx(baseline, 0, {}), action)).toBeCloseTo(expected, 6);
    }
  });

  it('延迟盖亚成矿按原折扣计当前建矿触发', () => {
    const state = advancedState('advtech14');
    const baseline = triggerState().state;
    const target = (Object.keys(state.map) as HexKey[])[1]!;
    state.map[target]!.planet = 'gaia';
    baseline.map[target]!.planet = 'gaia';
    const action: Action = { type: 'start-gaia-project', hex: target };
    expect(scoreAction(evalCtx(state, 0, {}), action) - scoreAction(evalCtx(baseline, 0, {}), action)).toBeCloseTo(0.9, 6);
  });
});


describe('Terraforming L5 联邦标记', () => {
  it('预设联邦标记计入本轮联邦得分', () => {
    const state = lfState();
    state.round = 1;
    state.players[0]!.research.terra = 4;
    state.board.terraformingL5Token = 'fed2';
    state.board.roundScoring[0] = 'score3';
    const tune = { research: { synergy: { round: 0 } } } as const;
    const without = researchLevelValue(evalCtx(state, 0, tune), 'terra', 5);
    state.board.roundScoring[0] = 'score4';
    const withScore = researchLevelValue(evalCtx(state, 0, tune), 'terra', 5);
    expect(withScore - without).toBeCloseTo(scoringVp(evalCtx(state, 0, tune), 'form-federation', 1, false), 6);
  });
});


describe('L4 前的高级片预期收益', () => {
  it('按真实高级片与轨道进度递增，不改变默认估值', () => {
    const state = lfState();
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[5] = 'advtech13';
    state.players[0]!.techTiles = ['tech4'];
    state.players[0]!.federationTokens = [{ id: 'fed5', flipped: false }];
    const base = evalCtx(state, 0, {});
    const tuned = evalCtx(state, 0, { research: { advancedApproachMult: 1 } });
    for (const level of [2, 3]) {
      const expected = advTechTileValue(tuned, 'advtech13') * tuned.cfg.tech.unlockMult *
        advancedTrackFit(tuned, 'advtech13', 'sci') * (level / 4);
      expect(researchLevelValue(tuned, 'sci', level) - researchLevelValue(base, 'sci', level)).toBeCloseTo(expected, 6);
    }
    expect(researchLevelValue(base, 'sci', 2)).toBe(researchLevelValue(evalCtx(state, 0), 'sci', 2));
  });
});


describe('L5 研究收入差', () => {
  const tune = { research: { synergy: { final: 0, round: 0, booster: 0, faction: 0, advanced: 0 } } } as const;

  it('科学轨 L5 获得 9 知识但失去 L4 的每轮 4 知识', () => {
    const state = lfState();
    state.players[0]!.research.sci = 4;
    const ctx = evalCtx(state, 0, tune);
    expect(researchIncomeAt(state, 'sci', 5)).toBeUndefined();
    expect(researchLevelValue(ctx, 'sci', 5)).toBeCloseTo(
      gainValue(ctx, { knowledge: 9 }) - incomeNpv(ctx, { knowledge: 4 }) + ctx.cfg.research.milestoneVp,
      6,
    );
  });

  it('经济轨 L5 扣除 LF 覆盖板 L4 的实际收入', () => {
    const state = lfState();
    state.players[0]!.research.eco = 4;
    const ctx = evalCtx(state, 0, tune);
    const previousIncome = researchIncomeAt(state, 'eco', 4)!;
    expect(researchIncomeAt(state, 'eco', 5)).toBeUndefined();
    expect(researchLevelValue(ctx, 'eco', 5)).toBeCloseTo(
      gainValue(ctx, { credits: 6, ore: 3, chargePower: 6 }) - incomeNpv(ctx, previousIncome) + ctx.cfg.research.milestoneVp,
      6,
    );
  });
});


describe('Lost Planet 联邦落点', () => {
  it('Navigation L5 在普通研究与拿板路径都计实际 1 电，默认不改变旧估值', () => {
    const state = lfState();
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[source]!.building = { type: 'ts', player: 0 };
    const target = mapNeighbors(state.map, source).find((h) => state.map[h]!.planet === 'empty' && state.map[h]!.ship === undefined)!;
    const p = state.players[0]!;
    p.research.nav = 4;
    p.federationTokens = [{ id: 'fed5', flipped: false }];
    const actions: Action[] = [
      { type: 'research', track: 'nav', flipToken: 'fed5', hex: target },
      { type: 'gain-tech-tile', techTile: 'tech4', research: 'nav', flipToken: 'fed5', lostPlanetHex: target },
    ];
    for (const action of actions) {
      const baseline = scoreAction(evalCtx(state, 0, {}), action);
      const ctx = evalCtx(state, 0, { research: { lostPlanetShapeMult: 1 } });
      expect(scoreAction(ctx, action) - baseline).toBeCloseTo(federationPlacementValue(ctx, target, 1), 6);
    }
  });
});


describe('Gaia 研究轨费用下降', () => {
  it('按现有盖亚机数量折算后续盖亚计划魔力节省，默认关闭', () => {
    const state = lfState();
    state.players[0]!.research.gaia = 2;
    state.players[0]!.gaiaformers.available = 0;
    const action: Action = { type: 'research', track: 'gaia' };
    const baseline = scoreAction(evalCtx(state, 0, {}), action);
    const ctx = evalCtx(state, 0, { research: { gaiaCostDiscountMult: 1 } });
    expect(scoreAction(ctx, action) - baseline).toBeCloseTo(2 * 0.2, 6);
    state.players[0]!.gaiaformers.available = 1;
    expect(scoreAction(ctx, action) - baseline).toBeCloseTo(2 * 2 * 0.2, 6);
  });
});


describe('本轮计分权重', () => {
  it('只放大本轮计分，不改变下一轮预期', () => {
    const state = lfState();
    state.round = 1;
    state.board.roundScoring[0] = 'score3';
    state.board.roundScoring[1] = 'score2';
    expect(scoringVp(evalCtx(state, 0, {}), 'build-mine')).toBe(2);
    expect(scoringVp(evalCtx(state, 0, { scoring: { currentRoundMult: 1.5 } }), 'build-mine')).toBe(3);
    expect(scoringVp(evalCtx(state, 0, {}), 'research')).toBe(1.6);
    expect(scoringVp(evalCtx(state, 0, { scoring: { currentRoundMult: 1.5 } }), 'research')).toBe(1.6);
  });

  it('一次性组联邦可关闭不会兑现的下轮得分', () => {
    const state = lfState();
    state.round = 1;
    state.board.roundScoring[0] = 'score3';
    state.board.roundScoring[1] = 'score4';
    expect(scoringVp(evalCtx(state, 0, {}), 'form-federation', 1, false)).toBe(0);
    expect(scoringVp(evalCtx(state, 0, {}), 'form-federation')).toBe(4);
  });
});


describe('选址分量的旧联邦禁入口径', () => {
  it('普通族排除禁入建筑，Ivits 保留扩展分量', () => {
    const state = lfState(11);
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const keys = Object.keys(state.map) as HexKey[];
    let chain: [HexKey, HexKey, HexKey, HexKey] | null = null;
    for (const f of keys) {
      for (const a of mapNeighbors(state.map, f)) {
        for (const b of mapNeighbors(state.map, a)) {
          if (b === f || mapNeighbors(state.map, f).includes(b)) continue;
          for (const c of mapNeighbors(state.map, b)) {
            if (c === a || c === f || mapNeighbors(state.map, a).includes(c) || mapNeighbors(state.map, f).includes(c)) continue;
            chain = [f, a, b, c];
            break;
          }
          if (chain !== null) break;
        }
        if (chain !== null) break;
      }
      if (chain !== null) break;
    }
    expect(chain).not.toBeNull();
    const [f, a, b, c] = chain!;
    state.map[f]!.building = { type: 'pi', player: 0 };
    state.map[f]!.federations = [0];
    state.map[a]!.building = { type: 'mine', player: 0 };
    state.map[b]!.building = { type: 'mine', player: 0 };
    state.players[0]!.federationTokens = [{ id: 'fed5', flipped: false }];
    expect(federationPlacementValue(evalCtx(state, 0, {}), c)).toBeCloseTo(fedComponentValue(2, 40), 6);

    const ivits = structuredClone(state);
    ivits.players[0]!.faction = 'ivits';
    expect(federationPlacementValue(evalCtx(ivits, 0, {}), c)).toBeCloseTo(fedComponentValue(3, 40), 6);
  });
});


describe('升级候选的目标建筑多样性', () => {
  it('实验开启时，每种目标建筑的最高静态分候选不被同域组合挤掉', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    const candidates = [
      { action: { type: 'upgrade', hex, to: 'lab', techTile: 'tech1' }, index: 0, score: 100 },
      { action: { type: 'upgrade', hex, to: 'lab', techTile: 'tech2' }, index: 1, score: 99 },
      { action: { type: 'upgrade', hex, to: 'pi' }, index: 2, score: 40 },
      { action: { type: 'upgrade', hex, to: 'ac1', techTile: 'tech3' }, index: 3, score: 30 },
      { action: { type: 'upgrade', hex, to: 'ac2', techTile: 'tech4' }, index: 4, score: 20 },
    ] satisfies { action: Action; index: number; score: number }[];
    expect(pruneCandidates(evalCtx(state, 0, { lookahead: { topK: { upgrade: 1 } } }), candidates)).toHaveLength(1);
    const kept = pruneCandidates(evalCtx(state, 0, {
      lookahead: { preserveUpgradeTargets: true, topK: { upgrade: 1 } },
    }), candidates);
    expect(kept.map((s) => s.index)).toEqual([0, 2, 3, 4]);
    expect(kept.filter((s) => s.action.type === 'upgrade' && s.action.to === 'lab')).toHaveLength(1);
  });

  it('载荷上限保留不同轨道与目标建筑，不扩大升级域 topK', () => {
    const state = lfState();
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    const candidates: { action: Action; index: number; score: number }[] = ([
      ['tech1', 'terra', 100], ['tech2', 'terra', 99], ['tech3', 'terra', 98],
      ['tech1', 'nav', 97], ['tech2', 'nav', 96], ['tech3', 'nav', 95],
    ] as const).map(([techTile, research, score], index) => ({
      action: { type: 'upgrade', hex, to: 'lab', techTile, research } as Action, index, score,
    }));
    candidates.push(
      { action: { type: 'upgrade', hex, to: 'pi' }, index: 6, score: 40 },
      { action: { type: 'upgrade', hex, to: 'ac1', techTile: 'tech4' }, index: 7, score: 30 },
    );
    expect(pruneCandidates(evalCtx(state, 0, { lookahead: { topK: { upgrade: 6 } } }), candidates))
      .toHaveLength(6);
    const kept = pruneCandidates(evalCtx(state, 0, {
      lookahead: { topK: { upgrade: 6 }, upgradePayloadCap: 2 },
    }), candidates);
    expect(kept.map((s) => s.index)).toEqual([0, 1, 3, 4, 6, 7]);
  });
});


describe('升级贴大惩罚的旧联邦禁入口径', () => {
  it('禁入建筑不改变合法升级的贴大惩罚', () => {
    const state = lfState(11);
    for (const hex of Object.values(state.map)) {
      delete hex.building;
      hex.federations = [];
    }
    const keys = Object.keys(state.map) as HexKey[];
    let chain: [HexKey, HexKey, HexKey, HexKey, HexKey] | null = null;
    for (const f of keys) {
      for (const a of mapNeighbors(state.map, f)) {
        for (const b of mapNeighbors(state.map, a)) {
          if (b === f || mapNeighbors(state.map, f).includes(b)) continue;
          for (const d of mapNeighbors(state.map, b)) {
            if (d === f || mapNeighbors(state.map, f).includes(d)) continue;
            for (const c of mapNeighbors(state.map, d)) {
              if (c === f || mapNeighbors(state.map, f).includes(c)) continue;
              chain = [f, a, b, d, c];
              break;
            }
            if (chain !== null) break;
          }
          if (chain !== null) break;
        }
        if (chain !== null) break;
      }
      if (chain !== null) break;
    }
    expect(chain).not.toBeNull();
    const [f, a, b, d, c] = chain!;
    state.map[f]!.building = { type: 'pi', player: 0 };
    state.map[f]!.federations = [0];
    state.map[a]!.building = { type: 'mine', player: 0 };
    state.map[b]!.building = { type: 'pi', player: 0 };
    state.map[d]!.building = { type: 'pi', player: 0 };
    state.map[c]!.building = { type: 'mine', player: 0 };
    state.players[0]!.federationTokens = [{ id: 'fed5', flipped: false }];
    const action: Action = { type: 'upgrade', hex: c, to: 'ts' };
    const withoutForbidden = structuredClone(state);
    delete withoutForbidden.map[a]!.building;
    expect(scoreAction(evalCtx(state, 0, {}), action)).toBeCloseTo(
      scoreAction(evalCtx(withoutForbidden, 0, {}), action), 6,
    );
  });
});


describe('AC2 额外 QIC 的真实行动出口', () => {
  function outletCtx(qic: number, mult = 1) {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.players[0]!.resources.qic = qic;
    state.players[0]!.buildings.ac2 = 1;
    state.players[0]!.shuttles.push({ ship: 'rebellion', slot: 0 });
    state.players[0]!.exploredShips.push('rebellion');
    state.board.boardActionsUsed = [];
    return evalCtx(state, 0, { upgrade: { ac2QicOutletMult: mult } });
  }

  it('只在额外 1Q 解锁叛乱号拿板时计值，默认关闭', () => {
    expect(ac2QicOutletValue(outletCtx(2))).toBeGreaterThan(0);
    expect(ac2QicOutletValue(outletCtx(3))).toBe(0);
    expect(ac2QicOutletValue(outletCtx(2, 0))).toBe(0);
  });

  it('叛乱号拿板只按一次出口结算，不按剩余轮数重复', () => {
    const ctx = outletCtx(2);
    const next = structuredClone(ctx.state);
    next.players[0]!.resources.qic++;
    next.players[0]!.buildings.ac2 = 0;
    const actions = enumerateActions(next, 0).filter((a) => a.type === 'ship-action' && a.action === 'ship-tech-tile');
    const nextCtx = evalCtx(next, 0, ctx.cfg);
    const best = Math.max(...actions.map((action) => scoreAction(nextCtx, action)));
    expect(ac2QicOutletValue(ctx)).toBeCloseTo(best * 0.6, 6);
  });

  it('额外 QIC 解锁的射程建矿只算一次，不按剩余轮数重复', () => {
    const ctx = outletCtx(0);
    const state = ctx.state;
    const me = state.players[0]!;
    me.shuttles = [{ ship: 'tfmars', slot: 0 }];
    me.exploredShips = ['tfmars'];
    me.resources = { ore: 15, credits: 15, knowledge: 15, qic: 0 };
    const own = (Object.keys(state.map) as HexKey[]).find((key) => state.map[key]!.planet === 'terra' && state.map[key]!.ship === undefined)!;
    state.map[own]!.building = { type: 'mine', player: 0 };
    me.buildings.mine = 7;
    const target = (Object.keys(state.map) as HexKey[]).find((key) => {
      if (key === own || ['empty', 'transdim', 'asteroid', 'proto', 'lost'].includes(state.map[key]!.planet) || state.map[key]!.ship !== undefined) return false;
      const distance = minDistanceToAny(state.map, [own], key);
      return distance >= 2 && distance <= 3;
    })!;
    const before = new Set([...enumerateBoardActions(state, 0), ...enumerateShipActions(state, 0)]
      .filter((action) => action.type === 'qic-action' || action.type === 'ship-action')
      .map((action) => stableStringify(action)));
    const next = structuredClone(state);
    next.players[0]!.resources.qic++;
    next.players[0]!.buildings.ac2 = 0;
    const unlocked = [...enumerateBoardActions(next, 0), ...enumerateShipActions(next, 0)].filter((action) =>
      (action.type === 'qic-action' || action.type === 'ship-action') && !before.has(stableStringify(action)));
    expect(unlocked.some((action) => action.type === 'ship-action' && action.action === 'ship-terraform-step' && action.payload?.hex === target)).toBe(true);
    const best = Math.max(...unlocked.map((action) => scoreAction(evalCtx(next, 0, ctx.cfg), action)));
    expect(ctx.roundsLeft).toBeGreaterThan(1);
    expect(ac2QicOutletValue(ctx)).toBeCloseTo(best * 0.6, 6);
  });

  it('已 Pass 玩家与总行动枚举一致，不再提供新行动出口', () => {
    const ctx = outletCtx(2);
    ctx.state.passedPlayers = [0];
    expect(ac2QicOutletValue(ctx)).toBe(0);
  });

  it('Baltaks 的信用特殊格不走 QIC 出口', () => {
    const ctx = outletCtx(2);
    ctx.state.players[0]!.faction = 'baltaks';
    expect(ac2QicOutletValue(evalCtx(ctx.state, 0, ctx.cfg))).toBe(0);
  });
});


describe('人工智能轨的叛乱号科技链', () => {
  function chainCtx(qic: number, mult = 1) {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    state.players[0]!.resources.qic = qic;
    state.players[0]!.research.int = 1;
    state.players[0]!.shuttles.push({ ship: 'rebellion', slot: 0 });
    state.players[0]!.exploredShips.push('rebellion');
    return evalCtx(state, 0, { research: { intTechChainMult: mult } });
  }

  const research: Action = { type: 'research', track: 'int' };

  it('按三 QIC 门槛折算真实科技出口，默认关闭', () => {
    expect(intTechChainValue(chainCtx(1), research)).toBeGreaterThan(0);
    expect(intTechChainValue(chainCtx(3), research)).toBe(0);
    expect(intTechChainValue(chainCtx(1, 0), research)).toBe(0);
  });

  it('没有叛乱号或已过前三轮时不预付科技链价值', () => {
    const ctx = chainCtx(1);
    ctx.state.players[0]!.exploredShips = [];
    expect(intTechChainValue(evalCtx(ctx.state, 0, ctx.cfg), research)).toBe(0);
    ctx.state.players[0]!.exploredShips = ['rebellion'];
    ctx.state.round = 4;
    expect(intTechChainValue(evalCtx(ctx.state, 0, ctx.cfg), research)).toBe(0);
  });

  it('研究行动只额外计算一次该链，其他轨道不受影响', () => {
    const ctx = chainCtx(1);
    const base = evalCtx(ctx.state, 0, { research: { intTechChainMult: 0 } });
    expect(scoredActions(ctx, [research])[0]!.score - scoredActions(base, [research])[0]!.score)
      .toBeCloseTo(intTechChainValue(ctx, research), 6);
    expect(scoredActions(ctx, [{ ...research, track: 'eco' }])[0]!.score)
      .toBeCloseTo(scoredActions(base, [{ ...research, track: 'eco' }])[0]!.score, 6);
  });
});


describe('智能轨实际解锁的 QIC 飞船行动', () => {
  function unlockCtx(qic: number, mult = 1) {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    state.players[0]!.resources = { ore: 0, credits: 0, knowledge: 15, qic };
    state.players[0]!.research = { terra: 5, int: 1, nav: 5, eco: 5, sci: 5, gaia: 5 };
    state.players[0]!.shuttles.push({ ship: 'rebellion', slot: 0 });
    state.players[0]!.exploredShips.push('rebellion');
    return evalCtx(state, 0, { research: { shipQicUnlockMult: mult } });
  }

  const research: Action = { type: 'research', track: 'int' };

  it('真实结算后只给新解锁的 QIC 行动计值，默认关闭', () => {
    expect(shipQicUnlockValue(unlockCtx(2), research)).toBeGreaterThan(0);
    expect(shipQicUnlockValue(unlockCtx(1), research)).toBe(0);
    expect(shipQicUnlockValue(unlockCtx(3), research)).toBe(0);
    expect(shipQicUnlockValue(unlockCtx(2, 0), research)).toBe(0);
    expect(shipQicUnlockValue(unlockCtx(2), { ...research, track: 'eco' })).toBe(0);
  });

  it('本轮已用该格或未登叛乱号时不预付出口', () => {
    const ctx = unlockCtx(2);
    ctx.state.board.shipActionsUsed.push('rebellion:ship-tech-tile');
    expect(shipQicUnlockValue(evalCtx(ctx.state, 0, ctx.cfg), research)).toBe(0);
    const unexplored = unlockCtx(2);
    unexplored.state.players[0]!.exploredShips = [];
    unexplored.state.players[0]!.shuttles = [];
    expect(shipQicUnlockValue(evalCtx(unexplored.state, 0, unexplored.cfg), research)).toBe(0);
  });

  it('只额外计一次新出口，且估价不消耗当前资源', () => {
    const ctx = unlockCtx(2);
    const before = structuredClone(ctx.me.resources);
    const base = evalCtx(ctx.state, 0, { research: { shipQicUnlockMult: 0 } });
    expect(scoredActions(ctx, [research])[0]!.score - scoredActions(base, [research])[0]!.score)
      .toBeCloseTo(shipQicUnlockValue(ctx, research), 6);
    expect(ctx.me.resources).toEqual(before);
  });
});

describe('Firaks 真实降级再升级循环', () => {
  function loopCtx() {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['firaks', 'terrans', 'xenos', 'geodens'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const labs = (Object.keys(state.map) as HexKey[]).slice(0, 2);
    for (const hex of labs) state.map[hex]!.building = { type: 'lab', player: 0 };
    state.players[0]!.buildings.lab = 1;
    state.players[0]!.buildings.pi = 0;
    state.players[0]!.resources.ore = 15;
    state.players[0]!.resources.credits = 15;
    state.players[0]!.resources.knowledge = 15;
    state.players[0]!.research.nav = 2;
    return state;
  }

  it('按实际后续拿片收益估值，默认关闭且他族不受影响', () => {
    const state = loopCtx();
    const ctx = evalCtx(state, 0, { leaf: { firaksAbilityMult: 1 } });
    expect(firaksRealPiValuePerRound(ctx)).toBeGreaterThan(0);
    expect(firaksRealPiValuePerRound(evalCtx(state, 0, {}))).toBe(6 * ctx.roundsLeft);
    state.players[0]!.faction = 'terrans';
    expect(firaksRealPiValuePerRound(evalCtx(state, 0, ctx.cfg))).toBe(0);
  });

  it('本轮已降级时按下一轮能力计算并扣除本轮', () => {
    const state = loopCtx();
    state.round = 4;
    const ctx = evalCtx(state, 0, { leaf: { firaksAbilityMult: 1 } });
    const full = firaksRealPiValuePerRound(ctx);
    state.players[0]!.roundAbilityUsed = ['firaks-down'];
    expect(firaksRealPiValuePerRound(evalCtx(state, 0, ctx.cfg))).toBeCloseTo(full / 2, 6);
  });
});


describe('AC1 知识收入的局部倍率', () => {
  it('只放大 AC1 的实际收入增量，不改变 AC2', () => {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.round = 1;
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'lab', player: 0 };
    state.players[0]!.buildings.lab = 2;
    state.players[0]!.resources.ore = 6;
    state.players[0]!.resources.credits = 6;
    const base = evalCtx(state, 0, { upgrade: { ac1IncomeMult: 1 } });
    const tuned = evalCtx(state, 0, { upgrade: { ac1IncomeMult: 2 } });
    const expected = 2 * tuned.cfg.resources.knowledge * tuned.roundsLeft * tuned.cfg.phase[tuned.phase].incomeMult;
    expect(scoreAction(tuned, { type: 'upgrade', hex, to: 'ac1', techTile: 'tech8', research: 'eco' }) -
      scoreAction(base, { type: 'upgrade', hex, to: 'ac1', techTile: 'tech8', research: 'eco' })).toBeCloseTo(expected, 6);
    expect(scoreAction(tuned, { type: 'upgrade', hex, to: 'ac2', techTile: 'tech8', research: 'eco' }))
      .toBeCloseTo(scoreAction(base, { type: 'upgrade', hex, to: 'ac2', techTile: 'tech8', research: 'eco' }), 6);
  });
});


describe('低额魔力行动的下一轮积蓄成本', () => {
  function savingCtx(power: number, mult = 1) {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 1;
    state.players[0]!.resources.knowledge = 0;
    state.players[0]!.booster = 'booster9';
    state.players[0]!.research.sci = 1;
    state.players[0]!.research.eco = 1;
    state.board.roundScoring[1] = 'score2';
    state.players[0]!.power.bowl1 = 0;
    state.players[0]!.power.bowl2 = 4;
    state.players[0]!.power.bowl3 = power;
    return evalCtx(state, 0, { boardAction: { powerSavingMult: mult } });
  }
  const action: Action = { type: 'power-action', action: 'power4' };

  it('只惩罚确定收入本可跨过七魔力、花费后落空的行动', () => {
    expect(powerSavingOpportunity(savingCtx(4), action)).toBeGreaterThan(0);
    expect(powerSavingOpportunity(savingCtx(4, 0), action)).toBe(0);
    expect(powerSavingOpportunity(savingCtx(1), action)).toBe(0);
  });

  it('已经有七魔力时不重复罚，并只从行动分扣一次', () => {
    expect(powerSavingOpportunity(savingCtx(7), action)).toBe(0);
    const ctx = savingCtx(4);
    const base = savingCtx(4, 0);
    expect(scoreAction(base, action) - scoreAction(ctx, action)).toBeCloseTo(powerSavingOpportunity(ctx, action), 6);
  });
});


describe('首联邦高卫星候选限制', () => {
  it('只限制首枚普通联邦，后续联邦与 Gleens 私有联邦不受影响', () => {
    const state = lfState();
    const action: Action = {
      type: 'form-federation', hexes: ['0,0'],
      satellites: ['1,0', '2,0', '3,0', '4,0', '5,0', '6,0', '7,0'], token: 'fed5',
    };
    expect(pruneCandidates(evalCtx(state, 0, {}), [{ action, index: 0, score: 1 }])).toHaveLength(1);
    const ctx = evalCtx(state, 0, { federation: { firstSatelliteCap: 6 } });
    expect(pruneCandidates(ctx, [{ action, index: 0, score: 1 }])).toHaveLength(1);
    expect(pruneCandidates(ctx, [{ action: { ...action, token: 'gleens' }, index: 0, score: 1 }])).toHaveLength(1);
    state.players[0]!.federationTokens = [{ id: 'fed5', flipped: false }];
    expect(pruneCandidates(evalCtx(state, 0, { federation: { firstSatelliteCap: 6 } }), [{ action, index: 0, score: 1 }])).toHaveLength(1);
  });

  it('只有未使用的至少 3 电后备分量才阻止高卫星首联邦', () => {
    const state = lfState();
    let chain: [HexKey, HexKey, HexKey] | null = null;
    for (const a of Object.keys(state.map) as HexKey[]) {
      for (const b of mapNeighbors(state.map, a)) {
        const c = mapNeighbors(state.map, b).find((hex) => hex !== a);
        if (c !== undefined) { chain = [a, b, c]; break; }
      }
      if (chain !== null) break;
    }
    expect(chain).not.toBeNull();
    for (const hex of chain!) state.map[hex]!.building = { type: 'mine', player: 0 };
    const ctx = evalCtx(state, 0, { federation: { firstSatelliteCap: 6 } });
    const action: Action = {
      type: 'form-federation', hexes: [],
      satellites: ['1,0', '2,0', '3,0', '4,0', '5,0', '6,0', '7,0'], token: 'fed5',
    };
    expect(pruneCandidates(ctx, [{ action, index: 0, score: 1 }])).toHaveLength(0);
    expect(pruneCandidates(ctx, [{ action: { ...action, hexes: chain! }, index: 0, score: 1 }])).toHaveLength(1);
  });
});


describe('探船后的真实行动出口', () => {
  it('已有 TS 和资源时识别 Twilight 免费升级，默认不改变探船估值', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    const hex = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[hex]!.building = { type: 'ts', player: 0 };
    state.players[0]!.resources.ore = 2;
    state.players[0]!.power.bowl3 = 3;
    expect(exploreShipActionUnlockValue(evalCtx(state, 0, {}), 'twilight')).toBe(0);
    const ctx = evalCtx(state, 0, { explore: { actionUnlockMult: 1 } });
    expect(exploreShipActionUnlockValue(ctx, 'twilight')).toBeGreaterThan(0);
    state.players[0]!.resources.ore = 4;
    expect(exploreShipActionUnlockValue(evalCtx(state, 0, {
      explore: { actionUnlockMult: 1 }, ship: { freeUpgradeLab: 0 },
    }), 'twilight')).toBe(0);
    const withoutTs = structuredClone(state);
    delete withoutTs.map[hex]!.building;
    expect(exploreShipActionUnlockValue(evalCtx(withoutTs, 0, { explore: { actionUnlockMult: 1 } }), 'twilight')).toBe(0);
  });

});


describe('Ivits 空间站候选剪枝', () => {
  it('实验关闭剪枝时保留全部空间站落点，但不放宽其他特殊行动', () => {
    const state = lfState();
    const actions = (Object.keys(state.map) as HexKey[]).slice(0, 6).map((hex): Action => ({
      type: 'special-action', action: 'ivits-sp', payload: { hex },
    }));
    actions.push({ type: 'special-action', action: 'booster4', payload: { hex: Object.keys(state.map)[0] as HexKey } });
    const candidates = actions.map((action, index) => ({ action, index, score: actions.length - index }));
    const tune = { lookahead: { topK: { special: 2 } } } as const;
    expect(pruneCandidates(evalCtx(state, 0, tune), candidates)).toHaveLength(2);
    const kept = pruneCandidates(evalCtx(state, 0, {
      lookahead: { ...tune.lookahead, pruneIvitsSpaceStations: false },
    }), candidates);
    expect(kept).toHaveLength(6);
    expect(kept.every((candidate) => candidate.action.type === 'special-action' && candidate.action.action === 'ivits-sp')).toBe(true);
    expect(kept.map((candidate) => candidate.index)).toEqual([0, 1, 2, 3, 4, 5]);
  });
});


describe('Firaks PI 候选剪枝', () => {
  it('只保留本族 PI 进入同一层前瞻，不放宽其他升级或其他族', () => {
    const state = lfState();
    state.players[0]!.faction = 'firaks';
    const hex = Object.keys(state.map)[0] as HexKey;
    const actions: Action[] = [
      { type: 'upgrade', hex, to: 'ts' },
      { type: 'upgrade', hex, to: 'lab', techTile: 'tech1', research: 'nav' },
      { type: 'upgrade', hex, to: 'pi' },
    ];
    const candidates = actions.map((action, index) => ({ action, index, score: actions.length - index }));
    const tune = { lookahead: { topK: { upgrade: 1 } } } as const;
    expect(pruneCandidates(evalCtx(state, 0, tune), candidates)).toHaveLength(1);
    const kept = pruneCandidates(evalCtx(state, 0, {
      lookahead: { ...tune.lookahead, pruneFiraksPlanetaryInstitute: false },
    }), candidates);
    expect(kept.map((candidate) => candidate.action)).toEqual([actions[0], actions[2]]);
    state.players[0]!.faction = 'terrans';
    expect(pruneCandidates(evalCtx(state, 0, {
      lookahead: { ...tune.lookahead, pruneFiraksPlanetaryInstitute: false },
    }), candidates)).toHaveLength(1);
  });
});

describe('Navigation L5 落点候选剪枝', () => {
  it('关闭剪枝时保留各入口全部 Lost Planet 落点，不放宽普通研究', () => {
    const state = lfState();
    const hexes = (Object.keys(state.map) as HexKey[]).slice(0, 4);
    const target = hexes[0]!;
    const actions: Action[] = hexes.map((hex) => ({ type: 'research', track: 'nav', hex, flipToken: 'fed1' }));
    actions.push({ type: 'research', track: 'sci' });
    actions.push(...hexes.map((lostPlanetHex): Action => ({
      type: 'upgrade', hex: target, to: 'lab', techTile: 'tech4', research: 'nav', flipToken: 'fed1', lostPlanetHex,
    })));
    actions.push(...hexes.map((lostPlanetHex): Action => ({
      type: 'ship-action', action: 'ship-upgrade-ts-lab', ship: 'twilight',
      payload: { hex: target, techTile: 'tech4', track: 'nav', flipToken: 'fed1', lostPlanetHex },
    })));
    actions.push(...hexes.map((lostPlanetHex): Action => ({
      type: 'gain-tech-tile', techTile: 'tech4', research: 'nav', flipToken: 'fed1', lostPlanetHex,
    })));
    actions.push(...hexes.map((lostPlanetHex): Action => ({
      type: 'qic-action', action: 'qic1',
      payload: { techTile: 'tech4', track: 'nav', flipToken: 'fed1', lostPlanetHex },
    })));
    const candidates = actions.map((action, index) => ({ action, index, score: actions.length - index }));
    const tune = { lookahead: { topK: { research: 1, upgrade: 1, ship: 1, misc: 1, board: 1 } } } as const;
    expect(pruneCandidates(evalCtx(state, 0, tune), candidates).map((candidate) => candidate.index))
      .toEqual([0, 5, 9, 13, 17]);
    const kept = pruneCandidates(evalCtx(state, 0, {
      lookahead: { ...tune.lookahead, pruneLostPlanetChoices: false },
    }), candidates);
    expect(kept.map((candidate) => candidate.index)).toEqual(actions.map((_, index) => index).filter((index) => index !== 4));
  });
});


describe('起始矿联合布局', () => {
  it('仅首枚起始矿比较两矿叶估值，默认不改变决策', () => {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true, turnOrder: [0, 1, 2, 3] });
    const ctx = evalCtx(state, 0, { lookahead: { setupPairFollowUp: 1 } });
    const legal = enumerateActions(state, 0);
    const before = chooseWithLookahead(evalCtx(state, 0, {}), scoredActions(evalCtx(state, 0, {}), legal));
    const after = chooseWithLookahead(ctx, scoredActions(ctx, legal));
    const chosen = after.action as Extract<Action, { type: 'place-initial-mine' }>;
    const first = applyAction(state, chosen, { assumeLegal: true });
    first.setupQueue = [0];
    first.setupStage = 'mines-2';
    const pairCtx = evalCtx(first, 0);
    const second = scoredActions(pairCtx, enumerateActions(first, 0))[0]!;
    const pair = applyAction(first, second.action, { assumeLegal: true });
    const expected = after.staticScore * ctx.cfg.lookahead.actionWeight +
      second.score * pairCtx.cfg.lookahead.actionWeight +
      pairCtx.cfg.lookahead.leafWeight * evaluateState(pair, 0);
    expect(after.value).toBeCloseTo(expected, 6);
    expect(chooseWithLookahead(evalCtx(state, 0, {}), scoredActions(evalCtx(state, 0, {}), legal)).action).toEqual(before.action);
    let secondState = applyAction(state, legal[0]!, { assumeLegal: true });
    for (let guard = 0; guard < 10 && secondState.setupQueue[0] !== 0 && secondState.phase === 'setup'; guard++) {
      const actor = secondState.setupQueue[0]!;
      secondState = applyAction(secondState, enumerateActions(secondState, actor)[0]!, { assumeLegal: true });
    }
    expect(secondState.setupStage).toBe('mines-2');
    expect(secondState.setupQueue[0]).toBe(0);
    const secondCtx = evalCtx(secondState, 0, { lookahead: { setupPairFollowUp: 1 } });
    const secondLegal = enumerateActions(secondState, 0);
    expect(secondLegal.length).toBeGreaterThan(0);
    expect(chooseWithLookahead(secondCtx, scoredActions(secondCtx, secondLegal)).value).toBeCloseTo(
      chooseWithLookahead(evalCtx(secondState, 0), scoredActions(evalCtx(secondState, 0), secondLegal)).value, 6,
    );
  });
});

describe('Xenos 第三起始矿距离约束', () => {
  it('只惩罚第三矿过近落点，不惩罚远处候选', () => {
    const state = lfState();
    for (const hex of Object.values(state.map)) delete hex.building;
    const keys = Object.keys(state.map) as HexKey[];
    const own = keys[0]!;
    state.map[own]!.building = { type: 'mine', player: 0 };
    const near = keys.find((hex) => hex !== own && minDistanceToAny(state.map, [own], hex) === 2)!;
    const far = keys.find((hex) => minDistanceToAny(state.map, [own], hex) >= 4)!;
    state.players[0]!.faction = 'xenos';
    state.players[0]!.buildings.mine = 6;
    const beforeNear = scoreAction(evalCtx(state, 0), { type: 'place-initial-mine', hex: near });
    const beforeFar = scoreAction(evalCtx(state, 0), { type: 'place-initial-mine', hex: far });
    const ctx = evalCtx(state, 0, { setup: { xenosThirdMineMinDistance: 4 } });
    expect(scoreAction(ctx, { type: 'place-initial-mine', hex: near })).toBe(beforeNear - 1000);
    expect(scoreAction(ctx, { type: 'place-initial-mine', hex: far })).toBe(beforeFar);
  });
});


describe('叛乱号标准科技期权', () => {
  it('按缺口折算真实科技净优势，直接可拿或已使用时不重复计值', () => {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true, turnOrder: [0, 1, 2, 3] });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.board.boosters = [];
    state.board.ships = state.board.ships.filter((ship) => ship.id === 'rebellion');
    state.board.ships[0]!.techTiles = ['techlf3'];
    state.board.techTiles = {};
    state.board.roundScoring[0] = 'score2';
    const p = state.players[0]!;
    p.exploredShips = ['rebellion'];
    p.shuttles = [{ ship: 'rebellion', slot: 0 }];
    p.resources = { ore: 0, credits: 0, knowledge: 0, qic: 2 };
    p.power.bowl1 = 0;
    p.power.bowl2 = 0;
    p.power.bowl3 = 0;
    for (const key of Object.keys(p.buildings) as (keyof typeof p.buildings)[]) p.buildings[key] = 0;
    p.buildings.ac2 = 1;
    const ctx = evalCtx(state, 0, { leaf: { shipTechOptionMult: 1 } });
    const projected = structuredClone(state);
    projected.players[0]!.resources.qic = 3;
    const action = scoredActions(evalCtx(projected, 0), enumerateActions(projected, 0))
      .find((candidate) => candidate.action.type === 'ship-action' && candidate.action.action === 'ship-tech-tile')!
      .action as Extract<Action, { type: 'ship-action' }>;
    const expected = scoreAction(evalCtx(projected, 0), action) * 2 / 3;
    expect(expected).toBeGreaterThan(0);
    expect(standardShipTechOption(ctx)).toBeCloseTo(expected, 6);
    expect(evaluateState(state, 0, { leaf: { shipTechOptionMult: 1 } }) - evaluateState(state, 0)).toBeCloseTo(expected, 6);
    p.resources.qic = 0;
    expect(standardShipTechOption(evalCtx(state, 0, { leaf: { shipTechOptionMult: 1 } }))).toBe(0);
    p.resources.qic = 3;
    expect(standardShipTechOption(evalCtx(state, 0, { leaf: { shipTechOptionMult: 1 } }))).toBe(0);
    p.resources.qic = 2;
    state.board.shipActionsUsed.push('rebellion:ship-tech-tile');
    expect(standardShipTechOption(evalCtx(state, 0, { leaf: { shipTechOptionMult: 1 } }))).toBe(0);
  });
});


describe('魔力换 QIC 的叛乱号科技短链', () => {
  function bridgeState(): GameState {
    const state = newGame({ playerCount: 4, seed: 7, factions: ['terrans', 'xenos', 'geodens', 'itars'], lostFleet: true, turnOrder: [0, 1, 2, 3] });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.board.boosters = [];
    state.board.ships = state.board.ships.filter((ship) => ship.id === 'rebellion');
    state.board.ships[0]!.shuttleSlots[0] = 0;
    state.board.ships[0]!.techTiles = ['tech4'];
    state.board.techTilePositions.free1 = 'tech4';
    state.board.techTiles = { tech4: 4 };
    const p = state.players[0]!;
    p.exploredShips = ['rebellion'];
    p.shuttles = [{ ship: 'rebellion', slot: 0 }];
    p.resources = { ore: 0, credits: 0, knowledge: 0, qic: 2 };
    p.power.bowl1 = 0;
    p.power.bowl2 = 0;
    p.power.bowl3 = 4;
    for (const key of Object.keys(p.buildings) as (keyof typeof p.buildings)[]) p.buildings[key] = 0;
    return state;
  }
  const tune = mergeCfg(EVAL_OVERRIDES, { lookahead: { qicTechBridge: { mult: 1, maxRound: 3 } } });
  function choose(state: GameState, overrides: Parameters<typeof evalCtx>[2]): Action {
    const ctx = evalCtx(state, 0, overrides);
    return chooseWithLookahead(ctx, scoredActions(ctx, enumerateActions(state, 0)), overrides).action;
  }

  it('缺 1Q 时真实结算兑换和科技，默认不改变决策', () => {
    const state = bridgeState();
    const conversion = enumerateActions(state, 0).find((action): action is Extract<Action, { type: 'free-conversion' }> =>
      action.type === 'free-conversion' && action.conversion === 'pw4-q')!;
    const ctx = evalCtx(state, 0, tune);
    expect(qicTechBridgeValue(ctx, conversion, tune)).not.toBeNull();
    expect(qicTechBridgeValue(evalCtx(state, 0, EVAL_OVERRIDES), conversion, EVAL_OVERRIDES)).toBeNull();
    expect(choose(state, tune)).toEqual(conversion);
    expect(choose(state, EVAL_OVERRIDES)).not.toEqual(conversion);
    const next = applyAction(state, conversion);
    const second = choose(next, tune);
    expect(second.type).toBe('ship-action');
    expect(second.type === 'ship-action' && second.action).toBe('ship-tech-tile');
    const final = applyAction(next, second);
    expect(final.players[0]!.resources.qic).toBe(0);
    expect(final.players[0]!.techTiles).toContain('tech4');
  });

  it('不足 3Q、超过轮次或未登船时不伪造科技出口', () => {
    const state = bridgeState();
    const conversion: Extract<Action, { type: 'free-conversion' }> = { type: 'free-conversion', conversion: 'pw4-q' };
    state.players[0]!.resources.qic = 1;
    expect(qicTechBridgeValue(evalCtx(state, 0, tune), conversion, tune)).toBeNull();
    state.players[0]!.resources.qic = 2;
    state.round = 4;
    expect(qicTechBridgeValue(evalCtx(state, 0, tune), conversion, tune)).toBeNull();
    state.round = 1;
    state.players[0]!.exploredShips = [];
    state.players[0]!.shuttles = [];
    state.players[0]!.resources.qic = 0;
    expect(qicTechBridgeValue(evalCtx(state, 0, tune), conversion, tune)).toBeNull();
  });

  it('真实负价与兑换后的建矿负担能力一致', () => {
    const state = bridgeState();
    const conversion: Extract<Action, { type: 'free-conversion' }> = { type: 'free-conversion', conversion: 'pw4-q' };
    state.players[0]!.resources.ore = 1;
    state.players[0]!.resources.credits = 2;
    const real = mergeCfg(tune, { lookahead: { freeConversionFloor: null } });
    expect(scoreAction(evalCtx(state, 0, real), conversion)).toBeCloseTo(-3.2, 6);
    expect(scoreAction(evalCtx(state, 0, tune), conversion)).toBeCloseTo(-0.1, 6);
    expect(qicTechBridgeValue(evalCtx(state, 0, real), conversion, real)!.value -
      qicTechBridgeValue(evalCtx(state, 0, tune), conversion, tune)!.value).toBeCloseTo(-3.1, 6);
    state.players[0]!.resources.ore = 1;
    state.players[0]!.resources.credits = 2;
    expect(scoreAction(evalCtx(state, 0, tune), { type: 'free-conversion', conversion: 'o-t' })).toBeCloseTo(-0.5, 6);
  });
});


describe('Baltaks 起始盖亚期权', () => {
  it('只在该族L1→L2且前三轮生效，所有研究入口共用', () => {
    const state = lfState();
    const p = state.players[0]!;
    p.faction = 'baltaks';
    p.research.gaia = 1;
    const base = researchLevelValue(evalCtx(state, 0, {}), 'gaia', 2);
    const tuned = researchLevelValue(evalCtx(state, 0, { research: { startingGaiaOption: 16 } }), 'gaia', 2);
    expect(tuned - base).toBe(16);
    expect(researchLevelValue(evalCtx(state, 0, { research: { startingGaiaOption: 16 } }), 'gaia', 3) -
      researchLevelValue(evalCtx(state, 0, {}), 'gaia', 3)).toBe(0);
    state.round = 4;
    expect(researchLevelValue(evalCtx(state, 0, { research: { startingGaiaOption: 16 } }), 'gaia', 2) -
      researchLevelValue(evalCtx(state, 0, {}), 'gaia', 2)).toBe(0);
    state.round = 1;
    p.faction = 'terrans';
    expect(researchLevelValue(evalCtx(state, 0, { research: { startingGaiaOption: 16 } }), 'gaia', 2) -
      researchLevelValue(evalCtx(state, 0, {}), 'gaia', 2)).toBe(0);
  });
});


describe('建矿的贸易站邻接折扣预期', () => {
  it('复用真实折扣费用，并排除远点、建满和末轮', () => {
    const state = lfState();
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    for (const hex of Object.values(state.map)) delete hex.building;
    const source = (Object.keys(state.map) as HexKey[])[0]!;
    state.map[source]!.planet = 'terra';
    state.map[source]!.building = { type: 'mine', player: 0 };
    const near = mapNeighbors(state.map, source)[0]!;
    state.map[near]!.planet = 'terra';
    const opponent = mapNeighbors(state.map, near).find((hex) => hex !== source)!;
    state.map[opponent]!.planet = 'terra';
    state.map[opponent]!.building = { type: 'mine', player: 1 };
    const far = (Object.keys(state.map) as HexKey[]).find((hex) =>
      hex !== source && hex !== near && hex !== opponent && state.map[hex]!.planet === 'terra' &&
      hexesWithin(state.map, opponent, 2).every((h) => state.map[h]!.building?.player !== 1),
    )!;
    state.players[0]!.research.nav = 5;
    Object.assign(state.players[0]!.resources, { ore: 15, credits: 15, knowledge: 15, qic: 7 });
    const tune = { mine: { tsDiscountMult: 0.5 } } as const;
    const score = (hex: HexKey, overrides: Parameters<typeof evalCtx>[2]): number =>
      scoreAction(evalCtx(state, 0, overrides), { type: 'build-mine', hex });
    expect(score(near, tune) - score(near, {})).toBeCloseTo(1.5, 6);
    expect(score(far, tune)).toBeCloseTo(score(far, {}), 6);
    state.players[0]!.buildings.ts = 0;
    expect(score(near, tune)).toBeCloseTo(score(near, {}), 6);
    state.round = 6;
    expect(score(near, tune)).toBeCloseTo(score(near, {}), 6);
  });
});
