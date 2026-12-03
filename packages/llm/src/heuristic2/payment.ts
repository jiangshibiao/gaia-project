import {
  applyAction, BOARD_ACTIONS, BUILDING_COST, cashOutVp, computeMineTarget, enumerateActions, enumerateBoardActions, enumerateFreeActions,
  enumerateFormFederation, enumerateInspectArtifact, enumerateResearch, enumerateShipActions, enumerateUpgrade, federationSatelliteBudget,
  finalResourceVp, FREE_CONVERSIONS, gainResources, IllegalActionError, INSPECT_ARTIFACT_COST_POWER, MAX_CREDITS, MAX_ORE, lostPlanetAccess, powerTokensInCycle, rangeSources,
  SHIP_ACTIONS, SHIP_ACTION_SPACES, spendablePower,
  upgradeCost, type Action, type GameState, type HexKey, type Resources,
} from '@gaia/engine';
import { closingValue, federationQuoteFor } from './endgame.js';
import type { EvalCtx } from './context.js';
import { pruneCandidates, reportEvalError, safeScore, type ScoredAction } from './lookahead.js';
import { rawFreeConversionValue } from './score.js';
import { lostPlanetFees } from './research-budget.js';
import { totalIncome } from './values.js';

type Free = Extract<Action, { type: 'free-conversion' | 'burn' }>;

/** 按选好的推进片计算下轮收入，只卖会超过矿库上限且钱库还能收下的矿。 */
export function sellOverflowOreBeforeIncome(ctx: EvalCtx, legal: Action[], selected: Action): Action[] | null {
  const { state, me } = ctx;
  if (selected.type !== 'pass' || selected.booster === null || !state.config.lostFleet || state.round >= 6 ||
      state.phase !== 'action' || state.pending !== null || state.turnHold !== null) return null;

  // 从空库存结算一次收入，使格伦人的 QIC 折矿也遵循引擎规则。
  const receipt = { ...me, booster: selected.booster, resources: { ore: 0, knowledge: 0, credits: 0, qic: 0 } };
  gainResources(receipt, totalIncome(state, receipt));
  const creditRoom = MAX_CREDITS - me.resources.credits - receipt.resources.credits;
  const overflow = me.resources.ore + receipt.resources.ore - MAX_ORE;
  const count = Math.min(creditRoom, me.resources.ore, overflow);
  if (count <= 0) return null;
  const sale = legal.find(a => a.type === 'free-conversion' && a.conversion === 'o-c' && (a.times ?? 1) === 1);
  return sale ? [...Array<Action>(count).fill(sale), selected] : null;
}

/** QIC 在终局自动折矿。先把挤占矿库的矿换成钱，取达到最高资源分所需的最少兑换次数。 */
export function sellOverflowOreAtFinalPass(ctx: EvalCtx, legal: Action[], selected: Action): Action[] | null {
  if (selected.type !== 'pass' || ctx.state.round !== 6 || !ctx.state.config.lostFleet) return null;
  const player = ctx.me;
  const { ore, credits, qic } = player.resources;
  const limit = Math.min(ore, ore + qic - MAX_ORE, MAX_CREDITS - credits);
  if (limit <= 0) return null;
  const sale = legal.find(a => a.type === 'free-conversion' && a.conversion === 'o-c');
  if (!sale) return null;

  let best = finalResourceVp(player);
  let count = 0;
  for (let sold = 1; sold <= limit; sold++) {
    const resources = { ...player.resources, ore: ore - sold, credits: credits + sold };
    const vp = finalResourceVp({ ...player, resources });
    if (vp > best) {
      best = vp;
      count = sold;
    }
  }
  return count > 0 ? [...Array<Action>(count).fill(sale), selected] : null;
}

function canRecoverPower(ctx: EvalCtx, action: Action): boolean {
  const track = action.type === 'research' ? action.track : action.type === 'upgrade' ? action.research :
    'payload' in action ? action.payload?.track : undefined;
  if (track != null && ctx.me.research[track] === 2) return true;
  switch (action.type) {
    case 'form-federation':
    case 'start-gaia-project':
      return action.powerFrom === undefined;
    case 'inspect-artifact':
    case 'explore-ship':
      return true;
    case 'ship-action':
      return action.action === 'ship-instant-gaia' || action.action === 'ship-range3';
    case 'special-action':
      return action.action === 'tech9' || action.action === 'boosterlf4' ||
        action.action === 'booster5' || action.action === 'gleens-range';
    default:
      return false;
  }
}

