import { FINAL_SCORING, ROUND_SCORING } from '@gaia/engine';
import type { AdvTechTileId, FinalCondition, ResearchTrack, RoundScoringTrigger } from '@gaia/engine';
import type { EvalCtx } from './context.js';

const FINAL_TRACK_BONUS: Record<FinalCondition, Partial<Record<ResearchTrack, number>>> = {
  structure: { terra: 3, nav: 2, gaia: 1 },
  'structure-fed': { terra: 2, nav: 2, gaia: 1 },
  'planet-type': { nav: 3, gaia: 2, terra: 1 },
  gaia: { gaia: 4, nav: 2, terra: 1 },
  sector: { nav: 3, terra: 1, gaia: 1 },
  satellite: { nav: 3, terra: 1 },
  asteroid: { nav: 3, int: 1, gaia: 1 },
  'deep-space': { nav: 4, terra: 1, gaia: 1 },
  'pi-academy-distance': { nav: 2, sci: 1 },
};

const ROUND_TRACK_BONUS: Partial<Record<RoundScoringTrigger, Partial<Record<ResearchTrack, number>>>> = {
  'terraform-step': { terra: 2 },
  'build-mine': { terra: 1, nav: 1, gaia: 0.5 },
  'build-mine-gaia': { gaia: 3, nav: 1 },
  'build-mine-new-sector': { nav: 2, terra: 0.5 },
  'build-mine-new-planet-type': { nav: 2, gaia: 1, terra: 0.5 },
  'form-federation': { terra: 1, nav: 1 },
  'upgrade-pi-academy': { sci: 1, int: 0.5 },
  'build-lab': { sci: 1 },
  'upgrade-ts': { eco: 0.5 },
};

const FACTION_TRACK_BONUS: Partial<Record<string, Partial<Record<ResearchTrack, number>>>> = {
  ambas: { terra: 2 },
  gleens: { nav: 2, gaia: 1 },
  darkanians: { nav: 2, terra: -1 },
  terrans: { gaia: 2 },
  itars: { gaia: 2 },
  'space-giants': { gaia: 1, terra: 0.5 },
  geodens: { nav: 1 },
  lantids: { nav: 1 },
  ivits: { nav: 1 },
  xenos: { nav: 1 },
  baltaks: { int: 1 },
  bescods: { terra: 0.5, nav: 0.5 },
  tinkeroids: { sci: 0.5 },
  firaks: { sci: 0.5 },
  moweyds: { sci: 0.5 },
  nevlas: { sci: 0.5 },
  taklons: { eco: 0.5 },
};

const ADV_TRACK_FIT: Partial<Record<AdvTechTileId, Partial<Record<ResearchTrack, number>>>> = {
  advtech1: { terra: 0.5 },
  advtech2: { sci: 0.5 },
  advtech3: { int: 1 },
  advtech4: { terra: 0.5, nav: 0.5 },
  advtech5: { sci: 0.5 },
  advtech6: { nav: 0.5 },
  advtech7: { nav: 0.5, gaia: 0.5 },
  advtech8: { gaia: 1 },
  advtech9: { eco: 0.5 },
  advtech10: { nav: 0.5 },
  advtech11: { terra: 0.5, eco: 0.5 },
  advtech12: { terra: 0.5 },
  advtech13: { sci: 1 },
  advtech14: { terra: 0.5, nav: 0.5 },
  advtech15: { eco: 0.5 },
  advtechlf1: { sci: 0.5 },
  advtechlf2: { nav: 1 },
  advtechlf3: { nav: 0.5, int: 0.5 },
  advtechlf4: { nav: 1 },
  advtechlf5: { int: 1 },
  advtechlf6: { terra: 1 },
};

function finalTrackBonus(ctx: EvalCtx, track: ResearchTrack): number {
  let value = 0;
  for (const id of ctx.state.board.finalScoring) {
    const condition = FINAL_SCORING[id]?.condition;
    if (condition !== undefined) value += FINAL_TRACK_BONUS[condition][track] ?? 0;
  }
  return value;
}

function boosterTrackBonus(ctx: EvalCtx, track: ResearchTrack): number {
  switch (ctx.me.booster) {
    case 'booster4': return track === 'terra' ? -2 : 0;
    case 'booster5': return track === 'nav' ? -2 : 0;
    case 'boosterlf4': return track === 'gaia' ? -2 : 0;
    case 'booster6': return track === 'terra' ? 1 : 0;
    case 'booster10':
    case 'boosterlf1': return track === 'gaia' ? 1 : 0;
    case 'boosterlf2':
    case 'boosterlf3': return track === 'nav' ? 1 : 0;
    default: return 0;
  }
}

export type ScoringVpFn = (on: string, times?: number) => number;

/** 当前局面对一条研究轨的边际价值；不包含该级印刷奖励本身。 */
export function trackContextValue(
  ctx: EvalCtx,
  track: ResearchTrack,
  newLevel: number,
  scoringVp: ScoringVpFn,
): number {
  const cfg = ctx.cfg.research.synergy;
  const levelScale = Math.max(0.25, Math.min(1, newLevel / 4));
  let value = finalTrackBonus(ctx, track) * cfg.final;
  value += boosterTrackBonus(ctx, track) * cfg.booster;
  value += (FACTION_TRACK_BONUS[ctx.me.faction]?.[track] ?? 0) * cfg.faction;
  value *= levelScale;
  for (const id of ctx.state.board.roundScoring) {
    const trigger = ROUND_SCORING[id]?.trigger.on;
    if (trigger === undefined) continue;
    const fit = ROUND_TRACK_BONUS[trigger]?.[track];
    if (fit !== undefined) value += fit * scoringVp(trigger) * cfg.round;
  }
  return value;
}

/** 轨道上具体高级片与该轨后续打法的适配倍率。 */
export function advancedTrackFit(ctx: EvalCtx, tile: AdvTechTileId, track: ResearchTrack): number {
  return 1 + (ADV_TRACK_FIT[tile]?.[track] ?? 0) * ctx.cfg.research.synergy.advanced;
}
