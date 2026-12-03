/**
 * 星图行动播报条（参照 ../BrassBirmingham 聚光灯舞台）：
 * - 实时主行动逐条入队串行播放（AI 默认 4s、真人默认 2.4s、轮次切换 2.6s），
 *   同帧连发的 AI 行动不会因 React 合并渲染而丢播报；队列积压超过 4 条时丢弃最旧待播项；
 * - 免费兑换/烧脑/充能响应/confirm-turn 属主行动附属步骤，不单独刷屏；
 * - 首屏/重连收到大段历史日志时自动快进，不重播整局历史；undo 使 seq 回退时裁剪未播项；
 * - ai_thinking 中的 AI 座位在播报条上方持续显示「思考中…」。
 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactElement } from 'react';
import { FACTIONS } from '@gaia/engine';
import type { Action, PlayerIndex } from '@gaia/engine';
import type { FilteredState } from '@gaia/protocol';
import { describeAction, factionName } from './display';
import type { LogEntry } from './store';

export const AI_ANNOUNCE_MS = 5000;
export const HUMAN_ANNOUNCE_MS = 2400;
export const ROUND_ANNOUNCE_MS = 2600;

const SILENT_TYPES: ReadonlySet<Action['type']> = new Set([
  'confirm-turn',
  'charge',
  'decline-charge',
  'income-order',
  'brainstone-charge',
  'free-conversion',
  'burn',
]);

interface StageItem {
  id: string;
  kind: 'action' | 'round';
  player: PlayerIndex | null;
  ai: boolean;
  text: string;
  durationMs: number;
}

export interface ActionAnnouncementProps {
  state: FilteredState;
  seq: number;
  log: readonly LogEntry[];
  nicknames: readonly (string | undefined)[];
  /** 座位是否 AI（看 room.seats；为 undefined 时回退按日志 reason !== undefined 判定）。 */
  aiSeats: readonly (boolean | undefined)[];
  thinkingSeats: readonly PlayerIndex[];
  /** 撤销条显示时上移，停在撤销条正上方。 */
  aboveUndo?: boolean;
  aiDurationMs?: number;
  humanDurationMs?: number;
}

function playerLabel(
  state: FilteredState,
  nicknames: readonly (string | undefined)[],
  seat: PlayerIndex,
): string {
  const nick = nicknames[seat] ?? `玩家 ${seat + 1}`;
  const faction = state.players[seat]?.faction;
  return faction !== undefined ? `${nick}（${factionName(faction)}）` : nick;
}

function playerColor(state: FilteredState, seat: PlayerIndex): string {
  const faction = state.players[seat]?.faction;
  return faction !== undefined ? (FACTIONS[faction]?.color ?? '#7ea6e8') : '#7ea6e8';
}

export function ActionAnnouncement({
  state,
  seq,
  log,
  nicknames,
  aiSeats,
  thinkingSeats,
  aboveUndo = false,
  aiDurationMs = AI_ANNOUNCE_MS,
  humanDurationMs = HUMAN_ANNOUNCE_MS,
}: ActionAnnouncementProps): ReactElement | null {
  const [stage, setStage] = useState<StageItem | null>(null);
  const stageRef = useRef<StageItem | null>(null);
  const queueRef = useRef<StageItem[]>([]);
  const consumedSeqRef = useRef(-1);
  const hydratedRef = useRef(false);
  const prevRoundRef = useRef<{ phase: FilteredState['phase']; round: number } | null>(null);

  const setStageBoth = (item: StageItem | null): void => {
    stageRef.current = item;
    setStage(item);
  };

  const pushStage = (item: StageItem): void => {
    if (stageRef.current === null && queueRef.current.length === 0) {
      setStageBoth(item);
      return;
    }
    queueRef.current.push(item);
    if (queueRef.current.length > 4) queueRef.current.splice(0, queueRef.current.length - 4);
  };

  useEffect(() => {
    if (stage === null) return;
    const t = setTimeout(() => {
      setStageBoth(queueRef.current.shift() ?? null);
    }, stage.durationMs);
    return () => clearTimeout(t);
  }, [stage]);

  useEffect(() => {
    if (seq < consumedSeqRef.current) {
      consumedSeqRef.current = seq - 1;
      queueRef.current = queueRef.current.filter((item) => !item.id.startsWith('a:') || Number(item.id.slice(2)) < seq);
    }
    if (!hydratedRef.current) {
      hydratedRef.current = true;
      // 重连/恢复收到的全量历史日志不重播；仅开局前两手（setup）照常播报
      if (log.length > 2 && log[log.length - 1] !== undefined) {
        consumedSeqRef.current = log[log.length - 1]!.seq;
        return;
      }
    }
    for (const entry of log) {
      if (entry.seq <= consumedSeqRef.current) continue;
      consumedSeqRef.current = entry.seq;
      if (SILENT_TYPES.has(entry.action.type)) continue;
      const ai = aiSeats[entry.player] ?? entry.reason !== undefined;
      pushStage({
        id: `a:${entry.seq}`,
        kind: 'action',
        player: entry.player,
        ai,
        text: describeAction(entry.action),
        durationMs: ai ? aiDurationMs : humanDurationMs,
      });
    }
    // pushStage 直接写 ref/状态，无需把函数列为依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [log, seq, aiSeats, aiDurationMs, humanDurationMs]);

  useEffect(() => {
    const prev = prevRoundRef.current;
    prevRoundRef.current = { phase: state.phase, round: state.round };
    if (prev === null || state.phase === 'game-over') return;
    if (state.phase === 'action' && (prev.phase !== 'action' || state.round > prev.round)) {
      pushStage({
        id: `r:${state.round}`,
        kind: 'round',
        player: null,
        ai: false,
        text: `第 ${state.round} / 6 轮开始`,
        durationMs: ROUND_ANNOUNCE_MS,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.phase, state.round]);

  const thinking = thinkingSeats[0];
  if (stage === null && thinking === undefined) return null;

  return (
    <div className={`action-announce-stack${aboveUndo ? ' above-undo' : ''}`} data-testid="action-announce-stack">
      {thinking !== undefined ? (
        <div className="action-announce thinking" data-testid="ai-thinking-banner">
          <span className="announce-pulse" style={{ background: playerColor(state, thinking) }} aria-hidden="true" />
          <span>
            {playerLabel(state, nicknames, thinking)} 思考中…
          </span>
        </div>
      ) : null}
      {stage !== null ? (
        <div
          key={stage.id}
          className={`action-announce ${stage.kind}${stage.ai ? ' ai' : ''}`}
          data-testid={stage.kind === 'round' ? 'round-announce' : 'action-announce'}
          style={{ '--announce-ms': `${stage.durationMs}ms` } as CSSProperties}
        >
          {stage.player !== null ? (
            <span
              className="announce-dot"
              style={{ background: playerColor(state, stage.player) }}
              aria-hidden="true"
            />
          ) : null}
          {stage.player !== null ? (
            <strong className="announce-who">
              {playerLabel(state, nicknames, stage.player)}
              {stage.ai ? <span className="announce-ai-tag">AI</span> : null}
            </strong>
          ) : null}
          <span className="announce-text">{stage.text}</span>
        </div>
      ) : null}
    </div>
  );
}