/** 实测原行动支付或充能后的魔力碗，结算结果相同时先将 III 区魔力换成钱。 */
export function cashRecoverablePower(ctx: EvalCtx, legal: readonly Action[], selected: Action): Action[] | null {
  const { state, seat } = ctx;
  if (!state.config.lostFleet || state.phase !== 'action' || state.pending !== null || state.turnHold !== null ||
      spendablePower(ctx.me) === 0 || !canRecoverPower(ctx, selected)) return null;

  const cash = legal.find(action => action.type === 'free-conversion' && action.conversion === 'pw1-c');
  if (!cash) return null;
  const direct = applyAction(state, selected, { assumeLegal: true }).players[seat]!;
  const requiredPower = selected.type === 'ship-action' ? SHIP_ACTIONS[selected.action].cost.power ?? 0 :
    selected.type === 'power-action' || selected.type === 'qic-action' ? BOARD_ACTIONS[selected.action].cost.power ?? 0 : 0;
  const steps: Action[] = [];
  let current = state;
  let credits = direct.resources.credits;
  while (spendablePower(current.players[seat]!) > 0) {
    const next = applyAction(current, cash, { assumeLegal: true });
    if (spendablePower(next.players[seat]!) < requiredPower) break;
    let after;
    try {
      after = applyAction(next, selected, { assumeLegal: true }).players[seat]!;
    } catch (error) {
      if (error instanceof IllegalActionError) break;
      throw error;
    }
    if (after.resources.credits <= credits || after.power.bowl1 !== direct.power.bowl1 ||
        after.power.bowl2 !== direct.power.bowl2 || after.power.bowl3 !== direct.power.bowl3 ||
        after.power.brainstone !== direct.power.brainstone || after.power.gaia !== direct.power.gaia) break;
    steps.push(cash);
    current = next;
    credits = after.resources.credits;
  }
  return steps.length > 0 ? [...steps, selected] : null;
}

/** 用现有矿和 QIC 刚好补齐检视圣器所需的实体魔豆。 */
function artifactPayment(ctx: EvalCtx, legal: readonly Action[]) {
  const { state, seat, me } = ctx;
  if (!state.config.lostFleet || state.phase !== 'action' || state.pending !== null || state.turnHold !== null ||
      !me.shuttles.some(shuttle => shuttle.ship === 'twilight')) return null;
  const missing = INSPECT_ARTIFACT_COST_POWER - powerTokensInCycle(me, state.config.powerTokenRules);
  if (missing > me.resources.ore + me.resources.qic) return null;

  let paid = state;
  let available = legal;
  const steps: Action[] = [];
  function exchange(conversion: 'o-t' | 'q-o'): boolean {
    const action = available.find(a => a.type === 'free-conversion' && a.conversion === conversion);
    if (action === undefined) return false;
    steps.push(action);
    paid = applyAction(paid, action, { assumeLegal: true });
    available = enumerateFreeActions(paid, seat);
    return true;
  }
  for (let i = 0; i < missing; i++) {
    if (paid.players[seat]!.resources.ore === 0 && !exchange('q-o')) return null;
    if (!exchange('o-t')) return null;
  }

  return { paid, available, steps };
}

/** 原选 Pass 或另一件圣器，且余下的收入至少能返还购置所用的六颗魔豆。 */
export function takePowerIncomeArtifact(ctx: EvalCtx, legal: readonly Action[], selected: Action): Action[] | null {
  if (selected.type !== 'pass' && (selected.type !== 'inspect-artifact' || selected.artifact === 'art-pwt')) return null;
  if (ctx.roundsLeft * 2 < INSPECT_ARTIFACT_COST_POWER ||
      !ctx.state.board.ships.some(ship => ship.id === 'twilight' && ship.artifacts.some(a => a.id === 'art-pwt'))) return null;
  const payment = artifactPayment(ctx, legal);
  if (!payment) return null;
  const { paid, available, steps } = payment;
  const claims = steps.length > 0 ? enumerateInspectArtifact(paid, ctx.seat) : legal;
  const artifact = claims.find(a => a.type === 'inspect-artifact' && a.artifact === 'art-pwt');
  if (!artifact) return null;
  const paidCtx = { ...ctx, state: paid, me: paid.players[ctx.seat]! };
  const claim = ctx.cfg.lookahead.cashRecoverablePower ? cashRecoverablePower(paidCtx, available, artifact) : null;
  return [...steps, ...(claim ?? [artifact])];
}

