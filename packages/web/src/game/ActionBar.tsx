/**
 * 行动对话浮层（地图顶部浮动条，不挡棋盘交互）：
 * 选择对话框（选项/列表）+ pending 决策条（charge/decline、tinkering、
 * terrans/itars 盖亚决策、gain-tech-tile、free-mine）+ 等待提示。
 *（setup 阶段不设文字横幅——放置引导仅靠棋盘 hex 高亮。）
 *
 * 类别按钮已移至 TopActionBar（顶栏）；本组件只负责"选择进行中"与
 * "pending/setup"的展示与响应。交互流：
 * 1. currentQuestion 为 choice 字段 → 渲染选项按钮；为 hex 字段 →
 *    提示"在棋盘点选"（GameScreen 把棋盘点击路由回 pick）；hex 问题的
 *    null 选项（如 free-mine 跳过）在此渲染为按钮；
 * 2. 选择完整 → GameScreen.tryDirectSubmit 直接提交（无确认条，后悔走撤销条）。
 * 联邦类别为列表模式：完整枚举逐条列出（"N 星球+M 卫星 → 标记名"）。
 */
import type { ReactElement } from 'react';
import { previewPassiveCharge, type Action, type GameState, type PlayerIndex } from '@gaia/engine';
import { actorOf } from '@gaia/protocol';
import type { FilteredState } from '@gaia/protocol';
import { markerImage, tinkeringTileImage } from '../assets';
import { factionName, POWER_AREA_NAMES } from './display';
import { TileRewardSummary } from './ResourceGainIcons';
import {
  categoryDef,
  currentQuestion,
  describeCandidate,
  findResponse,
  hexTargets,
} from './interactions';
import type { Selection } from './interactions';

export interface ActionBarProps {
  state: FilteredState;
  legalActions: Action[];
  seat: PlayerIndex;
  selection: Selection | null;
  onPick: (fieldKey: string, value: string | null) => void;
  onCancelSelection: () => void;
  onSubmit: (action: Action) => void;
}

