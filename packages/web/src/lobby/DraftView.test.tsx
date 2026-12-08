/**
 * DraftView（种族选取）渲染契约测试：
 * - 房态切换：room.drafting=true + draft_state → 种族网格（18 族图 + 中文名）；
 * - 当前行动者高亮"轮到你了"；非本人回合族格禁用；
 * - friendly：点空闲族发 draft_pick；已被锁定的族禁用并显示持有者昵称；
 * - auction：点已被持有族弹出加价输入（显示当前价）→ draft_bid；全员就绪 → draft_confirm。
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@gaia/protocol';
import type { DraftState, FactionMode } from '@gaia/protocol';
import { newGame } from '@gaia/engine';
import { filterStateFor } from '@gaia/protocol';
import type { FactionId } from '@gaia/engine';
import { RoomView } from './Lobby';
import type { GameStore } from '../game/store';
import { lastWs, roomFixture, setupStore } from '../test/fakes';
import type { FakeWebSocket } from '../test/fakes';

function draftFixture(overrides: Partial<DraftState> = {}): DraftState {
  return {
    mode: 'friendly',
    turnOrder: [0, 1],
    currentActor: 0,
    picks: { 0: null, 1: null },
    available: ['terrans', 'xenos'],
    finished: false,
    ...overrides,
  };
}

/** 渲染 RoomView 并进入 draft 态（2 人房，本人座位 0）。 */
function renderInDraft(draft: DraftState, factionMode: FactionMode = 'friendly'): { store: GameStore; ws: FakeWebSocket } {
  const { store } = setupStore();
  render(<RoomView store={store} />);
  store.connect();
  const ws = lastWs();
  act(() => {
    ws.open();
    ws.emit({ type: 'credentials', protocolVersion: PROTOCOL_VERSION, seat: 0, token: 'tok-me' });
    ws.emit({
      type: 'room_state',
      protocolVersion: PROTOCOL_VERSION,
      room: roomFixture({
        config: { playerCount: 2, lostFleet: true, factionMode },
        seats: [
          { seat: 0, nickname: '甲', isAI: false, connected: true },
          { seat: 1, nickname: '乙', isAI: false, connected: true },
        ],
        drafting: true,
      }),
      yourSeat: 0,
    });
    ws.emit({ type: 'draft_state', protocolVersion: PROTOCOL_VERSION, draft });
  });
  return { store, ws };
}

