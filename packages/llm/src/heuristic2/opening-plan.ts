import {
  applyAction,
  BUILDING_COST,
  countUnits,
  ROUND_SCORING,
  UPGRADE_CHAIN,
  UPGRADE_CHAIN_BESCODS,
  stableStringify,
  upgradeCost,
  type Action,
  type GameState,
  type PlayerIndex,
  type PlayerState,
} from '@gaia/engine';
import type { ScoredAction } from './lookahead.js';

export type OpeningPlanId = 'academy-engine' | 'planetary-institute-engine' | 'mine-spread';

export interface OpeningPlanAssessment {
  id: OpeningPlanId;
  progress: number;
  complete: boolean;
  viable: boolean;
  priority: number;
}

export function openingPlanApplies(state: GameState, onlyWithFederationScoring = false): boolean {
  return state.phase === 'action' && state.round <= 2 && state.pending === null && state.turnHold === null &&
    (!onlyWithFederationScoring || state.board.roundScoring.includes('score4'));
}

function nextBuilding(player: PlayerState, id: OpeningPlanId): 'mine' | UpgradeBuilding | null {
  if (id === 'mine-spread') return 8 - player.buildings.mine < 5 ? 'mine' : null;
  if (id === 'planetary-institute-engine') return player.buildings.pi > 0 ? 'pi' : null;
  if (player.buildings.ac1 === 0 || player.buildings.ac2 === 0) return null;
  return player.buildings.ac1 > 0 ? 'ac1' : 'ac2';
}

function planProgress(state: GameState, seat: PlayerIndex, id: OpeningPlanId): number {
  const player = state.players[seat]!;
  if (id === 'mine-spread') return Math.min(1, countUnits(state, seat, 'mine') / 5);
  if (id === 'planetary-institute-engine') {
    if (player.buildings.pi === 0) return 1;
    return countUnits(state, seat, 'ts') > 0 ? 0.4 : 0;
  }
  if (player.buildings.ac1 === 0 || player.buildings.ac2 === 0) return 1;
  if (countUnits(state, seat, 'lab') > 0) return 0.67;
  return countUnits(state, seat, 'ts') > 0 ? 0.33 : 0;
}

function planComplete(state: GameState, seat: PlayerIndex, id: OpeningPlanId): boolean {
  return nextBuilding(state.players[seat]!, id) === null;
}

function planViable(state: GameState, seat: PlayerIndex, id: OpeningPlanId): boolean {
  if (planComplete(state, seat, id)) return true;
  if (state.round > 2) return false;
  if (id === 'mine-spread') return true;
  const buildings = countUnits(state, seat, 'mine') + countUnits(state, seat, 'ts') +
    (id === 'academy-engine' ? countUnits(state, seat, 'lab') : 0);
  return buildings > 0;
}

type UpgradeBuilding = 'ts' | 'lab' | 'pi' | 'ac1' | 'ac2';

function cheapestUpgradeCost(state: GameState, seat: PlayerIndex, to: UpgradeBuilding): { ore: number; credits: number } {
  const chain = state.players[seat]!.faction === 'bescods' ? UPGRADE_CHAIN_BESCODS : UPGRADE_CHAIN;
  let best: { ore: number; credits: number } | null = null;
  for (const [hex, cell] of Object.entries(state.map)) {
    const building = cell.building;
    if (building?.player !== seat || !chain[building.type].includes(to)) continue;
    const cost = upgradeCost(state, seat, hex as Parameters<typeof upgradeCost>[2], to);
    if (best === null || cost.credits < best.credits || (cost.credits === best.credits && cost.ore < best.ore)) best = cost;
  }
  return best ?? (to === 'ac1' || to === 'ac2' ? BUILDING_COST.academy : BUILDING_COST[to]);
}

function planCost(state: GameState, seat: PlayerIndex, id: OpeningPlanId): { ore: number; credits: number } {
  const next = nextBuilding(state.players[seat]!, id);
  if (next === null) return { ore: 0, credits: 0 };
  if (next === 'mine') return BUILDING_COST.mine;
  return cheapestUpgradeCost(state, seat, next);
}

