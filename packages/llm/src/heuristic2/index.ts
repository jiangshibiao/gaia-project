/**
 * heuristic2 插件工厂：CFG + overrides 版本壳模式（参照 BrassBirmingham
 * createHeuristicPlugin）——一个新版本 = 一个调用 + 一份 DeepPartial 差异。
 *
 * decide 流程：evalCtx → scoredActions（全量静态打分）→（可选）2-ply 前瞻
 * （剪枝候选仿真 + 叶估值）→ 取 max。兜底链：空 legal 抛错（引擎契约不会
 * 调用）；评分异常由 safeScore 记 −1e9；前瞻全灭退回静态 Top-1。
 *
 * tuneEnvVar：从环境变量读 JSON DeepPartial 注入 overrides（bench 消融调参用）。
 */
import { analyzeIncomeSteps, applyAction, previewIncomeOrder, stableStringify, type Action, type GameState, type PlayerIndex } from '@gaia/engine';
import type {
  AgentInstance,
  AgentPlugin,
  AgentPluginMeta,
  DecideInput,
} from '../agents/contract.js';
import { mergeCfg, type Cfg, type DeepPartial } from './cfg.js';
import { evalCtx, type EvalCtx } from './context.js';
import { preserveLantidsMine, terransGaiaIncomeOptions } from './factions.js';
import { baltaksResearchPair } from './baltaks.js';
import { firaksInstituteExchange, firaksInstituteOptions } from './firaks.js';
import { geodensInstituteOptions } from './geodens.js';
import { finalAcademyAction, pointTileBeforeFinalPass, tradingStationBeforeFinalPass } from './endgame.js';
import { buildBeforeFederation, chooseWithLookahead, collectBeforePass, ivitsStationBeforeMineOrPass, researchBeforeOverflow, scoredActions, type ScoredAction } from './lookahead.js';
import { cashRecoverablePower, constructionPowerPurchase, endgamePurchase, fundArtifactBeforeFinalPass, reimbursedTechUpgrade, sellOverflowOreBeforeIncome, sellOverflowOreAtFinalPass, takePowerIncomeArtifact } from './payment.js';
import { chooseWithSearch, describeSearch } from './search.js';
import { chooseWithSelfSearch } from './selfsearch.js';
import { federationPlanBonus } from './federation-plan.js';
import { chooseWithMcts, mctsWindowEnabled } from './mcts.js';
import { adjustOpeningPlan, openingPlanApplies, type OpeningPlanId } from './opening-plan.js';
import { reevaluateWithRoundRollout } from './round-rollout.js';
import { betterShipVpBeforePass, chooseWithR6Rollout } from './endgame-rollout.js';

export interface EvalPluginOptions {
  meta: AgentPluginMeta;
  /** 本版本相对 BASE_CFG（+LF_DELTA）的差异。 */
  overrides?: DeepPartial<Cfg>;
  /** 设了就从该环境变量读 JSON DeepPartial 追加注入（调参用）。 */
  tuneEnvVar?: string;
}

function envOverrides(name: string | undefined): DeepPartial<Cfg> | undefined {
  if (name === undefined) return undefined;
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  try {
    return JSON.parse(raw) as DeepPartial<Cfg>;
  } catch (e) {
    throw new Error(`${name} 不是合法 JSON: ${(e as Error).message}`);
  }
}

