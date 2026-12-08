/**
 * draft（种族选取）阶段 e2e：ws 级两客户端。
 * - friendly：start_game 进 draft → 按座位序锁定 → 全员就绪 → draft_confirm 开局；
 * - auction：选空闲族 + 一次抬价挤人 → confirm 后起始 VP = 10 − 出价（引擎已结算）；
 * - random：不进入 draft，直接开局；
 * - friendly + AI 座位：AI 自动选族，真人确认即可开局。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { agentFactoryFromSpec } from '@gaia/llm';
import { createTestHarness, type Msg, type TestClient } from './helpers.js';

const harness = createTestHarness();

afterEach(async () => {
  await harness.cleanup();
});

const PV = 1;

interface Client {
  c: TestClient;
  token: string;
  seat: number;
}

/** 建房（2 人，指定 factionMode）+ 第二人加入。 */
async function setupRoom(mode: string, extraConfig: Record<string, unknown> = {}): Promise<{ code: string; a: Client; b: Client; port: number }> {
  const server = await harness.startServer({ aiPaceMs: 0 });
  const a = await harness.connect(server.port);
  const credA = await a.send(
    {
      type: 'create_room',
      protocolVersion: PV,
      nickname: 'A',
      config: { playerCount: 2, seed: 42, factionMode: mode, ...extraConfig },
    },
    'credentials',
  );
  const code = (await a.nextMessage('room_state')).room.code as string;
  const b = await harness.connect(server.port);
  const credB = await b.send({ type: 'join_room', protocolVersion: PV, code, nickname: 'B' }, 'credentials');
  return {
    code,
    port: server.port,
    a: { c: a, token: credA.token as string, seat: 0 },
    b: { c: b, token: credB.token as string, seat: 1 },
  };
}

function nextDraft(client: TestClient, pred?: (m: Msg) => boolean): Promise<Msg> {
  return client.nextMessage('draft_state', pred);
}

