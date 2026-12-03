import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newGame } from '@gaia/engine';
import type { Action, PlayerIndex } from '@gaia/engine';
import { filterStateFor } from '@gaia/protocol';
import type { FilteredState } from '@gaia/protocol';
import { ActionAnnouncement } from './ActionAnnouncement';
import type { LogEntry } from './store';

afterEach(() => {
  vi.useRealTimers();
});

function makeState(): FilteredState {
  return filterStateFor(newGame({ playerCount: 2, seed: 7, factions: ['terrans', 'xenos'], lostFleet: true }));
}

function entry(seq: number, player: PlayerIndex, action: Action, reason?: string): LogEntry {
  return { seq, player, action, events: [], ...(reason !== undefined ? { reason } : {}) };
}

function renderBanner(log: LogEntry[], opts: { seq?: number; thinkingSeats?: PlayerIndex[] } = {}) {
  const state = makeState();
  const seq = opts.seq ?? (log.at(-1)?.seq ?? -1) + 1;
  return render(
    <ActionAnnouncement
      state={state}
      seq={seq}
      log={log}
      nicknames={['我', 'AI-1']}
      aiSeats={[false, true]}
      thinkingSeats={opts.thinkingSeats ?? []}
      aiDurationMs={1000}
      humanDurationMs={500}
    />,
  );
}

describe('<ActionAnnouncement>', () => {
  it('首屏大段历史日志快进不重播；AI 思考中持续显示提示', () => {
    vi.useFakeTimers();
    const history: LogEntry[] = [
      entry(0, 0, { type: 'place-initial-mine', hex: '0,0' }),
      entry(1, 1, { type: 'place-initial-mine', hex: '1,0' }, 'setup'),
      entry(2, 1, { type: 'place-initial-mine', hex: '2,0' }, 'setup'),
      entry(3, 0, { type: 'place-initial-mine', hex: '0,1' }),
    ];
    renderBanner(history, { thinkingSeats: [1] });
    expect(screen.queryByTestId('action-announce')).toBeNull();
    expect(screen.getByTestId('ai-thinking-banner')).toHaveTextContent('AI-1（异空族） 思考中…');
  });

  it('实时 AI 主行动串行播报（同帧多条排队逐条播足时长），免费/响应行动不刷屏', () => {
    vi.useFakeTimers();
    const base: LogEntry[] = [];
    const { rerender } = renderBanner(base);
    // 同帧追加：AI 免费兑换（静默）→ AI 建矿（播 1s）→ AI confirm-turn（静默）→ AI 研究（播 1s）
    const next: LogEntry[] = [
      ...base,
      entry(2, 1, { type: 'free-conversion', conversion: 'pw1-c' }, 'eval'),
      entry(3, 1, { type: 'build-mine', hex: '3,-1' }, 'eval'),
      entry(4, 1, { type: 'confirm-turn' }, 'eval'),
      entry(5, 1, { type: 'research', track: 'nav' }, 'eval'),
    ];
    const state = makeState();
    rerender(
      <ActionAnnouncement
        state={state}
        seq={6}
        log={next}
        nicknames={['我', 'AI-1']}
        aiSeats={[false, true]}
        thinkingSeats={[]}
        aiDurationMs={1000}
        humanDurationMs={500}
      />,
    );
    const first = screen.getByTestId('action-announce');
    expect(first).toHaveTextContent('AI-1（异空族）');
    expect(first).toHaveTextContent('AI');
    expect(first).toHaveTextContent('建矿 @3,-1');
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(screen.getByTestId('action-announce')).toHaveTextContent('建矿 @3,-1');
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(screen.getByTestId('action-announce')).toHaveTextContent('研究推进 导航');
    act(() => {
      vi.advanceTimersByTime(1050);
    });
    expect(screen.queryByTestId('action-announce')).toBeNull();
  });

  it('进入新一轮时播报「第 x / 6 轮开始」', () => {
    vi.useFakeTimers();
    const s1 = makeState();
    const s2: FilteredState = { ...s1, phase: 'action', round: 1 };
    const s3: FilteredState = { ...s2, round: 2 };
    const { rerender } = render(
      <ActionAnnouncement state={s2} seq={0} log={[]} nicknames={[]} aiSeats={[]} thinkingSeats={[]} />,
    );
    rerender(<ActionAnnouncement state={s3} seq={0} log={[]} nicknames={[]} aiSeats={[]} thinkingSeats={[]} />);
    expect(screen.getByTestId('round-announce')).toHaveTextContent('第 2 / 6 轮开始');
  });
});
