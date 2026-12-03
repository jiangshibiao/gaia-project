/**
 * 种族插件：同一套估价框架，族间差异以外挂 hook 表达。
 *
 * - cfg(variant)：少量特殊行动 cfg 增量（PI/布局/联邦等）——资源单价、VP、
 *   研究和终局计分始终使用全局主干，不按族另设价格。
 * - adjustAction：通用行动分之后的族属修正（如 Ivits 早联邦奖励）；
 *   Geodens 新类型与 Gleens/Space Giants 盖亚建矿收益统一在建矿评分中计算。
 * - adjustFinal：终局计分期望的族属修正（如 Lantids 寄生矿不计行星类型/盖亚、
 *   Ivits 终局全场最弱整体打折）。
 *
 * FACTION_STRENGTH：draft 选族强度表，按变体分表（加不加扩展种族强度差异
 * 很大——LF 里 Terrans 公认底层、Ivits/Xenos/Bescods/Firaks 上升）。
 * 数值是 0-10 的相对强度（BGG 高手段位出价与 LF 锦标赛后讨论的经验值）。
 */
import { applyAction, FINAL_SCORING, MAX_CREDITS, MAX_KNOWLEDGE, MAX_ORE, ROUND_SCORING } from '@gaia/engine';
import type {
  Action,
  FactionId,
  FinalCondition,
  GameState,
  Resources,
  ResearchTrack,
  RoundScoringTrigger,
} from '@gaia/engine';
import type { Cfg, DeepPartial, Variant } from './cfg.js';
import type { EvalCtx } from './context.js';

/** 兑换和直接结束都会把同样的盖亚魔豆送回 II 区。 */
export function terransGaiaIncomeOptions(stock: Resources, legal: Action[]): Action[] {
  const income = legal.filter(action => {
    if (action.type !== 'free-conversion') return false;
    switch (action.conversion) {
      case 'terrans-gaia-c': return stock.credits < MAX_CREDITS;
      case 'terrans-gaia-o': return stock.ore < MAX_ORE;
      case 'terrans-gaia-k': return stock.knowledge < MAX_KNOWLEDGE;
      case 'terrans-gaia-q': return true;
      default: return false;
    }
  });
  if (income.length) return income;
  const done = legal.find(action => action.type === 'terrans-gaia-done');
  return done ? [done] : legal;
}

/** 八枚附加矿都不能升级，前五轮保留一枚可继续参与建造的矿。 */
export function preserveLantidsMine(ctx: EvalCtx, legal: Action[]): Action[] {
  const { state, seat, me } = ctx;
  if (me.faction !== 'lantids' || !state.config.lostFleet || state.phase !== 'action' || state.round >= 6 ||
      (state.pending?.kind !== 'free-mine' && (state.pending !== null || state.turnHold !== null)) || me.buildings.mine !== 1 ||
      Object.values(state.map).filter(hex => hex.additionalMine === seat).length !== 7) return legal;

  const options = legal.filter(action => {
    const hex = action.type === 'build-mine' || action.type === 'free-mine' ? action.hex : 'payload' in action ? action.payload?.hex : undefined;
    if (hex == null) return true;
    const target = state.map[hex];
    if (!target || target.additionalMine !== undefined || (!target.building && target.planet !== 'lost')) return true;
    // 在已殖民的星球上，合法的建矿和免费建矿选择都是附加矿，包括对手的失落星球。
    if (action.type === 'build-mine' || action.type === 'free-mine') return false;
    return applyAction(state, action, { assumeLegal: true }).map[hex]?.additionalMine !== seat;
  });
  return options.length ? options : legal;
}

/** 种族只允许异化特殊行动权重；资源单价、VP、研究与终局计分一律走全局主干。 */
export interface FactionActionCfg {
  mine?: DeepPartial<Cfg['mine']>;
  upgrade?: DeepPartial<Cfg['upgrade']>;
  federation?: DeepPartial<Cfg['federation']>;
  setup?: DeepPartial<Cfg['setup']>;
  explore?: DeepPartial<Cfg['explore']>;
}

