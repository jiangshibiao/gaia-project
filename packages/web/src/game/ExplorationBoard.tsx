/**
 * 探索板（Lost Fleet 各族专属飞船面板，实图版）：
 * 面板整图（用户自拍抠图，factions/panels/<id>.png）+ 底部 3 个穿梭机槽位叠加
 * （panel-calibration 相对坐标，全族同模板）：未派遣显示穿梭机图，
 * 已派遣留空（tooltip 标明去向飞船）。
 * 派遣费用（5 VP，Bal T'aks 7 VP）与种族增强/削弱为面板印刷内容；
 * 规则文本版调整说明放在 tooltip（FACTION_ADJUST）。
 * 仅 lostFleet 启用时渲染。
 */
import type { ReactElement } from 'react';
import { FACTIONS } from '@gaia/engine';
import type { FactionId, PlayerIndex, SpecialActionId } from '@gaia/engine';
import type { FilteredState } from '@gaia/protocol';
import { ACTION_TOKEN_IMAGE, boosterImage, factionPanelImage, SHUTTLE_COLOR_FILTER, shuttleImage } from '../assets';
import { boosterName, factionName, shipName } from './display';
import { TileRewardSummary } from './ResourceGainIcons';
import {
  PANEL_SHUTTLE_SLOTS,
  PANEL_SHUTTLE_W,
  PANEL_SLOT_OFFSET_2P,
  PANEL_SPECIAL_ACTION,
  PANEL_SPECIAL_SIZE,
  PANEL_SPECIAL_SLOT,
} from './panel-calibration';

/** 各族探索板调整文本（增强/削弱，按规则书 p16 与族能力；实图面板上为图标，文本进 tooltip）。 */
const FACTION_ADJUST: Record<FactionId, string> = {
  terrans: '盖亚轨 L1 起步；盖亚碗 token 每轮全部回碗 II（增强）',
  lantids: 'PI：可在对手已殖民星球放附加矿；1-3 人局 PI 覆盖板增强',
  xenos: '第 3 个起始矿（增强）',
  gleens: '每颗盖亚星 +2vp；无 QIC 收入（削弱）',
  taklons: '利爪脑石（专属大魔力豆，III 区花掉抵 3 魔力；每充能 ≈1o/3c；绝不留碗 III 过夜）',
  ambas: '导航轨 L1 起步；每轮 1 次矿↔贸易站互换（增强）',
  'hadsch-hallas': '起始信用收入全场最佳；PI 可换资源（增强）',
  ivits: '无起始矿（改放 PI + 空间站）；I/II 区各仅 2 电力（削弱）',
  geodens: 'PI 后每种新星球类型 +3 知识（增强）',
  baltaks: '派遣穿梭机 7 VP（削弱，贵 2）；盖亚机可换 QIC（增强）',
  firaks: 'PI 升降机：实验室↔贸易站每轮 1 次（增强）',
  bescods: '每轮免费爬最低轨 1 级；起始 3 知识（增强）',
  nevlas: '魔力即资源（充能当钱花）；4 充能片是命门',
  itars: '盖亚碗 4 token → 1 科技片（每局 4-5 次，增强）',
  tinkeroids: '出生带 PI；Tinkering tiles（每轮 1 次免费板块，增强）',
  darkanians: '双 L1 轨起步；全行星 1 步改造；无母星（盖亚星 2 QIC，削弱）',
  moweyds: 'Power Rings；3vp/联邦片可刷 40+（增强）',
  'space-giants': '每轮免费 1 步改造（增强）；盖亚形成向',
};

export interface ExplorationBoardProps {
  state: FilteredState;
  seat: PlayerIndex;
  /** 自己回合且特殊行动合法时为 true（面板特殊行动格热区高亮可点，与 PI 热区同口径）。 */
  specialAvailable?: boolean | undefined;
  /** 点击特殊行动格 → 与「特殊行动」按钮同效。 */
  onSpecialAction?: (() => void) | undefined;
  /** 点击具体特殊行动八边形（tech9/助推片 booster4-5/高级板）→ 锁定该行动发起。 */
  onSpecialTile?: ((id: SpecialActionId) => void) | undefined;
}

/**
 * 版图右侧竖列：种族飞船面板（上，撑满剩余高度）+ 当回合助推片（下，高 = --booster-h
 * = 版图高一半）。非 LF 局面板不渲染、助推片仍在（标准局同样有助推片）。
 * flashBooster：Pass 换得新助推片后 ~5s 红框提示。
 */
/** 带特殊行动格的助推片（booster4 免费步建矿 / booster5 +3 射程 / boosterlf4 立即盖亚计划）。 */
const SPECIAL_BOOSTERS: ReadonlySet<string> = new Set(['booster4', 'booster5', 'boosterlf4']);