function affordability(cost: { ore: number; credits: number }, player: PlayerState): number {
  const ratios = [
    cost.ore > 0 ? Math.min(1, player.resources.ore / cost.ore) : 1,
    cost.credits > 0 ? Math.min(1, player.resources.credits / cost.credits) : 1,
  ];
  return Math.min(...ratios);
}

function roundBoost(state: GameState, id: OpeningPlanId): number {
  const tile = state.board.roundScoring[state.round - 1];
  if (tile === undefined) return 0;
  const trigger = ROUND_SCORING[tile].trigger.on;
  const relevant = id === 'mine-spread'
    ? new Set(['build-mine', 'build-mine-new-sector', 'build-mine-new-planet-type', 'build-mine-gaia'])
    : new Set(id === 'academy-engine' ? ['build-lab', 'upgrade-pi-academy'] : ['upgrade-pi-academy']);
  return relevant.has(trigger) ? ROUND_SCORING[tile].trigger.vp * 0.15 : 0;
}

function factionModifier(state: GameState, seat: PlayerIndex, id: OpeningPlanId): number {
  const faction = state.players[seat]!.faction;
  if (faction === 'xenos') return id === 'mine-spread' ? 0 : id === 'planetary-institute-engine' ? 0.25 : 0.15;
  if (faction === 'hadsch-hallas') return id === 'planetary-institute-engine' ? 0.35 : id === 'academy-engine' ? 0.15 : 0;
  return 0;
}

export function assessOpeningPlan(state: GameState, seat: PlayerIndex, id: OpeningPlanId): OpeningPlanAssessment {
  const player = state.players[seat]!;
  const progress = planProgress(state, seat, id);
  const afford = affordability(planCost(state, seat, id), player);
  const base = id === 'academy-engine' ? 3.1 : id === 'planetary-institute-engine' ? 2.8 : 2.7;
  const progressWeight = id === 'academy-engine' || id === 'planetary-institute-engine' ? 1.2 : 1;
  const affordWeight = id === 'academy-engine' ? 1.4 : id === 'planetary-institute-engine' ? 1.35 : 1.25;
  return {
    id,
    progress,
    complete: planComplete(state, seat, id),
    viable: planViable(state, seat, id),
    priority: base + progress * progressWeight + afford * affordWeight + roundBoost(state, id) + factionModifier(state, seat, id),
  };
}

export function selectOpeningPlan(
  state: GameState,
  seat: PlayerIndex,
  retained: OpeningPlanId | null,
  allowMineSpread = true,
): OpeningPlanId | null {
  const assessments = (['academy-engine', 'planetary-institute-engine', 'mine-spread'] as const)
    .filter((id) => allowMineSpread || id !== 'mine-spread')
    .map((id) => assessOpeningPlan(state, seat, id))
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  const best = assessments.find((candidate) => candidate.viable && !candidate.complete) ?? null;
  if (retained === null || (!allowMineSpread && retained === 'mine-spread')) return best?.id ?? null;
  const current = assessOpeningPlan(state, seat, retained);
  if (!current.viable || current.complete) return best?.id ?? null;
  if (best !== null && best.id !== retained && best.priority >= current.priority + 1.25) return best.id;
  return retained;
}

export function openingPlanBudget(state: GameState, seat: PlayerIndex, id: OpeningPlanId): { ore: number; credits: number } {
  const player = state.players[seat]!;
  if (planComplete(state, seat, id)) return { ore: 0, credits: 0 };
  if (id === 'mine-spread') {
    const remaining = Math.max(0, Math.min(3, 5 - countUnits(state, seat, 'mine')));
    return { ore: remaining * BUILDING_COST.mine.ore, credits: remaining * BUILDING_COST.mine.credits };
  }
  const buildings: UpgradeBuilding[] = [];
  if (id === 'planetary-institute-engine') {
    if (countUnits(state, seat, 'ts') === 0) buildings.push('ts');
    buildings.push('pi');
  } else {
    if (countUnits(state, seat, 'ts') === 0) buildings.push('ts');
    if (countUnits(state, seat, 'lab') === 0) buildings.push('lab');
    buildings.push(player.buildings.ac1 > 0 ? 'ac1' : 'ac2');
  }
  return buildings.reduce((total, building) => {
    const cost = cheapestUpgradeCost(state, seat, building);
    return { ore: total.ore + cost.ore, credits: total.credits + cost.credits };
  }, { ore: 0, credits: 0 });
}

