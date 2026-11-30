/**
 * bench 核心逻辑守护（不烧 token：只用 random/heuristic 插件跑 2 局）：
 * - driveGame 异步驱动完整对局（setup → 行动 → game-over），行动日志可重放；
 * - gameRecord 汇总形状（vps/winner/degraded/usage）。
 * 真 LLM 跑批是手动行为（npm run bench），不进测试。
 */
import { describe, expect, it } from 'vitest';
import { applyAction, enumerateActions, newGame, stableStringify, type GameConfig } from '@gaia/engine';
import { createAgent } from '../src/agents/registry.js';
import { HeuristicAgent } from '../src/heuristic.js';
import { driveGame } from '../bench/drive-game.js';
import { gameRecord } from '../bench/trace.js';

const CONFIG: GameConfig = { playerCount: 2, seed: 1, factions: ['terrans', 'xenos'], lostFleet: true };

describe('bench driveGame', () => {
  it('heuristic vs random 完整对局跑通，日志可重放到逐字节一致终态', async () => {
    const agents = [
      createAgent('builtin:heuristic', { seat: 0 }),
      createAgent('builtin:random', { seat: 1 }),
    ];
    const game = await driveGame({ ...CONFIG }, agents);
    expect(game.state.phase).toBe('game-over');
    expect(game.state.winner).not.toBeNull();
    expect(game.decisions.length).toBeGreaterThan(50);
    expect(game.log.length).toBe(game.decisions.length);
    // 重放：newGame(同 config) + 逐条 applyAction → 逐字节一致。
    let replay = newGame({ ...CONFIG });
    for (const a of game.log) {
      replay = applyAction(replay, a);
    }
    expect(stableStringify(replay)).toBe(stableStringify(game.state));
    // 决策记录形状：chosenRank 0 起、usage 字段齐备。
    for (const d of game.decisions.slice(0, 20)) {
      expect(d.chosenRank).toBeGreaterThanOrEqual(0);
      expect(d.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    }
  }, 120_000);

  it('heuristic 内战跑通 + gameRecord 汇总', async () => {
    const agents = [new HeuristicAgent(), new HeuristicAgent()];
    const game = await driveGame({ ...CONFIG, seed: 2 }, agents);
    const record = gameRecord(game, ['heuristic', 'heuristic'], false, 123);
    expect(record.vps.length).toBe(2);
    expect(record.profiles.map((p) => p.faction)).toEqual(['terrans', 'xenos']);
    expect(record.profiles[0]!.researchLevels).toBeGreaterThanOrEqual(0);
    expect(record.profiles[0]!.federationsByRound3).toBeGreaterThanOrEqual(0);
    expect(record.profiles[0]!.advancedByRound3).toBeGreaterThanOrEqual(0);
    expect(record.profiles[0]!.techTilesByRound3).toBeGreaterThanOrEqual(0);
    expect(record.profiles[0]!.firstFederationRound === null || record.profiles[0]!.firstFederationRound! >= 0).toBe(true);
    expect(record.profiles[0]!.firstAdvancedRound === null || record.profiles[0]!.firstAdvancedRound! >= 0).toBe(true);
    expect(record.profiles[0]!.firstFederationSatellites === null || record.profiles[0]!.firstFederationSatellites! >= 0).toBe(true);
    expect(record.profiles[0]!.federationSatellites).toBeGreaterThanOrEqual(0);
    expect(record.steps).toBe(game.decisions.length);
    expect(record.degraded[0]! + record.degraded[1]!).toBe(record.steps);
    expect(record.winner === null || record.winner === 0 || record.winner === 1).toBe(true);
    expect(record.usage).toEqual([
      { inputTokens: 0, outputTokens: 0 },
      { inputTokens: 0, outputTokens: 0 },
    ]);
  }, 120_000);
});

describe('bench 科技发展画像', () => {
  it('飞船行动嵌套载荷中的高级片计入 R3 科技与首高级轮次', () => {
    const state = newGame({
      playerCount: 4,
      seed: 1,
      factions: ['terrans', 'xenos', 'geodens', 'itars'],
      lostFleet: true,
    });
    state.phase = 'action';
    state.setupStage = null;
    state.setupQueue = [];
    state.currentPlayerIdx = 0;
    state.round = 2;
    const p = state.players[0]!;
    p.shuttles.push({ ship: 'rebellion', slot: 0 });
    p.resources.qic = 3;
    p.research.sci = 4;
    p.techTiles = ['tech4'];
    p.federationTokens = [{ id: 'fed5', flipped: false }];
    state.board.advTechTiles.fill(null);
    state.board.advTechTiles[5] = 'advtech13';
    const legal = enumerateActions(state, 0);
    const action = legal.find((a) =>
      a.type === 'ship-action' && a.action === 'ship-tech-tile' && a.payload?.advTechTile === 'advtech13',
    )!;
    expect(action).toBeDefined();
    const next = applyAction(state, action);
    const record = gameRecord({
      seed: 1,
      state: next,
      log: [action],
      decisions: [{
        seq: 0, seat: 0, phase: 'action', round: 2, legalCount: 1, chosenRank: 0,
        heuristicTop: '', chosen: '', reason: '', degraded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
      }],
    }, ['eval', 'eval', 'eval', 'eval'], false, 1);
    expect(next.players[0]!.advTechTiles.map((t) => t.id)).toEqual(['advtech13']);
    expect(record.profiles[0]!.techTilesByRound3).toBe(1);
    expect(record.profiles[0]!.advancedByRound3).toBe(1);
    expect(record.profiles[0]!.firstAdvancedRound).toBe(2);
  });
});
