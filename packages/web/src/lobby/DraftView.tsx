/**
 * draft（种族选取）阶段宽屏三栏视图（friendly / auction）。
 * - 左栏：18 种族矩阵 + 待确认操作条——点击空闲族仅进入「待确认」态（不误触直发），
 *   点【确认选取】才提交 draft_pick；已被持有 / 探索板正反面冲突的族标注原因、不可选；
 * - 中栏：常驻大图预览（族板在左、LF 飞船面板在右同屏展示增强/削弱）——**任何玩家
 *   （含等待对手选族时）悬停/聚焦/点击任意种族卡都可预览**，不使用遮挡卡片的浮动窗；
 * - 右栏：顺位（先手与当前行动者高亮）/ 整块实图计分板 / 地图预览；全员就绪后显示
 *   各座位结果与【开始游戏】（draft_confirm）。
 */
import { useEffect, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { FACTIONS } from '@gaia/engine';
import type { FactionId, PlayerIndex } from '@gaia/engine';
import type { DraftState, RoomState } from '@gaia/protocol';
import { factionBoardImage, factionImage, factionPanelImage } from '../assets';
import { factionName } from '../game/display';
import { BoardSvg } from '../board/BoardSvg';
import { BoostersStrip } from '../game/BoostersStrip';
import { ScoreboardBoard } from '../game/ScoreboardBoard';
import type { GameStore } from '../game/store';
import { useGameStore } from '../game/store';

/** Lost Fleet 4 个新种族（基础 14 族池 = 全集 − 这 4 个，与 server draft.ts 同源）。 */
const LF_FACTION_IDS: ReadonlySet<string> = new Set<FactionId>([
  'tinkeroids',
  'darkanians',
  'moweyds',
  'space-giants',
]);

/** LF 探索板正反面配对（与 server draft.ts EXPLORATION_PAIRS 同源，用于提前标注不可选原因）。 */
const EXPLORATION_PAIRS: readonly (readonly [FactionId, FactionId])[] = [
  ['nevlas', 'itars'],
  ['lantids', 'terrans'],
  ['taklons', 'ambas'],
  ['xenos', 'gleens'],
  ['bescods', 'firaks'],
  ['space-giants', 'moweyds'],
  ['baltaks', 'geodens'],
  ['ivits', 'hadsch-hallas'],
  ['tinkeroids', 'darkanians'],
];

function pairedFaction(faction: FactionId): FactionId | null {
  for (const [a, b] of EXPLORATION_PAIRS) {
    if (a === faction) return b;
    if (b === faction) return a;
  }
  return null;
}

const ALL_FACTION_IDS = Object.keys(FACTIONS) as FactionId[];

/** 座位标识色（draft 阶段尚无游戏内种族色，按座位固定配色）。 */
const SEAT_COLORS = ['#3d7bd6', '#e0b92e', '#cf4444', '#3fae5a'];

function seatColor(seat: PlayerIndex): string {
  return SEAT_COLORS[seat % SEAT_COLORS.length]!;
}

/** draft 可选种族全集（展示顺序 = 引擎数据表顺序）。 */
function draftPool(lostFleet: boolean): FactionId[] {
  return lostFleet ? ALL_FACTION_IDS : ALL_FACTION_IDS.filter((f) => !LF_FACTION_IDS.has(f));
}

function seatNickname(room: RoomState, seat: PlayerIndex): string {
  return room.seats[seat]?.nickname ?? `座位 ${seat}`;
}

export function DraftView({ store, room, draft }: { store: GameStore; room: RoomState; draft: DraftState }): ReactElement {
  const s = useGameStore(store);
  const mySeat = s.seat;
  const isAI = (seat: PlayerIndex): boolean => draft.aiSeats?.[seat] ?? room.seats[seat]?.isAI === true;
  const currentIsAI = draft.currentActor !== null && isAI(draft.currentActor);
  const assigningForAI =
    !draft.finished && draft.mode === 'friendly' && draft.aiOrder === 'human-then-assign-ai' && currentIsAI;
  const isMyTurn =
    !draft.finished &&
    (draft.currentActor === mySeat || (assigningForAI && draft.assigner !== undefined && draft.assigner === mySeat));
  const currentThinking = draft.currentActor !== null && s.thinkingSeats.includes(draft.currentActor);
  const isAuction = draft.mode === 'auction';
  const lostFleet = room.config.lostFleet !== false;
  const pool = draftPool(lostFleet);

  const [bidTarget, setBidTarget] = useState<FactionId | null>(null);
  const [bidText, setBidText] = useState('');
  /** 点击后等待【确认选取】的种族（仅当前行动者可产生，防误触直发）。 */
  const [pendingFaction, setPendingFaction] = useState<FactionId | null>(null);
  /** 任意玩家（含其他等待真人）点击固定的预览种族——移开鼠标后仍保持显示，且无确认条。 */
  const [pinnedFaction, setPinnedFaction] = useState<FactionId | null>(null);
  /** 悬停/聚焦临时预览的种族（优先于 pinned）。 */
  const [hoverFaction, setHoverFaction] = useState<FactionId | null>(null);

  const actorKey = `${draft.currentActor ?? 'none'}:${draft.finished}`;
  useEffect(() => {
    setPendingFaction(null);
    setPinnedFaction(null);
    setBidTarget(null);
  }, [actorKey]);

  /** 座位 → 持有信息（picks 的 Record 键在 JSON 里是字符串）。 */
  const pickOf = (seat: PlayerIndex) => draft.picks[seat] ?? null;
  const heldFactions = new Set(
    draft.turnOrder.flatMap((seat) => {
      const f = pickOf(seat)?.faction;
      return f === undefined ? [] : [f];
    }),
  );
  const holderOf = (faction: FactionId): PlayerIndex | null => {
    for (const seat of draft.turnOrder) {
      if (pickOf(seat)?.faction === faction) return seat;
    }
    return null;
  };
  const pairBlocked = (faction: FactionId): boolean => {
    if (isAuction) return false;
    const pair = pairedFaction(faction);
    return pair !== null && heldFactions.has(pair);
  };

  const onFactionClick = (faction: FactionId): void => {
    // 所有玩家（含等待的其他真人）点击都固定中栏预览；非行动者不产生待确认态
    setPinnedFaction(faction);
    if (!isMyTurn) return;
    const holder = holderOf(faction);
    if (holder === null) {
      if (pairBlocked(faction)) return;
      // 空闲族：进入待确认态，点【确认选取】才提交
      setPendingFaction(faction);
      setBidTarget(null);
      return;
    }
    if (!isAuction) return;
    setBidTarget(faction);
    setPendingFaction(null);
    const current = pickOf(holder)?.bid ?? 0;
    setBidText(String(current + 1));
  };

  const onConfirmPending = (): void => {
    if (!isMyTurn || pendingFaction === null) return;
    store.draftPick(pendingFaction);
    setPendingFaction(null);
  };

  const onBidSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (bidTarget === null || !isMyTurn) return;
    const bid = Number(bidText);
    if (!Number.isInteger(bid) || bid < 1) return;
    store.draftBid(bidTarget, bid);
    setBidTarget(null);
  };

  const myPick = mySeat !== null ? pickOf(mySeat) : null;
  const outbid = isAuction && isMyTurn && myPick === null && draft.turnOrder.some((seat) => pickOf(seat) !== null);

  const fallbackFaction =
    pendingFaction ??
    myPick?.faction ??
    (draft.currentActor !== null ? pickOf(draft.currentActor)?.faction : undefined) ??
    draft.turnOrder.map((seat) => pickOf(seat)?.faction).find((f): f is FactionId => f !== undefined) ??
    pool[0]!;
  const shownFaction = hoverFaction ?? pendingFaction ?? pinnedFaction ?? fallbackFaction;
  const shownHolder = holderOf(shownFaction);

  return (
    <section className="draft-panel draft-wide" data-testid="draft-view">
      <div className="draft-col draft-col-left">
        <header className="draft-head">
          <h2>{isAuction ? '竞技选取（竞拍）' : '选择种族'}</h2>
          {draft.finished ? (
            <p className="draft-turn-hint" data-testid="draft-turn-hint">
              全员就绪，等待确认开局
            </p>
          ) : (
            <p className={`draft-turn-hint${isMyTurn ? ' my-turn' : ''}`} data-testid="draft-turn-hint">
              {assigningForAI
                ? isMyTurn
                  ? `轮到你了：请帮 ${seatNickname(room, draft.currentActor!)} 选族`
                  : `等待 ${seatNickname(room, draft.assigner ?? 0)} 帮 ${seatNickname(room, draft.currentActor!)} 选族…`
                : isMyTurn
                  ? '轮到你了：点击种族后确认'
                  : `等待 ${seatNickname(room, draft.currentActor ?? 0)} 选族…${currentThinking ? '（思考中）' : ''}`}
            </p>
          )}
          {outbid ? (
            <p className="draft-outbid" data-testid="draft-outbid">
              你的种族被出价挤掉了，请重新选择
            </p>
          ) : null}
        </header>

        <ul className="draft-grid">
          {pool.map((faction) => {
            const holder = holderOf(faction);
            const held = holder !== null;
            const blocked = !held && pairBlocked(faction);
            const pending = pendingFaction === faction;
            const clickable = isMyTurn && (!held ? !blocked : isAuction);
            return (
              <li key={faction}>
                <button
                  type="button"
                  className={[
                    'draft-faction',
                    held ? 'held' : '',
                    blocked ? 'pair-blocked' : '',
                    pending ? 'pending' : '',
                    shownFaction === faction ? 'previewing' : '',
                    clickable ? '' : 'disabled',
                  ].filter(Boolean).join(' ')}
                  style={held ? { borderColor: seatColor(holder) } : undefined}
                  data-testid={`draft-faction-${faction}`}
                  // 不用 disabled 属性（它会吞掉 hover/focus 事件）——等待方、已持有、
                  // 冲突族都能正常悬停预览；是否可选由 onFactionClick 的 clickable 拦截。
                  aria-disabled={!clickable}
                  onClick={() => onFactionClick(faction)}
                  onMouseEnter={() => setHoverFaction(faction)}
                  onMouseLeave={() => setHoverFaction(null)}
                  onFocus={() => setHoverFaction(faction)}
                  onBlur={() => setHoverFaction(null)}
                >
                  <img className="draft-faction-img" src={factionImage(faction)} alt={factionName(faction)} />
                  <span className="draft-faction-name">{factionName(faction)}</span>
                  {held ? (
                    <span className="draft-faction-holder" style={{ color: seatColor(holder) }} data-testid={`draft-holder-${faction}`}>
                      {seatNickname(room, holder)}
                      {isAuction ? ` · 出价 ${pickOf(holder)?.bid ?? 0}` : ''}
                    </span>
                  ) : blocked ? (
                    <span className="draft-faction-blocked" data-testid={`draft-blocked-${faction}`}>探索板冲突</span>
                  ) : pending ? (
                    <span className="draft-faction-pending">待确认</span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>

        {pendingFaction !== null && isMyTurn ? (
          <div className="draft-pick-bar" data-testid="draft-pick-bar">
            <span className="draft-pick-bar-text" data-testid="draft-pick-pending-text">
              {assigningForAI ? `为 ${seatNickname(room, draft.currentActor!)} 选` : '已选择'}
              ：<strong>{factionName(pendingFaction)}</strong>
              {isAuction ? '（出价 0）' : ''}
            </span>
            <div className="draft-pick-bar-actions">
              <button type="button" className="btn-primary" data-testid="draft-pick-confirm" onClick={onConfirmPending}>
                确认选取
              </button>
              <button type="button" className="btn-ghost" data-testid="draft-pick-cancel" onClick={() => setPendingFaction(null)}>
                取消
              </button>
            </div>
          </div>
        ) : null}

        {bidTarget !== null ? (
          <form className="draft-bid-form" data-testid="draft-bid-form" onSubmit={onBidSubmit}>
            {(() => {
              const holder = holderOf(bidTarget);
              const current = holder !== null ? (pickOf(holder)?.bid ?? 0) : 0;
              return (
                <>
                  <span>
                    对 {factionName(bidTarget)} 加价（当前价 {current}，可出 {current + 1}–{current + 9}）
                  </span>
                  <input
                    data-testid="draft-bid-input"
                    value={bidText}
                    inputMode="numeric"
                    onChange={(e) => setBidText(e.target.value.replace(/[^0-9]/g, ''))}
                  />
                  <button type="submit" className="btn-primary" data-testid="draft-bid-submit">
                    出价
                  </button>
                  <button type="button" className="btn-ghost" onClick={() => setBidTarget(null)}>
                    取消
                  </button>
                </>
              );
            })()}
          </form>
        ) : null}

        {draft.finished && mySeat !== null ? (
          <div className="draft-summary">
            <ul className="draft-picks">
              {draft.turnOrder.map((seat) => {
                const pick = pickOf(seat);
                return (
                  <li key={seat} data-testid={`draft-pick-${seat}`}>
                    <span style={{ color: seatColor(seat) }}>
                      {seatNickname(room, seat)}
                      {isAI(seat) ? ' [AI]' : ''}
                    </span>
                    {'：'}
                    {pick !== null ? factionName(pick.faction) : '—'}
                    {isAuction && pick !== null ? `（起始 VP ${10 - pick.bid}）` : ''}
                  </li>
                );
              })}
            </ul>
            <button
              type="button"
              className="btn-primary btn-start"
              data-testid="draft-confirm"
              disabled={s.connection !== 'connected'}
              onClick={() => store.draftConfirm()}
            >
              开始游戏
            </button>
          </div>
        ) : null}
      </div>

      {/* 中栏：常驻大图预览（族板左 + LF 飞船面板右），等待方悬停同样实时更新 */}
      <section className="draft-col draft-col-preview" data-testid="draft-hover-pop">
        <header className="draft-preview-head">
          <strong data-testid="draft-preview-name">{factionName(shownFaction)}</strong>
          {shownHolder !== null ? (
            <span className="draft-preview-owner" style={{ color: seatColor(shownHolder) }}>
              已被 {seatNickname(room, shownHolder)} 持有
            </span>
          ) : pairBlocked(shownFaction) ? (
            <span className="draft-preview-blocked">与已选种族共用探索板</span>
          ) : null}
        </header>
        <div className="draft-preview-body">
          <figure className="draft-preview-figure board">
            <figcaption>种族版图</figcaption>
            <img
              className="draft-hover-board"
              src={factionBoardImage(shownFaction) ?? factionImage(shownFaction)}
              alt={`${factionName(shownFaction)}族板`}
            />
          </figure>
          {lostFleet ? (
            <figure className="draft-preview-figure ship">
              <figcaption>飞船面板（增强 / 削弱）</figcaption>
              <img
                className="draft-hover-panel"
                data-testid="draft-hover-ship"
                src={factionPanelImage(shownFaction)}
                alt={`${factionName(shownFaction)}飞船面板`}
              />
            </figure>
          ) : null}
        </div>
        {draft.preview !== undefined ? (
          <div className="draft-setup-assets">
            <div className="draft-scoring-wrap" data-testid="draft-scoring">
              <ScoreboardBoard
                state={draft.preview}
                nicknames={room.seats.map((info) => info?.nickname)}
                seat={mySeat ?? 0}
              />
            </div>
            <div className="draft-boosters" data-testid="draft-boosters">
              <BoostersStrip state={draft.preview} />
            </div>
          </div>
        ) : null}
      </section>

      {/* 右栏：顺位 + 整列大地图预览（规则书 setup 先摆图后选族） */}
      {draft.preview !== undefined ? (
        <aside className="draft-col draft-col-info" data-testid="draft-info">
          <div className="draft-info-row" data-testid="draft-turn-order">
            <span className="draft-info-label">顺位</span>
            {draft.turnOrder.map((seat, i) => (
              <span
                key={seat}
                className={`draft-order-chip${draft.currentActor === seat ? ' current' : ''}`}
                style={{ borderColor: seatColor(seat), color: seatColor(seat) }}
                data-testid={`draft-order-${seat}`}
              >
                {i + 1}. {seatNickname(room, seat)}
                {i === 0 ? '（先手）' : ''}
                {isAI(seat) ? ' [AI]' : ''}
              </span>
            ))}
          </div>
          <div className="draft-info-map" data-testid="draft-map">
            <BoardSvg state={draft.preview} />
          </div>
        </aside>
      ) : null}
    </section>
  );
}
