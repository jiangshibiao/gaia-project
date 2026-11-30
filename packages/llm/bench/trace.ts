/**
 * bench 落盘：decisions.jsonl（每步决策一条）+ games.jsonl（每局一条）。
 *
 * 输出目录 bench/out/<runId>/（runId 由 CLI 给，默认时间戳；bench/out/ 已
 * gitignore）。纯 append JSONL——中断也不丢已完成的局。
 */
import { appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DrivenGame, DecisionTrace } from './drive-game.js';

/** 一局的结果记录（games.jsonl 一行）。 */
export interface PlayerProfile {
  faction: string;
  federations: number;
  advancedTech: number;
  ships: number;
  researchLevels: number;
  mines: number;
  tradingStations: number;
  labs: number;
  piAcademies: number;
  artifacts: number;
  firstFederationRound: number | null;
  firstFederationSatellites: number | null;
  federationSatellites: number;
  firstAdvancedRound: number | null;
  federationsByRound3: number;
  advancedByRound3: number;
  techTilesByRound3: number;
}

export interface GameRecord {
  /** 本局种子（镜像局同种子、seatLabels 互换）。 */
  seed: number;
  /** 是否镜像换边局。 */
  mirrored: boolean;
  /** 座位 → agent 标签（如 ["llm:normal", "heuristic"]）。 */
  seatLabels: string[];
  /** 座位 → 终局 VP。 */
  vps: number[];
  /** 座位 → 终局发展画像（用于按种族与发展短板聚合）。 */
  profiles: PlayerProfile[];
  /** 胜者座位；平局为 null。 */
  winner: number | null;
  /** 总步数（= 决策数）。 */
  steps: number;
  /** 座位 → 决策数（charge 响应等使各座位决策数不等）。 */
  decisions: number[];
  /** 座位 → degraded 决策数。 */
  degraded: number[];
  /** 座位 → token 用量合计。 */
  usage: { inputTokens: number; outputTokens: number }[];
  durationMs: number;
}

/** 由 DrivenGame 汇总 GameRecord（state.winner 单人 → 该座位，并列/空 → null）。 */
export function gameRecord(
  game: DrivenGame,
  seatLabels: string[],
  mirrored: boolean,
  durationMs: number,
): GameRecord {
  const vps = game.state.players.map((p) => p.vp);
  const milestones = game.state.players.map(() => ({
    firstFederationRound: null as number | null,
    firstFederationSatellites: null as number | null,
    federationSatellites: 0,
    firstAdvancedRound: null as number | null,
    federationsByRound3: 0,
    advancedByRound3: 0,
    techTilesByRound3: 0,
  }));
  game.log.forEach((action, index) => {
    const decision = game.decisions[index];
    if (decision === undefined) return;
    const seat = decision.seat;
    const round = decision.round;
    const milestone = milestones[seat]!;
    if (action.type === 'form-federation' && action.token !== 'gleens') {
      if (milestone.firstFederationRound === null) milestone.firstFederationRound = round;
      if (milestone.firstFederationSatellites === null) milestone.firstFederationSatellites = action.satellites.length;
      milestone.federationSatellites += action.satellites.length;
      if (round <= 3) milestone.federationsByRound3++;
    }
    const nested: unknown = action.type === 'ship-action' || action.type === 'qic-action'
      ? action.payload
      : action;
    const payload = (nested ?? {}) as { advTechTile?: unknown; techTile?: unknown };
    const hasAdvanced = payload.advTechTile !== undefined;
    const hasTech = hasAdvanced || (payload.techTile !== undefined && payload.techTile !== null);
    if (hasAdvanced) {
      if (milestone.firstAdvancedRound === null) milestone.firstAdvancedRound = round;
      if (round <= 3) milestone.advancedByRound3++;
    }
    if (hasTech && round <= 3) milestone.techTilesByRound3++;
  });
  const profiles = game.state.players.map((p): PlayerProfile => ({
    faction: p.faction,
    federations: p.federationTokens.filter((t) => t.id !== 'gleens' && t.fromTerraformingL5 !== true).length,
    advancedTech: p.advTechTiles.length,
    ships: p.exploredShips.length,
    researchLevels: Object.values(p.research).reduce((sum, level) => sum + level, 0),
    mines: 8 - p.buildings.mine,
    tradingStations: 4 - p.buildings.ts,
    labs: 3 - p.buildings.lab,
    piAcademies: (p.buildings.pi === 0 ? 1 : 0) + (p.buildings.ac1 === 0 ? 1 : 0) + (p.buildings.ac2 === 0 ? 1 : 0),
    artifacts: p.artifacts.length,
    ...milestones[game.state.players.indexOf(p)]!,
  }));
  const winner = game.state.winner !== null && game.state.winner.length === 1 ? game.state.winner[0]! : null;
  const degraded = seatLabels.map(() => 0);
  const decisions = seatLabels.map(() => 0);
  const usage = seatLabels.map(() => ({ inputTokens: 0, outputTokens: 0 }));
  for (const d of game.decisions) {
    decisions[d.seat]!++;
    if (d.degraded) degraded[d.seat]!++;
    usage[d.seat]!.inputTokens += d.usage.inputTokens;
    usage[d.seat]!.outputTokens += d.usage.outputTokens;
  }
  return {
    seed: game.seed,
    mirrored,
    seatLabels,
    vps,
    profiles,
    winner,
    steps: game.decisions.length,
    decisions,
    degraded,
    usage,
    durationMs,
  };
}

/** 追加写 JSONL 的落盘器；构造即建目录。 */
export class TraceWriter {
  private readonly decisionsPath: string;
  private readonly gamesPath: string;

  constructor(outDir: string) {
    mkdirSync(outDir, { recursive: true });
    this.decisionsPath = join(outDir, 'decisions.jsonl');
    this.gamesPath = join(outDir, 'games.jsonl');
    // 防污染：目录已存在且 games.jsonl 非空（上次跑批残留）→ 拒绝追加。
    if (existsSync(this.gamesPath) && statSync(this.gamesPath).size > 0) {
      throw new Error(
        `拒绝写 ${outDir}：games.jsonl 已非空（上次跑批残留）。` +
        `换新 --out 目录，或用空目录重试。`,
      );
    }
  }

  decision(trace: DecisionTrace & { seed: number; mirrored: boolean }): void {
    appendFileSync(this.decisionsPath, JSON.stringify(trace) + '\n');
  }

  game(record: GameRecord): void {
    appendFileSync(this.gamesPath, JSON.stringify(record) + '\n');
  }
}