describe('<DraftView>', () => {
  it('draft 态渲染种族网格（18 族）与"轮到你了"提示', () => {
    renderInDraft(draftFixture());
    expect(screen.getByTestId('draft-view')).toBeInTheDocument();
    expect(screen.getByTestId('draft-turn-hint')).toHaveTextContent('轮到你了');
    // 18 族格（lostFleet=true）
    expect(screen.getByTestId('draft-faction-terrans')).toBeInTheDocument();
    expect(screen.getByTestId('draft-faction-space-giants')).toBeInTheDocument();
    expect(screen.getByTestId('draft-faction-terrans')).toHaveTextContent('人类');
    // 等待大厅的座位面板不再显示
    expect(screen.queryByTestId('start-game')).not.toBeInTheDocument();
  });

  it('setup 信息区：顺位（先手标注）/ 回合计分 / 终局条件 / 地图预览', () => {
    const preview = filterStateFor(
      newGame({ playerCount: 2, seed: 42, factions: ['terrans', 'lantids'], lostFleet: true }),
    );
    renderInDraft(draftFixture({ turnOrder: [1, 0], currentActor: 1, preview }));
    const info = screen.getByTestId('draft-info');
    expect(info).toBeInTheDocument();
    // 顺位：乙先手（座位 1 在首位，带「先手」标注）
    const order = screen.getByTestId('draft-turn-order');
    expect(order).toHaveTextContent('1. 乙（先手）');
    expect(order).toHaveTextContent('2. 甲');
    // 计分板：整块实图计分板（与对局右栏同款）——6 回合计分片 + 2 终局片入槽
    const sb = screen.getByTestId('draft-scoring');
    expect(sb.querySelector('[data-testid="scoreboard-board"]')).not.toBeNull();
    expect(sb.querySelectorAll('img.sb-round-tile')).toHaveLength(6);
    expect(sb.querySelectorAll('img.sb-final-tile')).toHaveLength(2);
    // 地图预览容器渲染（BoardSvg）
    expect(screen.getByTestId('draft-map').querySelector('svg')).not.toBeNull();
    // LF 飞船面板（2 人局 3 艘；含船上科技片/金框标记/圣器叠加层）
    const fleet = screen.getByTestId('draft-fleet');
    expect(fleet.querySelectorAll('.ship-card')).toHaveLength(preview.board.ships.length);
  });

  it('4 人 LF 选族页展示全部四艘飞船', () => {
    const preview = filterStateFor(
      newGame({ playerCount: 4, seed: 42, factions: ['terrans', 'lantids', 'xenos', 'gleens'], lostFleet: true }),
    );
    renderInDraft(draftFixture({
      turnOrder: [0, 1, 2, 3],
      picks: { 0: null, 1: null, 2: null, 3: null },
      preview,
    }));
    expect(preview.board.ships).toHaveLength(4);
    expect(screen.getByTestId('draft-fleet').querySelectorAll('.ship-card')).toHaveLength(4);
  });

  it('基础局（未启用 LF）选族页不渲染四艘飞船面板', () => {
    const preview = filterStateFor(
      newGame({ playerCount: 2, seed: 42, factions: ['terrans', 'lantids'], lostFleet: false }),
    );
    const { store } = renderInDraft(draftFixture({ preview }));
    const ws = lastWs();
    act(() => {
      ws.emit({
        type: 'room_state',
        protocolVersion: PROTOCOL_VERSION,
        room: roomFixture({ config: { playerCount: 2, lostFleet: false, factionMode: 'friendly' }, drafting: true }),
        yourSeat: 0,
      });
    });
    void store;
    expect(screen.queryByTestId('draft-fleet')).toBeNull();
  });

  it('friendly：点空闲族进入待确认，点【确认选取】才发 draft_pick；被锁定族禁用并显示持有者', () => {
    const { ws } = renderInDraft(
      draftFixture({ picks: { 0: { faction: 'terrans', bid: 0 }, 1: null }, currentActor: 0 }),
    );
    expect(screen.getByTestId('draft-holder-terrans')).toHaveTextContent('甲');
    expect(screen.getByTestId('draft-faction-terrans')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('draft-faction-xenos'));
    expect(ws.lastSent()).toBeUndefined();
    expect(screen.getByTestId('draft-pick-pending-text')).toHaveTextContent('异空族');
    fireEvent.click(screen.getByTestId('draft-pick-confirm'));
    expect(ws.lastSent()).toEqual({
      type: 'draft_pick',
      protocolVersion: PROTOCOL_VERSION,
      token: 'tok-me',
      faction: 'xenos',
    });
  });

  it('防误触：点击后可改选或取消，均不直接提交；探索板冲突族提前标注不可选', () => {
    const { ws } = renderInDraft(
      draftFixture({ picks: { 0: null, 1: { faction: 'terrans', bid: 0 } }, currentActor: 0 }),
    );
    // terrans 与 lantids 共用探索板正反面
    expect(screen.getByTestId('draft-blocked-lantids')).toHaveTextContent('探索板冲突');
    fireEvent.click(screen.getByTestId('draft-faction-lantids'));
    expect(screen.queryByTestId('draft-pick-bar')).toBeNull();

    fireEvent.click(screen.getByTestId('draft-faction-xenos'));
    expect(screen.getByTestId('draft-pick-pending-text')).toHaveTextContent('异空族');
    fireEvent.click(screen.getByTestId('draft-faction-itars'));
    expect(screen.getByTestId('draft-pick-pending-text')).toHaveTextContent('伊塔星人');
    fireEvent.click(screen.getByTestId('draft-pick-cancel'));
    expect(screen.queryByTestId('draft-pick-bar')).toBeNull();
    expect(ws.lastSent()).toBeUndefined();
  });

  it('非本人回合：所有族格禁选、提示等待对方，但悬停任意种族均可预览族板 + LF 飞船面板', () => {
    const { ws } = renderInDraft(draftFixture({ currentActor: 1 }));
    expect(screen.getByTestId('draft-turn-hint')).toHaveTextContent('等待 乙 选族');
    expect(screen.getByTestId('draft-faction-xenos')).toHaveAttribute('aria-disabled', 'true');

    fireEvent.mouseEnter(screen.getByTestId('draft-faction-geodens'));
    expect(screen.getByTestId('draft-preview-name')).toHaveTextContent('晶矿星人');
    expect(screen.getByTestId('draft-hover-ship')).toHaveAttribute('src', '/assets/factions/panels/geodens.png');
    fireEvent.mouseLeave(screen.getByTestId('draft-faction-geodens'));
    fireEvent.mouseEnter(screen.getByTestId('draft-faction-baltaks'));
    expect(screen.getByTestId('draft-preview-name')).toHaveTextContent('炽炎族');
    expect(screen.getByTestId('draft-hover-ship')).toHaveAttribute('src', '/assets/factions/panels/baltaks.png');

    // 等待方点击只更新预览，不出现确认条、不发消息
    fireEvent.click(screen.getByTestId('draft-faction-baltaks'));
    expect(screen.queryByTestId('draft-pick-bar')).toBeNull();
    expect(ws.lastSent()).toBeUndefined();
  });

  it('auction：点已被持有族弹出加价输入（显示当前价），提交发 draft_bid', () => {
    const { ws } = renderInDraft(
      draftFixture({
        mode: 'auction',
        picks: { 0: null, 1: { faction: 'terrans', bid: 2 } },
        available: ['xenos'],
        currentActor: 0,
      }),
      'auction',
    );
    // 持有者行显示当前出价
    expect(screen.getByTestId('draft-holder-terrans')).toHaveTextContent('乙 · 出价 2');
    // 被持有族在 auction 下可点（打开加价输入）
    fireEvent.click(screen.getByTestId('draft-faction-terrans'));
    expect(screen.getByTestId('draft-bid-form')).toHaveTextContent('当前价 2，可出 3–11');
    fireEvent.change(screen.getByTestId('draft-bid-input'), { target: { value: '4' } });
    fireEvent.click(screen.getByTestId('draft-bid-submit'));
    expect(ws.lastSent()).toEqual({
      type: 'draft_bid',
      protocolVersion: PROTOCOL_VERSION,
      token: 'tok-me',
      faction: 'terrans',
      bid: 4,
    });
  });

  it('auction：自己的族被挤后提示重新选择；点空闲族出价 0 持有', () => {
    const { ws } = renderInDraft(
      draftFixture({
        mode: 'auction',
        picks: { 0: null, 1: { faction: 'terrans', bid: 1 } },
        available: ['xenos'],
        currentActor: 0,
      }),
      'auction',
    );
    expect(screen.getByTestId('draft-outbid')).toHaveTextContent('你的种族被出价挤掉了');
    fireEvent.click(screen.getByTestId('draft-faction-xenos'));
    expect(ws.lastSent()).toBeUndefined();
    fireEvent.click(screen.getByTestId('draft-pick-confirm'));
    expect(ws.lastSent()).toEqual({
      type: 'draft_pick',
      protocolVersion: PROTOCOL_VERSION,
      token: 'tok-me',
      faction: 'xenos',
    });
  });

  it('全员就绪：显示确认按钮与各座位结果，点击发 draft_confirm', () => {
    const { ws } = renderInDraft(
      draftFixture({
        picks: { 0: { faction: 'terrans', bid: 0 }, 1: { faction: 'xenos', bid: 0 } },
        available: [],
        currentActor: null,
        finished: true,
      }),
    );
    expect(screen.getByTestId('draft-turn-hint')).toHaveTextContent('全员就绪');
    expect(screen.getByTestId('draft-pick-0')).toHaveTextContent('甲：人类');
    expect(screen.getByTestId('draft-pick-1')).toHaveTextContent('乙：异空族');
    fireEvent.click(screen.getByTestId('draft-confirm'));
    expect(ws.lastSent()).toEqual({ type: 'draft_confirm', protocolVersion: PROTOCOL_VERSION, token: 'tok-me' });
  });

  it('auction 就绪摘要显示起始 VP（10 − 出价）', () => {
    renderInDraft(
      draftFixture({
        mode: 'auction',
        picks: { 0: { faction: 'terrans' as FactionId, bid: 3 }, 1: { faction: 'xenos' as FactionId, bid: 0 } },
        available: [],
        currentActor: null,
        finished: true,
      }),
      'auction',
    );
    expect(screen.getByTestId('draft-pick-0')).toHaveTextContent('起始 VP 7');
    expect(screen.getByTestId('draft-pick-1')).toHaveTextContent('起始 VP 10');
  });
});

