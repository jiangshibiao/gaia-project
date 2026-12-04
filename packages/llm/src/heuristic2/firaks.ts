import {
  applyAction, BUILDING_COST, enumerateActions, enumerateFreeActions, enumerateShipActions, enumerateUpgrade,
  mapKeys, SHIP_ACTIONS, upgradeCost, type Action, type FreeConversionId, type GameState, type HexKey, type PlayerIndex,
} from '@gaia/engine';
import { afterOwnAction } from './upgrade-chain.js';

function fundedConstruction(state: GameState, seat: PlayerIndex, legal?: readonly Action[]): Action[] {
  const player = state.players[seat]!;
  if (player.buildings.lab === 3 || player.buildings.pi === 0 || player.specialUsed.includes('firaks-down') ||
      player.resources.ore < BUILDING_COST.pi.ore || player.resources.credits < BUILDING_COST.pi.credits) return [];
  const upgrades = legal ?? enumerateUpgrade(state, seat);
  const institutes = upgrades.filter(a => a.type === 'upgrade' && a.to === 'pi');
  let options = institutes;
  if (options.length === 0) {
    const tradingStations = upgrades.filter(a => a.type === 'upgrade' && a.to === 'ts');
    const shipActions = legal ?? (player.shuttles.some(s => s.ship === 'rebellion') ? enumerateShipActions(state, seat) : []);
    options = [...tradingStations, ...shipActions.filter(a => a.type === 'ship-action' && a.action === 'ship-upgrade-mine-ts')];
  }
  return options.filter(action => {
    let next = afterOwnAction(state, seat, action);
    if (!next) return false;
    if (next.players[seat]!.buildings.pi > 0) {
      const hex = action.type === 'upgrade' ? action.hex : action.type === 'ship-action' ? action.payload?.hex : undefined;
      const institute = enumerateUpgrade(next, seat).find(a => a.type === 'upgrade' && a.to === 'pi' && a.hex === hex);
      if (!institute) return false;
      next = afterOwnAction(next, seat, institute);
    }
    return next !== null && enumerateActions(next, seat).some(a =>
      a.type === 'special-action' && a.action === 'firaks-down' && a.payload?.track !== undefined);
  });
}

/** 一次公共资源行动、地改一级或单次兑换能付清剩余的建设费用。 */
function fundingActions(state: GameState, seat: PlayerIndex, legal: readonly Action[]): Action[] {
  const p = state.players[seat]!;
  if (p.resources.ore + 2 < BUILDING_COST.pi.ore) return [];
  return legal.filter(action => {
    const terra = action.type === 'research' && action.track === 'terra' && p.research.terra === 0;
    const power = action.type === 'power-action' && (action.action === 'power3' || action.action === 'power4');
    const conversion = action.type === 'free-conversion' && ['q-o', 'k-c', 'pw3-o', 'pw1-c', 'o-c'].includes(action.conversion);
    if (!terra && !power && !conversion) return false;
    const next = afterOwnAction(state, seat, action);
    return next !== null && fundedConstruction(next, seat).length > 0;
  });
}

/** 已有实验室时，保留本轮能支付并立即降级升轨的研究所路线。 */
export function firaksInstituteOptions(
  state: GameState, seat: PlayerIndex, legal: readonly Action[], selected: Action,
): Action[] {
  const p = state.players[seat]!;
  if (!state.config.lostFleet || p.faction !== 'firaks' || state.phase !== 'action' || state.round > 4 ||
      state.pending !== null || state.turnHold !== null || p.buildings.pi === 0 || p.buildings.lab === 3 ||
      selected.type === 'burn' || selected.type === 'free-conversion' || selected.type === 'upgrade' && selected.to === 'pi') return [];
  const ready = fundedConstruction(state, seat, legal);
  const needsFunding = ready.length === 0;
  const options = needsFunding ? fundingActions(state, seat, legal) : ready;
  if (!options.length || options.includes(selected)) return [];
  if (selected.type !== 'pass') {
    const next = afterOwnAction(state, seat, selected);
    if (next && next.players[seat]!.buildings.lab < 3 && next.players[seat]!.buildings.pi > 0) {
      if (fundedConstruction(next, seat).length > 0) return [];
      if (needsFunding && fundingActions(next, seat, enumerateActions(next, seat)).length > 0) return [];
    }
  }
  return options;
}

type Exchange = Extract<Action, { type: 'free-conversion' }>;
interface InstituteBill {
  ore: number;
  credits: number;
  power: number;
}

