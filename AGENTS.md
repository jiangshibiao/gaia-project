# AGENTS.md — 盖亚计划数字实现（agent 工作指南）

本文件是给后续 agent 的项目上下文与关键约束。修改本文件所述的任何约定时，请同步更新它。
**详细实验过程、数据与负结果统一记录到 `docs/ai-evaluation-log.md`，不要在本文件追加实验流水账。**

## 项目概览

桌游 **Gaia Project（盖亚计划）+ The Lost Fleet（失落舰队扩展）** 的本地化数字实现。
参照 `../BrassBirmingham` 的 monorepo 结构：

- `packages/engine`（`@gaia/engine`）：零依赖纯 TS 规则引擎。
- `packages/protocol`（`@gaia/protocol`）：ws 消息类型（带版本号）+ `actorOf` + `filterStateFor`（仅剥 `rngState`，盖亚无隐藏信息）。
- `packages/server`（`@gaia/server`）：权威 WebSocket 服务器（房间码/token/重连/SQLite 重放恢复/AI 座位/draft 选族）；快照带全量行动日志（`GameSession.actionLog` 与 actions 表同步）。玩家端 AI 固定显式传 `spec: 'builtin:eval'`（昵称 `AI-n · 估价`，不受服务器 LLM key 影响）；自选种族（friendly）含 AI 时由 `RoomConfig.aiFactionOrder` 决定人机顺序（先人后 AI 随机 / 先人后玩家代 AI 选（`DraftState.assigner` 代 `currentActor` 落子）/ 先 AI 随机后人选 / 顺位轮流，`DraftState.pickSequence` 独立于对局 `turnOrder`）。
- `packages/web`（`@gaia/web`）：React + Vite 客户端，SVG 棋盘，原版美术素材。
- `packages/llm`（`@gaia/llm`）：AI 层——AgentPlugin 插件契约 + registry + 启发式 v1/v2 + LLM 决策链 + bench。

常用命令：

```bash
npm install
npm run fetch-assets -w @gaia/web  # 素材缺失时先跑（见下「素材与版权」）
npm run dev -w @gaia/server   # ws :8430, SQLite packages/server/gaia.db
npm run dev -w @gaia/web      # vite :5175（局域网加 -- --host 0.0.0.0）
# 局域网生产部署（单端口：静态 dist + /ws 同端口；独立于 agent 会话常驻）：
npm run build -w @gaia/web    # 产出 packages/web/dist（含游戏素材 ~107MB）
cd packages/server && PORT=8430 DB_PATH=./gaia.db WEB_DIST=../web/dist \
  nohup npx vite-node src/main.ts > /tmp/gaia-deploy.log 2>&1 & disown
# 访问 http://<局域网IP>:8430（代码改动需重新 build 并重启该进程）
# 全仓检查。下面的配置让各包依次使用一个测试 worker。
npm run typecheck && VITEST_MIN_FORKS=1 VITEST_MAX_FORKS=1 VITEST_MIN_THREADS=1 VITEST_MAX_THREADS=1 npm test
# AI bench 见下方「AI（heuristic2）」节
# 注入一局中期对局供人工检查（打印房码/token/localStorage 一行）：
npx vite-node reference/harness/seed-midgame.ts <轮数>
```

**Git**：仓库已对接 GitHub `jiangshibiao/gaia-project`（main）。**游戏素材不进 git**
（版权属出版方，`.gitignore` 排除 `packages/web/public/assets/`，仅 `assets/README.md`
法律声明被 track）；缺失时用 `npm run fetch-assets -w @gaia/web` 从
Etchelon/boardgamers viewer/uiqoo/Feuerland/BGG 等公开来源重建（约 300 文件，
自动裁边/去白边/写扇区校准）。**没有用户明确指令不 commit/push。**

## 关键工程约定（不可破坏）