describe('e2e: draft 种族选取', () => {
  it('friendly：两客户端按座位序锁定，confirm 后按所选族开局', async () => {
    const { a, b } = await setupRoom('friendly');
    a.c.send({ type: 'start_game', protocolVersion: PV, token: a.token });
    // 进入 draft：room_state.drafting=true + draft_state（座位 0 先行动）
    const drafting = await a.c.nextMessage('room_state', (m) => m.room.drafting === true);
    expect(drafting.room.started).toBe(false);
    const d0 = await nextDraft(a.c);
    expect(d0.draft.mode).toBe('friendly');
    expect(d0.draft.currentActor).toBe(0);
    expect(d0.draft.available).toHaveLength(18); // lostFleet 缺省 true

    // 座位 1 抢着行动 → not-your-turn
    b.c.send({ type: 'draft_pick', protocolVersion: PV, token: b.token, faction: 'xenos' });
    const err = await b.c.nextMessage('error');
    expect(err.code).toBe('not-your-turn');

    a.c.send({ type: 'draft_pick', protocolVersion: PV, token: a.token, faction: 'terrans' });
    const d1 = await nextDraft(b.c, (m) => m.draft.currentActor === 1);
    expect(d1.draft.picks['0']).toEqual({ faction: 'terrans', bid: 0 });
    expect(d1.draft.available).not.toContain('terrans');

    // 重复选取已被锁定的族 → invalid-faction
    b.c.send({ type: 'draft_pick', protocolVersion: PV, token: b.token, faction: 'terrans' });
    expect((await b.c.nextMessage('error')).code).toBe('invalid-faction');

    b.c.send({ type: 'draft_pick', protocolVersion: PV, token: b.token, faction: 'xenos' });
    const d2 = await nextDraft(a.c, (m) => m.draft.finished === true);
    expect(d2.draft.picks['1']).toEqual({ faction: 'xenos', bid: 0 });

    // confirm 开局：快照种族 = 所选，起始 VP 全 10
    b.c.send({ type: 'draft_confirm', protocolVersion: PV, token: b.token });
    const started = await a.c.nextMessage('room_state', (m) => m.room.started === true);
    expect(started.room.drafting).toBe(false);
    const snap = await a.c.nextMessage('snapshot');
    expect(snap.state.config.factions).toEqual(['terrans', 'xenos']);
    expect(snap.state.players.map((p: { vp: number }) => p.vp)).toEqual([10, 10]);
  });

  it('friendly：draft 阶段 resume 重连补发的 draft_state 附带开局 preview', async () => {
    const { a, port } = await setupRoom('friendly');
    a.c.send({ type: 'start_game', protocolVersion: PV, token: a.token });
    const d0 = await nextDraft(a.c);
    expect(d0.draft.preview).toBeDefined();

    const reconnected = await harness.connect(port);
    await reconnected.send({ type: 'resume', protocolVersion: PV, token: a.token }, 'credentials');
    const resumed = await nextDraft(reconnected);
    expect(resumed.draft.preview).toBeDefined();
    expect(resumed.draft.preview.board.roundScoring).toHaveLength(6);
    expect(resumed.draft.preview.board.boosters.length).toBeGreaterThan(0);
    expect(resumed.draft.preview.board.ships).toHaveLength(3); // 2 人 LF 移除叛乱号
  });

  it('auction：抬价挤人后 confirm，起始 VP = 10 − 出价', async () => {
    const { a, b } = await setupRoom('auction');
    a.c.send({ type: 'start_game', protocolVersion: PV, token: a.token });
    const d0 = await nextDraft(a.c);
    expect(d0.draft.mode).toBe('auction');
    expect(d0.draft.currentActor).toBe(0);

    // 座位 0 出价 0 持有 terrans
    a.c.send({ type: 'draft_pick', protocolVersion: PV, token: a.token, faction: 'terrans' });
    await nextDraft(b.c, (m) => m.draft.currentActor === 1);

    // 座位 1 抬价 2 挤走座位 0 → 座位 0 回到未分配且成为下一行动者
    b.c.send({ type: 'draft_bid', protocolVersion: PV, token: b.token, faction: 'terrans', bid: 2 });
    const d2 = await nextDraft(a.c, (m) => m.draft.picks['0'] === null);
    expect(d2.draft.picks['1']).toEqual({ faction: 'terrans', bid: 2 });
    expect(d2.draft.currentActor).toBe(0);
    expect(d2.draft.available).not.toContain('terrans'); // terrans 现属座位 1，不在 available
    expect(d2.draft.available).toHaveLength(17);

    // 出价不高于当前价 → invalid-bid
    a.c.send({ type: 'draft_bid', protocolVersion: PV, token: a.token, faction: 'terrans', bid: 2 });
    expect((await a.c.nextMessage('error')).code).toBe('invalid-bid');

    // 座位 0 改选 xenos → 全员持有，finished
    a.c.send({ type: 'draft_pick', protocolVersion: PV, token: a.token, faction: 'xenos' });
    await nextDraft(a.c, (m) => m.draft.finished === true);

    a.c.send({ type: 'draft_confirm', protocolVersion: PV, token: a.token });
    const snap = await a.c.nextMessage('snapshot');
    expect(snap.state.config.factions).toEqual(['xenos', 'terrans']);
    // 起始 VP = 10 − 出价：座位 1 出 2 → 8
    expect(snap.state.players.map((p: { vp: number }) => p.vp)).toEqual([10, 8]);
  });

  it('random：不进入 draft，直接开局', async () => {
    const { a } = await setupRoom('random');
    a.c.send({ type: 'start_game', protocolVersion: PV, token: a.token });
    const started = await a.c.nextMessage('room_state', (m) => m.room.started === true);
    expect(started.room.drafting).toBe(false);
    const snap = await a.c.nextMessage('snapshot');
    expect(snap.state.config.factions).toHaveLength(2);
    // 未收到任何 draft_state
    expect(a.c.received.filter((m) => m.type === 'draft_state')).toHaveLength(0);
  });

  it('friendly + AI 座位：AI 自动选族，真人 confirm 开局', async () => {
    const server = await harness.startServer({ aiPaceMs: 0 });
    const a = await harness.connect(server.port);
    const credA = await a.send(
      {
        type: 'create_room',
        protocolVersion: PV,
        nickname: 'A',
        config: { playerCount: 2, seed: 42, factionMode: 'friendly', aiSeats: [{ difficulty: 'easy' }] },
      },
      'credentials',
    );
    a.send({ type: 'start_game', protocolVersion: PV, token: credA.token as string });
    const d0 = await nextDraft(a);
    expect(d0.draft.currentActor).toBe(0);
    // 真人（座位 0）锁定后，AI（座位 1）自动选族 → finished
    a.send({ type: 'draft_pick', protocolVersion: PV, token: credA.token as string, faction: 'itars' });
    const fin = await nextDraft(a, (m) => m.draft.finished === true);
    expect(fin.draft.picks['0']).toEqual({ faction: 'itars', bid: 0 });
    expect(fin.draft.picks['1']).not.toBeNull();
    a.send({ type: 'draft_confirm', protocolVersion: PV, token: credA.token as string });
    const snap = await a.nextMessage('snapshot');
    expect(snap.state.config.factions[0]).toBe('itars');
    expect(snap.state.players).toHaveLength(2);
  });
});