const PI_ECONOMY: FactionActionCfg = { upgrade: { piUnlock: 18 } };

export interface FactionHooks {
  /** 本族特殊行动 cfg 增量（按变体给出；深合并到变体 cfg 之上）。 */
  cfg?: (variant: Variant) => FactionActionCfg;
  /** 通用行动分之后的族属修正（返回新分）。 */
  adjustAction?: (score: number, action: Action, ctx: EvalCtx) => number;
  /** 各研究入口共用的族属修正（返回新分）。 */
  adjustResearch?: (score: number, track: ResearchTrack, newLevel: number, ctx: EvalCtx) => number;
  /** 终局计分单项期望的族属修正（返回新期望值）。 */
  adjustFinal?: (value: number, condition: FinalCondition, ctx: EvalCtx) => number;
}

export const FACTION_HOOKS: Partial<Record<string, FactionHooks>> = {
  // 脑石循环：被动充能行动适当加权、烧脑惩罚减轻；资源单价仍与全局一致。
  taklons: {
    cfg: () => ({
      ...PI_ECONOMY,
      setup: { nearOpponent: 4 },
      mine: { leechPull: 2 },
    }),
    adjustAction: (s, a) => {
      if (a.type === 'burn') return s + 0.2;
      if (a.type === 'charge' && s > 0) return s * 1.25;
      return s;
    },
  },
  // 隐形经济：PI 的 III 区双倍 power 是核心，优先完成升级链；资源单价不异化。
  nevlas: {
    cfg: () => ({
      upgrade: { piUnlock: 25 },
    }),
  },
  // 唯一自带 VP 引擎（盖亚星 2vp/颗）；盖亚居住费与 QIC→矿由引擎结算。
  gleens: {},
  // PI 后每种新行星类型 +3k（≈9 当量）；最需要行星类型/扇区终局。
  geodens: {
    cfg: (variant) => ({
      ...PI_ECONOMY,
      mine: { newPlanetType: variant === 'lostFleet' ? 5 : 4 },
    }),
  },
  // 寄生矿不可升级、不计行星类型/盖亚 → 两类终局归零；寄生矿本身是蹭电/导航跳板。
  lantids: {
    adjustFinal: (v, cond) => (cond === 'planet-type' || cond === 'gaia' ? 0 : v),
  },
  // 盖亚形成最适配族之一（token 进盖亚碗正好喂 PI）。
  itars: {
    adjustAction: (s, a) => {
      if (a.type === 'research' && a.track === 'gaia') return s + 1.5;
      if (a.type === 'start-gaia-project') return s + 1;
      return s;
    },
  },
  // 终局全场最差（平均 ~11 分）→ 终局权重减半；早联邦是标准打法（R1 联邦）。
  ivits: {
    adjustAction: (s, a, ctx) => {
      if (a.type === 'form-federation' && ctx.state.round <= 2) return s + 2;
      return s;
    },
    adjustFinal: (v) => v * 0.5,
  },
  // 3 矿开局扩张强、科技弱；PI 评价两极（不如多建 RL/矿）。
  xenos: {
    cfg: () => ({
      mine: { base: 5 },
      upgrade: { piUnlock: 2 },
    }),
  },
  // 盖亚形成专精：基础版强（独享 transdim 接近 OP）；LF 人人上盖亚轨 → 贬值。
  terrans: {
    adjustAction: (s, a, ctx) => {
      if (ctx.variant === 'lostFleet') return s; // LF 盖亚轨竞争激烈，不给溢价
      if (a.type === 'research' && a.track === 'gaia') return s + 2;
      if (a.type === 'start-gaia-project') return s + 1.5;
      return s;
    },
  },
  // 信用富余 → 信用贬值、ore 升值；机会主义经济族。
  'hadsch-hallas': {
    cfg: () => ({
      upgrade: { piUnlock: 3 }, // PI 绝不 R1 建（R2-4 对齐计分/能力）
    }),
  },
  // 每轮免费爬最低轨 → 更要集中爬高少数轨（高级别奖励更值钱）。
  bescods: {
    adjustAction: (s, a, ctx) => {
      if (a.type !== 'research') return s;
      const lvl = ctx.me.research[a.track];
      return lvl >= 2 ? s + 1 : s;
    },
  },
  // TF 轨快冲（R2 即可 1o/步）；4-5 联邦常态。
  ambas: {
    adjustAction: (s, a) => {
      if (a.type === 'research' && a.track === 'terra') return s + 1.5;
      if (a.type === 'form-federation') return s + 0.5;
      return s;
    },
  },
  // PI 升降机（每轮 1 科技片+3 爬轨）；科技轨重量级。
  firaks: {
    adjustAction: (s, a) => {
      if (a.type === 'upgrade' && (a.to === 'ts' || a.to === 'lab')) return s + 0.5;
      if (a.type === 'research') return s + 0.5;
      return s;
    },
  },
  // 无 nav 轨，靠 gaiaformer 换 QIC 打 QIC 行动流；特殊兑换由引擎枚举接入统一估价。
  baltaks: {
    adjustResearch: (s, track, newLevel, ctx) =>
      track === 'gaia' && newLevel === 2 && ctx.me.research.gaia === 1 && ctx.state.round <= 3
        ? s + ctx.cfg.research.startingGaiaOption
        : s,
  },
  // --- LF 新族 ---
  // 打高不打宽，科技轨 40+ 是标准画像。
  tinkeroids: {
    adjustAction: (s, a) => (a.type === 'research' ? s + 0.5 : s),
  },
  // 全行星 1 步改造但无母星、盖亚星 2QIC；PI 后新扇区建矿收益由统一模型计算。
  darkanians: {},
  // 只玩 PI 开局+早联邦+高级片（3vp/联邦片可刷 42-48vp）。
  moweyds: {
    adjustAction: (s, a) => {
      if (a.type === 'form-federation') return s + 1;
      if (a.type === 'upgrade' && a.to === 'pi') return s + 1;
      return s;
    },
  },
  // 每轮免费 1 步改造；盖亚形成向；行星类型快。
  'space-giants': {
    adjustAction: (s, a, ctx) => {
      if (a.type === 'start-gaia-project') return s + 1;
      return s;
    },
  },
};