- **源码即产物**：各包 `exports: { ".": "./src/index.ts" }`，无构建步骤；vite-node/vitest/vite 直接吃 TS。NodeNext 下相对导入**必须写 `.js` 后缀**。消费方只许从包根导入（engine 有 public-api 测试守护）。裸 `tsc` 的 `.js` 产物不得进 `packages/*/src`（陈旧 .js 会让 vitest 优先加载导致解析失败）。
- **引擎纯函数 + 种子确定性**：`newGame(config)` 同 config 逐字节一致；`applyAction` 经 `cloneState`（`src/clone.ts`，JSON 树 schema 深拷贝，替代 `structuredClone`）克隆后原地改；**给 `GameState`/`PlayerState`/`BoardState`/`PendingDecision` 新增嵌套可变对象/数组字段时必须同步 `clone.ts`**（`test/clone.test.ts` 守护键等价与深层隔离；`hex.federations` 会被原地 `.push`，严禁共享空数组）；地图键集合在 setup 建图后恒定，`map.ts` 的 `mapKeys(map)`/`mapNeighbors(map, hex)` 按 map 对象 `WeakMap` 缓存（**调用方不得原地修改返回数组**；`hexesWithinTwo` 不缓存）；全图枚举建矿/盖亚/探索时复用预计算的 `rangeOf`/`rangeSources`（`computeMineTargetWithContext`）；`score.ts` 的 `countUnits`/`finalCount` 与 `values.ts` 的 `techOutletReadiness` 走 `mapKeys` 零中间数组循环；多玩家/多终局板计数用 `finalCounts(state, conditions)` **单次扫图批量算出**（扇区用每图缓存的 32 位掩码 + `popcount`，仅缓存 setup 恒定的扇区位号），`cashOutVp`/`finalExpectation`/`finalRankExpectation` 共用；**不缓存可变殖民状态**（测试与消费方会原地手术改 `state.map[hex]`，且无 overrides 时 `evalCtx(state, seat)` 会复用同一 `ctx`，`WeakMap<EvalCtx>` 缓存会读到陈旧值）；信用上限为 **`MAX_CREDITS = 30`**（双 token 轨，矿/知为 15）；随机一律 `createRng(seed)`（mulberry32），引擎内禁止 `Date.now`/`Math.random`；`stableStringify` 做重放与合法性校验（行动 = 枚举集成员比对——**枚举与 apply 必须一致**，replay 会暴露分歧）。
- **行动模型**：原子行动 + pending 队列。主行动消耗回合；免费行动不消耗；pending（charge 队首/其他 kind 的 .player）> setupQueue[0] > currentPlayerIdx（`actorOf` 统一裁决，server/web 共用）。
- **撤销（undo）**：`session.undo(seat)` 截断落库到**该座位最近一条行动**（含其后全部行动）并重放重建——是"单行动"而非"整回合"；web 顶栏【撤销】只在回合进行中可用（无 confirm-turn），故一键效果 = 撤掉整个未完成回合（主行动+后续免费行动都在尾段一并删）。尾段含其他**真人**座位非响应行动则拒（AI 行动、任意座位的 charge/decline-charge 响应可一并回退）。web 端 `store.undo()`；快照 seq 回归时 store 同步裁剪行动日志。**代客多回合回退须逐座位交替逐条 undo**（每次只删一条；跨真人回合直接调 undo 会被尾段校验拒）。
- **行动确认流**：选择末步选完即直接提交（`GameScreen.tryDirectSubmit`）。**例外**：点类别按钮/能力格进入选择时，若带目标载荷的主行动仅剩 1 个合法候选，**不静默直发**，而是进入单候选待确认态（ActionBar 显示目标与【确认执行】【取消】+ 地图高亮目标格，点高亮格或确认才提交）。后悔一律用顶栏操作组末尾并排的【撤销】【完成】按钮（地图下方浮条已删；[完成]=提交 confirm-turn 放闸）。ActionBar 只剩 pending 决策（charge/income-order/tech 选择等）与等待提示；turnhold-banner 与 confirm-bar 均已删除。**直点交互**：地图飞船直点=探索该船（`onMapShipClick`，普通候选优先于射程加成特殊行动）；选择流中地图点船=回答 ship 字段（gleens +2 等 hex 问题下自动 hex=null→ship 一次点完）；PI 热区有专属能力的族直发该能力（`onSpecialTile` 预填，无专属能力族退回特殊行动菜单）；ac2 八角/bescods 八边形/探索板八角（gleens-range 等）/科技片高级片八角（tech9/advtech*）/助推片八角（booster4/5）全部 `onSpecialTile` 直发；研究板行动格/联邦片供应区/船上金框片/版图建筑拖拽/地图 hex（建筑→升级、空地→建矿）直点。行动红框（`actionFlash.ts`）由服务器回播日志驱动（全员可见），~5s。
- **严格 TS**：strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes。改 types.ts 只追加不改语义。
- **任何服务器拒绝必须有可见反馈**（error-toast）。
- **任何 pending 决策类型必须有交互入口**：GameScreen effect 对 gain-tech-tile/free-mine/tinkering/itars-gaia 自动开选择流。新增 pending 类型时**必须同步接选择流**，否则玩家必然卡死。
- **选择流字段清单必须与引擎枚举字段一致**：类别的 fields 漏列引擎枚举里的区分字段会让候选在选择机里塌缩、玩家根本看不到该选项。引擎行动新增载荷字段时，同步检查 `interactions.ts` 对应类别的 fields（有"高级板三件套"字段清单回归测试）。
- **拿板类问题的选项顺序**：高级板问题**置顶**（有高级板候选时先问「高级科技板 / 拿标准板 →」）。**轨道先于翻面**：L5 推进才需翻联邦片——先给全部轨道选项，选到 L5 轨时才出翻面问（单标记自动落定）；普通片+非 L5 轨时翻面问完全不出现。**高级板覆盖基础板的显示**：TechBoosterStrip 里被覆盖的基础板不再单独出现，原位置直接替换为高级板（acquisitions 去重，物理覆盖关系）。**联邦片按"同 id 第几枚"匹配实例**：同 id 两枚的翻面状态可能不同（PlayerMat `fedInstance`，勿回退成按 id find）。

## 规则数据来源与准确性

- 官方规则书文本：`reference/gaia-base-rules.txt`、`reference/lost-fleet-rules.txt`（本地，gitignored）。
- 精确数据交叉验证（MIT 许可）：`reference/gaia-engine`（gaia-project.io 官方引擎源码，基础游戏）与 `reference/gaia-project`（同系，含 Lost Fleet 实现）。
- LF 文字层缺失的组件数据（深空 16 面、Interspace 构成、新族面板、13 神器、6 Tinkering tiles、飞船行动格分配、金框联邦标记、eco 覆盖板双面）由调研 + BGG/uiqoo/Feuerland 图像实证补全，集中在 `packages/engine/src/data/lostfleet.ts`（改数据只动它）。
- 规则细节备忘：2 人局移除叛乱号（Rebellion）；基础 9 种科技片供应 = `min(t.count, playerCount)`；拿科技板可升哪条轨由开局洗入的 `board.techTilePositions` 决定；ship-terraform-step 免 gaia 费/排除 asteroid 是参考引擎原文行为。**小行星不可地改**：power2/power6/booster4/space-giants-mine/tink1/tink4/techlf1 均以 `excludeAsteroid` 排除小行星（BGA 6,590 桌实证：31,473 次 power6/power2 无一上小行星）；合法殖民路径为普通建矿（报废 1 可用盖亚形成器、免矿费）、日蚀号 6 元格、金框联邦片免费矿（仍耗盖亚形成器）。**Tinkeroids/Moweyds 三步星球**（`setup.ts`）：按规则书 p.7–8 先取场上其他基础族母星，不足 3 个按顺位从洗好的 7 色卫星块行头部取剩余色块补齐。用户可见文案统一用「魔力豆」（不用能量标记/power token）、「利爪脑石」（不用单写脑石）、「跳过时每…+N 分」（不用 Pass 得分）。
- Firaks PI 降级实验室须有可放回地图的贸易站；四座均在地图时，枚举与快速执行均禁用降级。
- **盖亚计划与脑石支付**采用版本化结算。新局 `GameConfig.powerTokenRules='standard'`，盖亚计划按 I→II→III 移普通豆，仍不足时循环中的脑石只算一枚。组联邦/检视圣器最后用到脑石时弃回供应。Gaia 区的脑石不能再次支付或探索。脑石已弃且探索时按参考实现移一枚可用普通豆。数据库和导出记录保留版本，未标记的历史记录用 `recordedGameConfig` 恢复旧顺序和脑石行为，分支与撤销沿用该局版本。
- **参考引擎的 quirk 要对齐而非"修正"**：leech 空碗不邀约、fed1 无绿面、setup 放置不产生邀约、ship-credit 建矿逐项扣费（不收 gaia 费/不得 proto 分/排除 asteroid）。

## 差分对拍（规则正确性的核心保障）

