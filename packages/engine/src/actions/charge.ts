/**
 * 被动充能：邀约生成（建筑 power value、2 格范围、顺时针）与 charge/decline-charge 响应。
 */
import { IllegalActionError } from '../errors.js';
import type { Action, ChargeOffer, ChargeOrder, GameState, HexState, PlayerIndex, PlayerState, PowerState } from '../types.js';
import type { HexKey } from '../hex.js';
import { hexesWithinTwo } from '../map.js';
import { BUILDING_POWER_VALUE } from '../data/prices.js';
import { chargePower, gainPowerTokens, player } from '../state.js';

/**
 * 建筑的 power value（被动充能邀约与联邦 pv 用）。
 * 基础值 + tech3（PI/学院变 4）+ bescods PI（钛星建筑 +1）+ Moweyds Power Ring（+2）。
 */
export function buildingPowerValue(state: GameState, idx: PlayerIndex, hex: HexState): number {
  const b = hex.building;
  if (b === undefined || b.player !== idx) {
    return 0;
  }
  let pv = BUILDING_POWER_VALUE[b.type];
  if (pv === 0) {
    return 0;
  }
  const p = state.players[idx]!;
  if (pv === 3 && p.techTiles.includes('tech3')) {
    let covered = false;
    for (const tile of p.advTechTiles) {
      if (tile.covers === 'tech3') {
        covered = true;
        break;
      }
    }
    if (!covered) pv = 4;
  }
  if (p.faction === 'bescods' && p.buildings.pi === 0 && hex.planet === 'titanium') {
    pv += 1;
  }
  if (hex.powerRing === true) {
    pv += 2;
  }
  return pv;
}

/** 从行动者开始的桌序（座位号）顺序（不含行动者；参考引擎 leech 用 playersInTableOrderFrom）。 */
function playersClockwiseFrom(state: GameState, actor: PlayerIndex): PlayerIndex[] {
  const n = state.players.length;
  const out: PlayerIndex[] = [];
  for (let i = 1; i < n; i++) {
    out.push((actor + i) % n);
  }
  return out;
}

/**
 * 生成被动充能邀约：2 格范围内有建筑（含 Lantids 附加矿、Lost Planet 卫星，
 * pv 1）的其他玩家，按范围内其最高 pv 建筑生成邀约，从行动者按桌序排序。
 * 建矿/升级/盖亚建矿/Lost Planet 放置均经此生成。
 * 无 token 可充的玩家不生成邀约（参考引擎 canLeech：chargePower(1) 模拟；
 * taklons 已建 PI 例外——只为拿 PI 的 +1 token 也可接受邀约）。
 * **终轮已跳过的玩家不生成邀约**：规则书虽允许跳过后充能，但终轮跳过后
 * 魔力不再有任何价值、接受=纯亏 VP，必然拒绝——直接跳过。有意偏离参考引擎；
 * 重放兼容见 server session restore/undo 循环的过期响应跳过。
 */
export function makeChargeOffers(
  state: GameState,
  actor: PlayerIndex,
  hexKey: HexKey,
): ChargeOffer[] {
  const offers: ChargeOffer[] = [];
  const near = hexesWithinTwo(state.map, hexKey);
  for (const j of playersClockwiseFrom(state, actor)) {
    const pj = state.players[j]!;
    if (state.passedPlayers.includes(j) && state.round >= 6) {
      continue;
    }
    let maxPv = 0;
    for (const h of near) {
      const hex = state.map[h]!;
      maxPv = Math.max(maxPv, buildingPowerValue(state, j, hex));
      if (hex.additionalMine === j) {
        maxPv = Math.max(maxPv, 1);
      }
      if (hex.planet === 'lost' && hex.satelliteOf === j) {
        maxPv = Math.max(maxPv, 1);
      }
    }
    if (maxPv === 0) {
      continue;
    }
    const chargeable =
      pj.power.bowl1 + pj.power.bowl2 + (pj.power.brainstone === 'bowl1' || pj.power.brainstone === 'bowl2' ? 1 : 0);
    const taklonsPi = pj.faction === 'taklons' && pj.buildings.pi === 0;
    if (chargeable === 0 && !taklonsPi) {
      continue;
    }
    offers.push({ player: j, amount: maxPv, vpCost: maxPv - 1 });
  }
  return offers;
}

type ChargeRules = GameState['config']['taklonsChargeRules'];

/** 每次先耗尽当前区。脑石与普通豆同区时，玩家可以决定优先移动哪一个。 */
function chargeWithBrainstone(power: PowerState, offered: number, brainstoneFirst: boolean): number {
  let remaining = offered;
  for (const [from, to] of [['bowl1', 'bowl2'], ['bowl2', 'bowl3']] as const) {
    if (remaining > 0 && power.brainstone === from && (brainstoneFirst || power[from] < remaining)) {
      power.brainstone = to;
      remaining--;
    }
    const ordinary = Math.min(remaining, power[from]);
    power[from] -= ordinary;
    power[to] += ordinary;
    remaining -= ordinary;
  }
  return offered - remaining;
}

