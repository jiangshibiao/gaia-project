/**
 * draft（种族选取）阶段宽屏三栏视图（friendly / auction）。
 * - 左栏：按计分板外圈母星顺时针分行的紧凑种族矩阵（行首母星圆图，每族前状态圆点 +
 *   母星角色小头像；待确认金圈、真人/AI 持有按座位色点亮）+ 左下大幅时代计分板；
 * - 中栏：顶部标题行（选择种族 / 轮到提示 / 当前预览种族 / 确认选取·取消·开始游戏）+
 *   尽可能放大的「种族版图 + LF 种族飞船面板」常驻预览 + 沉底 4 艘失落舰队飞船
 *   （复用对局内悬停弹出大图详情）；
 * - 右栏：顺位 / 吃满中间高度的地图预览 / 沉底整宽助推器池（与四船底部对齐）。
 */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, ReactElement } from 'react';
import { PLANET_NAMES } from '@gaia/engine';
import type { FactionId, HomePlanetType, PlanetType, PlayerIndex } from '@gaia/engine';
import type { DraftState, RoomState } from '@gaia/protocol';
import { SCOREBOARD_BASE_IMAGE, factionBoardImage, factionImage, factionPanelImage, planetTexture } from '../assets';
import { advTechTileName, factionName } from '../game/display';
import { BoardSvg } from '../board/BoardSvg';
import { BoostersStrip } from '../game/BoostersStrip';
import { FleetPanel } from '../game/FleetPanel';
import { ResearchBoard } from '../game/ResearchBoard';
import { ScoreboardBoard } from '../game/ScoreboardBoard';
import type { GameStore } from '../game/store';
import { useGameStore } from '../game/store';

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

/**
 * 计分板原图（1600×1570）外圈 7 颗母星的圆心与半径（像素，顺时针自顶部地球起），
 * 顺序与引擎 TERRAFORM_CYCLE 一致；用 CSS background 百分比定位裁成圆形小图标。
 */
const SCOREBOARD_PLANET_CROP: Readonly<Record<HomePlanetType, { cx: number; cy: number; r: number }>> = {
  terra: { cx: 819, cy: 86, r: 102 },
  oxide: { cx: 1352, cy: 382, r: 92 },
  volcanic: { cx: 1462, cy: 945, r: 86 },
  desert: { cx: 1085, cy: 1431, r: 102 },
  titanium: { cx: 841, cy: 1466, r: 58 },
  swamp: { cx: 515, cy: 1425, r: 96 },
  ice: { cx: 288, cy: 372, r: 98 },
};

interface DraftPlanetRow {
  planet: PlanetType;
  factions: readonly [FactionId, FactionId];
  lfOnly?: boolean;
}

/** 一行一种母星（计分板顺时针 7 行 + LF 小行星/原行星 2 行），每行两个对应种族。 */
const DRAFT_PLANET_ROWS: readonly DraftPlanetRow[] = [
  { planet: 'terra', factions: ['terrans', 'lantids'] },
  { planet: 'oxide', factions: ['hadsch-hallas', 'ivits'] },
  { planet: 'volcanic', factions: ['geodens', 'baltaks'] },
  { planet: 'desert', factions: ['xenos', 'gleens'] },
  { planet: 'titanium', factions: ['firaks', 'bescods'] },
  { planet: 'swamp', factions: ['taklons', 'ambas'] },
  { planet: 'ice', factions: ['nevlas', 'itars'] },
  { planet: 'asteroid', factions: ['tinkeroids', 'darkanians'], lfOnly: true },
  { planet: 'proto', factions: ['moweyds', 'space-giants'], lfOnly: true },
];

function scoreboardPlanetStyle(planet: HomePlanetType): CSSProperties {
  const { cx, cy, r } = SCOREBOARD_PLANET_CROP[planet];
  const d = r * 2;
  return {
    backgroundImage: `url(${SCOREBOARD_BASE_IMAGE})`,
    backgroundSize: `${((1600 / d) * 100).toFixed(2)}% ${((1570 / d) * 100).toFixed(2)}%`,
    backgroundPosition: `${(((cx - r) / (1600 - d)) * 100).toFixed(2)}% ${(((cy - r) / (1570 - d)) * 100).toFixed(2)}%`,
  };
}