export function createEvalPlugin(opts: EvalPluginOptions): AgentPlugin {
  const overrides = mergeCfg(
    (opts.overrides ?? {}) as DeepPartial<Cfg>,
    envOverrides(opts.tuneEnvVar),
  );
  function rank(ctx: EvalCtx, legal: Action[], plan: OpeningPlanId | null) {
    const scored = scoredActions(ctx, legal);
    const config = ctx.cfg.lookahead;
    if (!config.openingPlan || !openingPlanApplies(ctx.state, config.openingPlanFederationScoring)) return { plan, scored };
    return adjustOpeningPlan(ctx.state, ctx.seat, plan, scored, config.openingPlanEconomy, config.openingPlanMineSpread);
  }
  function evaluate(ctx: EvalCtx, scored: ScoredAction[]) {
    const result = chooseWithLookahead(ctx, scored, overrides, ctx.cfg.federation.planWeight > 0
      ? (next, action) => federationPlanBonus(next, ctx.seat, overrides, action)
      : undefined);
    return reevaluateWithRoundRollout(ctx, scored, result, overrides);
  }
  return {
    meta: opts.meta,
    create(): AgentInstance {
      let lastReason = `${opts.meta.name} ready`;
      let payment: { expected: string; remaining: Action[]; seat: number } | undefined;
      // 支付计划的中间步仅为 free-conversion / burn，状态影响严格局限于行动玩家本人。
      function paymentFingerprint(state: GameState, seat: PlayerIndex): string {
        return stableStringify({
          phase: state.phase,
          round: state.round,
          pending: state.pending,
          turnHold: state.turnHold,
          currentPlayerIdx: state.currentPlayerIdx,
          me: state.players[seat],
        });
      }
      function continuePayment(state: GameState, seat: number, legal: Action[], steps: Action[]): Action | undefined {
        const key = stableStringify(steps[0]);
        const action = legal.find(a => stableStringify(a) === key);
        if (action !== undefined && steps.length > 1) {
          const next = applyAction(state, action, { assumeLegal: true });
          payment = { expected: paymentFingerprint(next, seat as PlayerIndex), remaining: steps.slice(1), seat };
        }
        return action;
      }
      function considerFiraksInstitute(input: DecideInput, selected: Action): Action {
        const { state, seat, legal } = input;
        if (state.players[seat]?.faction !== 'firaks') return selected;
        const ctx = evalCtx(state, seat, overrides);
        if (!ctx.cfg.lookahead.firaksInstituteDowngrade) return selected;
        const choices = firaksInstituteOptions(state, seat, legal, selected);
        if (!choices.length) return selected;
        lastReason = `${opts.meta.name}: 保留可支付的研究所与实验室降级升轨`;
        return chooseWithLookahead(ctx, scoredActions(ctx, choices), overrides).action;
      }
      function considerPassOrArtifact(ctx: EvalCtx, legal: Action[], selected: Action): Action {
        if (selected.type !== 'pass' && selected.type !== 'inspect-artifact') return selected;
        if (ctx.cfg.lookahead.powerIncomeArtifact) {
          const steps = takePowerIncomeArtifact(ctx, legal, selected);
          if (steps !== null) {
            const first = continuePayment(ctx.state, ctx.seat, legal, steps);
            if (first !== undefined) {
              lastReason = `${opts.meta.name}: 收入可返还六豆，领取魔力圣器`;
              return first;
            }
          }
        }
        if (selected.type !== 'pass' || ctx.state.round !== 6) return selected;
        if (ctx.cfg.leaf.endgamePassMineSupply) {
          const station = tradingStationBeforeFinalPass(ctx.state, ctx.seat, legal);
          if (station !== null) {
            lastReason = `${opts.meta.name}: 末轮升贸易站收回矿后可提高结算分`;
            return station;
          }
        }
        if (ctx.cfg.leaf.endgamePassArtifact) {
          const steps = fundArtifactBeforeFinalPass(ctx, legal);
          if (steps !== null) {
            const first = continuePayment(ctx.state, ctx.seat, legal, steps);
            if (first !== undefined) {
              lastReason = `${opts.meta.name}: 末轮补足魔豆领取圣器可提高结算分`;
              return first;
            }
          }
        }
        return selected;
      }
      let openingPlan: OpeningPlanId | null = null;
      const standard = {
        decide(input: DecideInput): Action {
          const { state, seat } = input;
          let legal = input.legal;
          if (legal.length === 0) {
            throw new Error(`${opts.meta.name}.decide: no legal actions`);
          }
          const ctx = evalCtx(state, seat, overrides);
          if (ctx.cfg.charge.collectTerransGaiaIncome && state.config.lostFleet && state.pending?.kind === 'terrans-gaia') {
            legal = terransGaiaIncomeOptions(ctx.me.resources, legal);
          }
          if (ctx.cfg.lookahead.preserveLantidsMine && legal.length > 1) legal = preserveLantidsMine(ctx, legal);
          if (payment !== undefined) {
            const saved = payment;
            payment = undefined;
            if (saved.seat === seat && paymentFingerprint(state, seat) === saved.expected) {
              const next = continuePayment(state, seat, legal, saved.remaining);
              if (next !== undefined) {
                lastReason = `${opts.meta.name}: 支付后执行 ${next.type}`;
                // 卖出余量前已经选定本轮推进片。
                // 圣器本身也是支付计划的最后一步，按已选效果执行。
                if (next.type === 'inspect-artifact' && next.artifact === 'art-pwt') return next;
                const selected = next.type === 'pass' ? next : considerFiraksInstitute(input, next);
                return considerPassOrArtifact(ctx, legal, selected);
              }
            }
          }
          if (legal.length === 1) {
            lastReason = `${opts.meta.name}: 唯一合法行动 ${legal[0]!.type}`;
            return legal[0]!;
          }
          const ranked = rank(ctx, legal, openingPlan);
          const scored = ranked.scored;
          openingPlan = ranked.plan;
          if (ctx.cfg.charge.preferReadyIncome && state.config.lostFleet && state.pending?.kind === 'income-order') {
            const { tokens, charge, steps } = state.pending;
            if (steps !== undefined && steps.length > 1) {
              const { bestFirstStep } = analyzeIncomeSteps(ctx.me, steps);
              const choice = legal.find(action => action.type === 'income-order' && action.stepIndex === bestFirstStep);
              if (choice !== undefined) {
                lastReason = `${opts.meta.name}: 收入逐项 ${steps[bestFirstStep]!.source}#${bestFirstStep}`;
                return choice;
              }
            } else {
              const tokensFirst = previewIncomeOrder(ctx.me, tokens, charge, 'tokens-first');
              const chargeFirst = previewIncomeOrder(ctx.me, tokens, charge, 'charge-first');
              const difference = tokensFirst.charged - chargeFirst.charged || tokensFirst.spendable - chargeFirst.spendable;
              if (difference !== 0) {
                const order = difference > 0 ? 'tokens-first' : 'charge-first';
                const choice = legal.find(action => action.type === 'income-order' && action.order === order);
                if (choice) {
                  lastReason = `${opts.meta.name}: 收入顺序 ${order}`;
                  return choice;
                }
              }
            }
          }
          if (state.pending?.kind === 'charge' || state.pending?.kind === 'brainstone-charge') {
            const top = scored[0]!;
            lastReason = `${opts.meta.name}: 充能响应 ${top.action.type} score=${top.score.toFixed(1)}`;
            return top.action;
          }
          const top = scored[0]!;
          const selfSearchWindow = ctx.cfg.selfSearch.maxRound === 0 || (
            state.round <= ctx.cfg.selfSearch.maxRound && (
              ctx.cfg.selfSearch.setupMode === 'only'
                ? state.phase === 'setup'
                : (state.phase === 'action' && state.pending === null && state.turnHold === null) ||
                  (ctx.cfg.selfSearch.setupMode === 'also' && state.phase === 'setup')
            )
          );
          if (!ctx.cfg.lookahead.enabled && !ctx.cfg.search.enabled && !ctx.cfg.mcts.enabled && !(ctx.cfg.selfSearch.enabled && selfSearchWindow)) {
            lastReason =
              `${opts.meta.name} 静态 Top-1: ${top.action.type} score=${top.score.toFixed(1)}` +
              (scored[1] !== undefined
                ? `（次优 ${scored[1].action.type} ${scored[1].score.toFixed(1)}）`
                : '');
            return top.action;
          }
          if (
            mctsWindowEnabled(state, ctx.cfg) &&
            legal.some((a) => a.type === 'build-mine' || a.type === 'upgrade' || a.type === 'form-federation')
          ) {
            const result = chooseWithMcts(state, seat, scored, overrides);
            lastReason =
              `${opts.meta.name}: MCTS ${result.action.type} value=${result.value.toFixed(1)}` +
              `（静态 ${result.staticScore.toFixed(1)}，模拟 ${result.nodes}）`;
            return result.action;
          }
          if (ctx.cfg.selfSearch.enabled && selfSearchWindow) {
            const result = chooseWithSelfSearch(state, seat, scored, ctx.cfg, overrides);
            lastReason =
              `${opts.meta.name} 自我深搜: ${result.action.type} value=${result.value.toFixed(1)}` +
              `（静态 ${result.staticScore.toFixed(1)}，节点 ${result.nodes}，` +
              `静态 Top-1 ${top.action.type} ${top.score.toFixed(1)}）`;
            return result.action;
          }
          if (ctx.cfg.search.enabled) {
            const result = chooseWithSearch(state, seat, scored, ctx.cfg, overrides);
            lastReason = `${opts.meta.name} 深搜: ${result.action.type} ${describeSearch(result, top)}`;
            return result.action;
          }
          let result = evaluate(ctx, scored);
          if (ctx.cfg.lookahead.buildBeforeFederation) {
            result = buildBeforeFederation(ctx, legal, result.action) ?? result;
          }
          const weight = ctx.cfg.leaf.endgameActionWeight;
          let purchase: Action[] | null = null;
          if (state.round >= ctx.cfg.leaf.endgameFromRound && weight !== null) {
            purchase = endgamePurchase(ctx, weight, result.action.type === 'pass' ? undefined : result.value);
          } else if (ctx.cfg.lookahead.burnForConstruction && result.action.type === 'pass') {
            purchase = constructionPowerPurchase(ctx, (funded, options) => {
              const paidCtx = evalCtx(funded, seat, overrides);
              return evaluate(paidCtx, rank(paidCtx, options, null).scored).action;
            });
          }
          if (purchase === null && ctx.cfg.lookahead.fundReimbursedUpgrade) {
            purchase = reimbursedTechUpgrade(ctx, legal, result.value, (funded, upgrades) => {
              const paidCtx = evalCtx(funded, seat, overrides);
              return evaluate(paidCtx, rank(paidCtx, upgrades, null).scored);
            });
          }
          if (purchase !== null) {
            const step = continuePayment(state, seat, legal, purchase);
            if (step !== undefined) {
              lastReason = `${opts.meta.name}: 为 ${purchase[purchase.length - 1]!.type} 支付`;
              return step;
            }
          }
          if (ctx.cfg.lookahead.ivitsStationBeforeMineOrPass) {
            result = ivitsStationBeforeMineOrPass(ctx, legal, result.action, overrides) ?? result;
          }
          if (ctx.cfg.lookahead.researchBeforeOverflow) {
            result = researchBeforeOverflow(ctx, legal, result.action, overrides) ?? result;
          }
          if (ctx.cfg.lookahead.collectBeforePass) {
            result = collectBeforePass(ctx, legal, result.action, overrides) ?? result;
          }
          if (ctx.cfg.lookahead.geodensInstituteMine && ctx.me.faction === 'geodens') {
            const choices = geodensInstituteOptions(state, seat, legal, result.action);
            if (choices.length > 0) {
              const chosen = chooseWithLookahead(ctx, scoredActions(ctx, choices), overrides).action;
              lastReason = `${opts.meta.name}: 保留研究所与新星球知识奖励的支付能力`;
              return chosen;
            }
          }
          if (ctx.cfg.lookahead.cashRecoverablePower) {
            const steps = cashRecoverablePower(ctx, legal, result.action);
            if (steps) {
              const first = continuePayment(state, seat, legal, steps);
              if (first) {
                lastReason = `${opts.meta.name}: 在 ${result.action.type} 前将魔力兑换为钱`;
                return first;
              }
            }
          }
          if (weight !== null && result.action.type === 'pass') {
            const sale = sellOverflowOreAtFinalPass(ctx, legal, result.action);
            if (sale) {
              const first = continuePayment(state, seat, legal, sale);
              if (first) {
                lastReason = `${opts.meta.name}: 终局折矿前将余矿兑换为钱`;
                return first;
              }
            }
            if (ctx.cfg.leaf.endgamePassPointTile) {
              const pointTile = pointTileBeforeFinalPass(state, seat, legal);
              if (pointTile !== null) {
                lastReason = `${opts.meta.name}: 末轮领取七分科技片可提高结算分`;
                return pointTile;
              }
            }
          }
          lastReason =
            `${opts.meta.name}: ${result.action.type} value=${result.value.toFixed(1)}` +
            `（静态 ${result.staticScore.toFixed(1)}${result.simulated ? '+前瞻' : ''}，` +
            `静态 Top-1 ${top.action.type} ${top.score.toFixed(1)}` +
            (ctx.cfg.lookahead.openingPlan && openingPlanApplies(state, ctx.cfg.lookahead.openingPlanFederationScoring) && openingPlan !== null ? `，计划 ${openingPlan}` : '') + '）';
          const chosen = considerFiraksInstitute(input, result.action);
          if (chosen.type === 'pass' && ctx.cfg.lookahead.sellOverflowOreBeforeIncome) {
            const sale = sellOverflowOreBeforeIncome(ctx, legal, chosen);
            if (sale) {
              const first = continuePayment(state, seat, legal, sale);
              if (first) {
                lastReason = `${opts.meta.name}: 在下轮收入前将溢出的矿兑换为钱`;
                return first;
              }
            }
          }
          return considerPassOrArtifact(ctx, legal, chosen);
        },
        explain(): string {
          return lastReason;
        },
      };
      let machineResearch: { seed: number; round: number; seat: number } | undefined;
      const rolloutTurns: Record<number, number> = {};
      let basePlugin: AgentPlugin | undefined;
      const createBaseAgent = (s: PlayerIndex): AgentInstance => {
        basePlugin ??= createEvalPlugin({
          meta: opts.meta,
          overrides: mergeCfg(overrides, { leaf: { endgameRollout: { enabled: false } } }),
        });
        return basePlugin.create({ seat: s });
      };
      const extended = {
        ...standard,
        decide(input: DecideInput): Action {
          const selected = standard.decide(input);
          const { state, seat, legal } = input;
          const p = state.players[seat]!;
          if (selected.type === 'upgrade' && selected.to === 'ac1' && state.round === 6 &&
              evalCtx(state, seat, overrides).cfg.upgrade.finalAcademyAction) {
            const academy = finalAcademyAction(state, seat, legal, selected);
            if (academy) {
              lastReason = opts.meta.name + ': 末轮首座学院可立即使用个人行动';
              return academy;
            }
          }
          if (p.faction === 'firaks' && evalCtx(state, seat, overrides).cfg.lookahead.firaksInstituteExchanges) {
            const exchange = firaksInstituteExchange(state, seat, legal, selected);
            if (exchange) {
              lastReason = opts.meta.name + ': 兑换后可建研究所并降级实验室';
              return exchange;
            }
          }
          const egRollout = evalCtx(state, seat, overrides).cfg.leaf.endgameRollout;
          if (state.round === 5 && payment === undefined && selected.type === 'pass' &&
              egRollout.enabled && egRollout.shipVpBeforePass) {
            const better = betterShipVpBeforePass(state, seat, selected, legal, createBaseAgent);
            if (better !== null) {
              lastReason = `${opts.meta.name}: R5 Pass 前经真实终局推演优先兑现飞船计分格`;
              return better;
            }
          }
          if (!state.config.lostFleet || p.faction !== 'baltaks' || state.phase !== 'action' ||
              state.pending || state.turnHold !== null) return selected;
          if (machineResearch && machineResearch.seed === state.config.seed && machineResearch.seat === seat &&
              machineResearch.round === state.round && p.research.gaia === 2) {
            const research = legal.find(a => a.type === 'research' && a.track === 'gaia');
            if (research) {
              lastReason = opts.meta.name + ': 支付 4 知识研究取得盖亚改造单元';
              return research;
            }
          }
          machineResearch = undefined;
          if (p.research.gaia !== 1) return selected;
          const alternative = baltaksResearchPair(evalCtx(state, seat, overrides), selected, legal, overrides);
          if (alternative) {
            machineResearch = { seed: state.config.seed, round: state.round, seat };
            lastReason = opts.meta.name + ': 同一来源改升盖亚，保留下一次研究的费用';
            return alternative;
          }
          return selected;
        },
      };
      return {
        ...extended,
        decide(input: DecideInput): Action {
          const selected = extended.decide(input);
          const { state, seat, legal } = input;
          if (state.round < 5) {
            for (const key of Object.keys(rolloutTurns)) delete rolloutTurns[Number(key)];
            return selected;
          }
          const rolloutCfg = evalCtx(state, seat, overrides).cfg.leaf.endgameRollout;
          const turnCap = state.round >= 6 ? rolloutCfg.maxTurns : rolloutCfg.r5MaxTurns;
          const verifyPay = rolloutCfg.verifyPayments === 'all' || (rolloutCfg.verifyPayments === 'round6' && state.round >= 6);
          if (
            !rolloutCfg.enabled || state.round < rolloutCfg.minRound || state.phase !== 'action' || state.pending !== null ||
            state.turnHold !== null || state.passedPlayers.includes(seat) || legal.length <= 1 ||
            (payment !== undefined && !verifyPay) || machineResearch !== undefined || (rolloutTurns[state.round] ?? 0) >= turnCap
          ) return selected;
          rolloutTurns[state.round] = (rolloutTurns[state.round] ?? 0) + 1;
          const selectedPrefix = payment !== undefined ? [selected, ...payment.remaining] : [selected];
          const chosen = chooseWithR6Rollout(evalCtx(state, seat, overrides), legal, selectedPrefix, overrides, rolloutCfg, createBaseAgent);
          if (stableStringify(chosen) !== stableStringify(selectedPrefix)) {
            payment = undefined;
            const first = continuePayment(state, seat, legal, chosen);
            if (first !== undefined) {
              lastReason = `${opts.meta.name}: 收官整段终局推演改选 ${chosen[chosen.length - 1]!.type}`;
              return first;
            }
          }
          return selected;
        },
      };
    },
  };
}