export function PanelBoosterStack({ state, seat, flashBooster = false, specialAvailable, onSpecialAction, onSpecialTile }: ExplorationBoardProps & { flashBooster?: boolean | undefined }): ReactElement {
  const p = state.players[seat];
  // 助推片特殊行动（booster4/5/boosterlf4）本轮已用 → 片上盖 action token
  const boosterUsed = p !== undefined && p.booster !== null && SPECIAL_BOOSTERS.has(p.booster) && p.specialUsed.includes(p.booster as SpecialActionId);
  // 点击助推片八边形 → 等效按特殊行动并锁定该格（未用时）
  const boosterSpecial = !boosterUsed && onSpecialTile !== undefined && p?.booster != null && SPECIAL_BOOSTERS.has(p.booster) ? (p.booster as SpecialActionId) : null;
  return (
    <div className="panel-booster-stack" data-testid={`panel-booster-stack-${seat}`}>
      <ExplorationBoard state={state} seat={seat} specialAvailable={specialAvailable} onSpecialAction={onSpecialAction} onSpecialTile={onSpecialTile} />
      {p?.booster != null ? (
        <span
          className={`tile-wrap side-booster-wrap${boosterSpecial !== null ? ' tile-special-available' : ''}`}
          onClick={boosterSpecial !== null ? () => onSpecialTile?.(boosterSpecial) : undefined}
          title={boosterSpecial !== null ? `${boosterName(p.booster)}特殊行动（点击发起）` : undefined}
        >
          <img
            className={`tile-img booster side-booster${flashBooster ? ' flash' : ''}${boosterUsed ? ' used' : ''}`}
            data-testid={`side-booster-${seat}`}
            src={boosterImage(p.booster)}
            alt={boosterName(p.booster)}
            title={boosterName(p.booster)}
          />
          {boosterUsed ? (
            <img
              className="action-token tile-used-token"
              data-testid={`booster-used-${seat}`}
              src={ACTION_TOKEN_IMAGE}
              alt="已用"
              title="助推片特殊行动：本轮已用"
            />
          ) : null}
          <span className="tile-hover-pop">
            <TileRewardSummary kind="booster" id={p.booster} />
          </span>
        </span>
      ) : null}
    </div>
  );
}

export function ExplorationBoard({ state, seat, specialAvailable, onSpecialAction, onSpecialTile }: ExplorationBoardProps): ReactElement | null {
  if (state.config.lostFleet !== true) return null;
  const p = state.players[seat];
  if (p === undefined) return null;
  const cost = p.faction === 'baltaks' ? 7 : 5;
  const twoPlayer = state.config.playerCount === 2;
  const totalShuttles = twoPlayer ? 2 : 3;
  const deployed = p.shuttles.length;
  const factionColor = FACTIONS[p.faction].color;
  // 探索板特殊行动格（部分族有，印在面板中部八边形）：本轮已用 → 盖片置灰；
  // 自己回合且有合法特殊行动 → 热区可点，**直发该行动**（onSpecialTile 锁定，
  // 不再经过「特殊行动」菜单重选）
  const specialId = PANEL_SPECIAL_ACTION[p.faction];
  const specialUsed = specialId !== undefined && (p.specialUsed.includes(specialId) || p.roundAbilityUsed.includes(specialId));
  const specialHandler = onSpecialTile !== undefined ? () => onSpecialTile(specialId!) : onSpecialAction;
  const specialCan = specialId !== undefined && !specialUsed && specialAvailable === true && specialHandler !== undefined;
  return (
    <section
      className="exploration-board"
      data-testid={`exploration-board-${seat}`}
      data-cost={cost}
      title={`${factionName(p.faction)}飞船面板（派遣 ${cost} VP）\n${FACTION_ADJUST[p.faction]}`}
    >
      <img className="eb-panel-img" src={factionPanelImage(p.faction)} alt={`${factionName(p.faction)}飞船面板`} />
      {specialId !== undefined ? (
        <button
          type="button"
          className={`eb-special-cell${specialUsed ? ' used' : ''}${specialCan ? ' available' : ''}`}
          style={{
            left: `${PANEL_SPECIAL_SLOT.x * 100}%`,
            top: `${PANEL_SPECIAL_SLOT.y * 100}%`,
            width: `${PANEL_SPECIAL_SIZE * 100}%`,
          }}
          data-testid={`eb-special-${seat}`}
          disabled={!specialCan}
          title={specialUsed ? '特殊行动（本轮已用）' : specialCan ? '探索板特殊行动（点击直接发起）' : '探索板特殊行动'}
          onClick={specialCan ? () => specialHandler?.() : undefined}
        >
          {specialUsed ? <img className="action-token" src={ACTION_TOKEN_IMAGE} alt="已用" /> : null}
        </button>
      ) : null}
      {Array.from({ length: totalShuttles }, (_, i) => {
        const used = i < deployed;
        const shuttle = used ? p.shuttles[i] : undefined;
        // 顶槽印「3-4」仅 3-4 人局启用；2 人局用下方 2 槽
        const slot = PANEL_SHUTTLE_SLOTS[i + (twoPlayer ? PANEL_SLOT_OFFSET_2P : 0)]!;
        return (
          <span
            key={i}
            className={`eb-shuttle${used ? ' used' : ''}`}
            data-testid={`eb-shuttle-${seat}-${i}`}
            style={{
              left: `${slot.x * 100}%`,
              top: `${slot.y * 100}%`,
              width: `${PANEL_SHUTTLE_W * 100}%`,
            }}
            title={shuttle !== undefined ? `已派往 ${shipName(shuttle.ship)}` : '未派遣'}
          >
            {used ? null : <img src={shuttleImage(factionColor)} style={{ filter: SHUTTLE_COLOR_FILTER[factionColor] }} alt="穿梭机" />}
          </span>
        );
      })}
    </section>
  );
}
