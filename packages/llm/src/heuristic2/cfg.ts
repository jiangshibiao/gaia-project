/**
 * heuristic2 估价配置：一切权重集中在 BASE_CFG，版本/变体/种族差异全部用
 * DeepPartial overrides 深合并表达（参照 BrassBirmingham heuristic-core 的
 * CFG + overrides 模式）。每个叶子参数尽量注明来源（BGG 攻略帖量化结论或
 * bench 实验），调参只动这里。
 *
 * 变体（加不加 Lost Fleet）显式区分：LF_DELTA 在 lostFleet=true 时深合并到
 * BASE_CFG 之上——扩展改变资源/扩张/终局的相对价值（如行星类型升值、
 * Terrans 类盖亚垄断打法贬值），种族强度差异见 factions.ts 的
 * FACTION_STRENGTH（同样按变体分表）。
 */

/** 规则集变体：base = 基础 14 族无扩展；lostFleet = 含失落舰队扩展。 */
export type Variant = 'base' | 'lostFleet';

/** 对局阶段：R1-2 建经济、R3-4 扩张转化、R5-6 VP 冲刺（社区共识节奏）。 */
export type Phase = 'early' | 'mid' | 'late';

export interface Cfg {
  /**
   * 资源→VP 等值。社区量化帖（BGG thread/2122654 修正版，credit=1 基准）：
   * ore=knowledge=3、QIC=4、power token=2、充能 1pw=0.75、1 改造步≈4。
   */
  resources: {
    vp: number;
    ore: number;
    /** 早期不可兑换矿石的稀缺系数（默认 0；按下一级建筑缺口计算，不改变基础单价）。 */
    oreScarcity: number;
    credits: number;
    /** 前三轮信用过剩折价的起算库存（默认 6）。 */
    creditGlutThreshold: number;
    /** 超出阈值信用的边际折价（默认 0；获得、花费与库存共用，不改基础单价）。 */
    creditGlutDiscount: number;
    knowledge: number;
    qic: number;
    powerToken: number;
    chargePower: number;
    gaiaformer: number;
    /** III 区 pw 即战力（比充能中的 pw 略贵）。 */
    spendPower: number;
  };
  /** 分阶段权重：收入的贴现、库存资源贬值、leech 意愿、扩张价值。 */
  phase: Record<
    Phase,
    {
      /** 收入 NPV 倍率（R3 是收入投入盈亏平衡点，之后收入权重衰减）。 */
      incomeMult: number;
      /** 库存资源价值倍率（末轮资源只能折价换 VP）。 */
      stockMult: number;
      /** 充能（leech 接受与送对手充能）价值倍率：R1-4 雪球期 >1，R6 <1。 */
      chargeMult: number;
      /** QIC 获得、花费与库存共用的阶段倍率（默认 1，前期 Q≈矿的消融位）。 */
      qicMult: number;
      /** 扩张类进程（新星球类型/新扇区/殖民计数）价值倍率。 */
      expansionMult: number;
      /** 联邦凑组拉力倍率：前期强（先立簇再扩张），后期弱。 */
      clusterMult: number;
    }
  >;
  research: {
    /** terraform 折扣按未来 N 步回本估算。 */
    terraFutureSteps: number;
    /** nav 每格射程价值（扩张可达性）。 */
    rangePerStep: number;
    /** 非射程导航等级对后续射程的前置折现（默认 1；0 = 只计实际射程等级）。 */
    navNonRangeMult: number;
    /** 研究升级的新旧收入差估值倍率（默认 1；不改库存、叶估值或资源单价）。 */
    incomeMult: number;
    /** 已登叛乱号时，人工智能轨向 3Q 拿板门槛推进的净出口价值倍率（默认 0）。 */
    intTechChainMult: number;
    /** 直接智能轨研究实际解锁的新 QIC 飞船行动净收益倍率（默认 0）。 */
    shipQicUnlockMult: number;
    /** Lost Planet ≈ 免费矿 + 独立类型 + 卫星 + 殖民计数。 */
    lostPlanet: number;
    /** Navigation L5 的 Lost Planet 按实际落点计 1 电联邦价值的倍率（默认 0，消融位）。 */
    lostPlanetShapeMult: number;
    /** Gaia 轨降低后续盖亚计划魔力成本的估值倍率（默认 0，消融位）。 */
    gaiaCostDiscountMult: number;
    /** Baltaks 自带 Gaia L1 时，L2 为后续盖亚机/QIC 供给的期权值（默认 0）。 */
    startingGaiaOption: number;
    /** LF 巴尔塔克改造单元的逐轮 QIC 收入与可支付的两次研究。 */
    baltaksMachineIncome: boolean;
    /** 终局每轨 L3/L4/L5 各 +4vp。 */
    milestoneVp: number;
    /** L2–L4 每级的连续爬轨奖励（默认 0，纯估价规划消融位）。 */
    levelCommit: number;
    /** L4 前具体高级片按轨道进度折算的预期收益倍率（默认 0）。 */
    advancedApproachMult: number;
    /** R1–R3 到达 L4 的额外目标奖励（默认 0，消融位）。 */
    earlyL4Bonus: number;
    /** 轨道局面适配权重：终局、轮次、推进片、种族、高级片。 */
    synergy: {
      final: number;
      round: number;
      booster: number;
      faction: number;
      advanced: number;
    };
  };
  mine: {
    /** 扩张基底（殖民计数/终局 structure 进程/未来联邦功率）。 */
    base: number;
    /** 少量种族的特殊建矿权重覆盖（默认空表，不改变统一资源价格）。 */
    factionBase: Readonly<Record<string, number>>;
    /** 已有实验室/学院后，前两轮不足 5 矿时按铺矿完成度回切（默认 0）。 */
    spreadPlanBonus: number;
    /** LF 原行星建矿 +6vp。 */
    protoVp: number;
    /** 新星球类型（planetType 终局 + 片进程）。 */
    newPlanetType: number;
    /** 新扇区（sector 终局进程）。 */
    newSector: number;
    /** 收回留置 gaiaformer。 */
    gaiaformerRecover: number;
    /** asteroid 报废 gaiaformer 的净折价。 */
    asteroidPenalty: number;
    /** 凑满 7 电联邦组的总价（凸形：(pv/7)²×本值）——组越接近 7 电拉力越强。 */
    clusterPv: number;
    /** 非相邻落点对近似组电力扣除真实桥接成本的比例（0=旧口径；1=全扣，保留独立新组底价）。 */
    bridgeCostRate: number;
    /** 已无可用建筑组时，下一枚独立联邦种子矿的固定奖励（默认 0）。 */
    clusterFlat: number;
    /** 成长空间：目标格 2 格内每个可殖民空星球的价值（避免钻进无法扩大的死胡同簇）。 */
    growthRoom: number;
    /** 建矿导致现有 TS→lab/PI 链失去支付能力时的损失倍率（默认 0）。 */
    techChainLossMult: number;
    /** 科技链机会成本最多使用到该轮；0 = 全程，默认仅 R1。 */
    techChainLossMaxRound: number;
    /** 新矿前后真实联邦形状的最少卫星需求改善（默认 0，消融位）。 */
    federationReadiness: number;
    /** 新矿若后续升 TS，邻接折扣 3 信用的预期倍率（默认 0；与直接蹭电分开）。 */
    tsDiscountMult: number;
    /** leech 吸附：2 格内每个对手建筑的充能期望（×chargeMult，对手建造时送我充能）。 */
    leechPull: number;
    /** 按对手玩家而不是建筑数累计充能机会（默认 false）。 */
    leechPerPlayer: boolean;
    /** leechPerPlayer 启用时按最高建筑计算实际净充能；false 仅每个对手计一次（默认 false）。 */
    leechPerPlayerNet: boolean;
    /** BGA 人类建矿排序的约束残差（默认 0，实验项；不含旧联邦邻接与对手电力）。 */
    humanResidual: {
      unfedNearPv: number;
      nearestDistance: number;
      gaia: number;
    };
  };
  upgrade: {
    /** 联邦功率增量的组电力权重（同 mine.clusterPv：升级提升组 pv 密度）。 */
    pvGain: number;
    /** 只计升级前后的组电力价值增量，不把既有整组价值重复记给行动（默认 false）。 */
    pvGainDelta: boolean;
    /** 升级重复触发对手充能邀约的成本倍率（默认 0，消融位）。 */
    chargeOfferMult: number;
    /** 升级后真实联邦形状的卫星需求改善（默认 0，消融位）。 */
    federationReadiness: number;
    /** 首联邦前远离主分量的升级位置，每颗额外卫星的延后成本（默认 0）。 */
    firstFederationFocus: number;
    /** PI 种族能力解锁估值。 */
    piUnlock: number;
    /** Itars PI 的 Gaia 换科技链额外估值（默认 0）。 */
    itarsPiBonus: number;
    /** Itars 当前盖亚存量换科技的实际入口估值倍率（默认 0，消融位）。 */
    itarsGaiaTechMult: number;
    /** 已有实验室科技后、前三轮再升 PI 的条件奖励（默认 0，避免为早 PI 牺牲首科技）。 */
    postLabPiBonus: number;
    /** TS 后资源可继续升实验室/PI 时，最佳后续行动静态分的折算（默认 0）。 */
    followUpMult: number;
    /** 后续估值最多使用到该轮；0 = 全程。 */
    followUpMaxRound: number;
    /** 后续主行动前结算一次轮首收入（默认 false，保留同回合近似）。 */
    followUpNextRound: boolean;
    /** 只评价各 TS 候选相对最佳后续链的差异，不给全部 TS 统一加值。 */
    followUpRelative: boolean;
    /** 实验室的高电力发展折算（普通族 lab 不能直接升 PI；此处是价值近似，不表示升级链）。 */
    labPiMult: number;
    /** 至少第 5 座可升级矿仍无 TS 时，每多一座给首 TS 的追赶估值（默认 0）。 */
    firstTsCatchUp: number;
    /** 前三轮已有升级但尚无开局外普通矿时，继续升 TS/实验室的未扩张成本（默认 0）。 */
    beforeExpansionPenalty: number;
    /** 相对同类升级最佳位置的可殖民邻域差值倍率（默认 0；不统一抬高升级分）。 */
    locationRoomMult: number;
    /** TS 是经济骨干（信用收入+依附充能磁石），收入轨之外的固定溢价。 */
    tsBonus: number;
    /** 第二座学院的惩罚（6o+6c 极贵且 AC2 无收入，通常不如升 TS/PI）。 */
    secondAcademyPenalty: number;
    /** 被替换建筑收入损失的倍率（默认 0=旧近似；1=真实净收入消融）。 */
    replacedIncomeMult: number;
    /** 学院的通用建设溢价（默认 0，人类发展节奏校准的消融位）。 */
    academyBonus: number;
    /** AC1 实际知识收入增量的倍率（默认 1，不改变统一知识单价或其他建筑）。 */
    ac1IncomeMult: number;
    /** AC2 额外 1Q 新解锁的真实 QIC/飞船行动价值倍率（默认 0，消融位）。 */
    ac2QicOutletMult: number;
    /** LF 末轮首座学院在同一建设和科技选择下可领取一次个人行动。 */
    finalAcademyAction: boolean;
  };
  federation: {
    /** 联邦基底（L5/高级板门票 + 零和挤压；3 联邦是获胜底线，能组就组）。 */
    base: number;
    /** structureFed 终局进程 / hex。 */
    perHex: number;
    /** 普通联邦合入第三及以后分量的机会成本（默认 0；Ivits/Gleens 私有联邦豁免）。 */
    componentCost: number;
    /** 卫星成本（弃 power token）/ 个。 */
    satelliteCost: number;
    /** satellite 终局进程 / 个。 */
    satelliteProgress: number;
    /** 第 targetCount 个联邦的额外奖励（社区共识：3 联邦是获胜底线）。 */
    thirdBonus: number;
    /** 目标联邦数（整体策略目标：联邦数朝 ≥3 推进）。 */
    targetCount: number;
    /** 联邦缺口期的簇拉力加成：簇拉力 ×(1 + max(0, target−1−held) × 本值)。 */
    deficitClusterBoost: number;
    /** R1 早联邦奖励，R2/R3 线性衰减，R4 归零（默认 0，消融位）。 */
    earlyBonus: number;
    /** 已入联邦格邻格（新联邦禁入区）的选址惩罚（默认 0，消融位）。 */
    adjacentPenalty: number;
    /** 首个联邦及其前置选址的额外奖励（默认 0，消融位）。 */
    firstBonus: number;
    /** 首个普通联邦每颗卫星的额外成本（区别于全程统一卫星成本）。 */
    firstSatelliteCost: number;
    /** 有至少 3 电后备分量时，首联邦超过该卫星数不进入前瞻（0=不限制；不改引擎规则）。 */
    firstSatelliteCap: number;
    /** 两个未满门槛分量的合流价值倍率；默认保留轻罚，非负值改为按合流后分量估值。 */
    pairMergeMult: number;
    /** 三分量、至多四卫星的未来联邦形状价值倍率（默认 0，消融位）。 */
    tripleShapeMult: number;
    /** fed4/fed5 的资源对新解锁升级相对已有主行动的增益倍率（默认 0）。 */
    tokenOutletMult: number;
    /** fed4 的两矿在前四轮新解锁建矿相对已有主行动的增益倍率（默认 0）。 */
    mineTokenOutletMult: number;
    /** fed6 的两知识在前四轮新解锁研究相对已有主行动的增益倍率（默认 0）。 */
    knowledgeTokenOutletMult: number;
    /** fed3/fedlf8 对后续联邦魔力豆储备的稀缺估值倍率（默认 0；Ivits 豁免）。 */
    powerTokenReserveMult: number;
    /** 可完成联邦形状与已持联邦的期权价值（默认 0，消融位）。 */
    completionOption: number;
    /** Ivits 空间站在行动评分中的电力权重（默认 0：旧近似；1：实际 1 电）。 */
    spaceStationPvMult: number;
    /** 未满 7 电时，建矿/升级对真实单组或一两卫星双组分量的改善（默认 0，消融位）。 */
    bridgeReadiness: number;
    /** 仍缺电力时，建筑对至多四卫星的远期双组形状改善（默认 0，消融位）。 */
    futureShapeReadiness: number;
    /** 已有≤4卫星真实形状但资源不足时，每颗缺口的叶估值惩罚（默认 0）。 */
    reserveWeight: number;
    /** 限定深度联邦行动链的权重（默认 0；只看下一次扩张及随后组联邦）。 */
    planWeight: number;
    /** 根行动之后最多再规划的扩张次数；组联邦本身不占扩张额度。 */
    planExpansions: number;
  };
  boardAction: {
    buildMine: number;
    gainTechTile: number;
    /** 即时资源按库存上限计价；默认 false 保留名义发展估值（上限版实测联邦下降）。 */
    capResourceGains: boolean;
    /** 获得资源后，下一轮新合法建设行动的期权价值折算；默认 0。 */
    futureUnlockMult: number;
    /** 仅 power3 补矿后新合法升级的期权折算；不建矿、不研究，默认 0。 */
    oreUpgradeUnlockMult: number;
    /** 前三轮 power3 新建矿相对当前最佳主行动的净收益折算；仅当前无矿可建，默认 0。 */
    oreMineUnlockMult: number;
    /** power4 后只能 Pass 时，power3 新发展相对 Pass 的净收益折算；默认 0。 */
    strandedOreMult: number;
    /** 前三轮资源行动前后，建设与研究组合覆盖增量的折算；默认 0。 */
    bundleCoverageMult: number;
    /** 获得资源后，下一轮新合法研究行动的期权价值折算；默认 0。 */
    researchUnlockMult: number;
    /** 轮首知识收入后才新解锁的研究期权折算；不与即时解锁重复计值，默认 0。 */
    incomeResearchMult: number;
    /** 轮首矿石/信用收入后才新解锁的升级期权折算；不与即时出口重复，默认 0。 */
    incomeUpgradeMult: number;
    /** 低额魔力行动让下轮确定收入跨过 7pw 的研究链落空的成本倍率（默认 0）。 */
    powerSavingMult: number;
    /** 占格机会成本 / 轮（后期格更紧）。 */
    slotCostPerRound: number;
  };
  ship: {
    freeUpgradeLab: number;
    freeUpgradeTs: number;
    /** 飞船免费升级的联邦组电力价值倍率（历史近似 0.5；1=与普通升级一致）。 */
    freeUpgradeFederationMult: number;
    buildMine: number;
    buildMineAsteroid: number;
    gaiaImmediate: number;
    range: number;
    /** Booster5/Gleens 加程普通建矿的扩张基底（默认 2，不影响探索/盖亚/ship-range3）。 */
    specialMineBase: number;
    gainTechTile: number;
    /** Twilight 免费实验室、完整科技响应后接 AC1 的增量估值倍率（默认 0）。 */
    academyFollowUpMult: number;
    /** 烧脑后新解锁飞船行动的估值权重；默认 0 关闭。 */
    burnUnlockMult: number;
  };
  explore: {
    /** 解锁价值（每剩余轮）——Rebellion/Twilight 行动格+舰载板+第 7 槽。 */
    valuePerRoundLeft: number;
    /** nevlas/itars/taklons 的族属额外费用。 */
    factionPenalty: number;
    /** 首船前期优先（×roundsLeft/5；第 2 艘减半、第 3 艘 1/4）——早上船早解锁行动格。 */
    earlyShipBonus: number;
    /** vp 低于登船费时 VP 收益的加权（1 + (cost−vp)/cost×本值）——优先攒分登船。 */
    vpDeficitPull: number;
    /** 前三轮低 VP（0–10）登船费的线性折扣上限（默认 0，不改实际费用）。 */
    lowVpCostDiscount: number;
    /** 各船独特解锁价值的额外溢价（默认 0；全量溢价实测过早上船拖分）。 */
    shipSpecificMult: number;
    /** 探船后当前可兑现的真实船上行动价值倍率（默认 0，消融位）。 */
    actionUnlockMult: number;
  };
  pass: {
    /** 首个 pass 的先手价值（下轮首动）。 */
    firstPassBonus: number;
    /** 还负担得起主行动就 pass 的 tempo 惩罚（×剩余轮数）。 */
    tempoPenaltyPerRound: number;
    /** 第 6 轮裸 pass（无新助推器）惩罚。 */
    lastRoundNaked: number;
    /** 当前仍有合法研究行动时的额外 Pass 惩罚（默认 0）。 */
    researchAvailablePenalty: number;
  };
  charge: {
    /** leech 接受的 vp 成本率（accept = amount×chargePower×chargeMult − vpCost×rate）。 */
    vpCostRate: number;
    /** LF 末轮按终局资源分及立即可花魔力估价付分充能。 */
    finalRoundResourceCost: boolean;
    /** 已 Pass 且下轮收入能独自充满时，保留付费邀约的 VP。 */
    passedIncomeCharge: boolean;
    /** LF 轮初两种顺序先比较实充步数，再比较立刻可花的魔力。 */
    preferReadyIncome: boolean;
    /** 地球人结束盖亚阶段前，领取仍能放进库存的资源。 */
    collectTerransGaiaIncome: boolean;
    /** Tinkering 充能片是否共用 leech 的阶段倍率（默认 false）。 */
    tinkeringPhaseMult: boolean;
    /** 收入顺序结算后，最佳后续主行动静态分的折算（默认 0，真实魔力门槛消融位）。 */
    incomeOrderMainMult: number;
    /** 后续主行动是否再真实结算一次并比较局面值（默认 false，仅用静态分）。 */
    incomeOrderRealMain: boolean;
  };
  gaiaProject: {
    base: number;
    firstGaia: number;
    /** 移入 Gaia 区 power 的机会成本率。 */
    powerCostRate: number;
    lastRoundPenalty: number;
  };
  setup: {
    base: number;
    perTerraformStep: number;
    /** 2 格内有对手建筑（未来依附充能）。 */
    nearOpponent: number;
    /** 己方聚拢（联邦潜力）。 */
    cluster: number;
    /** Xenos 第三矿只避开过近落点；0=不限制，其他族与其他起始矿不变。 */
    xenosThirdMineMinDistance: number;
    /** 开局落点结算后，最佳后续建矿价值的折算（默认 0，消融位）。 */
    futureMineMult: number;
    /** 初始矿的星球类型/扇区/深空等终局边际进程倍率（默认 0，复用普通建矿公式）。 */
    finalProgressMult: number;
    /** 开局落点 1–3 格内飞船的递减可达性（默认 0，参考实现开局先验的消融位）。 */
    shipAccess: number;
    /** 起始布局按可派穿梭机数量估算登船的平均补程费。 */
    fleetRangeCost: boolean;
    /** 附近两个最佳可殖民目标的真实卫星连通潜力（默认 0，消融位）。 */
    regionCluster: number;
    deepSpace: number;
  };
  /** 科技片相关溢价。 */
  tech: {
    /** 高级片稀缺溢价（人类基准 12-16 VP/片，破同分并列）。 */
    advPremium: number;
    /** R1-3 资源型高级片（QIC+钱/3矿/3知）的抢板节奏溢价。 */
    earlyResourceActionBonus: number;
    /** 特殊行动当前轮仍可使用时的价值倍率；默认 0 保留旧口径，1 计入本轮。 */
    currentRoundActionMult: number;
    /** tech9 充能特殊行动的估值倍率（默认 1；不改其他特殊行动或资源单价）。 */
    tech9ActionMult: number;
    /** 标准科技片持续收入的估值倍率（默认 1；一次性片、其他收入与资源单价不变）。 */
    incomeMult: number;
    /** 前三轮收入片经一次轮首收入带来的新建设/普通联邦出口净差倍率（默认 0）。 */
    incomeOutletMult: number;
    /** R1–R3 每次拿标准片的额外目标分（不含高级片）。 */
    earlyTileBonus: number;
    /** R1–R3 每次实际拿高级片的额外目标分，不含爬轨等前置。 */
    earlyAdvancedBonus: number;
    /** R1–R3 高级片资格齐备时，把唯一绿面票烧去 L5 的额外成本。 */
    earlyL5Penalty: number;
    /** 爬到 L4 时解锁本轨高级片的期望折算（还需绿面票与覆盖片）。 */
    unlockMult: number;
    /** 高级片兑现对实验室/学院/飞船拿板出口的依赖；0 = 不区分出口。 */
    outletWeight: number;
    /** 无拿板出口时，高级片机会与 L4 解锁估值的折减强度。 */
    outletDiscount: number;
    /** 首张未覆盖标准片作为高级片覆盖门槛的期权价值。 */
    coverOption: number;
    /** 同一行动取得的标准片也计入爬轨时的高级片覆盖资格（默认 false，消融位）。 */
    acquiredCover: boolean;
    /** tech3 当前联邦形状收益倍率（默认 0：总体 VP 微降且全形状枚举较慢）。 */
    federationPassiveMult: number;
    /** 新建 PI/学院的 tech3 增量最多认可的卫星数；0 = 不限制，默认 2。 */
    sourceFederationMaxSatellites: number;
    /** techlf2 采用导航同口径射程与新增可及星球估值的比例（默认 0：固定 2.5）。 */
    rangePassiveMult: number;
    /** 翻绿面联邦标记的基础机会成本（高级片与 L5 共用）。 */
    flipBase: number;
  };
  /** LF 圣器：前期经济爆豆与后期计分采用不同节奏。 */
  artifact: {
    /** R1-2 一次性资源圣器的 tempo 溢价。 */
    earlyResourceBonus: number;
  };
  /** 回合计分板对齐。 */
  scoring: {
    /** 本轮计分板的统一权重；默认 1。 */
    currentRoundMult: number;
    /** 下一轮计分板的预期兑现（权重折扣——下轮局面未到，兑现不确定）。 */
    nextRoundMult: number;
    /** 推进片 Pass 得分的阶段权重：前期资源优先，后期计分优先。 */
    passBoosterMult: Record<Phase, number>;
    /** 高级片 Pass 的即时收益倍率（默认 0：60 局总体退化；1 用于真实收益消融）。 */
    advancedPassMult: number;
    /** 开局推进片收入 NPV 的估值倍率（默认 1；特殊行动与 Pass 计分不受影响）。 */
    setupIncomeMult: number;
    /** 开局推进片建矿/射程行动的成长估值倍率（不改变资源单价）。 */
    setupSpecialMult: number;
    /** Pass 换片时按当前真实特殊行动估值的比例（默认 0，不影响开局选片）。 */
    passSpecialRealMult: number;
  };
  /** 终局计分（叶估值内）：零和位次期望。 */
  final: {
    weight: number;
    /** 主行动对终局位次的边际贡献（与叶估值刻意保留少量重叠）。 */
    actionWeight: number;
    /** PI/学院升级对 pi-academy-distance 终局距离差值的倍率（默认 0）。 */
    distanceProgressMult: number;
  };
  /** 局面叶估值（lookahead 终端）。 */
  leaf: {
    /** 联邦标记的未来重结算价值（vp 已入账，只计资源面期望）。 */
    federationValue: number;
    /** 持有科技片/高级片的折算（相对 action 评分里的全额）。 */
    techTileMult: number;
    advTileMult: number;
    /** 已结算一次性科技片在叶估值中的额外折算；收益已在库存/VP 中。 */
    onceTechMult: number;
    /** 地图矿的扩张价值（相对 mine.base；深搜叶估值专用）。 */
    mineMult: number;
    /** 保留 TS 的经济骨干价值（相对 upgrade.tsBonus）。 */
    tsMult: number;
    /** R1–R5 盖亚碗 token 下轮回收后的估值倍率；R6 不回收，不应用该倍率。 */
    gaiaRecoveryMult: number;
    /** Terrans PI 盖亚剩余魔力回到 II 区所省一步的估值倍率（默认 0，消融位）。 */
    terransGaiaRecoveryMult: number;

    /** 局面收入 NPV 的独立倍率（默认 0.5，与行动分中的收入估值保留部分重叠）。 */
    incomeMult: number;
    /** 下一次收入按实际库存上限计值的比例（默认 0；仅叶估值，不改行动分）。 */
    incomeCapMult: number;
    /** 第六轮资源是否直接复用引擎终局转换（默认 false，保留旧近似）。 */
    exactRound6Resources: boolean;
    /** 终盘估价中静态行动分的辅助倍率。null 使用常规叶估值。 */
    endgameActionWeight: number | null;
    endgameFromRound: 5 | 6;
    /** 末轮按实际知识库存分配研究等级，计入与船格共用的 QIC。 */
    endgameResearchBudget: boolean;
    /** 收官估值中后续可执行联邦/研究/船格的折算系数（默认 0.7）。 */
    endgameFutureMult: number;
    /** 收官估值中循环魔豆不足、但可用余矿 o-t 补足卫星费的联邦净收益权重（扣除缺豆矿成本），默认 0。 */
    endgameOreSatelliteMult: number;
    /** 收官预算计入尚未使用的学院和科技片资源行动。 */
    endgamePrivateActions: boolean;
    /** LF 末轮决定 Pass 时比较可领七分科技片的实际结算分。 */
    endgamePassPointTile: boolean;
    /** LF 末轮矿用尽时，检查升贸易站后再建矿的实际结算分。 */
    endgamePassMineSupply: boolean;
    /** LF 末轮 Pass 前按实付费用检查能否补豆取得圣器。 */
    endgamePassArtifact: boolean;
    /** 已登叛乱号但不足 3Q 时的标准科技净期权倍率（默认 0，不重复当前合法行动）。 */
    shipTechOptionMult: number;
    /** 每轮持续 PI 能力在叶估值中的折算（目前用于 Firaks 降级爬轨）。 */
    piAbilityMult: number;
    /** Firaks 真实降级→再升级循环相对普通主行动的净收益倍率（默认 0，保留旧近似）。 */
    firaksAbilityMult: number;
    /** 蹭电叶估值是否按对手建筑去重，不按己方附近建筑数重复计值。 */
    leechUnique: boolean;
    /** 第 2/3 簇潜力权重（相对第 1 簇）——多簇并行是 3 联邦的几何前提。 */
    fedGroup2Mult: number;
    fedGroup3Mult: number;
    /** 第六轮整段真实终局推演复核（候选首步与原选在相同基线策略下打至终局，精确终分严格更高才改选）。 */
    endgameRollout: {
      enabled: boolean;
      /** 整段终局推演启用的最早轮次（默认 6=仅末轮；5=第五轮起启用）。 */
      minRound: 5 | 6;
      /** 每座位第六轮前几个干净主决策点启用（无 pending/turnHold/进行中筹资）。 */
      maxTurns: number;
      /** 每座位第五轮前几个干净主决策点启用。 */
      r5MaxTurns: number;
      /** 每个决策点除原选外最多验证几个单步候选首步。 */
      maxCandidates: number;
      /** 是否追加纯收官口径的「免费兑换 → 主行动」筹资序列候选（默认 false）。 */
      fundedPrefixes: boolean;
      /** 进行中的多步筹资是否还原为完整序列参与终局推演复核（默认 'none'=直接放行；'round6'=仅第六轮；'all'=R5–R6）。 */
      verifyPayments: 'none' | 'round6' | 'all';
      /** R5 已决定直接 Pass 且仍能支付飞船 VP 计分格时，用真实整局推演比较立即兑现与留 QIC 到 R6（默认 false）。 */
      shipVpBeforePass: boolean;
    };
  };
  /** 自我深搜：只展开我的行动序列，对手可占位或用单步估价引导。 */
  selfSearch: {
    enabled: boolean;
    /** 我的主行动规划步数（每一步之间对手快进）。 */
    depth: number;
    /** 对手模型：pass=恒跳过；guided=真实结算其单步估价首选。 */
    opponentMode: 'pass' | 'guided';
    /** 节点预算（确定性截断）。 */
    nodeBudget: number;
    /** 各层候选帽（我的第 ply 个决策点）。 */
    caps: number[];
    /** 根节点次优值权重（0.8×最优+0.2×次优，brittle plan 对冲）。 */
    secondWeight: number;
    /** 根候选静态行动分权重（1=行动分与深搜叶值并重；0=纯叶值消融）。 */
    rootActionWeight: number;
    /** 后续规划节点的静态行动分权重（默认 0，消融位）。 */
    nodeActionWeight: number;
    /** 仅在不超过该轮的正式主行动启用；0 = 全部决策（原行为）。 */
    maxRound: number;
    /** 限额窗口下是否搜索 setup；only=只搜开局，also=开局与正式行动都搜。 */
    setupMode: 'off' | 'only' | 'also';
  };
  /** 确定性深搜（max^n，非 MCTS；enabled 时覆盖 lookahead 路径）。 */
  search: {
    enabled: boolean;
    /** 原始 ply 数（含对手、confirm-turn 与 pending；4p 到我的下一主行动通常约需 8 ply）。 */
    depth: number;
    /** 节点预算（按节点数而非墙钟，确定性截断）。 */
    nodeBudget: number;
    /** 各层候选帽（离根越远越紧；超出取末位）。 */
    caps: number[];
  };
  /** 小预算根节点 UCB + 引导式随机 rollout（默认关闭）。 */
  mcts: {
    enabled: boolean;
    iterations: number;
    depth: number;
    /** 只在此轮数前启用；0 = 全程。后期可回退纯估价以控制搜索成本。 */
    maxRound: number;
    exploration: number;
    rootCap: number;
    rolloutBranch: number;
    /** rollout 在受限候选中的选择策略；默认 random 保留原行为。 */
    rolloutPolicy: 'random' | 'greedy' | 'lookahead';
    /** 根节点真实前瞻的伪访问次数；0 = 不使用先验。 */
    priorWeight: number;
    /** 根节点最终排序的静态行动分权重；0 = 只按同深度模拟值。 */
    rootStaticWeight: number;
    /** 最优模拟均值未超过保底行动的同口径模拟均值时回退纯估价。 */
    baselineGuard: boolean;
    /** 替换保底行动所需的最小模拟优势；0=原 baselineGuard 口径。 */
    baselineMargin: number;
    /** rollout 对手：guided=按 rolloutPolicy 引导；pass=占位快速推进。 */
    opponentMode: 'guided' | 'pass';
    federationWeight: number;
    techWeight: number;
    advancedWeight: number;
  };
  lookahead: {
    enabled: boolean;
    /** R1–R2 动态开局计划与费用保留（默认关闭；不是固定建筑日程）。 */
    openingPlan: boolean;
    /** 仅在含组联邦计分（score4）时启用动态开局计划（默认关闭）。 */
    openingPlanFederationScoring: boolean;
    /** 在动态计划中追加整轮建筑链的组合覆盖率（默认关闭）。 */
    openingPlanEconomy: boolean;
    /** 允许选择扩矿计划（默认 true；关闭只移除计划加成，不限制正常扩矿）。 */
    openingPlanMineSpread: boolean;
    /** 静态行动分权重（相对叶估值；纯单步模型消融用）。 */
    actionWeight: number;
    /** 同时含标准科技片与免费研究的升级根静态分权重（默认 1，其他行动不变）。 */
    techResearchActionWeight: number;
    /** 主行动实际增加的总建筑电力，按剩余轮数折减（默认 0，扩张节奏消融位）。 */
    actionPvTempo: number;
    /** 次动分权重（首动分 + alpha × max(0, 次动分)）。 */
    alpha: number;
    /** 主行动产生的拿科技板 pending 也真实 apply 一次；advancedOnly 时只算高级片。 */
    realFollowUp: boolean;
    /** 免费矿 pending 结算到实际落点后再取叶估值，不重复计算其静态分（默认 false）。 */
    freeMineFollowUp: boolean;
    /** 仅 TS→实验室链使用真实后续局面估值，不展开通用搜索（默认 false）。 */
    upgradeChain: boolean;
    /** 仅 R1 建矿后仍可支付的实验室使用真实后续终态，不展开其他行动（默认 false）。 */
    mineLabChain: boolean;
    /** 首矿后当前合法的第二座普通矿的静态分权重；比较真实两步叶值，默认 0。 */
    mineFollowUpMult: number;
    /** 探索后新船当前合法科研/免费升级的静态分权重；比较真实两步叶值，默认 0。 */
    exploreDevelopmentMult: number;
    /** 实验室与 TS 的第二次真实升级静态分权重；比较两种执行顺序，默认 0。 */
    upgradeOrderMult: number;
    /** 研究板资源行动后新解锁升级的静态分权重；比较真实两段叶值，默认 0。 */
    resourceUpgradeMult: number;
    /** 船上资源行动（ship-2c1q）后新解锁升级/叛乱号买片的静态分权重；比较真实两段叶值，默认 0。 */
    shipGainFollowUpMult: number;
    /** R5–R6 收官分支中资源行动后新解锁建矿/升级的静态分权重；终态用 closingValue 计价，默认 0。 */
    closingResourceChainMult: number;
    /** power7 后新解锁普通联邦的静态分权重；比较真实两段叶值，默认 0。 */
    resourceFederationMult: number;
    /** 前三轮 power1/5 后新解锁研究的静态分权重；比较真实两段叶值，默认 0。 */
    resourceResearchMult: number;
    /** 前三轮 power3 后新解锁普通矿的静态分权重；替换 oreMineUnlock 近似，默认 0。 */
    resourceMineMult: number;
    /** 可负担后续建矿时负兑换的静态下限；null = 使用真实负价。 */
    freeConversionFloor: number | null;
    /** 4pw→QIC 后实际拿叛乱号标准科技的短链估值倍率；默认关闭。 */
    qicTechBridge: {
      mult: number;
      /** 只在前几轮使用；0 = 全程。 */
      maxRound: number;
    };
    /** 前中期无双重计价的轮末推进：冻结对手版面，滚动己方剩余主行动至 Pass 并预结下轮收入。 */
    roundRollout: {
      enabled: boolean;
      minRound: number;
      maxRound: number;
      /** 参与轮末推进比较的根候选数（含原前瞻首选）。 */
      rootCap: number;
      /** 根行动之后最多再模拟几个己方主行动。 */
      depth: number;
      /** rollout 内每步用静态分预筛的分支数。 */
      branch: number;
      /** 超过原首选轮末估值多少才改选。 */
      margin: number;
      /** 相对原前瞻值最多允许损失的分数（安全护栏）。 */
      maxLoss: number;
      /** R5–R6 收官轮相对原前瞻值最多允许损失的分数（避免单手即 Pass 的 closingValue 筛掉铺垫行动）。 */
      closingMaxLoss: number;
      /** 去重轮首估值中未来收入 NPV 的倍率。 */
      incomeMult: number;
      /** 去重轮首估值中当前库存的倍率。 */
      stockMult: number;
      /** 去重轮首估值中已探索飞船的倍率。 */
      shipMult: number;
      /** 根候选除静态前 rootCap 外，是否为每个缺席行动域补入该域最优候选（仍受 maxLoss 约束）。 */
      diverseRoots: boolean;
      /** 去重轮首估值中每个矿点的结构资产倍率（×mine.base×min(1, roundsLeft/3)），默认 0。 */
      mineAssetMult: number;
      /** 去重轮首估值中轨道 L2–L4 进度承诺的倍率（×research.levelCommit×max(0, min(lvl,4)-1)），默认 0。 */
      researchCommitMult: number;
    };
    /** 负分兑换只在其后恰好解锁的主行动中比较，不为已合法行动倾倒资源。 */
    resourceBridge: {
      enabled: boolean;
      maxLoss: number;
      freeCap: number;
      mainCap: number;
      /** 同一种负收益免费兑换最多连续结算几次；1 = 原单步桥接。 */
      maxConversions: number;
      /** 只在此轮数前启用；0 = 全程。 */
      maxRound: number;
      /** 后续行动范围：全部主行动、建设/升级/组联邦，或仅学院升级。 */
      scope: 'all' | 'development' | 'academy';
      /** enabled=false 时，仅允许本族 PI 兑换桥接新建设行动（实验开关）。 */
      factionPiOnly: boolean;
      /** 只为当前已解锁高级片的新拿板出口兑换，不用于其他主行动。 */
      advancedOnly: boolean;
      /** 只用 ore→power token 解锁此前无法支付的联邦，不开放其他兑换/主行动。 */
      federationOnly: boolean;
    };
    /** 候选叶估值权重（相对行动分 1.0；>1 会稀释行动分，Brass 教训 2.0 失败）。 */
    leafWeight: number;
    /** 升级域额外保留每种目标建筑的首选，避免大量拿板组合挤掉 PI/学院（默认关闭）。 */
    preserveUpgradeTargets: boolean;
    /** 同一升级落点、目标建筑和轨道的最大载荷数；0 = 不限制，不增加域总 topK。 */
    upgradePayloadCap: number;
    /** 大量近似同分的 Ivits 空间站落点是否参与 topK；关闭后全部进入同一层前瞻。 */
    pruneIvitsSpaceStations: boolean;
    /** Navigation L5 的 Lost Planet 落点是否参与 topK；关闭后全部进入同一层前瞻。 */
    pruneLostPlanetChoices: boolean;
    /** Firaks 的 PI 是否参与升级域 topK；关闭后仅保留本族 PI，不放宽其他升级。 */
    pruneFiraksPlanetaryInstitute: boolean;
    /** 前四轮组联邦前，比较能减少该标记所需卫星的建设。 */
    buildBeforeFederation: boolean;
    /** R2–R4 准备 Pass 时，检查烧豆支付公共资源格能否解锁建设。 */
    burnForConstruction: boolean;
    /** R1–R4 比较兑换后可支付、且拿板升轨会立即补回兑换成本的升级。 */
    fundReimbursedUpgrade: boolean;
    /** Geodens 建成研究所后仍可支付第一种异星矿时，评估当前行动会否失去该机会。 */
    geodensInstituteMine: boolean;
    /** Firaks 已有实验室时，保留可立即降级升轨的研究所建设与付款。 */
    firaksInstituteDowngrade: boolean;
    /** 允许 Firaks 通过连续的免费兑换付清研究所和所需的贸易站。 */
    firaksInstituteExchanges: boolean;
    /** LF 兰提达前五轮保留一枚可升级的矿。 */
    preserveLantidsMine: boolean;
    /** 伊维茨先放站省下建矿补程，或在 Pass 前使用免费站位。 */
    ivitsStationBeforeMineOrPass: boolean;
    /** 下轮收入将超过知识上限时，在 Pass 前购买一次研究。 */
    researchBeforeOverflow: boolean;
    /** 原定 Pass 时领取本轮未用的学院或科技行动奖励。 */
    collectBeforePass: boolean;
    /** 支付魔豆、登船、四充或研究升至三级前，按实际魔力碗结算决定是否先换钱。 */
    cashRecoverablePower: boolean;
    /** 确定 Pass 后按新推进片收入把会溢出的矿兑换为钱。 */
    sellOverflowOreBeforeIncome: boolean;
    /** 准备跳过或检视圣器时，考虑收入足以返还六豆的魔力圣器。 */
    powerIncomeArtifact: boolean;
    /** 普通族前两枚起始矿的联合叶估值倍率；默认 0，忽略对手占位且不启用通用深搜。 */
    setupPairFollowUp: number;
    /** 每行动域进入仿真的候选数（Brass 经验：K 过大反而更差）。 */
    topK: {
      mine: number;
      upgrade: number;
      research: number;
      federation: number;
      board: number;
      special: number;
      ship: number;
      gaia: number;
      explore: number;
      pass: number;
      free: number;
      misc: number;
      setup: number;
    };
  };
}