`reference/harness/`（gitignored 本地工具）：参考引擎（vite-node 驱动）与我们的引擎
从**完全相同的局面**（`GameConfig.preset` 指定地图摆放 + 全部板块抽取）出发，逐步
执行等价行动，归一化比对状态。

- `run-diff.ts <fixture>`：主程序（`--max-steps N --continue-on-diff`）。`gen-fixture.ts`：随机对局生成。`hunt-scenario.ts`/`hunt-advtech.ts`：定向狩猎缺口机制。`fed-diff.ts`：联邦形状枚举对拍。`NOTES.md`：合理差异（玩家选择类，用 assumeLegal 覆盖并记 NOTE）。
- 现状：**50 局零分歧**（基础/LF/随机/定向/高级板专项），12 类已知缺口全闭合。修 bug 必配 `packages/engine/test/` 回归测试。
- **有意偏离参考引擎一处**：终轮已 pass 的玩家不再收到充能邀约（规则书虽允许跳过后充能，但终轮魔力无价值、接受=纯亏 VP 必然拒绝）。对拍跑到该场景会分歧，属预期，记 NOTE 跳过。
- **对拍盲区**：行动序列来自参考记录，踩不进"我们多枚举的非法候选"——枚举类校验只能补定向测试。
- ts-node 驱动参考引擎不可用（v5 太旧静默不执行）；一律用仓库根 `npx vite-node`。

## 素材与校准（web 美术）

- 素材在 `packages/web/public/assets/`（个人非商用）。**坐标校准一律写数据文件并配测试**：`sector-calibration.ts`（13 扇区统一 325/352.5/81.25，k0=4）、`ship-calibration.ts`（4 船）、`faction-calibration.ts`（族板模板+override：specialSlot/ac2ActionSlot/threeStepSlots/gleensFedSlot/LF_PHOTO 矿行/moweyds 矿行/resourceTrack 资源轨——按各版型**圆形凹槽中心**标定，token 宽 ≤0.62×格距防压竖线；`layoutResourceTokens` 黄钱×2 先推满 15 再推第二条、白矿、蓝知，**同格多枚横向严格同列居中、纵向微叠缩小，禁止水平 jitter 压分隔线**）、`research-calibration.ts`（研究板，含 QIC_COVER_RECT）、`panel-calibration.ts`（种族飞船面板，含 `PANEL_SPECIAL_*` 八边形槽）、`scoreboard-calibration.ts`（实图计分板）、`placements.ts`（运行时反推扇区摆放——GameState 不存 placement；深空板 11b/18b 图像面序与数据序不一致，`DEEP_IMAGE_FACE_ORDER` 渲染覆盖，引擎数据不动——对拍口径）。
- 图像处理脚本在 `reference/harness/` 与 `.venv`（Pillow/PyMuPDF）。用户自拍素材：`cut-faction-panels.py`（抠 18 块种族飞船面板 → `factions/panels/<id>.png`）、`cut-scoreboard-assets.py`（抠计分板/梯形扩展片/QIC 覆盖板；原照片不入库）。
- 船板图来源：rebellion/eclipse 用 feuerland 官方渲染（2000×621 黑底）；twilight/tfmars 用 Steam TTS 模组（id 3347152196）内嵌官方渲染（3411×1050 黑底）。moweyds 族板图 = BGG 西班牙版开箱照下半块（fetch-assets 走 CROPS 重建）。取图渠道备忘：BGG 图库可绕 Cloudflare（`api.geekdo.com/api/images?objectid=<id>&objecttype=thing&pageid=N` 列表 + `api/images/<imageid>` 单图）；Steam Workshop 文件用 `api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/` 免 key 拿 file_url。
- LF 青/粉两色建筑无图：红/蓝图 + CSS hue-rotate 近似，**青色必须 hue-rotate(-65deg)**（与兰提达纯蓝区分）。AC_blue 原图偏紫红，fetch 时用 PIL HSV 的 H 通道 -16 修正。
- 行动格盖片（action token）：`markers/trim/ActionToken.png`（`ACTION_TOKEN_IMAGE`）；渲染宽 = 印刷八边形外径——研究板 `ACTION_TOKEN_SIZE=0.084`、飞船 twilight 0.082 / tfmars 0.088 / rebellion 0.105 / eclipse 0.115；片上盖片（`.tile-used-token`）对准片上的行动格八边形：科技/高级横片锚点 (35%,44%) 宽 46%，助推竖片锚点 (50%,20%) 宽 64%。
- 地图建筑白边：BoardSvg `<defs>` 的 `#building-outline` filter（feMorphology dilate 1.2 + 白 flood 垫底），hue-rotate 在 image 自身 style.filter（先转色后由父 g 描边）。
- 研究轨玩家 token：圆柱形（`.player-dot` + ::before 顶椭圆 + ::after 柱身，玩家色 `--pc`），宽 `LEVEL_DOT_FRAC=0.28`；**z-index 恒为 5**（玩家 token 永远浮在最上层，LF 经济覆盖板/QIC 覆盖板 z-index 1 不得遮挡；经济覆盖板位置 ECONOMY_OVERLAY_POS=0.778）。
- **地图六角格描边**：小格统一**单描边**（`.hex-edge` #5b9be6 细蓝线，叠星球图之上）；**扇区大板块边界**（19 小格一块）用**琥珀金线**（`.sector-edge` #e0a93e 3px；几何 = 枚举扇区格外边，`sectorOutlineSegments` 导出并配几何测试：19 格扇区边界 30 段）。

## 布局