/** 取族 hook（无注册时返回空对象）。 */
export function factionHooks(faction: string): FactionHooks {
  return FACTION_HOOKS[faction] ?? {};
}

/**
 * draft 选族强度表（0-10 相对强度），按变体分表。
 * 依据：BGG 统计帖 thread/2725599（高手段位出价：Taklons/Itars/Ivits/Ambas/Nevlas
 * 最高）+ LF 锦标赛后帖 thread/3533221（Ivits 依旧最强候选；Xenos/Bescods/Firaks/
 * Lantids 增强；Terrans 公认底层；Darkanians 新族最弱）。
 */
export const FACTION_STRENGTH: Record<Variant, Record<string, number>> = {
  base: {
    taklons: 9,
    itars: 9,
    ivits: 9,
    ambas: 8.5,
    nevlas: 8.5,
    'hadsch-hallas': 8,
    geodens: 8,
    terrans: 7.5,
    firaks: 7,
    bescods: 7,
    xenos: 7,
    gleens: 6,
    lantids: 6,
    baltaks: 6,
  },
  lostFleet: {
    ivits: 9,
    firaks: 8.5,
    xenos: 8.5,
    bescods: 8.5,
    itars: 8.5,
    taklons: 8.5,
    moweyds: 8,
    tinkeroids: 8,
    ambas: 8,
    nevlas: 8,
    lantids: 8,
    'hadsch-hallas': 8,
    geodens: 8,
    gleens: 7,
    'space-giants': 7,
    baltaks: 6,
    darkanians: 5.5,
    terrans: 4.5, // LF 盖亚轨不再被垄断，公认底层
  },
};