function instituteBills(state: GameState, seat: PlayerIndex): InstituteBill[] {
  const p = state.players[seat]!;
  const pi = BUILDING_COST.pi;
  if (p.buildings.ts < 4) return [{ ...pi, power: 0 }];
  let cheapest: { ore: number; credits: number } | undefined;
  for (const hex of mapKeys(state.map)) {
    const cell = state.map[hex]!;
    if (cell.building?.player !== seat || cell.building.type !== 'mine') continue;
    const cost = upgradeCost(state, seat, hex, 'ts');
    if (!cheapest || cost.credits < cheapest.credits) cheapest = cost;
  }
  if (!cheapest) return [];
  const bills = [{ ore: pi.ore + cheapest.ore, credits: pi.credits + cheapest.credits, power: 0 }];
  if (p.shuttles.some(s => s.ship === 'rebellion') && !state.board.shipActionsUsed.includes('rebellion:ship-upgrade-mine-ts')) {
    const cost = SHIP_ACTIONS['ship-upgrade-mine-ts'].cost;
    bills.unshift({ ore: pi.ore + (cost.ore ?? 0), credits: pi.credits + (cost.credits ?? 0), power: cost.power ?? 0 });
  }
  return bills;
}

/** 先补矿再补钱，预留叛乱号升站的魔力。只在实际能建设、降级时返回首笔付款。 */
function exchangeForBill(
  state: GameState, seat: PlayerIndex, bill: InstituteBill, oreSources: readonly FreeConversionId[],
): Exchange | undefined {
  let paid = state;
  let first: Exchange | undefined;
  for (;;) {
    const owner = paid.players[seat]!;
    const bank = owner.resources;
    if (bank.ore >= bill.ore && bank.credits >= bill.credits) {
      return first && fundedConstruction(paid, seat).length > 0 ? first : undefined;
    }
    const available = owner.power.bowl3 - bill.power;
    const creditSources: FreeConversionId[] = bank.ore > bill.ore ? ['pw1-c', 'o-c', 'k-c'] : ['pw1-c', 'k-c', 'q-o'];
    const sources = bank.ore < bill.ore ? oreSources : creditSources;
    const free = enumerateFreeActions(paid, seat);
    let exchange: Exchange | undefined;
    for (const id of sources) {
      if ((id === 'pw1-c' && available < 1) || (id === 'pw3-o' && available < 3)) continue;
      exchange = free.find((a): a is Exchange => a.type === 'free-conversion' && a.conversion === id);
      if (exchange) break;
    }
    if (!exchange) return;
    first ??= exchange;
    paid = applyAction(paid, exchange, { assumeLegal: true });
  }
}

function firstInstituteExchange(state: GameState, seat: PlayerIndex): Exchange | undefined {
  const p = state.players[seat]!;
  if (p.specialUsed.includes('firaks-down') || state.passedPlayers.includes(seat)) return;
  for (const bill of instituteBills(state, seat)) {
    const power = p.power.bowl3 - bill.power;
    if (power < 0 || p.resources.ore + p.resources.qic + Math.floor(power / 3) < bill.ore ||
        p.resources.credits + p.resources.knowledge + power + Math.max(0, p.resources.ore + p.resources.qic - bill.ore) < bill.credits) continue;
    // QIC 和魔力都能补矿，后续换钱的余量可能不同。
    const exchange = exchangeForBill(state, seat, bill, ['q-o', 'pw3-o']) ??
      exchangeForBill(state, seat, bill, ['pw3-o', 'q-o']);
    if (exchange) return exchange;
  }
  return undefined;
}

function fundedInOneAction(state: GameState, seat: PlayerIndex, legal: readonly Action[]): boolean {
  return fundedConstruction(state, seat, legal).length > 0 || fundingActions(state, seat, legal).length > 0;
}

/** 原选行动会失去本轮研究所和降级机会时，只提交已经核对过的第一笔兑换。 */
export function firaksInstituteExchange(
  state: GameState, seat: PlayerIndex, legal: readonly Action[], selected: Action,
): Exchange | undefined {
  const p = state.players[seat]!;
  if (!state.config.lostFleet || p.faction !== 'firaks' || state.phase !== 'action' || state.round > 4 ||
      state.currentPlayerIdx !== seat || state.pending || state.turnHold !== null || p.buildings.pi === 0 || p.buildings.lab === 3 ||
      selected.type === 'free-conversion' || selected.type === 'burn' || selected.type === 'upgrade' && selected.to === 'pi') return;
  const first = firstInstituteExchange(state, seat);
  if (!first || fundedInOneAction(state, seat, legal)) return;
  if (selected.type !== 'pass') {
    const next = afterOwnAction(state, seat, selected);
    if (!next) return;
    const after = next.players[seat]!;
    if (after.buildings.pi > 0 && after.buildings.lab < 3 &&
        (fundedInOneAction(next, seat, enumerateActions(next, seat)) || firstInstituteExchange(next, seat))) return;
  }
  return legal.find((a): a is Exchange => a.type === 'free-conversion' && a.conversion === first.conversion);
}