- **顶栏三段式**：左区 = 盖亚计划标识 + 第 x/6 轮 + 导出对局；中区（与星图水平对齐）= 本轮计分 + 行动按钮组（含情境按钮 + 兑换下拉）；右区 = 先手/轮到/已连接 + 离开房间。
- **左栏两块**：上 = 我的版图 + 正右方竖列【种族飞船面板（LF 实图，上）+ 当回合助推片（下，高 = `--booster-h`）】（仅 LF 局左栏加宽 `--panel-w`；穿梭机叠加未派显示、已派留空）+ 下方科技/高级/联邦/圣器片横条（科技片与研究板同宽 `--rb-tile-w`、联邦片 34px、圣器同高按原图比例 344×265、按获得时间混排）；下 = 对手 TAB 细条（座位色块+行动者指示点）+ 选中对手版图同款组合。2 人局无 TAB。宽屏（>1680px）按 `--ui-k` ≤1.35 放大；**版图/助推器另有全局 0.8× 系数**。
- **中央**：星图（滚轮缩放/拖拽平移/双击复位/自由旋转手柄）+ 底部横条 = 助推器池（左，池随内容定宽）+ 舰队 2×2（右，60% 宽右对齐），两者不得超过中央宽。
- **右栏**：研究轨道整图（科技片错落堆叠；**LF 时 QIC 覆盖板盖住右下 3 绿水晶行动格**，引擎同步禁用）+ `.scoreboard-mid`【左：实图计分板 `ScoreboardBoard` 靠左（LF 下接梯形扩展片 + 第 7 高级板槽）；右：双列顺位面板 `TurnOrderPanel`（本轮/下轮，Pass 后玩家卡移入右列最上空槽，卡内用图标列出矿/钱/知/Q/魔力）】+ **常驻计分表**（正下方，无展开态）；右栏宽 `--rail-r-w` 按 data-lf 分两档。版图下方 `.mat-resources` 用大图标展示矿/钱/知/Q/魔力三区/盖亚机(可用/总数)/星球类型数；顶部资源轨 token 统一全尺寸纵向微叠，16 格圆心按版型逐格实测（`resourceTrack.xs`）；科技片/助推器收益用 `ResourceGainIcons` 纯图标展示（收入带 Hand.png）；地图视角按 `gaia:map-view:<人数>:<种子>` 持久化；Tinkeroids 当轮修补板块覆盖在族板橙色八边形槽（`tinkeringSlot`）并可点击发起，悬停/点 `▦` 浮出 6 块状态。
- **复盘模式**：布局与对局同构（LeftRail 视角座位版图 + 对手 TAB / 星图 / 右研究计分栏）；回放控制条在**星图正上方**；顶栏左区 = 标题+轮次+「此处开始对局」，右区 = 轮到+退出复盘；「视角⇄」轮换第一视角。

## 现行规则/交互口径（已定型，勿翻案）

