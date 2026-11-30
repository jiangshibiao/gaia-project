# AI 估价与实验记录

本文保存 AI 框架、实验方法、已采纳修改、负结果与未完成候选的完整记录。后续新的实验假设、
种子范围、配对结果、测试与撤回结论统一追加到本文，不再写入 `AGENTS.md` 的逐条历史。
当前生产行为与长期约束以根目录 `AGENTS.md` 为准；本文中的历史数字只代表当时代码与种子集。

## 整理时的当前状态

- **生产基线**：4 人 Lost Fleet、80 个去重随机种子为 **89.415625 VP / 1.421875 普通联邦**。
  人类对照目标为 167.926 VP，尚未达到。当前默认仍是快速纯估价，未启用 MCTS 或 selfsearch。
- **近期保留的有效修改**：
  - R6 已 Pass 对手不再计未来充能收益或送电惩罚：四组 VP 差合计 +0.425。
  - 附加矿与 Lost Planet 按真实邀约所有者计数：四组合计 +0.4375，联邦净变化为 0；不宣称联邦或飞船提升。
  - 盖亚计划补齐四族预期建矿收益：四组六项指标全部零差异，只作口径补全。
- **近期明确撤回**：Lost Planet 落点额外叠加充能（四组合计 −1.1875）；R6 探索启用真实船上行动净差
  （四组合计 −0.325）。生产配置已恢复，不能把这些候选写成当前能力。
- **已清理的未完成候选**：`boardAction.incomeMineUnlockMult` 只实现了默认关闭的实验入口和定向回归。
  两次小批均被中断，11001 只有局部结果，12001 未启动，没有完整配对结论，故未采纳。
  所有遗留跑批已停止；该配置、延迟建矿计算与对应测试现已从生产代码移除，历史只留作负结果记录。
  清理后全仓类型检查与 61 个测试文件、884 项测试全部通过，其中估价回归恢复为 268 项。
- **文档维护**：生产配置或长期约束变化时同步 `AGENTS.md`；实验过程、数据和负结果追加到本文。
  先小批、再独立种子复验，按 `seed + mirrored + seat` 配对；镜像只作一致性检查，单个反事实或小批
  正例不能直接采纳。完整历史保留在下文，不因总结而删减。

---

# 原始工作指南与完整实验历史

以下内容为整理前 `AGENTS.md` 的原文，按原顺序保留。

本文件是给后续 agent 的项目上下文与经验沉淀。修改本文件所述的任何约定时，请同步更新它。

## 项目概览

桌游 **Gaia Project（盖亚计划）+ The Lost Fleet（失落舰队扩展）** 的本地化数字实现。
参照 `../BrassBirmingham` 的 monorepo 结构：

- `packages/engine`（`@gaia/engine`）：零依赖纯 TS 规则引擎。
- `packages/protocol`（`@gaia/protocol`）：ws 消息类型（带版本号）+ `actorOf` + `filterStateFor`（仅剥 `rngState`，盖亚无隐藏信息）。
- `packages/server`（`@gaia/server`）：权威 WebSocket 服务器（房间码/token/重连/SQLite 重放恢复/AI 座位/draft 选族）；快照带全量行动日志（`GameSession.actionLog` 与 actions 表同步）。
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
npm run typecheck && npm test # 全仓全绿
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
- **引擎纯函数 + 种子确定性**：`newGame(config)` 同 config 逐字节一致；`applyAction` 克隆后原地改；随机一律 `createRng(seed)`（mulberry32），引擎内禁止 `Date.now`/`Math.random`；`stableStringify` 做重放与合法性校验（行动 = 枚举集成员比对——**枚举与 apply 必须一致**，replay 会暴露分歧）。
- **行动模型**：原子行动 + pending 队列。主行动消耗回合；免费行动不消耗；pending（charge 队首/其他 kind 的 .player）> setupQueue[0] > currentPlayerIdx（`actorOf` 统一裁决，server/web 共用）。
- **撤销（undo）**：`session.undo(seat)` 截断落库到**该座位最近一条行动**（含其后全部行动）并重放重建——是"单行动"而非"整回合"；web 撤销条只在回合进行中可用（无 confirm-turn），故一键效果 = 撤掉整个未完成回合（主行动+后续免费行动都在尾段一并删）。尾段含其他**真人**座位非响应行动则拒（AI 行动、任意座位的 charge/decline-charge 响应可一并回退）。web 端 `store.undo()`；快照 seq 回归时 store 同步裁剪行动日志。**代客多回合回退须逐座位交替逐条 undo**（每次只删一条；跨真人回合直接调 undo 会被尾段校验拒）。
- **行动确认流**：任何行动选择完整即直接提交服务器（`GameScreen.tryDirectSubmit`，全行动类型；选择末步选完即走，无确认/取消条）。后悔一律用撤销条整回合回退。**确认拦截点只有地图下方撤销条一个**（[完成]=提交 confirm-turn 放闸）。ActionBar 只剩 pending 决策（charge/income-order/tech 选择等）与等待提示；turnhold-banner 与 confirm-bar 均已删除。**直点交互**：地图飞船直点=探索该船（`onMapShipClick`，普通候选优先于射程加成特殊行动）；选择流中地图点船=回答 ship 字段（gleens +2 等 hex 问题下自动 hex=null→ship 一次点完）；PI 热区有专属能力的族直发该能力（`onSpecialTile` 预填，无专属能力族退回特殊行动菜单）；ac2 八角/bescods 八边形/探索板八角（gleens-range 等）/科技片高级片八角（tech9/advtech*）/助推片八角（booster4/5）全部 `onSpecialTile` 直发；研究板行动格/联邦片供应区/船上金框片/版图建筑拖拽/地图 hex（建筑→升级、空地→建矿）直点。行动红框（`actionFlash.ts`）由服务器回播日志驱动（全员可见），~5s。
- **严格 TS**：strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes。改 types.ts 只追加不改语义。
- **任何服务器拒绝必须有可见反馈**（error-toast）。
- **任何 pending 决策类型必须有交互入口**：GameScreen effect 对 gain-tech-tile/free-mine/tinkering/itars-gaia 自动开选择流。新增 pending 类型时**必须同步接选择流**，否则玩家必然卡死。
- **选择流字段清单必须与引擎枚举字段一致**：类别的 fields 漏列引擎枚举里的区分字段会让候选在选择机里塌缩、玩家根本看不到该选项。引擎行动新增载荷字段时，同步检查 `interactions.ts` 对应类别的 fields（有"高级板三件套"字段清单回归测试）。
- **拿板类问题的选项顺序**：高级板问题**置顶**（有高级板候选时先问「高级科技板 / 拿标准板 →」）。**轨道先于翻面**：L5 推进才需翻联邦片——先给全部轨道选项，选到 L5 轨时才出翻面问（单标记自动落定）；普通片+非 L5 轨时翻面问完全不出现。**高级板覆盖基础板的显示**：TechBoosterStrip 里被覆盖的基础板不再单独出现，原位置直接替换为高级板（acquisitions 去重，物理覆盖关系）。**联邦片按"同 id 第几枚"匹配实例**：同 id 两枚的翻面状态可能不同（PlayerMat `fedInstance`，勿回退成按 id find）。

## 规则数据来源与准确性

- 官方规则书文本：`reference/gaia-base-rules.txt`、`reference/lost-fleet-rules.txt`（本地，gitignored）。
- 精确数据交叉验证（MIT 许可）：`reference/gaia-engine`（gaia-project.io 官方引擎源码，基础游戏）与 `reference/gaia-project`（同系，含 Lost Fleet 实现）。
- LF 文字层缺失的组件数据（深空 16 面、Interspace 构成、新族面板、13 神器、6 Tinkering tiles、飞船行动格分配、金框联邦标记、eco 覆盖板双面）由调研 + BGG/uiqoo/Feuerland 图像实证补全，集中在 `packages/engine/src/data/lostfleet.ts`（改数据只动它）。
- 规则细节备忘：2 人局移除叛乱号（Rebellion）；基础 9 种科技片供应 = `min(t.count, playerCount)`；拿科技板可升哪条轨由开局洗入的 `board.techTilePositions` 决定；ship-terraform-step 免 gaia 费/排除 asteroid 是参考引擎原文行为。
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

- 素材在 `packages/web/public/assets/`（个人非商用）。**坐标校准一律写数据文件并配测试**：`sector-calibration.ts`（13 扇区统一 325/352.5/81.25，k0=4）、`ship-calibration.ts`（4 船）、`faction-calibration.ts`（族板模板+override：specialSlot/ac2ActionSlot/threeStepSlots/gleensFedSlot/LF_PHOTO 矿行/moweyds 矿行/resourceTrack 资源轨——黄钱×2 先推满 15 再推第二条、白矿、蓝知 token）、`research-calibration.ts`（研究板，含 QIC_COVER_RECT）、`panel-calibration.ts`（种族飞船面板，含 `PANEL_SPECIAL_*` 八边形槽）、`scoreboard-calibration.ts`（实图计分板）、`placements.ts`（运行时反推扇区摆放——GameState 不存 placement；深空板 11b/18b 图像面序与数据序不一致，`DEEP_IMAGE_FACE_ORDER` 渲染覆盖，引擎数据不动——对拍口径）。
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
- **右栏**：研究轨道整图（科技片错落堆叠；**LF 时 QIC 覆盖板盖住右下 3 绿水晶行动格**，引擎同步禁用）+ 实图计分板（`ScoreboardBoard`，LF 下接梯形扩展片 + 第 7 高级板槽）+ **常驻计分表**（计分板正下方，无展开态）；右栏宽 `--rail-r-w` 按 data-lf 分两档。
- **复盘模式**：布局与对局同构（LeftRail 视角座位版图 + 对手 TAB / 星图 / 右研究计分栏）；回放控制条在**星图正上方**；顶栏左区 = 标题+轮次+「此处开始对局」，右区 = 轮到+退出复盘；「视角⇄」轮换第一视角。

## 现行规则/交互口径（已定型，勿翻案）

- **充能 `chargePower` 全局 I→II 优先**（魔力必须 I 区全转完 II 才能 II 转 III；II→III 连跳贪心已被否决）。**蹭能接受计费 = 按实际充入量−1**（chargePower 内部按可充 token 数自封顶；可充 < 邀约量时按实充计费不白亏 VP；显示层 ActionBar 同步按 min(邀约量, 可充数) 封顶，引擎邀约量保持 pv 原文以保重放兼容）。ambas 案例此口径下 III 上限是 4（"同一 token 一次充能动两格"的连跳算法若再提，先与规则书/参考引擎核实再议）。**改口径有重放副作用**：服务器重启重放会按当时口径重算全部历史充能。
- **终轮已 pass 玩家不收充能邀约**：规则书允许跳过后充能，但终轮跳过后魔力无价值、接受=纯亏 VP 必然拒绝，故直接不生成邀约（`makeChargeOffers` 过滤 `passedPlayers && round>=6`；非终轮跳过玩家仍正常收邀约——规则书口径）。**有意偏离参考引擎**（对拍分歧记 NOTE）。**重放兼容**：口径前日志里的 charge/decline-charge 过期响应作 no-op 跳过（三层：engine `apply.ts` + server `session.ts` restore/undo 循环；拒绝响应本无状态变更，跳过状态等价）。
- **收入顺序玩家决策（pending income-order）**：收入同时含 token+充能、**充能 > I 区 token**（I→II 优先下两序才有差异；charge ≤ I 区时新 token 与 II 区旧 token 命运与顺序无关）且加完 token 也转不满时（turn.ts `incomeOrderNeedsDecision`），资源先结、token/充能压入 `state.incomeQueue` 逐个置 pending，玩家二选一先拿豆/先转（actions/income.ts）。`apply.ts settleIncomeSkips` 对非 income-order 行动按 tokens-first 自动冲刷（旧日志重放兼容）；**income-order 行动到来时无待决则 no-op 跳过**（apply.ts + server session.ts restore 循环同款——过宽判定时代记录的 income-order 在精确判定下无待决、两序本一致，跳过是状态等价的，否则恢复即 session-lost）。AI 默认 tokens-first；撤销条豁免（轮初响应类）。
- **回合完成闸（turnHold）**：非 pass 主行动及其 pending 全部响应完毕后 `state.turnHold`=行动者——actorOf/枚举只认持闸玩家（免费兑换/烧脑/`confirm-turn`），**下一玩家按钮不亮**；`confirm-turn` 放闸（不推进，闸已在主行动时推进过）。pass 直接推进不设闸。**完成回合只有地图下方撤销条一个入口**（[完成]=提交 confirm-turn）。**幻影条规避**：GameScreen 检查点 effect 遇 confirm-turn 快照不重置检查点/不重武装撤销条（否则立刻弹出"无变化"第二撤销条）。**重放兼容两个必经点**：`apply.ts settleTurnHoldSkips`（非持闸玩家行动自动放闸）+ server restore/undo 重放循环**仅当 `player !== turnHold` 时**才给免费行动注入库中 player 列为 actor（持闸玩家自己的免费行动绝不注入——actor 字段改变 stableStringify 会破坏合法性比对）。AI 侧：RandomAgent/测试驱动 actingPlayer 补 turnHold；selfsearch `skipTurnHold`；lookahead `stillMyTurn` 认闸。
- **撤销条 = 服务器资格镜像（不依赖内存检查点）**：可见性 = 日志里我最后一个回合内**行动**（主行动/免费行动（烧脑/兑换）/setup——免费行动后未做主要行动也出条；被动充能响应、pass、轮初响应、confirm-turn 不算）存在 + 其后无其他真人非响应行动（与 session.undo 尾段校验一致）+ **最后行动之后尚无我的 confirm-turn**（已完成过的回合刷新后不再弹"回魂条"）+ 未收起；**另加防呆强制显示**：confirm-turn 在我 legalActions 且未收起时必显示（否则对手 pending 窗口期点[完成]会因 confirm-turn 不可用而把唯一完成入口永久藏掉）。**[完成] 仅在 confirm-turn 实际提交后才记 dismissedAt**（按钮在 confirm-turn 不可用时禁用）。检查点只在主行动快照时重置（免费行动不重置，增量 = 整回合累计；回合首动是免费行动时照常建立）。充能不可撤销不弹条；对手真人行动后必消失（server 必拒，显示即误导）。增量显示 `display.describeDelta` 含矿/钱/知/Q/魔 I·II·III/VP。
- **拿板双翻面（researchFlipToken）**：拿高级板（必翻 1 枚绿面联邦标记= `flipToken`）后可升任意轨，升 L5 需再翻第 2 枚（= `researchFlipToken`）；标准板路径升 L5 的翻面仍复用 `flipToken`（重放兼容，旧日志语义不变）。枚举升轨翻面池 = 全部绿面标记按枚扣减拿板用掉的那枚。fold/unfold 规则（upgrade/gain-tech-tile/ship-action/qic 四处同构）：高级板路径 research.flipToken ↔ `researchFlipToken`，标准板路径 ↔ `flipToken`。
- **同座位多连接共存**：resume 不踢同座旧连接（该座位最后一条连接断开才标离线）；web 被动 close 一律自动重连。session-lost 不清 localStorage token（仅 invalid-token 清）。
- **先手洗牌**：`GameConfig.turnOrder`（初始行动顺序，缺省座位序）+ server `drawTurnOrder`（种子派生洗牌，异或常数与抽族流去相关）——random/draft 两模式共用，draft 顺位即对局行动顺序。**座位号 ≠ 顺位下标**：turnOrder 的读取点（setupQueue/advanceSetup/turn.ts 回合推进/draft）混用会错配；涉及 turnOrder 的断言必须补非座位序种子（2p [1,0] 用 seed 2，3p [2,0,1] 用 seed 3）。`firstPlayer = turnOrder[0]`；加一个字段要查它的全部读取点是否都被新语义覆盖。重放兼容：无 turnOrder 的旧局默认座位序不受影响；有 turnOrder 且已过第 1 轮的局迁移时按"首个非 setup 行动者"旋转 config.turnOrder 使其首位 = 实际首动座位。
- **选族 setup 信息区**：`DraftState.preview`（server 用占位族 + 同种子 `buildDraftPreview` 重建局面——引擎 newGame 的 rng 消耗序为 板块→地图→种族，前两项与种族无关故逐格一致）；DraftView 显示 顺位（先手标注）/ 整块实图计分板（ScoreboardBoard 同款：回合片+终局片+星球转化关系）/ 地图预览。规则依据：规则书 setup 先摆图后选族。
- **盖片（已用标记）由 specialUsed/roundAbilityUsed 驱动；回合结束清空 = 能力刷新，属正常**。
- **回合顺序**：下轮行动顺序 = 本轮 pass 顺序（不是固定桌序；被动充能/leech 仍按桌序）。
- **setup 跳过**：ivits（无起始矿）、LF 新族（extra 阶段才放）、xenos（第 3 矿）、darkanians（extra 阶段）的队列推进靠 `settleSetupSkips` 容忍空枚举。**陷阱：该归一化只在 applyAction 后跑**——`GameSession` 构造（含 restore/undo 重放）必须先 `settleSetupSkips(newGame(config))`，否则 LF 新族/ivits 在 seat 0 时开局即死锁。
- **复盘分支（branch_game）**：复盘当前步可「此处开始对局」——record 截断到当前步发 `branch_game`，服务端重放校验后开单人+AI 房间（申请者坐 review.viewSeat，其余座位 AI 托管；开放真人补位未实现）。终局面/空前缀/越界座位分别报 import-invalid/bad-message/invalid-seat。
- **seq 双口径**：服务器 `action_applied.seq` = 行动**落库序号**（= 行动前快照 seq），`snapshot.seq` = 前者 +1。web 端按"检查点以来我的行动"过滤日志时边界必须是 `e.seq >= checkpoint.seq`；dismiss 记录用 `lastMyActionSeq`。**测试模拟 emit 必须遵守真实口径**（action_applied seq = snapshot seq − 1）——填相同 seq 会把这类 bug 全掩盖。
- **draft 阶段房间只在内存**（不落库不打日志，seed 随进程丢失不可复现）——对策：seed 大厅可见（RoomState.seed 已知即下发，Lobby 建房可填、房间视图显示值），对局开始即落库。
- **探索飞船候选**：`exploreCandidates` = 普通 explore-ship + 射程加成特殊行动（gleens-range/booster5/ship-range3）的 ship 目标，同船去重；FleetPanel 探索按钮与「探索飞船」类别同口径（`canExploreShip`）。
- **联邦枚举（极小性终口径）**：分量子集枚举（≤12 分量护栏，超出回退旧策略），pv ≥ 阈值且**极小**；形状违规 ⟺ 存在某分量，去掉后剩余 pv 达标、连通、且卫星**严格更少**（规则书"少 1 星球**且**少 1 卫星"，与参考 `isOutclassedBy` 同）。web 两步式交互：点卫星格（「最少卫星」快捷键：卫星数最少、并列选卫星邻接未殖民星球最少的方案）→（同卫星集多组星球时再选组合）→ 选联邦片（选项按钮 + 研究板供应区/船上金框片可直接点）。

## 踩过的坑（方法论）

- **随机命中型场景测试的脆弱性**：场景类测试一律**定向构造**（手术改状态），随机命中只用于"必然出现"的宽泛条件。
- 后台起 server/web 等长驻任务必须 `disable_timeout`（600s 默认超时曾杀掉对局中的 server）。
- **截图验证**：chrome headless（`--headless --screenshot --window-size --force-device-scale-factor=2`）+ preview.html（不进生产 bundle）是 UI 验收主路径。
- **AI 驱动永不卡死**：driveAI 全 try/catch + legal[0] 兜底；agent.decide 对任何合法行动集必须返回合法行动（safeScore）。
- **代客操作（ws 直连改对局）**：node 脚本连 ws://localhost:8430/ws，DB 读 seats 表 token → resume → submit_action/undo。stableStringify 合法性要求行动体与枚举逐字节一致；脚本必须逐步断言精确 seq 防旧消息混淆（undo 是单行动语义，多回合回退逐座位交替）。脚本放 `reference/harness/`。

## AI（heuristic2，v2 估价框架）

默认 AI 是 `builtin:eval`（registry DEFAULT_SPEC；`builtin:heuristic2` 保留作深搜对照，
v1 `builtin:heuristic` 保留作 LLM 预筛/兜底与 bench 基线）。架构参照
BrassBirmingham 的 CFG + overrides 模式，代码在 `packages/llm/src/heuristic2/`：

- `cfg.ts`：全部权重集中在 `BASE_CFG`（每个参数注明攻略/bench 来源）；**变体显式
  区分**——`LF_DELTA` 仅在 `lostFleet=true` 时深合并。调参注入：`createEvalPlugin`
  的 `tuneEnvVar: GAIA_TUNE_V2` 可注入 JSON 做消融。
- `context.ts`：`evalCtx(state, seat)` 合并链 BASE→LF_DELTA→插件 overrides→族增量，
  WeakMap 缓存（带 overrides 的 ctx 不缓存——调参路径）。配置对象须保持不可变；
  另按 overrides 引用→Variant、baseCfg→Faction 缓存深合并结果，避免每个候选重复分配。
  两批四种子共 2591 条行动记录完整一致；累计耗时 201 组 −1.9%、701 组 −0.1%，收益小，
  仅作等价对象复用保留，不宣称策略提升。
- `values.ts`/`score.ts`：行动快评（纯函数不仿真，VP 等值）；分阶段权重（R1-2 经济
  /R3-4 转化/R5-6 VP 冲刺）；回合计分板看本轮+下轮（下轮 nextRoundMult 折预期）。
- `position.ts`：局面叶估值（已入账 VP + 库存×阶段权重 + 总收入 NPV + 研究轨里程碑
  （L3/L4/L5 各级 4VP）+ 持有片折算 + 联邦重结算期望 + **终局计分零和位次期望**
  + 飞船/研究能力/高级片资格/经济建筑等发展价值；LF 经济覆盖板按实际面计收入）。
- `lookahead.ts`：按行动域 topK 剪枝 → applyAction(assumeLegal) 仿真 → 仍我方行动
  则 +alpha×次动分 → +leafWeight×叶估值。仿真失败退回静态分。
  `realFollowUp` 默认 false；开启只真实结算拿科技板 pending，不额外模拟其他 pending/turnHold 前行动。
  `freeMineFollowUp` 默认 false：只把免费矿 pending 结算到实际落点再取叶值，不重复加免费矿静态分，
  有终端局面与默认口径回归。seed203 的 Itars 仍走 9 卫星首联邦并保持 59VP/1联邦，整桌 VP 337
  （基线 361），联邦/R3科技不变、早高级为 0；不改变目标样本且无扩样依据，不启用、不再泛化该路径。
  快速 eval 的 `lookahead.alpha=0.5` 单独消融（heuristic2 的 0.5 峰值不能直接外推）：201–204 VP 87.0625、
  联邦 1.5625、R3 科技 1.625（基线 83.375/1.4375/1.625），但 201–220 回落至 VP 86.6、联邦 1.4625、
  R3 科技 2.0（基线 88.6375/1.5375/1.975）。小批改善不稳定，只有科技微增，不进入独立种子验证，保持 0。
  泛化 pending 前瞻 20 种子 VP 86.2375、联邦 1.3875（基线 87.25/1.4），不启用。
  `lookahead.actionPvTempo` 按主行动真实结算后的总建筑电力差、剩余轮数折减，统一覆盖建矿/升级/
  飞船/特殊建设，默认 0。R3 审计显示 3+ 联邦座位总电力约 12–14、0/1 联邦约 8，升级次数近似而
  直接扩张行动更少；但权重 2 的 201–220 VP 84.5125、联邦 1.4375、R3 科技 1.90（基线
  89.30/1.5375/1.975），701–720 VP 82.6875、联邦 1.275、R3 科技 1.675（基线 85.00/1.3125/1.7375）。
  两批 VP/联邦/科技同退，早高级仅多 1 个，不能靠统一建设奖励补总电力；默认关闭，不再抬该项。
  `charge.incomeOrderMainMult` 将两种收入顺序结算后的最佳后续主行动静态分纳入比较，默认 0；
  定向覆盖“账面 tokens-first 较好、charge-first 才能解锁 power1”。40 局只有极少数顺序切换，
  201–220 VP 89.175、701–720 VP 85.0375，合并 87.05625（基线 87.15），联邦 1.41875
  （两批基线 1.425），R3 科技 1.85625 持平，接近中性但无目标增益，不启用。
  `charge.incomeOrderRealMain` 再把后续主行动真实 apply 一次、以静态分+叶值比较（默认 false）；
  离线审计只有 7 个真实前瞻更优替代，少数确为收入顺序→魔力行动→升级。201–204 VP 85.0、
  联邦 1.375、R3 科技 1.6875（基线 89.0/1.4375/1.625），701–704 VP 71.75、联邦 1.0625、
  R3 科技 1.8125（基线 71.625/1.0625/1.75）。seed203 的 Ivits 明显退化，不能按族/轮次硬挑，
  不扩大跑批，不再增加收入顺序分支。
  `resourceBridge.advancedOnly` 进一步要求后续实际拿高级片；有联邦给票和飞船 QIC 定向回归，
  但 20 种子 VP/联邦/R3 科技/高级与基线完全相同（零行为差异），不启用，不能靠该前瞻解决早高级片。
- `factions.ts`：种族插件 `FactionHooks { cfg(variant), adjustAction, adjustFinal }`；
  `FACTION_STRENGTH` 按变体分表的 draft 基础强度表，`factionBoardFit` 叠加当前
  轮次/终局板块适配（server draft AI 已用 preview 接线，只翻转相近强度选择）。
  AI 的首选与兜底必须读取 `draftPickableFactions`（滤掉与已持族共用探索板另一面的候选），不能直接读
  `draft.available` 或固定取其首项；后者在 Lantids 已选、Terrans 为首选/兜底时会二次非法并让 draft 卡死。
  `draft.available` 的协议含义不变；纯逻辑回归保留这一点并验证合法兜底能继续推进。`eval-draft-fit.ts`
  用真实 draft 顺序/互斥/兜底比较 strength 与 strength+boardFit，`DRAFT_POOL_ONLY=1` 固定同一四族池隔离公式效果
  （必须从完整洗牌中剔除正反面冲突，raw 四族随机池可能含两对互斥族而无法完成 draft）。201–208 全池小批
  strength/board 为 79.9375/87.65625 VP、1.46875/1.65625 联邦；独立 1001–1020 为 strength
  77.8 VP、1.3875 联邦、R3科技 1.85、R3联邦 0.5375，board 81.8/1.45/1.8375/0.65（R3高级 +0.0125）。
  全集弱正向有种族组成混杂，不能全归给公式：合法固定四族池 201–208 的 pool-strength/pool-board 为
  90.6875/88.96875 VP、1.625/1.5 联邦、R3科技 1.8125/1.96875，R3联邦均 0.84375。
  固定池 VP/联邦下降、科技增加，故保留现公式但不更新最佳均分、不扩权、不把全集提升当成纯适配收益。
  新种子11001–11004同口径复测：pool-strength/pool-board为79/88.5VP、1.5/1.375联邦、
  R3科技2.1875/2.375、R3联邦0.6875/0.75，fallback均0，仍是VP/科技升而联邦降的混合结果；
  不扩样、不新增地图布局适配或强度权重，不能用小批VP上升替代主目标。
  `bga-final-faction-fit.ts` 按终局板分组核对 78 桌 LF：asteroid 母星族在小行星终局并无一致优势（Tinkeroids
  仅 1 个样本；Darkanians 3 个 VP 123.7 对其他 3 个 126.7；Space Giants 5 个 154.8 对其他 10 个 162.2；
  Moweyds 2 个 178.5 对其他 9 个 155.9 但联邦更少）。样本小且有人群选择偏差，不新增通用 asteroid 选族奖励。
  `FactionActionCfg` 只允许异化特殊行动（PI/布局/联邦等）；**资源单价、VP、研究
  与终局计分必须全局统一**，不得按族改 ore/knowledge/qic/power 价格。
- `track-synergy.ts`：研究轨的局面适配——终局条件、轮次计分、种族、推进片替代/
  协同、轨道上具体高级片共同决定轨道价值，不再用固定射程/地形参数一言蔽之。
- `agents/eval.ts`：`builtin:eval` 快速纯估价插件（单步真实结算 + 局面估值，
  无自我深搜；不是 MCTS）。当前最佳配置：mine.base=10、III 区 spendPower=1.8、
  联邦禁入区惩罚 10、rangePerStep=6 + 动态适配 0.75、AC2 额外 QIC 行动出口 1、
  R1 建矿科技链机会成本 0.5、联邦资源标记净解锁增益 0.25、资源行动后新升级真实两段估价 1、
  第 2/3 联邦簇额外潜力权重 0（集中当前最优簇）；Hadsch 扩矿计划不再有额外 +0.1 族属优先级。
  调参用 `GAIA_TUNE_EVAL`。
- `federation-plan.ts` 是限定深度的多联邦行动链消融（`planWeight` 默认 0，
  `planExpansions` 默认 1）：按 hex+建筑类型去重，支持组联邦后继续扩张再组下一枚。
  20 种子全程联邦 1.36（基线 1.38），不启用；它使用 selfsearch 的对手占位推进，但不是 MCTS。
  曾把飞船升级/建矿、盖亚计划和建设类特殊行动也纳入该规划及根节点，planWeight=1 配对扩样：
  201–220 VP −170、联邦 +4、R3科技 −4，701–720 VP −186、联邦 +9、科技 +5；合计 VP −356、
  联邦 +13、科技 +1，耗时约 6 倍，联邦仅约 1.47/座位且早高级不变。均分、速度和目标均不接受，
  已恢复只含普通建矿/升级的原实现，不再扩展限深规划的行动类型。
  前三轮科技目标 `earlyL4Bonus/earlyTileBonus/earlyAdvancedBonus/earlyL5Penalty` 也默认 0。
  `research.advancedApproachMult=1` 将 L4 前具体高级片按 newLevel/4 进度、现有门票/覆盖片和轨道适配
  折算进研究估值（L4 仍走原完整估值，有 L2/L3 递增回归），但 201–204 VP 77.0625、联邦 1.25、
  R3 科技 1.75（当前 83.375/1.4375/1.625），701–704 VP 69.875、联邦 1.125、R3 科技 2.0
  （当前 71.375/1.0625/1.875）；早高级仍 0，且发展结构退化，默认 0，不扩大测试，不再用渐进预期替代出口。
  201–220 决策审计（`reference/harness/eval-advanced-audit.ts`）R1–R3 仅 3 次合法高级片机会，
  全部未选；三次都是高级行动静态分更高、真实前瞻值更低。`earlyAdvancedBonus=12` 在 213–216
  使 R3 高级 0→0.125，但 VP 90.5625→85.0，联邦/R3 科技未升；`earlyL4Bonus=8` 在 201–204
  VP 81.625（基线 81.5625）、联邦/R3 科技不变、R3 高级仍 0，均不启用。
  仅资源型高级片的 `earlyResourceActionBonus=8/12` 在当前 213–216 上结果相同：R3 高级
  0→0.0625、联邦 1.5→1.5625、R3 科技不变，但 VP 90.1875→87.9375，保留默认 4，不扩大跑批。
  `tech.currentRoundActionMult=1` 将本轮仍可用的高级/标准特殊行动及 AC2 能力计入剩余次数
  （收入次数不直接等于行动次数，本轮已用则不重复计；默认 0，有 R6 与已用回归）。201–220
  VP 87.10、联邦 1.4625、R3 科技 2.0125、R3 高级 0.025（当前 89.30/1.5375/1.975/0），
  701–720 VP 85.70、联邦 1.3375、R3 科技 1.75、R3 高级 0.0125（当前 85.00/1.3125/1.7375/0）。
  合计 VP −0.75、联邦少 4 枚、科技多 4 块、早高级多 3 个；不牺牲首要联邦目标换早高级，保持默认 0。
  高级计分片的 Pass 收益也曾改按早中晚阶段倍率折算，201–204 VP 82.375（当前 83.9375），
  联邦/R3 科技不变，已撤回；推进片的阶段偏好不能直接套到高级科技片。
  进一步消融库存/收入/持有片/高级机会叶值后，差额主要来自标准片的即时资源和被保留收入，
  并非高级片持续收益漏算；`leaf.onceTechMult` 的全局口径已有独立 20 种子证伪，不得只在高级片
  比较时选择性改成 0。高级片与不同研究推进/建矿替代之间是真实机会成本，不为指标强拿。
  `eval-advanced-path-audit.ts` 用受限真实结算（资源行动、TS/lab/学院升级，两步，非 MCTS）审计 R1–R3：
  98 个有资格但当前拿不到的局面仅 4 条可行路径，只有 1 条资源型高级片路径，且 AI 均未踏上第一步。
  `eval-advanced-branch.ts` 对 seed201 的 power3→lab/advtech11 分支验证目标座位 VP 108→116，但整桌 338→327。
  `COACH_RESOURCE_ADV=1` 强制这类资源片路径后，201–220 VP +14、联邦 −2、R3科技 +1、R3高级 +3，
  701–720 逐项不变；三个实际资源路径的目标座位分别为 +8/+28/−14，不能将“路径存在”当作值得执行。
  不进入生产估价，不再用固定资源高级奖励或强制两步链追求早高级；若再做规划必须先比较路径净收益与联邦机会成本。
  `eval-advanced-audit.ts` 的 `AUDIT_EXTENSION=1` 审计 25 分扩展条：201–220 仅 26 个接近门槛且绿票/覆盖片齐备的
  主决策点，16 个真实结算跨线且有出口资源的候选全部落后于实际选择，未出现 advtech3/11/13 资源片路径。
  第三艘船的扩展槽已有按门票折算的估值；不另加 25 分跨线奖励，不据此再扫 VP 门槛权重。
  `eval-advanced-contest-audit.ts` 对 R1–R4 高级候选逐个检查对手当前是否也能拿同一片：20 局 65 个机会
  仅 4 个有竞争且全部在 R4，R1–R3 为 0；四例均未选，分差 8.52–27.45。早期没有可触发的抢板项，
  不实现对手竞争权重，也不再依据参考策略的 shared-action 概念盲目加溢价。
  `position.ts` 的高级片机会包含已持有持续型高级片，避免拿板后机会估值清零；once 已结算效果不重复计。
  原 20 局 R3 仅 2 个合法高级片机会；R3 有 12 次 L5 翻面，但这两处机会不在 L5 决策点。
  earlyL5Penalty=16 的 20 种子 VP 85.1、联邦 1.35、R3 高级仍为 0，不启用。
  AI 首 L4 平均 R3.27、R3 前到达率 57.5%，均早于人类三联邦玩家的 R3.62/45.1%；
  `tech.unlockMult=1` 对当前 0.6 的配对：201–204 VP 1362（基线 1361）、701–704 VP 1238（基线 1247），
  联邦 19/22（基线 20/22）、R3科技 23/34（基线 23/34）、R3高级均 0。合计 VP −8、联邦 −1，
  未形成早高级片，不扩样，保持 0.6。
  `tech.advPremium=20` 的 201/701 各 20 局 VP 6981/6914（基线 7072/6916），独立 1001–1020 为 6803
  （基线 6853）。三批合计 VP −143、联邦 331（基线 329，+2）、R3科技 476（基线 476）、
  R3高级 7（基线 2，+5）。早高级虽增加但 VP 和首要联邦没有稳健改善，不进入默认配置，保持 14，不再扫溢价。
  缺的是拿板出口而非继续爬轨。`tech.outletWeight/outletDiscount` 默认均 0：
  完整出口折减 1/0.5 的 4 种子 VP 78.8/77.6（基线 81.3），单独贸易站准备价值
  20 种子 VP/联邦/R3 科技/R3 高级与基线完全相同，不启用。
  `techOutletReadiness` 已补 Twilight 的 3pw+2o 免费 TS→lab 出口（含 Nevlas/脑石支付、行动格
  已用与魔力不足回退），真实枚举和 readiness 有定向回归；此前它只认普通升级与 Rebellion。
  `outletDiscount=0.25` 离散出口判断的 201–220 VP 88.5875、联邦 1.5125、R3 科技 1.975、R3 高级 0.0125
  （当前 88.6375/1.5375/1.975/0），701–720 VP 84.125、联邦 1.3625、R3 科技 1.75
  （当前 83.9625/1.35/1.75/0），合计 VP +0.05625 属中性，保持默认 0，仅保留出口识别修正。
  补齐全出口实际资源覆盖率后复验：201–220 VP 87.30、联邦 1.475、R3 科技 1.975、R3 高级 0.0125；
  701–720 VP 84.50、联邦 1.3625、R3 科技 1.75、R3 高级 0。合计 VP −0.80625，无稳定改善，仍默认 0。
  `eval-advanced-audit.ts` 的出口分类复核：201–220 有 101 次槽位/绿票/覆盖片齐全但无高级行动，
  其中 98 次有 TS/lab 但资源不足、3 次无建筑；701–720 为 110 次中 99 次资源不足、11 次无建筑，
  其他载荷问题均为 0。普通族 lab→AC1/AC2、Bescods TS→AC1/AC2 与 `techOutletReadiness` 一致，
  不存在漏识别普通族 TS→AC1 的 bug。资源不足虽是主因，补矿/兑换桥/出口倍率均已有负结果，
  不得以该分类为由重复启用；资源型高级片机会稀少且覆盖收入片的成本是真实机会成本。
  `tech.coverOption=4` 的 201–204 曾接近中性，但 201–220 为 VP 86.8875、联邦 1.3875、
  R3 科技 1.875（当前 87.8875/1.425/1.825），科技小升而 VP/联邦下降；8 的小批更差，保留 1.5。
  `earlyTileBonus=2` 的 201–220 同样为 VP 87.0125、联邦 1.375、R3 科技 1.90，增加科技仍不能
  保住 VP/联邦；4 的小批也更差，保留 0，不再用统一拿片奖励代替高级片前置规划。
  `tech.rangePassiveMult=1` 让 techlf2 与导航共用 rangeSources/reachablePlanets 和 rangePerStep 估值；
  已持有时按失去射程的反向差分计正值，避免重复加射程，有新增/持有与覆盖期权回归。201–204 VP 86.1875、
  联邦 1.25、R3 科技 1.625；201–220 VP 84.975、联邦 1.35、R3 科技 2.0375（当前 88.025/1.525/1.975）。
  VP/联邦退化，只有科技略增，不进入独立种子验证，默认固定 2.5（rangePassiveMult=0）；恢复后小批逐座位一致。
  `tech.federationPassiveMult=1` 让 tech3 按获得/覆盖前后的真实最少卫星与补足联邦电力曲线估值，
  而非固定 2 分；`fewestFederationSatellites` 已共享到 `federation-connectivity.ts`，获得与覆盖均有定向回归。
  201–204 逐座位不变；201–220 VP 88.3625、联邦 1.50、R3 科技 1.825，独立 401–420 为
  80.725/1.2625/1.675，421–440 为 82.5875/1.4125/1.65。60 局合并 VP 83.8917、联邦 1.3917、
  R3 科技 1.7167（当前默认 84.0417/1.375/1.7125），仅微增联邦且 VP 略降，平均耗时约 4.13s
  对 3.30s（+25%）。默认 0，关闭后 201–204 逐座位恢复，保留消融但不启用。
  `eval-tech3-future.ts` 进一步区分升级前后：201–220 去重后有 54 个 tech3 降低卫星需求的局面，
  其中 52 个直接来自本次新学院；原被动估值只看升级前，漏掉本次建筑变 4 电。`sourceTech3Value`
  已补直接 PI/学院增量并与旧有建筑收益去重（有 6→7 电学院定向回归），但仍由 federationPassiveMult 控制。
  启用 1 后两批四种子合计 VP −54、联邦 +1、R3科技不变、早高级不变，保持默认 0，不扩样、不启用；
  该语义缺口存在不等于实际策略增益。54 个局面中只有 22 个最终≤2卫星；
  `sourceFederationMaxSatellites=2` 只认可这些可兑现形状（0=不限制，有3卫星过滤回归），
  但过滤后两批合计 VP −65、联邦 +1、科技不变，仍不采用，不再调整 tech3 的卫星阈值。
  `federation.base=20` 与当前 16 的 201–204 逐局一致，叠加 coverOption=4 也不改变其退化；
  合法联邦大多已执行，直接加组联邦分不能解决前置形状，不再用 base 做组合补偿。
  `eval-federation-rhythm.ts` 的 `THIRD_AUDIT=1` 对第三联邦比较最佳替代：201–220 仅 4 个
  已持两枚且第三枚合法的决策点，4 次全部实际组联邦，未选 0，thirdBonus 不是当前瓶颈，不再扫该项。
  `leaf.onceTechMult` 默认 1（保留原富叶估值）：取 0 消除一次性科技片的重复折算，
  4 种子 VP 82.5 看似改善，但 20 种子 VP 84.725、联邦 1.2875（基线 86.425/1.375），不启用。
  `probe.ts --pi-bridge` 可对比 q-o/pw3-o 后升 PI 的真实结算价值；Nevlas 的定向案例中，
  桥值 230.5 仍低于实验室 238.6，不能只靠放开负分兑换解决早期 PI 缺失。
  `lookahead.resourceBridge` 默认关闭：按真实兑换成本仿真“免费兑换→新合法主行动”，
  不允许任意多步规划或为已合法行动倾倒资源；rawFreeConversionValue 不使用负分截断。
  `maxConversions` 默认 1，可限制为同一种兑换最多连续数次；普通族没有通用信用换矿，
  `reference/harness/eval-conversion-chains.ts` 在 201–220 找到 14 次需 2–3 次 q-o、
  17 次需 2–3 次 pw3-o 才能解锁学院的决策。`maxConversions=3 + scope=development + maxRound=4`
  的 201–204 VP 85.125、联邦 1.4375、R3 科技 1.9375，但 201–220 为 85.8/1.425/2.0875
  （基线 87.8875/1.425/1.825），R3 高级仍 0，联邦未升且 VP 下降，不进入独立种子验证。
  进一步限定 `scope=academy` 的 201–204 VP 86.625、联邦 1.3125、R3 科技 1.625，
  201–220 则为 85.775/1.3375/1.9125，R3 高级仍 0；均有定向回归但实战未改善，桥接路线停止，不再缩窄范围。
  宽桥接/仅前三轮/仅建设的 VP 均下降。仅解锁新版 20 种子 VP 85.7625、联邦 1.3375、
  R3 科技 1.9625（基线 86.425/1.375/1.625），科技提高但 VP/联邦未同时保持，不启用。
  `advancedOnly=true` 进一步限定为“已有可解锁高级片 + 兑换后的新拿板行动”，升级/飞船/QIC 均有定向回归；
  20 种子 VP 87.5875、联邦 1.425、R3 科技 1.6375，但 64/80 座位 VP 不变且 R3 高级仍为 0，仍默认关闭。
  `federationOnly=true` 仅允许 ore→power token 后接新合法的普通联邦，默认 false；定向回归覆盖真实解锁、默认关闭、
  已有豆和不能成形时不浪费矿石。201–204/701–704 配对 VP 1364/1247（基线 1361/1247）、联邦 18/21（基线 20/22）、
  R3 科技 23/32（基线 23/34），实际兑换仅 1/4 次且耗时约 1.5 倍；不启用、不扩样，保留机制与回归。
  `eval-post-main-bridge.ts` 另模拟主行动后的 turnHold 免费兑换：20 局没有一次兑换能净改善下一项发展；
  其中 4 局明确进入 201 个后续状态、194 个有负收益兑换，仍无一净改善。无需增加后置兑换桥，缺口不在忘记二次兑换。
  加入飞船 QIC 桥接后的 4 种子 VP 78.9375（AC2 基线 81.5625）、联邦不变、R3 高级仍 0，不扩大跑批。
  `resourceBridge.factionPiOnly` 只允许本族 PI 专属兑换、最多三次且仅桥接新建设行动，默认 false；
  Hadsch 连续两次 3c→1o 升 TS、他族/普通兑换与默认关闭有定向回归。低发展审计中 Hadsch 未建 PI 时
  不受影响，Nevlas 则出现真实 pw→矿/钱建设链：40 局仅 seed206/703 行为改变。201–220 VP 88.675
  （基线 89.30），701–720 VP 85.475（基线 85.00），合计 86.98125（基线 87.15），联邦仅多 1 枚；
  seed206 全桌 −50、seed703 +38，方向不稳定且主目标未改善，不启用，不再靠缩窄同类兑换桥调参。
  `eval-liquidity-audit.ts` 的 40 局对照也不支持全局信用加价：高联邦组反而更常推迟 TS；
  钱锁只是少数极端座位，矿石/知识/行动链需按实际局面分析。`probe.ts` 已修正先截 Top5 再过滤
  免费行动的诊断盲区，并打印实际载荷；该探针改动不影响 AI。
- `selfSearch.maxRound` 默认 0（原全决策行为）；设正数时只在该轮前的正式主行动搜索，
  setup/pending/turnHold 与其余轮次回原路径。关闭 lookahead 时自我深搜不再被静态分支提前截获（有回归测试）。
  前三轮 depth2/800 节点的 4 种子混合规划 VP 76.8、联邦 1.1875、R3 科技/高级无改善，不启用；
  全程两层搜索慢至 300s 跑批超时，未形成完整对照，不能把它当作默认 AI 的提速方案。
  同权重 depth4 全决策在 seed 201 为 VP 76.5、联邦 1.25，和快速基线 76.25/1.25
  基本相同，但耗时 248s 对约 2s；depth4/300 节点/R1–R3 的限额规划则为 VP 63.25、
  联邦 0.75，均不采用，仍不引入 MCTS。
  `selfSearch.opponentMode=guided` 保留按己方决策点计层，但对手用真实单步前瞻而非恒 Pass
  （含 turnHold 确认；默认 pass 不变，有回到己方下一决策点的定向回归）。depth2/800节点/
  前三轮：seed201 VP 92.0、联邦 1.75、R3科技 2.25（基线 84.5/1.5/2.0），seed702 VP 64.75、
  联邦 1.0、R3科技 1.25（基线 71.75/1.0/1.5）。合计仅 VP +0.25/座位、联邦 +0.125，
  R3科技不变、早高级仍 0，且每局 39–52s；不扩大跑批、不默认开启，不再给该对手模型加预算。
  `selfSearch.setupMode=only` 可将限额搜索只用于起始矿/助推器，之后立即回快速估价
  （默认 also 保持原行为，有窗口回归）。depth2/200节点/guided 的六局曾 VP +56、联邦 +6、
  R3科技不变，但两批 20 局复验：201–220 VP 83.1125、联邦 1.45、R3科技 1.7375
  （基线 88.3875/1.475/1.975），701–720 VP 85.7125、联邦 1.30、R3科技 1.70
  （基线 84.4625/1.3125/1.7375）。合计 VP −322、联邦少3、科技少22，早高级仅+1，
  平均约8.5s/局；不跑独立种子、不默认开启，不再扩大开局搜索预算。
- `ship.burnUnlockMult` 默认 0：烧脑只按新解锁的研究板行动估值；开启后才真实仿真
  新解锁的飞船行动（含实际落点/科技链），并按 Nevlas PI 的有效魔力判断门槛。
  开启档位 20 种子 VP 85.1、联邦 1.3625（基线 86.4/1.375），不启用；关闭后默认画像恢复。
  普通/加程探索与 Ivits 空间站的 QIC 补程不得漏算：`rangeQicCost` 与引擎同口径，按最近殖民/空间站起点、
  当前射程及特殊加程计算，普通探索、`ship-range3`/gleens/booster 加程、`start-gaia-project` 和 `ivits-sp` 统一扣费
  （有定向回归及无殖民起点回退）；盖亚计划补程接入后，201/701 两组 32 座位 VP 与全部画像逐项零差异。
  201–220 VP −46、联邦 −1、R3科技 −3；701–720 VP −59、联邦 +4、科技不变；独立 1001–1020 VP −46、
  联邦 +1、科技 −3。三批合计 VP −151、联邦 +4、科技 −6、早高级不变。作为真实费用语义修复保留，
  不宣称稳定性能提升；后续基线改用修复后口径（85.775 VP/1.40 联邦/1.9125 R3科技），不得与旧基线混比。
  当前同代码重跑的 60 局验证基线为 **85.7667 VP/1.3875 联邦/1.9125 R3科技/0.00833 R3高级**：
  `pre-gleens-gain-201-20`、`pre-gleens-gain-701-20`、`eval-verified-1001-20`。
  `eval-determinism.ts` 同进程四次 seed711 的行动日志/终态哈希完全一致；run.ts 与 run-shards 在 711–714
  也逐座位一致，旧文件偏差不是并发共享状态污染。新实验只用同代码、同入口重跑的配对基线。
  引擎 `FEDERATION_SHAPES_CACHE` 按不可变 GameState+座位缓存形状枚举，每次返回独立数组；
  有修改返回值不污染缓存的回归，手术改状态须先克隆再查询。201/701 各 20 局全部决策日志逐行一致，
  合计耗时 364.65s→279.51s（−23.3%）；VP、联邦与科技完全不变，属于提速而非策略改进。
  探索轨非首格即时充能曾按 `shuttleSlotCharge(slot) × chargePower × phase.chargeMult` 直接叠加：
  201–220 VP −189、联邦不变、科技 −5；701–720 VP +15、联邦 −5、科技不变；合计 VP −174、联邦 −5、
  科技 −5。已完整撤回，保持原评分，不再直接叠加该项。
  `explore.actionUnlockMult` 另按探船后当前可执行的船上行动估值（排除 ship-range3 递归），
  并只计新船最佳行动相对当前最佳主行动的增量，避免普通升级已可做时重复计 Twilight 收益。
  全额版 201–204 VP 80.5、701–704 VP 77.125；增量版 201–204 VP 84.25、联邦 1.375、R3 科技 1.5625
  （当前 89.0/1.4375/1.625），701–704 VP 77.6875、联邦 1.375、R3 科技 2.0
  （当前 71.625/1.0625/1.875）。两批方向不一致，默认 0，不扩大测试，不再给特定飞船加解锁分。
  四种子 127 个 Twilight 免费升级候选全部在 R6，未证明早升级估值本身有误。
  `eval-federation-rhythm.ts` 的 201–220 最新统计中，AI 118 次组联邦有 37 次使用飞船金框片（31.4%）；
  人类三联邦以上玩家为 211/1062（约 19.9%），fedlf2 科技片来源也已多于人类（7 对 5）。
  联邦缺口不是金框来源不足，不再给探索/金框联邦加通用解锁奖励；探索后真实新增联邦机会可作为后续定向审计，
  但不得把整段联邦收益重复算给登船行动。
  `ship.freeUpgradeFederationMult` 保留历史 0.5 的飞船联邦电力近似，取 1 与普通升级一致：
  有矿升 TS 补足 7 电的定向回归（四人局，2 人局无 Rebellion）。201–204 VP 86.375、
  联邦 1.375、R3 科技 1.50（基线 89.0/1.4375/1.625），701–704 VP 73.9375、联邦 1.125、
  R3 科技 1.6875（基线 71.625/1.0625/1.75）。两批 VP 方向相反且科技均不增，不采用。
  `ship.academyFollowUpMult` 另按真实结算评价 Twilight 免费实验室后接 AC1：已选载荷直接
  结算，未选载荷枚举 gain-tech-tile，清 charge/turnHold 后检查 AC1，增量只相对当前 AC1。
  有“8 矿起、结算后 6 矿可接”与资源不足归零的定向回归。0.25/1 两档的 201–204 与
  701–704 均逐座位不变，未形成边际选择，默认 0，不扩大跑批、不再扫倍率。
  `explore.lowVpCostDiscount=1` 是低 VP 登船成本折扣：只在前三轮按(10−vp)/10线性降低估价中的登船费，
  不改引擎实际费用、资源单价或 `vpDeficitPull` 的攒分奖励；有5VP差值、10VP与后期零增量及默认关闭回归。
  201–204/701–704 显式 `--mirror` 后按 seed+mirrored+seat 配对，64座位的VP、联邦、R3科技/高级、船数
  全部零差异，低VP登船成本不是当前边际瓶颈。保持默认0，不扩大跑批、不提高倍率或改成固定早船奖励。
  测试若在原地修改 `state.round` 后比较默认/override，默认也用 `evalCtx(state,seat,{})` 或换新状态：
  默认上下文按GameState缓存 `roundsLeft`，复用旧上下文会伪造分差，不能误判成生产行为错误。
  `eval-counterfactual.ts SUMMARY_LOW_VP=1` 审计了1001–1008前三轮：117个不足本族登船费的决策中，
  52个有即时VP替代、44个实际VP低于最高替代；但替代包含不同联邦片、长期科技与终局路线，不能直接视为漏选。
  `ROOT_LOW_VP=1`、`FORCE_TECH_TILE=tech4` 可限定同建筑同轨科技反事实。严格同类tech5→tech4仅两例：
  1002 Hadsch 77→105VP、联邦2不变、R3科技3不变；1001 Geodens 94→73VP、联邦1→0、R3科技3不变。
  一正一负且其他tech5案例没有同类tech4对照，不支持把vpDeficitPull扩展到全部即时VP或抬tech4固定权重；
  保留默认0，不用“低VP少见”或“立即VP一定优先”解释结果，后续须按真实科技兑现路径区分。
  继续追踪两条分支：tech5 是1矿+1充能的收入片，不是联邦科技。1002 Hadsch tech5路线继续建TS和
  Twilight免费实验室，tech4路线转向更多矿且VP更高，不能归因为登船门槛；1001 Geodens tech4后
  提前登Twilight并检视小行星圣器，最终0联邦。尝试以 `bga-tech-flow.ts` 最近 `args.player.score`
  过滤同类人类低VP样本，但该快照可能在费用/效果结算前且不保证对应拿片时状态，不能当严格的
  拿片前VP；新增过滤已撤回，原有按实际通知统计的后续行动不变，不引用被撤回的259样本或据此调参。
  R6 叶估值曾改用引擎真实终局资源转换（II 区烧脑、III 区换钱、QIC 换矿）替代发展期库存近似：
  201–204 VP 87.375、联邦 1.3125、R3 科技 1.625（基线 89.0/1.4375/1.625），
  701–704 VP 73.1875、联邦 1.0625、R3 科技 1.8125（基线 71.625/1.0625/1.8125）。
  两批 VP 方向相反、合计 VP/联邦/科技与基线持平；按主目标精确撤回 helper/测试，保留原库存近似，
  恢复后两批逐座位与基线一致，不宣称规则口径更精确就必然改善 AI。
  `federation.futureShapeReadiness=0.25` 另在尚未形成合法联邦时，评价建筑对至多四卫星的
  双组形状改善（已有完整联邦不再加值；默认 0，有远距双组定向回归）。八局小批仅 seed703 改变：
  Nevlas 首联邦 8 卫星→0、联邦 1→2、VP 37→83，科技不变，其余七局逐座位一致。
  扩样 201–220 VP 88.0125、联邦 1.475、R3 科技 1.925（当前 89.30/1.5375/1.975），
  701–720 VP 84.925、联邦 1.325、R3 科技 1.7375（当前 85.00/1.3125/1.7375）。
  合计 86.46875/1.400/1.83125（当前 87.15/1.425/1.85625），不启用、不再扫权重。
  按 EvalCtx 缓存原形状值、只在改善时枚举完整联邦，seed203 同结果耗时 377.5s→31.6s；
  保留默认关闭的消融与回归，但不能把单局改善外推成通用布局收益。
- `mcts.ts` 是根节点 UCB + 固定种子引导 rollout 的消融，默认关闭；只在建设/升级/
  联邦主决策启用。48 次 guided rollout 每局 80–203s；96 次对手占位单局 185s，
  联邦 1.25、R3 科技 1.25，均未优于纯估价，不扩大慢速跑批，默认 AI 仍不是 MCTS。
  `priorWeight` 可注入真实前瞻伪访问次数，`baselineGuard` 可在 MCTS 不如完整前瞻时回退；
  默认仍 0/false。32 次 depth4 模拟在 201–202 开启保底后与纯估价逐座位一致（均分 78.75），
  但耗时约 12–13s 对约 8s；关闭保底则 VP 72.125、联邦 1.25、R3 科技 1.75
  （基线 78.75/1.25/1.5），无正向信号，不扩大测试，继续快速纯估价。
  后续加入 `mcts.rolloutPolicy=lookahead`（默认 random）：保持分支/深度不变，只用真实单步估价选择
  rollout 行动，有独立选择函数回归。发现旧 `baselineGuard` 将不同深度的效用直接与单步分比较，
  四个种子全部逐座位回退；现已让保底行动必进根候选（`baselineVisits` 可审计），按同深度、同效用
  模拟均值比较。32次/depth4/两分支/lookahead/guided 的 201–204 VP 81.0625、联邦 1.3125、
  R3科技 1.9375（基线 89.0/1.4375/1.625）；701–704 VP 77.0、联邦 1.25、R3科技 1.9375
  （基线 71.625/1.0625/1.8125）。合计 VP −1.28125、联邦 +0.09375、科技 +0.21875，早高级仍 0，
  座位间波动很大，seed702 约186s对默认约6s。尚未证明值得默认开启，保持快速纯估价；
  大样本前需先降低 rollout 成本，不能用前两局的正向波动冒充稳定提升。
  `rolloutBranch=1` 在 seed702 耗时约90s（两分支约186s），但两批联邦没有净增，VP/科技未稳定改善，
  不靠砍分支掩盖质量波动。根行动 apply 缓存结果逐座位一致但几乎不提速；随后对**非随机 rollout**
  复用同根行动的确定性模拟结果（random 仍逐次采样），201 VP [83,108,116,64]、702 VP [72,67,107,108]
  均逐项不变，耗时分别 53.3s→22.0s、185.7s→72.1s（约2.4/2.6倍），有重复选择回归。
  至此可用同配置扩大种子复验；默认仍为快速纯估价，MCTS 不默认开启。
  两批各20局的同代码配对复验未通过：201–220 MCTS VP 84.75、联邦 1.325、R3科技 1.875
  （本次默认 88.3875/1.475/1.975），701–720 MCTS VP 83.7375、联邦 1.2875、R3科技 1.80
  （本次默认 84.4625/1.3125/1.7375），两批 R3高级均 0。合计 VP −2.18125、联邦少 7 枚、科技少 3 块，
  小样本的联邦/科技增益未复现，**不再通过增加模拟预算补救，默认继续快速纯估价**。
  本次默认合计 86.425 与早期记录的 87.15 有小幅口径漂移，故只采用同代码同种子配对；
  201–202 与 701–702 在 totalIncome 移至 values.ts 前后逐座位一致，未发现该移动引入回归。
  depth6 + `maxRound=3` 的六局小样本曾合计 VP +50、联邦 +8、R3科技 +1、R3高级 +1，
  但 VP 增益集中于 201/702，不能据此采用。两批各 20 局配对复验：201–220 VP 83.4875、
  联邦 1.2875、R3科技 1.775、R3高级 0.0125（基线 88.3875/1.475/1.975/0）；
  701–720 VP 86.1125、联邦 1.35、R3科技 1.9125、R3高级 0.025
  （基线 84.4625/1.3125/1.7375/0）。合计 VP 84.80、联邦 1.31875、R3科技 1.84375、
  R3高级 0.01875（基线 86.425/1.39375/1.85625/0）：VP −1.625、联邦少 12 枚、科技少 2 块，
  仅多 3 个早高级而全程高级片反少 9 个，平均每局约 10.20s；不跑独立种子、不默认开启。
  注意 MCTS 的 depth 包含 confirm-turn 与 pending 响应；四人局根主行动后通常需 8 个 rollout ply
  才到自己的下一主行动，depth6 并不保证“看到第二次主行动”，不要再把 raw ply 当己方回合数。
  `mcts.baselineMargin` 要求替换纯估价前达到最小模拟优势（默认 0，有超大阈值回退回归）。
  取 8 时 seed201 VP 85.0、联邦 1.5、R3科技 1.5（基线 84.5/1.5/2.0），seed702 VP 70.0、
  联邦 1.0、R3科技 1.75（基线 71.75/1.0/1.5）；尤其 702 的 Hadsch Hallas 仍为 64VP/0联邦，
  原 depth6 的 176VP 路径被过滤。关键改善并不具备大模拟分差，阈值同时滤掉好坏决策，
  不做 40 局复验、不再扫 margin，保持默认 0 且 MCTS 总开关关闭。
  `mcts.rootStaticWeight` 控制根节点最终排序的静态行动分（默认 0.25）。取 0 的六局合计
  VP 71.0417、联邦 1.3333、R3科技 1.6667、R3高级 0（纯估价 78.875/1.125/1.625/0，
  原 MCTS 80.9583/1.4583/1.6667/0.0417），PI/AC也下降；静态项仍是必要的候选排序信号，
  不扩样、不启用纯模拟值排序，保留默认 0.25 且总开关关闭。
  depth8（通常覆盖己方下一主行动）的六局曾 VP −2、联邦 +9、R3科技 +6，值得配对复验；
  但 201–220 VP 81.8375、联邦 1.375、R3科技 1.9375（基线 88.3875/1.475/1.975），
  701–720 VP 83.70、联邦 1.275、R3科技 1.90（基线 84.4625/1.3125/1.7375）。
  合计 VP 82.76875、联邦 1.325、R3科技 1.91875、R3高级 0.01875
  （基线 86.425/1.39375/1.85625/0）：VP −585、联邦少11、科技+10、早高级仅+3，
  小样本增益未复现，不跑独立种子。停止继续加深/加大 MCTS 预算，默认保持快速纯估价。
- 人类节奏校准（`reference/harness/bga-fed-rhythm.ts`）：`tools/bga/options.ts` 统一识别
  新旧 tableinfos schema。**旧版把 `lf:1` 蒸馏标记当 LF、又把 options 的 1=仅基础游戏当开启，
  2822 局实为 4p 基础而非 LF**；这些基础样本的离线拟合/负结果保留，但不得再标成扩展证据。
  修正后当前为 **78 局 4p LF / 312 座位**：3+ 联邦玩家 285 个（均 3.73）R3 末矿 5.27、
  PI/AC 1.02、科技 3.34、高级 0.24、探索 2.26，R3 高级玩家率 23.9%，首联邦 R2.86、
  首 L4 R3.18、R3 前 L4 率 63.5%；1–2 联邦 27 个 R3 末 PI/AC 1.00、科技 3.15、电力 9.81。
  首联邦 2.44 分量/3.67 建筑/1.85 卫星，全程每联邦 2.54 卫星；AI 约 3.24/4.22/3.91，
  差距仍是前置形状。建筑/船/圣器都用 R3 末玩家面板快照（3−numShuttles，Moweyds 减起始船），
  不能跨轮累计建筑或只数行动 11；科技按获得事件累计，研究从快照读，不假设所有族从 0 开始。
  `actionId=34` 在 LF 日志里沿用基础「拿科技板」编号，但 `qicCost=3` 且 `notifyUpdate.board.lostFleet.ships`
  的 type17（Rebellion）已含该玩家，对应叛乱号 3Q 科技行动，不是已被覆盖的基础 4Q 行动。
  本项目按官方规则禁用基础三 QIC 格，不能把 BGA 编号直接解释为规则差异。type17 的 playerIds
  可还原本族首登叛乱号轮次；科技事件自身不带 shipId，需与该快照交叉确认。人类 3+ 联邦玩家
  首叛乱号 R1.74、R1 率 46.3%、R3 前率 65.6%，R3 末人工智能轨 2.26；前三轮 3Q 科技
  R1/R2/R3=59/59/62 次。当前 AI 两批 40 局为 R1 率 25%、R3 前率 43.75%、人工智能轨
  推进 0.05/人，主要缺口在 QIC 供给链，而非已有 3Q 行动时的选取。
  `research.intTechChainMult`（默认 0）只在 R1–R3、已登叛乱号的**直接**人工智能轨研究中，
  按向 3Q 门槛的推进比例，计入最佳飞船科技相对当前最佳替代的真实单步前瞻净差；
  复用 lookahead、按 EvalCtx 缓存，基线排除 int 防递归，不改资源单价/其他轨，不是 MCTS。
  1 的两组四种子零差异；4 时直接智能轨研究 2→24（201–220）、0→17（701–720），
  飞船科技 5→7、1→6，确实能启动该链。但 20 局配对 VP 6984/6910（基线 7072/6916），
  联邦 116/108（基线 115/106），R3科技 153/160（基线 156/152），R3联邦 48/43
  （基线 53/44），R3高级合计 1（基线 0）。合计 VP −94、联邦 +3、科技 +5、R3联邦 −6，
  首要目标未稳定改善且均分下降，不跑独立种子、不再扫倍率，保持默认关闭。
  另以其他 gain-tech-tile 响应为基准试算免费 int 研究（不是主行动，避免嵌套展开）：真实净出口未转正，
  201/701 各四局均与默认逐座位一致，新增 freeIntTechChainMult 与对应测试已完整撤回；
  不得把仅限直接研究的 intTechChainMult 直接套到 pending 响应。
  `bga-research-ranker.ts` 另输出研究前 QIC、叛乱号与后续主行动：73 个智能轨样本研究前全部不足 3Q，
  已登叛乱且不足 3Q 的 26 个（前三轮 19），未登叛乱的 47 个（前三轮 43）；已登叛乱样本仅 4 个在后续三个
  主行动内直接 3Q 拿板，但样本口径有 20/26 在后续对局中使用 3Q 拿板，未登叛乱样本后来也有 29/47 使用。
  **BGA `notifyAction` 只有 actionId，QIC 费用在相邻 `notifyGainTech` 等事件**；本地 `qicCostAt` 向后最多 16
  事件、遇同玩家下一 `notifyAction` 停止。此前只读 notifyAction.qicCost 得出的零 QIC 行动是无效口径，勿引用。
  多数人类智能轨决策时不能用既有叛乱号科技链解释，但确有提前攒 QIC 的长期序列；不扫 intTechChainMult，
  后续比较真实研究结算后立即新解锁的 QIC 行动，且不能把三行动窗口或后续相关性写成确定因果。
  对同一批智能轨样本补做全量合法主行动真实前瞻（不是只在六轨内比较）：人类选择仅 1/73 为模型全局首选，
  模型首选升级 22、导航研究 14、组联邦 10、Pass 7、建矿 7，其余分散；已登叛乱/未登叛乱样本的平均全局落后
  38.50/48.40。原始事件抽查确认有直接研究→下一主行动实验室→免费研究的跨行动序列，不是同学院行动误拆；
  全局分歧仍受人类快照组件不全影响，不拟合权重。下一步应先追踪 QIC 实际出口与可复现的两步净收益，
  不用“人类常爬智能轨”直接补偿所有 int 研究。
  `research.shipQicUnlockMult=1` 只针对 R1–R3 直接 int 主行动，真实结算研究后比较此前没有、现在立即可用的
  QIC 飞船行动与当前其他主行动的完整前瞻净差；不按 QIC 门槛预付未来第二步，不改统一 QIC 价格，已有行动不重复。
  有 2Q→3Q 真解锁、1Q→2Q 不预付、已用格/无穿梭机不计、其他轨不受影响及默认关闭回归。两批四种子
  201–204/701–704 共 8 局 32 座位 VP 与全部画像逐项一致：VP 1293/1253、联邦 20/23、R3科技 33/35、
  R3高级 1/0。真实立即解锁仍不是边际决定因素，保持默认 0，不扩样、不继续提高倍率；不能把后来登船拿板
  的人类序列强行折算为当前一步的奖励。
  `eval-qic-flow.ts` 逐步真实结算并统计 QIC 获得/支出、已有叛乱号时的库存及科技出口（含免费兑换）。
  1001–1012 的48座位只有1次在3Q可用时未拿科技（seed1008 Ambas R3 Pass），其最佳3Q分支 VP 58→68、
  R3科技3→4，但单例不加 Pass 惩罚。前三轮建矿补程支出58Q、探索补程33Q；已有叛乱号时仅4次从2Q继续
  支出（共8Q），多数支出发生在尚未登船时，不能全解释为挤掉当前科技格。逐点 `EXCLUDE_QIC_SPEND=1`
  反事实有正有负，Space Giants建矿120仍优于保留QIC的115，Taklons得分90优于保留后的78；
  seed1008 保留2Q可为72–80（原58），说明具体路线差异而非统一资源价问题。`EXCLUDE_REBELLION_2Q_SPEND=1`
  只在前三轮、已登叛乱且持2Q时过滤继续耗QIC的行动，同代码同种子12局配对：VP 83.8125→83.7292
  （48座位合计−4）、联邦1.2292→1.2708（+2）、R3科技2.0833→2.1042（+1），但两组3Q科技均0。
  不改变默认AI、不跑40局、不新增储备/Pass权重；供给链假设未被这个受控消融证实。
  `leaf.shipTechOptionMult` 是另一处缺口实验：已登叛乱号、科技格未用且不足3Q时，将虚拟3Q后的最佳真实
  科技选择静态分减去当前最佳其他主行动，按 qic/3 与剩余轮数折算净期权；直接可拿/已使用/默认0均不重复。
  不是递归前瞻，也不改资源单价，定向测试覆盖科技净优势、缺口比例、已使用与默认零增量。取1时
  201–204/701–704 共32座位的VP、联邦、R3科技/高级全部逐项零差异，未触及边际选择，不启用、不扩样，
  不再据此重开 intTechChainMult 或把静态净优势抬成固定科技溢价。
  未登叛乱号的 int 反事实也只得到异因个案：seed1005 Firaks 改 int 后62→111VP、联邦均2，但路线是保存知识后建PI并降级；
  seed1007 Xenos 为67→90VP、联邦0→1，确有int→登船→3Q长链；seed1009 Darkanians 为52→72VP、联邦均1，
  主要走实验室盖亚轨和普通盖亚计划。`FORCE_MAIN_TYPE=pass` 对四个独立导航根的复核为：
  1005 Firaks R1 Pass(booster9) 62→93VP、联邦2不变、R3科技1→2，但R2改为Pass则62→50VP、联邦2→1；
  1007 Xenos R1为67→97VP、联邦0→2、R3科技2→3；1009 Darkanians R1为52→51VP、联邦1不变。
  结果两正两负且助推器/后续路线不同，不能归因为人工智能轨前置或统一知识保存收益；不新增未登叛乱helper、
  研究机会成本或Pass权重，已有pass.tempoPenalty/researchAvailablePenalty负结果不重扫。`int-access-cf-*`与
  `research-save-cf-*`保留分支明细，单个反事实正例不等于默认策略改善。
  真实 LF 的 434 个 R1–R3 建矿样本（`bga-choice-ranker.ts`）费用全一致，静态/完整前瞻
  Top-1=60.4%/83.6%、前瞻 Top-3=99.3%；不能再据旧基础样本的命中率调参。
  修正研究映射后默认留出测试为 406/406 费用一致、60 个测试样本静态 Top-1=36；
  旧 434/1500 的样本筛选与命中率受其错误 nav/int/gaia 还原影响，不得作为新调参证据。
  `BGA_LOOKAHEAD=1 BGA_EARLY_ONLY=1 BGA_SHAPE_AUDIT=1` 会进一步真实结算每个建矿候选并比较
  近距/远距形状及后续四个主行动；434 样本两种形状汇总无差异，仿真剔除 0。
  人类/模型选择后已有联邦形状比例 45.4%/45.6%，后续组联邦样本中均为 78.6%。
  形状正增量样本随后联邦平均 1.08 卫星，无正增量为 2.17；模型在正增量组已有 84.6% 选择正增量。
  信号确有意义但现有模型已识别，不再靠加强形状分解决剩余差距；部分科技/对手信息仍不完整，不作拟合目标。
  对 `bga-lf-mines-1000.json` 再按“后续四个主行动内组联邦的建筑坐标”追踪分歧：42 个样本中，
  ≤2 卫星 27 个，人类选格/模型首选进入随后联邦均 13 个；5 个模型分歧的双方选格都不在联邦内。
  ≥3 卫星 15 个，人类/模型选格进入分别 6/7；3 个涉及联邦建筑的分歧也全在该组，唯一人类选格进入
  而模型未选的分差仅 0.243。没有“低排名奇怪选点随后成为低成本联邦关键格”的样例，未形成新估价假设；
  不再借长期前置之名重复加强现有形状、邻接电力或卫星成本权重。
  `bga-human-state.ts` 的 BGA buildingId 4..9=mine/TS/lab/AC1/AC2/PI（与引擎类型声明顺序不同），
  有定向回归；勿按常见升级顺序改成 PI/AC1/AC2。`bga-upgrade-ranker.ts` 当前仅 31 个严格样本、
  R1–R3 TS=2、PI=0，不能用来调 PI/AC 权重；但其行动映射已实证 7=AC1、8=AC2、9=PI。
  `bga-tech-flow.ts` 的 78 桌 LF、285 个三联邦玩家共882次 R1–R3 标准科技拿取中，techlf3（BGA42）
  后续四主行动含研究率80.2%（96例），tech1 为50.9%（116例）；只用于提出行动链假设，来源与局面不同，
  不按频率拟合科技片权重。`bga-research-ranker.ts BGA_TECH_ONLY=1` 严格排除同链免费研究，
  当前仅2个可完整还原的拿片后立即付费研究样本；techlf3案例人类导航在模型全局第3、落后7.67，
  随后飞船改造建矿正是模型第2候选，不能据此增加导航分。参考 `gaia-project` 的 `HeuristicMacroBot`
  与 `StrategyPlanMacroBot` 是单层宏估价而非 MCTS，但其 `evaluation.ts` 明确只支持固定二人挑战，
  四人会在 player2 抛错；未修改参考引擎，未将其当作四人性能证据。
  资源圣器不是通用前期日程：3+ 联邦组 R1–R2 仅 2 次 1k1o、1 次 3c3o，R3 圣器 0.38/人；
  早拿多为计分类，不再抬 earlyResourceBonus 或泛化资源圣器后续行动估值。
  历史 AI 对照使用了不同/旧口径，不直接横比；主要缺口集中在低发展座位。
  `bga-leaf-fit.ts` 用旧 2822 局**基础**样本、33864 个 R1–R3 快照按整桌 4:1 留出拟合纯线性叶估值：
  R3 终局 VP 留出 R²=0.495、联邦数 R²=0.395；但最终联邦<3 子组的联邦预测 R²=-2.624，
  ≥3 子组也为负，不能可靠指导最弱座位。相关系数不等于升级路径的因果收益，不接入生产权重。
  `eval-tempo.ts`（排除科技附带效果和免费响应）同时输出 `perSeat` 与 `perGame`，可用
  `GAIA_BENCH_FACTIONS`/`AUDIT_TURN_ORDER=1` 对齐其他审计。`avg` 已含4座位，故每座位须
  `report(games)`、每桌须`report(1)`；旧`perSeat=report(games*4)`多除了4，已修正并逐轮核对原始日志。
  修正后201–204每座位前三轮/全程主行动为14.0625/29.6875，**不是3.52/7.42，也不是回合推进bug**。
  `bga-fed-rhythm.ts` 已按行动链去重：`notifyAction` 只算一次主行动，同链建矿/升级/研究不重复，
  免费研究不另占主行动，并以 numShuttles 快照补探索；三联邦 LF 人类为 21.47/53.48（原始事件 29.50/70.45）。
  BGA 仍是 UI 级事件流，不用绝对数拟合。AI同池前三轮“行动”类5.375/座位，人类为9.80；建矿、升级、
  研究也有较小缺口。知识行动研究解锁仍可单独审计，不靠强迫延后 Pass 或泛化飞船奖励补足行动数。
  `boardAction.researchUnlockMult` 独立评价资源行动后新合法研究（与 futureUnlockMult 的建设期权分开，
  已有轨道不重复计，默认 0；1k+power1→4k 解锁与富资源零增量有回归）。0.25 的八局
  VP 79.875、联邦 1.125、R3 科技 1.6875，0.5 为 80.125/1.15625/1.6875
  （基线 80.3125/1.1875/1.71875）：研究次数增加但挤占建设与科技，不扩样、不启用。
  `AUDIT_POWER5=1` 另找出 26 个“当前无研究、power5 后新研究优于其他主行动”的状态（仅 2 次实际选择 power5）。
  seed701 Ambas 强制 power5 的真实分支为 165VP/3联邦（原 130/2），但 0.5 净差不足以改变原选择，1 倍才转为
  150/3；随机池 2001–2008 合计 VP 2690→2714（+24），联邦 37→35（−2）、R3科技 63→62、
  R3联邦 20→19。首要目标退化，未扩 40 局，`researchUnlockNetMult` 及递归保护已完整撤回，不默认启用、
  不再扫倍率。oreMine 与新 researchNet 曾相互把对方列为最佳替代而递归，单局耗时 103s；
  以后新增相互关联的解锁净差必须切断嵌套求值，不能只凭定向公式测试判断性能。
  `boardAction.incomeResearchMult` 另只评价轮首知识收入后才新增的研究（含种族基础收入，
  不与即时出口重复；totalIncome 已共享到 values.ts，默认 0，有零知识+收入补门槛与富资源零增量回归）。
  取 0.5 时 201–204 VP 82.375、联邦 1.25、R3 科技 1.50（基线 89.0/1.4375/1.625），
  701–704 VP 72.125、联邦 1.125、R3 科技 1.625（基线 71.625/1.0625/1.8125）。
  合计 VP −3.0625、联邦持平、科技少 5 块，未改善主目标，保持默认 0，不再扫延迟解锁倍率。
  `boardAction.incomeUpgradeMult` 只评价轮首矿/钱收入后才新增的升级，不重复即时出口（默认 0，
  有当轮不足、轮首真实可升及 power4/富矿零增量回归）。seed714 Ivits 从 26→71VP，R2换矿/R3升lab，
  但两批 20 局 VP 6571/6853（基线 7072/6916）、联邦 105/104（基线 115/106）、
  R3科技 159/155（基线 156/152）、R3高级 1/1（基线均 0）。合计 VP −564、联邦 −12、
  R3科技 +6、R3高级 +2；小批的 VP −26/联邦+2/科技+4/早高级+1不能外推，
  不进入独立种子，保持默认 0，不再扫该项倍率。
  `tech.incomeMult` 只缩放标准科技片的持续收入估值（默认 1，一次性片、其他收入与资源单价不变，
  有 tech6/tech1 定向回归）。取 0.75 的随机池四种子配对：201 批 VP −79、联邦 −1、R3科技 +1、R3联邦 +1；
  701 批 VP +95、联邦 +1、R3科技不变、R3联邦 −1，两批早高级均 0。合计 VP +16、联邦/R3联邦净不变、
  R3科技 +1，方向不稳定，不扩样、不扫其他倍率，保持 1。它不改变 `incomeOutletMult` 的收入后建设出口口径。
  `tech.incomeOutletMult` 与上述资源行动解锁不同：只在前三轮收入型标准片的 `scoreTechChoice` 中，
  真实apply当前来源、结清充能（拒绝仅用于中性仿真）、再结算一次totalIncome/art-pwt，比较新合法
  建矿/TS/PI/普通联邦相对当前同类最佳静态分的净差；不含实验室与科技递归。定向覆盖当前不能升TS、
  收入后可升、tech5信用不足与R4零增量，默认0。201/701各四种子配对VP −202/+146、联邦 −2/+2、
  R3科技 +6/+4、R3联邦 +4/+2、R3高级均0；合计VP −56、联邦净不变、科技+10、船−12，
  批次方向相反且首要联邦不增，保持默认0，不扩样、不扫倍率，不与旧incomeUpgradeMult混为一谈。
  `cappedResourceGain` 统一即时资源的 30c/15o/15k 上限与 Gleens QIC→矿增量，圣器沿用；
  `boardAction.capResourceGains=true` 可将研究板资源行动也改为实际增量（默认 false，有上限与真实 apply 回归）。
  直接启用时 201–204 VP 83.875、联邦 1.25、R3 科技 1.6875（基线 89.0/1.4375/1.625），
  701–704 逐座位不变；按主目标不采用，恢复后八局为 80.3125/1.1875/1.71875。
  即时上限更精确不必然优于发展期名义估值，不把它当成性能提升或继续扩大测试。
  另单独试验共享 `gainValue` 的 Gleens AC2 前 QIC→矿（不加其他族的库存上限）：
  同代码同入口重跑基线后，201–220 VP −16、联邦 −3、R3科技 +2，701–720 全零差异；
  独立 1001–1020 只含 Gleens 的四局 VP −18、联邦/科技不变。三批合计 VP −34、联邦 −3、科技 +2，
  14 个 Gleens 座位自身 VP −63、联邦 −3、科技 +1，已撤回。圣器及显式 cappedResourceGain 仍保留真实转换；
  不把该窄修与全局 capResourceGains 混为一谈，也不再单独推广到全部 gainValue。
  本次曾发现旧基线中非 Gleens 对局变化；同代码 A/B 验证这些对局应零差异，故弃用旧配对并以重跑基线为准。
  `totalIncome` 与引擎收入阶段一致：包含 `FACTIONS[p.faction].baseIncome`，LF Lantids 另计每轮 +1 power token；
  叶估值与延迟研究解锁共用该口径，不再在调用方手工补基础知识（有基础/LF 两变体及原延迟解锁回归）。
  201–204、701–704 共 32 座位 VP 与全部发展画像逐项零差异，属语义修正而非性能提升，不扩大跑批。
  `leaf.incomeMult` 独立控制局面收入 NPV（默认 0.5，行动分仍按全额新增收入，有独立消融回归）。
  取 0 时 201–204 VP 71.25、联邦 1.125、R3 科技 1.5625（基线 89.0/1.4375/1.625），
  701–704 VP 73.625、联邦 1.1875、R3 科技 2.1875（基线 71.625/1.0625/1.8125）；
  科技增加但 VP/联邦退化，保留 0.5，不再用去重假设替代实测。
  `leaf.incomeCapMult=1` 只在叶估值把下一次收入的矿/钱/知/QIC按真实库存上限结算，其他收入项与行动分不变；
  与 `boardAction.capResourceGains` 及全收入倍率去重不同，有14矿应收2矿仅得1矿和默认关闭回归。
  201/701各四种子显式镜像配对 VP −48/+4、联邦 +6/0、R3科技 +2/0、R3高级均0；
  合计VP −44、联邦+6、科技+2，只有单批驱动且均分不支，保持默认0，不扩样、不把库存上限改到行动分。
  `leaf.incomeMult=0.25` 的小批曾两批联邦+4、R3科技+2、早高级+1且 VP−35；扩至 20 局后，
  201–220 VP 81.5875、联邦 1.3125、R3科技 1.8875、R3高级 0.0375
  （基线 88.3875/1.475/1.975/0），701–720 VP 86.2875、联邦 1.30、R3科技 1.9375、
  R3高级 0.025（基线 84.4625/1.3125/1.7375/0）。合计 VP −398、联邦少14、PI/AC少11，
  仅科技+9和早高级+5，首要联邦目标显著退化，不跑独立种子。`0.75` 的小批在 201 VP−184、
  联邦−1/科技−4，701 VP+61、联邦+3/科技−1，方向不稳也不采用；保持 0.5，不再扫该项。
  `federation.planWeight=1,planExpansions=2` 在 seed702 的 Hadsch Hallas 个案 VP 51→67、联邦 0→1，
  但唯一联邦迟至 R6，未解决早期布局，不能作为启用已证伪全程浅层规划的依据。
  BGA 的 28 个 Hadsch Hallas 三联邦以上玩家均分 174.0，R1 高建筑仅 0.32、R3 为 1.00；
  `BGA_TRACE_RACES=7` 可读高分样例。高分样例常见先扩张再升级，并非固定早 PI；
  但既有 40 局 AI 审计的高联邦组更常推迟 TS、首 TS 前矿更少，不能据同族少数样例降低 TS 价值。
  `hadschPiValuePerRound` 补齐 PI 后持续兑换的叶估值：按相同 ResourceGain 比较 PI 与全族通用
  兑换的 raw 分，取每轮最大实际节省，仍乘统一 piAbilityMult，不改资源单价/PI 静态权重。
  当前 10 个 Hadsch 样本 9 局逐座位一致，205 全桌 VP −2、Hadsch +1，联邦/科技无目标性变化；
  作为真实能力语义修正保留，不扩样、不宣称性能提升，也不能据此再抬 piUnlock。
  `pass.tempoPenaltyPerRound=1` 的八局 VP 78.15625、联邦 1.09375、R3 科技 1.71875
  （基线 80.3125/1.1875/1.71875）：VP/联邦下降而科技不变，保留 1.5，不再上下扫 Pass 惩罚。
  `pass.tempoPenaltyPerRound=3` 的 201–204 VP 80.1875、联邦 1.3125、R3 科技 1.375，
  均低于当前 1.5 的 84.0625/1.375/1.5；不进入 20 种子验证，不能靠强迫延后 Pass 补足行动数。
  `eval-federation-rhythm.ts` 补充 Pass 可行动性：480 次 Pass 仅 14 次仍可升级、66 次仍可研究，
  建矿/联邦机会依旧稀少；不能再用“首次 Pass 轮次”比较（双方均为 R1）。窄口径
  `pass.researchAvailablePenalty=2` 只惩罚仍有合法研究的 Pass（默认 0，有轨道全满回归）：
  201–204 VP −38、联邦 −1、科技不变，701–704 逐项零差异。可研究时 Pass 多数是合理取舍，
  不扩样、不扫倍率，保持默认 0，不再以任何形式强迫延后 Pass。
  `lookahead.topK.pass=2` 只放宽 Pass 推进片仿真：201–204 VP −74、联邦不变、R3科技 +1；
  701–704 VP +5、联邦 +1、科技不变，合计 VP −69、联邦 +1、科技 +1。四局 96 次 Pass 虽有 12 次
  漏掉全量前瞻最优推进片，放宽后仍无目标改善，保持 1，不扩样、不继续单独放宽 Pass 候选。
  旧基础样本三联邦人类 R1–R3 普通盖亚计划 0.86 次/人，AI 约 0.18 次。补算延迟成矿的收入/新类型/新扇区后，
  0.5 折算在 201–204 逐局不变；1.0 小批 VP 86.0625，但 201–220 为 87.5625/1.375/1.825，
  相对仅保留 Space Giants 修复的 87.85/1.4375/1.825 无增益，R3 高级仍 0，已撤回。
  `eval-development-rhythm.ts` 的 R3 对比：人类三联邦玩家 5.27 矿、1.03 次普通盖亚计划，AI 约 2.84 矿、0.05 次，
  实验室数量却接近，不能再从实验室侧寻找统一溢价。`eval-gaia-opportunity.ts` 找到 38 次普通盖亚机会、仅执行 4 次，
  其余多数与最优行动差距很大，不是单纯回收估值能补齐的。`leaf.gaiaRecoveryMult` 将 R1–R5 盖亚碗 token 的
  下轮回收估值独立出来（默认 0.5）；R6 不再回收、不给该项库存价值，有倍率与 R6 回归，且当前默认在
  201–220/701–720 与旧行为逐座位一致，属语义修正而非性能提升。0.75 两批 VP −65、联邦 +2、科技不变；
  1.0 两批 VP −55、联邦 +5、科技 +1，均不采用，不再扫回收倍率。
  最近未选盖亚机会仅 3 个差距 ≤7（0.53/3.14/3.53）。`gaiaProject.base=14` 定向覆盖这些边际案例，
  209–214 合计 VP −48、矿 −5、联邦仅 +1、R3科技不变；翻转的 Lantids 自身 VP −35。
  弱机会不值得用统一基底强翻，保留 base=10，不再扫启动价值或叠加立即/延迟成矿收益。
  `AUDIT_GAIA_MINES=1` 另审计“当前无盖亚机→盖亚轨实际发机→新合法小行星”：201–204/701–704
  共136个候选，41/44个新矿静态净分为正，但研究实际选取均0；距全量首选≤5的仅1个，最近约3.70，
  其余多数差距>15。不能把新矿高分直接归给研究，也不新增盖亚机小行星期权权重或两步链。
  `current-independent-3001`（20个新种子，显式镜像）当前默认84.2VP/1.2875普通联邦/R3科技1.975/
  R3高级0.0125，与历史85.2/1.35同量级，非新默认提升。MCTS两组20局及加深预算旧负结论仍有效，
  不因近期纯估价消融无增益而重复旧MCTS实验。
  `bga-fed-rhythm.ts` 另按 fedTokenId/actionId/qicCost 统计 R1–R3 科技来源：旧基础样本三联邦人类约 2.17 块/人
  来自升级类入口（AI 为 1.625）；充能行动片占人类拿板 21.7%，AI 仅零星选择。
  修正后的 LF 3+联邦人类 R1–R3 升级目标（每座位）：TS 3.158、Lab 1.961、PI 0.516、
  AC1 0.323、AC2 0.112；当前 AI 的 AC1/AC2 为 0.0875/0.125，主要差距是 PI/AC1 而非 AC2，
  不再引用旧基础样本的“人类 AC2 0.529、AC1 0.072”当作扩展证据。
  但给科技片免费充能叠加 leech 阶段倍率后，20 种子 VP 85.8875、联邦 1.3375（基线 87.25/1.4），
  R3 科技 1.8375（基线 1.8125）、高级仍 0，已撤回，不能靠简单倍率复制人类选片偏好。
  `eval-tech-choice-audit.ts` 的 201–220 候选统计：tech9 出现 183 次、选取 0 次，tech8 为 35/148。
  `tech.tech9ActionMult` 仅缩放 tech9 特殊行动 NPV，不缩放覆盖门票或其他科技片（默认 1，有定向回归）。
  取 2 时两批四种子的配对合计 VP −25、普通联邦 −3、R3科技净不变；201–204 的 tech9 选取变为 6/29
  且确有多轮实际充能，仍未形成发展收益。保持 1，不扩样、不再扫倍率；power4 是 4魔力→7钱，
  按当前价仅约 −0.2，不是 7魔力换钱的漏洞。建筑数量要看 R3 面板快照（AI TS/lab 接近人类），
  不能把 BGA 升级事件数直接当作贸易站净增数。
  `bga-tech-flow.ts` 对 78 桌 LF 的285个三联邦玩家追踪882次前三轮标准科技：拿 tech5 后四个主行动内
  组联邦43/65（66.2%），其中首联邦39/65（60.0%）；拿片时已持有联邦均0.231，且实际案例是先升实验室拿片、
  下一主行动才组联邦，不能把相关性当成科技片自动造联邦。`eval-tech-flow.ts` 用相同主行动口径审计AI：
  随机1001–1012与固定池201–208合计175次科技，其中 tech5 28次、后续首联邦5/28（17.9%），
  建矿12/28、研究20/28，较人类更多爬轨而没有兑现形状；tech8 为55/175（人类121/882），也不直接调权。
  两批AI均没有三联邦座位，不能假装与人类高联邦子组同分布。seed1001 Darkanians 固定 sci 轨反事实
  tech8→tech5 为43→59 VP、联邦均0，前7个主行动相同，分歧在R2资源/TS链而非立即组联邦；
  tech5/sci→eco 才改变联邦数。故不新增 tech5/tech8 固定分或收入倍率，后续须查真实联邦形状缺口。
  `tech-shape.ts` + `eval-tech-flow.ts AUDIT_SHAPES=1` 的完整引擎状态审计：1001–1012 的11个 tech5
  局面全部尚未持联邦，单组/双组形状无一达到7电，最佳双组平均3.45电；10次升级均只有一座TS，
  同科技/同轨道的另一落点为0，不能新增“保留每个升级hex”开关。人类65次 tech5 后续43次组联邦的
  **实际通知**平均1.884卫星/2.907建筑。BGA `notifyGainTech` 不含原子完整地图，最近的 args.map 可能早于
  多次升级，曾据此估出与随后0卫星联邦矛盾的形状，已撤回人类侧近似快照估计，不得把该数据当真实局面。
  目前证据支持继续查拿片前后的建设与形状兑现，不支持固定科技权重、收入倍率或升级落点剪枝改动。
  `eval-counterfactual.ts` 新增 `ROOT_TECH`、`FORCE_MAIN_TYPE` 与 `AUDIT_CHARGE`。固定 tech5 拿板后的两个有效根：
  1001 Geodens 原94VP/1联邦，两种建矿替代为69/67、联邦均1；1002 Hadsch 原77/2，建矿-5,0 为101/2，
  建矿-3,-1 仅74/1。正例下一主行动仍能升同一实验室，随后拿 art-3k1q，而非放弃科技；负例没有此共性，
  不加建矿或实验室固定分。邀约审计中 Itars 的II区充足、可实际充入2点，没有“名义邀约高于实际容量”的证据，
  不改 chargePenalty。圣器静态2.7也正确：3知识×2.5 + 1Q×4 + 早资源3 −（5枚I/II豆×2 + 1枚III豆×1.8）=2.7；
  不弃6点按3点计费，不重扫已有负结果的 earlyResourceBonus。下一窄假设是比较建矿后**仍立即支付得起**
  实验室的两段真实结算，让无后续可支付的负例保持原排序；不得扩张成通用深搜或固定 mine→lab 日程。
  `lookahead.mineLabChain`（默认 false）实现了上述 R1 窄实验：复用 `upgradeContinuations`（参数已泛化为 Action），
  最多比较两个真实实验室载荷，以建矿静态分 + 升实验室后的叶值替换原叶值，允许对手充能 pending，
  不展开其他 pending/主行动；有默认、R2 与支付不起实验室的隔离回归。201–204/701–704 的32座位全部零差异，
  目标 seed1002 也不变。`AUDIT_MINE_LAB=1` 显示正例建矿前瞻195.0966→203.0466，仍低于直接实验室274.0883；
  不可支付的另一矿保持189.2876。故不追加第二行动静态权重、不进入大样本、不启用，停止 mine→lab 链方向。
  新一轮低分座位扫描（1005/1006，各5个R1–R2根）没有替代行动提高联邦数：1005 Firaks nav→eco 为62→95VP、
  联邦均2；同局首艘 eclipse→Pass 为62→93、联邦均2；1006 Firaks power4→power3 为59→92、联邦均1。
  `AUDIT_THIRD_SHIP=1` 核实1005是**首艘**而非第三艘，资源0矿/7钱/0知/0Q，第三高级槽不相关；
  `AUDIT_RESEARCH=1` 记录真实轨道与后续，eco路径随后仍升TS/爬nav，不是简单“eco永远优于nav”。
  这些收益夹杂后续路线分叉，不支持第三船/首船惩罚、资源单价、power3/4或导航/经济固定权重的再扫描。
  下一步用训练种子与留出种子分析分支残差，避免继续由单例驱动调参。
  academyBonus、shipSpecificMult、低探索价值及独立种子奖励均未稳定改善目标，保持默认 0/原值。
  `eval-high-building-coach.ts` 进一步做强制日程消融：R1–R3 合法就建首座 AC2 时，
  201–204 VP 81.5、联邦 1.3125、R3 科技 1.6875（基线 84.0625/1.375/1.5）；
  强制早 PI 更差，仅 73.875/1.0625/0.9375。高电力不足不能靠强制提前建造解决，停止该路线。
  另按用户建议单独验证 **R1 可支付 TS→PI 整链优先**（`eval-high-building-coach.ts r1pi`）：不是旧版
  R1–R3 强制日程。40 局 VP 76.03125、联邦 1.48125、R3 联邦 0.80625、R3 科技 0.90（两批基线
  87.15/1.425/0.6125/1.85625）：R3 联邦确实提高，但最终联邦只微增且科技/均分大幅退化。
  各族方向不一致，不能按小批 HH/Geodens 成功案例做白名单。再用前两轮 PI/学院计分或 PI 距离终局
  过滤（`r1pi-board`），201–204 VP 83.5625（基线 89.0）、701–704 VP 75.375（基线 71.625），
  仍方向不一致，不扩大测试。R1 PI 不能当通用高下限日程，保留正常局面估价。
  旧基础样本曾显示 R1 PI 与更多科技并行；修正后的 LF 样本中，101 个 R1 PI 玩家
  VP 167.9、联邦 3.38、R3 科技 3.07、首联邦 R2.45，151 个 R1–R3 无 PI 玩家为
  169.1/3.64/3.62/R3.12；47 个 R1 AC1 玩家 R3 科技 4.06。选择偏差仍不能当因果，
  但既不应固定抢 PI，也不能在 PI 后停止补科技；保留正常局面估价。
  学院升级口径以引擎为准：**普通族 lab→AC1/AC2；Bescods TS→AC1/AC2、lab→PI**。
  统计两种学院必须同时覆盖贸易站/实验室两种文本，Bescods 的 TS→AC1 不得当作普通族路径。
  人类 R1 AC1 47/312、R3科技 4.06；当前 AI 为 4/160。201–204 的 4 次 AC1 合法机会有 3 次
  已是全量前瞻最优，701–704 仅 2 次（R3），不是简单的合法时误选。`r1ac1chain` 只对 Bescods
  `upgrade.ac1IncomeMult` 只放大 AC1 实际知识收入增量（默认 1，不改统一知识单价或 AC2，有隔离回归）。
  2 的两组四种子合计 VP +27、PI/AC +4但科技不变，扩样后 201–220 VP 6994/联邦114/R3科技156/PI-AC91
  （基线 7072/115/156/96），701–720 VP 6933/联邦104/R3科技151/PI-AC88
  （基线 6916/106/152/78）。合计 VP −61、联邦 −3、科技 −1，PI/AC +5、R3高级为0；
  更多学院没有转成主目标，不跑独立种子、不再扫倍率，保持 1。
  强制可支付的 R1 TS→AC1 整链，201 批完成 2 次但没有增加 AC1 总数：VP 1399→1388、联邦 21→20、
  R3科技 26→28、早高级不变；701 批零行为差异。不扩样、不加入生产日程，不再重开固定 AC1 路线。
  seed702 的 MCTS Hadsch Hallas 从 51VP/0联邦到 176VP/3联邦，首个分歧是 R1 先探索 Eclipse、
  R2 AC2/首联邦，而非不同开局落点；但 40 局 R1 使用小行星行动的 16 个座位仅 1.31 联邦，
  不能用该个案给早 Eclipse/小行星或早 AC2 加通用溢价（已有强制 AC2 负结果）。
  强制实验室先行（`r1pilab`）却因资源不足没有建成任何 R1 PI，不能靠禁令复制。`upgrade.postLabPiBonus`
  只在已有实验室且前三轮生效，默认 0；12 的两组四种子零行为差异。20 局审计仅 17 次合法候选，
  中位落后约 31，故试 30：201–204 VP 87.375、联邦 1.375、R3 科技 1.5625（基线 89.0/1.4375/1.625），
  701–704 VP 71.5625、联邦 1.125、R3 科技 1.5625（基线 71.625/1.0625/1.75）。VP/科技退化且
  联邦方向不一，不扩大测试。默认 AI 在合适局面已自然 R1 PI，不能用固定日程或统一加成替代判断。
  `upgrade.followUpMult` 另实验 TS 后资源可继续升实验室/PI 的最佳后续静态分。0.25 全程版
  201–220 VP 83.5125、联邦 1.325、R3 科技 2.0125（基线 89.30/1.5375/1.975），701–720
  VP 86.675、联邦 1.4625、R3 科技 1.95（基线 85.00/1.3125/1.7375）：701 净改善但 201 大幅退化，
  合并不采纳。限 R1–R3 后两组四种子 VP 77.75/81.25（基线 89.0/71.625），仍不稳定。
  `followUpRelative=true` 改为只比较各 TS 相对最佳后续链的差异、最佳不加分，配合同等轮次，
  两组四种子逐座位完全不变；说明现有 TS 落点没有明显后续链缺口，不再调整倍率或轮次，默认全关。
  后续反事实追踪发现另一种机会成本：先建矿再升 TS 可能只剩 1 矿，无法接实验室；
  `mine.techChainLossMult` 只在 R1 普通建矿使现有 TS→lab/PI 的真实后续行动失去支付能力时扣分，
  沿用 `bestCurrentTsFollowUp` 的真实结算，不递归规划；特殊免费建矿不按普通建矿重复扣费。
  有耗尽/充足/无 TS/特殊入口/轮次回归，默认 BASE=0，EVAL_OVERRIDES=0.5。
  201/701/1001 三组各 20 局配对分别 VP +106/+139/+12、联邦 −2/−1/−1、R3科技 +2/+11/+4；
  合计 VP +257、R3科技 +17、联邦 −4（333→329），R3联邦 −4，早高级不变，三联邦以上座位 7→8，
  平均耗时约 +16%。作为 VP/前中期科技的小幅改进保留，**不是三联邦突破**；
  后续若回退，不能把旧的 TS 后续静态分绝对奖励与这项建矿机会成本混为一谈。
  `techChainLossMaxRound` 默认 1，有 R2 边界与 R4 豁免回归。扩大到 R3 后，201/701 各 20 局
  相对 R1 版合计 VP −195、R3科技 +3、联邦 +1、R3联邦 −2，201 小批的正向波动未复现；
  保持 R1，不扩样、不再扫轮次窗口。
  `upgrade.followUpNextRound`（默认 false）在 TS 后续主行动前用 `totalIncome` + 引擎
  `applyGain` 结算一次轮首收入（含 art-pwt 直接 III 区），修正同回合近似，有收入恢复支付能力回归。
  201/701 各 20 局合计 VP −119、联邦 −2、R3科技 −6，尽管 R3联邦 +4、早高级 +1，
  仍不启用，不与旧 followUpMult 叠加。超额电力审计的 968 次实际建矿/升级中，
  没有一次继续堆到已达门槛但未成形的分量，不增加超额电力惩罚。
  `upgrade.replacedIncomeMult` 默认 0：普通/飞船升级可在 1 时扣除被替换建筑回面板的真实收入损失，
  覆盖空格第三矿与不同 TS 收入格；旧近似只算新建筑揭开收入。201–204/701–704 同代码配对 VP 1340/1180
  （旧口径 1361/1247），联邦均 20/22，R3科技 24/29（旧 23/34），R3联邦合计 +4、早高级均 0。
  净收入语义更精确却未改善主指标，不扩样、不启用，保留可选消融与回归，不再扫该倍率。
  `upgrade-chain.ts` 共享 TS 后续真实结算；`lookahead.upgradeChain`（默认 false）另把 TS 的终端
  替换为最佳后续实验室的真实叶值（最多两候选，可配收入预览，有定向回归）。默认路径决策日志逐项一致。
  与 followUpNextRound 联合启用后，两批四种子合计 VP −131、联邦 −1、R3科技 +8、R3联邦 +7，
  耗时约两倍；早发展增加但全程不划算，不启用、不扩样。不能把这写成已解决 TS 链估值。
  在新默认上复跑反事实，seed202 Geodens 的直接 TS 分支前瞻低约 11、整局 VP +61/联邦 +2；
  但联合启用旧 `upgrade.followUpMult=0.5,followUpMaxRound=1` 后，结果与未建 R1 建矿机会成本时完全相同：
  201/701 两批四种子合计 VP −101、联邦 −3、R3科技 +4。没有协同收益，不再启用旧后续奖励；
  当前建矿机会成本保持 R1/0.5，不能把另一个负结果混写成它的退化。
  独立3001批低发展座位的前三轮中，零联邦座位均仅2矿却有4.56次升级；定向反事实 seed3008
  Darkanians 首TS改建矿为48→86VP/1→2联邦，seed3009 Geodens为65→89/0→1，但Hadsch、Taklons并不
  同向，不能转成固定建矿溢价。`upgrade.beforeExpansionPenalty`（默认0，有首升级豁免、扩张后、后期
  与关闭回归）仅R1–R3已有TS/lab但仍只有开局矿时惩罚继续TS/lab。40的两组四种子显式镜像配对：
  201批VP−160/联邦+12/R3科技−26，701批VP−56/联邦+2/R3科技−36，R3高级均0；联邦增加以科技
  断档为代价，不扩样、不扫倍率或增加豁免，保持0。测试原地改轮次须换状态，避免无配置EvalCtx旧阶段缓存。
  `upgrade.firstTsCatchUp=6` 只给第 5 座起每座可升级矿且未有 TS 的首 TS 追赶估值
  （小行星/附加矿不计，后续 TS 不重复，默认 0）：源自随机 seed210 Geodens 七矿零 TS 的定向审计。
  201–220 VP 88.7875、联邦 1.5125、R3 科技 1.9875（基线 89.30/1.5375/1.975）；
  701–720 VP 85.9375、联邦 1.275、R3 科技 1.7625（基线 85.00/1.3125/1.7375）。
  合计 VP +0.2125、科技 +0.01875 但联邦少 5 枚，201 批 VP/联邦同退，不采用，不再扫首 TS 日程权重。
  `eval-counterfactual.ts` 只在根节点强制一个不同主行动，后续仍由同一纯估价策略打完，不是生产 MCTS。
  seed201 同分 TS 落点整局 61/104 VP，随后实验室候选前瞻仅低 1.074 却 VP +20/联邦 +1/R3科技 −1；
  seed701 另有 R1 TS 分支前瞻低 12.096、实际 VP +83/联邦 +1/R3科技 +3，说明仍有长期估价缺口。
  `upgrade.locationRoomMult` 复用建矿周边可殖民格计数，默认 0，有相同电力不同邻域的定向回归。
  绝对加分 1 时两批四种子合计 VP −67、联邦 +1、R3科技 +1（TS 增、矿减且批间方向相反）；
  改为只相对同类升级最佳位置扣减后，合计 VP −46、联邦 −3、R3科技 −2。保持 0，不扩样、不扫倍率；
  反事实个案可用于提出假设，不能证明邻域加分就是缺失机制。
  `eval-geodens-economy.ts` 的 106 个 R1–R3 TS 机会中 38 次已是最优，未选案例多次只差 0.18–4.37。
  本地 `eval-geodens-ts-ablation.ts` 只给 Geodens `tsBonus=12`：两批 Geodens VP −24/−54、联邦各 +1，
  TS 数仅 +1/0，整桌 VP +11/−8。加权并未稳定增加 TS，且目标族均分大降，不采用、不再扫该族倍率。
  当前固定池 Geodens 201–208 R3为3矿/1.75实验室/0.75联邦但终局仅1.25联邦，701–708为2.25矿/
  2实验室/0.625联邦、终局1.125；人类三联邦同族R3为6.16矿/1.20实验室。`mine.factionBase.geodens=12`
  仅提高该族建矿布局权重（保留newPlanetType=5）：201批 VP 79.125→71.875、联邦1.25→1、R3科技
  2.25→2.125，R3矿3→3.375、实验室1.75→1.375；701批 VP 88.75→87.50、联邦1.125不变、
  R3科技2.25不变，R3矿2.25→2.125、实验室2不变。合计VP −68、联邦−3、R3科技−1，扩张数量变化
  未转成最终发展，不采用、不扩样、不再扫该族建矿权重，不能把人类建筑数量当固定日程。
  `probe.ts` 默认固定族池；诊断随机跑批座位时必须显式传同序列 `GAIA_BENCH_FACTIONS`，
  不能把固定池同名座位当作随机局中的种族。
  建矿特征的邻接/2 格电力比例只用于提出假设；桥接倍率正负消融均不提升联邦，不能硬套人类比例。
  BGA 研究数组快照实证 `research[1]=terra`、`research[2]=nav`。`bga-choice-ranker.ts`
  已实证行星/建筑编号与坐标，补全卫星、盖亚机、空间站，统一玩家 ID 类型并排除建筑数不符的快照；
  37193 个有效建矿决策的实际费用与引擎全部一致。约束残差（2 格未入联邦 pv、最近距离、盖亚星）
  留出集 Top-1 54.2%（现有估价 49.1%），但 4 种子实战 VP 77.1、联邦 1.25（基线 82.0、1.44），
  不推广；`mine.humanResidual` 三项默认 0，不得仅凭离线排序命中率启用。
  `BGA_LOOKAHEAD=1 BGA_EARLY_ONLY=1 BGA_EVAL_LIMIT=300` 可将建矿候选补做真实前瞻，逐样本记录
  静态分/前瞻值。`humanState` 只还原部分科技/计分/飞船信息，百分比只用于找差异，不能当拟合目标或直接调权。
  **本轮以前此脚本输出的前瞻命中率（88.3%/83.2%/83.4% 等）与分歧案例均作废**：
  `scoredActions` 已按模型分排序，旧脚本却把第一项当作人类原始选择；并非候选过滤导致。
  现记录 `chosenHex`，前瞻排名/分歧样例都按真实坐标匹配，且剔除不在引擎候选的目标。
  修正后 159 个 R1–R3 严格样本缺失目标=0，静态/前瞻 Top-1=59.7%/66.7%、Top-3=94.3%/96.2%；
  首联邦前 115 样本 Top-1=60.0%/68.7%。静态排名与按原候选序保存的形状数组不受此 bug 影响；
  曾误报的 Nevlas 建矿坐标 2,-4 实为模型候选，人类实际为 -6,5，不得用错位案例加联邦分。
  `humanState` 另可用 `args.players` 的真实 raceId 替换对手占位族（其他调用方保持原默认），并恢复目标玩家
  已知的标准科技 tech1–9/40–42；高级片、被覆盖片或未知编号一律返回 null，不猜 BGA 高级片映射。
  修正后 R1–R3 建矿样本149（另10份建筑不完整、1份费用不一致剔除），前瞻Top1/Top3=64.4%/96.0%，
  与原66.7%/96.2%接近，不支持新增统一选址权重。`bga-human-state.test.ts` 有真实族/标准片/高级剔除回归。
  `bga-upgrade-ranker.ts` 同口径38样本、载荷/仿真剔除0，可用 `BGA_UPGRADE_OUT` 导出；严格拿片后立即
  付费研究仍仅2样本。低命中率仍受对手面板、高级片与部分地图时序不完整影响，只用于提出下一步假设。
  升级候选默认跨目标建筑：21个前三轮实验室中模型19次首选TS，不能说成实验室选址错误；
  `BGA_SAME_TARGET=1` 限定同目标后21/21与模型首选一致，但平均仅1.1个可负担候选，既不能证明选址
  已解决，也不支持增加实验室落点权重。四项后续联邦窗口中人类/模型建筑入联均2次，样本不足。
  `leaf.fedGroup2Mult=0.5, fedGroup3Mult=0.3` 的两组 4 种子实战为
  201–204 VP 84.3125、联邦 1.4375、R3 科技 1.625（基线 83.375/1.4375/1.625），
  701–704 VP 71.3125、联邦 1.0625、R3 科技 1.875（基线 71.375/1.0625/1.875），
  没有稳定实质改善，不进入 20 种子验证，保持 0.35/0.20，不用离线命中率替代实战。
  `eval-action-audit.ts AUDIT_MINE_FEDERATION=1` 实测“建矿→同格TS→≤2卫星新联邦”：
  201/701各四种子共4个机会，1个已选，其余 mine 候选落后 6.008/35.041/37.398；
  频次太低且多数不具边际竞争力，不实现新生产链。
  已复核 `bga-upgrade-ranker.ts`、`bga-research-ranker.ts`、`bga-power-choice.ts`：均按原始行动载荷/
  stableStringify 匹配人类行动，无同类排序错位。修正后的形状审计中，人类建矿近/远期形状正增量均27.0%，
  模型首选为30.8%；首联邦后两者均22.7%。后续成联样本的正增量虽更高，但模型并不系统性低估形状，
  不据此重开 bridgeReadiness/futureShapeReadiness 或增加统一选址分。快照科技等仍不完整，只用于排除假设。
  `FOLLOW_UP_AUDIT=1` 的最新 20 局中，第二联邦 36 次合法机会全部执行，第三联邦 4 次也全部执行。
  单独把 fedGroup2Mult 提到 0.7：201–204 逐项零差异，701–704 VP +6、联邦/科技不变。
  没有目标增益，保持原权重，不再扫第二簇倍率。
  `eval-action-audit.ts <seed> <games>` 对 AI 每个座位的正式主决策比较实际选择、静态 Top-1
  与全量候选前瞻 Top-1，标记被 topK 剪掉的实际/全局最优；先看是否误剪，再分析跨行动估值。
  201–220 的 2976 个主决策中，实际为全量前瞻 Top-1=94.6%、静态 Top-1=60.3%；前三轮
  前瞻 Top-1=95.0%，建矿=98.5%，实际行动被剪枝=0。少量被剪掉的全局最优集中在 Pass 推进片、
  联邦标记与重复等价候选，不能据此泛化提高 topK（已有负结果）；后续优先核对升级/科技的差异。
  其中 Moweyds 有两例 PI 的全量前瞻显著高于实验室，但大量实验室+科技组合耗尽了 upgrade topK。
  `lookahead.preserveUpgradeTargets=true` 可额外保留每种目标建筑的首选（不泛化提高 topK，默认 false，
  有“只留每种目标最高分”的定向回归）。201–204 VP 82.0625、联邦 1.4375、R3 科技 1.625，
  701–704 VP 73.3125、联邦 1.0、R3 科技 1.8125；两批方向不一致，联邦/科技未提高，
  不进入 20 种子验证，保持默认 false。完整前瞻只是同一估价模型的排序，不等于真实最优，
  需结合人类后续行动与实战，不为单个异常样例强开 PI。
  `AUDIT_PRUNING=1` 按目标建筑计算“全量最优被剪掉且高于实际选择”的代价：201–204 仅4例
  （lab/TS，均非前三轮）；701–704 为17例，含 AC1/AC2/lab，几乎都在后期，没有早期 PI 剪枝证据。
  `lookahead.upgradePayloadCap=2` 限制同落点/目标建筑/轨道的载荷数、保持域 topK 不变（有不同轨道
  与目标建筑的回归）。201–204 合计 VP +1、701–704 合计 VP −56，两批联邦与 R3科技均不变；
  未改善主目标，默认 0，不再缩小载荷上限或据此重开 preserveUpgradeTargets。
  `lookahead.pruneIvitsSpaceStations=false` 是更窄的候选保留：只让全部 ivits-sp 落点进入同一层前瞻，
  其他特殊行动 topK 不变；BASE=true 保持旧行为，关闭时有不放宽其他特殊行动的定向回归。来源是
  多次全量前瞻更优的空间站被静态近似同分候选剪枝，非给空间站增加固定价值。两小批合计 VP +37、
  联邦 +2、R3科技不变；2001–2040 为 13562→13604 VP、196→202 联邦、R3科技314不变，
  独立 1001–1040 为 13616→13597 VP、215→217 联邦、R3科技328不变。两批80局合计
  **VP +23、联邦 +8、R3科技642不变**，Ivits 自身联邦25→30、VP1219→1203；第二批 VP 小降，
  不宣称全样本稳定提分，但符合联邦优先且不损科技，纳入 EVAL_OVERRIDES=false。不是泛化提高 topK。
  `AUDIT_NAV_MINES=1` 检查导航升轨后的新可负担矿：201–204 的3个正净值机会全部实际选择，
  701–704 为0，不加导航解锁分。`ROOT_POWER=power4 FORCE_POWER=power1` 的两批实际 power4
  决策点均无可合法替换的 power1，不是即时二选一错误；`FORCE_SHIP_UPGRADE=ship-upgrade-mine-ts`
  排除实际已选后两批均无遗漏，低使用频率来自机会不足，不新增加成。
  `lookahead.pruneLostPlanetChoices` 保留同类 L5 落点消融：关闭时普通 research、upgrade/gain-tech-tile
  与 ship/qic-action 中实际带 hex/lostPlanetHex 的候选全部进入同一层前瞻，普通研究不放宽；BASE=true，
  有各入口保留及普通研究不放宽的定向回归。201–204 VP 1210→1183、联邦25不变、R3科技24不变；
  701–704 VP 1275→1298、联邦24→25、R3科技25不变。合计 VP −4、联邦仅+1，方向不稳定，
  不进入40局复验、不纳入 EVAL_OVERRIDES，保持默认 true；不得据此重开已证伪的 lostPlanetShapeMult 或泛化 topK。
  `AUDIT_UPGRADE_FEDERATION=1` 会真实结算升级，筛选前四轮且不足两联邦时把最少卫星降至≤2的候选。
  201–220 共 30 个决策点，13 个实际选择该类升级，21 个随后四主行动内组联邦（平均 1.95 卫星）；
  大分差替代行动随后也能组联邦，不支持统一升级奖励。`preferred[].kept` 才表示被 topK 保留，
  `actualPruned/bestPruned` 是其反向；`AUDIT_DECISION_CHECK=1` 复核输入状态未被修改且实际选择同前瞻。
  `AUDIT_BUILD_FEDERATION=1` 另含普通矿与 Eclipse 小行星，`AUDIT_SEAT=<座位>` 可限定座位，
  并打印每次实际建设后的最少卫星与全部≤2卫星候选。seed702 的 Hadsch Hallas（座位2）全程0联邦、
  终局17电/10分量：R1–R2 的6次建矿/升级/小行星结算后连一个≤2卫星候选都没有，R3最少需求已达7；
  这些建设均是全量前瞻Top1，不存在被低估的低成本成形候选。问题在早期布局的长期累积，
  不能据此重开已证伪的单步形状加权或统一升级奖励。`AUDIT_BUILD_FEDERATION=1` 的两批八局进一步
  按实际行动分组：201 批14个候选全为升级，701批仅1个普通矿、4个飞船行动、14个升级；
  没有出现研究/资源行动挤掉≤2卫星建矿的模式，两批最优低成本建设均已被选中（最小分差0），
  不要再给重复升级统一罚分。此口径只证明当前机会已识别，不能代替更早期布局评价。
  `bga-upgrade-ranker.ts` 已扩到实验室载荷：同学院口径还原科技差集、船上来源与附赠研究，
  并可用 `BGA_TABLE=<id>` 限定一桌；普通非导航科研可跨过，导航/地图变更仍排除。
  78桌36个严格Lab样本中21个在R1–R3，但对手科技等仍不完整，命中率只用于提出假设。
  同建筑同科技片的附赠研究样本只用于提出等级/后续链假设；旧 eco/sci/gaia 错序下的 int/eco 频次不再引用，
  不据此调整轨道权重。
  `lookahead.upgradeOrderMult`（默认0）双向比较实验室→TS与TS→实验室的真实两段结算，不启用旧upgradeChain，
  对手邀约统一拒绝。人类Firaks桌921297446的实验室先行被模型TS先行替代，但两段对照为231.08对280.85，
  TS→实验室差距反而更大；另一例无法支付第二段。不是共同建筑的顺序漏算，不进入随机池跑分、不纳入默认。
  有双向真实结算、第二段资源不足与默认零增量回归。
  `bga-upgrade-ranker.ts` 只保留可用后续建矿快照严格还原资源、无中间地图变更的样本。
  现用升级前后玩家科技差集恢复实际拿板，回滚即时收益；`notifyUpdate.board` 恢复真实研究位置、
  飞船/穿梭机与计分。`bga-human-state.ts` 集中实证映射：研究数组（0 空位）terra/nav/int/gaia/eco/sci，
  标准槽 terra/nav/int/gaia/eco/sci/free1–3（与引擎存储序不同）；科技 40/41/42=techlf2/1/3，
  船 15/16/17/18=eclipse/tfmars/rebellion/twilight。`whichResearch` 与面板数组同序，直接快照差分实证
  2=nav、3=int（nav L1 也给1Q，不能只凭奖励判轨道）；41=[BUILDING2]、42=[ORE1][KNOWLEDGE3]，
  全部 3Q 科技玩家都含 type17，type16 的 3c 改造建矿。研究数组有 7 项，gaia/eco/sci 在 index4/5/6；
  升级载荷也读共享 `BGA_RESEARCH_TRACKS`，不得按本项目枚举顺序。早期曾把 int/nav 对调，相关审计
  百分比不得沿用；以最新同开局重建与修正后重跑结果为准。
  轮次片 BGA1/2=研究/改造，6/8/9=TS3/盖亚4/盖亚3；终局1/2=联邦内建筑/总建筑，8/9=PI距离/深空。
  免费矿后的研究事件不能漏掉，研究等级只在快照已含推进时回滚；缺科技载荷的学院 apply 会退回静态分，
  巨大 margin 是还原错误而非真实分歧。当前 432 个严格样本中 R1–R3 TS=52，静态/前瞻 Top-1 均 71.2%；
  PI 仅 14 个，不能训练类型权重。AC1=4、AC2=10，前瞻 Top-1=50%/60%，样本偏向免费矿科技，不能据此调权。
  当前 31 个严格样本中 TS=17，`following` 统计没有紧随其后的实验室升级，R1–R3 TS 更只有 2 个；
  这不证明人类不走 TS→lab，但不能把 AI 反事实的高收益分支当作人类普遍打法或据此类推加后续权重。
  对手种族、部分推进片/圣器/联邦标记仍不完整，排名只用于提出假设。升级费用直接复用引擎 `upgradeCost`，
  附加矿/Lost Planet 的 TS 邻近折扣不得在手写过滤器里漏算。学院 Pass VP 已在 `boosterPassPotential` 计入。
  学院附赠研究审计固定建筑/落点/科技片，只取引擎实际枚举且能真实结算的轨道候选，不手写任意六轨载荷
  （普通科技片不能任意选轨，LF 飞船科技链另按引擎处理）。`BoardSnapshot.advTechs` 已按 BGA 10–24
  映射基础 advtech1–15；LF 高级片编号未核实，含未识别片时整组排除 L4 比较，**不得再使用默认随机高级板
  得出的 L4 研究分差**。严格口径仅 10 个可比样本（前三轮 2 个），前瞻 Top1=7；样本太少且快照仍缺部分
  科技/助推器信息，不支持调轨道权重。桌918503332 的 terra L0→L1 后续确有改造建矿与继续爬轨，
  但不是 L4/L5 前置案例，不能据此新增通用 L4 奖励。
  `score.ts` 的盖亚居住费必须与引擎一致：仅 darkanians/space-giants 2q，gleens 1o，其余 1q。
- `upgrade.firstFederationFocus=1` 对首联邦前非主分量升级按到最大分量的真实卫星距离
  （超过 2 颗才计）加延后成本；首联邦后及 Ivits 豁免，有距离和豁免定向回归。
  201–204 VP 83.6875（当前 83.375）、701–704 VP 76.25（当前 71.375），但 201–220 降至
  86.1125/1.4625 联邦/1.90 R3科技（当前 88.6375/1.5375/1.975），701–720 为
  84.725/1.3875/1.7125（当前 83.9625/1.35/1.75）。40 局 VP −0.88125、联邦 −0.01875、
  R3 科技 −0.05625，只有 R3 高级 +0.0125；小批改善不稳定，默认 0，不再扫首联邦聚焦权重。
- 升级的联邦电力增量必须用 `buildingPowerValue` 计算（TS→lab 为 0、TS→PI 为 +1），
  不要按目标建筑手写增量；tech3/Bescods/Power Ring 与飞船免费升级共用此口径。
  `upgrade.pvGainDelta=true` 将静态项从升级后的整组价值改为前后增量（默认 false，有 lab=0、矿→TS/TS→PI 回归）。
  按 seed 正确配对的两组四种子：201 批 VP −107/联邦 −2/R3科技 −3，701 批 VP −12/联邦 +2/R3科技 −4；
  合计 VP −119、联邦净不变、科技 −7，矿均 +14，TS 分别 +2/−8、lab −2/+3。
  均分/科技退化且联邦无净增，不跑 20 局，保持默认口径，不再以“重复计整组”为由直接替换。
  `upgrade.federationReadiness` 用真实联邦形状比较升级前后的最少卫星需求，默认 0；
  3 档 4 种子 VP 80.9（基线 82.0）、联邦 1.44 不变、R3 科技/高级不变，且最慢一局约 24s，不推广。
  `mine.federationReadiness` 把同一真实形状差值用于新矿（含 Lantids 附加矿），默认 0，零卫星合流有定向回归。
  权重 2 的 4 种子 VP 81.375、联邦 1.3125，几乎不变；权重 8 则 VP 80.5625、联邦 1.1875、
  R3 高级 0，虽卫星数下降但发展结构更差，不扩大跑批，不能继续抬权重。
  该信号只在完整联邦已达 7 电后出现，不能指导前期分量成形。`federation.bridgeReadiness` 另按
  真实单组或一两卫星双组分量评价建矿/升级，默认 0；可桥与星球阻挡的未满 7 电场景有定向回归。
  取 2 时 201–204 VP 85.4375、联邦 1.4375、R3 科技 1.625，但 201–220 降至 VP 84.2625、
  联邦 1.4375、R3 科技 1.925（当前基线 87.8875/1.425/1.825），R3 高级仍 0，不进入独立种子验证。
  初始两矿分散不是缺陷：AI 平均距离 6.81，人类 3+ 联邦座位为 7.32（2822 局），不要加强 setup 聚拢。
  `setup.futureMineMult=0.25` 在真实开局结算后取最佳后续建矿静态分，补足落点的组团前景（默认 0，
  有增量回归）；201–204 VP 80.5、联邦 1.25、R3 科技 1.5625、R3 高级 0.0625
  （当前 81.5625/1.4375/1.625/0），单个早高级不能抵消 VP/联邦/科技退化，不扩大测试，默认 0。
  `setup.regionCluster=1` 给开局落点附加附近两个最佳可殖民目标的直接/1–2 真实卫星连通潜力，
  打破初始同分（有两近星、远星零增量定向回归）。201–204 VP 74.5、联邦 1.375、R3 科技 1.625
  （当前 83.375/1.4375/1.625），虽 R3 联邦 0.8125 且有一个早高级，首联邦卫星反增至 4.375；
  701–704 VP 71.8125（当前 71.375）、联邦 1.3125（当前 1.0625），但两批方向不一致且主目标未改善，
  不扩大测试，默认 0。区域密聚不能替代真正的长期布局，勿继续抬该项权重。
  Xenos 第三矿是与上述全局聚拢相反的结构需求：第三矿与已有矿最近距离至少 4 格，避免三个起始矿
  挤成只能支持一个联邦的簇。`bga-opening-shape.ts` 读 `notifyPlaceStartingBldg`（非 `notifyBuild`），
  78 桌、285 个三联邦玩家中的 21 个 Xenos 三矿平均总距离 6.857、最近矿对 4.286、最远矿对 9.095。
  `setup.xenosThirdMineMinDistance=4` 只对第三矿过近候选扣 1000，无合格候选时正常选原合法集，不改引擎；
  201–208 VP 95.25→105.75、联邦 1.50→1.625、R3科技 2.375→2.50、最近矿对 3.125→3.875；
  701–708 VP 94.50→106.50、联邦 1.625 不变、R3科技 1.875→2.25、最近矿对 3.625→4.125，
  两批目标族合计 VP +180（16 座位，每座位 +11.25）。独立 1001–1040 默认估价过滤式消融为
  VP 88.775→91.80、联邦 1.225→1.25、R3科技 2.35 不变、最近矿对 4.375→4.90，按同 seed 的 seat0 Xenos 配对。
  已纳入 EVAL_OVERRIDES，其他族/起始矿和全局 `setup.cluster` 不变，不外推成全局分散或继续扫阈值。
  `lookahead.setupPairFollowUp` 是普通族前两枚起始矿的联合估价实验：首矿真实结算后，虚拟轮到本方放
  第二矿，按第二矿静态分 + 原叶估值选最优，再替换单矿叶值；不预测对手占位，不开启通用深搜，默认 0。
  有人类三联邦玩家普通两矿平均约 6.3–7.9 格的先验，不能再借此加强全局聚拢；参考 AI 的局部飞船/
  星球/对手颜色机会也已被前述单项消融覆盖。两批四种子按 seed+mirrored+seat 配对：201–204 VP
  85.3125→79.8125、联邦 1.0625→1.125、R3科技 1.5625→1.625、R3高级 +1；701–704 VP
  80.50→75.00、联邦 1.4375→1.50、R3科技 2.125→1.875、R3高级不变。两批 VP 均 −88、
  联邦仅各 +1、R3科技合计 −3；较早/较省卫星的联邦没有转成最终联邦或 VP，故不扩大种子、不启用，
  不把两矿叶估值继续提高权重或扩展为通用开局搜索。定向回归覆盖首矿公式、默认零增量和真实第二矿不变。
  `setup.nearOpponent=0` 在 201–204 零变化、701–704 VP +41，但完整 20 局为 VP −57/−27、
  联邦 −7/−1、R3科技 −1/+5、首联邦卫星 +3/+12。小批正向是个局波动，保留 2，不跑独立种子。
  `setup.cluster=0` 的 201+701 合计曾 VP +163、联邦 +3、R3科技 +4，但独立 1001–1020 为
  VP −170、科技 −6、联邦仅 +1、首联邦卫星 +7；三批合计 VP −6、科技 −2，保留 6，不再按前两批采用。
  `setup.finalProgressMult=1` 复用普通建矿的星球类型/扇区/深空终局边际公式（默认 0，有开关回归）：
  201–204 与 701–704 均逐座位零差异，初始矿的“新类型/新扇区”计数未改变排序，不扩大跑批。
  `final.distanceProgressMult=1` 给 PI/AC1/AC2 升级加入真实 `pi-academy-distance` 差值的终局位次收益
  （引擎口径为 PI 到**最远学院**；默认 0，有远处学院升级与精确位次增量回归）。按 seed+mirrored+seat 配对，
  201–204 VP 合计 +19、联邦/R3科技/R3高级不变、PI/AC +1；701–704 VP 合计 +19、三项主指标不变、PI/AC +2。
  两批仅 5/32 座位变化，VP 小幅同向但联邦与科技均无收益，不扩样、不扫倍率，保持默认 0。
  参考 `gaia-project/engine/src/ai` 的当前联邦价值与开局/研究 plan 不含更完整的联邦求解器；
  其 `federationValue` 仅为已有联邦×3、绿票×1.5、当前电力进度及少量未联邦建筑估值，
  已被现有真实形状/多分量/门票模型覆盖，不重复迁移；Pass 的新旧助推器差值与旧片 pass VP 结算也一致。
  其开局飞船可达性迁移为 `setup.shipAccess=1`（1–3 格递减，有定向回归）后，201–204 VP 82.625、
  联邦 1.3125、R3 科技 1.8125；201–220 VP 83.125、联邦 1.35、R3 科技 1.8875、船 2.65
  （当前 88.025/1.525/1.975/2.225），只增加上船数量而主指标全面退化，不进入独立种子验证，默认 0。
  人类 3+ 联邦首联邦平均 1.85 卫星、每联邦 2.81；AI 首联邦约 3.78、每联邦 3.84。
  单联邦座位的近似单组/可桥双组均不足 7（48/48），R3 总电力 8.3；真实形状复核则 27/48 终局仍有候选，
  多数需大量卫星，7/48 最少卫星≤4，分量>12 为 0，不能据此宣称枚举遗漏或完全没有第二组。
  `federation.reserveWeight` 只对≤4 卫星真实形状的资源缺口罚分，默认 0；取 4 时 4 种子 VP 82.8125
  （基线 81.5625）但联邦 1.25（基线 1.3125），单局从约 2–4s 增至 17–46s，不采用。
  `federation.firstSatelliteCost` 默认 0：取 2 时 4 种子 VP 80.9、联邦 1.31（基线 81.3/1.38），不启用。
  取 −2 给首联邦卫星折扣（不影响后续/Gleens，有正负向回归）时，201–204 合计 VP −36、联邦 +1、
  R3科技不变，701–704 合计 VP −30、联邦不变、R3科技少 1；早高级仍 0。联邦改善不稳定且 VP/科技受损，
  保持 0，不再用首联邦价格折扣替代低成本形状规划。
  当前版首联邦平均 3.91 卫星。硬性 `firstSatelliteCap=6` 的 201–204 VP 85.625、联邦 1.375
  （当前 89.0/1.4375），701–704 VP 74.375、联邦 1.3125（当前 71.625/1.0625），方向不一致。
  改为只有存在未使用的至少 3 电后备分量才限制后，201–220 VP/联邦/R3 科技与基线完全一致；
  701–720 VP 85.10、联邦 1.325、R3 科技 1.7375（当前 85.0/1.3125/1.7375）。仅多 1 枚联邦且 VP +0.1，
  无实质改善，保持 cap=0；有“无后备兜底、有后备才限制、后续/Gleens 豁免”定向回归，不再扫上限。
  `eval-federation-satellite-branch.ts` 可重放并持续排除指定卫星数的联邦：seed203 Itars 的 9 卫星首联邦
  原为 59VP/1联邦，排除后为 63VP/2联邦；但其后续候选均为零卫星形状，剩余豆供给扣分不会改变
  该决策，不能据此实现供给惩罚。`federation.perHex=0` 只去掉联邦纳入建筑数的额外偏好：
  201–204 VP/画像与基线完全一致；701–704 仅 seed701 行为改变，该批 VP 1216（基线 1247）、
  R3科技 33（基线 34），联邦 22 不变、R3高级为 0。两批合计 VP −31、R3科技 −1，
  不能减少大联邦以改善主指标，不扩样，保持 0.4。`federation.satelliteProgress=0` 另去掉行动中的卫星
  终局边际偏好，结果同样为 201 批不变、701 批 VP 1216（基线 1247）、R3科技 33（基线 34），
  联邦不变、R3高级为 0；它不是高卫星联邦的驱动因素，不扩样，保持 0.3。
  `federation.componentCost` 只给普通联邦第三及以后合入分量扣分
  （默认 0，Ivits/Gleens 私有联邦豁免，有真实形状回归）。取 6 虽复现样本改善，201–204/701–704
  VP 1324/1207（基线 1361/1247）、联邦 21/23（基线 20/22）、R3科技 23/33（基线 23/34）、
  早高级均 0；取 4.5 合计 VP −22、联邦仅 +1、R3科技 −1。均不扩样、不启用，不再扫分量成本。
  扩展 `eval-federation-rhythm.ts` 后的 201–220 逐决策审计：116 次组联邦全部已是当前合法候选中
  最少卫星方案，更少卫星的同形状/其他形状候选均为 0；首联邦平均 3.19 分量、4.10 建筑、3.85 卫星。
  `bga-fed-rhythm.ts` 利用 notifyFormFederation 的建筑坐标与最近地图快照重建形状：
  人类 3+ 联邦首联邦为 2.33 分量、3.52 建筑、1.85 卫星。高卫星来自前置布局，不是选错已有便宜候选。
  `eval-federation-shape-preservation.ts` 固定同一联邦标记真实结算全部形状：201–220 仅 17 个多形状决策，
  实际选择全部为模型最优，未入联邦建筑的禁入区滞留电力均为 0；少数更高后续潜力候选要多花 7–10 颗卫星，
  模型价值明显更低。联邦子集/卫星路径选择不是剩余缺口，不再为此增加形状保留权重。
  `federation.pairMergeMult=0.5` 将两个未满门槛分量的合流从固定轻罚改为合流后凸形价值×0.5
  （3+ 分量仍按原轻罚，达门槛仍按完整联邦计值，有定向回归）：201–204 VP 83.375、联邦 1.50、
  R3 科技 1.5625，201–220 VP 87.875、联邦 1.4625、R3 科技 1.8125（当前 88.7125/1.45/1.8125）。
  80 座位仅多 1 个联邦且 VP 略降，不进入独立种子验证；默认保持 -0.5，不以轻微联邦波动替代整体改善。
  `pairMergeMult=0`（仅取消未满门槛双分量负罚）的 201–204/701–704 配对与当前 -0.5 全部决策日志
  逐行一致，VP、联邦、科技和早高级完全不变；该负罚不是当前边际瓶颈，不扩样。
  曾把同一正凸形合流从两分量泛化到三分量（2+2+1+新矿=6 有定向回归）：201–220 VP 87.625、
  联邦 1.50、R3 科技 1.9875，701–720 VP 85.7125、联邦 1.275、R3 科技 1.75；相对基线
  89.30/1.5375/1.975 与 85.00/1.3125/1.7375，VP 合计下降且联邦均减少，科技仅各多 1 块，已撤回，
  不再泛化 pairMergeMult；三分量仍保留原轻罚。
  `federation.tripleShapeMult=1` 在叶估值加入真实三分量/≤4 卫星形状（带分量掩码 BFS 去重共享卫星，
  按 GameState+compOf 缓存；3 分量合计 7 电、2 卫星有定向回归）：201–204 VP 81.875、联邦 1.4375、
  R3 科技 1.625；201–220 VP 87.95、联邦 1.5125、R3 科技 1.975（当前 88.025/1.525/1.975）。
  联邦未增、科技持平、VP 微降且平均耗时约 +38%，不进入独立种子验证，默认 0。
  默认缓存复核 201–204 的 16 个座位 VP 逐项相同（81.5625/1.4375/1.625），不改变现有行为。
  `federation.completionOption=6` 给已达门槛的形状与已持联邦同等期权价值，缓解高电力半成品优于
  低成本完整形状的倒挂，不增加搜索分支；完整形状/已持保留值有定向回归。201–204 VP 83.375、
  联邦 1.4375、R3 科技 1.625；201–220 VP 88.6375、联邦 1.5375、R3 科技 1.975；
  401–420 为 83.85/1.3875/1.725/早高级0.0375，421–440 为 83.725/1.475/1.725/0.0125。
  60 局合并 VP 85.4042、联邦 1.4667、R3 科技 1.8083、R3 高级 0.0167（前基线
  84.6875/1.4583/1.8167/0.0208）。VP +0.7167、联邦 +0.0083，科技/早高级各少 1 个，
  作为小幅候选写入 EVAL_OVERRIDES（BASE_CFG 仍为 0），但不宣称三联邦或早高级突破。
  全新 601–620 配对复验：开启 VP 85.0375、联邦 1.35、R3 科技 1.8625；关闭 VP 84.2125、
  联邦 1.3625、R3 科技 1.85。VP +0.825、联邦 −0.0125、科技 +0.0125，早高级相同。
  80 局合计仅 VP +0.74375、联邦 +0.003125、科技 −0.003125，属于弱正向而非联邦解法，不再围绕该项调参。
  `research.lostPlanetShapeMult=1` 在普通 research、拿板、飞船及 Firaks/Bescods 推进中，
  将 Navigation L5 的 Lost Planet 按实际落点计 1 电联邦价值（普通 action 用 hex、payload 用 lostPlanetHex），
  普通研究/拿板路径有定向回归。201–204 VP 81.75、联邦 1.50、R3 科技 1.625；
  201–220 VP 87.1125、联邦 1.5875、R3 科技 1.975；401–420 为 83.25/1.3625/1.725/0.0375，
  421–440 为 83.05/1.475/1.7375/0.0125。60 局合并 VP 84.4708、联邦 1.475、R3 科技 1.8125、
  R3 高级 0.0167（当前 85.4042/1.4667/1.8083/0.0167），VP 更低而联邦仅微增且批间不一致，
  不进入新种子验证，默认 0。
  `mine.bridgeCostRate=1` 对非相邻新建筑扣除真实 1–2 卫星桥接成本、保留独立新组底价（有定向回归）：
  201–204 VP 83.375、联邦 1.3125、R3 科技 1.625、首联邦卫星 4.375，均不如当前
  85.8125/1.4375/1.5625/约 3.94；默认 0，不扩大测试，不再用同类扣成本代替形状规划。
  `targetCount=3` 的 20 种子 VP 86.34、联邦 1.375（当前 target4 为 86.43/1.375），无提升，保留 target4。
  AI 开局信用+盖亚/深空计分片比例显著高于人类，但不能据此硬抬特殊行动：`scoring.setupSpecialMult=2`
  的 4 种子 VP 75.9、联邦不变、首联邦卫星反增，默认 1。
  改用真实地图特殊行动为开局建矿/射程片估值后，4 种子 VP 78.0、联邦 1.25（AC2 基线 81.5625/1.3125），
  R3 科技 1.625（基线 1.4375）但射程片仅选 1 次、高级仍 0，已撤回；不要重复以地图机会抬开局特殊片。
  `probe.ts --academy` 可打印 AC1/AC2 分数、前瞻和剪枝；定向样本里 AC 未被剪枝，合法时会实际选择。
  AI R1–R3 PI/学院仅 0.29（人类 3+ 联邦为 1.08）；但仅移除普通族实验室的高电力发展折算，
  20 种子 VP 83.8、联邦 1.25，提高 PI 通用价值也不改善，已恢复原估值。普通族 lab 不能直接升 PI，
  现有折算只是价值近似，不代表升级链；不要把它单独当作规则 bug“修正”。
  当前默认配置下 `upgrade.labPiMult=0` 的同代码配对：201–204 VP −75、联邦 +3、R3科技 −1、实验室 +2；
  701–704 VP +37、联邦 −3、科技不变、实验室 −4。合计 VP −38、联邦净不变、科技 −1、实验室 +2，
  方向相反且没有减少实验室，保留 0.5，不扩样、不再把此项当作实验室偏多的根因。
  Nevlas PI 的真实效果是 III 区 token 双倍支付：`costValue` 必须按 ceil(名义 pw/2) 计 token，
  叶估值按 PI 新增免费兑换的每轮 token 节省计持续价值；不要只提高 piUnlock 代替真实成本模型。
  当前 60 局按族拆分中 Nevlas 为 0.923 联邦/1.538 R3科技，11 个座位实际执行 126 次 `nevlas-pw-k`，
  R1 常连续清空 III 区；但 `eval-nevlas-conversion-ablation.ts` 在 201/701 两批共 9 个含 Nevlas 对局
  禁用该兑换后，目标族 VP 合计 −178、R3科技 −4、研究 −27、联邦净变化 0（两批 −1/+1）。
  仅两个原本零联邦座位各补一枚，不足以抵消整体退化；换知识不是低联邦主因，不惩罚、不限制该能力。
  Tinkeroids 审计必须按显示文本“使用本轮Tinkering tile”计数，不能搜 action id：当前 9 个座位实际使用
  49/54 轮，BGA 9 个同族玩家为 52/54，并非能力闲置。BGA 快照 `activeTinkerTokenId` 显示人类多取
  R2 充能/R3 QIC，AI 固定相反；`charge.tinkeringPhaseMult=true` 让 tink2 共用 leech 阶段倍率后可自然
  形成该顺序（有 R2/R3 与 QIC 不变回归）。目标族 201 批 VP +19、联邦/科技不变，701 批 VP +10、
  联邦/科技各 +1，但独立 1001 批 VP 0、联邦 −1、科技不变；三批合计 VP +29、联邦 0、科技 +1。
  独立复验未通过，默认 false，不扩样、不照搬人类选片顺序或继续调整其他 Tinkering 片权重。
  Itars 基线 15 个座位仅 1 个在 R6 建 PI，`itars-gaia-tech` 从未触发，烧脑→Gaia→科技链实际未运行。
  `upgrade.itarsPiBonus=8`（默认 0，有种族隔离回归）在 201 批仅新增两座 PI且均迟至 R6：
  VP 合计 +9、联邦 −1、R3科技不变，Gaia 换科技仍为 0；701 批逐项零差异。
  不提高加成、不扫描其他 PI 阈值，也不进入烧脑链估值；单纯抬 PI 不能启动该能力。
  `upgrade.itarsGaiaTechMult`（默认 0）只在当前 Gaia≥4 时枚举真实 itars-gaia 科技选择，
  接入建 PI、烧脑跨 4 的增量与叶估值；有供应/存量/烧脑定向回归，不假设未来反复换板。
  固定含 Itars 池 201–204/701–704 开启后共八局全部零差异，保持关闭，不扩大跑批。
  `powerTokenFromBowl3`（nevlas 换知识）与 `gaiaPower`（terrans PI 兑换）也必须计成本，
  不能因“非消耗/移入 Gaia 区”当作免费；PI 后 III token 的双倍支付能力优先于换知识。
  `leaf.terransGaiaRecoveryMult`（默认 0）把 Terrans PI 剩余盖亚魔力回 II 区相对 I 区节省的一步
  按 chargePower×阶段倍率计入 terrans-gaia-done 与叶估值，有 PI/他族/关闭隔离回归。固定含 Terrans 池
  201–204/701–704 开启后共八局逐座位 VP、联邦、科技全零差异，未成为边际选择，保持关闭，不扩大跑批。
  对 Nevlas/Geodens 定向关闭 lab 折算或降低 mine.base 均未提升目标，已撤回。
  Darkanians 定向 tsBonus=24/piUnlock=20 探针仍走 TS→lab/能量行动而没有升 PI，专属权重已撤回；
  人类三联邦早 PI 样本仅 6 个，不能据此继续加权。`mine.factionBase.darkanians=12` 固定池（Darkanians/
  Firaks/Xenos/Ivits）201/701各四种子镜像配对：目标族VP +56/−34、联邦 +2/−2、R3科技 +2/0，
  整桌VP −44/−32，方向不稳定且不改善整局，未加入FACTION_HOOKS，保持统一mine.base=10。
  Moweyds Ring 不再固定计 2 分：`score.ts` 按落点 +2pv 的联邦增量估值，旧联邦禁入区为 0；
  `position.ts` 按剩余 Ring 数与最优落点计持续潜力。20 种子总体 VP 86.6（基线 86.7），
  Moweyds 联邦 1.20→1.40、VP 93.0 不变；保留真实能力口径，不宣称整体目标已解决。
  进一步把 Ring 后的完整新联邦收益计入评分，固定池 20 种子仅 1.60→1.65，随机池反为 2.00→1.80，
  且耗时约 +20%，已撤回；不要复用 Ambas 的全量最优联邦枚举来抬 Ring。
  `eval-moweyds-ring.ts` 在当前 5 个座位中找到 8 个≤2卫星的新机会，均集中 seed217 且已被使用；
  不再为低成本 Ring 机会增加专属权重。
  Moweyds 人类 3+联邦样本 R1 PI/AC率 0.91、联邦 4.73，AI 自然 R1 PI 的 seed217 也有 4 联邦；
  但专属 `piUnlock=18` 在 216/217 逐项不变，213 的 Moweyds VP 118→63、R3科技 3→0、
  联邦仍 2。恢复默认后 213 逐座位还原。自然早 PI 的成功不能用抬权复制，不再逐族扫 PI 权重。
  `eval-action-audit.ts AUDIT_PRUNING=1` 另按全部行动类型汇总被剪掉的全量最优（当前默认含 Firaks
  PI 保留）。1001–1020 共2975主决策实际=全量Top1 95.1%，全局最优被剪145次，其中升级73次；
  PI 17次/前三轮10次，早期大分差高度集中 Moweyds。对1015 seat2、1017 seat2、1009 seat2、
  1020 seat0 的真实整局反事实：VP 109→84、120→47、96→78、77→92；联邦1→1、3→2、
  2→2、2→4；R3科技3→1、2→1、3→1、2→1。合计VP −101、联邦+1、R3科技−6，
  只有1020改善。不能用 Firaks 的定向保留类推 Moweyds；其全量前瞻会高估部分早 PI 的长期回报，
  不添加该族保留开关、不跑40局、不提高 topK。少数成功个案不能替代 paired 实战。
  Ambas swap 不再固定计 2 分：交换 PI/矿后，比较交换前后最优合法组联邦行动的完整评分
  （`scoreAction`，含族 hook）；无合法联邦则为 0。20 种子 Ambas 联邦 1.50→1.75、VP 86.8→88.5，
  总体 VP 86.0（前一轮 86.6），总体联邦基本持平，保留真实收益口径。
  曾把 swap 的即时联邦增量再乘剩余轮数计入叶估值：seed215 的 Ambas VP 139→59、联邦 3→1、
  R3科技 4→3，且单局约129s；220 不变。已完整撤回该持续项并恢复 215 基线，不能把即时 swap
  收益当作每轮固定收益重复折现。一次性能力的通用 `roundAbilityUsed` 次数扣减仍保留
  （Moweyds Ring/Firaks downgrade；有 Ring 已用后剩余次数回归）。
  Space Giants PI 的立即拿板不能遗漏：主行动评分真实结算到 gain-tech-tile pending，
  用同一估价比较全部科技选择；无板时不加分，并有增量与最佳 pending 选择一致的定向回归。
  三批 60 局全局 VP 83.825、联邦 1.3833、R3 科技 1.7083（旧口径 84.0125/1.3625/1.7042），近似持平；
  Space Giants VP 80.4667→83.8667、联邦 1.2→1.4667、PI/AC 0.4667→1.1333、R3 科技 1.6→1.7333。
  作为实际能力语义修复保留，不宣称全局均分提升。
  该结论不能直接推广到 LF 联邦标记：把 fedlf2 科技片、fedlf3/4 免费矿改为真实 pending
  最佳选择估值后，201–204 VP 83.625，201–220 VP 85.2125、联邦 1.3875、R3 科技 1.8625，
  低于仅保留 Space Giants 修复的 87.85/1.4375/1.825，R3 高级仍 0；已撤回，保留原近似值。
  后续查明当时 `free-mine` 成本口径有误，不能据此否定真实结算：`scoreBuildMine` 现已支持
  waiveMineCost/freeTerraformSteps/unlimitedRange，`free-mine` 直接使用 pending.opts，不再把全部
  ore/credits/QIC 退回；`techlf1` 在升级、拿板响应、QIC、飞船拿板入口用同一 scoreTechChoice
  模拟真实 pending，取最佳免费矿落点替代固定 5 分。免费步、
  免矿费、加程、无限射程及最佳 pending 选择均有定向回归。201–204 VP 85.625、联邦 1.375、
  R3 科技 1.5625（前基线 83.25/1.3125/1.5625）；201–220 VP 88.9375、联邦 1.4875、R3 科技
  1.9125；401–420 为 82.8/1.275/1.675/早高级0.025，421–440 为 83.825/1.4375/1.725/0.0375。
  60 局合并 VP 85.1875、联邦 1.40、R3 科技 1.7708、R3 高级 0.0208（前基线
  83.7917/1.35/1.7125/0.0125），VP、联邦、科技、早高级同向小幅改善，保留；尚非三联邦突破。
  成本修正后，fedlf2 科技片、fedlf3/4 免费矿在组联邦与飞船重结算时也按真实 pending 最佳选择估值
  （`immediatePendingValue`，不再使用固定 6/5.5），并有实际 pending 类型、选项和最佳响应回归。
  201–204 VP 81.5625、联邦 1.4375、R3 科技 1.625（前基线 85.625/1.375/1.5625）；
  201–220 VP 88.025、联邦 1.525、R3 科技 1.975（前基线 88.9375/1.4875/1.9125）；
  401–420 为 82.85/1.3875/1.725/早高级0.0375，421–440 为 83.1875/1.4625/1.75/0.025。
  60 局合并 VP 84.6875、联邦 1.4583、R3 科技 1.8167、R3 高级 0.0208（前基线
  85.1875/1.40/1.7708/0.0208）：三个种子段的联邦、科技均增加，VP 合计 −0.5，早高级不变。
  按用户优先联邦/前中期科技的口径保留真实估值，但不宣称 VP 或早高级突破。每局平均耗时
  约 2.70s→3.80s（+41%），仍为纯估价；后续优先找等价的缓存/剪枝，不引入 MCTS。
  `art-fed` 重触发 fedlf2/3/4 也已接入同一真实 pending（此前只有组联邦与飞船重结算覆盖）；
  最佳科技响应有定向回归。201–204 的 16 个座位 VP 与画像逐项一致（83.375/1.4375/1.625），
  201–220 的 80 个座位 VP 也逐项一致（88.6375/1.5375/1.975），本批零行为差异，保留语义修复但不宣称提升。
  Geodens 新类型 +3k、Gleens +2vp、Space Giants 盖亚建矿偏好统一在 `scoreBuildMine`
  计算，普通 build-mine 数值不变，飞船/免费矿等入口不再漏算；不要给盖亚转化提前重复加分。
  三批 60 局全局 VP 83.9667、联邦 1.3833、R3 科技 1.7125（前值 83.825/1.3833/1.7083），
  基本持平，作为跨入口语义修正保留；Space Giants VP 83.8667→85.0667，Geodens 变化属随机波动。
  Gleens 升 PI 立即获得专属联邦标记同样不能漏算：`scoreUpgrade` 用现有 `federationTokenValue(ctx, 'gleens')`
  加本轮 `scoringVp(..., 'form-federation', ..., false)`；私有联邦不占普通联邦目标名额，有定向回归。
  201–204 VP 85.8125、联邦 1.4375、R3 科技 1.5625（对照 84.0625/1.375/1.5）；201–220 为
  88.7125/1.45/1.8125，独立 401–420 为 80.525/1.2375/1.675，421–440 为 82.8875/1.4375/1.65。
  60 局合并 VP 84.0417、联邦 1.375、R3 科技 1.7125（旧 83.9667/1.3833/1.7125），R3 高级 0.0125；
  全局近似中性，作为真实能力语义修复保留，不宣称均分或普通联邦目标已突破。
  `art-asteroid/art-proto` 首次殖民对应类型须计本轮 `build-mine-new-planet-type`，小行星圣器还须计
  小行星终局边际收益，但**不得**按地图矿加联邦电力/扇区/structure。引擎 `finalCount('asteroid')`
  与 `countUnits('asteroid')` 统一（规则书 §G6「所有用途视作无扇区小行星矿」；参考
  `player.eventConditionCount(Condition.Asteroid)` 及 artifacts.spec.ts 的终局计数说明），原行星圣器不计小行星。
  两类圣器、新类型重复殖民、当轮 scorelf2 及终局有定向回归（eval-v3 123 项、lostfleet 70 项）。
  201–220 与 421–440 逐座位不变；401–420 仅 seed402 的 VP 由 [89,70,72,61]→[70,53,72,50]，
  其余发展画像不变。三批 60 局当前为 **85.225 VP / 1.4667 联邦 / 1.8083 R3科技 / 0.0167 R3高级**；
  全新 701–720 为 83.9875/1.35/1.75/0。保留规则修复，无目标行为提升，不宣称性能突破。
  立即盖亚只是当轮转化、不会立即成矿，**不能**把新类型/新扇区得分直接加到该主行动。
  曾让 ship-instant-gaia/boosterlf4 在静态评分中真实 apply 转化，再对同格调用完整 scoreBuildMine
  （含回收盖亚机与联邦落点，不枚举额外链），201/701 各 4 种子 VP +0.375/+0.3125；
  但 201–220 为 88.3375（基线 88.6375）、701–720 为 83.95（基线 83.9625），联邦/R3科技/早高级
  均未改善，已撤回实现和对应测试，不再围绕该窄链调权。
  Bescods PI 的钛星新矿在 `scoreBuildMine` 必须以 `extraPv=2` 计算（普通新矿为 1），
  飞船/免费矿等入口共用该函数，不能只改普通 build-mine；有 PI 开/关的增量定向回归。
  201–220、401–420、421–440 三批 60 局 VP 与全部发展画像逐座位完全一致（84.0417/1.375/1.7125），
  属零行为差异、无额外枚举的规则口径修正，保留但不宣称提升。Firaks 降级的 `upgrade-ts` 与研究
  得分已完整覆盖，不重复添加。
  `eval-firaks-ability.ts` 发现随机 20 局的 5 个 Firaks 座位全部未建 PI、零降级机会；人类 16 个三联邦
  Firaks 均分 195.8 且常见降级→再升实验室，但存在选择偏差。固定池 4 局有 12 次合法 PI，R1/R2 各一次
  落后 10.35/10.63。本地 `eval-firaks-pi-ablation.ts` 的 piUnlock=18 不改变行为，22 仅在 seed201 R6
  建 PI 并降级一次，早期机会仍未选，Firaks 自身均分略降。不能靠提高 PI 权重复制升降机，不再扫描该族阈值。
  `leaf.firaksAbilityMult=1` 另用真实降级→再升级拿片相对普通主行动的净收益替换每轮 6 分近似，按实验室数及
  剩余轮数限次；默认 0 时保留旧近似（含 pending、setup 及无实验室状态），本轮已用则扣一轮。固定池
  201–204/701–704 共 8 局按 seed+mirrored+seat 配对的 32 个座位 VP 与全部画像逐项一致
  （两批 VP 1250/1296、联邦 21/18、R3科技 28/34、R3高级 0/1）。真实估值仍不改变边际决策，
  保持默认 0，不扩样、不删除可选消融，也不再扫该族 PI 权重。
  当前默认 40 局随机池（1001–1040）为 85.2 VP、1.35 联邦、R3科技 2.04；其中 Firaks 8 座位均分
  72.1，差距大于只调 PI 权重的旧样本。`eval-counterfactual.ts` 的 `FORCE_UPGRADE_TO=pi` 只选有合法 PI
  的决策点，强制改走 PI 后其余仍按默认估价；`eval-firaks-ability.ts` 支持 `AUDIT_TURN_ORDER=1` 对齐。
  201–208/701–708 共 10 个前两轮反事实仅 201（72→87）和706（66→85）改善，其余8例退化；
  因此不支持固定早建。seed201 的 PI 是全量前瞻第一却被升级 topK 剪掉，定向保留比提高价值更合理。
  `lookahead.pruneFiraksPlanetaryInstitute=false` 只让本族 PI 进入同一层前瞻，不放宽其他升级/其他族，
  不改任何静态权重（有定向回归）。固定池201–208 Firaks VP 71.625→73.50、联邦1不变、R3科技2不变；
  701–708 VP 81→81.875、联邦1.25不变、R3科技1.625不变，16座位合计+22，14座位不变。
  独立1001–1040按 seed+mirrored+seat 配对：160座位只有1005 seat1 Firaks VP 58→62、联邦0→1，
  R3科技不变，合计VP+4、联邦+1。按不损主指标的小幅候选纳入 EVAL_OVERRIDES；不宣称稳定大幅提分，
  不重新提高 PI 权重或泛化 preserveUpgradeTargets，也不把强制分支的少数正例当固定日程。
  `eval-counterfactual.ts` 的 `ROOT_PER_SEAT=1` 扫描 seed1001–1004 前两轮后，仅见个别科技/轨道载荷反事实改善，
  不支持统一建筑加权、固定科技片或实验室日程。实验室升级的科技片、研究推进、L5落点等都在原子 upgrade 载荷中，
  `applyUpgradeTechTile` 立即调用 `applyTechTileChoice` 并结算，之后只有免费矿/充能 pending，**没有实验室拿板 pending**。
  Space Giants PI 的显式 `gainTechTileFromShips` 才是该 pending 来源。不要为实验室虚构 `labTechFollowUp` 前瞻开关；
  实验已完整撤回，保持现有原子升级真实 apply + 叶估值，科技载荷分歧须另找可验证的上下文信号。
  `tech.acquiredCover` 只修正同一拿板行动中首张标准片对高级片覆盖资格的影响：默认 false 保留旧口径；
  开启后爬轨估值不再把即将获得的首片误当没有覆盖片，有首片/已有片/默认路径回归。201–204 与 701–704
  两批按 seed+mirrored+seat 配对，32 座位 VP、联邦、R3科技、R3高级全部零差异。不进入大规模实验、
  不启用；高级片瓶颈不在这个覆盖资格折扣，不再重复扫描该前置条件或固定 tech5/tech8 权重。
  Xenos PI 的联邦门槛为 6 而非 7：`federationPowerThreshold` 统一读取引擎条件，`fedGroupValue`/
  `fedComponentValue` 接受门槛参数；建矿、普通/飞船升级、桥接和未来联邦规划均使用同一门槛。
  5 电分量补新矿完成 6 电联邦、叶估值与引擎合法形状有定向回归。三批 60 局 VP 与全部画像
  同样逐座位一致（84.0417/1.375/1.7125），保留规则口径但不宣称提升。
  普通升级的超额电力惩罚也改用 `federationPowerThreshold`，不再硬编码 7；有 6 电后升级的隔离回归。
  固定 Xenos 池 201–204/701–704 共八局全部零差异，属补齐前述统一口径的修正，不宣称性能提升。
  当前 40 局 Xenos 仅 7 个样本、全部未建 PI（均 1.14 联邦；人类 3+联邦 Xenos 为 4.14），
  但不能据此直接抬 PI。专属 `piUnlock=18` 在 216/705 逐项不变；202 的 Xenos VP 92→86、
  R3科技 2→0、联邦仍 1，全桌 VP 310→238。恢复 2 后 202 逐座位与基线一致，不再扫描中间值，
  不把人类强族相关关系当成提高专属权重的因果证据。
  `mine.factionBase` 是少量种族的特殊建矿权重覆盖表，普通/特殊建矿及叶估值共用，默认空表；
  Xenos 取 10 的固定池 201/701 各四局中，目标族 VP 352/312（基线 341/301）、矿 30/27（基线 27/22），
  但联邦 6/4（基线 6/5）、R3科技 7/6（基线 9/7），TS 明显被挤掉；整桌 VP 1253/1253
  （基线 1284/1279），不跑随机池、不启用，保持 Xenos=5。固定池跑批须传 `--factions default`，
  `--factions random` 会覆盖 GAIA_BENCH_FACTIONS；此前只有 seed202 的误跑不得当作固定池证据。
  已持有科技片的**当前行动触发 VP**必须进入行动评分，不能只在买片时估未来 NPV：
  `ownedTechTriggerVp` 与引擎 techTriggerVp 同口径，覆盖 tech7/advtech2/14/15/advtechlf5/6，
  被高级片覆盖的标准板失效；普通/免费/飞船建矿、改造、研究、升 TS、Firaks 降级、Bescods 爬轨
  和飞船 QIC 均接入。延迟盖亚成矿沿用原折扣，同时计 build-mine 与 build-mine-gaia。
  六类触发、覆盖失效及延迟成矿有定向回归。60 局只有 seed 409 的 4 个座位 VP 改变（全桌合计 −1），
  合并 VP 84.0375、联邦 1.375、R3 科技 1.7125（前基线 84.0417/1.375/1.7125），近似中性，保留真实收益口径。
  Terraforming L5 的预设联邦标记在 `researchLevelValue` 除标记资源外还须计本轮
  `scoringVp(..., 'form-federation', ..., false)`；飞船金框片走普通组联邦路径，已覆盖，勿重复加。
  轨道协同单独置零后有 +5 定向回归；三批 60 局 VP 与全部画像逐座位一致（84.0375/1.375/1.7125），
  属零行为差异的规则修正，不宣称提升。
  `scoring.advancedPassMult=1` 会把 advtech1/5/7/advtechlf3/4 的 Pass VP 按 countUnits 计入 `scorePass`；
  五类高级片及引擎实际入账均有回归，但 201–204 VP 84.3125、联邦 1.375，且一例明显少联邦。
  三批 60 局合并 VP 83.7542、联邦 1.3708、R3 科技 1.7125（当前默认 84.0375/1.375/1.7125），
  未改善目标，故默认 0，关闭后小批逐座位恢复。真实收益补算也不必然增益，不再直接启用此路线。

验证方法（指标 = **内战均分** + 对基线胜率；同代码镜像局必然完全重复，镜像只对
异构对抗有意义）：

```bash
# 内战均分（固定种族池，跨轮可比）：
npx vite-node packages/llm/bench/run.ts --agents heuristic2,heuristic2,heuristic2,heuristic2 --games 10 --concurrency 8
# 随机种族池（覆盖面）加 --factions random；base 变体加 --no-lf
# 对抗基线：
npx vite-node packages/llm/bench/run.ts --agents heuristic2,heuristic,heuristic2,heuristic --games 10 --concurrency 8
# 大样本独立种子：agent 决策是同步 CPU，单进程 --concurrency 只能交错；
# run-shards 用多进程分片并合并 games.jsonl + 每座位发展画像/种族均分：
npx vite-node packages/llm/bench/run-shards.ts --agents eval,eval,eval,eval --games 40 --processes 4 --seed-base 1001 --factions random --out bench/out/run-large
# heuristic2 深搜对照时把上面的 eval 全部替换为 heuristic2。
```

**配对复验必须按 `seed + mirrored + seat` 对齐**：`run.ts` 在完成每局时追加 `games.jsonl`，
文件顺序是并发完成顺序而非 seed 顺序。不得用数组下标比较两局，也不得把基线 `slice(0,N)` 当作
seed-base 前 N 局；小样本先取候选实际 seed 集，再过滤基线。历史记录若曾误用下标，必须重算后更正。

v2 数据（4p LF 固定池）：内战均分 86.1（v1 为 50.6）、最高均值 105.0、联邦 3.6 个/局。
当前 `builtin:eval`（含各族真实能力、Xenos 门槛、科技即时触发、L5 收入差、free-mine/LF 联邦标记 pending、完整联邦期权、圣器殖民收益及 AC2 额外 QIC 行动出口）的 4p LF 随机池 201–220 为 89.30 VP、全程联邦 1.5375、R3 科技 1.975、R3 高级 0；
独立 401–420 为 84.60 VP、联邦 1.3625、R3 科技 1.725、R3 高级 0.0375；421–440 为 84.10/1.475/1.75/0.0125。
三批 60 局合并 VP 85.75、联邦均 1.421875、R3 科技 1.796875，仍未达到 147.9 验收线；
独立 701–720 为 85.00 VP、联邦 1.3125、R3 科技 1.7375、R3 高级 0。
`trace.ts` 已补计 `ship-action`/`qic-action` 嵌套 payload 的科技片：同批 VP 逐座位不变，R3 科技由旧口径
1.625 修正为 1.8125（补回 15 块，含飞船直接拿板/免费升级）；历史 bench 的旧科技数字不可直接横比。
不得用小样本 90+ 代替独立种子结论。20 局重放共有 147 次联邦候选、实际执行 112 次，
平均 4.97 卫星；前两轮仅 16/80 座位出现候选，瓶颈主要是早期高电力组未成形而非组联邦按钮权重。
`reference/harness/eval-federation-rhythm.ts` 的 201–220 逐状态审计：首联邦后 43 次候选执行 36 次；
550 次可建矿决策实际建矿 248 次，但仅 7 次在有合法矿时 Pass。首联邦后 Pass 平均剩 1.87o/
10.55c/2.59k/0.53q，后续缺口与矿石供给及行动取舍相关，不是单纯不愿按组联邦。
首联邦前合法候选平均最少需要 4.96 卫星，低成本形状的前置规划仍是主要缺口。
`federationPlans` 的分量间距离必须取两组最近的建筑对（不能只看第二组首格），此修复有定向回归，
但 4 种子发展指标未变，不视为性能提升。卫星距离还不能只看几何格数：`federation-connectivity.ts`
按引擎口径 BFS，中间格须非星球/无建筑/无飞船且遵守旧联邦禁入区；星球挡住的两格桥与合法空格桥有定向回归。
201–220 逐局 VP 和全部画像与基线完全一致（87.5125/1.3875/1.8125），属语义修正而非性能提升。
`eval-federation-packing-audit.ts` 对 R1–R4、已持有 0/1 联邦的状态精确枚举互不重叠分量背包：
两批 40 局仅 17 个状态优于现行贪心，最大差 0.41（201 批 14 个，701 批 3 个且最大 0.012），
多为同一局面重复出现。损失不足以改变行动，保留贪心，不为极小理论最优差增加叶估值 DP。
把不可一颗卫星直连的建筑从 `nearbyGroupPv` 全部排除则 201–204 VP 79.4375（基线 81.5625），
会抹掉以后多卫星成组价值，已撤回；不要再次把“精确单步连通”改成“完全不计长期潜力”。
节奏审计还显示 480 次 Pass 仅 4 次有合法联邦候选，AI 实际组联邦并未偏好更高卫星方案，
主要问题仍是前置形状。静态复核后，剩余 `minDistanceToAny` 只用于射程、开局矿间距与默认关闭的
humanResidual，不再参与联邦连接；`ownComponents` 的选址/升级/叶估值读取点均已统一禁入口径。
与人类（150-200）的剩余差距：发展度（人均 15.6 pv vs 人类 ~26 pv）→ 联邦 0.9 个/人
（人类 3 个）、高级片 ~0.1 个/人。已验证的调优结论（勿再走弯路）：

  `lookahead.actionWeight=2` 来自 seed204 Geodens 的精确分支：R1 同实验室 tech5/terra 静态高 1.2、叶值低 2.25，
  强制后 63VP/0联邦→91/1；权重 2 实战同座位为 108/1，确实捕获该分叉。但随机池四种子配对中，
  201 批 VP −32、联邦 +1、R3科技 +1、R3高级 +1、R3联邦 −2；701 批 VP −36、联邦 −2、科技 +3、
  高级 +1、R3联邦 +2。合计 VP −68、联邦 −1、科技 +4、高级 +2，不能推广；保持 1，不扫中间倍率，
  不把单座位大幅改善当成整体突破。
  `lookahead.techResearchActionWeight` 是只含标准科技片+免费研究升级的窄权重（默认 1，普通研究/建矿/联邦等不变，
  有精确增加一份静态分与普通研究零增量回归）。取 2 同 seed204 Geodens 达 111VP/1联邦，但两批全桌 VP −55/−14、
  联邦 −3/−5、R3科技 +9/+1、R3联邦 −3/−1、早高级均 0。合计 VP −69、联邦 −8、科技 +10、R3联邦 −4，
  科技数量挤占了联邦发展，不扩样、不扫其他倍率，保持 1。
- **前瞻与叶估值是主力**：关前瞻 −14 分；leafWeight 1.2 是峰值；alpha 0.5 优于 0.7；
  候选 topK 加宽更差（Brass 同结论）。"富"叶估值优于去重叶估值（−9 分）。
- **资源量纲 2.5/2.5/4（ore/knowledge/qic）是峰值**——社区交换表（3/3/4）对 AI 偏"抠"。
  `resources.spendPower=1.2` 相对当前 1.8 的配对复核：201–204 VP −94、联邦 −3、R3科技 −1，
  701–704 VP +14、联邦 −1、科技不变；power1 仅在 201 批从 0 增至 3，power3 两批均未增加，
  不是稳定的有用行动增长。魔力价格不是当前断档根因，保持 1.8，不再扫 0.6/2.4 或借降价增加主行动数。
  `boardAction.slotCostPerRound=0` 的两批同代码配对仅 seed202 四个座位变化，VP 合计 −16、联邦 −1/+1，
  其余28座位逐项零差异，R3科技不变；取消占格成本没有改善目标，保留默认0.1，不扩样。
  早高级片缺出口常表现为高信用、零矿石，且普通族不能把钱换成矿。`resources.oreScarcity` 试验按下一级
  建筑缺口同步调整获得/花费，默认 0。1.0 小批曾同时改善，20 种子却 VP 83.475、联邦 1.3125
  （基线 87.5125/1.3875）；0.5 的 4 种子 VP 83.6875 但联邦 1.25，均不采用，不改全局资源单价。
  仅在高级片已解锁时启用稀缺系数的 4 种子 VP 79.3125、联邦 1.25、R3 高级 0，也立即停止。
  yiyuiii《盖亚计划：资源-分值量化计算思路》的增量建筑回报/阶段思路可作假设来源，但其 C=1/O=3/Q=4
  是自定义资源点而非直接 VP；1.4 复利是作者假设，终局 1Q=4VP 也不能照搬（引擎 Q→矿后每 3 资源才 1VP）。
  `phase.*.qicMult` 同步调整 QIC 获得/花费/库存，默认 1。按文章“前期 Q≈矿”取 early=0.625（Q=2.5），
  8 种子 VP −1、联邦 +2、R3科技 +10；扩至 201–220/701–720 后 VP 6878/6905（基线 7072/6916）、
  联邦 108/107（基线 115/106）、R3科技 166/174（基线 156/152）、R3高级均 0。科技增加但 VP/联邦受损，
  不进入独立种子验证，保持默认 1，不再扫前期 Q 折价。
  `resources.creditGlutDiscount=0.5` 将前三轮超过 6 的信用按累计边际折价计入获得、花费与叶估值库存
  （默认 0，阈值 6；有获得/花费/库存及后期回归）。按 seed+mirrored+seat 配对，201–204 VP −181、
  联邦不变、R3科技 −2、早高级不变；701–704 VP −59、联邦 +2、R3科技 −2、早高级 +1，
  研究等级分别 −10/−21。两批全部 32 座位改变但科技同退，单个早高级与两枚联邦不能抵消损失；
  不扩样、不调阈值或倍率，保持默认 0，不再用信用过剩折价解决出口断档。
  科学/经济轨 L5 不再获得 L4 收入（引擎只取当前级收入），`researchLevelValue` 必须始终计算
  新旧收入差，即使新收入为 undefined；科学 L4→L5 失去 4k、LF 经济覆盖板 L4→L5 的实际收入均有定向回归。
  201–204 VP 83.25、联邦 1.3125、R3 科技 1.5625；201–220 VP 88.775、联邦 1.425、R3 科技 1.8125；
  401–420 为 81.0875/1.225/1.675，421–440 为 81.5125/1.4/1.65。60 局合并 VP 83.7917、
  联邦 1.35、R3 科技 1.7125、R3 高级 0.0125（旧口径 84.0375/1.375/1.7125/0.0125）。
  保留真实收入差口径，但未提升联邦、科技或早高级目标，不宣称策略增益，不再叠加 L5 罚分。
  `research.gaiaCostDiscountMult=1` 按现有盖亚机数量和原 powerCostRate 估计 Gaia L3/L4 的后续
  魔力节省，并与 scoreGaiaProject 共用 gaiaProjectCostAtLevel（有定向回归）；201–204 与
  201–220 所有座位 VP 均逐项一致（88.6375/1.5375/1.975），未成为边际决策因素，默认 0。
  `bga-research-ranker.ts` 用研究前最近完整地图、无中间地图变更及前后玩家快照严格还原普通 4k、
  L1–L3 研究。完整研究映射修正后 78 桌有 230 个合格样本，完整前瞻 Top1/Top3=42.2%/77.8%；
  人类选 nav 73、gaia 66、int 39、terra 29、eco 13、sci 10，模型首选 nav 167 次。
  其中137个首选是 nav L1/L3 的下一级射程预付，并非当前级新增；navNonRangeMult 的既有实战消融已覆盖该口径。
  旧错位标签与“零新增为0”的表面统计不得用于调权；研究 ranker 的完整地图、对手科技/助推器等仍不完整，
  高级扩展片未知，差距只用于提出假设，不能直接改权。
  实际发现旧 `scoreResearch` 对不增射程的 L1/L3 也按 +1 射程计分，遂做 `research.navNonRangeMult`
  消融（L2/L4/L5 永远按真实射程增量；0=非射程等级不计，1=旧前置口径，有 L1–L4 与倍率回归）。
  0 的两批 40 局 VP +163 但联邦 −13、矿 −192、船 −76；0.5 为 VP −72、联邦 −12、R3科技 +1、
  早高级 +2。首要联邦目标下保留默认 1，不跑独立种子、不再扫倍率；离线命中率只用于提出假设。
  `research.rangePerStep=4` 只降低真实射程收益、保留 navNonRangeMult=1：两组四种子联邦 +3，
  两组 20 局增至 +6，但 VP −260、R3科技 −6；独立 1001–1020 转为联邦 −4、VP −131、科技 +1。
  三批合计 VP −391、联邦仅 +2、R3联邦 −4、R3科技 −5、早高级 +2，增长不稳定且早期发展受损，
  保持 6，不再用降低射程价值交换后期联邦或继续扫该参数。
  曾把直接研究的 `reachablePlanets` 实际新增可及星球收益上移到 `researchLevelValue`，使拿板附赠研究/特殊能力也计入，
  并删除直接研究的重复段；两格定向测试成立，但随机池配对 201 批 VP −115、联邦/R3联邦不变、R3科技 +2，
  701 批 VP −149、联邦 −2、R3联邦 −3、科技不变，早高级均 0，201 耗时约 +11%。合计 VP −264，
  已完整撤回该统一及新增缓存，恢复**仅直接研究**计算地图收益；不要再用入口一致性为由重复这项改动。
  `reachablePlanets` 曾按引擎占用规则排除对手建筑、飞船与他人盖亚机，并给 Lantids 附加矿保留例外：
  小批 201–204 VP +15、联邦不变、科技 +2，701–704 VP +22、联邦 +1、科技 −3；扩样后
  201–220 VP −22、联邦 −1、R3科技 +10、R3高级 +1，701–720 VP −72、联邦 −3、科技 −6、高级 +1。
  合计 VP −94、联邦 −4、科技 +4、高级 +2，不符合主目标，已完整撤回，保持原可达性近似，不再重复该过滤。
  `research.incomeMult` 只调研究升级的新旧收入差，不改库存、叶估值或资源单价（默认 1，有非收入轨回归）。
  取 1.5 的两组四种子 VP −198/−5、联邦 −3/+3、R3科技 +4/+1、早高级仅 +1；合计 VP −203、
  联邦净不变，不能用人类经济轨偏好直接抬收入权重。不跑 20 局、不扫更低倍率，且勿与 leaf.incomeMult 混淆。
  `research.milestoneVp=4` 的“减少过度爬轨”对照：201–204 VP −36/联邦不变/R3联邦 +2，
  701–704 VP −34/联邦 +2/R3联邦不变，R3科技均不变。合计 VP −70，只有后期联邦 +2，
  不扩大测试，保留 6；不再叠加 levelCommit 等通用爬轨减分来重复同一假设。
  `research.synergy.final=0` 只关闭终局条件到轨道的固定适配，保留真实行动终局差分、叶值位次及其他上下文：
  四种子小样本两批联邦各+4、VP合计+47，曾看似可去重；但两组各20种子显式镜像后320座位合计
  **VP −136、联邦 +18、R3科技 −2、R3联邦 +2、R3高级0、船 −22**。201批VP −212，701批VP +76，
  小样本VP增益未复现；联邦仅+0.056/座位，不能牺牲均分、科技和飞船。保持0.75，不关闭该项，
  不再把“终局适配重复”当成当然删项，也不因小样本联邦正号推进实时化重写。
  当前 EVAL 的 `research.levelCommit=3` 另做归零消融：201–204 VP 1210（基线 1361）、701–704 VP 1349
  （基线 1247），联邦 15/22（基线 20/22），R3科技 25/35（基线 23/34），早高级均 0。
  合计 VP −49、联邦 −5、R3科技 +3，R3联邦虽 +3但全程联邦下降，不扩样，保持 3。
  参考 `strategy/research-plan.ts` 有持续研究目标，但不直接移植其锁轨/记忆机制。AI现有日志按**直接研究**统计
  （不含飞船和拿板附赠研究，不能与终局口径直接横比）：每座位至少3次时，最高轨占比≥0.6的组在201批为
  77.24VP/1.21联邦（较分散组98.84/1.58），701批为79.00/1.19（较分散组95.11/1.46），不支持强制集中。
  `bga-fed-rhythm.ts` 新增终局研究等级分布：人类3+联邦285座位的最高轨/总研究为0.281、有效轨道4.91条；
  1–2联邦27座位反而为0.341、4.44条（4+联邦为0.275、5.02条）。高低联邦不是单轨集中程度的简单函数，
  继续用轮次/终局/种族/推进片/高级片的局面适配，不加入研究目标记忆或固定锁轨奖励。
  `research.terraFutureSteps` 是从当前决策往后的回本预算，不是全程累计值：201–220 实测全程
  2.85 步/座位（228 步/80 座位），R1–R3 为 73 步。取 3/4 的 201–204 小批 VP 80.0/79.0，
  均低于基线 81.5625，联邦/R3 科技未改善，保留 5，不再按全程累计值硬调。
  `mine.base=12` 的 201–204 小批 VP 79.3125、联邦 1.25（基线 81.5625/1.3125），虽 R3 科技
  1.4375→1.5625，但全程高级片与联邦均退化，不进入 20 种子验证，保留 10。
  `mine.base=12 + upgrade.tsBonus=4` 的组合同样不采用：201–204 合计 VP −104、联邦 −2、R3科技 +2，
  701–704 合计 VP −66、联邦 +1、R3科技 −2。更多建矿挤掉升级与科技，单参数或同向组合都不能解决联邦前置。
  `eval-mine-ts-grid.ts` 进一步跑 mine=9/10/11 × tsBonus=6/8/10 的九组合，当前 10/8 精确复现基线；
  唯一小批正向候选 11/10 在 201–204 联邦 +3，但 VP −18、科技不变、首联邦卫星 +8，701–704 则为
  VP −67、联邦不变、科技 −1。其余组合均未超过当前值，组合效应仍不稳定，不扩样、不继续扫二维权重。
  另扫 `mine.clusterPv`×`upgrade.pvGain`=30/40×30/40（卫星成本4、其他参数不动）：30/40与30/30在两批
  四种子合计联邦均−6，淘汰；40/30小批VP +118、联邦不变、R3科技+2。唯一候选扩至两组各20种子
  显式镜像，320座位合计 **VP −186、全程联邦 −6、R3科技 +6、R3联邦 +16、R3高级 +6、船 +4**；
  201批VP −78/联邦−6，701批VP −108/联邦不变。早联邦与早高级仍未转为终局优势，保持40/40，
  不再沿该网格加密，也不能用R3指标增加来抵消均分与全程联邦退化。
  参考 `opening-plans.ts` 的 mine-spread 另做 `mine.spreadPlanBonus`：只在已有实验室/学院且不足 5 矿时按完成度回切，
  避免统一抬开局矿权重（有完成度、无实验室、满 5 矿及轮次回归）。12 的小批 6 局 VP +85、联邦 +3、科技 −1；
  但 201–220/701–720 合计 VP +17、联邦不变、R3科技 −10。限 R1–R2 后合计 VP −83、联邦 −6、科技 −4。
  两批方向差异大且科技受损，保持默认 0，不再调整回切阈值或强度。
  `phase.early.expansionMult=1.2` 的前两轮扩张对照：201–204 VP −57、联邦 −3、R3科技 +3、矿 +10，
  701–704 VP −35、联邦不变、R3科技 −2、矿 −8；研究等级两批分别 −12/−13。
  早扩张没有转化为联邦，且科研明显受损，保持 1，不再上调前两轮扩张倍率。
  `phase.mid.expansionMult=1` 与当前 0.9 的 201–204 逐局完全一致，R3–R4 扩张倍率不是
  实际边际决定因素，保持 0.9，不再用阶段化包装重复全局建矿调参。
  `EVAL_OVERRIDES` 已将 late.expansionMult 设为 1，不需重复测试。`phase.late.clusterMult=1`
  的 201–204 VP 85.3125、联邦 1.375、R3 科技 1.5625（当前 85.8125/1.4375/1.5625）；
  201–220 为 88.1375/1.4375/1.8125（当前 88.7125/1.45/1.8125），均退化，保持 0.7，不进入独立种子验证。
  资源行动细分：`power3`（4 魔力→2 矿）在 563 次可选决策中仅选 12 次；但飞船 3 钱改造/6 钱
  小行星已分别使用 57/61 次，不能再按“不会用船转化信用”处理。`artifact.earlyResourceBonus=8`
  在确有 R1–R2 资源圣器机会的 205/207/209/212 上，VP 96.375→93.625、联邦 1.5→1.4375，
  R3 科技 2.3125→2.4375、圣器 0.625→0.75，R3 高级仍 0；不扩大跑批，保留 3。
  `artifact.earlyResourceBonus=0` 在 201–204、701–704 及机会较多的 205–212 共 16 局均逐座位零差异，
  该溢价不是当前边际决定因素，不再上调或下调。
  `AUDIT_KNOWLEDGE_POWER=1` 在 201–204 仅找到 1 个轮首收入才解锁研究的 power1 机会，仍落后 8.43。
  `eval-counterfactual.ts FORCE_POWER=power1 ROOT_MAX_ROUND=3 ALL_SEATS=1 ROOT_COUNT=8` 在 201/701
  没有任何可比较分支：低分座位及全体前八个主决策均无合法 power1，不能把它当成二选一估值错误。
  `AUDIT_POWER_SAVE=1` 另按确定轮首收入（不算潜在蹭电）检查低额行动：201/701 各四局有 4/3 次
  不花费则下轮≥7pw、实际花费后不足的情况。`boardAction.powerSavingMult`（默认 0）只在这种
  门槛落空时比较 power1 后最佳研究与实际后续最佳主行动，静态估值含 Nevlas/脑石/art-pwt，
  不改变统一魔力单价，有跨门槛/无门槛/默认关闭回归。7 个真实冲突的净损失均为 0，0.25/1
  两批四种子均与默认逐座位一致；后续研究不如其他主行动，不应强制攒豆。保持关闭，不扩样、
  不再扫倍率，也不重复用 researchUnlockMult 或降低 spendPower 解决同一假设。
  `boardAction.futureUnlockMult` 默认 0：真实结算资源行动后，虚拟还原到下一次己方主行动，
  只给新合法的建矿/升级/联邦行动计期权分，已有合法行动不重复计；缺矿解锁与富资源零增量有定向回归。
  201–204 取 0.25/0.5 的 VP 72.125/79.625、联邦均 1.1875（基线 81.5625/1.3125），
  R3 科技 1.75/1.8125（基线 1.4375），高级仍 0。科技提升但联邦/VP 退化，不进入 20 种子验证。
  `AUDIT_RESOURCE_POWER=1` 的两批八局找到 77 个“power3 补矿后才解锁、power4 补钱不解锁”的
  升级机会，只有 3 次选择 power3，14 次与全量最优差距≤5，主要为 TS/lab。高联邦 AI 座位
  power3=1.00 次、低联邦=0.08，但样本仅 6 个高联邦座位，不能据此直接加权。
  `boardAction.oreUpgradeUnlockMult` 只给 power3 的新升级出口计值（不含建矿/研究/其他资源行动，
  默认 0，有真实新升级与 power4 零增量回归）。取 0.1：201–204 VP 1371、联邦 22、R3科技 27
  （基线 1399/21/26），701–704 全指标逐项不变；VP −28 换联邦+1/科技+1且 PI/AC少2，不扩样、
  不启用，不再扫该窄项倍率或把它泛化回 futureUnlockMult。
  `lookahead.resourceUpgradeMult` 与上述局部期权不同：真实结算研究板资源行动，只枚举**此前不合法、现在新解锁**的升级，
  以首动分+mult×第二段静态分+完整叶值比较；不给已有升级重复计值，不展开第三步、不是MCTS。
  BASE默认0，有power3→真实TS、已有升级排除和默认零增量回归。201/701各四种子小批合计VP +62/联邦+12/
  R3科技+2；各20种子初验为201批VP −136/联邦+16/科技+10、701批VP +80/联邦+10/科技+14，
  小批VP未复现但发展目标仍在。独立3001–3020为VP +96/联邦+6/科技+22/R3高级+4。
  三批60种子合计VP +40、联邦+32、R3科技+46、高级+16、R3高级+4；86.8292→86.9125VP、
  1.3458→1.4125联邦、1.9458→2.0417 R3科技。每桌VP差中位数为正但极端负局明显，属弱正向而非稳定大幅提分；
  按VP/联邦/科技独立同向纳入EVAL_OVERRIDES=1，不加防退化参数或扫倍率。`AUDIT_RESOURCE_CHAIN=1`
  复核极端负局203/711，实际资源行动均未出现链估值低于单步仍被采用，不另加baseline guard。
  三批60种子的首次分叉（去镜像）主要在R1/R2（116/61个座位），直接改选power3的52个座位合计VP +325，
  改选power4的11个座位合计VP +62；不支持按轮次或power3/4黑名单缩窄。极端负局是后续路线损失，
  不把其他座位的级联变化误归因给首次资源行动，后续需验证长期机会成本而非重复调触发范围。
  默认无GAIA_TUNE_EVAL入口在4001–4004 smoke为89.8VP/1.50联邦/R3科技2.31，非新旧对照。
  仍是快速纯估价，距147.9很远。
  `leaf.exactRound6Resources` 复用引擎 `finalResourceVp` 计算第六轮资源叶值：真实处理 II 区、脑石、
  Nevlas PI、QIC→矿及 30钱/15矿上限，替代只加 III 区+QIC 的旧近似；共享函数不改输入，
  终局正式计分仍走原有转换，普通/脑石/Nevlas/上限与输入不变均有回归。201/701/3001各20种子
  按seed+mirrored+seat配对合计 VP +14（480座位，+0.0292）、联邦+2、R3科技/早高级不变、船−4；
  单批VP分别+68/−14/−40，独立3001–3020为84.825→84.575VP、联邦1.325不变、R3科技2.1125不变。
  仅作为终局语义修正纳入EVAL_OVERRIDES=true，**不是稳定提分证据，不继续扫终局资源权重**。
  `FOLLOW_UP_AUDIT=1` 重跑201–208：第二联邦15次合法机会全部执行，第三联邦仅2次机会、执行1次；
  未执行的是R6需5卫星的形状（落后8.10），说明当前瓶颈主要是前置低成本形状/魔力供给，
  不再给已经合法的后续联邦统一加分。
  后续先排除重复路线：power7补豆→新联邦已有40种子VP−292/联邦−8，矿换豆桥也已证伪；
  免费矿片已按真实落点计值，freeMineFollowUp无正向证据，不再换名重试。
  当前60去重种子的Baltaks为70.5VP/1.3联邦，是低分族候选。固定对手池3001–3008（8种子）
  为81.875VP/1.25联邦，R3仅1.375矿、1.75实验室；蹭电接受9.625/拒绝0，不是拒绝充能造成。
  人类三联邦Baltaks样例（race10，917893455/918478936/917516958）R1常见连续TS→lab、拿板、爬轨，
  但仅用于提出假设。3012固定池原始76VP/1联邦，第三主行动把tech8/sci换成tech5/sci为86VP/1联邦、
  R3科技3；另一科技组合反而73，不能按单例给tech5或Baltaks专属科技加权。ROOT_MAX_ROUND=2的
  5001普通矿反事实为空，不应编造建矿候选。维持统一估价，不增加该族建矿/科技固定溢价。
  另以未调参5001–5004扫描前两轮每座位两个主行动的实际与两个最佳模型替代（64个整局分支），
  正收益主要是个别升级落点、科技/轨道或地形行动，未形成可统一加权的重复模式。Baltaks 5001 seat2
  第二主行动的tech8/sci→tech8/gaia整局52→118VP、0→2联邦，但`AUDIT_RESEARCH_FEDERATION=1`
  核实研究后仅I区0→3豆，新的≤4卫星普通联邦为0；不是立即补豆解锁，不新增研究→联邦链。
  后续完整追踪显示其R1继续power2建矿/gaia L3、Baltaks盖亚机换QIC并登Eclipse，R2再升lab走gaia，
  R3补矿/TS，R4才以4卫星形成首联邦（终局118VP/2联邦）；是同族盖亚轨+地行动+飞船的多回合路线，
  不能归成短链或固定gaia溢价。原tech8/sci路线52/0、eco路线67/2，整局分叉不证明单一载荷因果。
  扩展到5005–5008后，Baltaks 5006 seat0首行动TS→gaia也出现66→131VP、1→2联邦，形成两个同族正例。
  因此新增默认关闭的`research.startingGaiaOption`及`FactionHooks.adjustResearch`（统一researchLevelValue入口，
  直接/附赠研究共用；只对该族自带gaia L1→L2且R1–R3生效），不改资源价/其他族；有等级、轮次、他族与默认0回归。
  实验值16在两种原池原生决策中精确复现5001 52→118/0→2、5006 66→131/1→2，不是仅强制分支。
  但固定Baltaks/Firaks/Xenos/Ivits池201/701各四种子配对：目标族合计VP+14、普通联邦−2、R3科技−8、船−14，
  整桌VP−44、联邦−2、科技−8、高级−4；201目标族仅+6VP且联邦不变，701有94→65的显著反例。
  **不纳入默认、不扩20种子、不扫该期权值**；可选消融与测试保留，两例高收益不能外推为普遍种族加成。
  另核对5003/5006/5008的TF Mars改造建矿高收益分支：`ship-terraform-step`已正确计3钱、1免费步、
  免Gaia居住费、排除asteroid/proto加分，未发现低估。`score1`与advtechlf6按参考`receiveTerraformingStepTriggerIncome`
  的stepsReq全步计（含免费步），矿石费才按paidSteps；已对齐`mine.ts`和`data/scoring.ts`的冲突注释，
  不改变引擎或估价行为，不用这些单例再加飞船/地形行动权重。Bescods-up的eco/sci候选仅差0.2–3分，
  整局大分叉同样不支持固定轨道加权。
  `leaf.mineMult` 从0.5提高到1（叶估值保留既有矿，非固定mine.base加权）的小批对照：201批VP+38、联邦−2、
  R3科技+4、高级+6、矿+58、船+18；701批VP−372、联邦−6、科技−12、高级−8。合计VP−334、
  联邦−8、科技−8、矿+66、船+28。增加矿/船并未转成联邦，第二批明显退化，**保持0.5，不扩样、不调中间倍率**。
  再做`leaf.mineMult=0`的归零消融：小批合计VP+34/联邦+4/科技+18但VP批间反向，扩至各20种子后，
  201批VP−366/联邦−26/R3科技+24，701批VP−360/联邦+12/R3科技+26。合计VP−726、
  全程联邦−14、R3联邦净0、R3科技+50、高级−6、矿−552、船−30。它以发展和VP换科技，
  **不采用、不跑独立种子，不能把删除既有矿叶值当作无成本去重**；默认仍0.5。
  阶段化对照`phase.late.expansionMult=0.7`（当前EVAL为1）两批小批VP分别−66/+90，合计+24；
  联邦−8、R3科技净0、高级+2、矿−32、船净0。VP方向不一且首要联邦下降，保持1、不扩样，
  不再用阶段化包装重复矿叶值调参。
  `eval-geodens-economy.ts AUDIT_PI=1` 记录合法PI时的即时可建新类型、剩余类型及终局；201/701各四种子
  共13次合法PI均未选择（R1有2–3种新类型时也多半落后）。但强制R1 PI的完整反事实为201 93→88VP/
  2→1联邦，701 63→54VP/1→1联邦；资源量化文章的“按剩余可殖民类型计PI收益”不能推出早建溢价，
  不实现动态Geodens PI加成、不扩样，保留当前固定估价与该审计入口。
  反事实工具参数注意：`ROOT_SEAT`限定后`rootIndex`仍是筛选、截取后的列表索引，不是全局根编号；
  需要先看对应文件/输出，避免空结果误当负证据。本例最终按实际两个开局根重放并断言非空。
  `lookahead.resourceFederationMult`（BASE默认0）是不同于免费ore→token桥的主行动实验：只评价power7补两豆后
  新解锁的普通联邦，已有形状排除，有真实卫星费用、已有形状和默认关闭回归。201/701审计共34个机会、
  8个距首选≤5，但配对结果为201批VP −134/联邦−4、701批VP −158/联邦−4，合计VP −292/联邦−8/
  R3科技0/R3高级0。新联邦的即时收益无法补偿资源与后续路线损失，不纳入EVAL_OVERRIDES、不扩样、不扫倍率；
  已采用的resourceUpgradeMult=1不受影响，不把该负结果误记到资源→升级链。
  `lookahead.resourceResearchMult`（BASE默认0）只在R1–R3评价power1/5后新解锁研究，已有研究排除，
  有真实补知识、已有研究、R4与默认关闭回归。两批21个机会仅3个距首选≤5。小批VP +76/联邦+4/R3科技0；
  各20种子扩样为201批VP −80/联邦+4/科技−4，701批VP −62/联邦0/科技+4，合计VP −142、
  联邦+4、科技0、科研等级+4、船−4，小批增益未复现。不是静态researchUnlock权重的重复实现，但仍无实战收益；
  不跑独立种子、不纳入默认、不扫倍率。resourceUpgradeMult=1仍保持，不泛化成资源→任意行动。
  `lookahead.resourceMineMult`（BASE默认0）是已有oreMineUnlock近似的真实两段替代实验：仅R1–R3当前无矿可建时，
  评价power3后新普通矿；开启时自动关闭静态近似，并在原单步、真实新矿、已采用的真实升级三者中取最高值，
  不让新链覆盖更好的已有路径。有真实新矿、近似去重、升级竞争、已有矿与默认关闭回归。修正后两批配对VP −56、
  联邦+4、R3科技+2、矿+2、船+6、高级0，均分不支持，不扩样，保留oreMineUnlockMult=0.5，新开关不启用。
  先前未取最大值的resource-mine输出已作废，未用于采用决策。
  `boardAction.oreMineUnlockMult=0.5` 是不同的“重新开启扩张”口径：R1–R3 真实结算 power3，仅在当前没有任何
  合法 build-mine 时，给新合法矿计算「最佳新矿静态分 − 当前其他主行动最佳静态分」的正向净差，第四轮/
  其他资源行动不加分；有新增候选、净差公式、默认关闭与重复评分回归，按 EvalCtx 缓存原始净差。
  来源不是权重猜测：seed701 的 Taklons 在 R3 有 26钱/0矿（此前建的矿已继续升级），power4 原局 45VP/0联邦，
  强制 power3 后 AI 连续建矿、真实终局 89VP/2联邦；0.5 在原生决策中复现 89/2，R3末矿由 0→2。
  201/701 小批合计 VP 507→545、联邦 7→9、R3科技不变；独立 1001–1020 为 VP 1414→1412、联邦
  23→24、R3科技 38→39、R3联邦 6→7、R3末矿 37→40、卫星 122→119（16 局完全不变）。
  随机池 2001–2040 共 40 局 160 座位再复验：VP 13480→13562（+82）、联邦 193→196（+3）、
  R3科技 312→314（+2）、R3联邦均 103、全程高级 48→52；矿 922→919、卫星 757→778，非全指标提升。
  加权前每局均时 4966ms，加权后 6623ms（+33%），故加入缓存。证据达标后纳入 `EVAL_OVERRIDES=0.5`，
  BASE_CFG 仍为 0，不是 futureUnlockMult 的泛化，也不启用 MCTS。
  `eval-power4-ablation.ts` 用合法候选过滤做受控消融（不改引擎），支持 `EXCLUDE_POWER4=1` 与
  `EXCLUDE_MAX_ROUND=3`，同固定族/顺位比较。201–208 基线2557VP/43联邦/R3科技54；全程禁用为
  2557/45/51，仅前三轮禁用为2611/45/51（R3高级0→2）。独立701–708 基线2530/46/54，
  前三轮禁用为2517/44/56（高级1不变），两批方向不一致，不采用硬禁用，也不改 power4 权重。
  同池逐 seat 的 power4 为24/32与26/32次，即0.75/0.8125每座位，进一步证实旧每桌频率口径。
  `AUDIT_PASS=1` 复核 seed201 的四个 R1 Pass：三例没有建设替代，Firaks 换助推器优于登船；
  不新增 Pass 惩罚。后续如研究 power 行动，须以真实资源出口而非旧倍数错觉为依据。
  缓存后与未缓存的同 160 座位 VP/全部画像逐项一致（160/160）；均时 6623→6679ms，且与全仓测试并行，
  不宣称加速。缓存只用于同状态去重，不改变采用证据。另用同 40 局验证“仅当前完全无矿可建时触发”，
  与未加限制的 160 座位全部一致；据此将该限制固化为机制语义，删除临时 `oreMineRequiresEmpty` 配置项，
  不再保留多余触发开关。
  `boardAction.strandedOreMult` 是不同的断档口径：只在 power4 后静态首选 Pass 时，计 power3 新发展相对 Pass 的净收益，
  不启用通用解锁；有换钱仍可发展/换矿仍应 Pass 不加分的定向回归。`eval-resource-stranded-audit.ts` 在 20 局
  找到 18 次真实断档，AI 11 次换钱、6 次 Pass、0 次换矿。0.25 倍在 201–206 只有 seed205 改变，整桌 VP +92；
  但 201–220/701–720 合计 VP 13842 对 13815（+27）、联邦 224 对 224、R3 科技 299 对 298（+1），
  耗时约 +55%。没有联邦或均分净改善，保持默认 0，不再扫断档倍率。
  参考引擎 `strategy/economy-plan.ts` 的组合成本思路另做了 `developmentBundleCoverage`：按基础矿、真实升级路径和下一次研究
  计算组合覆盖（含 Bescods 路径）。第一版把它乘在库存上，连正常发展也因消耗资源被惩罚，6 局 VP −56，不能采用。
  改为 `boardAction.bundleCoverageMult` 只对不推进版图的资源行动计算覆盖增量后，6 的 6 局仍 VP −34、联邦 −2、科技不变。
  通用覆盖会让知识/矿行动争夺错误的下一目标，不能代替一致规划；保持默认 0，不再扫倍率。
- **leech 阶段倍率 early 1.4 / mid 1.1 / late 0.7 是峰值**——邀约看接收者自身在范围内的
  最高建筑电力，不看行动者的新建筑（规则书与参考引擎 `pl.buildingValue` 同口径），不要按行动者电力改写。
  `upgrade.chargeOfferMult`（默认 0）在普通/飞船升级真实结算后重复计算该邀约成本，有定向回归。
  取 1 时 201–204 VP −87、联邦 −5、R3科技 +4，701–704 VP +2、联邦不变、科技 −1；
  合计 VP −85、联邦 −5、科技 +3，不扩样、不启用，不再扫升级邀约倍率。
  充能响应直接走
  按实际可充入量计费的静态评分（前期即使扣分也接受），不走会把 III 区误判为贬值的深搜。
  `mine.leechPull=1.5/2` 的 201–204 VP 82.375/77.875、联邦 1.375/1.3125，
  R3 科技均 1.5，均退化且卫星/联邦升至约 4.50/5.05，保留 1.2，不再提高蹭电选址权重。
  降到 0.8 的两组四种子首联邦卫星 +10/+4、VP −17/−12、联邦 −1/+2、R3科技 −2/−1，
  形状反而更差且科技下降，不再继续降到 0，蹭电拉力上下调均不采用。
  `leaf.leechUnique=true` 按对手建筑去重后，201–204 VP 81.8125、联邦 1.3125、R3 科技 1.5625，
  低于默认的 84.0625/1.375/1.5；去重未改善挤簇，不进入 20 种子验证，保留原口径。
  `eval-counterfactual.ts AUDIT_LEAF=1` 另把行动后直接调用引擎 `finalScoring` 作为无权重叶值对照：
  1007–1010 训练根中模型分差/终VP差相关0.207，1011–1012 留出为−0.485；即时终局对照为0.208/0.077，
  不支持线性替换叶值。`bga-choice-ranker.ts` 的同159个可严格还原建矿中，原前瞻人类Top1为86.8%，
  `mine.leechPerPlayer+leechPerPlayerNet` 按每个对手最高pv净收益计值时升为92.5%，但两批实战合计
  **VP −88、联邦 −1、R3科技 −4**。仅按对手玩家去重（`leechPerPlayerNet=false`）则为
  **VP −55（201批−14、701批−41）、联邦净不变、R3科技 −4**，不采用任一版本。
  共享 `chargeNetValue` 必须让 pv≤0 直接返回0，否则会把无电力对手的vp成本夹成+1；已补无对手回归，
  默认关闭路径逐座位恢复原基线，受污染的第一批对照全部作废。人类一致性提升不能替代配对实战，
  不再将按玩家去重换名重扫。`colonizationLinks` 在1007同叶值建矿例中无有效连接，未进入生产估值并已移除。
  `eval-counterfactual.ts` 的 `ROOT_PER_SEAT=1` 现隐含 ALL_SEATS，修正此前仍先筛最低座位的问题；
  强制实际行动的终VP与基线逐点校验通过。`leaf-seats-cf-*` 每座位前3个主决策、前三候选做逐种子留出：
  1007/1009/1010 的行动类别残差修正在三个留出集上全部比不修正差（beta 0与0.5、shrink 0与8同结论），
  不把类别平均收益差写成生产偏置。seed1007两个同叶值建矿虽为67VP/0联邦对129VP/2联邦，实际费用相同，
  但后续路线在组联邦前已明显分叉；九条建矿形状对照也不支持统一卫星成本修正，不能据单例重开bridgeCostRate。
  一次1008采样超过600s后缩为每座位3根，但最终输出混入前次超时任务尾随内容，JSON校验失败，整份弃用且未用于上述留出；
  长采样须设置命令超时并分段，逾时任务输出路径不得同名重用，空文件/半写入文件不得进入拟合。
  `leaf-residual-crossval.json` 保存其余三种子12根/种子、24替代/种子的完整校验与结果。
  `charge.vpCostRate=0.75` 的 201–204 VP 78.0、联邦 1.3125、R3 科技 1.4375，
  均低于默认 1 的 83.9375/1.375/1.5，R3 高级仍 0；默认前期已积极接受扣分充能，不再降低接受成本。
- `gainValue` 的名义 `chargePower` 曾改为按当前可充 token 实充封顶（含同包新 token、脑石和 tech9/tink2），
  并有 0/部分充能/新 token/脑石定向回归；但 201–220 VP 84.0、联邦 1.35（当前 88.6375/1.5375），
  701–720 VP 83.775、联邦 1.275（当前 83.9625/1.35），R3 科技均略降，已撤回实现和测试。
  收益估价保留发展预期，不把即时 token 上限当作长期价值；被动 charge 响应仍按实际充入量计费，勿混淆。
- **联邦凑组（分量感知，score.ts ownComponents）**：分量电力统一用引擎 `federationPvOf`
  （含空间站/Lost Planet；`buildingPowerValue` 仍用于充能/升级增量），无建筑 Lost Planet
  也进入 ownSet；有定向回归。20 种子 VP 86.375、联邦 1.3875，基本持平，保留口径修复。
  纯估价 leafWeight 0.8/1.0 的 4 种子 VP 76.3/78.4（基线 81.3），保留 1.2。
  贴单分量给凸形（pv≤5 峰值）；
  未达门槛的多分量合流轻罚（0.5×pv）；达到 7（Xenos PI 为 6）则按完成组估值，仍保留超 7 贬值。
  3+3+1 电的真实零卫星联邦有定向回归；20 种子 VP/联邦/R3 科技与基线完全相同，仅作语义修正。
  新种子按 2 格桥接 pv 给凸形。**普通族禁入区（已入联邦格+邻格）不计入新组 pv**。
  Ivits 必须扩展旧联邦：`ownComponents`/`nearbyGroupPv` 保留其旧联邦邻格，且不受普通族邻接惩罚。
  `federationPlacementValue` 的 touching/合并分量也必须使用 `excludeFedAdjacent=true`，否则会把
  旧联邦邻格中依法不能再入新联邦的建筑算入电力；普通族排除与 Ivits 保留均有定向回归，
  201–220 逐局与基线一致，属语义修复。升级贴大惩罚的 `ownComponents` 也统一排除禁入格，
  有/无禁入建筑的等价升级场景回归证明评分一致，201–220 同样逐局不变。
  **Ivits 扩展时引擎的总电力目标是 7×标记数，但尚未入联邦的新分量仍需补约 7 电**（新分量 7 +
  旧联邦 7 已达第二枚的总目标 14）；增量估值仍按 7，不能把总门槛套到未入联邦分量。误按
  7×(已有普通标记+1) 估值后，落盘实证 seed203 的 Ivits VP 135→69、联邦 3→1，seed702 为 73→101、联邦仍 2；
  全局 201–204 VP 89.0→83.5625，701–704 为 71.625→73.625。小批方向不一致且增量口径错误，已精确撤回并恢复基线。
  固定池 20 种子 Ivits 联邦新旧均 1.65（VP 80.15→80.45）；独立随机 20 种子全局 VP 80.612→80.412、
  联邦均 1.288，属规则口径修复而非性能提升。孤立选址惩罚与 clusterMult>1 都伤扩张，勿加。
  `eval-counterfactual.ts` 新增仅本地审计的 `ROOT_CONNECTION`/`FORCE_CONNECTION`（attached/bridge/isolated/
  connected）与 `FORCE_SAME_COST`：连接按真实分量和至多2卫星BFS，费用取真实apply前后资源差；不改变生产估价。
  1001–1008 的 R1–R3 共44次普通建矿为5贴建、27可桥、12孤立；孤立样本多数没有合法连接替代。
  同矿/钱/QIC花费且确有连接替代的两例：1005 Geodens 原孤立矿93VP，桥接87/88VP；同seed Hadsch
  原孤立83VP、同花费桥接99VP，但两条路线均1联邦、R3科技均3，其他同花费桥接候选更低。
  高卫星旧联邦禁入区没有发现滞留建筑。不能把少数更高VP的路线直接转成孤立惩罚，也不新增连接权重；
  不做“孤立即错误”的配对消融，仍优先区分实际可达性和资源成本，避免重复付射程/改造费凑形状。
  `federation.spaceStationPvMult=1` 将 Ivits 空间站的实际 1 电计入 `federationPlacementValue`
  （默认 0 为旧近似；有开关对照回归）：201–204 VP 83.1875、联邦 1.50、R3 科技 1.5625；
  201–220 VP 87.075、联邦 1.5125、R3 科技 1.95（当前 88.6375/1.5375/1.975）。
  Ivits VP 84→67.25、联邦 1.75→1.5，完整形状项叠加后过度奖励空间站，不进入独立种子验证，默认 0。
  `mine.clusterFlat` 的独立新种子奖励也不可用：4/8 的 201–204 VP 80.9375/74.0、联邦
  1.3125/1.1875（当前 83.9375/1.375），R3 科技均 1.5 未升，保留默认 0，不扩大跑批。
  `mine.growthRoom=2` 同样退化为 VP 77.9375、联邦 1.1875；4 虽 VP 84.0625，但联邦 1.1875、
  R3 科技 1.375、卫星/联邦 4.95，仍不符合目标，保留默认 1，不再用空地数量替代联邦形状规划。
  已组联邦按满值组计入潜力（否则深搜系统性拒绝组建）。
  当前纯估价的 `mine.clusterPv=50` 两批四种子配对：201 批 VP −21/联邦 −2/R3科技不变、矿 +10，
  701 批 VP −59/联邦 +1/R3科技 −1、矿 +5；合计 VP −80、联邦 −1、科技 −1。
  更多殖民没有转成联邦，保持 40，不再扫 clusterPv。LF 新族 PI/地形/特殊行动及魔力、射程
  口径复核未发现漏算；601 次实际普通/飞船 TS、实验室升级没有一次把新联邦分量推过门槛，
  无需加入无行为收益的飞船超额惩罚。
- **联邦标记（values.ts federationTokenValue）**：绿面票稀缺敏感计价——无其他未翻
  绿面票时按 advTicketExpectation 显著加价，已有票只 +1.5。L5 翻面门票 3+0.25×
  资源面，L4 轨+可覆盖片在手时再 +6。
  `tech.flipBase=6`（默认 3）按 seed+mirrored+seat 配对：201–204 逐座位不变，701–704 VP 1196
  （基线 1247），两批联邦 20/22、R3科技 23/34 均不变，早高级为 0。合计 VP −51且主目标无改善，
  不扩样、不再提高门票成本，保持 3。
  `federation.tokenOutletMult` 给 fed4/fed5 的 2 矿/6 钱新解锁升级行动计增量（BASE 默认 0）。
  AI 首联邦 47/79 拿 fed5；人类面板 `fedTiles` 多重集合差集还原显示全部联邦中 fed4 197 次、
  fed5 186 次（3+ 联邦组，N=1062），不是简单的矿石偏好。定向场景验证缺矿解锁 TS 时
  fed4 反超、已有升级不额外加值；旧口径 201–204 VP 83.0（基线 89.0）、701–704 VP 70.4375
  （基线 71.625），科技均不增，完整升级分导致标记选择过度偏向解锁链。
  新口径只取新解锁升级相对原有主行动的净增益，不再把整段升级或组联邦局面差重复计入（有定向回归）。
  1 倍的 6 局 VP −38；0.25 倍在同代码 201–220/701–720/独立 1001–1020 的 60 局中
  VP 20737 对 20558（+179）、普通联邦 332 对 329（+3）、R3 科技 465 对 457（+8），
  早高级不变，纳入 EVAL_OVERRIDES=0.25。仅为小幅改进，三联邦目标远未达成；语义修正后
  历史比较必须重跑当前默认，不能用旧基线冒充同代码基线。
  `eval-federation-mine-outlet.ts` 找到 105 个 fed4 新矿候选，23 个新矿分高于其他后续行动，但仅选取 fed4 两次。
  `mineTokenOutletMult=0.25` 独立评价前四轮新矿净增益（默认 0，有已有矿/fed5/轮次回归）：两组四种子
  逐座位零差异；完整 201–220/701–720 的 VP 分别 −60/−13、联邦 −1/0、R3科技 +1/0、矿 −2/−1。
  合计 VP −73、联邦 −1、科技 +1，不跑独立种子、不扫倍率，保持默认关闭，不能把新矿解锁次数直接当成发展改善。
  fed6 的 `knowledgeTokenOutletMult` 只给两知识新解锁研究相对原有主行动的净增益（默认 0，有定向回归）。
  20 局审计有 92 个相关状态、55 个正净增益，但默认从未选 fed6；0.25 倍在 201–220/701–720 合计
  VP −171、普通联邦 −2、R3 科技 +4、早高级不变（两批分别 −138/−1/+2 与 −33/−1/+2）。
  净研究出口虽能触发却同时牺牲 VP 和首要联邦目标，不跑独立种子、不扫倍率，保持默认关闭。
  当前 60 局标记分布中 fed5 149 次、fed3 仅 3 次；人类 3+联邦组为 fed5 186、fed3 86。
  `eval-federation-token-audit.ts` 已补记信用标记的实际上限损失：201–220 fed5 被选择 54 次，
  fed5/fedlf5 没有一次发生信用上限浪费，无需给标记收益加库存上限，也不再重复信用过剩折价路线。
  审计发现 fed2/fed3 在现有统一资源价下始终静态同分，平局几乎固定 fed2。`federation.powerTokenReserveMult`
  只在 fed3/fedlf8 上按后续联邦数、当前卫星支出和魔力缺口加最多 2 分储备价值（默认 0，Ivits 豁免，
  有低/足魔力、其他标记和 Ivits 回归）。取 1 时两批 fed3 从 0 增至 3/4 次，但 201–204 VP −73、
  联邦 −1、科技不变，701–704 VP +2、联邦/科技不变；改变标记分布不等于发展改善，
  不扩样、不扫倍率，保持默认 0，不再为对齐人类分布直接抬 fed3。
  `eval-board-fit-audit.ts`/`eval-federation-path-audit.ts` 未发现足以调整轨道权重的板块信号；
  `eval-federation-token-audit.ts` 证明 fed3/fed4 多数进入前瞻，只是统一价格下与 fed5 近似等值。
  `eval-tech-source-audit.ts` 的 20 局中 Rebellion 三 Q 科技行动合法 12 次、选取 6 次，
  不宜再加固定来源奖励。当前 AI 前三轮主行动 14.59，人类三联邦玩家 21.47；Pass 时几乎无合法建矿，
  钱有结余而矿/知识出口不足，不能简单抬 Pass 惩罚。
- **第二座学院给惩罚**（6o+6c 极贵、AC2 无收入轨）；TS 给固定溢价（经济骨干+电力密度）。
  `secondAcademyPenalty=4` 的小批 VP 86.4375（当前 85.8125），但 201–220/401–420/421–440
  合并仅 83.9167、联邦 1.3583（当前 84.0375/1.375）；12 的小批 VP 85.75，也无提升。
  保持默认 8，不再扫第二学院惩罚或强制早 AC2。
  AC2 无收入轨但每轮特殊行动 +1Q（Baltak +4c）：`ac2SpecialValue` 必须同时计入升级评分与叶估值，
  不可只计 AC1 知识收入。201–220 VP 87.5125、联邦 1.3875；401–420 VP 80.25、联邦 1.275，
  与前轮基本持平，R3 AC2/高级没有改善，属能力口径修复。401–420 唯一 R3 高级来自叛乱号拿板，不是 AC2。
  BGA 的 `hasUsedAcademyAction` 证实 AC2 的特殊行动 `actionId=8` 给 +1Q；真实案例把它与已有 QIC
  凑成叛乱号 3Q 拿板。`upgrade.ac2QicOutletMult` 默认 0，实验只评价额外 1Q 新解锁的真实
  QIC/飞船行动，不改统一资源单价；一次性目标（含射程建矿）不按剩余轮数重复，资源/按轮VP行动保留重复。已覆盖阈值、
  最佳载荷、一次性与 Baltaks 例外的定向回归，并按 EvalCtx 缓存重复出口计算。
  201–220 VP 89.30、联邦 1.5375、R3 科技 1.975（基线 88.6375/1.5375/1.975）；
  701–720 VP 85.00、联邦 1.3125、R3 科技 1.7375（基线 83.9625/1.35/1.75）。
  401–420 VP 84.60、联邦 1.3625、R3 科技 1.725（基线 83.3125/1.3875/1.725）；
  421–440 VP 84.10、联邦 1.475、R3 科技 1.75（基线 83.725/1.475/1.725）。
  四批 80 局 VP 85.75、联邦 1.421875、R3 科技 1.796875（基线 84.909375/1.4375/1.79375），
  VP 同向小升，联邦仅少 5 枚、科技近似持平；默认入口 60 局与实验逐座位一致，纳入 EVAL_OVERRIDES=1（BASE 仍 0）。
  EvalCtx 缓存 + 专用 QIC/飞船枚举使四种子累计耗时 99.6s→31.6s；专用枚举必须过滤 `passedPlayers`，
  否则 Pass 推进片估值与总行动枚举不一致（有定向回归及默认入口复验）。全仓 typecheck/test 通过（eval-v3 133 项）。
  Taklons 脑石原先不进叶估值库存；实验按 I/II=1 token、III=3 点可花魔力、Gaia=延迟回收
  补齐后，固定池 201–204 的 Taklons VP 68.75→67.25、研究 6.75→5.75、联邦仍 1.25，
  全体 VP 73.5→70.75，已撤回。不要把“某能力未进富叶估值”直接等同于补上就会更强。
  圣器弃豆 `artifactPowerCost` 已按普通 I/II/III token 后的脑石位置计费：III 区脑石只等同
  一枚 III token 的机会成本，不当三点花费；I/II 区脑石回 I 不另计。一次性资源圣器
  `artifactResourceGain` 直接复用引擎 `gainResources`，处理 15o/15k/30c 上限及 Gleens
  AC2 前 QIC→矿；拿圣器与 Twilight 探索预期共用。脑石、上限、Gleens 转换和真实 apply 均有
  定向回归。201–204/701–704 两组小批逐座位不变，保留规则口径，不宣称性能提升。
  Taklons 专属 `piUnlock` 18→10 的同池实验：R3 科技 1.0→1.25，但 VP 68.75→64.0、
  研究 6.75 不变、联邦 1.25 不变，已恢复 18；早 PI 不是其低分的单一原因，不再沿此方向调权。
  BGA 桌 917981626 的 Taklons 记录出现实验室升级 `[BS][ORE2]`；参考 AI 的
  `resources/planner.ts` 也含 `3pw->3c`。这是通用 `1pw→1c` 的三次等价组合，不是额外种族能力。
  `taklons-pw3-3c` 已补入正常免费兑换枚举，使 III 区脑石可按 3 点一次支付换 3 钱（此前只有
  harness 的 times/brainstone 覆盖，正常枚举不能表达）；仅有脑石在 III 区时实际结算、他族不可见，
  并有枚举/结算回归。201–220 与 701–720 共 160 座位与基线完全一致；候选中出现但未被实际选择。
  保留合法表达，不宣称性能提升，不因此重新全局开启已证伪的 resourceBridge。
  `eval-faction-ablation.ts` 支持 `ABLATE_FACTION` + `ABLATE_CFG` 的进程内单族消融（固定座位、地图与顺位，记录
  充能/烧脑/卫星）；无 cfg hook 时显式报错，不静默忽略。Taklons 的 III 区脑石不会被 burnPower 烧掉，
  烧的是 II 区普通 token，现有 scoreBurn 的脑石保留口径正确，不能按“脑石消失”修复。其 `mine.leechPull=1.2`
  对照原值 2 的同座位 201–204/701–704 八局：VP 507→504、联邦均 7、R3科技 14→15、卫星 50→48，
  不启用、不继续降低。基线接受充能 73 次、拒绝 0 次，低联邦不是少接受蹭电的直接结果；卫星/形状
  仍是优先审计方向，但不能据此重开已证伪的全局 leechPull 扫描。
  同池 `setup.nearOpponent=2`（原 4）八局 VP/画像/初始落点逐项一致，不是当前边际决定因素。
  `mine.factionBase.taklons=12`（原全局 10）八局 VP 507→484、联邦均 7、R3科技 14→15，
  R3矿总量均 13、Lab 12→13；加权没有增加扩张，保持原值，不再沿该族 mine.base 上调。
  `eval-faction-ablation.ts` 记录初始矿距离/两格对手/R3分量与最少卫星：人类三联邦 Taklons（15 个样本）
  R3为 5.07矿/0.80TS/1.07Lab，AI 同池约 1.625矿/0.625TS/1.5Lab，但单纯建矿加权不能复制差距；
  后续须逐行动区分可负担落点缺失与升级/研究机会成本，不把人类高联邦组画像当固定日程。
  `eval-counterfactual.ts` 新增 `TECH_CHOICES=1`（固定建筑 hex/to 与研究推进，只换科技片）和全局
  `rootIndex`；seed701 的 Taklons 第三座实验室原路径为 89VP/2联邦，同实验室改 tech1 为100/2，
  直接改走 build-mine 则只有52/1，故不加通用实验室惩罚。201/202/701/702 共18个科技片同根分支
  方向不一致：202 的 Taklons tech1 为67VP/2联邦（原 tech8 为48/1，R3科技2→3、高级0→1），
  但其他 tech1/tech2/收入片也有明显反例，不按单块片或种族加固定分。其后续是额外矿→首联邦→
  fedlf2 科技，不是 Rebellion 的 QIC 科技链。`AUDIT_TECH_OUTLET=1` 可算选择后新矿净出口，
  但盖亚轨获得的盖亚机也开启小行星、对手后续还会抢格，不能把整个主行动的新候选都归给科技片；
  该假说未进入生产估值。此前第四轮/通用解锁与资源桥的负结论不变。
  回合计分实测：2822 局人类 4p 基础（旧脚本误标 LF）的 `Round bonus` 为 24.426/座位，`reference/harness/eval-round-scoring.ts`
  重放 AI 201–220 为 14.275（R1–R6=2.2875/1.475/2.1/2.825/2.3625/3.225），后期差距更大。
  `scoring.currentRoundMult` 默认 1；取 1.25/1.5 的 201–204 VP 78.8125/76.625、联邦均 1.1875
  （基线 81.5625/1.3125），R3 科技也未同步提升，不启用。回合分差距不能靠放大眼前得分单独修复。
  按行动归因，人类建矿/升级/研究/联邦回合分为 7.909/10.448/3.323/2.747，AI 为
  5.625/6.25/2.025/0.375，全面发展事件不足而非单一计分板权重。`nextRoundMult=0` 的 201–204
  VP 75.9375、联邦 1.125，不启用。一次性组联邦不再叠加下一轮 score4（`scoringVp(..., false)`），
  因该得分不会在当前行动之后自然重触发；201–220 逐局与基线完全一致，属语义修复而非性能提升。
  `nextRoundMult=1` 的 201–204 逐座位不变（83.375/1.4375/1.625），但 201–220 VP 86.2875、
  联邦 1.525、R3 科技 1.8125（当前 88.6375/1.5375/1.975），不进入独立种子验证，保留 LF 的 0.8。
  `final.actionWeight=0.25` 只减行动里的终局边际分、保留叶估值：两组四种子 VP −98/−27、
  联邦 −2/+2、R3科技 −1/−2，合计 VP −125、联邦净不变、科技 −3。保持 0.5，不扩样，
  不再把终局行动分当作无代价的重复项削减。
  提高到 `final.actionWeight=0.75` 的对照：201–204 VP 1326（基线 1361）、701–704 VP 1255（基线 1247），
  联邦 20/22（基线 20/22）、R3科技 23/34（基线 23/34）、R3高级均 0。合计 VP −27且主指标不变，
  不扩样，仍保持 0.5。
  `boosterValue(forSetup)` 的 Pass VP 不再硬编码 1，而是与普通换片共用阶段倍率（R1–R2=0.55）；
  201–220 VP/联邦/R3 科技 87.8875/1.425/1.825，401–420 为 81.1875/1.225/1.65，421–440 为
  82.9625/1.4375/1.6375。60 局合并 VP +0.5167、联邦持平、科技微升，作为小幅改进保留；
  单批联邦仍有正负波动，不宣称已解决三联邦或早高级片目标。
  接入阶段倍率后再扫 `passBoosterMult.early`：0.40/0.70 的 201–204 VP 83.0/81.3125，
  均低于 0.55 的 83.9375；0.70 联邦还降至 1.1875，保留 0.55，不扩大跑批。
  `scoring.setupSpecialMult=0.5/0` 的 201–204 逐局与当前配置完全一致，特殊行动估值并非这些
  开局的边际决定因素，保留 1，不因信用片比例继续盲调该项。
  `eval-action-audit.ts` 的 `AUDIT_PASS=1` 可打印 R1 Pass 的资源与全量前三候选；201–204 的 16 个座位均在 R1 Pass，
  但 seed201 座位0此前已有 6 次主行动，不能把 R1 Pass 本身当成不发展的证据。
  曾把普通换片及叶估值中的推进片收入持有期同时缩到仅下一次结算（开局、特殊行动和 Pass 得分不变）：
  201–204 按 seed+mirrored+seat 配对 VP −102、联邦 −3、R3科技 −2，已完整撤回，不跑第二批、不再扫持有期。
  `eval-booster-distribution.ts` 统计供应出现时的选取率：AI 在两批 40 局中 booster2 为 24/24、
  booster3 为 26/39、booster10 为 22/63、boosterlf3 为 16/57；人类三联邦玩家的原始选取份额
  则更多分布在射程/魔力片。原始份额与供应率口径不同，只用于提出假设。
  `eval-booster-distribution.ts` 的 `AUDIT_SPECIAL=1` 可在选片/换片时虚拟持有 booster4/5/lf4，读取下一轮真实
  特殊行动候选静态分；只把最高落点当假设，不能与全期收入 NPV 直接等值比较。201–208 的 booster4 有 18 次开局供应，
  最高真实候选 34.37 但未选， booster5 有 11 次开局供应、最高 25.15 未选；boosterlf4 的 48 次供应未产生
  合法候选，但引擎已有合法射程/盖亚机定向回归，不能据零候选判枚举遗漏。`scoring.setupSpecialMult=2` 的两批
  四种子：201–204 VP 1279、联邦 21、R3科技 31、R3联邦 13、R3高级 0（对照 1293/20/33/14/1）；
  701–704 VP 1347、联邦 22、R3科技 38、R3联邦 9、R3高级 0（对照 1253/23/35/13/0）。合计 VP +80、
  联邦不变、科技 +1、R3联邦 −5、早高级 −1，不改善首要目标，保持 1，不扩样、不继续扫倍率。
  `scoring.setupIncomeMult=0.75` 只折减开局助推器收入 NPV（默认 1，特殊行动/Pass/普通换片不变）：
  201–204 VP −22，701–704 逐座位零差异，两批联邦/R3科技/早高级均无净增；不扩样、不扫倍率。
  `scoring.passSpecialRealMult=1` 只在普通Pass换片时虚拟持有候选推进片，用引擎枚举当前真实特殊行动并取
  同一估价最高分，替换原先每次4/2分的纸面值；`boosterValue(forSetup)`仍走旧口径，与上述开局负结果不混用。
  有真实候选、默认关闭与开局零增量回归。201/701各四种子显式镜像配对VP −266/+4、联邦各+2、
  R3科技0/−4、R3高级均0，合计VP −262、科技−4、船−8；不符合主目标，不扩样、不扫中间倍率，
  保持默认0。真实当前最高分也不能直接乘全期，不能再据此加强特殊推进片。
  `mine.factionBase.hadsch-hallas=12`（统一值为10）固定池 Hadsch/Firaks/Xenos/Ivits 的 201–204/701–704
  显式镜像配对：目标族 VP +16、普通联邦 +2、R3科技不变，整桌 VP −68；合计86.25→87.25、联邦1.375→1.50。
  同族配置镜像局逐座位重复，实际为8个独立局而非16个独立局。未加入FACTION_HOOKS，不扩样、不继续逐族加权。
  `bga-fed-rhythm.ts` 新增真实VP构成与分轮换片统计，`eval-round-scoring.ts` 同步拆分AI重放VP。
  人类回合分既有 `notifyScore`，也有 `notifyGainResource(args.prefix='Round bonus: ')`，必须合并；
  末次Pass会触发终局，AI的Pass只计未触发终局的对照结算，不能包含研究/名次/资源后重复扣成负“其他”。
  人类3+联邦285座位（172.9VP，选择性样本）为 联邦牌33.79/回合30.72/Pass24.80/终局18.69/研究36.27/资源2.26/其他26.39；
  AI 1001–1008（85.0VP）为8.72/13.75/11.97/16.31/20.38/6.16/7.72，各自分项和与终VP一致。
  这是全面持续发展的缺口，不能把选择性人群当统一提升倍率，也不能据终局名次只差2.38继续扫终局权重。
  `eval-booster-distribution.ts` 新增分轮换片；旧“booster2全选”是开局供应选取率，本批3/3均在开局，
  不能解释成后期不换资源片。分轮数据不支持新的Pass/收入权重消融；停止换片调参，继续查高级片与联邦前置兑现。
  `eval-advanced-path-audit.ts` 已补普通研究到L4、保留同建筑的高级候选、按真实flippable判定门票，
  并支持仅研究开头的三步“研究→补资源→拿板”离线审计（不是生产深搜）。1001–1004/701–704
  共79个有门票+覆盖片的主决策（33个已有槽位），78个首候选、127个次候选、7个第三候选均没有完整高级路径；
  5个研究首候选全在701批，研究路径仍为0。1001批334个主决策中286个没有未翻标记，21个槽位+门票+覆盖片
  齐备但无高级行动的决策全部因费用不足。不是“再加研究溢价即可拿到高级片”，不新增生产机制或更深搜索；
  继续优先形成早期联邦门票与低成本拿板出口。
  `explore.valuePerRoundLeft=2`（默认3，行动分与叶估值共用）的201/701各四种子显式镜像配对：
  201批VP −154、联邦+4、R3科技+2、R3高级+6、船−6；701批VP +35、联邦−6、科技不变、高级不变、船−4。
  合计VP −119、普通联邦−2、R3科技+2、R3高级不变、船−10，没有稳定把登船资源转成联邦或分数；
  不扩样、不继续降低，保持3。此项与已否决的earlyShipBonus/vpDeficitPull/lowVpCostDiscount不同，勿混为已测项。
  `eval-tech-source-audit.ts` 新增未登叛乱号但已有3Q时的标准科技净出口审计：1001–1004 前三轮
  合法局面为0，不能靠给这种探索加即时科技净收益改变决策，未新增生产配置。旧研究ranker导航偏好只用于
  提出供给链问题；int固定权重、泛化船上行动溢价均已有负结果，不再借“未来可能登船”重开helper。
  `eval-qic-flow.ts` 可真实审计 4pw→1Q、必要时登叛乱号、再3Q拿标准科技的短链。1001–1004 有6条路径、
  5条局部正差，全部来自seed1002同一Space Giants座位，不是独立高收益证据。生产 `qic-tech-bridge.ts`
  只在此窄链优于当前最佳主行动时用完整结算比较，**`lookahead.qicTechBridge.mult=0`默认关闭**，
  不改int权重/资源单价，不是MCTS；有真实两步、缺Q/轮次/默认关闭回归。201/701各四种子显式镜像共64座位
  VP/联邦/R3科技/高级/船全部逐项不变。目标seed1002开启后Space Giants **120→108**、R3科技2→3、联邦2不变，
  整桌405→406；局部分歧起点确为pw4-q，科技增加未转成实际高分。不纳入EVAL_OVERRIDES、不扩样，
  不再扫倍率；此类局部链估值须以整局配对为准。定向对照须用EVAL_OVERRIDES，不能把裸BASE的spendPower=0.6
  当成当前默认1.8，否则会误判默认免费兑换行为。
  `scoreFreeConversion` 旧下限在**行动前**矿≥1且钱≥2时把任意负兑换抬到−0.1，未检查兑换后负担；
  现改为真实结算后仍满足才应用下限。新增 `lookahead.freeConversionFloor=null` 的真实负价消融（默认−0.1不变），
  有4pw→QIC=−3.2、兑换后无矿不补贴及短链价差3.1的定向回归。两批四种子共64镜像座位，
  关闭下限后VP/联邦/R3科技/高级/船逐项不变；目标1002同时开启真实负价和QIC短链后仍执行兑换，
  Space Giants仍120→108、R3科技2→3，不能靠恢复真实负价解决该错误路线。保持默认下限、不启用null；
  该口径异常不是主要瓶颈，不再扩大兑换价格扫描。
  建筑收入槽位已复核，uncoveredIncome 与引擎一致。`bga-upgrade-ranker.ts` 增加实际TS信用费用：
  17个严格人类样本全部3c（邻接折扣），其中R1–R3仅2个，样本小不可当总体100%；`eval-action-audit.ts`
  同口径AI 65次普通TS中56次折扣（86.2%，R1为23/26）。`mine.tsDiscountMult` 把虚拟建矿后真实upgradeCost
  的3c折扣按剩余TS与轮次计入建矿（Lantids不加，默认0，有邻接/远点/建满/末轮回归）。0.5倍两批配对：
  201批VP −258/联邦−2/R3科技−4，701批VP −34/联邦−4/R3科技−8；合计VP −292、联邦−6、科技−12，
  矿净不变、TS+4、船+16。邻接节省不能补偿地形/射程/科技机会成本，不启用、不扩样、不再扫倍率。
  `lookahead.mineFollowUpMult`（默认0）只在首矿无待决充能时，真实confirm-turn后在同棋盘的下一次我方主行动
  模型里枚举当前可负担普通矿，以首矿分+mult×次矿分+两步后完整叶值比较；不虚构收入、不展开第三步，
  不重开`federation.planWeight`或通用alpha。201批VP −60/联邦+8/R3科技+2/高级+4，701批VP +50/联邦−2/
  科技+2/高级−2；合计VP −10、联邦+6、科技+4、高级+2，R3高级均0。两批VP与联邦方向不一致，不纳入
  EVAL_OVERRIDES、不扩样、不扫倍率。两段真实结算、第二矿不可负担及默认关闭有定向回归；默认纯估价不变。
  `AUDIT_SHIP_UPGRADES=1` 已补普通升级实际费用：201–204 共12个前三轮船上升级候选，全为Rebellion升TS；
  按真实普通升级费替换固定近似后没有首选翻转，早期Twilight实验室候选为0，不另设免费升级费用权重。
  `lookahead.exploreDevelopmentMult`（默认0）是另一种真实两段链：探索后仅看新船当前可支付的科研/免费升级，
  比较首动分+mult×船上行动分+完整叶值；不算VP格、不展开第三步、不预测对手，有真实Twilight科技载荷、
  缺矿与默认关闭回归。201批VP −112/联邦+6/R3科技0/高级+4/船+4，701批VP −140/联邦−6/科技0/
  高级−2/船0；合计VP −252、联邦与科技均0、R3高级0。局部两步真实结算仍过度奖励船上发展，
  不纳入默认、不扩样、不扫倍率，也不再以换行动类型为名扩展这类两步链。
  `colonizationRoom` 已按真实建矿目标补上 Lantids 两格内的对手 pv>0 建筑与 Lost Planet，已有附加矿不重复计数；
  其他族逐项不变，有空格/对手格/附加矿/Lost Planet 定向回归。两组四种子的非镜像配对中，Lantids 自身
  VP +9/+77、普通联邦 +1/+1、R3科技 +1/−1、R3高级均不变；全桌 VP −65/+102、联邦 −2/+3。
  全桌方向不一致，不扩 20 种子/随机池、不宣称性能提升；仅作为规则一致性修正保留。真实桌 917942975
  修正前后 VP/发展画像逐项相同，首轮审计显示 AI 首动 9,-8 本来就是估价首选的寄生矿，不能误判为只会普通扩张；
  人类 TS→PI 与 AI 寄生→TS→lab 的路线差异不推翻此前早 PI 负结果。
- 多簇联邦潜力 + deficitBoost、LF 飞船拉力（earlyShipBonus + vpDeficitPull）消融均拖分
  且未推动目标行为——默认中性化（代码保留，消融位见 cfg 注释）。
- 本轮同种子消融同样证伪：rootActionWeight=2、nodeActionWeight=1、earlyBonus=8、
  全量飞船特异溢价、全放开负分免费兑换、纯边际联邦簇价值、强超 7 惩罚、卫星成本 3；
  保留根权重 1、卫星成本 4 与原凸形集聚，勿以“发展数量增加”替代均分提升。
  `federation.firstBonus=8` 同时加强首联邦与其前置选址：201–204 VP 1264（基线 1361）、701–704 VP 1269
  （基线 1247），全程联邦 18/23（基线 20/22）、R3科技 24/34（基线 23/34）、R3高级均 0。
  合计 VP −75、全程联邦 −1、R3科技 +1，R3联邦虽 +3但未转化为最终联邦，不扩样，保持 0。
  `federation.earlyBonus=-12` 的 201–204 曾 VP 84.375（基线 83.9375），但 201–220 为
  86.8375/1.375/1.8125（当前 87.8875/1.425/1.825），首联邦时点 3.338≈3.346，只有卫星略少；
  -6 的小批也退化，保留 0，不再用延迟首联邦解决总数问题。
  卫星成本 5/6 的 201–204 VP 81.3125/79.9375、联邦 1.375/1.25，也均退化；3 与 5/6
  两个方向都已证伪，保留 4，不再继续扫成本。
- bench 工具：`diagnose.ts`（终局面貌+行动直方图+机会vs选择+VP 构成+联邦组探测+首绿面/L4轮次+高级片缺出口资源）、
  `probe.ts`（指定座位逐决策 Top 候选+组 pv；`--academy` 另看 AC 分数/前瞻/剪枝）；`GAIA_BENCH_FACTIONS` 可换固定池。
  `trace.ts` 发展画像含首联邦/全程卫星数，`report.ts` 同口径聚合，兼容无这些字段的旧 games.jsonl。
  `createAgent` 对非 LLM 路径固定返回 `degraded: true`，不是评分失败标记。`lookahead.ts` 的
  `GAIA_DEBUG_EVAL_ERRORS=1` 可输出静态评分及前瞻仿真的兜底异常，默认关闭、不改变决策；
  seed 201/701/1001/1301 各同进程重复四局均为零异常且日志/终态哈希逐次一致。不要把 degraded 当低分原因。

深搜（selfsearch.ts，自我深搜"假设不碰撞"，**默认开启**）：

- 只展开我的行动序列，对手占位（主阶段恒 pass——直接构造
  `{type:'pass', booster: 首个与当前不同的供应片}`（不能续用同款，见 engine pass.ts）免枚举；
  充能恒拒绝；setup/pending 取 legal[0]）。depth=4 + 根节点 0.8×最优+0.2×次优加权
  （brittle plan 对冲）+ `rootActionWeight=1` 的根行动静态分（纯叶值会漏掉登船/选址等
  长期价值；2 实测拖分）。depth5 紧帽抬下限压上限，不采用。
- 成本主要在**每节点的 enumerateActions+静态评分**，任何"对手也要枚举"的设计都
  不可行（max^n search.ts 弃用保留）；剪枝帽随层数衰减是必须的。
- 提速方向：evaluateState 按 stableStringify 备忘、根候选帽收紧、预算按阶段自适应。

## BGA 对局拉取

- 脚本 `tools/bga/bga-pull.ts`（cookie 在 `~/Projects/credentials/bga-cookies.txt`，只按路径
  读取，值不进对话/git）；原始 cache 在 `reference/bga-cache/`（gitignored），蒸馏产物在
  `data/bga/`（git 跟踪）。统计：`bga-analyze.ts`（日志维度）/ `bga-stats.ts`（摘要维度）。
- 经验：getRanking 可用；fetch 必须 20s 硬超时（undici 假死）；logs 段 200 桌/批；
  复盘保留期 ~400 天；archive 生成异步需 12s/25s 两轮轮询才标死；会员硬限额宽。
- LF 判定只信 tableinfos：`tools/bga/options.ts` 处理新版 `107=1` 关闭/`2` 开启及旧扁平 schema；
  旧蒸馏 `lf:1` 不是选项值，缺 infos 归 unknown，不得据它把基础桌计入 LF。
  已验证的人类 LF 基准（当前 78 普通四人桌/312 座位）：联邦 3.57 个/人、R3 科技 3.32；
  三联邦以上玩家首高级平均 R4.31、R3 前玩家率 23.9%，不能把“R1–R3 必有高级”当作模板；
  高分样例仅用于发现机制，不用来硬编行动顺序。脑石 3pw→3c 的枚举缺口即由真实日志与参考兑换表确认。
  `bga-power-choice.ts` 用目标行动的 `notifyGainResource` 即时快照恢复 power3/power4 前的资源，
  后续只允许明确资源行动或可逆的建矿/升级，其余剔除。592 个候选仅 14 个严格可比，低矿且钱≥7 的仅 1 个；
  该例人类选 power3、模型偏 power4，但后续不是直接升级，样本不足以支持资源权重调整，勿强行据此调参。
  `bga-stats` 的 4p LF 普通桌均分 **167.9**（旧 148.1/竞技场 155.2 是基础桌口径），
  当前 AI 优化验收线暂为 167.926−20 = **147.9**，用独立随机种子与随机种族池评估；
  LF 样本仍小，后续拉取增加后重新核对，不把旧 128.1 当扩展目标。
- **BGA 同开局重建（新工具 `reference/harness/bga-opening-restore.ts`）**：以首个真实六角地图快照
  （不能仅判 `args.map` 存在，部分事件用该字段存数组）逐格反解扇区 ID/rotation/center，再恢复公共板块、
  种族、turnOrder、起始放置与助推器。`humanState` 的 `BGA_FACTIONS/BGA_BOOSTERS/bgaPlanetType` 集中映射：
  BGA 星球 9/10/11/12=transdim/lost/asteroid/proto，140–149=Interspace（140–143 为船），211–218=深空
  11–18；14 张 BGA booster → 内部 4/5/1/2/3/6/7/8/9/10/lf1/lf2/lf3/lf4，已由收入、notifyIncome
  的充能/新豆、首次 Pass 交叉验证，**不要按数字直等内部 ID**。`bga-human-state.test.ts` 覆盖这些映射。
  首桌 917119165 的 224 格零差异，12 个 setup 行动 + 1 个 income-order 后，首个真实建矿后的资源/建筑/
  研究/VP/魔力/助推器全一致。`BGA_PLAY=1` 可从验证后的首轮状态让默认 eval 打完整局；`BGA_AUDIT=1`
  打印首轮排序，`BGA_FORCE_FIRST_HEX=q,r` 只替换首个建矿，`BGA_FORCE_FIRST_MINE_SEAT=<座位>` 改为指定座位；
  `BGA_DECISION_SEAT=<座位>` 在 `BGA_PLAY=1` 时只读审计该座位第一轮的前瞻候选、实际选择、寄生矿/PI 得分及
  建矿的 growth/newSector/终局/联邦/leech 分解，不改变对局。AI 同桌均分 79（人类 163.5）仅是同开局
  AI 接管对照，不是复现人类路线。修正完整研究映射后，人类 Ivits 首矿 6,-4 的反事实为 81→108VP、高级片 0→1，
  全桌 335→353；随机桌 Lantids 默认 123VP/2联邦，首寄生矿由 9,-8 改为人类的 1,0 后为 179VP/3联邦。
  两例都含对手路线分叉，不能据此加统一首矿分；旧 eco/sci/gaia 错序下的首矿数值与 growthRoom 对比不再引用。
  Tinkeroids/Moweyds 三种三步星球尚未重建，
  遇到会显式拒绝；高级片映射用于 preset（10–24=advtech1–15、30–35=advtechlf1–6），但普通
  humanState 遇高级片仍严格剔除。
  `bga-opening-scan.ts` 可批量筛查本地日志，修正完整研究映射后 78 桌中 **41 桌**达到地图/setup/首行动/面板零差异；
  `BGA_PLAY=1` 批量跑同开局，`BGA_FORCE_HUMAN_FIRST_TS=1` 只强制各桌真实首 TS（配合
  `BGA_FORCE_FIRST_TS_HEX=q,r` 的单桌开关），其余行动仍由默认 eval 决策。首批另外 8 桌：
  人类 166.75VP，AI 85.53125VP/1.40625联邦/4.3125科技片，只作同图诊断，不作独立随机 benchmark。
  29 张首 TS 桌修正后的强制反事实（不含两桌首矿）目标座位合计 VP +79、普通联邦 +3、科技 −1、高级 +2、
  研究 −4，全桌 VP +405；仍有明显正负分支与终局画像不变样本，不能推广首 TS 奖励，旧错序的 +156/+121 不再引用。
  批量 `BGA_AUDIT=1` 输出真实 `humanAction/humanRank/humanChoice` 与前三候选，可和反事实按桌配对；
  不得只比较数组顺序或把终局画像相同当成行动日志完全相同。
  `options[100]=12` 是 **BGA 随机图**：tileNum 只给扇区位置/身份，星球内容并不遵守固定扇区 layout，
  必须用日志逐格覆盖，不能反解 SECTORS。可变图 917119165 与随机+竞拍图 917942975 均已达到
  224格与首行动全部字段零差异；玩家快照兼容 args.player、args.players 和紧随的 notifyUpdate。
  研究/槽位/whichResearch 统一 **terra/nav/int/gaia/eco/sci**（与参考 `REF_TRACKS` 同序）：
  索引4由 Terrans/Moweyds 起始 gaia 实证，索引5由 Hadsch/Darkanians 起始 eco 实证，索引6由
  Nevlas/Tinkeroids 起始 sci 实证；`humanState` 赋值也统一读取同一常量，不能另留硬编码。
  旧 eco/sci/gaia 错序下的研究排名、首TS反事实与首矿数值均不得引用。修正后建矿399样本前瞻Top1/Top3=
  66.7%/96.5%，研究230样本为42.2%/77.8%；人类 nav 73次/模型首选167次，其中137个首选为 L1/L3
  下一级射程预付而非当前新增，不能据表面可达性或频率调 nav/int。首桌AI均分83.75（人类163.5），
  随机桌AI均分120.25（人类209.25），都是小样本对照，不是新benchmark或性能提升。
  `current-independent-3001-post-lantids` 同20种子按 `(seed,mirrored,seat)` 配对后，去重80座位为
  **85.1625VP/1.3375普通联邦/2.125 R3科技/0.0375 R3高级**；相对旧文件84.225/1.2875/1.975/0.0125
  合计 +150VP/+8联邦/+24科技/+4高级（镜像只计一次）。旧文件早于近期多项累计估价改动，且多种族
  路线均变，不能把全部差值归因于Lantids单修正，也不称为单变量增益。强制首TS的29桌按原始
  `notifyUpgrade`玩家ID定位座位：模型首选探船仅4桌，目标座位VP合计0、联邦−1、科技+2、高级−1，
  12/29桌VP上升、10桌下降；Top3内16桌仅+4VP，Top3外13桌+75VP但无稳定行动类别共性。
  不据此加首TS、首矿或探索权重。
  `BGA_AUDIT=1` 另输出首行动前后 `fewestFederationSatellites`（含首选及人类行动真实apply）。
  29张首TS桌在人类TS后**全部没有**当前合法普通联邦，首选行动后同样为0/29；故首TS收益不能解释为
  漏掉立即低成本成联，关闭该分支，不再重开单步形状权重。Baltaks `baltaks-gf-q` 的负原始分
  在仍可建矿时会被 `freeConversionFloor=-0.1` 放行，不能笼统说成“负兑换必被剪掉”。同池
  `baltaks,firaks,xenos,ivits` 的201–204非镜像配对中，原策略四局实际使用该兑换30次；禁用后
  目标族VP −31、联邦0、R3科技0、R3高级−1、全桌VP −38（目标族−2/−13/−18/+2逐局不一），
  不限制、不惩罚，也不再加权。`eval-nevlas-conversion-ablation.ts` 可用 `GAIA_ABLATE_FACTION/
  GAIA_ABLATE_CONVERSION` 做同类对照，固定池时须传 `GAIA_BENCH_FACTIONS`；原201–204的
  games参数是扫描局数而非seed上限，缺目标族会跳过，不能把随机池结果与固定池基线混配。
  `eval-development-rhythm.ts 3001 20` 的R3末/R4轮首库存为5.05矿/18.087钱/5.537知识；
  最终≤1联邦的46座位为4.804/19.065/5.739，但库存含Pass后轮首收入，不能直接视为浪费。
  该工具新增每座位R3最后主行动的真实legal出口审计（并发按显式seed/seat归集，不能用rows下标）：
  40/46个库存达到3矿或6钱或4知识的座位全部选择Pass，其中仅1个仍可建矿、1个可升级、4个可研究、
  0个可组联邦。多数是资源种类与费用错配，或轮首收入才到账；不能据总库存重开资源单价、信用折价或
  已有资源短链实验。后续要定位的是更早哪次发展选择造成出口/资源结构失衡，而非R3末端惩罚Pass。
  `eval-upgrade-mine-opportunity.ts` 是反向窄审计：R1–R2当前有普通矿时，真实apply各升级、处理pending并
  拒绝邀约后，在下一己方主行动枚举建矿；不引入生产搜索。201–202共27个有矿决策点、143个升级后
  失去全部矿出口的载荷，实际仅选5次；其中只有1次有同目标建筑仍可建矿的替代，其前瞻值反低25.8。
  未发现升级落点/载荷系统性漏掉保留矿出口的更优解，不新增 upgrade→mine 两段链或统一机会成本。
  5001–5004以 `ROOT_PER_SEAT=1 ROOT_COUNT=1 ROOT_MAX_ROUND=2` 建立16个早期主行动整局对照：
  模型最佳替代6胜7负，合计VP+25、普通联邦0、R3科技+2、高级0，没有统一类型偏差。
  Moweyds同格TF Mars/普通矿的48→92仅是一例，R3“0矿”经追踪是8座矿已全部升级而非缺快照；
  差异来自第二TS、科技与研究后续，不给同格普通矿或TF加权。Bescods首动eco免费研究→booster4建矿的
  78→123也只是一例，后续TS→AC1与原TS→lab路线不同，不能复制为早AC1日程。
  6001–6004固定Bescods池另取特殊行动对照：eco→sci三次VP +12/+3/+8，但普通联邦−1/−1/+1、
  R3科技+1/+1/0；两次建矿改免费研究均−44VP。方向不覆盖联邦主目标，继续保留固定轨道零增量，
  不把选择性正例写成Bescods专属sci权重。反事实仅用于诊断，不是生产搜索。
  `ship.specialMineBase`（默认2）只用于 Booster5/Gleens-range 普通建矿载荷，不改探索、盖亚或ship-range3；
  取7与Booster4的 `boardAction.buildMine` 对齐有定向回归（普通建矿/探索不变）。3001–3020训练批
  按 `(seed,mirrored,seat)` 配对合计VP+56、联邦+4、R3科技+2，但3001的+113是主要离群值。
  新7001–7020默认与实验配置均重跑，留出配对仅VP+6、**联邦−6**、科技0；合并VP+62、联邦−2、科技+2，
  不纳入EVAL_OVERRIDES，保持默认2，不再扫任意倍率。原始日志确认3001首分歧为Gleens-range由探索船改建矿；
  3020为power6建矿改Booster5建矿（Taklons VP−36/船3→1），两者目标都不可普通建矿直接到达，
  故不能缩成“只给新射程解锁矿”来规避负例，关闭该支路。`eval-action-audit.ts AUDIT_RAW_ACTIONS=1`
  可导出逐步原始行动；`AUDIT_SPECIAL_MINE=1` 打印特殊建矿前瞻与same-hex普通矿合法性。
  `eval-tinkeroids-sequence.ts AUDIT_AVAILABILITY=1` 可投影每个Tinkering选择并枚举真实使用候选；
  pending类型是 `tinkering`，不是 `choose-tinkering`。固定Tinkeroids池3001–3004共24次选择均非零出口，
  其中两次R2选tink3未用（tink2当时可用），一次tink2未用，不能解释为选了完全无法执行的片。
  仅对R2强制tink2的整局反事实，目标族四局VP +3/+1/+12/+23（合计+39），但全桌VP合计−17、
  普通联邦0、R3科技−1、R3高级0，不采纳；不把目标座位收益当作全桌改善，也不借此重开
  `charge.tinkeringPhaseMult` 或其他固定Tinkering权重。
  对5001–5004的16组“实际根行动−最佳替代”做静态分/叶值到终VP差的最小二乘交叉验证：
  现口径static=1、leaf=1.2的MSE=494.856；仅拟合leaf得0.9347、MSE反升至506.023；
  同时拟合static/leaf虽训练MSE=491.474，但按种子留出不稳且误差更大。样本小且同根相关，
  不据此改leafWeight或资源价；该结果只支持局部估价不足，不能证明任意搜索必然更好。
  后续以 `heuristic2` 默认组合跑3001–3002镜像对照，超过7分钟仍无完成局且进程持续满CPU，
  已主动停止；没有完成局就没有分数结论，不得写成新增负收益。该组合同时改变selfSearch和前瞻，
  不是当前eval仅开搜索的单变量实验。结合旧自我深搜/MCTS配对负结果，不扩大预算、不重启旧路径，
  默认仍为快速 `builtin:eval`。
  `lookahead.openingPlan`（BASE默认false）是受参考 `StrategyPlanMacroBot` 启发的R1–R2动态计划实验，
  不是固定建筑日程或搜索：按建筑/库存/轮次在mine-spread、TS→lab→academy、TS→PI间选择，
  只有priority差≥1.25才切换；根行动附加实际进展、下一建筑费用保留与有效Pass调整。
  计划预算/储备按当前最便宜合法升级落点计算，含TS邻接折扣与Bescods升级链。计划状态按
  `AgentInstance`隔离，pending/免费响应不加成，R3起完全退出。参考自身2人fixture配对为+31/+36.5，
  但仅作机制启发，未直接迁移其引擎或搜索。本项目3001–3020配对：VP85.1625→88.2125、
  联邦1.3375→1.3625、R3科技2.125→2.200、R3高级均0.0375；新7001–7020配对：
  VP87.3125→88.0375、联邦1.4125→1.45、R3科技1.9→2.1、R3高级0→0.0125。
  两批合计每座位VP+1.8875、联邦+0.03125、R3科技+0.1375，均非负但幅度小，纳入EVAL_OVERRIDES。
  仍无三联邦突破；不得把该结果写成达到人类水平或继续扫计划权重。定向覆盖无建筑选扩矿、
  有矿转学院、匹配升级与R3零增量。默认 `opening-plan-default-check-7001` 前4种子8个镜像局与
  实验配置逐座位/画像零差异；全量 `@gaia/llm` 306项测试通过。两批当前默认均值约88.125VP，
  对照旧均值86.2375；发展差距仍是首要瓶颈，不能宣称接近147.9验收线。
  `lookahead.openingPlanEconomy`（默认false）只在上述动态计划中追加整轮剩余建筑链的组合覆盖，
  不含研究目标记忆或锁轨（历史证据仍不支持研究记忆）。7001–7004相对已验证动态计划合计VP+63、
  R3科技+2、联邦0；7005–7008却VP−59、联邦−1、科技+1、早高级+1。两批仅VP+4、联邦−1，
  不纳入默认、不扩样、不叠加incomeCoverage等参考项。原 `developmentBundleCoverage` 仍保持关闭，
  旧资源组合覆盖负结论不因换成计划内预算而翻案。新增定向回归只验证计划链预算与默认零增量。
  第三组9001–9020用 `openingPlan=false` 与默认配置同种子配对：89.425→89.6125VP、联邦1.4375→1.4、
  R3科技均2.0625、R3高级0.025→0.0125，未复现前两批正向。三组按去重座位加权后旧均87.300→
  新均88.6208（仅+1.3208）、联邦1.375→1.3833（仅+0.0083）、R3科技2.0125→2.1042、
  R3高级0.01875→0.01875。动态计划暂保留为**弱正向、批间不稳**的默认，而非稳定提分证据；
  不继续扩展计划范围，后续以联邦为主的独立复验可随时推翻该保留决定。
  `openingPlanFederationScoring`（默认false）可限定仅在含score4组联邦计分板时启用计划；三批60种子的
  分组关联不能视为因果。9001–9020门控实测90.1875VP、联邦1.3875、R3科技2.05（未门控89.6125/1.4/2.0625，
  关闭计划89.425/1.4375/2.0625），VP略升但联邦与科技下降，不启用。20种子40局含镜像均按board逐座位/
  画像精确复现有score4用on、无score4用off；`reference/harness/eval-opening-plan-gate.ts`可复核分支。
  `openingPlanMineSpread=false`（BASE默认true）仅消融扩矿计划加成，不限制基础估价扩矿；旧计划保留状态
  也会在禁用时正确清除（定向回归覆盖）。9001–9004与默认逐项一致，补足9001–9020后为89.125VP、
  联邦1.425、R3科技2.1625，默认89.6125/1.4/2.0625；即VP−0.4875、联邦+0.025、科技+0.1，
  这一取舍不足以采纳。独立7001–7004同样逐项不变，不继续扩样或改扫计划权重。历史首分歧归因
  不等于消融结果：禁用保留的扩矿计划会在后续决策分叉，不能只按首个不同行动预测整局收益。
  通用 `reference/harness/eval-bench-delta.ts` 按(seed,mirrored,seat)配对，默认去重镜像，供后续复验。
  `eval-federation-capacity.ts` 在当前默认9001–9020的R3首次主行动（80座位）审计：未入联邦电力
  平均4.4、最大分量2.112、矿2.538、建筑4.525；66/80电力不足门槛，14个虽有理论形状但按当前
  魔力/QIC均付不起卫星，80个均无普通联邦合法行动。须区分“当前资源可付形状”与 `enumerateFederationShapes`
  的几何形状；卫星费对普通族是全部碗区token+脑石，Ivits是QIC，不能用III区或15−已放卫星代替。
  `FOLLOW_UP_AUDIT=1` 对真实建设结算后新出现的≤2卫星且资源可付形状逐个计算当前估价：
  仅4/80状态有候选，104个候选中103个是升级载荷变体、普通建矿仅1个；实际选中1个，唯一高出实际
  选择的候选只+0.193且是同建筑另一科技载荷。没有支持“给下一联邦一步解锁统一加分”的作用点，
  不再新增该奖励；前置发展不足不能误写成已成熟联邦不肯执行。`SNAPSHOT_ROUND=4` 的同口径审计：
  R3末AI矿3.313、建筑5.813、持联邦0.688，0/80座位持两个；已持一枚者未入联邦电力仅2.073。
  BGA3+联邦组R3末约8.27建筑/12.29电力（成功样本对照，不是同分布均分实验）。结合既有形状保留、
  新种子、第二簇倍率负结果，不再给首联邦子集或合法成形加权；后续用无开局计划状态的R3+整局反事实查发展估值。
  `eval-counterfactual.ts` 新增 `ROOT_MIN_ROUND`（必须在每座位根节点截取前过滤）、根决策reason、分支pruned标记、
  全桌VP/联邦；`eval-counterfactual-report.ts` 按改动类型汇总并检查原行动分支逐座位复现原局。
  9001–9008每座位R3首主行动共32根、64个最佳估价替代，replayFailures=0。最强Moweyds特殊terraform落点
  分支目标VP+32、全桌+57、普通联邦+1，实际首联邦从5卫星/6星球变2卫星/5星球并随后形成第二联邦；
  该候选未剪枝但估价仅低1.816。其首联邦改善不是单步选址效果：1,1后仍需6卫星，真实序列为
  特殊terraform→research nav→power4→AC2才把需求降至2；两步审计不得把它伪造成mine→AC2直达路径。
  Geodens另有保留第二簇候选目标+40/全桌+32，其他类别收益方向不一致。
  这些是个案而非新通用参数依据；`mine.federationReadiness`真实卫星差值权重与lostPlanet全候选保留已有负结果，
  不因本批单例重启，亦不把goal目标座位收益误记为全桌收益。当前默认配置未因此改变。
  后续补全 `FOLLOW_UP_AUDIT` 的ship/special/power/qic带hex候选，并以 `affordable` 区分形状存在与当前资源可付；
  `FOLLOW_UP_MAX_SATELLITES`（默认2）可放宽形状审计。此前104候选数值是旧普通build-mine/upgrade且可付口径，
  不与新输出直接横比。`eval-federation-two-step.ts` 在同一棋盘拒绝充能、confirm后模拟mine/特殊建矿→upgrade：
  9001–9004仅Baltaks一条mine -1,3→TS 1,1有正叶增量5.397，形状4→0卫星；强制该根行动后目标93→87VP、
  全桌401→381、联邦仍1，说明形状改善未兑现且拖慢发展，不接入生产两步加成，也不继续扩展为通用深搜。
  独立11001–11020默认基准为87.7375VP、联邦1.4625、R3科技2.1625、R3高级0.0375，20组镜像逐座位/画像零差异。
  `eval-targeted-branch.ts` 在目标根节点前保留每个AgentInstance的开局计划状态，再强制一个合法替代行动；
  原分支可与bench逐座位核对，避免早轮反事实重置openingPlan。11011 Bescods的R1 TS→AC2静态分121.568，
  其中 `ac2QicOutletValue`=91.671，来自同一TF Mars建矿按剩余5轮重复；去掉该项后lab在静态与前瞻均更优。
  同hex强制TS→lab保留计划状态的分支为66→111VP、联邦1→2、高级0→2、全桌321→346，原分支逐座位复现。
  这是明确的估价缺陷而非族特异性加权：`outletActionUses` 现仅资源gain/按轮VP行动可重复，hex建矿、升级、
  研究、探索、拿板等一次性目标只计一次；定向回归验证额外Q解锁射程建矿不得按剩余轮数重复，@gaia/llm 307项通过。
  修复后11011实际改走TS→lab→PI，Bescods为97VP/2联邦；但11001全批配对仅VP−0.175、联邦+0.075、
  R3科技+0.025、早高级−0.0125，不能把个案收益当作全桌提升。第二组9001–9020为VP+0.2875、联邦+0.0125；
  第三组7001–7020为VP+0.25、联邦持平、R3科技−0.025。三组60种子合计VP+0.1208、联邦+0.0292、
  R3科技不变、早高级−0.0042，保留为**统一估价正确性修复**而非显著强度提升；无需种族特异配置或搜索。
  诊断脚本同步只计一次一次性目标，最高出口由91.671降为18.334，真实bench与分支均验证修复后行为。
  同类复核 `exploreShipActionUnlockValue` 是最佳新行动减当前主行动的一次性净值，资源解锁同样不按轮数重复；
  未发现新的同型缺陷。新基准极端静态分主要是techlf1免费建矿等真实即时收益，不能仅凭大数值继续改权重。
  高级片复核：参考 `strategy/research-plan.ts` 的持续锁轨在本项目已有负结论，不直接移植；其按operator/剩余使用
  次数估片和4k预留不构成新的独立证据。当前11016 Baltaks与11019 Ivits的R3高级均先组联邦再兑现高级片，
  不能据此新增研究目标记忆、固定锁轨或高级片溢价；仍由真实门票、覆盖片、费用与轮次/终局适配决定。
  `eval-bescods-layout.ts` 记录所有Bescods座位的起始钛矿、PI时点及首联邦。固定池12001–12020共20座位：
  起始矿平均距离5.05、首联邦R2.6/3.45卫星、初始矿入联邦1.6（无0入联邦案例）、终局2.1联邦/100.25VP。
  距离≤4的11座位首联邦2.64卫星、终局1.91联邦/95.82VP；距离≥7的5座位虽5卫星但2.4联邦/113VP。
  不能为降低卫星而加强开局聚拢，也不新增未来PI钛星加成；初始矿未入联邦不是当前主缺口。
  `eval-power2-audit.ts` 对R3–R4合法power2做全量前瞻：9001–9004共6状态28落点，0次全量最优、
  最近差距>6.5、prunedButBest=0；BGA高联邦玩家更常用power2不说明当前该加权，本支路不扩大实验。

- 参考 `ref-bot-compare.ts` 已运行：StrategyPlan 在参考引擎固定的 Xenos/Hadsch-Hallas 二人 fixture 胜 Greedy，
  但终局通常只有 0–1 联邦，局面、人数与指标均不同于当前四人随机 LF，不能据此移植锁轨/费用覆盖或宣称更强。
  `eval-development-tempo.ts` 补充前 3 轮行动与建设快照；汇总曾把早期轨迹随 R2/R3/R4 快照重复计数，现已改为
  独立原始轨迹数组。该问题只影响诊断输出，不影响 bench；不要引用修正前的绝对行动次数。
  修正后 R1/R2/R3 为 116/77/97 次决策，209/290 没有普通 build-mine；必须继续区分特殊建矿/盖亚出口，不能把该比例解释为模型主动放弃扩张。
  纳入 power2/6、TF Mars/Eclipse/即时盖亚、booster4/boosterlf4/Ivits 空间站后，176/290 没有扩张出口；
  低发展样本未见“最佳扩张分更高却未选择”，不支持直接增加统一扩张权重。
- `SNAPSHOT_ROUND=5` 的 11001–11004 审计：13 个持一枚联邦的座位未入联邦电力均值仅 3.538，当前可付形状与合法普通联邦均为 0；
  一步建设解锁仅 3 个状态 16 个候选，未选且估价更高的候选为 0，仍不是给合法联邦或一步形状加权能解决的问题。
- `mine.clusterFlat=4` 只在已有联邦、没有≥3电后备分量且附近无己方建筑时奖励独立新种子；11001–11004 配对为
  VP −1.6875、联邦持平、R3科技 −0.0625、早高级不变。独立种子更多并不自动形成第二联邦，不扩样、不调高档位，保持默认 0。
- `eval-power2-audit.ts` 现支持 `MIN_ROUND/MAX_ROUND/POWER_ACTION`（默认保持 R3–R4 power2）。11001–11004 前两轮：
  power2 共 12 状态/77 落点，实际 4 次、全量最优 3 次且全部需要 2 改造步；power6 共 15 状态/71 落点，
  实际 3 次、全量最优 3 次且全部需要 1 改造步。两者 `prunedButBest=0`，不支持低估魔力建矿费用或误剪枝，不新增权重。
- `bga-fed-rhythm.ts` 与 `eval-federation-rhythm.ts SECOND_WINDOW=1` 现统计第一到第二联邦的窗口。
  人类 3+联邦（285 座位）第二联邦 R4.55、间隔 1.69 轮、2.24 卫星、2.58 分量、3.43 建筑；
  当前小批两联邦 AI（7 座位）为 R5.71、间隔 2.71、4.14 卫星、3.29 分量、4.14 建筑。
  AI 三联邦座位仅 1 个，不拿单例与 285 个人类座位比较强度。其 10 次可测升级有 6 次距最大未联邦分量
  超过 2 颗卫星，其中 3 次存在更近的同目标合法落点，支持单独验证第二联邦聚焦，而非重开首联邦负结果。
- 第二联邦聚焦候选 `secondFederationFocus=1` 只在首联邦后惩罚远离最大未联邦分量的升级，首联邦前与 Ivits 不变。
  11001–11004 窗口中两联邦 AI 的远处升级 6→3、第二联邦卫星 4.14→3.57、分量 3.29→3.00，说明形状机制生效。
  但全量 11001–11020 为 VP +0.10、联邦 −0.05，9001–9020 为 VP +1.1625、联邦 +0.0125；
  合计 VP +0.63125、联邦 −0.01875、科技不变。形状改善没有转成联邦净收益，不采纳、不调高档位，候选配置/测试已撤回。
- 首联邦魔力储备旧结论仍有效：`powerTokenReserveMult=1` 虽增加 fed3 选择但无 VP/联邦收益，不重复启用。
  BGA 3+联邦玩家首、次联邦后的可用魔力为 4.57→4.26；小批两联邦 AI 为 3.57→2.57，确有后续恢复差距。
  `eval-burn-capacity.ts` 审计 131 个合法烧脑时点：I/II≤1 的硬阻塞为 0，8 个部分容量不足均有后续接受充能，
  但全部仅接受 2pw（合计 16pw），第三豆不足以覆盖烧脑成本，未新增容量权重。
  `eval-charge-federation.ts` 对同一邀约接受/拒绝后枚举普通联邦：11001–11004 未发现接受后立即解锁的机会，
  不增加“充能换联邦”的加分。后续电力差距存在，但当前没有可兑现的烧脑/充能权重依据。
- 同建筑/落点/研究轨的 tech8→tech5 反事实（11001–11004）：仅 3 个有效对照且原路径均复现，目标座位 VP 合计 +17、全桌 −27、联邦不变。
  两组 tech5 替代缺失，另有 1 个无替代根的原路径复现失败，不能纳入统计。继续说明单块收入片没有统一优先级，
  不新增 tech5/tech8 固定权重，也不以少量目标座位收益替代全桌配对结果。
- PI 开局计划优先级候选：11001–11004 基线没有座位选择 `planetary-institute-engine`，把其 base 从 2.8 调到 3.2 后确实启用该路线。
  小批 VP +3.6875、联邦持平，但 11001–11020 收窄至 VP +0.30、联邦 +0.0375、R3科技 −0.2125；
  独立 9001–9020 为 VP −0.2875、联邦 +0.0375、R3科技 −0.1625。两组 VP 仅 +0.00625、联邦 +0.0375，
  科技 −0.1875、研究级数 −0.54375。计划能参与竞争不等于路线更好，已恢复 2.8 与原测试，不再扫同一阈值。
- `reachablePlanets` 候选修正曾排除对手建筑/盖亚机、飞船，并保留 Lantids 在对手正常建筑建附加矿的例外；
  250 项定向测试通过。11001–11004 配对却为 VP −2.875、联邦 −0.125、R3科技 −0.125、早高级不变，
  终局研究级数 +0.375，耗时与基线相当。该宽松计数可能附带近似对手邻近价值，直接删除反而退化，
  不扩样、不纳入默认；候选和测试已撤回，不能把几何口径更严格等同于实战改进。全局 `setup.cluster=0`
  也已有独立种子负结果，不因 Bescods 分组观察重跑全局分散实验。
- 高级片门票准备度候选：无绿面票时，若真实形状不存在或当前付不起卫星，将原先 0.6 的期望值降为 0.3，
  共享用于 L4、第三船扩展槽与叶估值；250 项定向测试曾通过。11001–11004 配对为 VP +0.75、联邦 +0.125、
  R3科技 −0.0625、早高级不变，但 8 局总耗时约 221s 对基线 95s。总电力不足短路保持全部决策不变，仍约 217s。
  不纳入默认、不扩样；实验与测试均已撤回，快速估价恢复原口径。不要为微小局部收益在每个候选叶值重复做全形状枚举。

- 当前三组60去重种子的按族画像中，Nevlas 为75.69VP/0.92联邦（13座位），Taklons 为76.47VP/1.53联邦（17座位），
  作为下一轮病因审计入口，不是新均分基线。`eval-faction-ablation.ts` 的 `TRACE_EARLY=1` 现记录前3轮射程、
  真实改造/补程费用、收入、魔力与最近矿点的资源缺口；排序只用于诊断，所有零缺口目标排在前面。
  Taklons 11001–11004 固定族/顺位为94VP/1.25联邦，首联邦平均5.5卫星；64次主决策仅17次有当前可负担普通矿，
  断档主要是QIC/射程/矿石，不是信用不足。科学轨根11003改gaia为59VP/1联邦、改terra为65/1，原sci为93/1且原分支
  全桌复现；不支持把该族低发展归因于未优先爬gaia/terra，也不新增固定轨道/科技/PI/建矿权重。
  `bga-fed-rhythm.ts` 可用 `BGA_REPORT_RACES=5,13` 输出全样本（不是仅3+联邦）种族画像；18个Taklons为168.4VP/
  3.22联邦、20个Nevlas为160.7/3.30，与固定对手AI小批不可直接当同分布强弱比较。
- Nevlas 同池11001–11004为70.25VP/1.25联邦，`GAIA_DEBUG_EVAL_ERRORS=1` 未发现估价/仿真异常。
  人类20个Nevlas有19个R1 PI，AI小批仅1/4，但不能直接强制早PI。保留开局计划的 `eval-targeted-branch.ts`
  已支持 `GAIA_BENCH_FACTIONS` 与 `AUDIT_TURN_ORDER=1`；11001/11002/11003的TS→lab改同格TS→PI分支，
  目标座位分别+20/−16/+10VP、联邦均不变，全桌分别+32/−34/+6VP，原行动分支均逐座位复现。
  11002的PI裸前瞻虽高于lab，开局计划实际选择lab且整局更好；不提高piUnlock、不照搬人类R1 PI比例。
  `eval-counterfactual.ts` 早轮分支不保存各AgentInstance的开局计划，出现原分支不复现时必须弃用该对照，
  改用上述保留计划状态的工具；此前11001/11003的未复现PI结果不纳入任何统计。

- 最新默认估价复核 BGA：399个前三轮严格建矿样本前瞻Top1/Top3=66.7%/96.5%，230个付费研究为42.2%/77.8%，
  与旧映射修正后的结果一致。`BGA_LOOKAHEAD_OUT=bench/out/bga-choice-eval-current.json`、
  `BGA_RESEARCH_OUT=bench/out/bga-research-eval-current.json` 保留本次样本。高分歧Nevlas 920778251的
  人类选格随后进入2卫星联邦，但同局面模型首选也有合法联邦且形状估值更高，不是漏算形状；
  人类gaia/int与模型nav预付射程的差异仍受不完整对手/高级片信息影响，不直接调研究权重。
- `eval-action-audit.ts AUDIT_GAIA_TRACK=1` 新增“研究盖亚轨→新合法盖亚计划”的两段真实结算审计。
  诊断最初误用候选不存在的`score`字段（应为`staticScore`）产生NaN，已修正并显式统计`nonFinite`；
  无效输出不得引用。11001–11004共有243个新组合，18个正差全部来自11004 Xenos R3的power1/pass两个根，
  最大约6.39，实际选择盖亚研究0次。在准确的power1根强制改gaia，目标88→96VP、联邦仍1、全桌370→377，
  原分支逐座位复现，但后续**没有实际执行盖亚计划**，不支持把两段链加入生产估价或增加gaia权重。
  更早研究根强制gaia为88→115VP、1→2联邦、全桌+8，属于不同根/路线，不能挪作两段链的证据。

- 完整开局的 BGA 对照现有48桌通过地图/setup/首行动校验。`BGA_AUDIT=1` 现同时输出裸前瞻与真实Agent的
  `modelAction/modelReason`（含动态开局计划）；真实Agent仅8/48与人类的矿→TS首行动完全一致，主要分歧仍是
  先TS与先扩矿/上船/特殊片的路线选择，不能据此新增首TS或导航权重。直接首轮范围不含完整研究决策，
  不拿来替代研究ranker。`Space Giants`同落点的特殊建矿与BGA普通建矿通知也不得机械算策略分歧。
- `adjustOpeningPlan` 原实现改变行动分后未重新排序，而 `pruneCandidates` 按输入顺序取topK，可能剪掉计划内高优先级
  升级；静态路径的Top-1也在计划调整前读取。现按“新分降序→行动stableStringify→原index”统一重排，
  静态Top-1改读调整后的首项。定向回归用同一组合法行动构造计划前研究16/升级15、计划后升级19.62的场景，
  先证旧实现失败，修复后通过。11001–11004与9001–9004共8种子64去重座位的VP/联邦/R3科技/早高级全部逐项
  零差异，属排序正确性修复，不扩样、不宣称强度提升。BGA完整还原诊断也补了真实Agent决策与严格类型检查。

- 现有60种子的PI开局计划只在Lantids出现20次，Bescods为0；不据其特殊升级链修改plan路径。
  `trackContextValue`虽遍历六轮计分板，但 `scoringVp` 只兑现本轮/下轮；新增 `futureScoringVp` +
  `research.synergy.futureRoundMult=0.25` 的候选只放大第三轮起的轨道适配，不改资源价和其他行动分。
  11001–11004为VP−1.75/联邦+0.0625/R3科技−0.25，9001–9004为VP−0.6875/联邦不变/R3科技+0.125；
  合计VP−1.21875、联邦+0.03125、科技−0.0625、船−0.0625，不符合目标。候选及测试已精确撤回，
  保持本轮+下轮口径，不扩样、不继续扫描未来轮倍率。

- 资源行动到实验室科技出口的覆盖复核：`bestResourceUpgradeFollowUp` 对研究板资源 gain 行动后的**全部新合法升级**
  （TS/lab/PI/AC1/AC2）做真实两段估值，`EVAL_OVERRIDES.lookahead.resourceUpgradeMult=1` 已启用；此前不合法的升级
  才计值，既有升级不重复，不是漏掉power3→实验室。既有 oreUpgradeUnlock/futureUnlock 负结论与该已采用路径不同，
  不重复增加实验室或科技固定权重。

- `GAIA_DEBUG_EVAL_ERRORS=1` 的5001–5004八局（32去重座位）未发现score/lookahead仿真异常，不能将弱发展归因于隐藏回退。
  高卫星联邦复核：`federation.firstSatelliteCap`生产默认0，高卫星候选不会被前置过滤。三组240座位中68个首联邦
  至少6卫星，问题是早期布局和成形时机而非枚举剪枝；旧firstSatelliteCap=6方向不一致，不重跑硬上限或单步形状加权。

- 11005 Terrans R2 的首联邦把两块远隔区域的4个建筑用13卫星连成fed4，随后翻面冲gaia L5，终局68VP/1联邦。
  成形时研究与升级均无合法替代；强制pass(booster4)为66/1，pass(boosterlf3)为74/2（后续首联邦仅2卫星），
  后者被pass topK=1剪枝，且全桌299对原330，不能把目标座位改善当成全桌收益，也不因此放宽搜索预算。
  新增 `openingPlanPassPenalty` 做0/8消融时，11005实际仅复现66/1的booster4分支，未得到74/2，R3科技还少0.5；
  候选及测试已精确撤回，保持固定8，不将“避免高卫星”误记为强度提升。该案例否定的是简单取消Pass惩罚，
  不是早期高成本形状本身的统一价格结论。
- 11005 的 `boosterlf3` 语义与现场估值已逐项核对：引擎定义为每轮3钱收入、Pass每个已殖民深空扇区2VP，
  `countUnits('deep-space-sector')` 同时被引擎结算与估价使用，不与普通sector混淆。R2成形根当前
  `booster2`、已有1个深空扇区、剩余4次收入、终局为planetType/piAcademyDistance，故lf3终局适配0；
  收入估值12，Pass潜力=(1+1)×2×0.8×early0.55=1.76，总值13.76，与代码逐项一致。旧片值26、
  booster4值17.6，lf3静态−18.24低于booster4的−14.4；**即使不剪枝**，lf3裸前瞻215.058仍略低于
  booster4的215.442。后续74VP/2联邦是整条路线配合结果，不是深空收入/得分漏算，也不是topK单因。
  不新增单片溢价、未来扇区猜测或搜索预算，保持统一收入与计分主干。诊断可用
  `ROOT_SEAT=0 ROOT_ROUND=2 ROOT_TYPE=form-federation ROOT_TO= AUDIT_VALUES=1 AUDIT_PASS=1`
  运行 `eval-targeted-branch.ts 11005`（无AUDIT_TURN_ORDER，输出须先复现68/62/101/99原局）；
  审计数据在 `bench/out/boosterlf3-11005-audit.json`，生产配置不变，250项eval测试与llm类型检查通过。
- 新增 `bga-pass-ranker.ts`，只比较人类在候选推进片之间的选择，不评价是否Pass，也不从残缺人类局面推演整局。
  必须校验旧片 `notifyPass.vp` 与引擎实际结算一致；`notifyPass.boosterId` 是新片，供应来自Pass前board快照。
  100桌扫描上限内实际78个LF日志，1560个R1–R5 Pass中416个通过地图/面板/VP校验；人类首选与模型首选
  一致率52.885%，最大分歧是R1人类选建筑计分片而模型选booster2。完整 `scorePass` 与裸 `boosterValue`
  在候选间排序相同是代数恒等（旧片收益、Tempo、先手和research惩罚对同一根的所有候选均相同），不是两份独立证据。
  用同口径还原下一次Pass，64个可配对计分片样本的“当前计数+1”预测均2.625、真实均2.4375，差−0.1875；
  低估13次、高估27次。没有支持提高未来计数或计分片权重，也不按人类偏好拟合。`boosterlf3` 6个配对为
  预测1、实际0.5，不能借早期人类偏好抬深空片。样本受地图完整性和可校验性筛选，Top3不外推；
  产物 `bench/out/bga-pass-eval-current.json`。生产配置不变，脚本严格类型检查通过。
- 新增 `bga-federation-ranker.ts` 还原人类成形前地图/面板/真实标记供应。`notifyFormFederation.args.player`
  是行动前快照，`notifyTakeFedToken` 给实际标记；引擎坐标须排序，形状比较按“同星球集+同卫星数”
  兼容等价走线（88样本中22个规范化），不能按日志数组原顺序判非法。100桌上限内实际78个LF日志、
  258个R1–R3成形，严格还原并排名88个：人类形状Top1=94.318%、全局Top1=82.955%，同形状标记
  Top1=53.409%、平均标记分差3.004。主缺口仍是成形前发展，**不增加已成形联邦/几何形状权重**。
  模型较常偏fedlf4免费矿，人类常选fed5等资源VP，但 `immediatePendingValue` 已用真实free-mine
  成本及最佳pending选择，历史60局保留理由不变，不按人类偏好拟合免费矿折价。其余97个状态不完整、
  73个形状未合法化，不当作引擎错误（含组件/费用口径尚未还原样本）；不同规则门槛不得由单个BGA
  事件猜测修改。产物 `bench/out/bga-federation-eval-early.json/.txt`，脚本严格类型检查通过。
- `eval-federation-capacity.ts FOLLOW_UP_AUDIT=1 FOLLOW_UP_CHAIN=1` 可审计“TS/PI升级→下一次主行动真实成联”，
  只算新合法且无额外科技/免费矿pending的形状，比较两段叶值与单步，不额外加联邦分。11001–11004仅3个状态、
  4个候选，链差均+73以上（一个已选）；该差值不能直接采纳。保留各AgentInstance开局计划状态的
  `eval-targeted-branch.ts` 新增 `ALT_HEX` 与 `TRACE_AFTER_ROOT=1`，原分支必须逐座位复现原局。
  11003 R3实验室改PI为118→88VP/联邦2不变/全桌368→371；改TS 0,-6为118→82/联邦2不变/全桌368→374，
  且追踪确认下一主行动确实以2卫星成联，但损失实验室科技及后续发展。11004另一TS落点为101→89VP/
  联邦2不变/全桌370→369。全部未选替代均负，**不实现升级→成联生产链、不跑扩样、不增加记忆或奖励**；
  生产配置不变，两个诊断脚本严格类型检查通过。
- 分量复核：`ownComponents` 与引擎 `federationPvOf` 均含附加矿、Lost Planet、空间站及tech3/
  Bescods/Power Ring加成，未发现生产漏算。BGA 6电成形样本先怀疑科技编号3/6互换，曾写失败回归；
  进一步用独立收入快照核验，基础局与LF混样、经济覆盖板、基础/面板/助推器收入口径使总差不能直接证明
  映射错误，候选交换已**精确撤回并恢复原映射**。不得据单个 `notifyGainResource` 的总收入差或单桌
  6电形状更换科技编号/联邦门槛；无权威映射依据时该样本只作未解释还原缺口剔除。
  新增共享 `bgaTechTileId` 仅供各BGA还原器统一引用当前映射，无行为变化；`bga-tech-id-probe.ts`
  显式恢复LF经济覆盖板，供后续完整口径核查。BGA还原3项测试、llm类型检查及上述脚本严格检查通过。
- 新增 `eval-ship-action-usage.ts` 重放真实日志，按船统计探索时点、行动格次数与静态分。11001–11004共25次
  探索：Rebellion/Twilight/TFMars/Eclipse分别9/6/6/4次，行动均2.56/2.00/1.33/2.25次；
  Twilight免费实验室4次均46.67静态分，TFMars改造5次均13.64。通用 `valuePerRoundLeft=3` 与当前一次性
  行动净值只是统一近似，不能把Twilight单次高分或TFMars晚兑现直接改成全期NPV。既有
  `explore.actionUnlockMult` 两批方向不一致、shipSpecificMult也未稳定改善，保持0，不重复启用或按船加权重。
  产物 `bench/out/ship-action-usage-11001.json`，脚本严格检查通过；生产配置不变。
- 单独提高扩矿计划基底 `openingPlanMineSpreadBase=3.1`（默认2.7，其他计划与行动估价不变）的
  11001–11004显式镜像配对为VP−4.125、联邦−0.1875、R3科技−0.0625、早高级+0.0625、船+0.25。
  11003/11004全指标零差异，11002联邦−0.75，11001 VP−2；不能用另两局的早高级/船改善解释主目标提升。
  候选配置和回归已精确撤回，不跑独立种子，不再扫该计划基底；恢复后250项eval测试及llm类型检查通过。
- `ac2-one-shot-full-11001/decisions.jsonl` 的160去重座位中142个开局计划完全不变，18个仅mine-spread→academy
  一次；无来回切换，1.25切换阈值不是当前资源分散原因，不再扫阈值。切换座位98.33VP/1.56联邦仅作路线
  画像，不能把其相对较高分归因于切换本身。

- 开局计划延长到 R3 的候选只通过 `GAIA_TUNE_EVAL` 注入，未启用深搜或扩大 topK。11001–11020、9001–9020、7001–7020
  三组各20去重种子分别 VP +0.3125/+0.9375/+0.2375，联邦 −0.0375/+0.025/−0.0125，R3科技
  +0.0375/+0.025/+0.0125，早高级均不变。合并60种子为 VP +0.49583、联邦 −0.00833、R3科技 +0.025、
  早高级0、船 +0.05833、研究级数 +0.10417。主目标无实质改善且第三批联邦未复现增长，按近零波动处理，
  **保留生产默认 R2**；可选 `openingPlanMaxRound` 字段、传参与测试已精确撤回，不再扫 R3/R4 窗口。
  候选在 `bench/out/opening-plan-r3-full-{11001,9001,7001}`，对应基线 `ac2-one-shot-full-*`；撤回后250项eval测试、
  llm类型检查及 `git diff --check` 通过。

- 新留出案例7002 Firaks（58VP/1联邦）的保留计划反事实：首动探索Rebellion改为同格TS后整局逐项不变，R1第二座TS与
  eco研究交换顺序也逐项不变；第二主决策旧工具因重置开局计划不能复现原局，已弃用该文件，不纳入结论。
  首实验室同格tech8+eco为原局；改tech6+sci使目标75VP/1联邦、全桌335VP/6联邦（原345/7），改techlf1+nav
  使目标50/1、全桌405/8，方向相反，不据目标座位或全桌单侧收益加固定科技片/轨道权重。
  R2实际免费矿-2,6的替代0,2为66VP/1联邦、全桌338/6，替代-3,7为60/1、全桌359/6；两者矿数增加但
  联邦均未增加、目标高级片均由1变0，不给免费矿落点、扩矿或导航统一加权。R3容量快照全桌 `shapeExists/legalForms=0`，
  不是合法联邦被漏枚举。产物 `bench/out/firaks-7002-{counterfactual*,free-mine*,federation-capacity*}`。
- `eval-targeted-branch.ts` 现在仅给 `ALT_HEX`（无 `ALT_TO`）也会执行替代分支，支持free-mine等无 `to` 字段的
  pending选择；原分支仍须逐座位复现原局。生产配置不变，该脚本严格类型检查（ESNext/Bundler）及diff检查通过。

- 新增 `eval-free-mine-shape.ts`：对真实free-mine pending逐候选apply、清turnHold并枚举实际普通联邦，比较替代落点
  是否立即新增或减少卫星；不是重开已证伪的 `freeMineFollowUp`。7001–7004为4次早轮决策/36个替代，
  独立11001–11008为6次/37个，合计10次/73个替代的实际立即成联与替代改善均为0。首批4次与bench日志
  R1–R3免费矿总数逐项一致。关闭“免费矿落点漏掉即时联邦”窄支路，不据此否定更长的多步规划，也不进入
  配对跑分或增加落点权重。产物 `bench/out/free-mine-shape-{7001,11001}.json`；脚本严格类型检查及实际运行通过。

- `eval-free-mine-shape.ts AUDIT_TS_FOLLOW_UP=1` 延伸真实结算到“免费矿→下一主行动同格TS→再下一主行动普通联邦”，
  与普通建矿链旧结论区分。7001–7004有10个可升TS候选，11001–11008有8个；两批仍无替代落点能新增或减少
  后续联邦卫星，亦无立即联邦改善。关闭免费矿的同格TS两步链，不实现生产前瞻、不跑配对或扩种。
  产物 `bench/out/free-mine-ts-shape-{7001,11001}.json`；脚本严格类型检查及两批实际运行通过，生产配置不变。

- 当前生产配置复测 `eval-advanced-audit.ts 7001 4`：342个R1–R3主决策中合法高级机会/taken/skipped均0，
  不存在合法却选错；31次槽位+未翻绿票+可覆盖片齐备但无高级行动，全部 `missingOutletUnaffordable`，
  无建筑或其他载荷问题均0。缺未翻标记271次、缺槽位261次、缺覆盖片110次（条件有重叠），学院机会6次/实际4次。
  与旧40局“门票和出口先于高级权重”一致，**不重复高级片溢价、强制两步路径或资源桥实验**；早高级仍应通过
  早期联邦门票和可支付建设出口解决。产物 `bench/out/advanced-audit-7001-current.txt`，生产配置不变。

- 7002 Firaks无绿票R4 nav L4反事实：原分支及“先同格TS再nav L4”均逐座位复现58VP/1联邦，终局完全相同，
  不给无门票L4新增门控；高级片无票0.6折扣及更低准备度已有负结论，不重扫。另一被剪power3根的裸前瞻
  183.465高于原研究176.288，整局目标61/1、全桌372/6（原345/7），首联邦从R4五卫星改为R5一卫星；
  形状便宜但总联邦反减，**不扩大topK、不给power3或AC1路线加权**。产物 `bench/out/firaks-7002-l4-no-ticket.json`，
  生产配置不变。

- 对现有230个BGA严格付费研究样本复核导航条件分歧：模型首选nav而人类选其他轨共100例，其首选 `prepaidReachGain`
  **全部>0**（0个零可达收益案例），不支持“无实际地图收益仍盲目预付射程”。其中仅11例在人类选择后的三个主行动内
  组联邦（总体19/230），不足以把其余89次分歧解释为门票机会成本；人类行动后的成联也不证明模型nav会错过同一形状。
  保持已有navNonRange/rangePerStep负结论，不新增零收益或联邦门控，不用不完整对手/高级片信息拟合轨道权重。
  本次仅分析 `bench/out/bga-research-eval-current.json`，生产配置不变。

- `eval-advanced-path-audit.ts COACH_ALL_PATHS=1` 可把发现路径的后续动作排队，在真实对局逐步stableStringify匹配合法行动，
  不合法直接报错；不是生产搜索。7001–7004仅7002 Hadsch的eco L4→lab/advtech8路径：强制完整路径目标108VP/3联邦/
  R3高级1（原112/2/0），全桌376VP/7联邦（原345/7），有正信号但目标本人VP−4。独立11001–11004路径为0。
  9001–9008仅9004 Geodens路径，强制配对为 VP−1.78125、联邦0、R3科技0、R3高级+0.03125、研究−0.21875；
  9004单局全桌VP−57，独立小批未复现7002正收益。**不实现研究→高级片生产链、不强制路径、不扩样**。
  产物 `bench/out/advanced-path-{baseline,coach}-9001*` 与 `hadsch-7002-*`；诊断脚本严格类型检查及实际配对运行通过。

- `eval-opening-plan-outcomes.ts` 汇总当前60去重种子的计划画像：学院157座位89.18VP/1.408联邦/2.223科技，
  扩矿83座位87.45/1.578/1.892；planetType下扩矿17座位相对学院联邦高0.34仅是选择偏差关联，不能当因果。
  候选 `openingPlanMineSpreadPlanetType=0.5` 只改计划选择：11001–11004无该终局，11005零差异；9001–9020
  初次与旧 `ac2-one-shot-full-9001` 配对时，非planetType的9006/9017也变化，查出**旧基线已陈旧**，旧汇总作废。
  当前默认9006为[105,85,82,92]而旧文件[83,59,75,106]，候选9006与当前默认逐分一致。同代码重建
  `current-default-full-9001` 为90.5625VP/1.45联邦/2.075科技，旧文件89.9/1.4125/2.0625；真实候选增量为
  **VP−0.975、联邦−0.0125、科技−0.0375、研究−0.1125**，仅早高级+0.0125，不采纳、不调高档位。
  可选字段、传参与回归已精确撤回，250项eval测试和llm类型检查通过。候选 `opening-planet-type-full-9001`，
  新基线 `current-default-full-9001`；路线分析脚本严格检查通过。
- **评测卫生**：旧 `ac2-one-shot-full-*` 不得默认视为当前同代码基线；每次实验先抽查非目标种子零差异，
  发现陈旧即同代码重跑。此前旧文件的历史增量不再作为当前精确验收值引用；9001当前已校准，其他种子段需重建
  才能恢复全局均分口径。未采纳的R3/planetType候选均不进入生产。

- 三组同代码生产基线已重建完成：`current-default-full-{11001,9001,7001}`，60个去重种子的镜像VP与完整画像
  均逐项一致。11001相对旧文件VP−0.4，9001 +0.6625，7001全零；合并60种子当前为 **88.67083VP /
  1.475普通联邦 / 2.1125 R3科技 / 0.01667 R3高级 / 2.2125船 / 11.2研究级数**。旧合并为88.58333/
  1.46667/2.10833/0.01667/2.19583/11.20417，漂移仅+0.0875VP但单种子可很大，仍须同代码配对。
  这是基线清理，不是策略提升；后续实验使用上述current-default文件，距147.9目标约59.23VP。

- `ship-2c1q` 的“补2钱→新升级”曾是真实后续链未覆盖入口；实验同时接入 `bestResourceUpgradeFollowUp` 与
  `chooseWithLookahead` 调用方，复用resourceUpgradeMult而非新增权重。四人叛乱号定向回归证明补费、TS第二段状态及调用链正确，
  251项测试通过；但11001–11004配对只有11001变化，VP−0.0625、联邦−0.0625、R3科技0、研究+0.25，
  其余三项零差异。联邦换研究不符合主目标，**不扩样，生产入口与新增测试已精确撤回**，恢复250项测试及llm类型检查。
  候选 `bench/out/ship-resource-upgrade-11001`；既有power-action真实升级链不受影响，不换名重试该飞船入口。

- 新病例9018 Xenos（44VP/0联邦）R3有7pv却分5分量、最低18卫星，不是联邦枚举或门票问题。首行动nav与build-mine 3,3
  交换顺序逐项不变；改TS 1,-3为目标70/1、全桌331/6（原367/5），目标收益但全桌退化。第二主决策旧工具不能复现原局，弃用。
  第三主行动原build-mine 10,-4可复现；改TS 3,3为目标93/1、全桌372/5，改TS 1,5为72/1、全桌350/5。
  同病例不同近处升级方向相反，**不新增Xenos/盖亚矿/孤立分量/structureFed固定权重或惩罚**；产物
  `bench/out/xenos-9018-{counterfactual.json,federation-capacity.txt}`。生产配置不变，后续须多病例验证而非单例调参。

- 多病例验证首TS长期布局缺口：9005 Ambas首TS `-5,3→4,-8` 为目标122VP/2联邦、全桌398/6（原58/0、311/5），
  两落点即时分量[2,1]、maxPairPv、叶估值与前瞻**逐项完全相同**；R3原路线8pv/4分量/13卫星。
  7009 Ambas首TS `-5,-1→12,-10` 为目标93/2、全桌353/6（原49/0、348/5），替代静态低3、前瞻低6.6；
  其R3不足7pv，和9005不是同一终端形状。其他科技/资源行动替代方向不一，不能给固定科技或power行动加权。
- 针对两例仅对Ambas启用 `upgrade.locationRoomMult=1`（其他族0）的9005配对仍逐项零差异、首TS不变，
  说明可殖民邻域计数不是区分因素；配置和测试已撤回，恢复250项测试及llm类型检查，**不再扫该倍率**。
  产物 `bench/out/ambas-{9005,7009}-{counterfactual.json,federation-capacity.txt}`、`ambas-9005-ts-shape.json`。
  多病例确认“首TS之后很多步的布局/路线”仍是估价盲区，但目前没有可验证的统一或族属公式，不强行加机制。

- 首TS邻矿质量分解工具 `eval-counterfactual.ts AUDIT_UPGRADE_MINES=1`：真实结算后列两格内建矿、费用与前瞻。
  9005原落点无合法邻矿，替代有6,-10（1o2c2q）；7009两落点各1个，但原邻矿7o2c1q/静态2.20，替代11,-9为4o2c/静态11.07，
  证明格数不足、真实质量有区分度。该诊断脚本严格检查通过，生产配置不变。
- Ambas `locationMineValueMult=1` 的**相对扣减版**在9005/7009分别VP+18/+1.25，但9019改为远端建矿并VP−16；
  两组40种子合计VP−0.1125、联邦−0.00625、科技−0.0125，淘汰。**正向奖励版**保留无机会不扣分，
  9005 +21.75、7009 −5.75、9019 −3.5；9001组VP+0.8375/联邦−0.0125/研究−0.1，7001组VP+0.15/联邦+0.0125/
  研究−0.05，合计VP+0.49375、联邦0、科技−0.01875、研究−0.075。主目标无稳定收益，不进11001留出组，
  两种公式、配置与测试均已精确撤回，恢复250项测试和llm类型检查，**不再扫该布局倍率或换名重试**。
  产物 `bench/out/ambas-mine-value{,-positive}-full-{9001,7001}` 与对应病例文件；当前生产基线仍88.67083VP/1.475联邦。

- `setup.futureMineMult` 原实现与回归均取**全图最佳后续建矿**，并非落点邻域，不能据旧负结果断言局部化有效。
  候选改为仅取初始落点两格内最佳真实建矿，仍用0.25：11001–11004为VP−2.0、联邦−0.0625、R3科技−0.4375、
  研究+0.1875，主指标明显退化，不扩样、不启用。空间改动与测试已精确撤回，恢复原全图口径及默认0；
  250项测试和llm类型检查通过。候选 `bench/out/setup-local-future-mine-11001`，不再换范围重试该开关。

- 参考 `gaia-project/engine/src/ai/setup-placement.ts` 的开局先验含1–3格飞船、对手母星颜色、盖亚/小行星及一步改造，
  没有首TS独立选址公式；`setup.shipAccess=1` 的既有全局负结果不变。新增 `AUDIT_UPGRADE_ACCESS=1` 分解两例：
  9005原TS为ships3/oneStep2/gaia0/asteroid0，替代为0/0/3/2；7009原为0/2/0/0，替代为0/3/1/0。
  飞船可达性不构成解释，一步改造方向不一致；仅gaia访问同向，但真实邻矿质量两种公式已有完整负结果，
  不再新增首TS访问权重。诊断脚本严格检查通过，生产配置不变。

- `eval-action-audit.ts AUDIT_PLAN_OVERRIDES=1` 分离开局计划改序与topK：11001–11004前R1–R2共193主决策，
  20次实际行动落后无计划前瞻，6次最优候选被剪。剔除后14次计划覆盖的over4/over8均0，平均分差1.5512；
  ≥4的两例都来自topK而非计划。设4分计划上限对这些案例零效果，**不加上限、不扩大topK**，保持现有动态计划。
  产物 `bench/out/opening-plan-overrides-11001.txt`，诊断脚本严格检查通过，生产配置不变。

- 对其中11001 Tinkeroids R1被剪power3做保留计划状态的整局反事实：原power2分支逐座位复现[88,98,95,78]，
  改power3为[80,116,82,78]，目标95→82VP、普通联邦2不变、全桌359→356；R3研究级数4→5，科技片均1、
  高级片均0。两段前瞻差+48.54没有兑现，**不实现被剪资源行动的升级链救援、不扩大topK、不给power3加权**。
  工具筛根顺序须用 `ROOT_SEAT=2 ROOT_COUNT=3 ROOT_MAX_ROUND=2 ROOT_POWER=power2 FORCE_POWER=power3`
  才选中该病例（`ROOT_COUNT=1`会先于行动类型截断）。产物 `bench/out/tinkeroids-11001-power3-prune.json`，生产配置不变。

- 当前11001–11004节奏复核共96次Pass，39次仍有其他主行动、仅4次仍有升级；R1–R3带升级的Pass只有11004两例，
  其余三局为0。保留计划状态反事实的原Pass分支均逐座位复现[93,88,88,101]：Space Giants R2改TS 0,1为本人
  101→106VP/全桌370→374/联邦2不变，但R3科技4→3，另一TS落点为100/385/科技3；Geodens R3改TS -5,0为
  93→71/全桌385/联邦1不变/R3科技2→3，改TS -7,3为90/全桌368/联邦1→2。多个合法升级方向不一致，
  **不新增Pass、升级或科技统一权重，不据此重扫tempoPenalty**。产物 `bench/out/federation-rhythm-current-11001.txt`
  与 `early-pass-upgrade-{11001,11002,11003,11004}.json`，生产配置不变。

- 当前圣器顺序反事实：11004 Space Giants R1原power2→art-3c3o逐座位复现101VP/2联邦，提前art-3c3o为89/2、
  全桌370→346，保持先建矿。改提前art-pwt为157/2、全桌353（对手原定下一行动拿同件圣器，含争夺效应），
  不能据单例抬价。11002 Terrans R2原art-1k1o为67/1，改art-pwt为82/2、全桌361→352、R3科技3→2；
  11003 Xenos R1原art-1k1o为115/2，改art-pwt为88/2、全桌368→402、R3科技5→3。三个原分支均逐座位复现，
  本人VP、全桌VP、科技/联邦均不同向，**不增加art-pwt或资源圣器统一溢价、不重扫earlyResourceBonus、不加固定日程**。
  `eval-action-audit.ts AUDIT_ARTIFACT_PWT=1` 可列前两轮候选的真实前瞻差，严格类型检查通过；产物
  `bench/out/{artifact-pwt-audit-11001.txt,space-giants-11004-artifact-order.json,terrans-11002-artifact-pwt.json,xenos-11003-artifact-pwt.json}`。

- `eval-action-audit.ts AUDIT_RESOURCE_COHERENCE=1` 检查资源→新升级链是否也是同一假想局面下完整前瞻的后续首选。
  当前11001–11004共16次实际升级链加分，14次一致；11002 Space Giants仅TS落点不同，11004 Geodens R3的
  power4→TS与后续Pass不一致。若门控去掉该链3.75分会让根行动改Pass，整局93→85VP、全桌370→379、联邦与
  R3科技均不变；强制兑现TS已有更差对照。失配很少且纠正方向不支持，**不加一致性门控、不强制计划记忆、不改resourceUpgradeMult**。
  产物 `bench/out/resource-upgrade-coherence-11001.txt` 与 `geodens-11004-power4-coherence.json`，
  诊断脚本严格类型检查通过，生产配置不变。

- `eval-action-audit.ts AUDIT_RESCORE=1` 覆盖 qic2、ship-rescore-fed、art-fed 三类联邦重结算，比较全量真实前瞻。
  当前11001–11004的16座位仅11004 Geodens R4有1次合法机会（Twilight 3Q重触发fed5），实际已选且优于其他主行动
  0.624；错过/近距离错过均0。当前缺口是联邦、可重结算标记与3Q供给不足，**不给已有重结算入口加权、不据此限制QIC支出**。
  产物 `bench/out/federation-rescore-audit-11001.txt`，诊断脚本严格类型检查通过，生产配置不变。

- `eval-action-audit.ts AUDIT_FLIP=1` 将同行动的flipToken/researchFlipToken归一化后比较实际多选。11001–11020共71次
  实际翻面，仅4次有多枚可选；3次选0VP的fedlf2/fedlf4而非7–8VP替代，另1次fed5/fedlf6互换总VP相同，
  高VP误选/非估价首选均0。虽然flipTokenCost未直接计标记VP，当前真实选择已优先低VP/特殊即时效果，
  **不把VP加入翻面成本、不重扫flipBase**。产物 `bench/out/federation-flip-audit-11001-full.txt`，
  诊断脚本严格类型检查通过，生产配置不变。

- `eval-action-audit.ts AUDIT_ROUND_OPPORTUNITIES=1` 对Pass前合法主行动做有/无当轮计分板的真实apply。当前11001–11004
  96次Pass仅2次有立即计分出口：11004 Geodens R3 ship-range3为4VP/价值差2.967，11001 Gleens R3 eco研究为2VP/差3.356。
  保留计划反事实原Pass均逐座位复现：前者93→92VP/全桌370→399，后者78→112VP/全桌359→355，联邦均不变；
  本人与全桌方向均不一致，且立即得分已在原前瞻计价，**不重复加回合分、不重扫currentRoundMult或Pass权重**。
  产物 `bench/out/round-score-pass-audit-11001.txt`、`geodens-11004-pass-round-score.json`、
  `gleens-11001-pass-round-score.json`，诊断脚本严格类型检查通过，生产配置不变。

- 一次性/持续计价边界复核：`advTechTileValue`的once、一次性圣器、研究once、拿板/建矿/研究/联邦重结算均无
  roundsLeft重复；仅资源gain、按轮VP与每轮特殊行动使用剩余次数。`outletActionUses`的AC2射程建矿一次回归已在
  `eval-v3.test.ts`覆盖，`exploreShipActionUnlockValue`仍是新行动一次性净差。未发现新的同型缺陷，不改生产或测试。

- 当前默认复验 `mine.techChainLossMult=0` 消融（GAIA_TUNE_EVAL、非新权重扫描）：11001–11004八局VP/联邦/
  R3科技/早高级/船/研究全零；9001–9004仅VP+0.1875，其余全零，只有9003平均+0.75（Lantids+2、Gleens+1，
  画像不变）。发展指标无改善，**保留生产0.5，不扩样、不删除旧机制**。候选 `bench/out/tech-chain-loss-ablate-{11001,9001}`，
  与同代码current-default按(seed,mirrored,seat)配对，生产配置与测试不变。

- 当前默认复验 `federation.tokenOutletMult=0`：11001–11004配对为VP−1.1875、R3科技−0.0625、联邦不变、
  船+0.0625、研究级数+0.375；11001平均−8VP，11004 +3.25VP/科技−0.25，其余零差异。去掉建设出口净增益
  不符合主目标，**保留生产0.25，不扩样**。候选 `bench/out/federation-token-outlet-ablate-11001`，生产配置与测试不变。

- 当前默认复验 `lookahead.resourceUpgradeMult=0`：11001–11004配对为VP−0.125、联邦−0.0625、R3科技−0.1875、
  船+0.375、研究级数−0.1875，早高级不变；四种子的VP分别+2.5/−4.25/+4.25/−3，方向虽波动但发展目标不支持关闭。
  **保留生产1，局部高估个例不推翻整组净收益，不扩样**。候选 `bench/out/resource-upgrade-ablate-11001`，生产配置与测试不变。

- 当前默认复验 `lookahead.openingPlan=false`：11001–11004配对为VP−1.625、R3科技−0.3125、联邦不变、
  船+0.125、研究级数+0.0625，早高级不变；11003 VP+4.75/联邦+0.5，但其余三种子VP均负、11002联邦−0.25。
  动态计划虽有批间波动，当前仍支撑VP和前中期科技，**保留开启，不扩样**。候选 `bench/out/opening-plan-ablate-11001`，
  生产配置与测试不变。

- 当前默认复验 `upgrade.ac2QicOutletMult=0`：11001–11004配对为VP−1.1875、联邦/R3科技/早高级不变、
  船+0.25、研究级数+0.875；11001/11004分别−1.25/−4.5VP，11002 +1VP，11003零差异。去掉真实行动出口
  不符合均分目标，**保留生产1，不扩样**。候选 `bench/out/ac2-qic-outlet-ablate-11001`，生产配置与测试不变。

- 当前默认将 `research.synergy` 的final/round/booster/faction/advanced五项全置0：11001–11004配对为
  VP−4.1875、联邦−0.0625、R3科技−0.3125，四种子的VP均下降（−2.25/−6.5/−3.75/−4.25），船合计不变、
  研究级数+0.125。局面化轨道适配相对固定轨道价值有明确收益，**保留五项0.75，不扩样**。
  候选 `bench/out/research-synergy-ablate-11001`，生产配置与测试不变。

- 单独 `research.synergy.advanced=0` 在11001–11004八局与当前默认逐座位VP、联邦、R3科技、早高级、船、研究
  完全零差异；整体协同收益当前不由高级片适配的边际选择贡献，**保留0.75，不继续拆分扫参**。
  候选 `bench/out/research-advanced-synergy-ablate-11001`，生产配置与测试不变。

- `eval-nevlas-pi-savings.ts` 统计真实PI后半价节省：固定Nevlas的11001–11004共10个PI轮/37次付费行动，
  每轮节省5.9token（免费兑换50、研究板主行动9、飞船0），高于原叶估值只算最佳免费兑换的3token。
  候选 `leaf.nevlasPiMainActionMult=1` 加最佳主行动3token（power1/2/3/4成本7/5/4，最大节省3），固定座位配对：
  Nevlas 88.25→83VP、R3科技1.75→1.50、R3联邦0.50→0.75、最终联邦1.75不变、研究12.75→11；
  全桌VP−0.375、联邦+0.0625、科技不变、研究−0.5625，11003/11004零差异。收益不支持，
  **配置、实现与新增测试已精确撤回，不扩样、不提高piUnlock**。保留诊断脚本及
  `bench/out/nevlas-pi-main-fixed-{baseline,candidate}-11001`；随机池误配不含Nevlas的
  `nevlas-pi-main-action-11001`不作证据。撤回后250项eval测试及llm类型检查通过。

- 当前默认复验 `lookahead.realFollowUp=true`（只真实结算gain-tech-tile pending，不重开freeMineFollowUp）：
  11001–11003全部画像零差异，11004为VP−0.25、联邦−0.25、R3科技−0.25、船/研究+0.25；合计VP/联邦/
  R3科技均−0.0625。现有 `immediatePendingValue` 已覆盖实际选择，**保持false，不扩样**。
  候选 `bench/out/real-tech-follow-up-11001`，生产配置与测试不变。

- 当前默认将 `leaf.piAbilityMult` 从0.7提到1：11001–11004配对为VP−1.5、联邦/R3科技/早高级不变、
  船+0.1875、研究级数+0.3125；11001联邦−0.5，其他种子方向不一。持续PI长期收益继续抬高不利，
  **保留0.7，不扫其他倍率**。候选 `bench/out/pi-ability-full-11001`，生产配置与测试不变。

- **已采用：快速eval关闭第2/3联邦簇额外潜力**（`leaf.fedGroup2Mult=0,fedGroup3Mult=0`，BASE原值保留供其他插件/消融）。
  小批11001/9001分别VP+1.5/+0.0625，联邦与科技不降；三组各20去重种子的配对为：
  11001 VP+0.325/联邦0/科技+0.025/早高级+0.0125/船−0.0125/研究+0.1625，
  9001 +0.2625/+0.025/0/0/+0.0125/−0.075，7001 +0.65/−0.025/+0.0125/0/0/−0.0375。
  合计 **VP+0.4125、联邦0、R3科技+0.0125、早高级+0.00417、船0、研究+0.01667**；
  新60种子基线约 **89.0833VP/1.475联邦/2.125 R3科技/0.02083早高级/2.2125船/11.21667研究级数**。
  候选 `bench/out/fed-groups-ablate-full-{11001,9001,7001}`；生产默认11001 smoke与候选逐座位/画像零差异
  （`fed-groups-adopted-smoke`）。全仓typecheck与61文件865测试通过，`git diff --check`通过。
  这是集中当前最优簇的小幅改进，**联邦数未提升、距147.9仍远，不宣称三联邦突破**。
  后续同代码配对以 `fed-groups-ablate-full-{11001,9001,7001}` 为生产基线，不再使用旧current-default文件。

- 新基线上消融 `leaf.federationValue=0`：11001 VP−4.5/研究−1，11002–11004全部零差异，合计VP−1.125、
  研究−0.25，联邦/科技/船/早高级不变。固定重结算期望仍有保留价值，**保持2，不扩样**。
  候选 `bench/out/federation-rescore-leaf-ablate-11001`，生产配置与测试不变。

- 新基线上消融 `leaf.techTileMult=0`：11001–11004配对为VP−1.875、R3科技−0.125、研究−0.9375、
  早高级+0.0625、船+0.1875，联邦不变；11002 VP+5但其余三种子均负。科技片的行动/叶值部分重叠仍支持发展，
  **保持0.5，不机械去重、不扩样**。候选 `bench/out/tech-tile-leaf-ablate-11001`，生产配置与测试不变。

- 新基线上消融 `leaf.tsMult=0`：11001–11004配对为VP−7.125、联邦−0.125、R3科技−0.375、研究−1、
  早高级+0.0625、船+0.125。TS的经济骨干/联邦电力价值不可当重复项删除，**保持1，不扩样**。
  候选 `bench/out/ts-leaf-ablate-11001`，生产配置与测试不变。

- 新基线上消融 `leaf.advTileMult=0`：11001–11004配对为VP−1.125、联邦−0.0625、R3科技/早高级不变、
  船+0.1875、研究+0.1875；11001/11003零差异，11002/11004路线变化。高级片持续价值仍需保留，
  **保持0.5，不扩样**。候选 `bench/out/adv-tile-leaf-ablate-11001`，生产配置与测试不变。

- 新基线低分/零联邦病例复核：7003 Firaks R4为7pv/4分量/最低8卫星，7016 Hadsch为7pv/3分量/最低11卫星，
  当前可付均0，仍是布局碎片化。60种子中 `mine-spread` 首动探索仅3个去重病例。7016原探索分支逐座位复现
  [75,118,49,70]，改TS（随后建矿汇合）为[100,105,90,89]，本人+19/全桌+72/联邦0→1；7013 Lantids改矿本人
  +9但全桌−18，改TS本人+17/全桌+19；11004 Geodens改TS -6,6本人−47/全桌−43，改TS -5,0本人−28/全桌+21。
  三种方向不统一，7003原分支未复现故弃用，**不新增探索惩罚、首TS权重或族属配置**。
  产物 `bench/out/hadsch-7016-opening-counterfactual.json`、`lantids-7013-opening-explore-counterfactual.json`、
  `geodens-11004-opening-explore-counterfactual.json`、`firaks-7003-opening-counterfactual.json` 与
  `federation-capacity-current-{7003,7016}.txt`，生产配置不变。

- **已采用：去掉 Hadsch 扩矿计划 +0.1 族属优先级**。7016首动评估学院4.65/扩矿4.75，正是这0.1改变计划；
  去掉后仍先探索Twilight，但后续走学院TS/lab，终局Hadsch 70→91VP、全桌312→341，普通联邦仍0。
  11001/9001全20种子零差异，7001仅7016改变（平均VP+0.3625），其余19种子逐项不变；60种子合计
  **VP+0.12083、联邦0、科技0、船+0.00417、研究+0.02917**，新基线约 **89.2042VP/1.475联邦/
  2.125 R3科技/0.02083早高级/2.21667船/11.24583研究级数**。候选 `hadsch-mine-modifier-full-{11001,9001,7001}`
  作为后续生产基线。定向回归防止重新引入族属加分；全仓typecheck与61文件866测试通过。
  这是无副作用的局部计划修正，**不是通用探索惩罚或联邦突破**。

- **已采用：去掉 Xenos 扩矿计划 +0.35 族属优先级**，保留 PI +0.25、学院 +0.15。
  60种子首轮计划审计共14个Xenos、12个临界案例；修改前六个选扩矿仅领先学院0.25，修改后转学院链。
  小批11001–11004全零；全组配对为11001 VP+0.0125、联邦/科技/船/研究均0（仅11016变化）；
  9001 VP+0.1625/联邦+0.0125/R3科技+0.0875/船+0.075/研究+0.0125；
  7001 VP+0.2625/联邦+0.0125/科技0/船+0.0125/研究+0.0375。
  合计 **VP+0.14583、联邦+0.00833、R3科技+0.02917、早高级0、船+0.02917、研究+0.01667**；
  新60种子基线约 **89.35VP/1.48333联邦/2.15417 R3科技/0.02083早高级/2.24583船/11.2625研究级数**。
  9018 Xenos本人44→70VP/0→1联邦，但同桌合计−36VP，说明不能按单病例采纳；7007本人88→72，
  同桌Moweyds104→152，全局指标须按整桌评价。候选 `xenos-mine-modifier-full-{11001,9001,7001}`
  作为后续生产基线；定向回归防止恢复扩矿族属加分；全仓typecheck与61文件867测试通过，
  三组各20局镜像VP及完整画像一致，`git diff --check`通过。
  这是轻微净正修正，**距147.9仍约58.55VP，联邦与早高级目标远未达成**。

- Xenos 后续审计（`BGA_REPORT_RACES=3 BGA_TRACE_RACES=3 BGA_PI_RACES=3`）：人类78桌中23个Xenos
  平均176.8VP/3.91联邦，21个3+联邦座位为187.2VP/4.14联邦/R3科技5.05；
  R1–R3每人升级PI 0.348、AC1 0.435、AC2 0.174，高联邦子组R1 PI/AC 0.38、R3 0.95。
  新60种子AI的14个Xenos平均约93.29VP/1.57联邦/R3科技2.79；12个首轮选学院链，
  但R1–R3仅5个建学院、1个建PI（另有早期建PI、后期才建学院的个例）。问题是计划兑现而非首轮标签不足。
  **既有PI base=3.2两组科技负结果、R3延长计划60种子联邦不增，均不重复扫描**；
  后续查具体建筑链资源/科技兑现，不提高Xenos学院或PI族属权重。
  产物 `bench/out/bga-xenos-opening-current.txt`，未改生产配置。

- `eval-opening-plan-completion.ts` 逐行动审计上述14个Xenos：学院计划未完成的R1–R2共165个主决策，
  27次Pass全部缺矿（平均仅0.41矿、缺6.70矿；22次同时缺钱），没有一次仍可合法升lab/学院，不能把Pass误判为
  有机会不执行。前3轮研究推进均值5级、科技2.79片，科技/研究比与人类接近，差距是整段发展吞吐而非单纯科技兑换率。
  同一审计发现真正公式缺陷：学院 `progress` 在任一座AC建成即1，`nextBuilding/complete` 却要求AC1与AC2都建；
  首座AC无完成奖励且继续为另一座保留6o6c，病例AC1/AC2的计划分分别−10.068/−9.54。第二座lab不增加progress
  是既定义务链口径，不能与该完成缺陷混为一谈。诊断经严格类型检查；产物 `opening-plan-completion-xenos.json`。
  首座AC完成修正候选另见后续配对记录，不在此预先宣称收益。

- **已采用：首座学院建成即完成学院计划**（`opening-plan.ts` 的 `nextBuilding` 与 `progress` 统一为任一座AC）。
  AC1/AC2回归在原代码均失败（complete=false）；修正后complete=true、预算归零、完成奖励14×0.33+4=8.62，
  切换后续计划，不再保留另一座学院。不是新增权重、种族日程或搜索。小批11001–11004 VP+1.3125/联邦+0.125；
  全组三组各20去重种子：11001 VP+0.175/联邦−0.0375/R3科技−0.025/船+0.0125/研究−0.0125；
  9001 +0.175/0/0/0/+0.025；7001 +0.6375/+0.0125/+0.025/+0.025/−0.0125。
  合计 **VP+0.32917、联邦−0.00833、R3科技0、早高级0、船+0.0125、研究0**；
  前三轮学院/座位0.275→0.2875，R1学院/座位0.02917→0.03333。11004首个分歧为同学院科技由矿+Q改为7VP，
  Terrans与Space Giants各多一联邦，但不能外推。新60种子基线约 **89.67917VP/1.475联邦/
  2.15417 R3科技/0.02083早高级/2.25833船/11.2625研究级数**。候选
  `academy-plan-completion-full-{11001,9001,7001}` 作为后续生产基线；三组镜像VP与画像一致。
  全仓typecheck与61文件869测试通过，`git diff --check`通过。联邦略负属中性波动，**不宣称联邦提升**；
  保留依据是完成语义正确、VP三组同向及学院兑现小增，距147.9仍约58.22VP。

- 学院后的布局/载荷审计：`eval-federation-capacity.ts` 的 `ROW_DETAILS=1` 现记录学院hex、是否入联与所在分量pv。
  11013 Taklons R4为7pv/5分量/最低13卫星，11018 Firaks为7pv/2分量/9卫星；属布局碎片化而非漏枚举。
  60种子首联邦平均卫星4.0256→4.0，没有实质布局改善，**不新增学院/分量固定加权**。
  Xenos的6电门槛与PI收入均已接入；LF `xenos-o-t3` 是无需PI的1矿→III区1豆，免费前瞻已覆盖，不补长期固定PI值。
- `eval-targeted-branch.ts` 新增 `ALT_TRACK/ALT_TECH` 载荷过滤，替代目标未指定时继承ROOT_TO；
  `AUDIT_PAYLOADS=1`列同建筑合法载荷，`AUDIT_RESEARCH_UNLOCK=1`列新付费研究与相对根叶值增量，均严格类型检查通过。
  11013原[78,88,86,66]改techlf3+eco恢复[74,95,86,81]；11018原[116,103,54,108]改techlf3+gaia恢复
  [121,75,68,119]，两个原分支均逐座位复现。techlf3后新研究最佳增量分别14.925/7.825，说明边际载荷选择确有后续链。
- **已撤回：一次性知识科技→新付费研究两段链**。独立 `tech.onceResearchOutletMult=1`（BASE 0）只在R1–R3
  对真实新研究计行动分+相对根叶值正增量，非旧power1/5链、不改资源价。定向测试曾通过，11013改techlf3+nav为
  [70,60,92,94]，强制eco为[78,110,85,64]；11018改techlf3+eco为[91,94,107,107]，强制gaia为[120,84,98,118]，
  单族与全桌方向不一致。小批11001–11004配对 **VP−6.4375/联邦−0.25/R3科技−0.1875/船0/研究−0.25**，
  逐局均耗时33.5s→44.5s（约+33%），不扩样。实现、配置与新增测试已精确撤回；恢复254项eval测试，
  全仓typecheck与61文件869测试通过，默认smoke `once-tech-reverted-smoke` 六项零差异，`git diff --check`通过。
  **不再降低倍率或换入口名称重试该两段链**。生产基线仍为 `academy-plan-completion-full-{11001,9001,7001}`。

- **当前60种子高级片复核**（`advanced-resource-audit-current-{11001,9001,7001}.txt`）：5096个R1–R3主决策中，
  缺未翻绿票4201、缺槽位3947、缺覆盖片1578（可重叠）；381次门票齐备受阻中350次为升级出口付不起。
  合法高级机会27次/实际拿5次；其中资源/收入型机会8次/拿5次，只有6/240座位遇到此类机会。
  9014的advtech13跳过两次后已于R3拿取，11016是唯一未兑现的资源型病例；其余跳过均非用户强调的早期资源片。
  主要瓶颈仍是绿票/槽位与可支付出口，不是拿片权重。`eval-advanced-audit.ts` 已区分资源型机会/后续拿取并通过严格检查。
- `eval-targeted-branch.ts` 新增 `ALT_ADV`、嵌套payload筛选及 `ROOT_ACTION`，空ROOT_TO与替代目标继承语义已修正。
  11016强制advtech13+nav：原分支逐座位复现[87,122,136,99]，替代为[78,121,115,113]；
  Xenos本人−21VP、联邦3→2、全桌−17VP。3知识行动实际使用但无法弥补路线损失，**当前跳过合理，
  不增加高级片溢价、不强制路径、不重扫门票准备度或资源桥**。产物 `xenos-11016-advanced13-counterfactual.json`，
  脚本严格类型检查通过；生产配置不变，后续转向早期联邦绿票与布局形成。

- **人类低成本成联前的落点复核**：从 `bga-choice-eval-current.json` 筛出后续四个主行动内以≤2卫星成联的
  27个严格建矿样本，模型Top1=17、Top3=26。剔除Ivits及新矿不进入随后联邦的干扰后，
  `bga-choice-ranker.ts` 补记每个真实落点的最少卫星数：920778251 Nevlas人类2卫星而模型首选1，
  918304476 Nevlas为2对1，919527995 Geodens为1对1。模型并非漏看低成本形状；
  不支持重开 bridge/futureShapeReadiness、初始聚拢或已成联权重。初始距离人类与AI接近的既有结论不变。
  差异更可能在更早的建设/资源节奏，而非相同中盘局面下的形状估值。脚本严格类型检查通过。
- `eval-targeted-branch.ts` 新增 `ALT_ACTION`。尝试11005/11012的R2 power4→power3反事实，
  两例power3均已被其他玩家本轮使用，替代不合法，**不产生有效对照、不得引用空输出**。
  11005原分支[65,73,61,87]已复现，实际占用分别来自seat0，属于研究板行动竞争而非资源类型误选。
  不新增power3/4黑白名单、连续建设加分或资源权重；保留合法行动检查作为反事实必经门槛。

- **高低联邦收入/行动结构**（`income-rhythm-current-{11001,9001,7001}.txt`）：11001高联邦5座位R3主行动18.8，
  低联邦46座位14.76；9001为18对15.05，7001为22对14.61。矿/钱/知识收入差在各组方向不同，
  不能抬统一资源价。共同差异是主行动与科技/发展出口，非单一库存瓶颈。
- `ship-action-usage-current-11001.json`：Rebellion/Twilight/TFMars/Eclipse分别36/40/33/40次探索，
  平均行动2.22/1.575/1.303/2.175次。高联邦座位确实更多兑现TFMars改造、Twilight实验室与舰载科技，
  但样本小且不能反推探索溢价。早期存在未使用行动格的船，必须另扣舰载科技/联邦收益，不能直接当废船。
  11013和11010排除Twilight的整局反事实均与原局逐座位一致（[78,88,86,66]与[93,71,65,88]），
  替代策略下一主行动仍探索Twilight；**不按当前资源可用性禁止登船，不重开exploreDevelopmentMult或统一探索权重**。
  `eval-targeted-branch.ts` 现支持 `ALT_TYPE/ALT_EXCLUDE_TYPE/ROOT_SHIP`，排除型替代使用完整快速前瞻，严格检查通过。

- **高联邦 Xenos 的完整人类开局 R1 对照**：`bga-opening-restore.ts` 现先识别真正的首个主行动（含研究板/飞船/升级/
  联邦/盖亚/圣器/Pass），不支持的类型只标记 `unsupported:<event>`，不再误报首个行动者错位。920124679 与
  919548391 均完整还原地图/板块/setup，mapMismatches/playerDiffs 为空；人类 Xenos 分别245VP/5普通联邦与
  220VP/5，当前快速 eval 从同开局自动驾驶为76VP/0与103VP/1。人类首桌依次用 Rebellion 探索、2k换2c1q、
  助推改造、免费升TS、3Q科技、PI、power7与2卫星联邦；AI首桌先用助推改造花掉2Q，再走TS→lab(tech8+sci)。
  这是完整路线的差异，不能由单个行动相关性直接推导权重。产物 `bga-xenos-{table}-r1-{current,audit,decisions}.txt`。
- **人类首矿与早 PI 的反事实均未支持改动**：920124679 强制 Xenos 首个人类普通矿 `8,-3` 保留2Q，本人
  76→71VP、联邦0→1、科技7→3、研究14→6，全桌347→362VP；桌总分与本人VP方向不一，不能加QIC保留溢价。
  同局隔离强制TS→PI，本人76→38VP、联邦0→1、高级0→1、科技7→3、研究14→6，全桌347→268VP；PI当时
  完整前瞻175.571，lab(tech8+sci)197.648。结合既有40局早PI强制日程负结果，**不固定早PI、不提高PI权重、
  不按该样本修改QIC/改造/普通矿价格**。产物 `bga-xenos-920124679-r1-{human-mine,early-pi}.txt`；生产配置不变。
- 919548391 的人类与AI均先同格TS→Lab，可干净隔离科技载荷：人类 tech1+nav、当前AI tech8+eco。
  `bga-opening-restore.ts` 新增 `BGA_FORCE_FIRST_LAB_{SEAT,HEX,TECH,RESEARCH}`，只在指定座位R1首次普通Lab
  强制匹配载荷，其余决策仍由快速eval执行；严格类型检查通过。强制人类载荷后Xenos **103→67VP**、
  联邦均1、科技8→3、高级1→0、研究14→10，全桌353→304VP；当前tech8+eco在该局面合理，
  **不按人类选择给tech1/nav固定加分，不重扫一次性资源科技权重**。产物
  `bga-xenos-919548391-r1-human-lab.txt`；生产配置不变。

- **当前20种子发展节奏与仅研究节点 Pass 反事实**：`eval-development-tempo.ts 11001 20` 的R1/R2/R3主决策
  分别为583/389/509次（7.29/4.86/6.36每座位），不能沿用旧14.59前三轮口径；输出 `development-tempo-current-11001.txt`。
  默认TRACES只列4个低联邦座位，不得把其Pass上下文当全量；全量候选评分不含开局计划加成，`bestExpansionHigher`
  不能直接解释为生产漏选。低分Firaks 11011在R1 0矿/III区0时只有六轨研究或Pass，`AUDIT_LEGAL=1`证实没有
  power3、任何研究板资源行动或探索，先前三种假想替代均不合法、不得引用。保留开局计划记忆的整局反事实：
  提前Pass本人47→85VP/联邦1→2/全桌+30；导航后再Pass而不登TFMars本人47→67/联邦1→2/全桌+45。
  单个正例不直接改Pass或探索权重。
- `eval-targeted-branch.ts` 新增 `ROOT_SEAT=-1`、`ROOT_ONLY_RESEARCH`、`ROOT_MAX_ORE`、`ALLOW_NO_ROOT` 及
  `AUDIT_LEGAL`，严格类型检查通过。以R1/0矿/主行动仅剩研究或Pass/实际选择研究为条件，在11001–11020共命中
  7个独立病例，强制最佳Pass后目标座位VP合计**−14**、全桌VP**−6**、普通联邦+2、R3科技0、R3高级−3、
  研究级数+2；Firaks +38但Gleens/Nevlas/Terrans等退化，**不新增仅研究节点Pass规则，不调整统一射程或Pass权重**。
  所有原分支逐座位复现生产基线；有效产物 `research-only-pass-replay-{11001..11020}.json`、
  `firaks-11011-r1-{research-legal,research-vs-pass,explore-vs-pass}.json`。
  旧 `eval-counterfactual.ts` 从根新建agent会丢失openingPlan记忆，其 `research-only-pass-{seed}.json` 不作证据；
  本次对它的筛选改动已撤回，生产配置不变。

- **当前收入顺序与发展分层复核**（`liquidity-current-11001.txt`，11001–11020）：71次income-order全部
  tokens-first；29次另一顺序出现额外合法行动、9次局部完整前瞻更高，但多数仅约0.19，较大差异也含虚拟下一次
  主行动的路线分歧，不能当终局收益。既有incomeOrderRealMain配对为负，**不重开收入顺序分支**。
  1联邦46座位R3为0.50 PI/AC、1.913科技、1.609船、17.89个前三轮主决策；3+联邦5座位则为
  1.60 PI/AC、3.00科技、2.60船、22.20次，且R3实验室更少（0.60对1.37）。差距是升级兑现与行动吞吐的
  综合结果，不能简化成单一收入顺序或资源价格；生产配置不变。

- **学院计划兑现追踪**：`eval-opening-plan-completion.ts` 支持 `ALL_FACTIONS/MAX_ROUND/SEEDS`，严格检查通过。
  11001–11020共80座位，54首轮选学院计划、26扩矿、0 PI计划；59个座位在R1–R2进入过未完成学院链。
  R3已建学院24座位，35仍停实验室（平均1.943间），没有完全未建实验室者。停滞组在已有实验室后的
  高建筑合法决策28次仅4次选PI/学院，其余多为资源不足；已建学院组同类选择为23/32。
  产物 `opening-plan-completion-all-11001.json`，只说明升级兑现相关性，不按结果分组直接加权。
- 从停滞组取4个R2已有实验室且PI合法的节点，强制第二实验室改PI并保持开局计划记忆，原分支均复现：
  目标座位VP合计**+27**、全桌VP**−24**、普通联邦+1、科技−1、高级片+3（终局持有口径）、研究−2、
  PI/AC+6。11002/11005本人改善但全桌受损，11007本人不变/全桌+14，11008本人与全桌均下降；
  且样本含3个Terrans，不能外推。**不启用postLabPiBonus、不提高PI权重、不把局部高级片增长当全桌收益**。
  产物 `r2-second-lab-vs-pi-{11002,11005,11007,11008}.json`；生产配置不变。

- **全新种子泛化基线**（`current-default-fresh-12001`，12001–12020，显式镜像且VP/完整画像一致）：
  **85.05VP、1.2875普通联邦、2.0875 R3科技、0.0375 R3高级、2.3625船、10.625研究级数、
  1.075 PI/AC、0.40终局高级片**。相对原60种子89.679/1.475/2.154/0.0208/2.258/11.263，
  VP低4.629、联邦低0.1875、科技接近而船略多。新组20个桌均的标准误3.396VP，原60组1.141VP，
  差异约1.29个合成标准误，**只能作为泛化风险信号，不能宣称已证实过拟合或替换原配对基线**。
  后续候选仍先与原60组同代码配对，采纳前用12001组做同种子独立复核，不能只报训练组提升；生产配置不变。
- 新组极低病例12010 Taklons（27VP/1联邦/3船/3实验室/0 PI-AC）在R4以4星球格+11卫星组成首联邦。
  保留计划记忆强制Pass后本人26VP、仍1联邦，原局27VP逐座位复现，**不新增高卫星禁令**；
  产物 `taklons-12010-fed11-vs-pass.json`。尝试R2第二实验室改PI时替代未合法出现，说明该节点不是
  “可付PI却误选lab”，失败文件不作证据。**不能把低分简化为成联成本或PI权重，仍是前置资源/发展链断档**；
  生产配置不变。
- 同局起始矿反事实：默认首矿全部同值132.8后按字典序取-5,5，第二矿取0,-3（距离8），第二矿静态20中
  +8来自2格内4个对手建筑。强制首矿6,-4后第二矿仍0,-3（距离6），本人27→82VP/联邦1→2/全桌+150；
  强制首矿0,-3则本人64VP/0联邦/全桌−1；联合估价探针偏好的10,-9使第二矿落相邻8,-9，本人89VP/
  2联邦/全桌+140。产物 `taklons-12010-setup-first-{6,-4,0,-3,10,-9}.json`；`probe.ts` 新增
  `SETUP_DETAIL=1` 输出合法落点距离/邻近对手，llm类型检查通过。单个首矿能改变整局，但方向依赖具体布局，
  不能按“最近矿”或单例加固定权重。
- 既有 `lookahead.setupPairFollowUp=1` 在当前12001–12004显式镜像小批配对为 **VP−2.0625、联邦−0.0625、
  R3科技+0.0625、早高级0、船−0.125、研究−0.5**（`setup-pair-current-12001`）。12002零差异，12001正、
  12003/12004负。**不启用旧联合估价参数，也不新增同分第二矿破局代码**；强单例不构成稳定机制证据，
  原60种子与12001–12020生产基线不变。

- **已撤回：双叶权重稳健集成**。候选以当前leafWeight1.2与1.0分别做同一层纯估价，逐行动取两口径最低值，
  不启用MCTS/selfsearch。初版只比较两个口径各自胜者，会漏掉两口径均第二但最差值更高的第三行动，该输出已删除；
  修正为逐行动收集后，12001–12004显式镜像的VP、联邦、R3科技/高级、船、研究**全部零差异**
  （`robust-leaf-values-current-12001`），每局约49–57s，对比基线约29–37s。没有边际收益且显著更慢，
  不扩样、不换倍率。配置、实现、回调及新增测试已精确撤回，恢复254项eval测试；llm类型检查通过。
  撤回后默认 `robust-leaf-reverted-smoke` 两种子镜像与生产基线六项零差异，`git diff --check`通过。
- 新组Ambas仅5个去重座位、均0.60联邦；12009零联邦座位终局2个PI/AC计数实为AC1+AC2、从未建PI。
  `probe.ts` 新增 `AUDIT_AMBAS=1` 输出swap候选及全量前瞻差距，按原种族池重放R1–R6未见合法swap；
  不能按显示文本猜行动id，也不能把能力闲置归因于swap权重。**不新增该族特殊行动权重，仍查早建筑路线与形状**。
  产物 `ambas-12009-swap-probe.txt`；llm类型检查通过，生产配置不变。
- **无挑选的16个首轮主行动跨类型反事实**：`eval-targeted-branch.ts` 新增 `ALT_MAIN_ONLY=1` 排除免费响应，
  严格检查通过。12001–12002的8个座位替代合计本人VP+112、全桌+485、联邦+1、科技+3、研究+11；
  12003–12004却为本人−129、全桌−309、联邦−2、科技−6、高级−2、研究−12。合计本人−17、全桌+176、
  联邦−1、科技−3、高级−2、研究−1，批间方向完全反转且主指标不增。所有原分支均逐座位复现生产基线。
  **不关闭首轮openingPlan、不强制早升级/早探索，不把首批异常收益当通用类型偏差**。
  产物 `fresh-first-action-alt-{12001..12004}-{seat}.json`；生产配置不变。

- **开局计划关闭的独立复核**：12001–12004关闭openingPlan为VP+6.125、R3科技+0.3125、研究+0.1875，
  原11001–11004却为VP−4.4375、联邦−0.125、科技−0.3125、研究−0.8125。完整12001–12020为
  **VP+3.425、联邦+0.0625、科技+0.075、早高级−0.025、船+0.025、研究+0.475**
  （`opening-plan-ablate-fresh-full-12001`）。`eval-opening-plan-delta-features.ts` 分解发现：新组含score4时
  关闭计划平均+6.275VP、不含时+0.575；原前四种子全不含score4。该分布差异不能解释成统一关闭计划更优。
- **已撤回：score4 反向门控**（含score4时禁用计划，其余保留）。原60种子配对为11001 VP+0.8625、
  9001 −1.6375、7001 −3.4125，合计 **VP−1.39583、联邦−0.0125、科技−0.05833、早高级−0.00417、
  船+0.02083、研究−0.25833**；新20种子为 **VP+3.1375、联邦+0.075、科技+0.0875、早高级−0.0125、
  船+0.025、研究+0.1875**。80个去重种子合计VP−0.2625，且原组联邦/科技均退化，**不采纳、不继续换门控**。
  产物 `opening-plan-reverse-gate-full-{11001,9001,7001,12001}`、`opening-plan-delta-features-{fresh,11001}.txt`。
  配置、实现和门控测试已精确撤回，恢复254项eval测试；撤回前全仓typecheck与61文件870测试通过，
  撤回后llm类型检查/254测试与默认smoke复验。生产基线仍用原60组与current-default-fresh-12001。

- **已撤回：openingPlan行动加成减半**。独立 `openingPlanBonusMult=0.5` 只缩放加成、不改计划选择或资源/VP口径。
  全20种子配对：11001 VP+1.0875/联邦−0.0125/R3科技−0.0375/早高级−0.0125/船−0.0125/研究+0.0125；
  9001 −4.4125/−0.1375/−0.1375/+0.0125/−0.05/−0.6125；
  7001 +1.2125/+0.0375/−0.075/+0.0125/+0.05/+0.275；
  12001 +1.725/−0.0125/−0.0375/−0.025/−0.05/+0.3。
  原60种子合计 **VP−0.70417、联邦−0.0375、科技−0.08333、早高级+0.00417、船−0.00417、研究−0.10833**；
  全80种子 **VP−0.096875、联邦−0.03125、科技−0.071875、早高级−0.003125、船−0.015625、研究−0.00625**。
  新20种子虽VP+1.725，但原60与全80均负且发展指标未改善，**不采纳，不再扫倍率或换门控重试**。
  产物 `opening-plan-bonus-half-full-{11001,9001,7001,12001}` 与对应delta保留；配置、倍率参数和测试已精确撤回，
  恢复254项eval测试，llm类型检查通过；默认 `opening-plan-bonus-half-reverted-smoke` 两种子含镜像六项零差异，
  `git diff --check`通过。生产基线不变。

- **新20种子R6联邦容量与零联邦追踪**：`SNAPSHOT_ROUND=6` 的80席位中，终局≤1联邦的53席位在R6首个主决策均无合法普通联邦；
  仍未持联邦的7席位平均未入联电力9.857，但几何形状在现有魔力/QIC下可付的为0，不能把“按组联邦按钮”当缺口。
  12016 Geodens（48VP/0联邦）该节点最少3卫星但可弃token为0；其R1 `art-proto`弃光6token，R2持空碗选booster5，
  下一主决策魔力仍0/0/0。12020 Firaks（50VP/0联邦）为另一类：同节点7电/6分量、最少16卫星且未建PI；
  既有PI保留、降级估值与早PI反事实已覆盖，**不按低分个案再加该族权重、不增加高卫星禁令**。
  产物 `federation-capacity-current-12001.txt`、`geodens-12016-probe.txt`、`firaks-12020-probe.txt`、
  `geodens-12016-r2-pass-audit.json`。R6首节点不是终局快照，以上只用于定位，不宣称所有后续行动均无机会。
- **已撤回：空碗推进片首次充能修正**。`boosterValue`把chargePower收入按全部剩余轮次计值；候选
  `scoring.capEmptyBoosterCharge` 仅在当前I/II/gaia区无token、无I/II脑石且下轮非助推器收入也无token时，
  少计第一次名义充能收入，其余轮次、未来对手蹭电、特殊行动、资源价和开局选片不变。
  原11001–11004配对六项全零；新12001–12004为 **VP+0.1875、联邦/科技/早高级/船0、研究+0.0625**，
  仅12002 Ambas 50→53VP/研究8→9，镜像一致，其余种子不变。目标病例12016的Geodens仍选booster5，
  射程特殊行动价值高于该收入差额，不能宣称解决原问题。因触发面窄、主指标未改善，不扩样、
  不改成空碗禁选充能片或清空全部收入。配置/实现/测试精确撤回，恢复254项eval测试；候选产物
  `empty-booster-charge-current-{11001,12001}`、`geodens-12016-empty-booster-r2.txt`保留。
  撤回后llm类型检查/254测试通过，`empty-booster-charge-reverted-smoke` 两种子含镜像六项零差异，`git diff --check`通过。

- **当前联邦片与即时收益复核**：`federation-token-current-12001.txt` 的129个含fed1候选节点中fed1仅实际选择2次，
  不能把无绿面fed1当作普遍的高级片瓶颈，也不新增绿面固定溢价。fed2/fed3同价、fed6净研究出口等已有负结论，
  不因分布与人类不同重开。引擎 `TechTrigger` 不含form-federation，联邦即时科技VP并没有漏项；
  score4由 `scoringVp`覆盖，勿虚构高级片成联触发修正。
  `eval-federation-token-audit.ts` 新增对实际所选联邦片 `gainValue(def.other)` 与 `cappedResourceGain` 的差值审计，
  覆盖矿/知/QIC而不仅是信用，严格类型检查通过。新20种子实际选择中 **上限损失0次**（`federation-token-capacity-current-12001.txt`），
  不为理论上的库存上限差异新增折价、不改生产估价。

- **BGA高联邦 Ambas 的完整开局反事实**：`bga-opening-restore.ts` 现识别 `notifyGeneric.shipType` 的探索事件
  （playerId 缺失时回溯 active_player），`BGA_FORCE_FIRST_EXPLORE_{SEAT,SHIP}` 在首次合法主行动执行探索；
  `BGA_COACH_ACTIONS` 支持数组（配合 `BGA_COACH_SEAT`）或按座位编号给出对象，主行动、免费兑换/burn与charge响应均按
  `stableStringify` 校验合法前缀，舰载科技必须显式带 `ship`，任一步不合法即失败；`BGA_COACH_TRACE=1` 输出逐步状态。
  `BGA_COMPARE_TECH` 与同候选 `selectedEvaluation` 可拆静态分/前瞻/叶值。严格类型检查通过。
  首探索桌917893455的mapMismatches/playerDiffs均空，旧920124679/919548391对照逐席位复现。
  917930412人类Ambas 218VP，原快速eval为122VP/1联邦（全桌397）；仅强制Nevlas首TS为103VP/2联邦（全桌359），
  不推广首TS。强制Ambas「Eclipse探索→TS(-1,1)→付费nav→同格lab(techlf2+terra,ship=eclipse)」后，
  模型自然继续power3→AC1(tech6+nav)，终局111VP/1联邦（全桌386），**早AC1与形式相似并未提升**。
  techlf2对照tech8同格同terra为静态21.640/前瞻175.087 vs 39.140/211.487；tech8是每轮4钱收入，
  techlf2射程在引擎中2→3，不存在舰载来源或规则漏算。**不恢复已否定的统一射程片倍率，不给早AC1/首TS加权**。
  产物 `bga-ambas-917930412-{current,restored,human-first-ts,human-prefix,tech-breakdown}.txt`、
  `bga-baltaks-917893455-explore-restore.txt`、两个Xenos复验文件。918650106含未还原三步改造族，已排除；
  强制booster4那一步不合法，未产生有效分支。早期choice样本后续窗口漏计探索，只作线索不作精确行动数证据。
  本轮仅改诊断工具，生产估价、配置与基准不变。

- **已关闭：资源消耗与先成联时序**。新增 `eval-federation-action-order.ts`，在前三轮实际选择圣器/盖亚/魔力/飞船等资源消耗行动时，
  要求随后普通联邦消失且「先成联→原行动」仍合法，再比较两段真实结算；不含pending选择、 Gleens私有联邦，
  不把理论形状当成可逆顺序。12001–12020共19次相关决策、11001–11020共25次，**丢失联邦均为0、可逆对均为0**。
  小批12001–12004仅4次同样为0，已按小规模→全20复核。说明已有联邦时模型通常先成联，缺口仍在其前置形成，
  **不新增圣器/盖亚行动与联邦的固定顺序奖励**。产物 `federation-action-order-{current,full}-{12001,11001}.txt`，
  脚本严格类型检查通过，生产配置不变。`federationOnly`与脑石库存已有旧负结果，未换名重跑。

- **已撤回：board 同 cap 的 power3→升级链剪枝排序**。`eval-board-contest-audit.ts` 审计61个 power3/power4 候选，
  只有1个存在对手当前使用意愿且净损失为0，3个高分 power3 均被 board topK=4 剪掉，问题不是对手竞争。
  三个强制 power3 反事实虽使目标座位 +40/+29/+17VP，但全桌两正一负，不能直接采纳。候选
  `resourceUpgradePrune` 只用真实两段静态和在原 board cap 内排序，不改主前瞻公式、资源权重或搜索预算。
  新12001–12004小批为VP+9.1875/联邦+0.0625/R3科技+0.0625/R3高级+0.0625，但原11001–11004为VP−5.375，
  方向不一致。原组扩至20种子后合计 **VP−1.2125、联邦−0.05、R3科技−0.0125、R3高级−0.0125、船+0.0625、
  研究−0.025**（88.46667VP/1.425联邦），镜像一致；不因新组四种子的正差扩到12001全20或纳入生产。
  产物 `resource-upgrade-prune-{current,full}-{11001,12001}` 与补段 `resource-upgrade-prune-full-11015`
  （原组文件分别含前14与后6种子）。配置、排序实现和新增测试已精确撤回，恢复254项eval测试；保持现有
  `resourceUpgradeMult=1`，不换名重试静态链排序、不增加board cap。

- **已关闭：盖亚机获得后的启动兑现审计**。新增 `eval-gaia-followthrough.ts`，只统计 `gaiaformers.total` 真正增加，
  并在**真实下一主行动**读取合法盖亚计划，不把建矿回收盖亚机或跳过免费行动的假想节点混入。11001–11020共32次新增，
  下一主行动合法启动12次；裸完整前瞻仅1次把启动列为最佳，该次已实际执行，**正差漏选0次**。同轮启动4次、
  后续轮启动9次、整局未启动19次，没有支持盖亚计划记忆或统一启动加权的病例，不进入配对实验。
  人类BGA可比口径为L1/L3/L4研究且限R1–R3：37次获得盖亚机、10次同轮启动；只能作为路线差异线索，
  不能在合法性与地图信息不同的情况下直接拟合兑现率。11016 Baltaks最初的假想正差是免费 `baltaks-gf-q`
  把盖亚机暂存Gaia区导致实际不可启动，反事实无合法替代，旧输出已删除、不作证据。
  产物 `gaia-followthrough-actual-current-{11001,11005}.txt`（前4与后16种子），诊断严格类型检查通过；
  生产估价、配置与基准不变。既有gaia/int研究权重负结论不因Top3外样本分布而重开。

- **已关闭：圣器与飞船行动共用 topK 的剪枝审计**。新增 `eval-artifact-prune-audit.ts`，复现每个AgentInstance的
  openingPlan调整后顺序，对全部 `inspect-artifact` 候选计算完整前瞻，并比较原 `ship cap=5` 内最佳保留行动。
  11001–11004与12001–12004合计96个候选状态、9次实际检视；38次最佳圣器被剪，**被剪但优于保留候选0次、
  落后≤5分0次**。两组最小落后分别9.214与6.811，旧art-pwt两次被剪也同样远落后。没有证据支持同cap保留、
  提高圣器优先级或扩大ship topK，**不进入小批配对、不扩样**。产物 `artifact-prune-audit-current-{11001,12001}.txt`，
  诊断严格类型检查通过；生产估价、配置与基准不变，既有圣器价格/日程负结论不重开。

- **当前全局最优剪枝归因完成**：`AUDIT_PRUNING=1` 复跑11001–11004与12001–12004，合计83个病例：
  Pass27（前三轮19）、power-action19（5）、upgrade18（2）、special-action7（2）、form-federation6（0）、
  research3（2）、ship-action3（0）。早期升级两例均为Moweyds PI，已有保留/强制分支负结论；
  25个按目标升级的近因中AC1 6例/AC2 7例/lab 4例/PI 2例/TS 6例，**所有学院剪枝均在R4–R6**，
  不能解释前三轮学院与高级片缺口。power3已有11001定向反事实和同cap20种子负结果，Pass topK、Lost Planet、
  联邦标记与泛化preserveUpgradeTargets/upgradePayloadCap也都有旧负实验，**不换名重跑、不扩大topK、不新增配对**。
  产物 `pruning-current-{11001,12001}.txt`；当前早期发展瓶颈应按非剪枝估价与路线继续定位，生产配置与基准不变。

- **已撤回：TS→付费研究→实验室两段链**。`bga-fed-rhythm.ts` 的可选 `BGA_SEQUENCE_REPORT=1` 新增统一行动类别的首轮序列；
  人类3+联邦有16个 `ts>research>lab`（均分185/4联邦），1–2联邦仅2个（115/1.5），当前20种子AI未出现该序列。
  两段静态审计在11001/12001前四种子的25条可行路径中有23条优于TS后的正常主行动，但不能直接采纳。
  默认关闭的 `researchLabChainMult=1` 接入真实配对后：11001–11004为 **VP−0.375/联邦−0.1875/R3科技+0.1875/研究−0.5625**；
  12001–12004为 **VP−1.5625/联邦0/R3科技+0.375**，R3高级均0，镜像一致。合计VP−0.96875、联邦−0.09375，
  只有科技数量增加，不符合主目标，不扩样、不扫倍率。配置、helper、主前瞻入口、诊断驱动及新增测试已精确撤回，
  恢复254项eval测试；保留BGA序列诊断与 `research-lab-chain-{current,pilot}-current-{11001,12001}` 证据，
  不把人类成功序列当固定日程，不换名重试研究→实验室链。

- **两桌人类高分开局的同状态反事实均未支持首行动改权**：917981626 Taklons人类260VP，当前AI同开局112VP/1联邦；
  仅强制人类首TS(0,0)后为98VP/1联邦（科技4→5），**本人−14**。919073545 Bescods人类249VP，
  当前AI为79VP/1联邦，仅强制人类首TS(4,0)后为127VP/2联邦/高级1（本人+48），但全桌377→348，
  **全桌−29**，与既有Bescods固定池混合结论一致。两桌地图/setup与玩家快照均零差异；后者首个notifyAction未映射，
  不宣称其首行动经过严格校验。这里的快照校验只覆盖全局首个已支持主行动，**不代表目标座位之后的整个人类前缀**；
  强制目标首TS时其他座位仍由AI行动，属于同初始setup的反事实而非人类路线复现。**不增加首TS、探索惩罚或族属固定日程**，
  不以单个目标座位收益替代配对证据。
  产物 `bga-{taklons-917981626,bescods-919073545}-{current,human-first-ts}.txt` 及对应restore文件；生产配置与基准不变。

- **两桌逐轮资源快照未支持统一资源/收入改权**：`bga-opening-restore.ts` 新增可选 `BGA_ROUND_SNAPSHOTS=1`，
  严格类型检查通过。917981626 R2轮首人类Taklons为4o/5c/5k/1Q及4个碗内token，AI为8o/7c/5k/0Q及0 token；
  AI矿/钱更多但连续空魔力，然而既有充能→立即成联审计无机会、art-pwt反事实方向混合，不能据此加统一魔力价。
  919073545 R2人类Bescods为5o/11c/0k/0Q及III区4，AI为7o/10c/4k/0Q及II区4+III区4，库存并不匮乏；
  但人类已5矿而AI仅2矿。R3人类6矿+PI，AI为2矿+AC1（已有1联邦），主要是发展路线与兑现差异，
  不是单纯收入不足。既有组合覆盖、incomeCoverage、早PI/学院和资源单价负结论均不重开；
  产物 `bga-{taklons-917981626,bescods-919073545}-rounds.txt`，生产配置与基准不变。

- **已撤回：Bescods 首轮直接探索机会成本**。隔离反事实曾出现同向病例：919073545保留bescods-up、跳过探索使本人79→132/
  联邦1→2/全桌377→388；11011为89→155/联邦1→3/全桌+47，11008为98→100/联邦1→2/全桌−1，
  12015为60→58/联邦1→2/全桌+7。但 `bescodsR1Penalty=2` 的全量配对只在11011精确复现大正例：
  11001组VP+0.5875/联邦+0.025，9001组全零，7001组VP−1.0625/联邦−0.0125，12001独立组全零；
  **60种子VP−0.15833、80种子VP−0.11875**。7001的负例7017 Bescods为97→41VP/联邦2→1，
  证明正反均为极端个案而非稳定机会成本，**不采纳、不提高阈值、不按种子/地图加门控**。
  配置、实现和测试已精确撤回，恢复254项eval测试；产物 `bescods-r1-explore-penalty-{current,full}-*`
  及四个跳过探索病例文件。生产配置与基准不变。

- **已撤回：开局计划的真实两段链选择**。静态审计 `eval-opening-plan-chain.ts` 在11001/12001各四种子共32座位中，
  发现19座位静态开局计划与最佳真实两段链冲突，主要是扩矿计划对学院路线。默认关闭的
  `openingPlanChainSelection` 只用现有topK与单步/叶值比较TS→lab、TS→PI和两矿路线，不是MCTS；
  但11001–11004为 **VP−4.375、联邦0、R3科技−0.1875**，12001–12004为 **VP+4.5625、联邦+0.125、
  R3科技+0.4375、R3高级+0.0625、船−0.25**，方向不一致，合计VP仅+0.09375且无共同发展改善。
  不扩样、不采纳，不把静态链冲突当稳定收益。配置、helper、入口及新增测试已精确撤回，独立诊断工具保留；
  恢复254项eval测试，llm类型检查通过，11001撤回smoke六项零差异。产物
  `opening-plan-chain-selection-current-{11001,12001}` 与 `opening-plan-chain-current-{11001,12001}.txt`。

- **新病例复核：Gleens 高卫星首联邦，未形成新权重假设**。`eval-development-tempo.ts 12005 4` 覆盖此前未分析的16座位，
  R4平均5.438建筑/5.313研究级数，终局83.188VP/1.438联邦。12007 Gleens在R4虽有9建筑，剔除旧联邦后的
  可用分量仅3点，但终局 `diagnose-federations.ts` 证实旧联邦邻接滞留pv为0，**不是禁入区惩罚不足**。
  其R2首联邦为6星球+6卫星，同标记没有可比较的第二形状，仍属成形前布局问题。`eval-federation-satellite-branch.ts 12007 1 6`
  排除≥6卫星成联后，目标座位79VP/1联邦（原81/1），科技3→2，未改善主指标；该工具分支后新开AgentInstance、
  不保留开局计划，整桌+41不能当生产收益证据。**不重新启用firstSatelliteCap、首联邦卫星加价或禁入区权重**。
  产物 `development-tempo-current-12005.txt`、`federation-capacity-current-12007.txt`、
  `federation-shape-current-12007.json`、`gleens-12007-fed6-excluded.txt`；生产估价、配置与基准不变。

- **已撤回：远轮计分板叶估值**。参考 `round-tile-timing` 新增默认关闭的 `leaf.futureRoundScoringMult`，只计本轮/下轮之外，
  建设按面板供给封顶、研究保留一次未来机会、远轮按0.18/轮距折现；候选0.7不增加搜索。11001–11004与12001–12004小批中，
  原组全零、新组仅12001 VP+10.25/船−1。原始载荷定位首个分歧为R3 Bescods免费研究nav→terra：默认nav仅领先0.0275，
  远轮改造预期使terra反超0.0733，强制该根可复现本人46→89VP；这不是贸易站计分，也不是可直接推广的稳健收益。
  各20种子扩样：11001组 **六项全零**；12001组 **VP+0.5125、联邦+0.0125、科技0、船−0.0875、研究−0.025**，
  仅12001/12005/12012改变（VP分别+10.25/+1.25/−1.25）。增益过度集中且船/研究退化，**不采纳、不继续扫倍率**。
  配置、helper、调用和新增测试已精确撤回，恢复254项eval测试；全仓typecheck与61文件869测试通过，12001撤回smoke六项零差异。
  `eval-targeted-branch.ts` 保留通用 `AUDIT_BOARD=1`、`RAW_ACTIONS=1` 与仅诊断用 `AUDIT_TUNE_EVAL`（不会改变Agent生产调参），
  harness严格类型检查通过。产物 `future-round-scoring-{current,full}-{11001,12001}`、`bescods-12001-r3-*.json`、
  `bescods-12001-{default,future}-raw.json`；生产配置与基准不变。

- **已撤回：共享研究板/飞船行动叶估值**。`eval-development-tempo.ts` 现可选记录去重 `sharedActions`。
  新16座位（12009–12012）中，<90VP组平均1.24个可用共享行动，≥90VP组1.94个；但Bescods 109VP时为0，
  说明相关性不能当统一奖励依据。候选 `leaf.sharedActionMult=0.45` 只按行动id去重、清turnHold/pending读取期权，
  不展开后续行动。11001–11004为 **VP−2.6875、联邦−0.125、科技0、船+0.1875、研究−0.375**；
  12001–12004为 **VP+2.1875、联邦+0.0625、科技+0.125、船−0.0625、研究−0.5625**。
  两组合计VP−0.25且联邦/研究净退化，方向不稳定，不扩样、不扫倍率。配置、helper、调用和测试已精确撤回，
  恢复254项eval测试；全仓typecheck与61文件869测试通过，11001撤回smoke六项零差异。
  产物 `shared-action-leaf-current-{11001,12001}`、`development-shared-actions-{12005,12009}.txt`；
  生产配置与基准不变，参考 `shared-power-ship-action-availability` 不再换名重试。

- **12013–12020 的 R3 无挑选反事实未形成新候选**。每座位首个R3主行动共32根、64个最高估价替代，
  原路径全部逐座位复现（replayFailures=0）。`special-location-or-payload` 7例全桌VP合计+79，
  但主要来自12015 Bescods免费研究nav→int（本人60→124、全桌+63）；根部QIC=0，不是当前3Q科技解锁，
  后续是探索Rebellion、烧脑、免费TS、科技/联邦/高级片的整条路线变化，**不新增Bescods智能轨权重**。
  三个 `research-track` 正例分别sci→nav、nav→eco、terra→nav，无共同轨道；upgrade-track方向也混杂。
  `research->pass`、power-action少量正例受剪枝/类别异质影响，已有Pass与topK负结论不重开。
  产物 `r3-counterfactual-{12013..12020}.json`、`r3-counterfactual-report-12013-12020.json`、
  `bescods-12015-int-counterfactual.json`。生产配置与基准不变。

- **Hadsch 学院 +0.15 不再做删除消融**：12008即使删除也不会改变学院计划；既有60种子的首轮优先级复核中，
  其他座位删除后仍由字典序保持学院，只有7016会重新切回扩矿，恰好逆转“去掉Hadsch扩矿+0.1”已采用的改善。
  不跑无正向假设的配对，也不提高学院/PI族属权重。产物 `opening-plan-completion-12008.json`，生产配置不变。

- **已撤回：开局计划计入下一轮计分**。`eval-opening-plan-priorities.ts` 离线加入下一轮 `0.15×VP×0.8` 后，
  240个首轮座位有104个最优计划变化（90个学院→扩矿、14个反向、32/60种子受影响），但静态翻转不能直接采纳。
  候选 `lookahead.openingPlanNextRound=true` 只调整计划优先级、复用 `scoring.nextRoundMult`，不改单步行动估价。
  11001–11004为 **VP−5.875、联邦−0.125、R3科技−0.125**；12001–12004为 **VP+2、联邦0、科技+0.0625、
  船−0.5、研究−0.3125**。两组合计VP−1.9375且联邦/船/研究净退化，不扩样、不扫倍率。
  配置、参数传递和新增测试已精确撤回，恢复254项eval测试；全仓typecheck与61文件869测试通过，
  11001撤回smoke六项零差异。产物 `opening-plan-next-round-priorities.json`、
  `opening-plan-next-round-current-{11001,12001}`；生产保持只看本轮计划计分。

- **丰富建矿残差模型实战不采纳，已撤回**。`BGA_RICH_FEATURES=1` 增加费用、最少卫星、最大分量、库存和蹭电特征；
  修正候选重建覆盖、全维评分与训练数值稳定性后，两个独立桌号组的残差Top-1为56.57%/57.25%，现估价为53.54%/47.33%。
  但生产残差接入后11001小批VP−3.0625、科技−0.125、研究−0.4375，独立12001 VP+2.3125、联邦−0.0625、研究−0.5625；
  合计VP−0.375且方向不一致，不能把人类命中率当成VP提升。配置、实现、模型文件与新增测试已精确撤回，
  恢复254项eval测试；全仓typecheck与61文件869测试通过，`after-first-residual-reverted-smoke` 两种子六项零差异。
  产物 `after-first-residual-current-{11001,12001}` 与 `bga-choice-ranker-rich-after-first-2000.txt`，生产配置不变。

- **首联邦后专用残差模型无稳定提升**。`bga-choice-ranker.ts` 可选 `BGA_AFTER_FIRST_ONLY=1`：
  617个子样本中残差留出Top-1=54.55%，现估价=53.54%，仅一个样本差异，不能作为采纳依据。
  总体与分阶段残差学习均不进入生产。产物 `bga-choice-ranker-after-first-2000.txt`，生产配置不变。

- **2000 条建矿残差学习未优于现估价**。严格费用一致2000/2000；残差留出Top-1=55.64%，现估价=56.36%，
  首联邦后现估价Top-1=53.0%。残差损失较低但准确率没有提升，**不实现残差生产权重**。
  产物 `bga-choice-ranker-2000.txt` 与 `bga-choice-eval-2000.json`，生产配置不变。

- **普通建矿→升级→联邦链未在样本出现，关闭支路**。`eval-federation-capacity.ts` 新增真实三段诊断：
  先普通建矿，再 TS/PI，最后组联邦，与既有升级→联邦两段审计区分。11001–11004与独立12001–12004均只发现
  升级→联邦路径，**没有普通建矿起始的可兑现链**，不实现生产三段估价、不增加搜索预算。
  产物 `mine-upgrade-federation-current-{11001,12001}.txt`，诊断严格类型检查及实际运行通过，生产配置不变。

- **终局增长投影仅有线索，未形成可采纳模型**。新增 `bga-final-growth.ts` 直接从人类地图快照计算各终局条件，
  并给 `humanState` 增加仅供该诊断使用的忽略未知科技/面板供给选项（其他调用方仍严格校验）。初版大量状态被过滤；
  放宽后恢复拒绝为0，但只有808条完整R3→终局配对，且事件计数显示大量缺终局板/种族快照，无法据此可靠估计全桌增长。
  structure-fed、structure等确有增长趋势，但**不把中位增长直接加到所有玩家、不实现终局投影候选**。
  产物 `bga-final-growth-base-and-lf.txt`，诊断严格类型检查及实际运行通过，生产配置不变。

- **R4 无挑选反事实未形成新候选**。以 `ROOT_MIN_ROUND=4/MAX=4` 对12013–12020每座位首个R4主行动跑
  32根、64个最高估价替代，`replayFailures=0`。仅9个替代同时改善本人与全桌，方向分别为换轨、换落点、换科技、
  Pass、建矿、TS等，无共同机制；upgrade-track/hex等聚合收益仍受具体路线支配。**不新增R4类型权重、
  固定轨道或建矿/升级日程**。产物 `r4-counterfactual-{12013..12020}.json` 与 `r4-counterfactual-report-12013-12020.json`，
  生产配置不变。

- **已撤回：首联邦后关闭蹭电吸附 `mine.afterFirstLeechMult=0`**。11001小批VP−1.5、联邦/科技不变、
  船−0.125、研究−0.1875；独立12001 VP+1.9375、联邦不变、科技+0.0625、研究−0.375。
  两批方向相反，合计仅VP+0.21875、联邦0、研究−0.28125，**不扩样、不再调同类条件倍率**。
  配置、实现和新增测试已精确撤回，恢复254项eval测试；全仓typecheck与61文件869测试通过，
  `leech-after-first-reverted-smoke` 两种子六项零差异。候选 `leech-after-first-current-{11001,12001}` 保留，生产配置不变。

- **已撤回：首联邦后建矿基底 `mine.afterFirstBase=12`**。条件覆盖不影响首联邦前策略，但11001小批为
  **VP−3.375、联邦−0.125、R3科技−0.125、船−0.125、研究−0.9375**；独立12001仅VP+0.8125且联邦不增。
  合计VP−1.28125、联邦−0.0625、研究−0.53125，不能解决后续扩张，**不再调同类条件倍率**。
  配置、实现和新增测试已精确撤回，恢复254项eval测试；全仓typecheck与61文件869测试通过，
  `mine-after-first-reverted-smoke` 两种子六项零差异。候选 `mine-after-first-current-{11001,12001}` 保留，生产配置不变。

- **基础局大样本诊断与首联邦后多簇候选，均已关闭**。`bga-fed-rhythm.ts`/`bga-choice-ranker.ts` 可选
  `BGA_INCLUDE_BASE=1`，`humanState` 新增可选 lostFleet 参数（其他调用默认不变）。2822桌节奏样本再次显示高联邦主要靠
  扩矿、行动吞吐与低卫星成本，TS→资源行动→lab已有两段估价覆盖；前500严格建矿费用全一致，首联邦前/后Top1为
  62.7%/46.5%，残差排序未优于现估价。条件候选 `fedGroup2AfterFirstMult=0.35,fedGroup3AfterFirstMult=0.2` 只在首联邦后
  恢复多簇，11001小批VP−1.375/联邦0/研究−0.4375，独立12001近零差异，合计VP−0.656、联邦0，不采纳。
  配置、实现和新增测试已精确撤回，恢复254项eval测试；全仓typecheck与61文件869测试通过，
  `fed-groups-after-first-reverted-smoke` 两种子六项零差异。产物 `bga-sequence-rounds-base-and-lf.txt`、
  `bga-choice-eval-base-and-lf.json`、`fed-groups-after-first-current-{11001,12001}`。生产配置不变。

- **研究 L5 对手抢轨审计，暂不新增竞争权重**。新增 `eval-research-contest.ts`，记录自己可上L5时同级、持绿票且4k的对手、
  实际选择与最终轨道归属。11001–11004仅11002出现10条机会，全部有即时竞争、当场均未直接上该轨L5，5条最终旁落；
  独立12001–12004为0机会。样本高度集中于单一局，不能证明通用抢轨收益，**不新增L5竞争加成或固定锁轨**。
  后续11002 seat0 R4强制sci L5的反事实原局逐座位复现：目标64→65、研究17→14、科技3→2，全桌371→374；
  收益主要不在目标座位，仍不支持抢轨权重。产物 `research-contest-current-{11001,12001}.json` 与
  `research-contest-11002-sci-l5.json`，诊断严格类型检查及实际运行通过，生产配置不变。

- **已撤回：建筑供应弹性叶估值**。候选 `leaf.supplyFlexibilityMult=0.55` 只迁移参考供应弹性公式，
  不给已建建筑重复加权。各20种子VP差：11001 +0.5875、12001 +0.425、9001 +0.0125、7001 +0.1625；
  四组虽同向，但合计仅 **VP+0.296875、联邦+0.01875、R3科技+0.003125、船−0.0375、研究−0.028125**。
  12001单种子贡献+22.5，剔除后全80仅VP+0.015625，且分歧包含研究轨/联邦等整条路线级联，不能归因供应项本身；
  不采纳、不再扫倍率。配置、实现与新增测试已精确撤回，恢复254项eval测试；全仓typecheck与61文件869测试通过，
  `supply-flexibility-reverted-smoke` 两种子六项零差异。候选 `supply-flexibility-full-{11001,9001,7001,12001}` 保留。

- **已撤回：参考 `power-bowl-capacity` 叶估值**。候选 `leaf.powerCapacityMult=0.18` 给I区2、II区1及脑石对应容量
  额外估值（R6不计，BASE默认0），不改资源价或搜索。11001–11004为 **VP+0.75、联邦+0.125、科技0、船+0.0625、研究−0.75**；
  独立12001–12004为 **VP−1.5625、联邦−0.0625、科技+0.0625、船−0.0625、研究−0.3125**。
  合计VP−0.40625、研究−0.53125，首批正信号未泛化，不扩样、不扫倍率。配置、实现和新增测试已精确撤回，
  恢复254项eval测试；全仓typecheck与61文件869测试通过，默认 `power-capacity-reverted-smoke` 两种子六项零差异。
  候选 `power-capacity-current-{11001,12001}` 保留；生产基线不变。

- **快速 eval 的 `ore=3` 小批复核不采纳**。旧2.5峰值来自heuristic2，本轮仅改统一矿石单价检验当前升级/断档结构：
  11001–11004为VP0、联邦−0.0625、R3科技−0.125、船−0.1875、研究+0.125；
  独立12001–12004为VP+1.5、联邦−0.0625、R3科技+0.5、R3高级+0.0625、船−0.1875、研究+0.5625。
  合计虽VP+0.75，但两组联邦与船均同向下降，**不扩样、不反向扫价、不按族改价**，保持统一ore=2.5。
  产物 `ore3-current-{11001,12001}`，仅环境变量候选，生产配置与测试不变。

- **探索同分的下一轮收入兑现审计，不新增估值**。`eval-ship-action-usage.ts` 新增可选 `AUDIT_NEXT_INCOME=1`：
  在每个R1–R3可探索节点克隆真实局面，结算探索及下一轮确定收入，比较该船最佳行动与当前其他主行动。
  11001–11004共19组完全同分船只，18组只看船上行动绝对分能区分；但扣除当前最佳主行动后仅 **2组**
  有不同的正增量（11001 Pass时TF Mars相对Eclipse、11004 power3时Rebellion相对Eclipse），两处实际均未探索。
  绝对分差异大多不是净解锁收益，**不实现nextRound解锁倍率、不按字典序问题扩搜索或加船权重**。
  产物 `ship-next-income-delta-current-11001.txt`，诊断严格类型检查及实际运行通过，生产配置不变。

- **推进片分轮次复核关闭支路**。既有 `bga-pass-eval-current.json` 的416个严格样本按轮拆分：
  R1–R5人模首选一致率分别60.0%/44.3%/47.3%/54.8%/81.3%（R5仅16例），后期计分片选择并未更偏离；
  平均候选分差也从R2的3.145降至R5的0.320。结合原报告的未来计数无单向偏差，
  **不新增前后期助推片拟合权重**；本轮仅复核既有数据，生产配置不变。

- **首联邦前后续实验室不设统一门控**。`eval-development-tempo.ts` 现记录 `preFedSecondLabs`：
  11001–11004共7次，4次仍有扩张出口，裸完整前瞻平均领先非实验室替代13.59，不能按人类画像直接惩罚。
  对4个有扩张节点保留各AgentInstance开局计划做整局反事实，原分支均逐座位复现：
  11003 Moweyds R3第二lab改同格PI为本人68→84/联邦1→2/全桌371→378；
  同seed Xenos R2改booster4为本人115→82/联邦2→1/全桌371→347，R3改ship-range3为本人115→50/全桌371→306；
  11001 Ambas R2改普通矿虽本人104→109，但全桌377→348。唯一正例所在族已有专属PI保留/加权负结论，
  **不新增第二实验室惩罚、postLabPiBonus或Moweyds PI权重**。产物 `pre-fed-second-lab-current-11001.txt` 与
  `pre-fed-lab-{11001-ambas-r2,11003-moweyds,11003-xenos-r2,11003-xenos-r3}.json`；
  诊断严格类型检查通过，生产配置不变。

- **蹭电选址与已有联邦形状无直接冲突，关闭条件化降权支路**。`eval-development-tempo.ts` 新增可选
  `AUDIT_LEECH_SHAPE=1`，对每座R1–R3真实普通建矿记录 `leechOfferValue` 与建矿前后 `fewestFederationSatellites`。
  11001–11004为18矿/10带蹭电，独立12001–12004为27矿/17带蹭电；两批最少卫星需求变差的数量、
  其中带蹭电的数量、无蹭电变差的数量均 **0**。多数落点在建矿前尚无几何形状，故该口径只排除“破坏已有形状”，
  不证明长期布局无问题；但没有依据新增首联邦前的条件化leech降权，也不重扫全局leechPull。
  产物 `leech-shape-current-{11001,12001}.txt`，诊断严格类型检查及实际运行通过，生产配置不变。

- **Taklons 多步人类前缀未能合法复现，不作收益证据**。917981626 实际路线为TS→lab(tech9+sci)→tech9→AC1(tech7+nav)，
  中间含脑石/魔力兑换；仅强制首TS遗漏了这些前置，也遗漏其他座位首行动。扩展按座位coach后，四座位首行动可设为
  Baltaks TS(-1,2)、Hadsch TS(-3,5)、Space Giants付费nav、Taklons TS(0,0)，但本地目标邀约 `amount=1`，
  人类日志另有 `chargeSum=2`，烧脑后 `pw3-o` 不合法；改 `q-o` 的替代路线又在AC1前缺1矿。**没有完成局或VP结论**，
  失败文件 `bga-taklons-917981626-{coach-debug,human-prefix-ac1,development-prefix-qic-debug}.txt` 仅用于说明还原边界，
  不据此改充能/脑石规则、资源价或固定建筑链。生产配置不变，诊断严格类型检查通过。

- **终局位次的增长投影审计，未形成直接候选**。`eval-development-tempo.ts` 新增 `finalProjection`：
  在每座位R2–R4首次主决策记录各终局板当前数量的位次VP，并与真实终局比较。11001–11004与独立12001–12004中，
  R4 `pi-academy-distance` 的预测−实际偏差分别−8.25/−4.5，R2部分卫星/联邦建筑/深空项目也偏低；
  但structure/sector/planet-type等方向混合，且每个条件每批仅4–8个座位。这是“当前零计数记0、以后才参与”的
  冻结口径，不等于给零计数加固定底价会改善选择——那也会削弱首次建设的边际位次跳变。
  `final.distanceProgressMult` 已有小批无发展收益结论，**不重开PI距离权重、不新增无兑现模型的终局投影**。
  产物 `final-projection-current-{11001,12001}.txt`，诊断严格类型检查及实际运行通过，生产配置不变。

- **BGA 第二、三轮序列复核未形成新候选**。`bga-fed-rhythm.ts` 的可选 `BGA_SEQUENCE_ALL_ROUNDS=1`
  现输出R1–R3各轮前三主行动序列（默认首轮输出不变）。78桌312玩家中3+联邦285人、1–2联邦仅27人，样本本身偏向成功者；
  高联邦组R2/R3最高频均为 `action>action>action`（32/28人），低联邦组只有零星重复序列，未发现可比较的共有新路线。
  高联邦与低联邦的R1–R3主行动为21.47/19.30、R3矿5.27/3.70，而升级5.04/5.22并未增加；
  差异更像发展吞吐与扩矿兑现，不能反推固定日程。已有Pass tempo、资源行动解锁、两矿/联邦浅层规划均负，
  **不新增行动序列、Pass或power权重**。产物 `bga-sequence-rounds-current.txt`，诊断严格类型检查通过，生产配置不变。

- **当前代码复验：关闭开局计划不采纳**。此前全新12001–12020关闭 `openingPlan` 曾VP+3.425，但原60种子只有小批对照；
  本轮以 `GAIA_TUNE_EVAL` 纯消融复跑当前代码，11001/9001/7001各20种子的VP差依次 **+1.025/+0.175/−4.125**，
  原60合计 **VP−0.975、联邦−0.0125、R3科技−0.154167、R3高级−0.004167、船−0.045833、研究−0.420833**；
  加上已有新20后全80也仅VP+0.125，且科技−0.096875、研究−0.196875。三组镜像一致，保留动态计划，
  **不采纳全局关闭，也不再换score4门控或计划倍率重试**。产物 `opening-plan-ablate-current-full-{11001,9001,7001}`；
  本轮仅环境变量候选与诊断，无生产代码/测试变化。

- **已撤回：R1–R2 提高叶估值权重**。候选 `earlyLeafWeight=1.5`（默认全程1.2）只改变前两轮行动分与叶估值的相对比例，
  不增加搜索。11001/12001/9001/7001各20种子的VP差依次 **+1.6375/+1.5625/−1.625/−0.7375**，四组80种子合计
  **VP+0.209375、联邦−0.065625、R3科技−0.084375、R3高级−0.003125、船−0.134375、研究−0.109375**；
  前两组小批的局部高分未泛化，发展指标全面净退化，不采纳、不继续扫倍率。产物 `early-leaf-weight-full-{11001,9001,7001,12001}`。
  配置、helper与新增测试已精确撤回，恢复254项eval测试；全仓typecheck与61文件869测试通过，11001两种子撤回smoke
  `early-leaf-weight-reverted-smoke` 含镜像且六项零差异。生产基线与快速纯估价口径不变。

## 待办/已知缺口

- **Xenos 11004 的 PI/TS 分支复核，无新增生产项**。R3时8分量、9pv、最少15卫星，首联邦仅1。
  强制R1 TS→PI为本人79→75、全桌394→325，科技3→1、研究9→5、联邦仍1，不能靠降门槛复制PI收益。
  另一处TS分支本人105/全桌406（原79/394），但 `AUDIT_UPGRADE_SHAPE=1` 显示两处统一 `federationPlacementValue`
  均为3.265306且静态分相同，证明当前分歧是后续路线而非现成分量公式漏算；不新增PI或升级位置权重。
  产物 `xenos-11004-{probe,early-counterfactual,r1-pi-vs-lab,ts-shape}.{txt,json}`，诊断不改生产。

- **当前累计 80 种子复验**：`current-production-full-{11001,9001,7001,12001}` 相对原基线为
  **89.2VP / 1.415625联邦 / 2.1375 R3科技 / 0.01875 R3高级 / 2.26875船 / 11.10625研究级数**，
  原80为88.521875/1.428125/2.1375/0.025/2.284375/11.103125。累计 **VP+0.678125、联邦−0.0125**，
  R3科技不变，R3高级−0.00625、船−0.015625、研究+0.003125。说明近期修复总体正向但联邦未增长，
  与人类167.926VP/3.38联邦仍有明显差距，不能宣称接近目标。后续继续用配对种子验证，不以单组或单项指标夸大。

- **已采用：Lost Planet 的真实补程费用**。`lostPlanetShapeValue` 现在复用引擎 `lostPlanetCandidates` 的 QIC 成本，
  普通研究、拿板、Firaks/Bescods/飞船等所有入口统一扣除，远近落点不再只比较收益。定向回归验证差价等于真实候选成本。
  11001与12001各4种子的六项指标 **全部零差异**，只作成本一致性修复，不宣称强度提升。
  全仓typecheck与61文件878测试通过，262项eval测试通过，`git diff --check`通过。产物
  `lost-planet-qic-current-{11001,12001}`。

- **已采用：Lost Planet 的 Geodens/Darkanians 种族收益一致性修复**。参考引擎 `moveLostPlanet` 走
  `build(Building.Mine)`，本地 `placeLostPlanet` 现同步处理 Geodens PI 新Lost类型 +3k 与 Darkanians PI 新扇区 +2c+1k，
  并写 `geodensTriggered/darkaniansTriggered` 防重复发奖；估价复用同一 `factionMineTriggerValue`，普通建矿行为不变。
  `lostPlanetCandidates` 通过包根导出供测试使用。两族引擎/估价定向回归均通过；11001与12001各4种子的六项指标
  **全部零差异**，只作规则一致性修复，不宣称强度提升。全仓typecheck与61文件877测试通过，261项eval测试通过。
  产物 `lost-planet-faction-current-{11001,12001}`。

- **已采用：Lost Planet 的即时 `onMineBuilt` 触发补全**。除真实终局计数外，`lostPlanetShapeValue` 现同时按
  放置前状态计 `build-mine`、`build-mine-new-planet-type`（Lost首次）、`build-mine-new-sector` 及持有科技触发；
  不计 terraform-step 或 build-mine-gaia，不添加倍率。定向回归分别验证回合板差分与实际VP入账，并隔离独立轨道适配。
  相对仅终局计数版，11001/12001/13001/14001 VP差依次 **0/−0.125/+0.225/+0.4625**，合计 **+0.140625**；
  联邦+0.00625、科技/高级0、船−0.0125、研究+0.0125。全仓typecheck与61文件874测试通过，259项eval测试通过。
  当前累计基线约 **89.158333VP/1.428联邦**。产物 `lost-planet-triggers-{current,full}-{11001,12001,13001,14001}`。

- **已采用：Navigation L5 Lost Planet 的真实终局边际**。新增 `lostPlanetFinalValue`，克隆真实落点后逐项用
  `finalCount` 差分计算建筑、Lost类型、普通/深空扇区，**不增加卫星数**；覆盖普通研究、拿板、Firaks/Bescods/飞船入口，
  不改 `research.lostPlanetShapeMult` 或资源权重。定向回归隔离轨道适配，验证深空扇区计1、普通sector不计、卫星不增。
  11001/12001/13001/14001四组各20去重种子的VP差依次 **+0.8/+0.8625/−0.25/+0.1625**，合计 **+0.39375**；
  联邦净变化0，R3科技−0.003125、R3高级−0.00625、船+0.03125、研究+0.065625。12002分叉明确落在Navigation L5。
  全仓typecheck与61文件873测试通过，258项eval测试通过。当前累计基线约 **89.017708VP/1.428联邦**，
  不宣称接近人类。产物 `lost-planet-final-{current,full}-{11001,12001,13001,14001}` 与
  `lost-planet-final-baseline-{13001,14001}`。

- **已采用：新矿贴既有联邦的 `structure-fed` 真实边际**。`mineFinalProgressValue` 原来只在行动前
  `hex.federations` 含己方时计分，漏掉新建筑经 `addBuildingToNearbyFederation` 自动入联的增长；现按当前格或邻格
  已有己方联邦计算，所有种族同口径，不改权重。定向回归验证第二名→并列第一的位次差按 `final.actionWeight` 折算。
  11001组20种子VP/联邦/科技等零差异；12001组 **VP+0.4625、联邦0、船−0.0125、研究−0.025**；
  13001同批基线为 **VP+0.075**，其余六项均0。三组合计 **VP+0.102083**，联邦/科技/高级均不变，
  12001/12008正增益可追到贴既有联邦落点变化。全仓typecheck与61文件872测试通过，257项eval测试通过。
  新基线约 **88.623958VP/1.428联邦**（人类167.926/3.38），不宣称接近人类。
  产物 `adjacent-fed-structure-{current,full}-{11001,12001,13001}` 与 `adjacent-fed-structure-baseline-13001`。

- **已撤回：即时资源圣器接入真实升级两段链**。仅 `art-3c3o/art-3k1q/art-5c2o` 复用
  `bestResourceUpgradeFollowUp` 与既有 `resourceUpgradeMult=1`，只计圣器后新合法升级，其他圣器不接入；
  有弃豆后新TS与 `art-pwt` 排除回归，257项eval测试曾通过。11001–11004为 **VP−2.8125、联邦−0.125**，
  独立12001–12004为 **VP−5.1875、联邦−0.125、研究−0.4375**，两组均明显退化，不扩样。
  实现、调用、文档与新增测试已精确撤回；全仓typecheck与61文件871测试通过，恢复256项eval测试，
  `artifact-resource-upgrade-reverted-smoke` 两种子六项零差异，`git diff --check`通过。
  候选 `artifact-resource-upgrade-current-{11001,12001}` 保留。**不再把即时资源圣器换名接入同类升级桥**。

- **已撤回：Bescods 每轮免费研究持续能力叶估值**。候选按真实枚举的 `bescods-up` 相对其他主行动净值，
  计本轮未用与后续轮次并乘既有 `leaf.piAbilityMult`，不要求建PI、不新增固定研究权重。257项eval测试曾通过。
  11001/12001各20种子分别为 VP+0.30/+0.725、联邦+0.0375/+0.025，但Bescods自身分别为+40/−17总VP；
  全新13001同批基线对照反转为 **VP−1.5875、联邦−0.0125、研究−0.1125**。三组合计约VP−0.1875且科技不稳定，
  前两组整桌正增益含路线级联，不能采纳。**实现与新增测试已精确撤回，不再按毛收益/净值换名重试该项**。
  全仓typecheck与61文件871测试通过，恢复256项eval测试，`bescods-ability-reverted-smoke` 两种子六项零差异。
  产物 `bescods-ability-{current,full}-{11001,12001,13001}`、`bescods-ability-full-13001-complete`、
  `bescods-ability-baseline-13001`；13001单进程跑批超600秒后已补齐13019/13020，基线用run-shards完成。

- **保留为零行为差异的真实充能 pending 叶估值**。`evaluatePosition` 新增 `pendingChargeValue`：
  从当前真实队列找自己的邀约，以独立单邀约上下文调用既有 `scoreAction('charge')`，按实际可充量与VP成本取非负值；
  不展开其他pending或模拟对手响应，不改静态leech权重。自己的邀约与仅对手邀约定向回归成立，
  256项eval测试、全仓typecheck与61文件871测试通过，`git diff --check`通过。
  11001与12001两组各20去重种子的 **VP、联邦、R3科技、R3高级、船、研究全部零差异**，
  仅作真实队列语义补全保留，不宣称强度提升或改变生产基线。产物 `pending-charge-leaf-{current,full}-{11001,12001}`。

- **保留为零行为差异的计划费用一致性修复**。`opening-plan.ts` 的 `planCost/openingPlanBudget` 原按TS固定6钱，
  现按当前最便宜合法升级落点调用 `upgradeCost`，含邻接3钱折扣与Bescods不同升级链；不改变计划权重或资源估价。
  邻接折扣/Bescods定向回归成立，255项eval测试、全仓typecheck与61文件870测试通过。
  11001与12001两组各20去重种子的 **VP、联邦、R3科技、
  R3高级、船、研究全部零差异**，只作为费用口径修正保留，不宣称强度提升或改变生产基线。
  产物 `opening-real-cost-{current,full}-{11001,12001}`。

- **免费兑换资源上限复核关闭支路**。`eval-action-audit.ts AUDIT_CONVERSION_CAP=1` 按真实结算前后差值统计
  矿/钱/知/QIC的名义增益损失，11001–11004与独立12001–12004均 **0次溢出**。不再把研究板行动的
  `capResourceGains` 负结果外推到免费兑换，也不重复全局 `gainValue` 上限改造。产物
  `conversion-cap-current-{11001,12001}.txt`，诊断严格类型检查及实际运行通过，生产配置不变。

- **已撤回：空碗对手不计虚假充能邀约成本**。引擎 `makeChargeOffers` 在普通对手I/II空且非Taklons PI时不发邀约，
  而 `chargePenalty` 原按最高PV全部扣除；候选改为跳过这类对手，保留Taklons PI例外，不改任何倍率。
  定向测试成立（曾255项eval通过），但11001–11004配对 **VP+2.375、联邦+0.1875**，独立12001–12004却
  **VP−7.3125、R3科技−0.125、研究−1.1875**，其中12003/12004分别−13/−16.25，非单局异常。
  两组发展方向严重相反，不能因规则口径更准确而接受实战退化。**实现与新增测试已精确撤回，不再以容量/邀约一致性重试该改动**。
  全仓typecheck与61文件869测试通过，恢复254项eval测试，`empty-opponent-charge-reverted-smoke` 两种子六项零差异。
  候选 `empty-opponent-charge-current-{11001,12001}` 保留，生产配置不变。

- **卫星通道与兑换储备审计均不形成候选**。卫星只能放在 `planet==='empty'` 的格，普通建矿/升级占可殖民星球，
  不存在“新矿占用既有空格走廊”的常规路径；Ivits空间站本来就可作卫星，不实现通道阻塞惩罚。
  `eval-action-audit.ts AUDIT_FED_CONVERSION=1` 新增真实免费兑换前后检查：当前形状最少卫星可付、兑换后变不可付的次数。
  11001–11004可付节点0、损失0；独立12001–12004可付节点6、损失仍为0。**不限制知识兑换、不新增联邦魔力储备门控**，
  与既有 `federation.reserveWeight` 负结论区分：此处连直接支付损失也未发生。产物 `fed-conversion-current-{11001,12001}.txt`，
  诊断严格类型检查及实际运行通过，生产配置不变。

- **Nevlas PI 使用与首轮路线复核，不复制固定 TS→PI**。11001–11020的4个Nevlas座位均未建PI；
  独立12001组5个座位有10个PI轮、30次付费行动，实际每轮节省4.5token（免费兑换40/研究板4/飞船1）。
  旧 `leaf.nevlasPiMainActionMult` 已有负结果，不重开PI持续估值或piUnlock。人类3+联邦Nevlas的19个样本R1 PI/AC=0.89，
  高分样例常见TS→PI，但11008强制R1同格lab→PI（保留原Agent开局计划）使本人 **83→57VP、全桌367→329**，
  科技3→2、高级1→0、实验室2→0、联邦仍1。人类路线不能直接移植为族属固定计划，
  **不新增Nevlas开局PI修正、不提高PI权重**。产物 `nevlas-pi-savings-current-{11001,12001}.json`、
  `nevlas-11008-probe.txt`、`nevlas-11008-r1-pi-vs-lab.json`、`bga-nevlas-routes-current.txt`，生产配置不变。

- **联邦建筑组成复核未形成新候选**。当前11001–11020的80个首联邦均含1.95矿、2.26个TS/lab/PI/AC，
  人类3+联邦285个首联邦为1.52矿、1.85个已识别升级建筑；AI不是简单建筑数量不足，但分量为3.25（人类2.44），
  卫星3.85（人类1.85）。既有形状、升级聚焦、真实卫星差值与多簇权重均有负结果，**不据组成差再增加建筑/升级权重**。
  另核对 `bestResourceUpgradeFollowUp` 调用方：现有实现已经在资源行动单步与真实两段升级之间取较高值，
  不存在强制下一步升级的问题，不做代码修改。产物 `bga-building-federation-current.txt`、
  `building-federation-current-11001.json`，生产配置不变。

- **已撤回：末轮 L4 研究不再计高级片机会**。R6无挑选反事实（12013–12016共16根/32替代）未形成共同类型缺口；
  复查见4个直接L3→L4研究，尝试用 `ctx.roundsLeft>0` 门控 `researchLevelValue` 的高级片机会，未改其他研究/资源权重。
  注意R6仍可能有本轮后续主行动，不能把它当作严格的最后行动规则。11001组20种子仅 **VP+0.0125、联邦0、研究−0.0125**；
  独立12001组为 **VP+0.1125、联邦+0.0125、船+0.025、研究+0.0125**，全部VP增量来自12003单种子，
  其余19种子VP均不变。合计VP+0.0625的近零信号不采纳，**不再按轮次硬删L4机会或扫描类似时间折扣**。
  实现与新增测试已精确撤回；全仓typecheck与61文件869测试通过，恢复254项eval测试，
  `r6-l4-reverted-smoke` 两种子六项零差异。产物 `r6-counterfactual-{12013..12016}.json`、
  `r6-counterfactual-report-12013-12016.json`、`r6-l4-{current,full}-{11001,12001}`。

- **R5 无挑选反事实未形成新候选**。以 `ROOT_MIN_ROUND=5/MAX=5` 对12013–12016每座位首个R5主行动跑
  16根、32个最高估价替代，`replayFailures=0`。建矿→学院、研究→升级、换高级/标准片、小行星落点等均有
  个别正例，但目标VP与全桌VP经常反向，且没有跨种子共同机制；部分高分替代本就未通过静态候选剪枝。
  **不新增R5类型/轨道/落点权重，不重开topK或通用搜索预算**。产物 `r5-counterfactual-{12013..12016}.json`
  与 `r5-counterfactual-report-12013-12016.json`，生产配置不变。

- **已撤回：仅高联邦玩家的建矿残差模型**。`BGA_MIN_FINAL_FEDS=4` 的精英样本在两个独立桌号组中残差 Top-1
  为70.21%/70.27%，现估价为61.70%/51.35%；但生产接入后11001组 **VP−2.5625、联邦+0.0625、R3科技−0.125、
  船+0.0625、研究−0.375**，独立12001组 **VP−2.0、联邦−0.0625、科技0、船+0.0625、研究−0.625**。
  再次证明离线人类选择命中率不等于VP提升，**残差学习路线关闭，不再按高联邦/阶段筛选重试**。
  配置、实现、模型文件和新增测试已精确撤回，恢复254项eval测试；全仓typecheck与61文件869测试通过，
  `elite-after-first-residual-reverted-smoke` 两种子六项零差异。候选 `elite-after-first-residual-current-{11001,12001}`
  保留；`BGA_RICH_FEATURES/BGA_AFTER_FIRST_ONLY/BGA_MIN_FINAL_FEDS/BGA_TEST_MOD` 仅供离线诊断，不影响生产。

- **Xenos TS 落点的后续序列复核已完成，无新增生产项**。`TRACE_ACTIONS=1 ROOT_SEAT=2 ROOT_COUNT=3 ROOT_MAX_ROUND=2` 的
  `xenos-11004-early-trace.json` 显示：11004 R1 第三根改 TS(-2,5) 后本人 79→105VP、联邦 1→2，
  但差异发生在后续建矿/升lab/第三轮成联路线，不是TS本身直接得分。`eval-targeted-branch.ts` 的
  `AUDIT_UPGRADE_SHAPE=1` 现额外输出行动前后真实分量、`federationPlans`及按叶估值权重的未来组值；
  两个TS位置的分量电力集合仅互换2pv所在位置，最佳计划及未来组值相同，静态分18.265306、
  完整前瞻181.600490、叶值136.112653也相同。**不能据该反事实添加升级位置、联邦计划或PI权重**，
  本seed不再追同一路线。产物 `xenos-11004-upgrade-potential.json`；仅诊断脚本变化。

- **当前VP来源与QIC覆盖板复核，未形成得分加权候选**。`eval-round-scoring.ts 11001 4` 在当前代码为
  94VP/座位（小批，不代替80种子89.2基线），联邦11.625/回合17.3125/Pass10.75/终局17.625/
  研究25/资源6/其他5.6875；与旧人类高联邦子组构成不同不能直接调权。四组当前生产bench的
  320个显式镜像座位记录中，eclipse按星球类型得分202次、TF Mars按标准科技得分110次，主要在后两轮；
  `qic3`零使用是**LF覆盖板正确禁用**（rules §setup与 `board-actions.ts` 一致），不是漏枚举或不愿拿分。
  不改QIC价格、按轮VP或槽位权重。产物 `eval-vp-breakdown-current-11001.json`。

- **当前80去重种子的弱族复核，不重复PI调权**。`current-production-full-{11001,12001,9001,7001}` 的
  非镜像座位按族重算：最低为Taklons 22座77.77VP/1.41联邦、Nevlas 18座78.39/0.94、
  Firaks 23座80.70/1.22；全体基线仍89.2，不能把这些按族小样本当独立均分基线。23个Firaks去重座位中
  仅12012 seat1在R6建PI并降级一次，镜像一致；不是“已建PI但漏用降级”。既有PI权重、定向保留、
  真实循环叶估值及早建反事实已有负结果，**不因本轮统计重扫Firaks PI权重或复制固定早PI日程**。
  本轮只汇总现有games/decisions日志，未改生产代码或配置。

- **叶估值校准只证明多源高估，不形成降权候选**。`eval-development-tempo.ts` 现记录R2–R4 `estimatedVp`、
  最终VP及按最终联邦分组偏差；`AUDIT_LEAF_PARTS=1` 另用同状态配置消融近似拆分联邦/蹭电/高级片/飞船/收入。
  独立12001–12004的R2叶值/终局为158.098/84.813，R3为153.799/84.813，R4为174.756/84.813；
  R4分解均值为联邦18.327、收入23.603、高级机会7.413、飞船10.500、蹭电6.105，未集中在单一项。
  最终1联邦组误差更大，但这既含未兑现潜力也含其他发展项，**不能据此降低leafWeight、联邦潜力、收入或高级机会**。
  一次性科技重复折算、前期Q折价及末轮高级机会等已有独立负结果，不因绝对估值偏差重开。
  产物 `leaf-calibration-current-12001.txt`、`leaf-calibration-parts-current-12001.txt`；
  诊断ESNext/Bundler严格类型检查及实际运行通过，生产配置不变。

- **已采用：末轮已 Pass 对手的充能估价与引擎一致**。`score.ts` 的 `hasFutureChargeOffer` 只在R6过滤已Pass对手，
  同时覆盖普通建筑计数、按对手玩家计数及最高建筑净充能，建矿不再计算这些玩家的未来蹭电收益或送电惩罚；
  非终轮跳过玩家照常保留，不改空碗/容量或其他充能权重。定向回归覆盖R5保留、R6三种计数归零及总分等价，
  263项eval测试、全仓typecheck与61文件879测试通过。四组各20去重种子 `final-passed-charge-full-{11001,12001,9001,7001}`
  VP差依次 **+0.325/+0.025/+0.100/−0.025**，合计 **+0.425**（均分+0.10625）；
  联邦合计+0.025、研究+0.05，R3科技/高级/船均0，160局镜像逐座位及画像完全一致。
  新80种子均分 **89.30625VP/1.421875联邦**，属局部语义修正而非联邦突破。

- **已采用：附加矿与 Lost Planet 的真实邀约所有者计数**。`opponentChargeOwners` 统一返回对手建筑、
  Lantids附加矿及Lost所有者的独立邀约源，行动级 `leechOfferValue` 与叶估值共用，继续遵守R6已Pass过滤；
  不再漏掉同格附加矿/Lost，不把多个对手所有权压成一次。权重不变，定向验证三个邀约源、按玩家去重及叶值差。
  264项eval测试、全仓typecheck与61文件880测试通过。四组各20去重种子 `charge-source-full-{11001,12001,9001,7001}`
  VP差依次 **−0.4625/+0.5625/+0.3875/−0.050**，合计 **+0.4375**（均分+0.109375），联邦净变化0；
  R3科技−0.00625、高级+0.003125、船−0.040625、研究+0.053125，镜像160局全部一致。
  新均分 **89.415625VP/1.421875联邦**，作为真实口径修复保留；方向有正有负且船数小降，**不宣称联邦或飞船提升**。

- **已撤回：Lost Planet 落点额外叠加充能收益/成本**。虽然引擎 `placeLostPlanet` 会生成真实邀约，候选把普通建矿的
  `leechOfferValue - chargePenalty` 加到 `lostPlanetShapeValue`，但两组4种子分别为VP−1.4375/−0.8125；
  扩至四组各20去重种子后为 **+0.85/+0.40/+0.10/−2.5375**，合计 **−1.1875**，联邦−0.0375、
  研究−0.225，不能因口径更直接而接受整体退化。实现与新增测试已精确撤回，恢复264项eval测试；
  全仓typecheck与61文件880测试通过，11001/12001两种子撤回smoke六项零差异，`git diff --check`通过。
  保留上一项 `opponentChargeOwners` 修复和当前89.415625基线，**不再简单叠加或换倍率重试Lost落点充能**。
  候选 `lost-charge-{current,full}-{11001,12001,9001,7001}` 保留。

- **保留为零行为差异的盖亚计划种族收益口径**。`scoreGaiaProject` 现复用 `factionMineTriggerValue`，
  覆盖Gleens +2VP、Space Giants +1VP、Geodens PI新类型 +3k、Darkanians PI新扇区 +2c+1k；
  普通盖亚计划沿用0.3、立即盖亚计划沿用0.5的既有兑现倍率，不加固定权重。四族两种入口的定向回归均通过，
  268项eval测试、全仓typecheck与61文件884测试通过。四组各20去重种子 `gaia-faction-full-{11001,12001,9001,7001}`
  的VP、联邦、R3科技/高级、船、研究 **全部零差异**，160局镜像一致；仅作口径补全，不改变89.415625基线，
  不宣称强度提升。圣器/ Gleens专属联邦及art-proto/asteroid计数复核也未发现新缺口。

- **已撤回：第六轮探索启用真实船上行动净差**。候选在R6把 `explore.actionUnlockMult` 视为1，补足探索后当轮可执行
  行动的价值；定向实例证明fedlf3免费矿可覆盖登船费，但四组各20去重种子VP差为 **−0.0625/+0.15/−0.225/−0.1875**，
  合计 **−0.325**，联邦不变、R3科技不变，仅船数+0.175、研究+0.0375，不能为增加末轮探索而接受VP退化。
  实现与新增测试已精确撤回，恢复268项eval测试；全仓typecheck与61文件884测试通过，11001/12001两种子
  撤回smoke六项零差异，`git diff --check`通过。保持 `explore.actionUnlockMult=0` 和89.415625基线，
  不把末轮场景的理论可行性当作强度证据。候选 `r6-explore-{current,full}-{11001,12001,9001,7001}` 保留。

- LLM 决策链已实现但需 ANTHROPIC_API_KEY 才启用（预筛仍走 v1 scoreAction）。
- Solo Automa 未实现（项目不做单人）。
- AI 优化 goal（进行中）：4p LF 随机种族均分达到BGA人类平均167.926（当前80去重种子89.415625）；联邦数朝 3–4 推进；高级片/圣器
  前置条件兑现；LF 前期上飞船与登船 −5VP 的节奏优化。
- BGA 拉取（进行中）：日志段收尾 → 恢复 500 玩家枚举 → 跑统计报告。