describe('e2e: 玩家 + builtin:eval AI 选族顺序与行动节奏', () => {
  async function createAiRoom(
    aiFactionOrder: 'human-then-ai-random' | 'human-then-assign-ai' | 'ai-random-then-human',
    seed: number,
  ): Promise<{ c: TestClient; token: string }> {
    const server = await harness.startServer({ aiMinResponseMs: 15, aiPaceMs: 5 });
    const c = await harness.connect(server.port);
    const cred = await c.send(
      {
        type: 'create_room',
        protocolVersion: PV,
        nickname: '玩家',
        config: {
          playerCount: 3,
          seed,
          factionMode: 'friendly',
          aiFactionOrder,
          aiSeats: [
            { difficulty: 'normal', spec: 'builtin:eval' },
            { difficulty: 'normal', spec: 'builtin:eval' },
          ],
        },
      },
      'credentials',
    );
    return { c, token: cred.token as string };
  }

  it('ai-random-then-human：AI 先随机选完，玩家再选并 confirm 开局（AI 昵称标估价AI）', async () => {
    const { c, token } = await createAiRoom('ai-random-then-human', 3);
    c.send({ type: 'start_game', protocolVersion: PV, token });
    const drafting = await c.nextMessage('room_state', (m) => m.room.drafting === true);
    expect(drafting.room.seats.filter((s: { isAI: boolean }) => s.isAI).map((s: { nickname: string }) => s.nickname))
      .toEqual(['AI-1 · 估价', 'AI-2 · 估价']);
    const ready = await nextDraft(c, (m) => m.draft.currentActor === 0);
    expect(ready.draft.picks['1']).not.toBeNull();
    expect(ready.draft.picks['2']).not.toBeNull();
    expect(ready.draft.picks['0']).toBeNull();
    c.send({ type: 'draft_pick', protocolVersion: PV, token, faction: 'geodens' });
    const fin = await nextDraft(c, (m) => m.draft.finished === true);
    const expected = [fin.draft.picks['0'].faction, fin.draft.picks['1'].faction, fin.draft.picks['2'].faction];
    expect(new Set(expected).size).toBe(3);
    c.send({ type: 'draft_confirm', protocolVersion: PV, token });
    const snap = await c.nextMessage('snapshot');
    expect(snap.state.config.factions).toEqual(expected);
  });

  it('human-then-ai-random：玩家先选，AI 随后自动随机补齐', async () => {
    const { c, token } = await createAiRoom('human-then-ai-random', 3);
    c.send({ type: 'start_game', protocolVersion: PV, token });
    const d0 = await nextDraft(c);
    expect(d0.draft.currentActor).toBe(0);
    c.send({ type: 'draft_pick', protocolVersion: PV, token, faction: 'terrans' });
    const fin = await nextDraft(c, (m) => m.draft.finished === true);
    expect(fin.draft.picks['0']).toEqual({ faction: 'terrans', bid: 0 });
    // 与 terrans 正反面互斥的 lantids 不得被 AI 抽中
    expect([fin.draft.picks['1'].faction, fin.draft.picks['2'].faction]).not.toContain('lantids');
  });

  it('human-then-assign-ai：玩家先自选，再依次为两个 AI 指定种族后 confirm 开局', async () => {
    const { c, token } = await createAiRoom('human-then-assign-ai', 3);
    c.send({ type: 'start_game', protocolVersion: PV, token });
    const d0 = await nextDraft(c);
    expect(d0.draft.currentActor).toBe(0);
    expect(d0.draft.assigner).toBe(0);
    c.send({ type: 'draft_pick', protocolVersion: PV, token, faction: 'itars' });
    const d1 = await nextDraft(c, (m) => m.draft.picks['0'] !== null);
    const ai1 = d1.draft.currentActor as number;
    expect(ai1).not.toBe(0);
    // 小延时确认 AI 不会自动代选
    await new Promise((r) => setTimeout(r, 60));
    expect(c.received.some((m) => m.type === 'draft_state' && m.draft.picks[String(ai1)] !== null)).toBe(false);
    c.send({ type: 'draft_pick', protocolVersion: PV, token, faction: 'xenos' });
    const d2 = await nextDraft(c, (m) => m.draft.picks[String(ai1)] !== null);
    const ai2 = d2.draft.currentActor as number;
    expect(ai2).not.toBe(0);
    expect(ai2).not.toBe(ai1);
    c.send({ type: 'draft_pick', protocolVersion: PV, token, faction: 'hadsch-hallas' });
    await nextDraft(c, (m) => m.draft.finished === true);
    c.send({ type: 'draft_confirm', protocolVersion: PV, token });
    const snap = await c.nextMessage('snapshot');
    const expected: string[] = [];
    expected[0] = 'itars';
    expected[ai1] = 'xenos';
    expected[ai2] = 'hadsch-hallas';
    expect(snap.state.config.factions).toEqual(expected);
  });

  it('driveAI：ai_thinking(true) 先于落子到达，setup 响应与主行动均满足最小耗时下限', async () => {
    const server = await harness.startServer({
      aiAgentFactory: agentFactoryFromSpec('builtin:random'),
      aiMinStepMs: 180,
      aiMinResponseMs: 60,
      aiPaceMs: 10,
    });
    const c = await harness.connect(server.port);
    const frames: { type: string; seat?: number; thinking?: boolean; phase?: string; actionType?: string; at: number }[] = [];
    let phase = 'setup';
    c.ws.on('message', (data: Buffer) => {
      const m = JSON.parse(data.toString()) as Msg;
      const now = Date.now();
      if (m.type === 'snapshot') phase = m.state.phase as string;
      if (m.type === 'ai_thinking' || m.type === 'action_applied') {
        frames.push({ type: m.type, seat: m.seat ?? m.player, thinking: m.thinking, phase, actionType: m.action?.type, at: now });
      }
    });
    const cred = await c.send(
      {
        type: 'create_room',
        protocolVersion: PV,
        nickname: 'P0',
        config: { playerCount: 2, seed: 42, factionMode: 'random', aiSeats: [{ difficulty: 'normal', spec: 'builtin:eval' }] },
      },
      'credentials',
    );
    c.send({ type: 'start_game', protocolVersion: PV, token: cred.token as string });
    let sawMainAction = false;
    for (let seq = 0; seq < 30; seq++) {
      const snap = await c.nextMessage('snapshot', (m) => m.seq === seq, 10_000);
      const legal = snap.legalActions as Record<string, unknown>[];
      if (legal.length > 0) {
        // 真人在行动阶段优先提交非免费主行动，确保覆盖到 AI 的主行动回合
        const main = legal.find((a) => !['free-conversion', 'burn', 'confirm-turn', 'income-order'].includes(a.type as string)) ?? legal[0]!;
        if (snap.state.phase === 'action' && !['charge', 'decline-charge'].includes(main.type as string) && seq > 12) {
          sawMainAction = true;
        }
        c.send({ type: 'submit_action', protocolVersion: PV, token: cred.token as string, action: main });
        if (sawMainAction && seq > 20) break;
      }
    }
    await new Promise((r) => setTimeout(r, 350));
    const quickTypes = new Set(['charge', 'decline-charge', 'income-order', 'brainstone-charge', 'confirm-turn', 'free-conversion', 'burn']);
    const pendingSince = new Map<number, number>();
    let quickChecked = 0;
    let mainChecked = 0;
    for (const f of frames) {
      if (f.type === 'ai_thinking') {
        if (f.thinking) pendingSince.set(f.seat!, f.at);
        else pendingSince.delete(f.seat!);
        continue;
      }
      if (f.type !== 'action_applied' || f.seat === 0) continue;
      const start = pendingSince.get(f.seat!);
      expect(start, 'AI 落子前必须先收到该座位的 ai_thinking(true)').toBeDefined();
      const elapsed = f.at - start!;
      if (f.phase === 'setup' || quickTypes.has(f.actionType ?? '')) {
        expect(elapsed).toBeGreaterThanOrEqual(40);
        quickChecked++;
      } else if (f.phase === 'action') {
        expect(elapsed).toBeGreaterThanOrEqual(140);
        mainChecked++;
      }
    }
    expect(quickChecked).toBeGreaterThan(0);
    expect(mainChecked).toBeGreaterThan(0);
  });
});

