import {
  ADV_TECH_TILES, applyAction, applyGain, BOOSTERS, cashOutVp, createFederationQuote, countUnits, enumerateBuildMine, enumerateResearch,
  federationSatelliteBudget, FEDERATION_TOKENS, gainPowerTokensToBowl3, gainResources, moveGaiaPowerToBowl, powerTokensInCycle, RESEARCH_TRACKS,
  roundPassVp, ROUND_SCORING, SHIP_ACTIONS,
  TECH_TILES, previewActionCharge, stableStringify, type Action, type BoosterId, type CountUnit, type GameState, type PlayerIndex, type ResourceGain,
} from '@gaia/engine';
import { remainingResearchValue } from './research-budget.js';
import { afterOwnAction } from './upgrade-chain.js';
import { totalIncome } from './values.js';

const quotesByDecision = new WeakMap<GameState, ReturnType<typeof createFederationQuote>>();

/** 第六轮没有下一次收入。Gleens 的行动侧还会改变之后每笔 QIC 的结算。 */
export function finalAcademyAction(
  state: GameState, seat: PlayerIndex, legal: readonly Action[], selected: Action,
): Action | undefined {
  const p = state.players[seat]!;
  if (!state.config.lostFleet || state.round !== 6 || selected.type !== 'upgrade' || selected.to !== 'ac1' ||
      p.buildings.ac1 !== 1 || p.buildings.ac2 !== 1 || p.faction === 'gleens') return;
  const key = stableStringify({ ...selected, to: 'ac2' });
  return legal.find(a => a.type === 'upgrade' && a.to === 'ac2' && stableStringify(a) === key);
}

/** 末轮原定 Pass 时，比较七分科技片的实付费用、升轨以及建筑改变后的 Pass 和终局计分。 */
export function pointTileBeforeFinalPass(state: GameState, seat: PlayerIndex, legal: readonly Action[]): Action | null {
  if (!state.config.lostFleet || state.phase !== 'action' || state.round !== 6 ||
      state.pending !== null || state.turnHold !== null) return null;
  let best: Action | null = null;
  let bestVp: number | undefined;
  for (const action of legal) {
    const tile = action.type === 'upgrade' ? action.techTile :
      action.type === 'ship-action' || action.type === 'qic-action' ? action.payload?.techTile : undefined;
    if (tile !== 'tech4') continue;
    const next = applyAction(state, action, { assumeLegal: true });
    if (next.pending !== null && next.pending.kind !== 'charge') continue;
    bestVp ??= cashOutVp(state, seat);
    const vp = cashOutVp(next, seat);
    if (vp > bestVp) {
      bestVp = vp;
      best = action;
    }
  }
  return best;
}

/** 矿已用尽时，按升站与重新建矿的实付费用比较两手后的终局分。 */
export function tradingStationBeforeFinalPass(state: GameState, seat: PlayerIndex, legal: readonly Action[]): Action | null {
  if (!state.config.lostFleet || state.round !== 6 || state.phase !== 'action' ||
      state.pending !== null || state.turnHold !== null || state.players[seat]!.buildings.mine !== 0) return null;
  let best: Action | null = null;
  let bestVp = cashOutVp(state, seat);
  for (const action of legal) {
    const station = (action.type === 'upgrade' && action.to === 'ts') ||
      (action.type === 'ship-action' && action.action === 'ship-upgrade-mine-ts');
    if (!station) continue;
    const next = afterOwnAction(state, seat, action);
    if (next === null || next.players[seat]!.buildings.mine !== 1) continue;
    const stationVp = cashOutVp(next, seat);
    for (const mine of enumerateBuildMine(next, seat)) {
      const built = applyAction(next, mine, { assumeLegal: true });
      if (built.pending !== null && built.pending.kind !== 'charge') continue;
      const vp = cashOutVp(built, seat);
      if (vp > bestVp && vp > stationVp) {
        best = action;
        bestVp = vp;
      }
    }
  }
  return best;
}

export function federationQuoteFor(root: GameState): ReturnType<typeof createFederationQuote> {
  let quote = quotesByDecision.get(root);
  if (quote === undefined) {
    quote = createFederationQuote();
    quotesByDecision.set(root, quote);
  }
  return quote;
}

/** 暮光号重结算一次已持有的标记。知识、矿、钱按终局资源折分，退回的 QIC 可继续付船费。 */
function rescoreOptions(state: GameState, seat: PlayerIndex): { value: number; qicRefund: number }[] {
  const player = state.players[seat]!;
  if (!player.shuttles.some(s => s.ship === 'twilight') || state.board.shipActionsUsed.includes('twilight:ship-rescore-fed')) return [];
  const price = SHIP_ACTIONS['ship-rescore-fed'].cost.qic!;
  const before = player.resources;
  return [...new Set(player.federationTokens.map(t => t.id))].map(id => {
    const token = FEDERATION_TOKENS[id];
    if (!token.other) return { value: token.vp - price / 3, qicRefund: 0 };
    const after = { ...before };
    gainResources({ ...player, resources: after }, token.other);
    const qicRefund = after.qic - before.qic;
    const resources = (after.credits - before.credits) + (after.ore - before.ore) +
      (after.knowledge - before.knowledge) + qicRefund;
    return { value: token.vp + (resources - price) / 3, qicRefund };
  });
}