/** draft 选族：可用池中按变体强度取最高（未收录的族取 6 中位）。 */
export function pickFactionByStrength<T extends string>(
  available: readonly T[],
  variant: Variant,
): T | undefined {
  const table = FACTION_STRENGTH[variant];
  let best: T | undefined;
  let bestV = -Infinity;
  for (const f of available) {
    const v = table[f] ?? 6;
    if (v > bestV) {
      bestV = v;
      best = f;
    }
  }
  return best;
}


type BoardSynergy = Partial<Record<FinalCondition | RoundScoringTrigger, number>>;

/** 终局项直接计分；轮次项每张按 0.5 折算，避免六张轮次板淹没种族基础强度。 */
const FACTION_BOARD_SYNERGY: Partial<Record<FactionId, BoardSynergy>> = {
  terrans: { gaia: 1.8, 'build-mine-gaia': 0.7 },
  itars: { gaia: 1.6, 'build-mine-gaia': 0.7, research: 0.25 },
  gleens: { gaia: 2.2, 'planet-type': 0.8, 'build-mine-gaia': 0.8, 'build-mine-new-planet-type': 0.25 },
  'space-giants': { gaia: 1.2, 'planet-type': 0.6, 'build-mine-gaia': 0.6, 'terraform-step': 0.6 },
  geodens: { 'planet-type': 2, sector: 0.8, 'deep-space': 0.5, 'build-mine-new-planet-type': 0.6, 'build-mine-new-sector': 0.35 },
  darkanians: { 'planet-type': 2.2, sector: 0.8, 'deep-space': 0.8, 'build-mine-new-planet-type': 0.6, 'build-mine-new-sector': 0.4 },
  lantids: { 'planet-type': -2, gaia: -2 },
  xenos: { structure: 1.2, 'structure-fed': 0.8, sector: 0.4, 'build-mine': 0.45, 'build-mine-new-sector': 0.25 },
  ambas: { structure: 0.8, 'structure-fed': 1.2, satellite: 0.7, 'terraform-step': 0.7, 'form-federation': 0.55 },
  ivits: { structure: 0.5, 'structure-fed': 0.8, satellite: 2, 'form-federation': 0.65 },
  moweyds: { 'structure-fed': 1.4, satellite: 0.5, 'pi-academy-distance': 1, 'form-federation': 0.65, 'upgrade-pi-academy': 0.45 },
  bescods: { research: 0.65 },
  tinkeroids: { research: 0.75, 'build-lab': 0.35 },
  firaks: { research: 0.5, 'pi-academy-distance': 1, 'upgrade-ts': 0.25, 'build-lab': 0.45, 'upgrade-pi-academy': 0.3 },
  'hadsch-hallas': { 'upgrade-ts': 0.35 },
};

/** 当前板块对某族的适配分；未知/中立项为 0。 */
export function factionBoardFit(preview: GameState, faction: FactionId): number {
  const synergy = FACTION_BOARD_SYNERGY[faction] ?? {};
  let fit = 0;
  for (const id of preview.board.finalScoring) {
    const condition = FINAL_SCORING[id]?.condition;
    if (condition !== undefined) fit += synergy[condition] ?? 0;
  }
  for (const id of preview.board.roundScoring) {
    const trigger = ROUND_SCORING[id]?.trigger.on;
    if (trigger !== undefined) fit += (synergy[trigger] ?? 0) * 0.5;
  }
  return fit;
}

/** draft 选族：基础强度 + 本局轮次/终局板块适配；同分保持强度表顺序。 */
export function pickFactionForBoard<T extends FactionId>(
  available: readonly T[],
  preview: GameState,
): T | undefined {
  const variant: Variant = preview.config.lostFleet ? 'lostFleet' : 'base';
  const table = FACTION_STRENGTH[variant];
  let best: T | undefined;
  let bestV = -Infinity;
  for (const faction of available) {
    const value = (table[faction] ?? 6) + factionBoardFit(preview, faction);
    if (value > bestV) {
      bestV = value;
      best = faction;
    }
  }
  return best;
}