export const BASE_CFG: Cfg = {
  resources: {
    vp: 1,
    ore: 2.5,
    oreScarcity: 0,
    credits: 1,
    creditGlutThreshold: 6,
    creditGlutDiscount: 0,
    knowledge: 2.5,
    qic: 4,
    powerToken: 2,
    chargePower: 0.75,
    gaiaformer: 4,
    spendPower: 0.6,
  },
  phase: {
    // R1-2：经济雪球期——收入全额、库存全额、leech 几乎无脑收（社区：R1-4 全收）。
    // 早期 clusterMult >1 会过度聚簇伤扩张（2p 实测 −5 分），保持 1。
    early: { incomeMult: 1, stockMult: 1, chargeMult: 1.4, qicMult: 1, expansionMult: 1, clusterMult: 1 },
    mid: { incomeMult: 0.7, stockMult: 0.8, chargeMult: 1.1, qicMult: 1, expansionMult: 0.9, clusterMult: 1 },
    late: { incomeMult: 0.6, stockMult: 0.35, chargeMult: 0.7, qicMult: 1, expansionMult: 0.7, clusterMult: 0.7 },
  },
  research: {
    // 从当前决策往后的改造回本预算；201–220 实测全程 2.85 步/座位，3/4 档小批均未改善。
    terraFutureSteps: 5,
    // nav 每格射程≈解锁 2-3 颗可及星球（每颗净值 ~2-3）：nav2 近乎必冲。
    rangePerStep: 6,
    navNonRangeMult: 1,
    incomeMult: 1,
    intTechChainMult: 0,
    shipQicUnlockMult: 0,
    lostPlanet: 10,
    lostPlanetShapeMult: 0,
    gaiaCostDiscountMult: 0,
    startingGaiaOption: 0,
    baltaksMachineIncome: false,
    milestoneVp: 4,
    levelCommit: 0,
    advancedApproachMult: 0,
    earlyL4Bonus: 0,
    synergy: { final: 0.5, round: 0.5, booster: 0.5, faction: 0.5, advanced: 0.5 },
  },
  mine: {
    // 扩张是盖亚的命脉：矿的长期回报 = 收入+联邦进程+leech+计分板，远超建造成本。
    base: 9,
    factionBase: {},
    spreadPlanBonus: 0,
    protoVp: 6,
    newPlanetType: 2,
    newSector: 1.5,
    gaiaformerRecover: 2.5,
    asteroidPenalty: 3.5,
    clusterPv: 40,
    bridgeCostRate: 0,
    clusterFlat: 0,
    growthRoom: 1,
    federationReadiness: 0,
    tsDiscountMult: 0,
    techChainLossMult: 0,
    techChainLossMaxRound: 1,
    leechPull: 1.2,
    leechPerPlayer: false,
    leechPerPlayerNet: false,
    humanResidual: { unfedNearPv: 0, nearestDistance: 0, gaia: 0 },
  },
  upgrade: {
    pvGain: 40,
    pvGainDelta: false,
    chargeOfferMult: 0,
    federationReadiness: 0,
    firstFederationFocus: 0,
    piUnlock: 10,
    itarsPiBonus: 0,
    itarsGaiaTechMult: 0,
    postLabPiBonus: 0,
    followUpMult: 0,
    followUpMaxRound: 0,
    followUpNextRound: false,
    followUpRelative: false,
    labPiMult: 0.5,
    firstTsCatchUp: 0,
    beforeExpansionPenalty: 0,
    locationRoomMult: 0,
    tsBonus: 5,
    secondAcademyPenalty: 8,
    replacedIncomeMult: 0,
    academyBonus: 0,
    ac1IncomeMult: 1,
    ac2QicOutletMult: 0,
    finalAcademyAction: false,
  },
  federation: {
    base: 10,
    perHex: 0.4,
    componentCost: 0,
    // 卫星 = 永久丢弃 token + 失去后续充能容量；1.5 会枚举出 8-13 卫星的畸形联邦。
    satelliteCost: 4,
    satelliteProgress: 0.3,
    thirdBonus: 6,
    targetCount: 3,
    // 调大未提升联邦数且拖分（−2 分：簇拉力增强同样伤扩张，同 clusterMult>1
    // 结论）——默认中性，留作 GAIA_TUNE_V2 消融位。
    deficitClusterBoost: 0,
    earlyBonus: 0,
    adjacentPenalty: 0,
    firstBonus: 0,
    firstSatelliteCost: 0,
    firstSatelliteCap: 0,
    pairMergeMult: -0.5,
    tripleShapeMult: 0,
    tokenOutletMult: 0,
    mineTokenOutletMult: 0,
    knowledgeTokenOutletMult: 0,
    powerTokenReserveMult: 0,
    completionOption: 0,
    spaceStationPvMult: 0,
    bridgeReadiness: 0,
    futureShapeReadiness: 0,
    reserveWeight: 0,
    planWeight: 0,
    planExpansions: 1,
  },
  boardAction: {
    buildMine: 7,
    gainTechTile: 6,
    capResourceGains: false,
    futureUnlockMult: 0,
    oreUpgradeUnlockMult: 0,
    oreMineUnlockMult: 0,
    strandedOreMult: 0,
    bundleCoverageMult: 0,
    researchUnlockMult: 0,
    incomeResearchMult: 0,
    incomeUpgradeMult: 0,
    powerSavingMult: 0,
    slotCostPerRound: 0.1,
  },
  ship: {
    freeUpgradeLab: 9,
    freeUpgradeTs: 7,
    freeUpgradeFederationMult: 0.5,
    buildMine: 7,
    buildMineAsteroid: 6,
    gaiaImmediate: 4,
    range: 2,
    specialMineBase: 2,
    gainTechTile: 6,
    academyFollowUpMult: 0,
    burnUnlockMult: 0,
  },
  explore: {
    valuePerRoundLeft: 1.4,
    factionPenalty: 1,
    earlyShipBonus: 0, // 基础变体无飞船，LF_DELTA 里开启
    vpDeficitPull: 0,
    lowVpCostDiscount: 0,
    shipSpecificMult: 0,
    actionUnlockMult: 0,
  },
  pass: {
    firstPassBonus: 1.5,
    tempoPenaltyPerRound: 0.8,
    lastRoundNaked: 3,
    researchAvailablePenalty: 0,
  },
  charge: {
    vpCostRate: 1,
    finalRoundResourceCost: false,
    passedIncomeCharge: false,
    preferReadyIncome: false,
    collectTerransGaiaIncome: false,
    tinkeringPhaseMult: false,
    incomeOrderMainMult: 0,
    incomeOrderRealMain: false,
  },
  gaiaProject: {
    // 盖亚计划 = 免费矿（transdim）+ 新类型 + 盖亚星计分进程，价值远高于 3。
    base: 10,
    firstGaia: 1,
    powerCostRate: 0.2,
    lastRoundPenalty: 50,
  },
  setup: {
    base: 12,
    perTerraformStep: 2.5,
    nearOpponent: 2,
    cluster: 6,
    xenosThirdMineMinDistance: 0,
    futureMineMult: 0,
    finalProgressMult: 0,
    shipAccess: 0,
    fleetRangeCost: false,
    regionCluster: 0,
    deepSpace: 0.5,
  },
  tech: {
    advPremium: 8,
    earlyResourceActionBonus: 4,
    currentRoundActionMult: 0,
    tech9ActionMult: 1,
    incomeMult: 1,
    incomeOutletMult: 0,
    earlyTileBonus: 0,
    earlyAdvancedBonus: 0,
    earlyL5Penalty: 0,
    unlockMult: 0.35,
    outletWeight: 0,
    outletDiscount: 0,
    coverOption: 1.5,
    acquiredCover: false,
    federationPassiveMult: 0,
    sourceFederationMaxSatellites: 2,
    rangePassiveMult: 0,
    flipBase: 3,
  },
  artifact: {
    earlyResourceBonus: 3,
  },
  scoring: {
    currentRoundMult: 1,
    nextRoundMult: 0.5,
    passBoosterMult: { early: 0.55, mid: 0.8, late: 1.2 },
    advancedPassMult: 0,
    setupIncomeMult: 1,
    setupSpecialMult: 1,
    passSpecialRealMult: 0,
  },
  final: {
    weight: 0.6,
    actionWeight: 0.35,
    distanceProgressMult: 0,
  },
  leaf: {
    federationValue: 2,
    techTileMult: 0.5,
    advTileMult: 0.5,
    onceTechMult: 1,
    mineMult: 0.5,
    tsMult: 1,
    gaiaRecoveryMult: 0.5,
    terransGaiaRecoveryMult: 0,
    incomeMult: 0.5,
    incomeCapMult: 0,
    exactRound6Resources: false,
    endgameActionWeight: null,
    endgameFromRound: 6,
    endgameResearchBudget: false,
    endgameFutureMult: 0.7,
    endgameOreSatelliteMult: 0,
    endgamePrivateActions: false,
    endgamePassPointTile: false,
    endgamePassMineSupply: false,
    endgamePassArtifact: false,
    piAbilityMult: 0.7,
    shipTechOptionMult: 0,
    firaksAbilityMult: 0,
    leechUnique: false,
    // 多簇并行潜力（联邦 ≥3 的几何前提）：满权与减半档均无稳定收益；
    // 快速 eval 关闭第 2/3 簇额外权重，60 种子配对后 VP 与科技改善、联邦不变。
    fedGroup2Mult: 0.35,
    fedGroup3Mult: 0.2,
    endgameRollout: { enabled: false, minRound: 6, maxTurns: 3, r5MaxTurns: 2, maxCandidates: 5, fundedPrefixes: false, verifyPayments: 'none', shipVpBeforePass: false },
  },
  selfSearch: {
    // depth4+6000 为当前平衡点：depth5 紧帽均分更高但最高均值下降（深度抬
    // 下限压上限——根帽收紧丢天花板）且耗时 ~2.5×；depth5+大预算单局 >50min
    // 不可行，不采用。
    enabled: true,
    depth: 4,
    opponentMode: 'pass',
    nodeBudget: 6000,
    caps: [10, 8, 6, 4, 3],
    secondWeight: 0.2,
    rootActionWeight: 1,
    nodeActionWeight: 0,
    maxRound: 0,
    setupMode: 'also',
  },
  search: {
    enabled: false,
    depth: 4,
    nodeBudget: 1500,
    caps: [8, 5, 3, 2, 2, 2],
  },
  mcts: {
    enabled: false,
    iterations: 64,
    depth: 5,
    maxRound: 0,
    exploration: 1.4,
    rootCap: 12,
    rolloutBranch: 2,
    rolloutPolicy: 'random',
    priorWeight: 0,
    rootStaticWeight: 0.25,
    baselineGuard: false,
    baselineMargin: 0,
    opponentMode: 'guided',
    federationWeight: 8,
    techWeight: 1,
    advancedWeight: 8,
  },
  lookahead: {
    enabled: true,
    openingPlan: false,
    openingPlanFederationScoring: false,
    openingPlanEconomy: false,
    openingPlanMineSpread: true,
    actionWeight: 1,
    techResearchActionWeight: 1,
    actionPvTempo: 0,
    alpha: 0.5,
    realFollowUp: false,
    freeMineFollowUp: false,
    upgradeChain: false,
    mineLabChain: false,
    mineFollowUpMult: 0,
    exploreDevelopmentMult: 0,
    upgradeOrderMult: 0,
    resourceUpgradeMult: 0,
    shipGainFollowUpMult: 0,
    closingResourceChainMult: 0,
    resourceFederationMult: 0,
    resourceResearchMult: 0,
    resourceMineMult: 0,
    freeConversionFloor: -0.1,
    qicTechBridge: { mult: 0, maxRound: 3 },
    roundRollout: { enabled: false, minRound: 2, maxRound: 4, rootCap: 4, depth: 2, branch: 3, margin: 2, maxLoss: 8, closingMaxLoss: 8, incomeMult: 0.85, stockMult: 0.6, shipMult: 0.4, diverseRoots: false, mineAssetMult: 0, researchCommitMult: 0 },
    resourceBridge: { enabled: false, maxLoss: 8, freeCap: 4, mainCap: 4, maxConversions: 1, maxRound: 0, scope: 'all', factionPiOnly: false, advancedOnly: false, federationOnly: false },
    leafWeight: 1.2,
    preserveUpgradeTargets: false,
    upgradePayloadCap: 0,
    pruneIvitsSpaceStations: true,
    pruneLostPlanetChoices: true,
    pruneFiraksPlanetaryInstitute: true,
    buildBeforeFederation: false,
    burnForConstruction: false,
    fundReimbursedUpgrade: false,
    geodensInstituteMine: false,
    firaksInstituteDowngrade: false,
    firaksInstituteExchanges: false,
    preserveLantidsMine: false,
    ivitsStationBeforeMineOrPass: false,
    researchBeforeOverflow: false,
    collectBeforePass: false,
    cashRecoverablePower: false,
    sellOverflowOreBeforeIncome: false,
    powerIncomeArtifact: false,
    setupPairFollowUp: 0,
    topK: {
      mine: 5,
      upgrade: 4,
      research: 3,
      federation: 2,
      board: 2,
      special: 2,
      ship: 2,
      gaia: 1,
      explore: 1,
      pass: 1,
      free: 2,
      misc: 2,
      setup: 5,
    },
  },
};