describe('<DraftView> 人机选族顺序', () => {
  it('human-then-assign-ai：assigner 在 AI 回合可代选，提示「请帮 AI 选族」', () => {
    const { store, ws } = renderInDraft(
      draftFixture({
        picks: { 0: { faction: 'terrans', bid: 0 }, 1: null },
        currentActor: 1,
        aiOrder: 'human-then-assign-ai',
        aiSeats: [false, true],
        pickSequence: [0, 1],
        assigner: 0,
        preview: filterStateFor(newGame({ playerCount: 2, seed: 42, factions: ['terrans', 'lantids'], lostFleet: true })),
      }),
    );
    act(() => {
      ws.emit({
        type: 'room_state',
        protocolVersion: PROTOCOL_VERSION,
        room: roomFixture({
          config: { playerCount: 2, lostFleet: true, factionMode: 'friendly', aiFactionOrder: 'human-then-assign-ai' },
          seats: [
            { seat: 0, nickname: '甲', isAI: false, connected: true },
            { seat: 1, nickname: 'AI-1 · 估价', isAI: true, connected: true },
          ],
          drafting: true,
        }),
        yourSeat: 0,
      });
    });
    expect(store.getState().draft?.assigner).toBe(0);
    expect(screen.getByTestId('draft-turn-hint')).toHaveTextContent('轮到你了：请帮 AI-1 · 估价 选族');
    expect(screen.getByTestId('draft-order-1')).toHaveTextContent('[AI]');
    expect(screen.getByTestId('draft-faction-terrans')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('draft-faction-xenos'));
    expect(screen.getByTestId('draft-pick-pending-text')).toHaveTextContent('为 AI-1 · 估价 选：异空族');
    fireEvent.click(screen.getByTestId('draft-pick-confirm'));
    expect(ws.lastSent()).toEqual({ type: 'draft_pick', protocolVersion: PROTOCOL_VERSION, token: 'tok-me', faction: 'xenos' });
  });

  it('human-then-assign-ai：非 assigner 真人只能等待，不可代选', () => {
    const { ws } = renderInDraft(
      draftFixture({
        picks: { 0: null, 1: null },
        currentActor: 1,
        aiOrder: 'human-then-assign-ai',
        aiSeats: [false, true],
        pickSequence: [0, 1],
        assigner: 1,
      }),
    );
    // 本人是座位 0，当前 AI 座位 1 也是 assigner 场景外：改为座位 1 为 AI、assigner 为另一真人时
    act(() => {
      ws.emit({
        type: 'draft_state',
        protocolVersion: PROTOCOL_VERSION,
        draft: draftFixture({
          turnOrder: [0, 1, 2],
          picks: { 0: null, 1: null, 2: null },
          currentActor: 2,
          aiOrder: 'human-then-assign-ai',
          aiSeats: [false, false, true],
          pickSequence: [0, 1, 2],
          assigner: 1,
        }),
      });
      ws.emit({
        type: 'room_state',
        protocolVersion: PROTOCOL_VERSION,
        room: roomFixture({
          config: { playerCount: 3, lostFleet: true, factionMode: 'friendly' },
          seats: [
            { seat: 0, nickname: '甲', isAI: false, connected: true },
            { seat: 1, nickname: '乙', isAI: false, connected: true },
            { seat: 2, nickname: 'AI-1 · 估价', isAI: true, connected: true },
          ],
          drafting: true,
        }),
        yourSeat: 0,
      });
    });
    expect(screen.getByTestId('draft-turn-hint')).toHaveTextContent('等待 乙 帮 AI-1 · 估价 选族');
    expect(screen.getByTestId('draft-faction-xenos')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('draft-faction-xenos'));
    expect(ws.lastSent()).toBeUndefined();
  });
});