- **充能 `chargePower` 全局 I→II 优先**（魔力必须 I 区全转完 II 才能 II 转 III；II→III 连跳贪心已被否决）。**蹭能接受计费 = 按实际充入量−1**（chargePower 按实际可移动的步数封顶；普通魔豆从 I 到 II 后，若后续还有充能且 I 区普通豆已清空，同一豆还可从 II 到 III；可充 < 邀约量时按实充计费；ActionBar 与纯估价 AI 共用引擎 passiveChargeQuote，按邀约、VP 上限和每个 token 实际可走的步数报价，引擎邀约量保持 pv 原文以保重放兼容）。ambas 案例此口径下 III 上限是 4（仍有其他 I 区普通豆时，不能把刚进 II 区的豆直接推到 III）。**改口径有重放副作用**：服务器重启重放会按当时口径重算全部历史充能。
- **塔克隆充能**：被动充能先清空 I 区（包括脑石），同区可选先移脑石，建成研究所可在充能前后拿新豆。新局 `taklonsChargeRules='active-choice'` 也允许在主动充能时选择脑石位置（升轨、四充科技板、非首位登船的停靠奖励）。结算有两种分布时产生 `brainstone-charge`，答复后才开放同一行动余下的免费矿、拿板或对手邀约。停靠须先付脑石进盖亚区。ActionBar 展示各方案的三区普通豆和脑石位置。已存配置 `standard` 只有被动择序，缺字段的旧记录使用 `legacy`。收入仍走单独的轮首结算。
- **终轮已 pass 玩家不收充能邀约**：规则书允许跳过后充能，但终轮跳过后魔力无价值、接受=纯亏 VP 必然拒绝，故直接不生成邀约（`makeChargeOffers` 过滤 `passedPlayers && round>=6`；非终轮跳过玩家仍正常收邀约——规则书口径）。**有意偏离参考引擎**（对拍分歧记 NOTE）。**重放兼容**：口径前日志里的 charge/decline-charge 过期响应作 no-op 跳过（三层：engine `apply.ts` + server `session.ts` restore/undo 循环；拒绝响应本无状态变更，跳过状态等价）。
- **收入按来源逐项结算（pending income-order）**：轮初非魔力资源合并结算；魔力豆与充能按来源拆成独立 `IncomePowerStep[]`（如「要塞 +1 豆 / 要塞充能 4 / 助推器 +2 豆 / 助推器充能 4」）。`analyzeIncomeSteps` 按相同效果分组穷举所有领取序列：**全部序列终态魔力分布一致则自动结清**；存在多种终态才置 pending，玩家可逐项点选 `stepIndex` 交错领取（如 +1 豆 → 充能 → +2 豆），或用 `order`（tokens-first / charge-first）一键结清。无 `steps` 的旧日志整批记录与 `settleIncomeSkips` 冲刷保持兼容；`income-order` 到来时无待决仍 no-op 跳过。LF `builtin:eval` 用 `analyzeIncomeSteps.bestFirstStep` 选最优首项（实充最多 → 可花魔力最多）。
- **回合完成闸（turnHold）**：非 pass 主行动及其 pending 全部响应完毕后 `state.turnHold`=行动者——actorOf/枚举只认持闸玩家（免费兑换/烧脑/`confirm-turn`），**下一玩家按钮不亮**；`confirm-turn` 放闸（不推进，闸已在主行动时推进过）。pass 直接推进不设闸。**完成回合只有顶栏操作组末尾【完成】一个入口**（提交 confirm-turn）。**幻影条规避**：GameScreen 检查点 effect 遇 confirm-turn 快照不重置检查点/不重武装撤销条（否则立刻弹出"无变化"第二撤销条）。**重放兼容两个必经点**：`apply.ts settleTurnHoldSkips`（非持闸玩家行动自动放闸）+ server restore/undo 重放循环**仅当 `player !== turnHold` 时**才给免费行动注入库中 player 列为 actor（持闸玩家自己的免费行动绝不注入——actor 字段改变 stableStringify 会破坏合法性比对）。AI 侧：RandomAgent/测试驱动 actingPlayer 补 turnHold；selfsearch `skipTurnHold`；lookahead `stillMyTurn` 认闸。
- **撤销条 = 服务器资格镜像（不依赖内存检查点）**：可见性 = 日志里我最后一个回合内**行动**（主行动/免费行动（烧脑/兑换）/setup——免费行动后未做主要行动也出条；被动充能响应、pass、轮初响应、confirm-turn 不算）存在 + 其后无其他真人非响应行动（与 session.undo 尾段校验一致）+ **最后行动之后尚无我的 confirm-turn**（已完成过的回合刷新后不再弹"回魂条"）+ 未收起；**另加防呆强制显示**：confirm-turn 在我 legalActions 且未收起时必显示（否则对手 pending 窗口期点[完成]会因 confirm-turn 不可用而把唯一完成入口永久藏掉）。**[完成] 仅在 confirm-turn 实际提交后才记 dismissedAt**（按钮在 confirm-turn 不可用时禁用）。检查点只在主行动快照时重置（免费行动不重置，增量 = 整回合累计；回合首动是免费行动时照常建立）。充能不可撤销不弹条；对手真人行动后必消失（server 必拒，显示即误导）。增量显示 `display.describeDelta` 含矿/钱/知/Q/魔 I·II·III/VP。
- **拿板双翻面（researchFlipToken）**：拿高级板（必翻 1 枚绿面联邦标记= `flipToken`）后可升任意轨，升 L5 需再翻第 2 枚（= `researchFlipToken`）；标准板路径升 L5 的翻面仍复用 `flipToken`（重放兼容，旧日志语义不变）。枚举升轨翻面池 = 全部绿面标记按枚扣减拿板用掉的那枚。fold/unfold 规则（upgrade/gain-tech-tile/ship-action/qic 四处同构）：高级板路径 research.flipToken ↔ `researchFlipToken`，标准板路径 ↔ `flipToken`。
- **同座位多连接共存**：resume 不踢同座旧连接（该座位最后一条连接断开才标离线）；web 被动 close 一律自动重连。session-lost 不清 localStorage token（仅 invalid-token 清）。
- **先手洗牌**：`GameConfig.turnOrder`（初始行动顺序，缺省座位序）+ server `drawTurnOrder`（种子派生洗牌，异或常数与抽族流去相关）——random/draft 两模式共用，draft 顺位即对局行动顺序。**座位号 ≠ 顺位下标**：turnOrder 的读取点（setupQueue/advanceSetup/turn.ts 回合推进/draft）混用会错配；涉及 turnOrder 的断言必须补非座位序种子（2p [1,0] 用 seed 2，3p [2,0,1] 用 seed 3）。`firstPlayer = turnOrder[0]`；加一个字段要查它的全部读取点是否都被新语义覆盖。重放兼容：无 turnOrder 的旧局默认座位序不受影响；有 turnOrder 且已过第 1 轮的局迁移时按"首个非 setup 行动者"旋转 config.turnOrder 使其首位 = 实际首动座位。
- **选族视图（宽屏一页三栏 + 二次确认）**：`DraftState.preview` 用占位族 + 同种子 `buildDraftPreview` 重建。`.draft-room` 锁定 `100vh`；`DraftView` 三栏 = **左**：标题与轮到提示 + 按计分板母星顺时针 9 行矩阵（行首母星圆图、族前状态圆点+角色小头像；行动者点击置 `pendingFaction` 金圈，真人/AI 持有按座位色点亮，等待方点击仅 `pinnedFaction` 预览）+ 左下时代计分板（高度顶到矩阵下边界）/ **中**：顶部确认行（【确认选取】【取消】/【开始游戏】）+ 大图预览（`FactionPreviewImg` 独立挂载防闪旧图 + 后台分批预载，`cqw/cqh` 自适应剩余空间）+ 下方左列四船单列等分撑满高度、右列嵌入实图 `ResearchBoard`（附扩展高级板说明）/ **右**：顺位 + `flex:1` 扁宽地图 + 沉底大助推器池（与四船底部对齐）。建房默认：勾上 LF + `friendly` + `ai-random-then-human`。
- **盖片（已用标记）由 specialUsed/roundAbilityUsed 驱动；回合结束清空 = 能力刷新，属正常**。
- **回合顺序**：下轮行动顺序 = 本轮 pass 顺序（不是固定桌序；被动充能/leech 仍按桌序）。
- **setup 跳过与 setup 确认闸**：ivits（无起始矿）、LF 新族（extra 阶段才放）、xenos（第 3 矿）、darkanians（extra 阶段）靠 `settleSetupSkips` 容忍空枚举；`GameSession` 构造（含 restore/undo）必须先 `settleSetupSkips(newGame(config))`。玩家房在 `engineConfigOf` 开启 **`GameConfig.setupTurnHold: true`**（bench/旧局缺省 false 不影响基线与重放）：setup 每步放置/选助推器后置 `turnHold=放置者`，须 `confirm-turn` 才放行下一位（AI 自动补 confirm-turn；人类未点【完成】前后续 AI 锁死）。**两个必经配套点**：`enumerate.ts` 的 `turnHold` 分支必须先于 setup 分支（否则持闸者拿到空枚举死锁）；`settleSetupSkips` 遇 `turnHold !== null` 必须停止跳过（否则 confirm-turn 到来前会把后续 setup 玩家误判为空枚举全部跳过）。setup 全部完成进入第 1 轮时不再置闸。
- **复盘分支（branch_game）**：复盘当前步可「此处开始对局」——record 截断到当前步发 `branch_game`，服务端重放校验后开单人+AI 房间（申请者坐 review.viewSeat，其余座位 AI 托管；开放真人补位未实现）。终局面/空前缀/越界座位分别报 import-invalid/bad-message/invalid-seat。
- **seq 双口径**：服务器 `action_applied.seq` = 行动**落库序号**（= 行动前快照 seq），`snapshot.seq` = 前者 +1。web 端按"检查点以来我的行动"过滤日志时边界必须是 `e.seq >= checkpoint.seq`；dismiss 记录用 `lastMyActionSeq`。**测试模拟 emit 必须遵守真实口径**（action_applied seq = snapshot seq − 1）——填相同 seq 会把这类 bug 全掩盖。
- **等待大厅与 draft 选族阶段落库**：`pre_game_rooms` 表实时保存房间与 draft 快照，建房/加入/开始选族/draft_pick/draft_bid/AI 选族/离开均更新；服务重启时恢复房间并用 `buildDraftPreview` 重建 `preview`（`handleResume` 选族分支同步下发 `preview`），正式开局 `launchSession` 时删除快照转入 `games` 表。seed 大厅可见，可直接刷新恢复。
- **探索飞船候选**：`exploreCandidates` = 普通 explore-ship + 射程加成特殊行动（gleens-range/booster5/ship-range3）的 ship 目标，同船去重；FleetPanel 探索按钮与「探索飞船」类别同口径（`canExploreShip`）。
- **联邦枚举（极小性终口径）**：新局用 `federationRoutes=multi-group`。4 个或更多建筑群都为达标所必需时，可共用卫星求更短路线；不穿过或紧贴未纳入的己方建筑群。原路线同价则保留。伊维茨扩建沿用原连接器，按 `ivitsFederationRules` 处理沿线建筑和卫星费用。新局支付及筹资报价均受每人 25 颗卫星库存限制。旧局显式 `standard` 沿用原路线和费用。≤12 个分量仍遍历子集，非 Ivits 的三分量允许共用卫星或经同一建筑群分叉。超过 12 个分量时，除单组和两组外，按建筑电力枚举刚够门槛的组合。新增路线要算入可途经的全部己方建筑，卫星触及的己方建筑群必须全部纳入。相同费用的路线仍可能只列一种。没有此字段的历史记录用 `legacy` 重放。联邦 pv ≥ 阈值且**极小**；形状违规 ⟺ 存在某分量，去掉后剩余 pv 达标、连通、且卫星**严格更少**（规则书"少 1 星球**且**少 1 卫星"，与参考 `isOutclassedBy` 同）。`enumerateFederationShapes` 除 `WeakMap<GameState>` 外还有 512 项 LRU 拓扑缓存（`federationTopologyKey`）——**新增任何影响形状或电力的状态/规则字段都必须同步加入该键**。web 两步式交互：点卫星格（「最少卫星」快捷键：卫星数最少、并列选卫星邻接未殖民星球最少的方案）→（同卫星集多组星球时再选组合）→ 选联邦片（选项按钮 + 研究板供应区/船上金框片可直接点）。