/** 末轮 Pass 前，按实际付款和领取效果比较可提高结算分的圣器。 */
export function fundArtifactBeforeFinalPass(ctx: EvalCtx, legal: readonly Action[]): Action[] | null {
  const { state, seat } = ctx;
  if (state.round !== 6 || !state.board.ships.some(ship => ship.id === 'twilight' && ship.artifacts.length > 0)) return null;
  const payment = artifactPayment(ctx, legal);
  if (!payment || payment.steps.length === 0) return null;
  const { paid, available, steps } = payment;
  const paidCtx = { ...ctx, state: paid, me: paid.players[seat]! };
  let bestVp = cashOutVp(state, seat);
  let best: Action[] | null = null;
  for (const artifact of enumerateInspectArtifact(paid, seat)) {
    const claim = ctx.cfg.lookahead.cashRecoverablePower
      ? cashRecoverablePower(paidCtx, available, artifact) ?? [artifact]
      : [artifact];
    let next = paid;
    for (const action of claim) next = applyAction(next, action, { assumeLegal: true });
    if (next.pending !== null && next.pending.kind !== 'charge') continue;
    const vp = cashOutVp(next, seat);
    if (vp > bestVp) {
      bestVp = vp;
      best = [...steps, ...claim];
    }
  }
  return best;
}

function constructionSite(action: Action): string | undefined {
  if (action.type === 'build-mine') return 'mine/' + action.hex;
  if (action.type === 'upgrade') return action.to + '/' + action.hex;
  return undefined;
}

/** 在原本要 Pass 的局面，整笔烧豆支付必须能换来新的建矿位置或升级。 */
export function constructionPowerPurchase(
  ctx: EvalCtx, chooseFunded: (funded: GameState, legal: Action[]) => Action,
): Action[] | null {
  const { state, seat } = ctx;
  if (!state.config.lostFleet || state.round < 2 || state.round > 4 || state.phase !== 'action' ||
      state.pending !== null || state.turnHold !== null || state.currentPlayerIdx !== seat ||
      state.passedPlayers.includes(seat) || state.board.boardActionsUsed.includes('power3') ||
      state.board.boardActionsUsed.includes('power4')) return null;

  const cost = BOARD_ACTIONS.power3.cost.power!;
  if (spendablePower(ctx.me) >= cost) return null;
  let funded = state;
  const steps: Action[] = [];
  while (spendablePower(funded.players[seat]!) < cost) {
    const burn = enumerateFreeActions(funded, seat).find(action => action.type === 'burn');
    if (burn === undefined) return null;
    steps.push(burn);
    funded = applyAction(funded, burn, { assumeLegal: true });
  }
  const legal = enumerateActions(funded, seat);
  const resource = chooseFunded(funded, legal);
  if (resource.type !== 'power-action' || (resource.action !== 'power3' && resource.action !== 'power4')) return null;
  const available = new Set(legal.map(constructionSite));
  const next = applyAction(funded, resource, { assumeLegal: true });
  next.turnHold = null;
  next.currentPlayerIdx = seat;
  const unlocked = enumerateActions(next, seat).some(action => {
    const site = constructionSite(action);
    return site !== undefined && !available.has(site);
  });
  return unlocked ? [...steps, resource] : null;
}

const techUpgradePrices = [BUILDING_COST.lab, BUILDING_COST.academy];
const constructionConversions = new Set(['q-o', 'pw3-o', 'pw1-c', 'o-c', 'k-c']);

