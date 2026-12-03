import {
  countUnits, FEDERATION_TOKENS, lostPlanetCandidates, MAX_KNOWLEDGE,
  RESEARCH_TRACKS, trackAdvanceBlocked, type GameState, type HexKey, type PlayerIndex, type ResearchTrack,
} from '@gaia/engine';

import type { EvalCtx } from './context.js';

// 一次决策中，同格可能由普通科技、拿射程片、盖射程片三种行动到达。
const feesByContext = new WeakMap<EvalCtx, Map<number, ReadonlyMap<HexKey, number>>>();

export function lostPlanetFees(ctx: EvalCtx, range: number): ReadonlyMap<HexKey, number> {
  let ranges = feesByContext.get(ctx);
  if (!ranges) {
    ranges = new Map();
    feesByContext.set(ctx, ranges);
  }
  let fees = ranges.get(range);
  if (!fees) {
    fees = new Map(lostPlanetCandidates(ctx.state, ctx.seat, Infinity, range).map(c => [c.hex, c.qic]));
    ranges.set(range, fees);
  }
  return fees;
}

// 先处理可能返还知识的科学轨和可能返还绿面标记的地形轨。
const tracks: readonly ResearchTrack[] = ['sci', 'terra', 'int', 'nav', 'gaia', 'eco'];
const knowledgePerAdvance = 4;

/** 将现有知识分配给各轨连续的若干级，每条轨道只分配一次，其他 QIC 用途共用结余。 */
export function remainingResearchValue(
  state: GameState, seat: PlayerIndex, advanceBonus: number, federationBonus: number,
  valueWithQic: (remainingQic: number) => number,
): number {
  const p = state.players[seat]!;
  let best = valueWithQic(p.resources.qic);
  if (p.resources.knowledge < knowledgePerAdvance) return best;
  const green = p.federationTokens.filter(t => !t.flipped && FEDERATION_TOKENS[t.id].flippable).length;
  const qicAsOre = p.faction === 'gleens' && p.buildings.ac2 > 0;
  let lostPlanetCost: number | undefined;
  let gaiaPlanets: number | undefined;

  function allocate(index: number, knowledge: number, qic: number, tickets: number, vp: number): void {
    const track = tracks[index];
    if (track === undefined || knowledge < knowledgePerAdvance) {
      best = Math.max(best, vp + valueWithQic(qic));
      return;
    }
    allocate(index + 1, knowledge, qic, tickets, vp);
    if (trackAdvanceBlocked(p, track)) return;

    for (let level = p.research[track] + 1; level <= 5 && knowledge >= knowledgePerAdvance; level++) {
      if (level === 5) {
        if (tickets === 0 || state.board.researchLevel5[track] !== undefined) break;
        tickets--;
        if (track === 'nav') {
          // 先查当前地图上的最低射程费用，再用这条研究路线实际剩余的 QIC 支付。
          lostPlanetCost ??= lostPlanetCandidates(state, seat, Infinity).reduce((min, hex) => Math.min(min, hex.qic), Infinity);
          if (qic < lostPlanetCost) break;
          qic -= lostPlanetCost;
          vp -= lostPlanetCost / 3;
        }
      }
      const effect = RESEARCH_TRACKS[track].levels[level - 1]!;
      knowledge -= knowledgePerAdvance;
      const refund = Math.min(MAX_KNOWLEDGE - knowledge, effect.once?.knowledge ?? 0);
      knowledge += refund;
      const gainedQic = effect.once?.qic ?? 0;
      if (!qicAsOre) qic += gainedQic;
      // 资源尾数按三换一近似。退款进入知识预算，使用时会再扣研究费。
      vp += advanceBonus + (level >= 3 ? 4 : 0) + (effect.once?.vp ?? 0) +
        (refund + (effect.once?.credits ?? 0) + (effect.once?.ore ?? 0) + gainedQic - knowledgePerAdvance) / 3;
      if (effect.vpPerGaiaPlanet !== undefined) {
        gaiaPlanets ??= countUnits(state, seat, 'gaia-planet');
        vp += gaiaPlanets * effect.vpPerGaiaPlanet;
      }
      if (effect.grantsPresetFederationToken && state.board.terraformingL5Token !== null) {
        const token = FEDERATION_TOKENS[state.board.terraformingL5Token];
        vp += token.vp + federationBonus;
        if (token.flippable) tickets++;
      }
      allocate(index + 1, knowledge, qic, tickets, vp);
    }
  }
  allocate(0, p.resources.knowledge, p.resources.qic, green, 0);
  return best;
}