function acceptPassiveCharge(p: PlayerState, offered: number, order: ChargeOrder, rules: ChargeRules) {
  const affordable = Math.max(0, Math.min(offered, p.vp + 1));
  if (affordable === 0 && rules === 'legacy') return { amount: 0, vpCost: 0 };
  const hasInstitute = p.faction === 'taklons' && p.buildings.pi === 0;
  const tokenAfterCharge = rules !== 'legacy' && order.tokenAfterCharge === true;
  if (hasInstitute && !tokenAfterCharge) gainPowerTokens(p, 1);
  const amount = p.faction === 'taklons' && rules !== 'legacy'
    ? chargeWithBrainstone(p.power, affordable, order.brainstoneFirst === true)
    : chargePower(p, affordable);
  if (hasInstitute && tokenAfterCharge) gainPowerTokens(p, 1);
  const vpCost = Math.max(0, amount - 1);
  p.vp -= vpCost;
  return { amount, vpCost };
}

/** 接受邀约后的只读预览。充能会改动的字段单独复制，其余字段与原玩家共享。 */
export function previewPassiveCharge(p: PlayerState, offered: number, order: ChargeOrder = {}, rules: ChargeRules = 'standard') {
  const player = { ...p, power: { ...p.power }, powerStats: { ...p.powerStats } };
  const quote = acceptPassiveCharge(player, offered, order, rules);
  return { ...quote, player };
}

export function enumerateChargeResponses(state: GameState, offer: ChargeOffer): Action[] {
  const p = state.players[offer.player]!;
  if (p.faction !== 'taklons' || (state.config.taklonsChargeRules ?? 'legacy') === 'legacy') {
    return [{ type: 'charge' }, { type: 'decline-charge' }];
  }
  const out: Action[] = [];
  const seen = new Set<string>();
  const orders: ChargeOrder[] = [{}, { brainstoneFirst: true }];
  if (p.buildings.pi === 0) orders.push({ tokenAfterCharge: true }, { tokenAfterCharge: true, brainstoneFirst: true });
  for (const order of orders) {
    const { player, vpCost } = previewPassiveCharge(p, offer.amount, order);
    const { bowl1, bowl2, bowl3, brainstone } = player.power;
    const key = [bowl1, bowl2, bowl3, brainstone, vpCost].join('/');
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ type: 'charge', ...order });
    }
  }
  out.push({ type: 'decline-charge' });
  return out;
}

export function passiveChargeQuote(p: PlayerState, offered: number, order: ChargeOrder = {}, rules: ChargeRules = 'standard'): { amount: number; vpCost: number } {
  const { amount, vpCost } = previewPassiveCharge(p, offered, order, rules);
  return { amount, vpCost };
}

/** 预览主行动奖励的充能，沿用该局版本；研究所额外豆和 VP 收费只适用于被动邀约。 */
export function previewActionCharge(p: PlayerState, amount: number, rules: ChargeRules, brainstoneFirst = true) {
  const power = { ...p.power };
  if (amount <= 0) return { power, charged: 0 };
  const charged = p.faction === 'taklons' && rules === 'active-choice'
    ? chargeWithBrainstone(power, amount, brainstoneFirst)
    : chargePower({ ...p, power }, amount);
  return { power, charged };
}

/** 费用和其他奖励结算后，先分配自己的脑石，再处理后续待决。 */
export function grantActionCharge(state: GameState, idx: PlayerIndex, amount: number): void {
  if (amount <= 0) return;
  const p = state.players[idx]!;
  if (p.faction !== 'taklons' || state.config.taklonsChargeRules !== 'active-choice') {
    chargePower(p, amount);
    return;
  }
  const rules = state.config.taklonsChargeRules;
  const alternative = previewActionCharge(p, amount, rules, false).power;
  p.power = previewActionCharge(p, amount, rules).power;
  if (p.power.brainstone !== alternative.brainstone) {
    state.pending = { kind: 'brainstone-charge', player: idx, alternative, then: state.pending };
  }
}

export function applyBrainstoneCharge(state: GameState, destination: PowerState['brainstone']): void {
  const pending = state.pending;
  if (pending?.kind !== 'brainstone-charge') throw new IllegalActionError('no-pending-charge', '当前没有脑石分配待决');
  const p = state.players[pending.player]!;
  if (destination === pending.alternative.brainstone) p.power = pending.alternative;
  else if (destination !== p.power.brainstone) throw new IllegalActionError('illegal-action', '脑石不能充到这个区');
  state.pending = pending.then;
}

/**
 * charge / decline-charge 响应（原地修改）。
 * charge：接受 queue[0] 邀约，VP 代价 = 实际充入量−1（封顶取小：邀约量、VP 可付量、
 * 魔豆实际可移动的步数）；塔克隆研究所在玩家选择的时点加一颗豆。
 * 结算后弹队列；空则 pending=null。
 * amount（harness 对拍覆盖）：部分接受量，缺省=邀约全量；vp 代价 = amount-1。
 * 回合推进由 apply 层在 pending 清空后统一处理。
 */
export function applyChargeResponse(state: GameState, action: Extract<Action, { type: 'charge' | 'decline-charge' }>): void {
  const pending = state.pending;
  if (pending === null || pending.kind !== 'charge') {
    throw new IllegalActionError('no-pending-charge', '当前没有待决的充能邀约');
  }
  const offer = pending.queue[0];
  if (offer === undefined) {
    throw new IllegalActionError('no-pending-charge', '充能邀约队列为空');
  }
  if (action.type === 'charge') {
    acceptPassiveCharge(player(state, offer.player), action.amount ?? offer.amount, action, state.config.taklonsChargeRules ?? 'legacy');
  }
  pending.queue.shift();
  if (pending.queue.length === 0) {
    state.pending = null;
  }
}