/** 座位标识色（draft 阶段尚无游戏内种族色，按座位固定配色）。 */
const SEAT_COLORS = ['#3d7bd6', '#e0b92e', '#cf4444', '#3fae5a'];

function seatColor(seat: PlayerIndex): string {
  return SEAT_COLORS[seat % SEAT_COLORS.length]!;
}

function seatNickname(room: RoomState, seat: PlayerIndex): string {
  return room.seats[seat]?.nickname ?? `座位 ${seat}`;
}

/** 大图预览：按 src 独立挂载，新图解码完成前保持透明，绝不滞留显示上一族的旧图。 */
function FactionPreviewImg({ src, className, alt, testId }: { src: string; className: string; alt: string; testId?: string }): ReactElement {
  const [loaded, setLoaded] = useState(false);
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const img = ref.current;
    if (img !== null && img.complete && img.naturalWidth > 0) {
      setLoaded(true);
    }
  }, [src]);
  return (
    <img
      key={src}
      ref={ref}
      className={`${className}${loaded ? ' is-loaded' : ' is-loading'}`}
      {...(testId !== undefined ? { 'data-testid': testId } : {})}
      src={src}
      alt={alt}
      decoding="async"
      onLoad={() => setLoaded(true)}
    />
  );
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
  const rows = lostFleet ? DRAFT_PLANET_ROWS : DRAFT_PLANET_ROWS.filter((r) => r.lfOnly !== true);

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

  // 后台分批预载全部可选族的版图与飞船面板（小体积 jpg 优先，大 png 靠后），消除首次悬停等待
  const preloadKey = lostFleet ? 'lf' : 'base';
  useEffect(() => {
    const activeRows = preloadKey === 'lf' ? DRAFT_PLANET_ROWS : DRAFT_PLANET_ROWS.filter((r) => r.lfOnly !== true);
    const urls = new Set<string>();
    for (const row of activeRows) {
      for (const f of row.factions) {
        urls.add(factionBoardImage(f) ?? factionImage(f));
        if (preloadKey === 'lf') urls.add(factionPanelImage(f));
      }
    }
    const sorted = [...urls].sort((a, b) => Number(a.endsWith('.png')) - Number(b.endsWith('.png')));
    let cancelled = false;
    let idx = 0;
    let timer: number | undefined;
    const loadBatch = (): void => {
      if (cancelled) return;
      for (let n = 0; n < 3 && idx < sorted.length; n++, idx++) {
        const img = new Image();
        img.decoding = 'async';
        img.src = sorted[idx]!;
      }
      if (idx < sorted.length) timer = window.setTimeout(loadBatch, 120);
    };
    timer = window.setTimeout(loadBatch, 100);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [preloadKey]);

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
    rows[0]!.factions[0];
  const shownFaction = hoverFaction ?? pendingFaction ?? pinnedFaction ?? fallbackFaction;
  const shownHolder = holderOf(shownFaction);

  return (
    <section className="draft-panel draft-wide" data-lf={lostFleet ? '1' : '0'} data-testid="draft-view">
      <div className="draft-col draft-col-left">
        <div className="draft-left-top">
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
          </header>

          <ul className="draft-grid" data-testid="draft-planet-grid">
            {rows.map((row) => {
              const lfPlanetImg = row.lfOnly === true ? planetTexture(row.planet) : null;
              return (
                <li key={row.planet} className="draft-planet-row" data-testid={`draft-planet-row-${row.planet}`}>
                  <span
                    className="draft-row-planet"
                    style={lfPlanetImg === null ? scoreboardPlanetStyle(row.planet as HomePlanetType) : undefined}
                    title={PLANET_NAMES[row.planet]}
                  >
                    {lfPlanetImg !== null ? <img src={lfPlanetImg} alt={PLANET_NAMES[row.planet]} /> : null}
                  </span>
                  <div className="draft-row-factions">
                    {row.factions.map((faction) => {
                      const holder = holderOf(faction);
                      const held = holder !== null;
                      const blocked = !held && pairBlocked(faction);
                      const pending = pendingFaction === faction;
                      const clickable = isMyTurn && (!held ? !blocked : isAuction);
                      const dotColor = held ? seatColor(holder) : pending ? '#e0a93e' : undefined;
                      return (
                        <button
                          key={faction}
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
                          <span
                            className={`draft-radio${dotColor !== undefined ? ' on' : ''}`}
                            style={dotColor !== undefined ? { background: dotColor, borderColor: dotColor } : undefined}
                            data-testid={`draft-radio-${faction}`}
                            aria-hidden="true"
                          />
                          <span className="draft-faction-avatar" aria-hidden="true">
                            <img src={factionImage(faction)} alt="" />
                          </span>
                          <span className="draft-faction-meta">
                            <span className="draft-faction-name">
                              {factionName(faction)}
                              {held && isAI(holder) ? <em className="draft-ai-tag">AI</em> : null}
                            </span>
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
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </li>
              );
            })}
          </ul>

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
        </div>

        {draft.preview !== undefined ? (
          <div className="draft-scoring-wrap" data-testid="draft-scoring">
            <ScoreboardBoard
              state={draft.preview}
              nicknames={room.seats.map((info) => info?.nickname)}
              seat={mySeat ?? 0}
            />
          </div>
        ) : null}
      </div>

      {/* 中栏：顶部标题与操作行 + 尽可能放大的双图预览 + 沉底四艘飞船 */}
      <section className="draft-col draft-col-preview" data-testid="draft-hover-pop">
        <header className="draft-preview-head">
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
          ) : (
            <>
              <strong className="draft-preview-current" data-testid="draft-preview-name">{factionName(shownFaction)}</strong>
              {shownHolder !== null ? (
                <span className="draft-preview-owner" style={{ color: seatColor(shownHolder) }}>
                  已被 {seatNickname(room, shownHolder)} 持有
                </span>
              ) : pairBlocked(shownFaction) ? (
                <span className="draft-preview-blocked">与已选种族共用探索板</span>
              ) : null}
            </>
          )}
          {outbid ? (
            <span className="draft-outbid" data-testid="draft-outbid">
              你的种族被出价挤掉了，请重新选择
            </span>
          ) : null}

          {draft.finished && mySeat !== null ? (
            <>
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
                className="btn-primary draft-head-start"
                data-testid="draft-confirm"
                disabled={s.connection !== 'connected'}
                onClick={() => store.draftConfirm()}
              >
                开始游戏
              </button>
            </>
          ) : null}
        </header>

        <div className="draft-preview-body">
          <figure className="draft-preview-figure board">
            <figcaption>种族版图</figcaption>
            <FactionPreviewImg
              className="draft-hover-board"
              src={factionBoardImage(shownFaction) ?? factionImage(shownFaction)}
              alt={`${factionName(shownFaction)}族板`}
            />
          </figure>
          {lostFleet ? (
            <figure className="draft-preview-figure ship">
              <figcaption>飞船面板（增强 / 削弱）</figcaption>
              <FactionPreviewImg
                className="draft-hover-panel"
                testId="draft-hover-ship"
                src={factionPanelImage(shownFaction)}
                alt={`${factionName(shownFaction)}飞船面板`}
              />
            </figure>
          ) : null}
        </div>
        {draft.preview !== undefined ? (
          <div className="draft-mid-bottom">
            {lostFleet ? (
              <div className="draft-fleet" data-testid="draft-fleet">
                <div className="draft-sub-label">失落舰队（悬停查看详情）</div>
                <FleetPanel
                  state={draft.preview}
                  seat={mySeat ?? 0}
                  legalActions={[]}
                  onShipAction={() => {}}
                  onExplore={() => {}}
                />
              </div>
            ) : null}
            <div className="draft-research" data-testid="draft-research">
              <ResearchBoard state={draft.preview} />
              {lostFleet && draft.preview.board.advTechTiles[6] != null ? (
                <p className="draft-ext-adv" title={advTechTileName(draft.preview.board.advTechTiles[6]!)}>
                  扩展高级板：<strong>{advTechTileName(draft.preview.board.advTechTiles[6]!)}</strong>
                  {`（${draft.preview.board.scoringExtension === 'ships' ? '探索 3 船' : '25 胜点'}解锁）`}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
      </section>

      {/* 右栏：顺位 + 吃满中间高度的地图预览 + 沉底助推器池（与四船底部对齐） */}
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
          <div className="draft-boosters" data-testid="draft-boosters">
            <BoostersStrip state={draft.preview} />
          </div>
        </aside>
      ) : null}
    </section>
  );
}