- **伊维茨扩建联邦**：空间站可与对手卫星同格，邻接自己的联邦时会将站及相连的己方建筑一并登记。既有联邦达到下一个 7 的倍数时可用一次组联邦主行动领取下一枚标记，新增卫星可为零；地形改造五级奖励标记不计入门槛。新局保存 `ivitsFederationRules=minimal-extensions`。扩建的卫星与既有联邦邻接的己方建筑群均须并入，已有己方空间站无需再付一颗卫星。若相同或更少的已殖民星球能用严格更少的卫星领标记，剔除较贵路线。等费用保留不同合法路线。`standard` 保存旧扩建报价，缺字段按 `legacy` 重放。

## 踩过的坑（方法论）

- **随机命中型场景测试的脆弱性**：场景类测试一律**定向构造**（手术改状态），随机命中只用于"必然出现"的宽泛条件。
- 后台起 server/web 等长驻任务必须 `disable_timeout`（600s 默认超时曾杀掉对局中的 server）。中断后必须检查实际子进程和输出目录，不能只凭任务状态等待；遗留实验停止后不得复用非空输出目录。
- 同一台机器上，Agent 启动的后台任务在所有会话和项目间共用上限，最多为物理 CPU 核数的一半，向下取整。本机 15 核，合计上限为 7。跑分、重放、测试与拟合共用额度，按实际并发的 worker、分片和计算线程计数。启动前核对在跑任务，把超出的工作排队，并在停止后确认子进程已退出。核对范围包括其他项目遗留的独立 tmux 测试会话；只按跑分命令名或高 CPU 筛选会漏掉等待输入的测试。
- **截图验证**：chrome headless（`--headless --screenshot --window-size --force-device-scale-factor=2`）+ preview.html（不进生产 bundle）是 UI 验收主路径。
- **AI 驱动永不卡死**：driveAI 全 try/catch + legal[0] 兜底；agent.decide 对任何合法行动集必须返回合法行动（safeScore）。
- **AI 节奏与播报（每步约 5s）**：`driveAI`/`driveDraftAI` 广播 `ai_thinking(true)` 后先 `sleep(0)` 让出事件循环再跑同步估价；主行动至少等 `GAIA_AI_MIN_STEP_MS`（默认 2400ms）、被动响应/setup/选族至少等 `GAIA_AI_MIN_RESPONSE_MS`（默认 1200ms）才落子，落子后停顿 `GAIA_AI_PACE_MS`（默认 2400ms，测试全 0）；等待后校验 `currentSeq` 未变且 `closed=false` 才提交（防 undo 过期落子与关库写入）。web 端 `ActionAnnouncement.tsx` 在地图底部居中串行播报主行动与轮次（**AI 5s**/真人 2.4s），与 `actionFlash.ts` 的 **5s 红框高亮**同步，附属免费/响应行动不刷屏，重连大段历史日志自动快进。
- **代客操作（ws 直连改对局）**：node 脚本连 ws://localhost:8430/ws，DB 读 seats 表 token → resume → submit_action/undo。stableStringify 合法性要求行动体与枚举逐字节一致；脚本必须逐步断言精确 seq 防旧消息混淆（undo 是单行动语义，多回合回退逐座位交替）。脚本放 `reference/harness/`。

## AI（heuristic2，v2 估价框架）

**完整实验历史与每个候选的证据见 `docs/ai-evaluation-log.md`。** 本节只记录当前生产约定。

默认 AI 是 `builtin:eval`（registry DEFAULT_SPEC）；`builtin:heuristic2` 保留作深搜对照，
`builtin:heuristic` 保留作 LLM 预筛/兜底与 bench 基线。代码在 `packages/llm/src/heuristic2/`：

- `cfg.ts`：权重集中在 `BASE_CFG`，`LF_DELTA` 只在 `lostFleet=true` 时深合并；
  `GAIA_TUNE_V2` 可注入 JSON 消融。配置对象不可变；`context.ts` 合并链为 BASE→LF→插件 overrides→族增量。
- `values.ts`/`score.ts`：行动快评（VP 等值），分阶段权重，回合计分板看本轮与下轮。
- `position.ts`：局面叶估值（已入账 VP、库存、收入 NPV、研究里程碑、持有片、联邦重结算、
  终局位次与发展潜力；LF 经济覆盖板按实际面计收入）。
- `lookahead.ts`：按行动域 topK 剪枝 → 单步 `applyAction(assumeLegal)` 仿真 → 叶估值；
  失败退回静态分。R1–R4 由 `round-rollout.ts` 对剪枝前 4 根候选做轮末推进复核（对手版面冻结、己方至多续 3 手 `depth=3`，统一用去重轮首估值 `roundHorizonValue`，含矿点结构资产 `mineAssetMult=0.5` 与轨道 L2–L4 进度承诺 `researchCommitMult=1`；单步损失护栏 `maxLoss=20`——原 8 会被双重计价抬高的单手值误杀爬轨/建矿铺垫，改选边际 `margin=2`）。
  当前生产是**快速纯估价 + 有限轮末推进，不启用 MCTS/selfsearch，不增加通用 topK**。
