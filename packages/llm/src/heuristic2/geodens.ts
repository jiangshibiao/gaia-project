import {
  enumerateBuildMine, enumerateResearch, enumerateUpgrade, MAX_KNOWLEDGE,
  type Action, type GameState, type PlayerIndex,
} from '@gaia/engine';

import { afterOwnAction } from './upgrade-chain.js';

type Upgrade = Extract<Action, { type: 'upgrade' }>;

function hasNewMine(state: GameState, seat: PlayerIndex, asteroidOnly = false): boolean {
  const player = state.players[seat]!;
  if (player.resources.knowledge >= MAX_KNOWLEDGE) return false;
  return enumerateBuildMine(state, seat).some(action => {
    if (action.type !== 'build-mine') return false;
    const planet = state.map[action.hex]!.planet;
    return (!asteroidOnly || planet === 'asteroid') &&
      !player.colonizedPlanetTypes.includes(planet) && !player.geodensTriggered.includes(planet);
  });
}

function canCollectKnowledge(state: GameState, seat: PlayerIndex): boolean {
  if (hasNewMine(state, seat)) return true;
  if (state.players[seat]!.research.gaia !== 0) return false;
  const gaia = enumerateResearch(state, seat).find(action => action.type === 'research' && action.track === 'gaia');
  if (!gaia) return false;
  const advanced = afterOwnAction(state, seat, gaia);
  return advanced !== null && hasNewMine(advanced, seat, true);
}

function fundedUpgrades(state: GameState, seat: PlayerIndex, legal: readonly Action[]): Upgrade[] {
  const upgrades = legal.filter((action): action is Upgrade => action.type === 'upgrade');
  const target = upgrades.some(action => action.to === 'pi') ? 'pi' : 'ts';
  return upgrades.filter(action => {
    if (action.to !== target) return false;
    let next = afterOwnAction(state, seat, action);
    if (next === null) return false;
    if (target === 'ts') {
      const institute = enumerateUpgrade(next, seat).find(a => a.type === 'upgrade' && a.to === 'pi' && a.hex === action.hex);
      if (!institute) return false;
      next = afterOwnAction(next, seat, institute);
    }
    return next !== null && canCollectKnowledge(next, seat);
  });
}

/** Geodens 首次向异种星球扩张前，给付得起研究所并能兑现新矿知识奖励的升级报价。 */
export function geodensInstituteOptions(
  state: GameState, seat: PlayerIndex, legal: readonly Action[], selected: Action,
): Upgrade[] {
  const p = state.players[seat]!;
  if (p.faction !== 'geodens' || !state.config.lostFleet || state.phase !== 'action' ||
      state.pending !== null || state.turnHold !== null || state.round > 4 || p.buildings.pi === 0 ||
      p.colonizedPlanetTypes.length > 1 || selected.type === 'burn' || selected.type === 'free-conversion' ||
      (selected.type === 'upgrade' && selected.to === 'pi')) return [];
  const options = fundedUpgrades(state, seat, legal);
  if (!options.length || selected.type === 'pass') return options;
  const next = afterOwnAction(state, seat, selected);
  if (next && next.players[seat]!.colonizedPlanetTypes.length === p.colonizedPlanetTypes.length &&
      fundedUpgrades(next, seat, enumerateUpgrade(next, seat)).length > 0) return [];
  return options;
}