/** 在真实库存中支付拿板升级。只有升级立即补足兑换所花的资源，才与原行动比价。 */
export function reimbursedTechUpgrade(
  ctx: EvalCtx, legal: Action[], minimumValue: number,
  choose: (paid: GameState, upgrades: Action[]) => { action: Action; value: number },
): Action[] | null {
  const { state, seat, me } = ctx;
  if (!state.config.lostFleet || state.round > 4 || state.phase !== 'action' || state.pending !== null ||
      state.turnHold !== null || state.currentPlayerIdx !== seat || state.passedPlayers.includes(seat)) return null;

  const stock = me.resources;
  const short = techUpgradePrices.filter(bill =>
    (bill.ore === stock.ore + 1 && bill.credits <= stock.credits) ||
    (bill.ore <= stock.ore && bill.credits > stock.credits && bill.credits <= stock.credits + 2));
  if (short.length === 0) return null;

  let bestValue = minimumValue;
  let plan: Action[] | null = null;
  for (const conversion of legal) {
    if (conversion.type !== 'free-conversion' || !constructionConversions.has(conversion.conversion)) continue;
    const { cost, gain } = FREE_CONVERSIONS[conversion.conversion];
    const currency = gain.ore ? 'ore' : 'credits';
    const limit = conversion.conversion === 'pw1-c' ? 2 : 1;
    const prices = short.filter(bill => {
      const count = bill[currency] - stock[currency];
      return count > 0 && count <= limit &&
        stock.ore + count * (gain.ore ?? 0) >= bill.ore + count * (cost.ore ?? 0);
    });
    if (prices.length === 0) continue;

    let paid = state;
    const steps: Action[] = [];
    const last = Math.max(...prices.map(bill => bill[currency] - stock[currency]));
    for (let count = 1; count <= last; count++) {
      // 连续换钱时按实际可用魔力逐笔支付，含脑石和 Nevlas 的面值。
      if ((cost.power ?? 0) > spendablePower(paid.players[seat]!)) break;
      paid = applyAction(paid, conversion, { assumeLegal: true });
      steps.push(conversion);
      const bills = prices.filter(bill => bill[currency] === stock[currency] + count);
      if (!bills.length) continue;
      const upgrades = enumerateUpgrade(paid, seat).filter(action =>
        action.type === 'upgrade' && (action.techTile !== undefined || action.advTechTile !== undefined) &&
        bills.includes(action.to === 'lab' ? BUILDING_COST.lab : BUILDING_COST.academy));
      if (upgrades.length === 0) continue;

      const choice = choose(paid, upgrades);
      if (choice.action.type !== 'upgrade' || choice.value <= bestValue) continue;
      const after = applyAction(paid, choice.action, { assumeLegal: true }).players[seat]!;
      const bill = upgradeCost(paid, seat, choice.action.hex, choice.action.to);
      if ((cost.qic && after.resources.qic < stock.qic) ||
          (cost.knowledge && after.resources.knowledge < stock.knowledge) ||
          (cost.ore && after.resources.ore < stock.ore - bill.ore) ||
          (cost.power && spendablePower(after) < spendablePower(me))) continue;
      bestValue = choice.value;
      plan = [...steps, choice.action];
    }
  }
  return plan;
}

type Purchase = Extract<Action, { type: 'build-mine' | 'upgrade' | 'research' | 'ship-action' | 'power-action' | 'qic-action' }>;
type Bill = Partial<Resources> & { power?: number };
const currencies = ['qic', 'ore', 'knowledge', 'credits'] as const;

interface Payment {
  state: GameState;
  steps: Free[];
  adjustment: number;
}

/** 只兑换本次支付缺少的资源。每步先预留账单上的其他费用，再从真实可用兑换中选。 */
function fundBill(ctx: EvalCtx, bill: Bill, step: (state: GameState, action: Free) => GameState): Payment | null {
  let state = ctx.state;
  const steps: Free[] = [];
  let adjustment = 0;
  for (;;) {
    const p = state.players[ctx.seat]!;
    const missing = currencies.find(key => (bill[key] ?? 0) > p.resources[key]);
    const powerMissing = spendablePower(p) < (bill.power ?? 0);
    if (missing === undefined && !powerMissing) return { state, steps, adjustment };
    const current = { ...ctx, state, me: p };
    let best: Extract<Free, { type: 'free-conversion' }> | undefined;
    let bestScore = -Infinity;
    let canBurn = false;
    for (const action of enumerateFreeActions(state, ctx.seat)) {
      if (action.type === 'burn') canBurn = true;
      if (action.type !== 'free-conversion') continue;
      const def = FREE_CONVERSIONS[action.conversion];
      const gain = missing === undefined ? Number(def.powerTokenToBowl3 === true) : def.gain[missing] ?? 0;
      if (missing === 'qic' && p.faction === 'gleens' && p.buildings.ac2 > 0) continue;
      if ((def.cost.power ?? 0) > Math.max(0, spendablePower(p) - (bill.power ?? 0))) continue;
      if (gain <= 0) continue;
      // 不能把需要用于射程的 QIC 换矿，或把建设预留矿石换钱。
      if (currencies.some(key => (def.cost[key] ?? 0) > Math.max(0, p.resources[key] - (bill[key] ?? 0)))) continue;
      const deficit = missing === undefined ? (bill.power ?? 0) - spendablePower(p) : bill[missing]! - p.resources[missing];
      const score = rawFreeConversionValue(current, action) / Math.min(gain, deficit);
      if (score > bestScore) { bestScore = score; best = action; }
    }
    if (best !== undefined) {
      adjustment += rawFreeConversionValue(current, best);
      steps.push(best);
      state = step(state, best);
    } else if (canBurn) {
      const action = { type: 'burn' } as const;
      steps.push(action);
      adjustment -= ctx.cfg.resources.powerToken;
      state = step(state, action);
    } else {
      return null;
    }
  }
}