type CountMemo = Map<CountUnit, number>;

/** 仅在单次 closingValue/endgameValue 调用内复用（期间地图不发生任何写入），无跨局面陈旧风险。 */
function counted(state: GameState, seat: PlayerIndex, unit: CountUnit, memo: CountMemo): number {
  const hit = memo.get(unit);
  if (hit !== undefined) return hit;
  const n = countUnits(state, seat, unit);
  memo.set(unit, n);
  return n;
}

/** 按当前资金和版图估算联邦、研究与船上的计分行动。 */
export function endgameValue(
  state: GameState, seat: PlayerIndex, root = state, researchBudget = true, futureMult = 0.7, oreSatelliteMult = 0,
  memo: CountMemo = new Map(),
): number {
  const vp = cashOutVp(state, seat);
  if (state.phase === 'game-over' || state.passedPlayers.includes(seat)) return vp;
  const p = state.players[seat]!;
  const scoringId = state.board.roundScoring[state.round - 1];
  const tile = scoringId === undefined ? null : ROUND_SCORING[scoringId].trigger;
  const roundFed = tile?.on === 'form-federation' ? tile.vp : 0;
  let fed = 0;
  const quote = federationQuoteFor(root);
  const federation = quote(state, seat);
  if (federation !== null) {
    const cost = p.faction === 'ivits' ? federation.satellites / 3 :
      Math.max(0, federation.satellites - p.power.bowl1) / 3;
    for (const token of federation.tokens) fed = Math.max(fed, FEDERATION_TOKENS[token].vp + roundFed - cost);
  } else if (oreSatelliteMult > 0 && p.faction !== 'ivits') {
    const geo = quote(state, seat, Infinity);
    if (geo !== null) {
      const cycle = powerTokensInCycle(p, state.config.powerTokenRules);
      const missing = Math.max(0, geo.satellites - federationSatelliteBudget(state, seat));
      if (missing > 0 && p.resources.ore >= missing) {
        const tokenCost = Math.max(0, Math.min(geo.satellites, cycle) - p.power.bowl1) / 3;
        const cost = tokenCost + missing / 3;
        for (const token of geo.tokens) {
          fed = Math.max(fed, (FEDERATION_TOKENS[token].vp + roundFed - cost) * oreSatelliteMult);
        }
      }
    }
  }
  const researchBonus = (tile?.on === 'research' ? tile.vp : 0) + p.advTechTiles.reduce((n, t) => {
    const e = ADV_TECH_TILES[t.id].effect;
    return n + (e.kind === 'trigger' && e.on === 'research' ? e.gain?.vp ?? 0 : 0);
  }, 0);
  const scores: number[] = [];
  for (const [shipId, space] of [['tfmars', 'ship-vp-per-tech'], ['eclipse', 'ship-vp-per-planet']] as const) {
    if (!p.shuttles.some(s => s.ship === shipId) || state.board.shipActionsUsed.includes(shipId + ':' + space)) continue;
    const { effect, cost } = SHIP_ACTIONS[space];
    const qic = cost.qic!;
    if (effect.kind === 'vp-per-standard-tech-tile') scores.push(effect.base + effect.perTile * counted(state, seat, 'standard-tech-tile', memo) - qic / 3);
    if (effect.kind === 'vp-per-planet-type') scores.push(effect.base + effect.perType * counted(state, seat, 'planet-type', memo) - qic / 3);
  }
  scores.sort((a, b) => b - a);
  const shipValue = (qic: number) => (qic >= 2 ? scores[0] ?? 0 : 0) + (qic >= 4 ? scores[1] ?? 0 : 0);
  if (researchBudget && root.round === 6) {
    const satelliteCost = p.faction === 'ivits' ? federation?.satellites ?? 0 : 0;
    const price = SHIP_ACTIONS['ship-rescore-fed'].cost.qic!;
    const rewards = rescoreOptions(state, seat);
    const shipActions = (qic: number): number => {
      let best = shipValue(qic);
      if (qic >= price) {
        for (const reward of rewards) best = Math.max(best, reward.value + shipValue(qic - price + reward.qicRefund));
      }
      return best;
    };
    const otherActions = (qic: number) => Math.max(
      shipActions(qic), qic >= satelliteCost ? fed + shipActions(qic - satelliteCost) : 0,
    );
    return vp + futureMult * remainingResearchValue(state, seat, researchBonus, roundFed, otherActions);
  }
  let research = 0;
  const tracks = new Set(enumerateResearch(state, seat).flatMap(a => a.type === 'research' ? [a.track] : []));
  for (const track of tracks) {
    const next = p.research[track] + 1;
    const effect = RESEARCH_TRACKS[track].levels[next - 1]!;
    const fedToken = effect.grantsPresetFederationToken ? state.board.terraformingL5Token : null;
    const payoff = (next >= 3 ? 4 : 0) + (effect.once?.vp ?? 0) + researchBonus +
      (effect.vpPerGaiaPlanet ?? 0) * counted(state, seat, 'gaia-planet', memo) +
      (fedToken === null ? 0 : FEDERATION_TOKENS[fedToken].vp + roundFed);
    research = Math.max(research, payoff - 4 / 3);
  }
  const ship = shipValue(p.resources.qic);
  return vp + futureMult * (research + (p.faction === 'ivits' ? Math.max(fed, ship) : fed + ship));
}

