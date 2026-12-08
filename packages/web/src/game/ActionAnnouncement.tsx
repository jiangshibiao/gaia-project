/**
 * 星图行动播报条（参照 ../BrassBirmingham 聚光灯舞台）：
 * - AI 与真人主行动均实时播报（默认均最长悬停 5s，轮次切换 2.6s）；
 * - 真人落子（点【完成】前）立即上屏悬停，不被旧 AI 播报排队拖延；真人紧接着的下一动
 *   立即替换当前悬停；
 * - 真人撤销（snapshot seq 回退、日志截断）时立即取消被撤行动的悬停与队列，改播
 *   「撤回：××」（同样最长悬停 5s，若立即做下一动则直接切到下一动）；
 * - 免费兑换/烧脑/充能响应/confirm-turn 属主行动附属步骤，不单独刷屏；
 * - 首屏/重连收到大段历史日志时自动快进，不重播整局历史；AI 队列积压超过 4 条时丢弃最旧项；
 * - ai_thinking 中的 AI 座位在播报条上方持续显示「思考中…」。
 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactElement } from 'react';
import type { Action, PlayerIndex } from '@gaia/engine';
import type { FilteredState } from '@gaia/protocol';
import { describeAction, factionName, playerColor as seatHexColor } from './display';
import type { LogEntry } from './store';

export const AI_ANNOUNCE_MS = 5000;
export const HUMAN_ANNOUNCE_MS = 5000;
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
  kind: 'action' | 'round' | 'undo';
  /** 行动落库 seq（round 为 -1；undo 为被撤回主行动的 seq）。 */
  seq: number;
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

export function ActionAnnouncement({
  state,
  seq,
  log,
  nicknames,
  aiSeats,
  thinkingSeats,
  aiDurationMs = AI_ANNOUNCE_MS,
  humanDurationMs = HUMAN_ANNOUNCE_MS,
}: ActionAnnouncementProps): ReactElement | null {
  const [stage, setStage] = useState<StageItem | null>(null);
  const stageRef = useRef<StageItem | null>(null);
  const queueRef = useRef<StageItem[]>([]);
  const consumedSeqRef = useRef(-1);
  const hydratedRef = useRef(false);
  const prevRoundRef = useRef<{ phase: FilteredState['phase']; round: number } | null>(null);
  const prevSeqRef = useRef<number | null>(null);
  const prevLogRef = useRef<readonly LogEntry[]>([]);
  const undoSeqRef = useRef(0);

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
    const prevSeq = prevSeqRef.current;
    const prevLog = prevLogRef.current;
    prevSeqRef.current = seq;
    prevLogRef.current = log;

    if (!hydratedRef.current) {
      hydratedRef.current = true;
      // 重连/恢复收到的全量历史日志不重播；仅开局前两手（setup）照常播报
      if (log.length > 2 && log[log.length - 1] !== undefined) {
        consumedSeqRef.current = log[log.length - 1]!.seq;
        return;
      }
    }

    // 撤销检测：snapshot seq 回退（或日志截断）→ 取消被撤行动的悬停与待播队列，播报「撤回」
    const truncated = (prevSeq !== null && seq < prevSeq) || log.length < prevLog.length;
    if (truncated) {
      const removed = prevLog.filter((e) => e.seq >= seq || !log.some((x) => x.seq === e.seq));
      queueRef.current = [];
      if (stageRef.current !== null && (stageRef.current.kind === 'undo' || stageRef.current.seq >= seq)) {
        setStageBoth(null);
      }
      consumedSeqRef.current = seq - 1;
      const target = removed.find((e) => !SILENT_TYPES.has(e.action.type)) ?? removed[0];
      if (target !== undefined) {
        const ai = aiSeats[target.player] ?? target.reason !== undefined;
        undoSeqRef.current += 1;
        setStageBoth({
          id: `u:${target.seq}:${undoSeqRef.current}`,
          kind: 'undo',
          seq: target.seq,
          player: target.player,
          ai,
          text: `撤回：${describeAction(target.action)}`,
          durationMs: Math.min(5000, humanDurationMs),
        });
      }
      return;
    }

    for (const entry of log) {
      if (entry.seq <= consumedSeqRef.current) continue;
      consumedSeqRef.current = entry.seq;
      if (SILENT_TYPES.has(entry.action.type)) continue;
      const ai = aiSeats[entry.player] ?? entry.reason !== undefined;
      const item: StageItem = {
        id: `a:${entry.seq}`,
        kind: 'action',
        seq: entry.seq,
        player: entry.player,
        ai,
        text: describeAction(entry.action),
        durationMs: Math.min(5000, ai ? aiDurationMs : humanDurationMs),
      };
      if (!ai) {
        // 真人主行动立即上屏（完成回合前即开始悬停；若紧接下一动则直接切到下一动）
        setStageBoth(item);
      } else {
        pushStage(item);
      }
    }
    // setStageBoth/pushStage 直接写 ref/状态，无需列为依赖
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
        seq: -1,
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
    <div className="action-announce-stack" data-testid="action-announce-stack">
      {thinking !== undefined ? (
        <div className="action-announce thinking" data-testid="ai-thinking-banner">
          <span className="announce-pulse" style={{ background: seatHexColor(state, thinking) }} aria-hidden="true" />
          <span>
            {playerLabel(state, nicknames, thinking)} 思考中…
          </span>
        </div>
      ) : null}
      {stage !== null ? (
        <div
          key={stage.id}
          className={`action-announce ${stage.kind}${stage.ai ? ' ai' : ''}`}
          data-testid={stage.kind === 'round' ? 'round-announce' : stage.kind === 'undo' ? 'undo-announce' : 'action-announce'}
          style={{ '--announce-ms': `${stage.durationMs}ms` } as CSSProperties}
        >
          {stage.player !== null ? (
            <span
              className="announce-dot"
              style={{ background: seatHexColor(state, stage.player) }}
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