export function openingPlanBudgetCoverage(state: GameState, seat: PlayerIndex, id: OpeningPlanId): number {
  const budget = openingPlanBudget(state, seat, id);
  if (budget.ore === 0 && budget.credits === 0) return 1;
  const resources = state.players[seat]!.resources;
  return (Math.min(1, resources.ore / Math.max(1, budget.ore)) + Math.min(1, resources.credits / Math.max(1, budget.credits))) / 2;
}

function reserveShortfall(state: GameState, seat: PlayerIndex, id: OpeningPlanId): number {
  const player = state.players[seat]!;
  const cost = planCost(state, seat, id);
  return Math.max(0, cost.ore - player.resources.ore) * 0.8 + Math.max(0, cost.credits - player.resources.credits) * 0.22;
}

export function openingPlanBonus(state: GameState, seat: PlayerIndex, id: OpeningPlanId, action: Action, productiveAlternative: boolean, includeEconomy = false): number {
  if (action.type === 'free-conversion' || action.type === 'burn' || action.type === 'charge' ||
    action.type === 'decline-charge' || action.type === 'confirm-turn') return 0;
  let next: GameState;
  try {
    next = applyAction(state, action, { assumeLegal: true });
  } catch {
    return 0;
  }
  const before = assessOpeningPlan(state, seat, id);
  const after = assessOpeningPlan(next, seat, id);
  const reserveDelta = reserveShortfall(next, seat, id) - reserveShortfall(state, seat, id);
  const economy = includeEconomy
    ? (openingPlanBudgetCoverage(next, seat, id) - openingPlanBudgetCoverage(state, seat, id)) * 6
    : 0;
  return (after.progress - before.progress) * 14 - reserveDelta * 0.8 - Math.max(0, reserveDelta) * 1.6 +
    (!before.complete && after.complete ? 4 : 0) - (action.type === 'pass' && productiveAlternative ? 8 : 0) + economy;
}

export function adjustOpeningPlan(
  state: GameState,
  seat: PlayerIndex,
  retained: OpeningPlanId | null,
  scored: readonly ScoredAction[],
  includeEconomy = false,
  allowMineSpread = true,
): { plan: OpeningPlanId | null; scored: ScoredAction[] } {
  if (!openingPlanApplies(state, false)) return { plan: retained, scored: [...scored] };
  const plan = selectOpeningPlan(state, seat, retained, allowMineSpread);
  if (plan === null) return { plan, scored: [...scored] };
  const productive = scored.some((candidate) => {
    if (candidate.action.type === 'pass' || candidate.action.type === 'free-conversion' || candidate.action.type === 'burn') return false;
    try {
      const next = applyAction(state, candidate.action, { assumeLegal: true });
      return planProgress(next, seat, plan) > planProgress(state, seat, plan) ||
        reserveShortfall(next, seat, plan) < reserveShortfall(state, seat, plan);
    } catch {
      return false;
    }
  });
  const bonuses = new Map(scored.map((candidate) => [
    stableStringify(candidate.action),
    openingPlanBonus(state, seat, plan, candidate.action, productive, includeEconomy),
  ]));
  return {
    plan,
    scored: scored.map((candidate) => ({ ...candidate, score: candidate.score + (bonuses.get(stableStringify(candidate.action)) ?? 0) }))
      .sort((a, b) => b.score - a.score || stableStringify(a.action).localeCompare(stableStringify(b.action)) || a.index - b.index),
  };
}