export function ActionBar({
  state,
  legalActions,
  seat,
  selection,
  onPick,
  onCancelSelection,
  onSubmit,
}: ActionBarProps): ReactElement {
  const actor = actorOf(state as GameState);
  const myTurn = actor === seat;
  const pending = state.pending;

  // ---- 选择进行中：选项对话框 / 棋盘提示（确认条已废——选择完整即由
  // GameScreen.tryDirectSubmit 直接提交，本组件不会再见到 isReady 的选择） ----
  if (selection !== null) {
    const def = categoryDef(selection.category);

    // 列表模式（联邦）：完整枚举直选
    if (def.mode === 'list') {
      return (
        <div className="action-bar" data-testid="action-bar">
          <div className="selection-dialog" data-testid="selection-dialog">
            <header className="dialog-head">
              <span>{def.label}：选择一个联邦方案（共 {selection.candidates.length} 个）</span>
              <button type="button" className="btn-ghost" data-testid="selection-cancel" onClick={onCancelSelection}>
                取消
              </button>
            </header>
            <ul className="candidate-list" data-testid="candidate-list">
              {selection.candidates.map((a, i) => (
                <li key={i}>
                  <button type="button" className="candidate-item" onClick={() => onSubmit(a)}>
                    {describeCandidate(a)}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      );
    }

    const q = currentQuestion(selection);
    if (q === null && selection.candidates.length === 1) {
      const only = selection.candidates[0]!;
      const hasHex = hexTargets(selection).size > 0;
      return (
        <div className="action-bar" data-testid="action-bar">
          <div className="selection-dialog" data-testid="selection-dialog">
            <header className="dialog-head">
              <span data-testid="single-candidate-label">
                {def.label}：{describeCandidate(only)}
                {hasHex ? '（可点击地图高亮格）' : ''}
              </span>
              <button type="button" className="btn-ghost" data-testid="selection-cancel" onClick={onCancelSelection}>
                取消
              </button>
            </header>
            <div className="option-grid">
              <button type="button" className="option-btn" data-testid="confirm-single-candidate" onClick={() => onSubmit(only)}>
                确认执行
              </button>
            </div>
          </div>
        </div>
      );
    }
    if (q === null) {
      // 候选 >1 但无区分字段（字段表未覆盖的退化情形）：列表直选兜底
      return (
        <div className="action-bar" data-testid="action-bar">
          <div className="selection-dialog" data-testid="selection-dialog">
            <header className="dialog-head">
              <span>{def.label}：选择一项</span>
              <button type="button" className="btn-ghost" data-testid="selection-cancel" onClick={onCancelSelection}>
                取消
              </button>
            </header>
            <ul className="candidate-list">
              {selection.candidates.map((a, i) => (
                <li key={i}>
                  <button type="button" className="candidate-item" onClick={() => onSubmit(a)}>
                    {describeCandidate(a)}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      );
    }

    return (
      <div className="action-bar" data-testid="action-bar">
        <div className="selection-dialog" data-testid="selection-dialog">
          <header className="dialog-head">
            <span>
              {def.label} → {q.field.label}
              {q.field.kind === 'hex' ? '（在棋盘点选高亮格）' : ''}
            </span>
            <button type="button" className="btn-ghost" data-testid="selection-cancel" onClick={onCancelSelection}>
              取消
            </button>
          </header>
          {q.field.kind === 'choice' || q.options.some((o) => o.value === null) ? (
            <div className="option-grid" data-testid="option-grid">
              {q.options
                .filter((o) => q.field.kind === 'choice' || o.value === null)
                .map((o) => (
                  <button
                    key={o.value ?? 'null'}
                    type="button"
                    className="option-btn"
                    data-testid={`option-${o.value ?? 'null'}`}
                    onClick={() => onPick(q.field.key, o.value)}
                  >
                    {selection.category === 'tinkering' && o.value !== null ? (
                      <>
                        <img className="tinkering-tile-img" src={tinkeringTileImage(o.value)} alt={o.label} />
                        <span>{o.label}</span>
                      </>
                    ) : o.value !== null && (q.field.key === 'techTile' || q.field.key === 'advTechTile' || q.field.key === 'booster') ? (
                      TileRewardSummary({ kind: q.field.key === 'booster' ? 'booster' : q.field.key === 'advTechTile' ? 'adv' : 'tech', id: o.value }) ?? o.label
                    ) : (
                      o.label
                    )}
                  </button>
                ))}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  // ---- 未在选择中：pending / setup / 等待提示 ----
  const chargeOffer =
    pending?.kind === 'charge' && pending.queue[0]?.player === seat ? pending.queue[0] : null;
  const chargeOptions = chargeOffer === null ? [] : legalActions.flatMap(action => {
    if (action.type !== 'charge') return [];
    const preview = previewPassiveCharge(state.players[seat]!, action.amount ?? chargeOffer.amount, action, state.config.taklonsChargeRules ?? 'legacy');
    return [{ action, ...preview }];
  });
  const declineAction = findResponse(legalActions, 'decline-charge');
  const terransDone = findResponse(legalActions, 'terrans-gaia-done');
  const incomeTokensFirst = legalActions.find(
    (a): a is Extract<Action, { type: 'income-order' }> => a.type === 'income-order' && a.order === 'tokens-first',
  );
  const incomeChargeFirst = legalActions.find(
    (a): a is Extract<Action, { type: 'income-order' }> => a.type === 'income-order' && a.order === 'charge-first',
  );

  const pendingText = (() => {
    if (pending === null) return null;
    switch (pending.kind) {
      case 'brainstone-charge':
        return pending.player === seat ? '选择充能后的利爪脑石位置（III 区花费时抵 3 魔力）' : '等待利爪族分配充能';
      case 'charge':
        if (!chargeOptions.length) return `等待对手响应充能邀约（${pending.queue.length} 人）…`;
        if (chargeOptions.length > 1) return '选择充能后的魔力分布';
        return `对手在附近建造，你可充能 ${chargeOptions[0]!.amount} 能量（代价 ${chargeOptions[0]!.vpCost} 分）`;
      case 'itars-gaia':
        return pending.player === seat ? '伊塔星人盖亚阶段：可弃 4 盖亚能量换科技板' : '等待伊塔星人盖亚阶段决策…';
      case 'terrans-gaia':
        return pending.player === seat ? '人类盖亚阶段：可把盖亚区能量兑换为资源' : '等待人类盖亚阶段决策…';
      case 'tinkering':
        return pending.player === seat ? '焊修智械：选择本轮修补板块' : '等待焊修智械选板块…';
      case 'gain-tech-tile':
        return pending.player === seat ? '选择 1 块科技板' : '等待对手选择科技板…';
      case 'free-mine':
        return pending.player === seat ? '免费建矿：在棋盘点选目标格（或跳过）' : '等待对手免费建矿…';
      case 'income-order': {
        if (pending.player !== seat) return '等待对手结算收入…';
        const pw = state.players[pending.player]?.power;
        const bowls = pw !== undefined ? `（当前 I ${pw.bowl1} · II ${pw.bowl2} · III ${pw.bowl3}）` : '';
        if (pending.steps !== undefined && pending.steps.length > 0) {
          return `收入结算${bowls}：按顺序点击领取各项魔力收入`;
        }
        return `收入结算顺序${bowls}：+${pending.tokens} 魔力豆 与 充能 ${pending.charge} 谁先？`;
      }
      default:
        return null;
    }
  })();

  // 无任何提示时不占位（浮动条整体隐藏）。回合完成只有地图下方撤销条一个入口
  // （turnhold 期间 confirm-turn 可用时 actor=me，同样隐藏）。
  if (pendingText === null && (myTurn || actor === null)) {
    return <div className="action-bar idle" data-testid="action-bar" hidden />;
  }

  return (
    <div className="action-bar" data-testid="action-bar">
      {pendingText !== null ? (
        <div className="pending-banner" data-testid="pending-banner">
          <span>{pendingText}</span>
          {chargeOptions.map(({ action, player, amount, vpCost }, i) => {
            const { bowl1, bowl2, bowl3, brainstone } = player.power;
            const area = POWER_AREA_NAMES[brainstone];
            return (
              <button key={i} type="button" className="btn-primary" data-testid={i === 0 ? 'charge-accept' : `charge-accept-${i}`} onClick={() => onSubmit(action)}>
                {chargeOptions.length === 1 ? `充能（-${vpCost} 分）` :
                  `充 ${amount}（-${vpCost} 分）· 豆 I/II/III：${bowl1}/${bowl2}/${bowl3} · 利爪脑石 ${area}`}
              </button>
            );
          })}
          {pending?.kind === 'brainstone-charge' && pending.player === seat && legalActions.map(action => {
            if (action.type !== 'brainstone-charge') return null;
            const power = action.destination === pending.alternative.brainstone ? pending.alternative : state.players[seat]!.power;
            return (
              <button key={action.destination} type="button" className="btn-primary" onClick={() => onSubmit(action)}>
                {`利爪脑石 ${POWER_AREA_NAMES[action.destination]} · 豆 I/II/III：${power.bowl1}/${power.bowl2}/${power.bowl3}`}
              </button>
            );
          })}
          {chargeOffer !== null && declineAction !== undefined ? (
            <button type="button" className="btn-ghost" data-testid="charge-decline" onClick={() => onSubmit(declineAction)}>
              放弃
            </button>
          ) : null}
          {terransDone !== undefined ? (
            <button type="button" className="btn-primary" data-testid="terrans-done" onClick={() => onSubmit(terransDone)}>
              结束兑换
            </button>
          ) : null}
          {pending?.kind === 'income-order' && pending.player === seat ? (
            <>
              {pending.steps !== undefined
                ? legalActions.map((action) => {
                    if (action.type !== 'income-order' || action.stepIndex === undefined) return null;
                    const step = pending.steps![action.stepIndex]!;
                    const isToken = step.powerToken !== undefined;
                    return (
                      <button
                        key={`step-${action.stepIndex}`}
                        type="button"
                        className="btn-primary income-step-btn"
                        data-testid={`income-step-${action.stepIndex}`}
                        onClick={() => onSubmit(action)}
                      >
                        {isToken ? <img className="rg-icon" src={markerImage('Power')} alt="魔力豆" /> : null}
                        {step.source} {isToken ? `+${step.powerToken} 豆` : `↻充能 ${step.chargePower}`}
                      </button>
                    );
                  })
                : null}
              {incomeTokensFirst !== undefined ? (
                <button
                  type="button"
                  className={pending.steps !== undefined ? 'btn-ghost' : 'btn-primary'}
                  data-testid="income-tokens-first"
                  onClick={() => onSubmit(incomeTokensFirst)}
                >
                  {pending.steps !== undefined ? '全部先拿豆' : `先拿豆 +${pending.tokens}`}
                </button>
              ) : null}
              {incomeChargeFirst !== undefined ? (
                <button
                  type="button"
                  className={pending.steps !== undefined ? 'btn-ghost' : 'btn-primary'}
                  data-testid="income-charge-first"
                  onClick={() => onSubmit(incomeChargeFirst)}
                >
                  {pending.steps !== undefined ? '全部先充能' : `先充能 ${pending.charge}`}
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      {!myTurn ? (
        <div className="waiting-line" data-testid="waiting-line">
          {actor === null
            ? '对局已结束'
            : `等待 ${factionName(state.players[actor]?.faction ?? 'terrans')}（座位 ${actor + 1}）行动…`}
        </div>
      ) : null}
    </div>
  );
}