describe('e2e: setup 阶段人类确认闸（setupTurnHold）', () => {
  it('人类放起始矿后未点完成前 AI 不得行动；confirm-turn 后 AI 才继续', async () => {
    const server = await harness.startServer({
      aiAgentFactory: agentFactoryFromSpec('builtin:random'),
      aiMinResponseMs: 10,
      aiPaceMs: 5,
    });
    const c = await harness.connect(server.port);
    const cred = await c.send(
      {
        type: 'create_room',
        protocolVersion: PV,
        nickname: 'P0',
        // seed 2 的 2p turnOrder = [1, 0]：AI 先放矿，随后人类行动；不传 spec 走上方注入的 builtin:random 快速工厂
        config: { playerCount: 2, seed: 2, factionMode: 'random', aiSeats: [{ difficulty: 'normal' }] },
      },
      'credentials',
    );
    const token = cred.token as string;
    c.send({ type: 'start_game', protocolVersion: PV, token });

    // 2p seed 2：AI 放第 1 矿 → 人类放第 1 矿 → 人类放第 2 矿（mines-2 序 [0,1]）→ 排到 AI
    let checkedHolds = 0;
    for (let seq = 0; seq < 6; seq++) {
      const snap = await c.nextMessage('snapshot', (m) => m.seq === seq, 10_000);
      const mine = (snap.legalActions as { type: string; hex?: string }[]).find((a) => a.type === 'place-initial-mine');
      if (mine === undefined) continue;
      c.send({ type: 'submit_action', protocolVersion: PV, token, action: mine });
      const heldSnap = await c.nextMessage('snapshot', (m) => m.seq === seq + 1, 10_000);
      expect(heldSnap.state.turnHold).toBe(0);
      expect(heldSnap.legalActions).toEqual([{ type: 'confirm-turn' }]);

      // 未点完成：等待 200ms 不得出现任何后续 action_applied（后续玩家/AI 被锁死）
      await new Promise((r) => setTimeout(r, 200));
      const heldSeq = heldSnap.seq as number;
      expect(c.received.some((m) => m.type === 'action_applied' && m.seq >= heldSeq)).toBe(false);
      checkedHolds++;

      c.send({ type: 'submit_action', protocolVersion: PV, token, action: { type: 'confirm-turn' } });
      seq = heldSeq; // for 循环 seq++ 后恰为确认后的下一个 seq（heldSeq + 1）
    }
    expect(checkedHolds).toBe(2);
    // 人类两次确认后轮到排在后面的 AI：AI 自动落子推进
    const aiActed = await c.nextMessage('action_applied', (m) => m.player === 1 && m.seq >= 6, 10_000);
    expect(aiActed.player).toBe(1);
  });
});