/** 尚未 Pass 时，从当前池估计最后一轮的推进片。优先按现有建筑能获得的分数，辅以一次收入。 */
function projectedBooster(state: GameState, seat: PlayerIndex, memo: CountMemo): BoosterId | null {
  let best = state.players[seat]!.booster;
  let bestValue = -Infinity;
  for (const id of state.board.boosters) {
    const { income, passVp } = BOOSTERS[id];
    const points = passVp === undefined ? 0 : passVp.vp * counted(state, seat, passVp.per, memo);
    const resources = (income.credits ?? 0) + 2 * (income.ore ?? 0) + 3 * (income.qic ?? 0) +
      2 * (income.knowledge ?? 0) + (income.chargePower ?? 0) / 2;
    const value = points + resources / 3;
    if (value > bestValue) { best = id; bestValue = value; }
  }
  return best;
}

/** 末轮仍能兑现的个人行动。资源按引擎上限入库，充能按当前魔力碗结算。 */
function withPrivateResourceActions(state: GameState, seat: PlayerIndex): GameState {
  if (!state.config.lostFleet || state.phase === 'game-over' || state.passedPlayers.includes(seat)) return state;
  const p = state.players[seat]!;
  const gains: ResourceGain[] = [];
  if (p.buildings.ac2 === 0 && !p.specialUsed.includes('ac2')) {
    gains.push(p.faction === 'baltaks' ? { credits: 4 } : { qic: 1 });
  }
  if (p.techTiles.includes('tech9') && !p.specialUsed.includes('tech9') && !p.advTechTiles.some(t => t.covers === 'tech9')) {
    gains.push(TECH_TILES.tech9.effect.gain!);
  }
  for (const tile of p.advTechTiles) {
    const effect = ADV_TECH_TILES[tile.id].effect;
    if (effect.kind === 'special' && effect.action && effect.gain && !p.specialUsed.includes(effect.action)) {
      gains.push(effect.gain);
    }
  }
  if (gains.length === 0) return state;
  const projected = { ...state, players: [...state.players] };
  projected.players[seat] = { ...p, resources: { ...p.resources }, power: { ...p.power }, powerStats: { ...p.powerStats } };
  for (const gain of gains) {
    if (gain.chargePower) {
      const { chargePower, ...rest } = gain;
      const owner = projected.players[seat]!;
      applyGain(projected, seat, rest);
      owner.power = previewActionCharge(owner, chargePower, state.config.taklonsChargeRules ?? 'legacy').power;
    } else {
      applyGain(projected, seat, gain);
    }
  }
  return projected;
}

/** R5 按当前版图估算下次收入并刷新船格和个人行动。对手占位和建筑保持在当前状态。 */
export function closingValue(
  state: GameState, seat: PlayerIndex, root = state, researchBudget = true, privateActions = false, futureMult = 0.7, oreSatelliteMult = 0,
): number {
  const memo: CountMemo = new Map();
  if (state.round === 6) {
    return endgameValue(privateActions ? withPrivateResourceActions(state, seat) : state, seat, root, researchBudget, futureMult, oreSatelliteMult, memo);
  }
  const p = state.players[seat]!;
  const passed = state.passedPlayers.includes(seat);
  const player = {
    ...p, vp: p.vp + (passed ? 0 : roundPassVp(state, seat)),
    booster: passed ? p.booster : projectedBooster(state, seat, memo), specialUsed: [],
    resources: { ...p.resources }, power: { ...p.power }, powerStats: { ...p.powerStats }, gaiaformers: { ...p.gaiaformers },
  };
  const projected: GameState = {
    ...state, round: 6, passedPlayers: [], players: [...state.players],
    board: { ...state.board, shipActionsUsed: [], boardActionsUsed: [] },
  };
  projected.players[seat] = player;
  applyGain(projected, seat, totalIncome(projected, player));
  gainPowerTokensToBowl3(player, 2 * player.artifacts.filter(a => a.id === 'art-pwt').length);
  moveGaiaPowerToBowl(player, player.faction === 'terrans' ? 'bowl2' : 'bowl1');
  player.gaiaformers.available += player.gaiaformers.inGaia;
  player.gaiaformers.inGaia = 0;
  return endgameValue(privateActions ? withPrivateResourceActions(projected, seat) : projected, seat, root, researchBudget, futureMult, oreSatelliteMult, memo);
}
