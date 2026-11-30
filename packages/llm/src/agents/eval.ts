import { createEvalPlugin } from '../heuristic2/index.js';
import type { Cfg, DeepPartial } from '../heuristic2/cfg.js';

export const EVAL_OVERRIDES: DeepPartial<Cfg> = {
  selfSearch: { enabled: false },
  lookahead: {
    enabled: true,
    openingPlan: true,
    alpha: 0,
    resourceUpgradeMult: 1,
    pruneIvitsSpaceStations: false,
    pruneFiraksPlanetaryInstitute: false,
    topK: {
      mine: 8,
      upgrade: 6,
      research: 5,
      federation: 5,
      board: 4,
      special: 4,
      ship: 5,
      gaia: 3,
      explore: 3,
      pass: 1,
      free: 3,
      misc: 3,
      setup: 5,
    },
  },
  setup: { xenosThirdMineMinDistance: 4 },
  mine: { base: 10, techChainLossMult: 0.5 },
  explore: { valuePerRoundLeft: 3 },
  federation: { base: 16, thirdBonus: 10, adjacentPenalty: 10, targetCount: 4, completionOption: 6, tokenOutletMult: 0.25 },
  tech: { advPremium: 14, unlockMult: 0.6 },
  research: {
    milestoneVp: 6,
    levelCommit: 3,
    rangePerStep: 6,
    synergy: { final: 0.75, round: 0.5, booster: 0.75, faction: 0.75, advanced: 0.75 },
  },
  upgrade: { tsBonus: 8, ac2QicOutletMult: 1 },
  boardAction: { oreMineUnlockMult: 0.5 },
  leaf: { exactRound6Resources: true, fedGroup2Mult: 0, fedGroup3Mult: 0 },
  pass: { tempoPenaltyPerRound: 1.5 },
  phase: { late: { expansionMult: 1 } },
  resources: { spendPower: 1.8 },
  final: { weight: 1, actionWeight: 0.5 },
};

export default createEvalPlugin({
  meta: {
    name: 'eval',
    version: '1.0.0',
    description: '纯估价：单步真实结算 + 局面估值，无自我深搜；统一资源主干 + 少量特殊行动族配置',
    author: 'gaia-project',
  },
  overrides: EVAL_OVERRIDES,
  tuneEnvVar: 'GAIA_TUNE_EVAL',
});