/** 为版图上已成形的联邦准备最少数量的卫星。中途放弃时不提交任何兑换。 */
function fundFederation(
  ctx: EvalCtx, step: (state: GameState, action: Free) => GameState,
): { payment: Payment; actions: Action[] } | null {
  const quote = federationQuoteFor(ctx.state)(ctx.state, ctx.seat, Infinity);
  if (quote === null) return null;
  const missing = quote.satellites - federationSatelliteBudget(ctx.state, ctx.seat);
  if (missing <= 0) return null;
  const ivits = ctx.me.faction === 'ivits';
  const bill = ivits ? { qic: quote.satellites } : { ore: missing };
  const payment = fundBill(ctx, bill, step);
  if (payment === null) return null;
  if (!ivits) {
    const buyToken: Free = { type: 'free-conversion', conversion: 'o-t' };
    for (let i = 0; i < missing; i++) {
      const state = payment.state;
      payment.adjustment += rawFreeConversionValue({ ...ctx, state, me: state.players[ctx.seat]! }, buyToken);
      payment.state = step(state, buyToken);
      payment.steps.push(buyToken);
    }
  }
  // 烧脑也会减少可弃的魔豆。只提交在全部兑换后真实可执行的形状。
  const actions = enumerateFormFederation(payment.state, ctx.seat)
    .filter(action => action.type === 'form-federation' && action.satellites.length === quote.satellites);
  return { payment, actions };
}