- `endgame.ts` 与 `payment.ts` 处理第五、六轮。末轮以此刻 Pass 的真实终分为基准，
  计入可支付的联邦、研究和两处飞船计分格。仅真实第六轮按库存分配剩余研究等级，五级共用绿面标记，
  科学顶退款可继续研究，人工智能轨所得 QIC 可付船费。第五轮估算最后一次收入、换片收益及船格刷新。
  按具体行动费用比较立即执行与先兑换后执行。
  续付前核对完整局面与合法行动。生产 `leaf.endgameFromRound=5`、`leaf.endgameActionWeight=0.2`（设为 null 可复现旧决策）、`leaf.endgameFutureMult=1`（后续可执行联邦/研究/船格不打七折）、`leaf.endgameOreSatelliteMult=1`（循环魔豆不足但余矿可 `o-t` 补足卫星费时，按扣除缺豆矿成本后的净收益计入联邦报价）。仅关闭末轮多级研究估价用 `leaf.endgameResearchBudget=false`。
- `endgame-rollout.ts`（生产 `leaf.endgameRollout={ enabled: true, minRound: 5, r5MaxTurns: 1, maxTurns: 6, maxCandidates: 5, shipVpBeforePass: true }`）：第五轮第 1 个与第六轮前 6 个干净主决策点（无 pending/turnHold/进行中筹资）将首选与至多 5 个候选首步在四家禁用该开关的基线策略下**真实推演至终局**，按精确 `cashOutVp` 严格更高才改选首步；`shipVpBeforePass` 在 R5 决定直接 Pass（无筹资前缀）且仍能支付火星/日蚀 VP 格时，同样以整局终分仲裁「立即刷格 vs 留 Q 到 R6」（防止共享船格被对手抢或末轮手数不足）。单局耗时约 19–24s。
- 第六轮形成联邦前，按真实版图查询最少卫星。可以把矿石换成普通魔豆，伊维茨可以补 QIC。
  只有整条兑换和联邦结算优于原行动才启动。每一步都用当时的合法行动复核。
- 导航五级放置失落星时，射程为 4，未覆盖的射程科技片再加 1。新局以放置时的科技片、拿板付款后的库存及同手已收到的 QIC 为准。拿到或盖住射程片当手生效，格伦人建成 QIC 学院当手可以使用新拿的 QIC。失落星贴着已有己方联邦时，失落星及连通的己方建筑自动并入。AI 按该射程、联邦归属和落点计价。无 `lostPlanetRules` 的旧记录按原规则重放。
- `factions.ts`：`FactionHooks { cfg(variant), adjustAction, adjustFinal }`；`FACTION_STRENGTH`
  与 `factionBoardFit` 用于 draft。**资源单价、VP、研究和终局估价全局统一**，`FactionActionCfg`
  只允许少量特殊行动/PI/布局/联邦配置，不按族另设 ore/knowledge/qic/power 价格。
- `track-synergy.ts`：轨道价值综合终局条件、轮次计分、种族、推进片与具体高级片适配。
- `agents/eval.ts`：生产配置唯一权威来源（调参用 `GAIA_TUNE_EVAL`）。`payment.ts` 处理多步筹资/兑换；`baltaks.ts`/`firaks.ts`/`geodens.ts` 为对应族专项。
- `selfsearch.ts` 仅作历史对照（对手占位、非当前路线）；默认关闭项与全部权重以 `cfg.ts` / `agents/eval.ts` 为准。

### 当前生产基线与封板边界

- **基线（策略 `52a7bdb` + 零差异提速 `0a8ec74` + `shipVpBeforePass`）**：4 人 LF 随机种族四池 320 桌 **125.29141 VP / 1.95625 普通联邦**（固定池 125.95 / 独立池 `230101` 124.513 VP / 1.928 联邦）；单局 **~19–24s**；BGA 人类对照（`infos` 官方结算分）**167.926 VP / 3.72 联邦**。
- 分族/专项后处理器（Terrans/Baltaks/Lantids/Firaks/Geodens/Gleens/Ivits、Pass 前卖余矿/防溢出/领圣器、筹资兑换等）的行为备忘统一归档在 `docs/ai-evaluation-log.md` 末尾「分族与专项行为备忘」。
- **已证伪勿重开**：全局资源单价、固定日程/早 PI 门控、残差学习、通用资源桥、单边加 H/叶值期权项、扩大 `roundRollout` 根/深度、`pvGainDelta=true`（含邻域 ≥7 PV 条件边际化）、`creditGlutDiscount`、`oreScarcity`、`tech9ActionMult` 或强制 `tech8→tech9`、`openingPlanStructureSpread` / `openingPlanShortfallMult`、R5–R6 假想联邦远期报价；0 矿硬护栏、收入科技片叶值去重、Nevlas 限制投机换知、Ambas swap/PI 补丁、中盘整局 MPC（含 CRN 多轨迹）、R5 多手/跨轮凑联邦包（真实四家终分 19 包仅 1 胜）、`r5PlayoutPolicy='rollout'`、`r5MaxTurns>1`、`endgameRollout.maxCandidates>5` 或 Top-3 按落点去重、`r5PassBoosterPlayout`、R5 Pass 前登船推演（`exploreBeforePass`，零门槛 −1.55 VP / 5 VP 门槛两池 +0.045 VP 噪声）、R5 中盘打断手序的叛乱号购片推演（`shipTechTilePlayout`，四池两正两负）、三侧同源射程可达星球估价（`reachableRangeMult`）、Moweyds 放环省卫星/蹭魔/封顶补丁（`moweydsRingFix`）、末轮八矿用尽免费兑换补款升站重建（`endgamePassMineSupplyConversion`，80 桌 0 胜 4 负）。轮末推演仲裁仅限「立即入账保底 VP / 免费收尾」，不做付分买期权或中盘改序；实验后处理器若挂在 `considerPassOrArtifact` 会被 `createBaseAgent` 继承而污染内部推演，测试时须注意隔离。具体数值一律查实验日志。

### 实验与验证约定