/**
 * Lost Fleet 变体增量（lostFleet=true 时深合并到 BASE_CFG 之上）。
 * 依据 LF 策略帖（BGG thread/3533221 等）：行星类型整体升值（更多类型+更多
 * 计分手段）；小行星/原行星是优质扩张目标；探船解锁的 Rebellion/Twilight
 * 行动格是必抢资源；盖亚形成类垄断打法贬值（在 factions.ts 按族处理）。
 */
export const LF_DELTA: DeepPartial<Cfg> = {
  mine: {
    newPlanetType: 3, // LF 行星类型计分手段变多，类型进程升值
    newSector: 2,
  },
  explore: {
    valuePerRoundLeft: 2, // 船载 QIC 行动+科技片+金联邦牌回本更快
    // earlyShipBonus 4 / vpDeficitPull 0.8 档实测 −2.2 分且未改变上船时点
    // （本就 R1-2 占多数）——默认中性，留作 GAIA_TUNE_V2 消融位。
    earlyShipBonus: 0,
    vpDeficitPull: 0,
    shipSpecificMult: 0,
  },
  scoring: {
    nextRoundMult: 0.8, // LF 轮均分更高，计分板对齐更值钱
  },
};

// ---------------------------------------------------------------------------
// DeepPartial + 深合并
// ---------------------------------------------------------------------------

