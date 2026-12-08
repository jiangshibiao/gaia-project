import type { HexKey } from './hex.js';
import type {
  BoardState,
  GameState,
  HexState,
  PendingDecision,
  PlayerState,
} from './types.js';

function cloneJsonValue<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = cloneJsonValue(v[i]);
    return out as T;
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) out[k] = cloneJsonValue((v as Record<string, unknown>)[k]);
  return out as T;
}

function cloneConfig(c: GameState['config']): GameState['config'] {
  const out = { ...c, factions: c.factions.slice() };
  if (c.startingVp !== undefined) out.startingVp = c.startingVp.slice();
  if (c.turnOrder !== undefined) out.turnOrder = c.turnOrder.slice();
  if (c.preset !== undefined) out.preset = cloneJsonValue(c.preset);
  return out as GameState['config'];
}

function clonePlayer(p: PlayerState): PlayerState {
  return {
    ...p,
    resources: { ...p.resources },
    power: { ...p.power },
    research: { ...p.research },
    techTiles: p.techTiles.slice(),
    advTechTiles: p.advTechTiles.map(t => ({ ...t })),
    federationTokens: p.federationTokens.map(t => ({ ...t })),
    acquisitions: p.acquisitions.map(a => ({ ...a })),
    buildings: { ...p.buildings },
    gaiaformers: { ...p.gaiaformers },
    specialUsed: p.specialUsed.slice(),
    roundAbilityUsed: p.roundAbilityUsed.slice(),
    colonizedPlanetTypes: p.colonizedPlanetTypes.slice(),
    colonizedSectors: p.colonizedSectors.slice(),
    shuttles: p.shuttles.map(s => ({ ...s })),
    artifacts: p.artifacts.map(a => ({ ...a })),
    terraformThreeStep: p.terraformThreeStep.slice(),
    tinkering: { ...p.tinkering, pool: p.tinkering.pool.slice() },
    geodensTriggered: p.geodensTriggered.slice(),
    darkaniansTriggered: p.darkaniansTriggered.slice(),
    exploredShips: p.exploredShips.slice(),
    powerStats: { ...p.powerStats },
  };
}

function cloneBoard(b: BoardState): BoardState {
  return {
    ...b,
    roundScoring: b.roundScoring.slice(),
    finalScoring: b.finalScoring.slice(),
    techTiles: { ...b.techTiles },
    techTilePositions: { ...b.techTilePositions },
    advTechTiles: b.advTechTiles.slice(),
    federationTokens: { ...b.federationTokens },
    boosters: b.boosters.slice(),
    boardActionsUsed: b.boardActionsUsed.slice(),
    shipActionsUsed: b.shipActionsUsed.slice(),
    researchLevel5: { ...b.researchLevel5 },
    ships: b.ships.map(s => ({
      ...s,
      techTiles: s.techTiles.slice(),
      techTileClaims: s.techTileClaims.slice(),
      artifacts: s.artifacts.map(a => ({ ...a })),
      shuttleSlots: s.shuttleSlots.slice(),
    })),
  };
}

function clonePending(p: PendingDecision | null): PendingDecision | null {
  if (p === null) return null;
  switch (p.kind) {
    case 'charge':
      return { ...p, queue: p.queue.map(o => ({ ...o })) };
    case 'brainstone-charge':
      return { ...p, alternative: { ...p.alternative }, then: clonePending(p.then) };
    case 'gain-tech-tile':
      return { ...p, thenCharge: p.thenCharge.map(o => ({ ...o })) };
    case 'free-mine':
      return { ...p, opts: { ...p.opts }, thenCharge: p.thenCharge.map(o => ({ ...o })) };
    case 'income-order':
      return { ...p, ...(p.steps !== undefined ? { steps: p.steps.map(s => ({ ...s })) } : {}) };
    default:
      return { ...p };
  }
}

/** GameState 为纯 JSON 树；按 schema 显式深拷贝以替代通用 structuredClone，保持键（含 undefined）与嵌套隔离完全一致。 */
export function cloneState(state: GameState): GameState {
  const map: Record<HexKey, HexState> = {};
  for (const key in state.map) {
    const h = state.map[key as HexKey]!;
    map[key as HexKey] = h.building === undefined
      ? { ...h, federations: h.federations.slice() }
      : { ...h, building: { ...h.building }, federations: h.federations.slice() };
  }
  return {
    ...state,
    config: cloneConfig(state.config),
    setupQueue: state.setupQueue.slice(),
    turnOrder: state.turnOrder.slice(),
    passedPlayers: state.passedPlayers.slice(),
    map,
    players: state.players.map(clonePlayer),
    board: cloneBoard(state.board),
    pending: clonePending(state.pending),
    gaiaProjectsInProgress: state.gaiaProjectsInProgress.map(p => ({ ...p })),
    gaiaPhaseQueue: state.gaiaPhaseQueue.slice(),
    incomeQueue: state.incomeQueue.map(p => ({ ...p, ...(p.steps !== undefined ? { steps: p.steps.map(s => ({ ...s })) } : {}) })),
    winner: state.winner === null ? null : state.winner.slice(),
    lastEvents: state.lastEvents.slice(),
  };
}