```bash
# 小批或固定池：
npx vite-node packages/llm/bench/run.ts --agents eval,eval,eval,eval --games 10 --concurrency 1
# 随机种子跑批示例使用一个分片。增加分片前先核对全机剩余额度（--no-lf 可测基础变体）。
npx vite-node packages/llm/bench/run-shards.ts \
  --agents eval,eval,eval,eval --games 40 --processes 1 \
  --seed-base 1001 --factions random --mirror --out bench/out/run-large
# 配对汇总：
SUMMARY_ONLY=1 npx vite-node reference/harness/eval-bench-delta.ts \
  bench/out/<candidate>/games.jsonl bench/out/<baseline>/games.jsonl
# 生产改动后的标准验证：
npm run typecheck && VITEST_MIN_FORKS=1 VITEST_MAX_FORKS=1 VITEST_MIN_THREADS=1 VITEST_MAX_THREADS=1 npm test && git diff --check
```

- 先小批，再用独立随机种子扩样；按 **`seed + mirrored + seat`** 配对，不按文件下标。
  `run.ts` 的 games.jsonl 是并发完成顺序，候选先取实际 seed 集再过滤基线。
- **镜像只作确定性/一致性检查，不能当独立样本**；同代码镜像应逐座位与画像一致。
  单个反事实、单个高分座位、单组正向或离线人类命中率都不能直接采纳。
- 生产修改必须配定向回归；场景测试手术构造，不靠随机命中。跑批目录若已有汇总不得复用，
  未完成任务不得按完整结果统计。
- 全仓测试、类型检查通过后才可宣称完成；撤回候选须再做基线一致性 smoke，不能只看测试绿。
- 工具：`diagnose.ts`（终局面貌/机会与 VP 构成）、`probe.ts`（逐决策候选）、
  `trace.ts`/`report.ts`（发展画像与按族聚合）、`GAIA_DEBUG_EVAL_ERRORS=1`（评分异常诊断）。
  非 LLM 路径的 `degraded: true` 是插件标记，不是评分失败。

## BGA 对局拉取

- 脚本 `tools/bga/bga-pull.ts`。Cookie 使用凭据组 `web.bga-session-cookies`，通过
  `~/Projects/credentials/bin/credential-run file` 临时提供并自动清理；值不进对话、文档或 git。
  原始 cache 在 `reference/bga-cache/`（gitignored），蒸馏产物在 `data/bga/`（git 跟踪）。
  统计：`bga-analyze.ts`（日志维度）/ `bga-stats.ts`（摘要维度）。
- 经验：getRanking 可用；fetch 必须 20s 硬超时（undici 假死）；logs 段 200 桌/批；
  复盘保留期约 400 天；archive 生成异步需 12s/25s 两轮轮询才标死。
- LF 判定只信 tableinfos：`tools/bga/options.ts` 处理新版 `107=1` 关闭/`2` 开启及旧扁平 schema；
  旧蒸馏 `lf:1` 不是选项值，缺 infos 归 unknown，不得据它把基础桌计入 LF。
- 当前人类 LF 对照（78 个普通四人桌/312 座位）：均分约 **167.926 VP**、联邦约 3.57 个/人。
  三联邦以上玩家首高级平均 R4.31、R3 前玩家率 23.9%，**不能把时间点或成功路线硬编成日程**。
  样本用于发现机制；人类高分反事实与 AI 接管同桌结果不等于独立 benchmark。
- BGA 探索按带目标船号的 `notifyGeneric` 部署通知统计，行动号 11/12 是公共地改。还原殖民记录时，兰提达附加矿只记扇区，星球类型归原殖民者。
- BGA 同开局重建的关键约束：
  - 地图用首个真实六角快照逐格覆盖；`args.map` 也可能是数组。`options[100]=12` 是随机图，
    不得反解固定 SECTORS。玩家快照兼容 `args.player`、`args.players` 与紧随的 notifyUpdate。
    两张完整地图之间的 `notifyRace6Swap` 按玩家及两格坐标更新安巴斯的矿和研究所，保留每格已有的联邦归属及兰提达附加矿。
  - 研究/槽位统一 **terra/nav/int/gaia/eco/sci**；BGA 星球 9/10/11/12=transdim/lost/asteroid/proto，
    140–149=Interspace（140–143 为船），211–218=深空 11–18。
  - 14 张 BGA booster → 内部 4/5/1/2/3/6/7/8/9/10/lf1/lf2/lf3/lf4，
    标准片、高级片、圣器、联邦标记及回合计分片按 `tools/bga/component-ids.ts` 解码。
    船载 40/41/42 号依次为两步免费改造建矿（techlf1）、基本射程 +1（techlf2）、1 矿 3 知（techlf3）。船槽、玩家持片及高级片覆盖均用同一映射。
    公共魔力格也用该文件的 `bgaPowerActionId`。BGA 的 2/3/4 号分别给 2 矿/7 钱/2 知识，`board.usedActions` 用 BGA 原编号作下标。
    普通单座 `humanState` 遇高级片仍严格剔除。四座轮首接管同时还原覆盖关系、船上库存与翻面标记。
    Tinkeroids/Moweyds 的三种三步星球取玩家面板 `terraBoard`；另取当前/剩余 Tinkering 片或地图上实际已放的 Power Ring。
  - 工具为 `reference/harness/bga-opening-restore.ts`；`BGA_PLAY=1` 可接管整局，
    `BGA_AUDIT=1` 打印排序，`BGA_FORCE_FIRST_HEX=q,r` 只替换首个建矿。
    `reference/harness/bga-round-handoff.ts` 支持从六个真实轮首接管四座；同桌比较终分须对 AI 扣除人类座位实际竞价。
    首轮重建、行动枚举与配对细则见实验记录。

## 待办/已知缺口

- AI 长期目标：均分接近人类 **167.926 VP**、人均普通联邦 **≥ 3**（当前 125.11 / 1.96）。缺口诊断（62.3% 总电力不足 21 PV、37.7% 孤矿破碎）、78 桌真人 R4 接管账本与已闭环研发路线记录见 `docs/ai-evaluation-log.md`；局部估价项已高度耦合，新突破需整局范式升级而非继续摆动单点权重。
- 轮初魔力收入已支持按来源逐项交错领取（`IncomePowerStep`）；塔克隆轮初收入的利爪脑石主动择位暂未单独提供（按 I→II 优先自动移动）。
- LLM 决策链已实现，但需 `ANTHROPIC_API_KEY` 才启用（预筛仍走 v1 `scoreAction`）。
- Solo Automa 未实现（项目不做单人）。
- BGA 拉取：日志段收尾 → 恢复 500 玩家枚举 → 跑统计报告。
