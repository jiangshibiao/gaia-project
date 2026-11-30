/**
 * 估价上下文：一次决策所需的派生信息（变体/阶段/合并后 cfg/族 hook），
 * 按 (GameState, seat) 缓存（WeakMap）——同一局面重复评分零成本。
 *
 * cfg 合并链：BASE_CFG →（lostFleet 时）LF_DELTA → 插件 overrides → 族 cfg 增量。
 * 配置对象不可变，按 overrides 引用与族复用；带 overrides 的 ctx 本身仍不缓存。
 */
import type { GameState, PlayerIndex, PlayerState } from '@gaia/engine';
import {
  cfgForVariant,
  mergeCfg,
  phaseOf,
  type Cfg,
  type DeepPartial,
  type Phase,
  type Variant,
} from './cfg.js';
import { factionHooks, type FactionHooks } from './factions.js';

export interface EvalCtx {
  state: GameState;
  seat: PlayerIndex;
  me: PlayerState;
  /** 合并后的有效 cfg（变体 + 插件 overrides + 族增量）。 */
  cfg: Cfg;
  variant: Variant;
  phase: Phase;
  /** 剩余收入结算次数（第 2-6 轮轮首结算；setup/第 1 轮 → 5 次全额）。 */
  roundsLeft: number;
  hooks: FactionHooks;
}

const CACHE = new WeakMap<GameState, Map<PlayerIndex, EvalCtx>>();
const VARIANT_CFG_CACHE = new WeakMap<object, Map<Variant, Cfg>>();
const FACTION_CFG_CACHE = new WeakMap<Cfg, Map<string, Cfg>>();

function cachedVariantCfg(variant: Variant, overrides?: DeepPartial<Cfg>): Cfg {
  if (overrides === undefined) return cfgForVariant(variant);
  let byVariant = VARIANT_CFG_CACHE.get(overrides);
  if (byVariant === undefined) {
    byVariant = new Map();
    VARIANT_CFG_CACHE.set(overrides, byVariant);
  }
  const hit = byVariant.get(variant);
  if (hit !== undefined) return hit;
  const cfg = cfgForVariant(variant, overrides);
  byVariant.set(variant, cfg);
  return cfg;
}

function cachedFactionCfg(base: Cfg, faction: string, delta?: DeepPartial<Cfg>): Cfg {
  if (delta === undefined) return base;
  let byFaction = FACTION_CFG_CACHE.get(base);
  if (byFaction === undefined) {
    byFaction = new Map();
    FACTION_CFG_CACHE.set(base, byFaction);
  }
  const hit = byFaction.get(faction);
  if (hit !== undefined) return hit;
  const cfg = mergeCfg(base, delta);
  byFaction.set(faction, cfg);
  return cfg;
}

/** 剩余收入结算次数（与 v1 口径一致：round=1 → 5，round=6 → 0）。 */
export function roundsLeftOf(state: GameState): number {
  return Math.max(0, 6 - Math.max(1, state.round));
}

/** 构造（或取缓存的）估价上下文。 */
export function evalCtx(
  state: GameState,
  seat: PlayerIndex,
  overrides?: DeepPartial<Cfg>,
): EvalCtx {
  let bySeat: Map<PlayerIndex, EvalCtx> | undefined;
  if (overrides === undefined) {
    bySeat = CACHE.get(state);
    if (bySeat === undefined) {
      bySeat = new Map();
      CACHE.set(state, bySeat);
    }
    const hit = bySeat.get(seat);
    if (hit !== undefined) return hit;
  }
  const me = state.players[seat];
  if (me === undefined) throw new Error(`evalCtx: 非法座位 ${seat}`);
  const variant = state.config.lostFleet ? 'lostFleet' : 'base';
  const hooks = factionHooks(me.faction);
  const cfg = cachedFactionCfg(cachedVariantCfg(variant, overrides), me.faction, hooks.cfg?.(variant));
  const ctx: EvalCtx = {
    state,
    seat,
    me,
    cfg,
    variant,
    phase: phaseOf(state.round),
    roundsLeft: roundsLeftOf(state),
    hooks,
  };
  bySeat?.set(seat, ctx);
  return ctx;
}