/** 决策期间的报价，支付状态由真实免费行动生成。地图和科技选择由引擎枚举。 */
export function endgamePurchase(ctx: EvalCtx, actionWeight: number, minValue?: number): Action[] | null {
  if (ctx.state.round < ctx.cfg.leaf.endgameFromRound || ctx.state.phase !== 'action' || ctx.state.turnHold !== null || ctx.state.pending !== null ||
      ctx.state.currentPlayerIdx !== ctx.seat) return null;
  const player = ctx.me;
  const funded = new Map<string, Payment | null>();
  const offers = new Map<Action, Payment>();
  const scored: ScoredAction[] = [];
  const transitions = new WeakMap<GameState, Map<string, GameState>>();
  function step(state: GameState, action: Free): GameState {
    const key = action.type === 'burn' ? action.type : action.conversion;
    let choices = transitions.get(state);
    if (!choices) { choices = new Map(); transitions.set(state, choices); }
    const existing = choices.get(key);
    if (existing) return existing;
    const next = applyAction(state, action, { assumeLegal: true });
    choices.set(key, next);
    return next;
  }
  function paymentFor(bill: Bill): Payment | null {
    if (currencies.every(key => (bill[key] ?? 0) <= player.resources[key]) && (bill.power ?? 0) <= spendablePower(player)) return null;
    const key = [bill.qic ?? 0, bill.ore ?? 0, bill.knowledge ?? 0, bill.credits ?? 0, bill.power ?? 0].join('/');
    if (!funded.has(key)) funded.set(key, fundBill(ctx, bill, step));
    return funded.get(key) ?? null;
  }
  const contextsByState = new WeakMap<GameState, EvalCtx>();
  function paidContext(state: GameState): EvalCtx {
    let paid = contextsByState.get(state);
    if (paid === undefined) {
      paid = { ...ctx, state, me: state.players[ctx.seat]! };
      contextsByState.set(state, paid);
    }
    return paid;
  }
  function quote(action: Purchase, bill: Bill): void {
    const payment = paymentFor(bill);
    if (!payment) return;
    // 支付的资源可包含可用盖亚机，必须在实际库存下复核小行星目标。
    if (action.type === 'build-mine' && computeMineTarget(payment.state, ctx.seat, action.hex) === null) return;
    const lostHex = action.type === 'research' ? action.hex : action.type === 'upgrade' ? action.lostPlanetHex : undefined;
    if (lostHex !== undefined) {
      const access = lostPlanetAccess(payment.state, ctx.seat, action.type === 'upgrade' ? action : undefined);
      if ((lostPlanetFees(paidContext(payment.state), access.range).get(lostHex) ?? Infinity) > access.qic) return;
    }
    const priceCtx = paidContext(payment.state);
    scored.push({ action, index: scored.length, score: safeScore(priceCtx, action) + payment.adjustment });
    offers.set(action, payment);
  }

  const sources = rangeSources(ctx.state, ctx.seat);
  for (const hex of Object.keys(ctx.state.map) as HexKey[]) {
    const cost = computeMineTarget(ctx.state, ctx.seat, hex, undefined, sources);
    if (cost !== null && Number.isFinite(cost.qic)) quote({ type: 'build-mine', hex }, cost);
  }
  // 暂抬库存只为列出合法建筑链/拿板/轨道组合；从不在这个局面打分或执行。
  const preview = { ...ctx.state, players: [...ctx.state.players] };
  preview.players[ctx.seat] = { ...player, resources: { ...player.resources, ...BUILDING_COST.academy, knowledge: 4 } };
  for (const action of enumerateUpgrade(preview, ctx.seat)) {
    if (action.type === 'upgrade') quote(action, upgradeCost(ctx.state, ctx.seat, action.hex, action.to));
  }
  if (player.resources.knowledge < 4) {
    for (const action of enumerateResearch(preview, ctx.seat)) {
      if (action.type === 'research') quote(action, { knowledge: 4 });
    }
  }
  // 对同一实际库存只枚举一次行动格。建矿随附费用也必须在支付后付得起。
  const quoteSpaces = (costs: Bill[], enumerate: typeof enumerateBoardActions): void => {
    const seen = new Set<GameState>();
    for (const cost of costs) {
      const payment = paymentFor(cost);
      if (!payment || seen.has(payment.state)) continue;
      seen.add(payment.state);
      const legal = enumerate(payment.state, ctx.seat);
      for (const action of legal) {
        if (action.type !== 'ship-action' && action.type !== 'power-action' && action.type !== 'qic-action') continue;
        const bill = action.type === 'ship-action' ? SHIP_ACTIONS[action.action].cost : BOARD_ACTIONS[action.action].cost;
        if (paymentFor(bill)?.state === payment.state) quote(action, bill);
      }
    }
  };
  quoteSpaces(Object.values(BOARD_ACTIONS).filter(def => !ctx.state.board.boardActionsUsed.includes(def.id) &&
    !(ctx.state.config.lostFleet && def.cost.qic !== undefined)).map(def => def.cost), enumerateBoardActions);
  quoteSpaces(player.shuttles.flatMap(({ ship }) => SHIP_ACTION_SPACES[ship]
    .filter(id => !ctx.state.board.shipActionsUsed.includes(ship + ':' + id)).map(id => SHIP_ACTIONS[id].cost)), enumerateShipActions);
  const { endgameResearchBudget, endgamePrivateActions, endgameFutureMult, endgameOreSatelliteMult } = ctx.cfg.leaf;
  let bestValue = minValue ?? (ctx.state.round === 6 ? cashOutVp(ctx.state, ctx.seat) :
    closingValue(ctx.state, ctx.seat, ctx.state, endgameResearchBudget, endgamePrivateActions, endgameFutureMult, endgameOreSatelliteMult));
  let plan: Action[] | null = null;
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const candidates = pruneCandidates(ctx, scored);
  const federation = ctx.state.round === 6 ? fundFederation(ctx, step) : null;
  if (federation !== null) {
    const { payment, actions } = federation;
    const priceCtx = paidContext(payment.state);
    const shapes = actions.map((action, index) => {
      offers.set(action, payment);
      return { action, index, score: safeScore(priceCtx, action) + payment.adjustment };
    });
    candidates.unshift(...shapes);
  }
  for (const item of candidates) {
    const payment = offers.get(item.action)!;
    let next: GameState;
    try {
      next = applyAction(payment.state, item.action, { assumeLegal: true });
    } catch (error) {
      reportEvalError('payment', ctx.seat, item.action, error);
      continue;
    }
    const value = closingValue(next, ctx.seat, ctx.state, endgameResearchBudget, endgamePrivateActions, endgameFutureMult, endgameOreSatelliteMult) +
      (minValue === undefined ? 0 : actionWeight * item.score);
    if (value > bestValue) {
      bestValue = value;
      plan = [...payment.steps, item.action];
    }
  }
  return plan;
}
