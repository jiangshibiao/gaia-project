/**
 * 玩家顺位面板（右栏计分圆盘右侧，复刻线下双列顺位板）：
 * - 左列「本轮」：按 state.turnOrder 原槽位展示尚未 Pass 的玩家；玩家 Pass 后原槽留空，
 *   当前行动者（actorOf）金框高亮；
 * - 右列「下轮」：每当有玩家 Pass，其 token 依 Pass 先后落到本列最靠上的空槽
 *   （state.passedPlayers 顺序 = 下轮 turnOrder），1 号位为下轮先手；第 6 轮/终局显示「收官」。
 * - 每个在位玩家卡内：首行玩家色点 + 名字，下方逐行列出矿 / 钱 / 知 / Q / 魔力三区 / VP。
 */
import type { CSSProperties, ReactElement } from 'react';
import type { GameState, PlayerIndex } from '@gaia/engine';
import { actorOf } from '@gaia/protocol';
import type { FilteredState } from '@gaia/protocol';
import { markerImage } from '../assets';
import { factionName, playerColor } from './display';

export interface TurnOrderPanelProps {
  state: FilteredState;
  nicknames?: readonly (string | undefined)[] | undefined;
  seat?: PlayerIndex | null | undefined;
}

export function TurnOrderPanel({ state, nicknames, seat }: TurnOrderPanelProps): ReactElement {
  const n = state.players.length;
  const actor = actorOf(state as GameState);
  const isFinal = state.phase === 'game-over' || state.round >= 6;
  const passedSet = new Set(state.passedPlayers);

  const renderToken = (idx: PlayerIndex, nextRound: boolean, slot: number): ReactElement => {
    const p = state.players[idx]!;
    const name = nicknames?.[idx] ?? `玩家 ${idx + 1}`;
    const active = !nextRound && actor === idx;
    const style = { '--pc': playerColor(state, idx) } as CSSProperties;
    return (
      <div
        className={`to-token${active ? ' active' : ''}${nextRound ? ' next' : ''}`}
        style={style}
        data-testid={`turn-order-${nextRound ? 'next' : 'cur'}-${idx}`}
        title={`${name}（${factionName(p.faction)}）${nextRound ? ` · 下轮第 ${slot + 1} 位` : active ? ' · 当前行动' : ''}`}
      >
        <div className="to-token-head">
          <span className="to-dot" aria-hidden="true" />
          <span className="to-name">
            {name}
            {seat === idx ? '（我）' : ''}
          </span>
        </div>
        <div className="to-res" data-testid={`to-res-${idx}`}>
          <span title="矿石"><img className="marker-icon" src={markerImage('Ores')} alt="矿" />{p.resources.ore}</span>
          <span title="信用点"><img className="marker-icon" src={markerImage('Credits')} alt="钱" />{p.resources.credits}</span>
          <span title="知识"><img className="marker-icon" src={markerImage('Knowledge')} alt="知" />{p.resources.knowledge}</span>
          <span title="QIC"><img className="marker-icon" src={markerImage('Qic')} alt="Q" />{p.resources.qic}</span>
          <span className="wide" title="魔力 I / II / III 区"><img className="marker-icon" src={markerImage('Power')} alt="魔" />{p.power.bowl1}/{p.power.bowl2}/{p.power.bowl3}</span>
        </div>
      </div>
    );
  };

  return (
    <section className="turn-order-panel" data-testid="turn-order-panel" aria-label="玩家顺位">
      <div className="to-col" data-testid="turn-order-current">
        <header className="to-head">本轮</header>
        <div className="to-slots">
          {Array.from({ length: n }, (_, slot) => {
            const idx = state.turnOrder[slot];
            const occupant = idx !== undefined && state.phase !== 'game-over' && !passedSet.has(idx) ? idx : null;
            return (
              <div key={slot} className={`to-slot${occupant !== null && actor === occupant ? ' current' : ''}`} data-testid={`to-cur-slot-${slot}`}>
                <span className="to-num">{slot + 1}</span>
                {occupant !== null ? renderToken(occupant, false, slot) : <span className="to-empty" aria-hidden="true" />}
              </div>
            );
          })}
        </div>
      </div>
      <div className={`to-col next${isFinal ? ' final' : ''}`} data-testid="turn-order-next">
        <header className="to-head">{isFinal ? '收官' : '下轮'}</header>
        <div className="to-slots">
          {Array.from({ length: n }, (_, slot) => {
            const occupant = !isFinal ? (state.passedPlayers[slot] ?? null) : null;
            return (
              <div key={slot} className="to-slot" data-testid={`to-next-slot-${slot}`}>
                <span className="to-num">{slot + 1}</span>
                {occupant !== null ? (
                  <>
                    {renderToken(occupant, true, slot)}
                    {slot === 0 ? <span className="to-first" title="下轮先手">先</span> : null}
                  </>
                ) : (
                  <span className="to-empty" aria-hidden="true" />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