describe('<DraftView> 多真人等待预览与 setup 信息完整展示', () => {
  it('等待中的另一真人点击种族后移开鼠标仍保持预览，且无确认条；中栏展示计分板与助推器池', () => {
    const preview = filterStateFor(newGame({ playerCount: 2, seed: 42, factions: ['terrans', 'lantids'], lostFleet: true }));
    const { ws } = renderInDraft(draftFixture({ currentActor: 1, preview }));
    expect(screen.getByTestId('draft-boosters').querySelector('[data-testid="boosters-strip"]')).not.toBeNull();
    expect(screen.getByTestId('draft-scoring').querySelector('[data-testid="scoreboard-board"]')).not.toBeNull();

    const card = screen.getByTestId('draft-faction-geodens');
    fireEvent.mouseEnter(card);
    fireEvent.click(card);
    fireEvent.mouseLeave(card);
    // 移开鼠标后仍固定显示点击的种族（族板 + 飞船面板），但等待方绝不出现确认条
    expect(screen.getByTestId('draft-preview-name')).toHaveTextContent('晶矿星人');
    expect(screen.getByTestId('draft-hover-ship')).toHaveAttribute('src', '/assets/factions/panels/geodens.png');
    expect(screen.queryByTestId('draft-pick-bar')).toBeNull();
    expect(ws.lastSent()).toBeUndefined();
  });
});