export type DeepPartial<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly unknown[]
    ? T
    : T extends object
      ? { [K in keyof T]?: DeepPartial<T[K]> }
      : T;

/** 深合并：src 的叶子覆盖 dst（undefined 不覆盖）。返回新对象，不改入参。 */
export function mergeCfg<T>(dst: T, src: DeepPartial<NoInfer<T>> | undefined): T {
  if (src === undefined) return dst;
  if (typeof dst !== 'object' || dst === null || Array.isArray(dst)) {
    return (src as T | undefined) ?? dst;
  }
  const out: Record<string, unknown> = { ...(dst as Record<string, unknown>) };
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    if (v === undefined) continue;
    const cur = out[k];
    if (typeof cur === 'object' && cur !== null && !Array.isArray(cur) && typeof v === 'object') {
      out[k] = mergeCfg(cur, v as DeepPartial<typeof cur>);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

/** 由 GameState 判定规则集变体（显式来源：开局 config）。 */
export function variantOf(state: { config: { lostFleet: boolean } }): Variant {
  return state.config.lostFleet ? 'lostFleet' : 'base';
}

/** 阶段划分：R1-2 early / R3-4 mid / R5-6 late（setup 轮 round=1 归 early）。 */
export function phaseOf(round: number): Phase {
  if (round <= 2) return 'early';
  if (round <= 4) return 'mid';
  return 'late';
}

/** 按变体合成有效 cfg（插件 overrides 在其后再合）。 */
export function cfgForVariant(variant: Variant, overrides?: DeepPartial<Cfg>): Cfg {
  let cfg = BASE_CFG;
  if (variant === 'lostFleet') cfg = mergeCfg(cfg, LF_DELTA);
  if (overrides !== undefined) cfg = mergeCfg(cfg, overrides);
  return cfg;
}
