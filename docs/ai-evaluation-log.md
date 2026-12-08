# AI 估价与实验记录

本文保存 AI 框架、实验方法、已采纳修改、负结果与未完成候选的完整记录。后续新的实验假设、
种子范围、配对结果、测试与撤回结论统一追加到本文，不再写入 `AGENTS.md` 的逐条历史。
当前生产行为与长期约束以根目录 `AGENTS.md` 为准；本文中的历史数字只代表当时代码与种子集。

## 旧基线（整理时）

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
  首叛乱号 R1.74、R1 率 46.3%、R3 前率 65.6%，R3 末人工智能轨 0.79（285 席逐轮复核，校正旧值 2.26）；前三轮 3Q 科技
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
  标准槽 terra/nav/int/gaia/eco/sci/free1–3（与引擎存储序不同）；本次历史实验把船载科技 40 和 41 对调，文末的原始通知复核已更正，
  船 15/16/17/18=eclipse/tfmars/rebellion/twilight。`whichResearch` 与面板数组同序，直接快照差分实证
  2=nav、3=int（nav L1 也给1Q，不能只凭奖励判轨道）；42=[ORE1][KNOWLEDGE3]，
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
  早期 `bga-power-choice.ts` 的 14 个配对样例使用了错误的公共格编号与占用下标，原结论已撤回。按原始奖励通知重做的结果见下文「四魔力换矿或换钱」。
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

## 2026-11-30　末轮按真实终分比较支付方案

四人 LF 的 78 桌 BGA 记录里，312 个座位都做过免费兑换。3,544 条 `notifyConvert` 中有 1,247 条在前三轮。
通知可以合并多次兑换。单魔换 1 钱共 1,109 条，双魔换 2 钱 343 条，3 魔换矿 282 条，Q 换矿 247 条。
旧版 80 个种子共 320 个座位，没有选择过普通的单魔换钱、3 魔换矿或 Q 换矿。
收益频率提示应检查支付链，不能直接作为行动分。旧剪枝会丢弃单步净值为负的兑换，末轮非 Pass 候选又带有
发展潜力，最后一人 Pass 后却只剩终分，两个候选原本使用不同尺度。

生产第六轮复用引擎的推进片与高级板 Pass 收益、终局板并列排名、研究与剩余资源结算。
在这个基准上，按 0.7 折算当前可支付的普通联邦得分、一次研究和已解锁的两处 2Q 飞船计分格。
计入已用槽位、库存和 Ivits 卫星的 QIC 竞争。联邦牌附带奖励、后续对手抢位等仍是估价误差来源。
在既有各类候选数上限内，另为缺资源的建矿、升级、研究和公共行动报价。首步至主行动的每一步都要真的付得起。
静态行动分在末轮的辅助倍率为 0.2，Pass 的辅助分为 0。通用 topK、MCTS 和 selfsearch 维持原配置。

| 四人 LF 样本 | 旧版 VP | 新版 VP | 每座位配对差 | 开局桌均分上升 |
| --- | ---: | ---: | ---: | ---: |
| 7001–7020 | 91.2500 | 97.0250 | +5.7750 | 20/20 |
| 9001–9020 | 91.6250 | 97.8375 | +6.2125 | 19/20 |
| 11001–11020 | 88.4875 | 95.9250 | +7.4375 | 20/20 |
| 12001–12020 | 86.3000 | 92.8375 | +6.5375 | 17/20 |
| 新开局 23001–23020 | 89.3000 | 93.8000 | +4.5000 | 17/20 |

四组旧池合计 **89.415625 → 95.90625 VP**，每座普通联邦 **1.421875 → 1.465625**。
平均研究级数 +0.36875，探索船数 −0.1000。每座 R3 科技 2.13125、高级 0.021875 均持平。
新开局普通联邦为 1.4625 → 1.4375。每种子先按座位配对再聚合，80 个种子 VP 配对差标准误 0.4734，
20 个新种子为 0.9698。7001 组 20 个镜像的逐座位分数与画像一致。镜像没有计入样本量。
数据目录为 `gaia-faction-full-*`、`pre-cashout-holdout-23001` 与 `cashout-release-*`。

固定对手验证另外使用 24001–24012。每个开局两新两旧，各跑两局，新旧互换相同种族与座位。
新版在 48 个对应座位上均分 96.1042，旧版 88.4583，差 **+7.6458 VP**，12 个开局中 11 个为正。
这是混合桌结果，与全新或全旧的四座自对弈独立列示。

支付的消融及撤回项如下。

- 只在第六轮换用现金结算和支付，忽略尚可兑现的行动，80 种子 +2.875 VP，普通联邦 −0.09375。
  加上真实联邦、研究与船格以后，恢复了大部分被提前花掉的资源出口。
- 把建矿、升级与研究支付开放到每轮 Pass 前，两个四种子小批 −5.1875 / +8.8125，独立 7001–7020 为 −0.2625。
  每轮都对公共行动报价，9001–9020 在 R3 多拿 0.3375 科技，终分却 −0.0125。没有启用全局支付。
- 另花矿造卫星补联邦的两组四种子分别 −2.3125 / +0.1875。利用下轮充能在 Pass 前先兑换的两组为 −2.1875 /
  +0.6875。均以相应无该项的策略配对，已移除，没有用频率差覆盖终分结果。

### 第五轮的收入与换片

第五轮仍有一次收入。对下一行动的结果，先结清当前推进片与高级板可得的 Pass 分，再对最后一轮按收入、库存上限、
充能与开启的船格估一次终分。已经 Pass 的座位沿用实际选片，未 Pass 的座位从眼前供应估计下一片。
预测不模拟对手，未来可能被抢的推进片、船格及终局排名仍有不确定性。

| 四人 LF 开局 | 只改第六轮 | 改第五、六轮 | 相对原版 VP 差 |
| --- | ---: | ---: | ---: |
| 7001–7020 | 97.0250 | 101.3500 | +10.1000 |
| 9001–9020 | 97.8375 | 101.2625 | +9.6375 |
| 11001–11020 | 95.9250 | 98.5375 | +10.0500 |
| 12001–12020 | 92.8375 | 96.0250 | +9.7250 |

四组合计 320 个座位 **89.415625 → 99.29375 VP**，有 76/80 个开局的桌均分提高。普通联邦从
1.421875 到 1.453125，研究总级数从 11.171875 到 11.64375，船数从 2.228125 到 1.96875。
第五轮在 23001–23020 上比只改第六轮额外 +3.775 VP。第五、六轮策略定下后，另一组
27001–27020 为 **87.5625 → 97.6000**，18/20 个开局桌均分上升。另用 26001–26012 两新两旧换座，
每座位均分 **88.1042 → 100.6042**，所有 12 个开局的配对差为正。各项为独立的比较口径。
固定基线和新版整局记录在 `closing-release-{7001,9001,11001,12001,27001}` 与 `pre-closing-holdout-27001`。
用同一 checkout 将 `GAIA_TUNE_EVAL='{"leaf":{"endgameActionWeight":null}}'` 注入四座可复现原策略，
只保留末轮则设 `endgameFromRound` 为 6。纯估价的通用剪枝预算维持原值。

尝试在第四轮重复预测两次收入、两次 Pass 及船格得分。两个四种子小批相对新第五轮方案为
−0.875 / +4.125，独立 9001–9020 为 −1.175，普通联邦 −0.075。未采用。

第五、六轮的联邦估价只需要能支付的最低卫星数与可拿的标记。一个决策内按完整几何信息缓存最低卫星，
每次重新检查魔豆、QIC 与标记供应。规则引擎在子集极小性检查间复用路径，格点索引保留多源 BFS 顺序；
每次批量建矿查询只取一次己方射程起点。对拍 `lf-fixture-1.json` 的 141 步联邦枚举没有差异。
27001 组 20 个自对弈镜像逐座位终分与画像一致。62 个测试文件共 890 项通过，全仓 typecheck 通过。
最终代码重跑 7001、7002 两个开局，逐行动核对。关闭新估价的 807 次选择与旧基线完全一致，开启后的
793 次选择与新版基准记录完全一致，两组的终分、座位画像和步数也分别相同。

在同一机器上用独立种子 25001–25006 串行跑四人 LF 整局，记录进程 CPU 时间（含枚举、决策与执行，不含进程启动）。
原始 `77093b0` 平均 12.28 CPU 秒/局，当前 5.56 CPU 秒/局。各局数值分别为原版
7.22、14.07、10.91、12.16、17.12、12.21 秒，新版 3.6、7.5、4.8、5.9、5.9、5.7 秒。
六个种子属于小样本，无法据此外推最慢一局的延迟。

两种早期资金预算实验均未进入生产。按实际可建矿点，在共享的矿、钱、知识、QIC 和魔力里分配
建矿、升级、研究和两处船格的预算，直接替换 R1–R4 决策后，两个四种子小批相对第五、六轮版
−0.125 / +2.0625 VP，终局船数分别只剩 0.25 / 0。只替换旧叶值的库存与收入项，保留原有地图、
船和科技估值，小批 +2.0625 / +1.875，但独立 7001 与 9001 组各 20 个种子为 −2.45 / −3.35。
第五、六轮把拿片和免费矿的 pending 在估价时再按两项候选结清，小批 0 / −1.1875，未扩大搜索。

复核 BGA 兑换与紧随的开支。R1–R4 有 1,838 条兑换通知，其中 1,155 条能在最多两个 BGA move 内匹配同一座位的下一主行动或 Pass。
单魔换钱后有 59 次建矿、48 次升 TS、27 次升 Lab，也有 92 次 Pass。相邻事件不能单独证明该行动必须先兑换。
仅在早期本要 Pass 时考虑用现成 III 区魔力或 Q 换矿支付，把立即支出和新收入放到同一次下轮收入后比较，
小批 +0.875 / +9.4375，扩到独立 7001 和 9001 组分别 −2.8875 / −2.0875，仍未采纳。

让第五、六轮的充能响应也按预测终分决策，四组各 20 局相对保留的版本分别
+0.7875 / +0.825 / +0.1125 / +0.3875（7001、9001、11001、12001），
在 27001–27020 为 −0.6，维持既有响应逻辑。基础游戏四人和两人、LF 两人分别另外跑了
28001–28008，原版到新版的配对差为 +9.375 / +11.4375 / +12.625 VP，只作变体冒烟检查。

### 从同开局的整局结果估计前期选择

人类三联邦玩家的普通两矿平均相距约 6.3–7.9 格，起始距离本身不能区分同一张图上的落点。
在 31001–31192 的 192 个四人 LF 开局中，固定地图、种族、座位和后续策略，只把一位普通母星种族的
第一或第二起始矿替换为另一个随机合法落点。用前 128 对终分差，拟合附近可建设星球的费用、两座矿的射程覆盖、
与对手及飞船的距离等落点特征。对留出的 64 对，模型建议在 32 对中换点，平均每对本人 +0.797 VP、
全桌均分 −0.293 VP、本人普通联邦 −0.016。训练标签是同一初始局面的座位终分差。

让四个 AI 全部用该模型选择普通族的前两个矿，7001、9001、11001、12001 四组各 20 个开局，
相对 99.29375 版本的 VP 差依次为 +3.25、+0.125、−3.0、+1.7875；普通联邦差为
+0.10、−0.05、−0.05、+0.025。27001 组 −1.2375，另取 33001–33020 为 +2.9，
34001–34012 新旧两两同桌换座为 +0.75 VP。开局间波动大，保留生产起始矿策略。
原始配对及模型在 `bench/out/setup-outcome-training-31001`。另核对固定基准的物理选族约束：
80 局中有 35 局抽到同一双面探索板两面的种族，这组当前均分为 100.843，其余 45 局均分为 98.089。
后续对照继续沿用同一套 80 个配置，避免因更换种族池造成表观涨分。

固定已有 AI 的 Pass 时机，只在 setup 及 R1–R4 选择下一张推进片时，按下一次实际收入（资源上限、
魔力碗变化）、一次特殊行动与按现有建筑的 Pass 分比较。11001、12001 各四局分别
+0.625、+4.75 VP，7001、9001 各 20 局则为 −1.6875、−3.2875，普通联邦 −0.05、−0.1875。
这组结果没有支持独立替换推进片排序。原始结果在 `booster-single-{pilot,valid}`。

相同开支的标准科技片另做 35001–35256 配对。目标轮次从 R1 到 R4 轮换，固定玩家、行动种类、
建筑与落点、研究轨、翻面和失落星球载荷，只替换合法标准片及其来源。256 个开局中有
207 个得到完整配对。157 对拟合科技片对库存、收入、专属能力的边际收益，未来终分标签取实盘差，
已入账 VP 的系数固定为 1。留出的 50 对中建议换片 18 次，全部 50 对平均本人 −2.14 VP。
用模型替换同载荷选片时，7001、9001 各 20 局平均分别 −5.55、−6.9375。未启用。

同样尝试在既定充能主行动前先用 1 魔换 1 钱，仅当执行原主行动后的全局面除信用点变多以外
与原局面逐字段相等才兑换。R1–R4 两组各 20 局 −0.0875、−0.8625。仅 R5–R6 时，四组
各 20 局为 +0.3375、+0.15、+0.1875、+0.0125，27001 组 −0.125。多出的信用会影响后续
估价选择，不能由单步资源占优直接推断整局涨分。未启用。

末轮用矿补魔豆后买圣器，并给 Twilight 的剩余圣器估出分。只加支付时，7001、9001 组
+1.625、−0.1125；支付和预估同时开启时 11001、12001、27001 组 +1.2、+0.975、−1.1。
提前估算圣器还会改变与同一批魔豆竞争的联邦机会，未启用。前四轮最后一个 Pass 者停在结算收入前比较叶值，
四个五种子小批分别 −2.0、+1.75、−1.0、−0.65。所有早期主行动都比较下轮个人收入后的局面，
同四批 −1.35、−1.35、−3.5、+3.75。两种对齐收入时点的候选均未纳入生产。

### 已采用的第六轮研究估价

将现有知识在六条轨道连续可买的等级间分配。科学五级支付后按库存上限退款，可以继续买其他轨道。
五级检查已占顶、绿票、巴尔塔克导航限制和失落星球补程费用。推进所得 QIC 进入同一份预算，
依次比较补程、计分船格及伊维茨联邦卫星。格伦星人建 Q 学院前所得 QIC 转矿。研究过程中普通资源
仍按每三单位一分近似。对手位置维持当前状态，船格和顶级可能被抢。推断时只计算每条轨可买的等级组合。
第五轮的预测仍保留一次研究机会。

| 四人 LF 开局 | 上版 VP | 新版 VP | 每座差值 |
| --- | ---: | ---: | ---: |
| 7001–7020 | 101.3500 | 101.9125 | +0.5625 |
| 9001–9020 | 101.2625 | 102.0125 | +0.7500 |
| 11001–11020 | 98.5375 | 98.8125 | +0.2750 |
| 12001–12020 | 96.0250 | 96.0500 | +0.0250 |
| 27001–27020 | 97.6000 | 98.0875 | +0.4875 |
| 36001–36040 | 94.4250 | 95.05625 | +0.63125 |
| 38001–38030 | 96.5750 | 97.45833 | +0.88333 |

固定 80 局的 320 个座位 **99.29375 → 99.696875**，每座配对差 +0.403125，按桌分组的差值标准误
0.1910。相对最初 89.415625，上升 10.28125，77/80 桌上升。每座普通联邦 1.453125 → 1.459375，
研究总级数 11.64375 → 11.896875，探索船数 1.96875 → 1.978125，高级片 0.496875 → 0.4875。
R3 科技片 2.13125、高级片 0.021875 均持平。额外的 36001、38001 两组共 70 个种子，合计
每座 +0.73929，按桌分组的标准误 0.2521。39001–39020 两新两旧对坐并换座，同座对照
101.7375 → 102.2375。若将同样的研究预算提前到第五轮，固定 80 局 +0.66875，但另取 36001–36040
为 −0.0125；未提前启用。原始记录在 `research-budget-final-*` 及 `closing-research-r6-blind`。

25001–25006 六个种子在同一机器上串行运行，整局进程 CPU 时间上版 5.90 秒、新版 5.27 秒，
两者均值只作速度冒烟。全仓类型检查、62 个测试文件的 894 项测试及 `git diff --check` 通过。

另外读取 BGA 78 桌每轮 `notifyGaiaDone` 的四份完整玩家面板，与 80 个 AI 开局每轮收入、
盖亚阶段完成后的首个普通决策前快照并列。每轮分别有 312 和 320 个座位，种族和地图未逐桌配对。
第四轮开始时，人类 / AI 的矿在版图上为 5.04 / 3.18，PI 与学院合计 1.03 / 0.50，科技片
3.35 / 2.13，研究总级数 7.51 / 5.60；信用点库存 9.39 / 15.21，矿石 7.09 / 5.55，
QIC 0.83 / 0.59。第六轮开头科技片 5.92 / 3.73，研究级数 13.78 / 9.77。库存不是行动的边际价格，
这组快照用于定位差距出现的轮次。诊断在 `research-release-round-snapshots`。

## 2026-11-30　前三轮建设费用与末轮联邦支付

### 前三轮的钱花在哪里

从上述 78 个四人 LF 人类桌提取建矿、升级、资源兑换、盖亚计划和公共行动通知。
同前 80 个 AI 种子按真实行动前后资源差和新矿落点统计。人类是通知中的直接付款，
AI 是行动的净支出，随行动发放的奖励会抵消部分费用。地图和种族组成未逐桌匹配。

| 前三轮 | BGA 人类（312 座位） | 上版 AI（320 座位） |
| --- | ---: | ---: |
| 各轮建矿次数 | 682 / 578 / 684 | 502 / 327 / 425 |
| 单次达到 4 矿石的次数 | 1 / 2 / 11 | 42 / 20 / 32 |
| 各轮达到 2 QIC 的建矿次数 | 16 / 4 / 10 | 66 / 27 / 20 |
| 盖亚星球 / 小行星建矿 | 590 / 338 | 261 / 202 |
| 飞船折价升 TS / Lab | 162 / 153 | 48 / 23 |

BGA 的建矿通知包含 11 次 Lost Planet。AI 的 94 次高矿耗建矿中有 57 次行动后库存至多剩 1 矿石。
AI 第一至第三轮 Pass 时平均剩余矿石 0.62 / 0.78 / 0.77，信用点 5.13 / 6.69 / 8.43。
人类有 320 条盖亚计划通知。按同一玩家相邻事件核对，其中 117 条由 38 号即时盖亚船格发起，
55 条由 15 号推进片行动发起。AI 有 15 次普通计划，1 次即时盖亚船格，0 次该推进片行动。
诊断产物在 `early-build-ledger`。另核对开局地形以区分费用与地图组成。78 张 BGA 地图和 80 张
AI 地图都有 224 格，平均盖亚星球 6.99 / 7.00，小行星 10.01 / 10.04。以每个普通颜色星球为起点，
到最近另一颗同色、盖亚或小行星的平均六角距离为 2.07 / 2.09。此指标按未占用的开局版图计算，
没有纳入玩家落点、竞争和研究射程。原始统计在 `early-map-costs`。

在 7001、9001 两组各 20 个种子上，相对 99.696875 版做了以下干预，均留在实验目录。

- 建筑计划按实有 TS / Lab 和种族升级链预留下一个中间建筑，均分 −0.7125 / −1.6375。
- 固定 AI 已选升级的坐标、建筑、科技片及轨道，能用飞船折价时改走船格。允许保有至少四枚普通魔豆时烧脑补足 3 魔力。均分 +0.6000 / −0.7250。
- R1–R4 做其他主行动以后仍可 Pass，把仍可拿的次选推进片、Pass 得分及对应叶值差从当前 Pass 的优势中扣除。均分 −2.8625 / −1.5500。
- 将矿点扩张后其他两处最低成本落点所省的补程 QIC 计入本次落点估价，均分 −0.3500 / −3.6000。最早一次原型调用地图距离函数时漏传地图，已剔除那次结果。改用真实距离后全组未记录评分异常。
- 仅在已经决定普通建矿、支出至少 4 矿或 2 QIC 时改选同类更便宜、即时 VP 不少的目标，两个种子组均分 0.0000 / −0.3125。

另用 78 张人类桌的 1,248 份 R2–R5 轮首座位快照，以同桌剩余得分差作为预测目标，62 桌拟合、
16 桌留出。按相邻轮合并样本，留出 RMSE 为 35.39 / 33.40 / 28.83 / 26.87 VP，零差值基准为
42.31 / 41.25 / 38.18 / 36.25。保留既有 Pass 和免费行动决定，改用这个模型比较发展行动后，
两个完整 20 局组分别 −12.6000 / −14.3625。人类轮首库存、建筑数与剩余得分的关联，不能直接解释
为 AI 单步行动改变这些项目的边际收益。未采用模型。

同一开局只替换一次 R1–R4 的普通付费研究轨，两个分支都由上版 AI 打完。41001–41384 共 384 个种子，
其中 363 对具有同状态、同座位、均合法的两个选择。仅用整局配对分差拟合，保留已得 VP 面值和
库存、收入、射程、盖亚机、轨位等特征。242 对训练样本上推荐换轨 94 次，全部样本平均本人 +1.736 VP。
121 对留出样本中推荐 47 次，全部样本平均本人 −0.843 VP、全桌每人 −0.374 VP。未部署此排序。
完整配对在 `early-track-pairs-41001`。

### 已采用的末轮联邦支付

第六轮地图已有足够建筑电力时，复用本次决策的路径缓存，计算最少卫星与当前供应。
缺普通卫星时按需筹矿，逐枚以矿换魔豆。伊维茨直接筹集 QIC。用换完后的真实资源重新枚举联邦，
再比较结算后的分数与原行动。若筹资过程烧掉了必要的魔豆，剩余的合法形状与资源会据实决定能否成联。
正式引擎的合法性、卫星成本及完整回放口径维持原规则。

| 4 人 LF 开局 | 上版每座 VP | 新版每座 VP | 配对差 |
| --- | ---: | ---: | ---: |
| 7001–7020 | 101.9125 | 102.7750 | +0.8625 |
| 9001–9020 | 102.0125 | 102.5750 | +0.5625 |
| 11001–11020 | 98.8125 | 99.4500 | +0.6375 |
| 12001–12020 | 96.0500 | 96.3250 | +0.2750 |
| 27001–27020 | 98.0875 | 99.3125 | +1.2250 |
| 36001–36040 | 95.05625 | 95.40625 | +0.3500 |
| 38001–38030 | 97.45833 | 97.90833 | +0.4500 |

固定 80 局，99.696875 → **100.28125 VP**，普通联邦 1.459375 → **1.54375**，按桌计算配对分差
的标准误 0.2323。研究总级数 11.896875 → 11.80625，高级板 0.4875 持平。前三轮科技片 2.13125 持平。
额外 90 个去重种子，96.53056 → 97.10833（+0.57778，按桌标准误 0.2501），普通联邦
1.375 → 1.46389。27001 组镜像也逐座核对分数及画像。42001–42020 新旧版本各占两席并对调，
同座旧 / 新 96.70 / 98.40 VP，配对 +1.70，20 个种子标准误 0.846。混桌的旧版使用相同研究预算。
正式入口数据在 `satellite-release-*`，混桌在 `satellite-duel-final-42001`。

同样的完整支付若提前到第五轮，四个固定 20 局组相对上版 +0.4875 / −2.6125 / +0.3375 / −0.4750。
另一候选把未来联邦标记的绿面、知识、QIC 与当前研究预算合并：固定四组 +0.3750 / −0.0125 /
+0.0500 / −0.0375，27001 组 −0.0500。两项均未采用。

### 失落星球落点估价耗时

用 V8 采样定位到同一个导航五级落点被研究、升级拿板、同板翻票和筹资载荷重复估价。
每个估价上下文现在只计算一次落点补程费用与该格分数。评估终局项目时只复制改变的格子和玩家，
同一筹资局面共用估价上下文与合法落点表。候选、排序和比较公式均沿用既有口径。

慢局 41341 的独立整局进程 CPU 从 166.63 秒降到 12.90 秒。只改落点评分时为 42.36 秒，加上
筹资上下文复用后为 12.90 秒。这是一局导航五级候选异常多的例子。另用 7 个开局把两个版本放到
同一真实决策上逐次比对，2,498 次行动体全部相同，含 41341 的 327 步。正式 bench 的 170 个
不同种子和 20 个镜像共 190 局、70,863 条决策记录，逐座位的 VP、发展画像，以及每步的座位、
合法行动数、选择说明和排名均相同。数据在 `satellite-speed-lost-sites`、`satellite-cache-lockstep`
和 `satellite-fast-release-*`。末轮多颗卫星及伊维茨补 QIC 的定向回归覆盖 agent 的正常入口。

全仓类型检查、62 个测试文件的 896 项测试，以及 `git diff --check` 均通过。

## 2026-11-30　校正 BGA 组件编号与四座同局面接管

`tools/bga/component-ids.ts` 按 78 桌原始事件解码。BGA 基础 3–7 号分别为 tech4、tech7、tech3、tech5、tech6。
3 号有 231 次入手后、升轨前给 7 VP；单持 4 号且不持 3/5 号的盖亚建矿 211 次都拿到科技的 3 VP。
5 号在不享受降低联邦门槛的阵营实盘中使普通电力合计 6 的 PI/学院形状可成联。
6 号的矿与充能、7 号的钱与知识可以从同桌收入复验。

高级片也需逐张解码。10/11/12 对应取得 Q+5 钱、3 矿、3 知识的行动，明确记录的兑现分别有 75/42/39 次
（含 Gleens 将 Q 换矿）。17 号 28 次均按每枚联邦标记给 5 VP，22 号仅持该高级板的研究加 2 VP 有 205 次。
圣器 1/2 是小行星/原行星，13 号是每轮 1 矿 1 知。持 1 号且只持 33 号 Pass 计分高级板的两例分别有
3/5 个地图小行星，Pass 实收 8/12 VP；持 2 号的对应座位有 3 个地图小行星，实收 6 VP。
14–16 号金框联邦标记中，分别有 32/36/35 次实收 4VP+2矿+1Q、8VP+8钱、4VP+4知。
回合计分从通知核对，1 号是地改，2 号是研究，5/6 号升贸易站分别 3/4 分，7/8 号盖亚建矿分别 3/4 分。
历史 BGA 科技偏好、单座打分和原始同开局接管若使用了旧编号，不能与校正后的测量直接合并。
独立随机种子的引擎自弈没有使用这套编号。

`reference/harness/bga-round-handoff.ts` 在 `notifyGaiaDone` 恢复四份实际资源、分数、研究、公共板、飞船、
联邦标记来源、卫星、附加矿与 Lost Planet。每座六类建筑均与剩余供应核对。完整地图落后于联邦事件时补记卫星与联邦成员。
Tinkeroids/Moweyds 三步地形取本人 `terraBoard`，前者的当前和剩余板取 `activeTinkerTokenId/remainingTinkerTokens`，
后者按 `hasRing` 校验已放数量，并按实际船上座位还原起始穿梭机。
地改到顶所得标记按领取事件时持有标记的序号定位，78 次领取事件后最后一枚均与开局地改轨供应一致。
收入另在实际发收入的玩家面板核对，R2–R6 全部 1,560 份面板的钱、矿、知识、QIC、VP 与通知相等
（7,800 个分项）。若误用收入之后的轮首面板，Itars 可在盖亚阶段再拿科技、改变未来收入；
Gleens 建 Q 学院前实际领取的 QIC 变成矿。未实证的内部行动序列未当作等价回放。

78 桌普通四人 LF 在六个轮首各跑一次完整接管，每轮均为相同的 312 个座位。表中 AI 终分扣除该座位真实的终局竞价
（平均 1.093 VP）；人类实盘终分为 167.926 VP。每次都从该轮已有资源和分数出发，由上版生产 AI 操作全部四座至终局。

| AI 开始接管的轮次 | R1 | R2 | R3 | R4 | R5 | R6 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| AI 终分 | 104.731 | 113.317 | 125.856 | 137.167 | 152.224 | 161.224 |
| 与同桌人类终分之差 | −63.195 | −54.609 | −42.070 | −30.760 | −15.702 | −6.702 |

另让上述全部 78 桌只打一轮，等下轮收入、盖亚阶段及所有待决效果结清，再与人类轮首面板比较。
R1 后人类每座比 AI 多 0.44 张基础科技、0.19 艘船、0.25 个星球类型，信用收入少 2.98。
R2/3/4 的 AI 各比人类多组 0.21/0.18/0.14 个普通联邦，同时多花 1.36/1.37/1.28 颗卫星。这些差异可以定位决策，不能把更晚轮首的接管成绩当作从开局自弈的均分。

样本清单可用 `npx vite-node reference/harness/bga-handoff-cohort.ts > reference/bga-cache/lf-four-player-cohort.txt` 从已跟踪的桌信息与本地真实回放重新生成，所得 78 个 ID 与实验清单一致。
数据目录为 `bench/out/human-round-handoff-{first-full,play-v2,mt-v2}` （全程），
`human-round-handoff-one-final` （单轮）。此前 63 桌的单轮数据已由补齐全部种族与轮首待决的新结果替代；
早期 `play-v1` 使用旧编号，已中止并剔除。

### 前四轮组联邦前的建设顺序

当 LF 估价原本选中要花卫星的普通联邦时，从本回合已经付得起、按既有候选数保留的建矿和升级中，
分别结算一次。仅当建设后仍可取得原选标记、卫星比原计划严格减少，才从这些建设中按现有估价选一个。
下一次真实决策重新检查公共供应、对手行动及版图；没有锁定下一步要提交的联邦。
没有新增通用搜索层或提高 topK。基础变体和末两轮继续使用各自已有估价。

| 四人 LF 全 AI 自弈 | 独立种子数 | 新版均分 | 对上版 VP | 普通联邦变化/座 |
| --- | ---: | ---: | ---: | ---: |
| 固定 7001/9001/11001/12001 | 80 | 100.565625 | +0.284375 | +0.015625 |
| 27001/36001/38001 | 90 | 97.313889 | +0.205556 | +0.011111 |
| 63001 | 30 | 98.708333 | +0.533333 | −0.016667 |
| 67101 | 100 | 97.905000 | −0.045000 | +0.005000 |

80 个固定种子分组分别 +1.225、−1.325、+0.500、+0.7375 VP。200 个种子共 86 次提前建设，
按整桌平均分比较为 39 胜、28 负、133 平；配对均值 +0.28625 VP，按桌标准误约 0.259 VP。另取 67101–67200，100 局均值 −0.045 VP。四批合计 300 个不同种子
平均 +0.175833 VP，按桌标准误约 0.188 VP，增益方向仍有抽样不确定性。
120 个种子在两局中互换新旧 AI 座位，按相同种子与座位比较，新版本人平均 +0.527083 VP
（27001 的 20 局 −0.600，63001 的 20 局 +0.325，65001 的 80 局 +0.859375）。
78 个人类局面各自从 R1/R2/R3/R4 接管到终局，比较同一座位、新旧 AI 均托管全桌，分别
+0.092949 / +1.272436 / −0.067308 / +0.320513 VP。R5/R6 接管时不会进入此分支。各轮共用同桌。
当前生产 AI 从 R4 接管为 137.487 VP，人类实际打完 R4、再让相同 AI 从 R5 接管为 152.224 VP。
按桌配对，后者 75 桌上升、2 桌下降、1 桌持平，平均多 14.737 VP。对照旧版时，人类在 R4 结束时按当下版图可结算的总分（含 Pass、排名、研究与资源）还低 0.167 VP，
与随后两轮兑现出的差距方向相反。

只考虑“成联后原本会选的下一次建设”，20 个种子一次也没改动；只看少于当前所有同标记方案的最低卫星，
110 个种子的终分与采用版逐座一致。若最后的标记可能被当前就能成联的对手拿走而禁止调整，
110 个种子有两局改变，全桌总分另少 15。以上对照未启用。
另在隔离副本把 II/III 区充能价值与可回流的魔豆本金分开计算，四个五种子组 −0.45 / −2.25 /
−4.85 / +4.20 VP。真实人类与 AI 留豆差距不足以支持整体重写魔力库存估价。

7001–7020 的上版固定行动轨迹上，修正 Firaks 后的 7,656 次决策中有 72 次进入计算，11 次能提前建设。
原估价总计 161.46 秒，新增计算累计 0.338 秒，约为原决策耗时的 0.21%；
另一次规则修正前测量为 0.20%。这是同一轨迹上的增量，
不含选择不同后产生的整局步数变化。试验与复核产物为 `fed-reorder-{builds-pilot,builds-validate,new-candidate,mixed,mixed-extra,timing}`、
`fed-build-native-*`、`human-round-handoff-reorder`。

### Firaks 用完贸易站后的降级

新种子 67185 在两种 AI 配置下均于换轮收入阶段报错。按行动逐条检查建筑供应，首个错误发生在 R5：
Firaks 尚有实验室，但四座贸易站均在地图上，仍可选 `firaks-down`，导致贸易站供应变为 −1。
参考引擎 `available/actions.ts` 的 `possibleSpecialActions` 同时检查地图上的实验室和版图上的贸易站。
本引擎的共用可用性判定现检查贸易站供应，合法枚举与快速执行都遵守这一条件。定向回归还验证
贸易站归还后恢复此行动。该种子从 setup 重打，两种 AI 均以 78/123/105/99 VP 完局。

修正规则后用新旧 AI 复核含 Firaks 的配对样本。固定组 7007 在两版本中均从 159/106/103/73
变为 162/98/108/73，总分和此种子的配对差均不变。20 个人类桌有 Firaks，对这批桌在两版会作不同决策的各轮及 R5/R6 共复跑 200 次。
其中 918060013 从 R5 接管的终分变化已计入上表。另对本地服务器保存的行动记录只读检查，没有历史 `firaks-down` 行动。
新生产标准跑批目录为 `bench/out/fed-build-release-{7001,9001,11001,12001,27001,36001,38001}`。

### 第四轮行动的终局反事实

从同一批 78 个四人 LF 人类桌的实际 R4 轮首出发，分别保存人类实打和当时生产 AI 实打后的 R5 轮首，再让同一版 AI 打完后两轮。两条路径共 624 个座位的终分逐一复现上节接管结果。按每座计算，人类留下的局面在续局中多组 0.48 个普通联邦，联邦行动多得 4.32 VP，终局研究多得 2.04 VP，Pass 多得 1.67 VP。R5 初人类有 33.7% 的座位能立刻组成普通联邦，AI 为 2.6%。不计卫星预算、只检查版图与片供应时，两者分别为 58.3% 与 35.6%。

按同桌同座位匹配，180 对在 R5 轮首的普通联邦数相同。即使只看这一组，人类局面当下可组联邦的比例仍为 17.2%，AI 为 0.6%。排除既有联邦和相邻禁入格后，可用于下个联邦的建筑电力分别为 6.67 和 5.63，最终人类局面高 14.43 VP/座。这一分组同时包含落点、支付、收入和对手行动的差异。

保持 R5 版图、建筑和研究不动，互换同一桌四个座位的某一部分状态，再用同一 AI 各自打完。下表两列各自与该路径未互换时比较，78 桌均成功完局。这是对既有局面的干预，不能用各行相加解释人类的选点收益。

| R5 互换项 | AI 局面用人类的该项，VP/座 | 人类局面用 AI 的该项，VP/座 |
| --- | ---: | ---: |
| 矿、钱、知识、QIC | −1.952 | +1.679 |
| 魔力各区与脑石 | +1.125 | −1.837 |
| 上述库存和魔力一起换 | +0.221 | −0.465 |
| 先手和行动顺位 | +0.170 | −0.554 |

在每张人类桌 R4 各座位的前四次普通主行动中，用固定种子选择决策点。有 293 个位置存在其他行动类别的候选。从现有剪枝范围内另外三个类别的最佳行动中抽一个，与原行动分别打到终局。用行动后的收入、建筑、可用电力、库存与原估价之差拟合终分差。五折留出整桌，替代策略每个决策自座 +0.765 VP、全桌均分 +0.168。移到 35 个随机原生开局，每次普通主行动按同一模型重排，四人自弈 **−2.129 VP/座**，未采用。另测实际弃豆前预先兑换、要求原主行动结算后各区完全相同，35 种子 +0.007 VP。前四轮遇下轮联邦计分就延后已选中的联邦，35 种子 −0.157 VP。两项均未启用。实验产物在 `r4-transition-{pairs,ledger}-v1`、`r4-cross-action-{v1,pilot}`、`r4-discard-pilot` 与 `fed-round-order-pilot`。

### 盖亚计划的支付顺序与 Taklons 脑石

78 个普通四人 LF 人类桌有 609 条启动盖亚计划的通知。通知的 `power` 是支付后的四区库存。排除使用脑石的付款，再要求最近一次魔力快照与通知逐区非负、Gaia 增量等于三区减量且等于当时对应轨道价格，留下 290 条。207 条可以区分 I 区优先和 III 区优先，207 条都与 I→II→III 完全一致。BGA 的自动结算可能造成这一分布。参考引擎 `PlayerData.moveTokens` 也按此顺序支付。新局普通盖亚计划和射程特技触发的盖亚计划共用该结算。

基础规则书 Taklons 条目明确把脑石计为一枚盖亚计划或卫星标记，三点面值用于花费魔力。修复了原来按三枚启动盖亚计划、已进 Gaia 还能再付、最后弃置脑石又回 I 区，以及同轮重复用脑石探索的问题。联邦、圣器和估价共用可支付标记数。脑石已弃的 LF 探索沿用参考引擎 `exploration.deployExplorationShuttle` 的边界行为，照常结算一次移豆，有普通豆就入 Gaia，脑石保持已弃。新局、落库、复盘、分支和撤销均携带 `powerTokenRules`。导入或恢复没有此字段的记录时使用旧结算。只读核对本地库的全部 21 局。原先能恢复的 12 局共 396 条行动，去掉新增版本字段后终态逐局相同。另外 9 局在两个版本中都无法恢复。旧引擎逐步检查的首个失败点分别为 4 局行动座位不符、3 局兑换与 2 局烧脑不在当步合法集中。

| 四人 LF 全桌自弈 | 不同种子 | 新版 VP/座 | 普通联邦/座 | 对整套修改前 VP/座 | 仅 I 区优先相对 III 区优先 VP/座 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 7001/9001/11001/12001 固定池 | 80 | 100.678125 | 1.556250 | +0.112500 | −0.187500 |
| 27001/36001/38001 | 90 | 97.547222 | 1.491667 | +0.233333 | +0.475000 |
| 新种子 73101–73200 | 100 | 98.907500 | 1.547500 | 未跑旧规则 | +0.212500 |

同一脑石规则下只换盖亚计划扣豆顺序，270 个独立种子均值 +0.181481 VP，按桌标准误 0.127266，41 桌上升、22 桌下降、207 桌持平。整套规则修正与上一生产版在前 170 个种子上相差 +0.176471 VP，标准误 0.240334。采用默认扣豆顺序的依据还包括实物支付规则、BGA 实际结算与参考引擎，当前样本不足以证明有稳定的大幅自弈收益。修正后重跑 78 个 BGA 桌，净竞拍后的 R4、R5 接管各为 137.451923 与 152.070513 VP，人类打过 R4 的路径高 14.618590 VP，77 桌上升、1 桌下降。

另测只在已选普通盖亚计划时，从原有候选中比较同等即时 QIC 支付、下轮成矿时能付清的地点，按已有建矿估价选落点。270 种子 +0.018519 VP，整桌均分 10 胜、10 负。独立 100 种子 −0.0375 VP。另在 Taklons 已决定组联邦或检视圣器、必然弃掉最后一枚脑石时试用一矿先换普通豆，在上述三批折算全座位 +0.0500 / −0.0278 / +0.0525 VP。两项均未启用。

完整生产跑批使用 `bench/out/power-token-final-{7001,9001,11001,12001,27001,36001,38001}`。对照数据与按座位复核在 `brainstone-release-*`、`gaia-order-holdout`、`gaia-payment-stone-loss`、`gaia-payment-{human-handoff,stone-human}`、`gaia-reserved-location-*` 和 `preserve-brainstone-trial`。镜像不计入独立种子数。

### 人类轮首主行动与公共行动格

重新按探索通知中的船号统计 78 个四人 LF 桌。逐桌、逐船比较终局与开局占位人数之差，312 项全部相符。共发生 **841 次探索**，R1 到 R6 分别为 425、166、130、76、34、10 次，每座平均 2.70 次。莫维德人的初始穿梭机不计作一次行动。此前按公共行动编号 11 统计只得到 222 次，该编号表示魔力地改。同批实际检视圣器 276 次。

用轮首已有的殖民星球类型复算日蚀号的分数时，发现兰提达附加矿被历史快照还原程序计入了星球类型。规则书要求这类矿计入扇区，星球类型归原殖民者。修正影响 11 桌的 51 个轮首，其余 339 个局面逐字段相同。上节生产 AI 按修正后的 R4、R5 分别接管，扣除竞拍后为 136.955128 和 151.894231 VP。人类实打 R4 的路径仍有 77 桌提高终分，平均差为 14.939103 VP/座。原生引擎在实际建矿时已按此规则结算。

从同一批桌 R2–R6 的 390 个轮首分别复现先手玩家的选择。330 个位置的主行动及此前的烧豆、兑换能唯一匹配引擎合法行动。18 个位置 AI 首步与这条序列直接相同。在其余 312 个位置，强制这一段选择后，由同一生产 AI 为所有座位处理充能、后续选择并打到终局。下表按轮给出配对均值。一个桌可能贡献多轮，样本仅覆盖能唯一还原的轮首。

| 轮首 | 分歧局面 | 行动者终分差 | 全桌平均每座终分差 |
| --- | ---: | ---: | ---: |
| R2 | 59 | +6.661 | +1.161 |
| R3 | 65 | +2.138 | +1.000 |
| R4 | 65 | +1.277 | +0.350 |
| R5 | 65 | −0.692 | −0.777 |
| R6 | 58 | −3.086 | −0.358 |
| 合计 | 312 | +1.253 | +0.272 |

人类先拿 7 钱的 52 个分歧局面，行动者均值 +3.44 VP，其中 5 次按原策略走会在下一个己方主行动前被对手抢走。人类先用叛乱号 2 知换 2 钱 1 QIC 的 16 例均值 +6.19 VP。原生四人自弈中先抢公共资源、再沿原目标继续升级的候选在 80 和 90 局分别为 +0.216、−0.586 VP，总计 170 局 −0.209。只在对手矿多钱少、两步估价接近时先抢 7 钱，35 局终分全部相同。用叛乱号换到第三个 QIC 后预估一张真实可拿的科技板，35 局为 −0.007 VP。以上三项均未启用。

另在 R6 研究预算中允许一次日蚀号折价研究。270 个种子为 +0.0713 VP/座，两新两旧交换座位的另 140 个种子为 −0.1536（按种子标准误 0.1160）。只在对手无法立即支付该格费用时预留船格，自弈 +0.0472，另 80 个换座种子 −0.0344（标准误 0.0671）。两种预算均未启用。对照目录为 `human-first-{causal-v2,lantid-v3,opportunities-v3}`、`human-lantid-baselines-v3`、`contested-upgrade-*`、`contested-income-pilot`、`rebellion-purchase-pilot` 和 `eclipse-{research,uncontested}-*`。

### 邻域和射程计算耗时

充能、邻居折扣和 AI 选点计数只需半径二内的格。按中心缓存 19 个轴坐标，每次按传入地图筛选，保持公共全图遍历函数的原有顺序。逐格枚举飞船、公共行动和盖亚目标时，同一次枚举共用该玩家的射程起点。固定 80 局每座的终分和普通联邦数均与旧版相同。另在 20 个同种子局面交替先运行新旧策略，7,289 次决策逐条相同，累计决策 CPU 时间从 139.29 秒降到 102.86 秒（−26.15%）。此计时包含 AI 内部模拟，不含调用方先枚举合法行动的耗时。原始比较在 `range-batch-{native,timing}`。

### 暮光号重结算与终轮 QIC 用途

在 R6 同时计算研究、Ivits 卫星和船格时，新增暮光号的 3 QIC 重结算选项。只使用玩家已有的标记，已翻面仍可用。已被占的船格本轮不能重复使用。按印刷分和实际可入库的矿、钱、知识、QIC 折算，返还的 QIC 可支付下一处计分格。同一枚 QIC 在各用途间只能花一次。科技片和免费矿等后续选择的收益保留到实际行动时结算。候选宽度和搜索预算沿用原值。

| 四人 LF 自弈 | 独立种子 | 上一版 VP/座 | 新版 VP/座 | 配对差（桌均标准误） | 新版普通联邦/座 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 固定四组 7001/9001/11001/12001 | 80 | 100.678125 | 101.034375 | +0.356250（0.185979） | 1.550000 |
| 27001/36001/38001 | 90 | 97.547222 | 97.975000 | +0.427778（0.152089） | 1.494444 |
| 73101–73200 | 100 | 98.907500 | 99.367500 | +0.460000（0.147954） | 1.562500 |
| 另取 77101–77180 全新种子 | 80 | 98.931250 | 99.721875 | +0.790625（0.203337） | 1.553125 |

前三组共 270 种子，平均 +0.418519 VP/座，100 桌上升、44 桌下降，其余持平。固定 80 局的 R6 行动日志中，暮光号重结算从 34 次增加到 53 次，两处 2 QIC 计分船格合计从 115 次变为 113 次。另 80 个新种子（76001–76080）每桌两新两旧并交换座位，按同种子同座位比较，旧版 98.809375、新版 99.387500，差 +0.578125（桌均标准误 0.187874）。另在 20 局的相同轨迹上交替先后比较 7,289 次决策，加入重结算后累计 CPU 时间为 117.13 秒，旧终轮估价为 116.74 秒。

在修正后的 78 个 BGA 四人桌各自接管至终局，扣除竞拍后，R4 轮首从 136.9551 提高至 137.5769，R5 从 151.8942 提高至 152.5641，R6 从 161.0833 提高至 161.5385。它们从人类实际留下的版图开始。把同一重结算预期提前到 R5 收官投影的小批另比 R6 版，35 局 −0.1786 VP。另测在 R6 预支尚未组建联邦的待选新标记，35 局有 34 局同分，1 局下降，均值 −0.1786 VP。两项均保留为实验。正式生产入口复跑前三组 270 个种子，每个座位的终分和普通联邦数均与候选结果相同。生产跑批在 `rescore-release-*`，独立换座、留出对照、耗时与人类接管在 `terminal-rescore-{mixed,blind,timing,handoff}`。

## 2026-11-30　人类联邦的建筑电力与安巴斯换位

### 轮首复原和换位估价

78 桌 BGA 四人 LF 对局共有 62 条安巴斯研究所换位通知。61 次能同时核对换位前两格的建筑和联邦归属，其中 58 次从已入联邦的研究所换到尚未入联邦的矿。34 次在同轮把新研究所坐标纳入新联邦，其中 19 次就在下一次自己的主行动成联。历史全图可能落后于这条通知，轮首重建现在用两端坐标和玩家编号补记换位，只交换建筑类型。重建 390 个 R2–R6 轮首后，四桌的五个局面各有两格改变，其余 385 个轮首完全相同。生产 AI 对修正后的 R4、R5、R6 轮首分别接管至终局，扣除竞拍后的均分为 137.528846、152.599359、161.512821 VP。数据在 `human-turn-roots-ambas` 和 `rescore-ambas-baselines`。

AI 估算换位后的联邦现在用引擎执行换位，连同每轮一次的能力一并结算。比较同一决策中的不同目标时复用换位前的最佳联邦分。联邦资源标记的建设出口先计算新开放升级的最高分，如果已有行动已达到这个分数，即可确定出口的额外价值为零。用生产入口复跑 270 个原生种子，全部 1,080 个座位的终分和画像逐一相同。在 7001–7020 的同轨迹上交替计时，7,559 次选择全部一致，进程 CPU 累计 43.47 → 40.65 秒。另抽 11 个人类轮首，把行动者设为持有研究所的安巴斯，70 个换位目标的分数逐一相同，换位评分 CPU 合计 1.86 → 0.54 秒。后一项只测换位评分。数据在 `ambas-score-release-*`、`ambas-native-timing/actual.jsonl` 和 `ambas-score-timing`。

另试在终轮估价中，预留一次未使用的换位组建下一联邦。270 个固定与验证种子中 70 桌有安巴斯，四桌终分改变，安巴斯合计多 25 VP。再按同一选族方式从 320 个新种子筛出 77 个含安巴斯的开局，两版在这 77 个安巴斯座位上的终分完全相同。未启用预留换位。样本在 `ambas-{closing-270,closing-independent,spent-270}`。

### 高效研究所科技片

从实际成联的建筑和卫星逐格还原电力，核对建筑所有者、研究所和学院、Power Ring、Bescods 的钛星加成以及 Xenos 的门槛。排除 76 次 Ivits 联邦事件（规则允许扩展旧联邦）及 61 次缺可靠前置地图的事件。剩下 975 个联邦全部达到规则门槛。458 次成联时持有生效的高效研究所（tech3），其中 334 次若移除它对大建筑的加成，同一形状会低于门槛。第四轮的 157 次成联中有 63 次属于这种情况。

人类共购入该片 184 次，逐轮为 3、23、50、32、44、32。购入后三次自己的主行动内，100 个可还原的联邦持有生效的该片，其中 97 个形状依赖加成，涉及 96 次购片。97 次中有 88 次在拿板后到成联之间没有在该形状上新建研究所或学院。原生生产 80 局的 320 个座位共购买 29 次，在 475 个非 Ivits 联邦中有 22 次生效、18 个形状依赖加成，80 局均逐座复现基线终分。用同一 AI 从 78 个人类 R4 轮首打完该轮，购片 6 次，222 个非 Ivits 联邦中 55 次生效、33 个形状依赖加成。样本起始版图和可用资源不同。

在每个人类 R3/R4 轮首，对各座位第一次有可比较来源的标准科技片购买建立分支，保持升级建筑、位置或飞船行动格，换成同一来源可拿的 tech3，允许轨道随片位变化。两分支都用相同 AI 打完。156 个轮首共 174 对选择，换片后行动者平均 −1.59 VP、普通联邦 +0.17；其中 12 对选片后立即有可支付的联邦，且原行动和从新局面单独去掉 tech3 后都无法成联，这 12 对行动者平均 +11.42 VP（全桌每座 +3.02）。这一小组来自已发展的人类局面。直接在原生 270 种子替换同来源科技片，限定原轨道时每座 +0.1963 VP（桌均配对标准误 0.1718），允许换轨但要求加成是成联必要条件时 +0.0343（0.2538）。另在 35 局允许改变建设来源，只要能凭该片立即组联邦，平均 −0.1000。上述干预均未采用。产物为 `human-federation-power-v3.jsonl`、`federation-power-*`、`tech3-human-causal-v1`、`construction-federation-tech*` 和 `tech3-construction-wide*`。

### 同一级导航的取得方式

在此前能唯一还原的 R2–R4 轮首分歧中，34 次 AI 选择普通付费研究，其中 32 次选导航。普通导航评价中的可及星球增量只对直接研究生效。试验仅在已选中付费导航后比较能达到同一级的标准板升级、船上升级拿板、拿板或折价研究，要求翻面标记和失落星球落点都相同。按相同的射程增益比较原行动与一个实际可支付的替代来源。全桌使用候选策略的 270 个开局共替换 392 次，三个不重叠组（80/90/100 个种子）的均分变化为 −0.0844、+0.6806、−0.1300。独立的 83101–83180 新旧各两座、对调同种族与座位，候选 −0.7500 VP/座，按桌标准误 0.7422。未采用。数据在 `nav-source-head-to-head*` 和 `nav-source-mixed-83101`。

### 升级同一建筑时，人类选哪一格

78 桌 R1–R4 有 1,109 次升级可以还原两个以上同来源、同建筑的备选坐标，其中 876 次是矿升贸易站。矿升贸易站只比较相同邻近折扣的格子；兰提达的附加矿和失落星球均排除出可升级位置。针对每次选择，从实际升级前的地图计算是否已入联邦、三格内未入联邦的建筑电力、附近对手和潜在充能增量。按整桌分五折，用条件选择模型预测人类选址，候选等概率的期望命中率为 36.4%，模型为 54.1%（并列按平分计）。这只验证了选址偏好可以在未见过的桌上复现。

在 270 个原生开局里保留生产 AI 已定的升级类型、支付、科技片、升轨及全部随附选择，只在同价的合法坐标里按该模型重排。共改选 597 次，按桌配对每座终分 −0.1324（标准误 0.3793），普通联邦 −0.0102。80/90/100 个种子组分别为 −0.6000、−0.6194、+0.6800 VP。这一选址模型未进入生产。产物在 `human-upgrade-sites.jsonl`、`human-upgrade-site-weights.json` 和 `human-same-upgrade-site*`。

另试在收官估价时结算本行动新产生的拿板或免费矿待决，按已有候选宽度挑选后续响应。R5、R6 同时启用时 35 局 −0.0714；仅 R6 的 270 局为 −0.0296（标准误 0.0734）。终轮为当前可付的最低卫星联邦预估联邦建筑数或卫星的终局位次增量，35 局均分零差。以上两项均未采用。产物在 `terminal-pending-{both,only6,only6-expand}` 和 `terminal-fed-rank-pilot`。

### 四魔力换矿或换钱

逐条核对 78 桌的公共行动和同一玩家紧随其后的奖励通知。BGA 2 号有 407 条 `[ORE2]`，3 号有 413 条 `[GOLD7]`，4 号有 237 条 `[KNOWLEDGE2]`。它们对应引擎 power3、power4、power5。旧的单座比较工具曾把 BGA 3/4 当作引擎 power3/power4，且把已占用数组错移一位。改为读取行动前的完整地图、玩家面板和按原编号索引的占用数组，另用奖励后的库存核对上限。旧工具的三联邦人类子样本按修正口径可比 69 次，25 次选矿，模型与人类相同 53 次；低矿且钱至少 7 的样本为 3 次。既有的全桌轮首行动匹配已使用正确映射，现共用 `bgaPowerActionId`。旧单座样例已从证据中撤回。

R2–R4 双方公共格均未被占用、动作前后库存能核对的 225 次人类选择中，152 次换钱、73 次换矿。按整桌五折，使用矿、钱、QIC 库存和轮次预测，命中 184/225；始终选钱为 152/225。原生另外生成 360 个训练种子、160 个独立留出种子，每个种子预先指定 R2、R3 或 R4。仅在两格都可付且 AI 已选其中之一时建立一对分支，从 setup 重放到逐字段相同的决策局面，固定其他行动，只把当次资源格互换，随后整桌继续到终局。训练与留出各得到 226/110 对。

在人类偏好模型会改变 AI 决策的 26/14 个样本上，两批各自的行动者终分差总和都恰为零。另用真实终局配对差拟合库存及下一轮矿、钱收入对两种来源的收益差，训练池按种子五折每个符合条件的局面 −0.142 VP，独立留出 +0.055（标准误 0.864）。两种模型均未启用。留出的 160 个预定轮次中有 50 轮整桌都没拿这两个公共格。单看这 50 轮，33 轮至少一次可立即在两者之间选，17 轮始终没有这一机会。本审计不把轮次使用频率直接当作评分奖励。数据在 `bga-power-pre-action-corrected.txt`、`human-stock-power.jsonl`、`power-source-{training-85101,heldout-86101,opportunities-86101}`。

### 中盘 Pass 前烧豆支付建设所需资源

在上面的 225 次人类选择中，19 次紧邻同一玩家的烧豆通知，分别有 14 次烧 1 枚、4 次烧 2 枚、1 次烧 3 枚。普通估价逐个给烧豆动作打分，离公共格还差多枚时，第一次烧豆尚不能取得它。生产候选在 R2–R4 已决定 Pass、两处 4 魔力资源格均未占用且现有魔力不够时，先在副本中用引擎烧到可付。用原有估价及候选宽度在支付后的局面选择，只有首选为 2 矿或 7 钱、且收入真正解锁了新的建矿格或某格的建筑升级时才执行。每步均在当前合法行动集内核对，支付中间局面发生变化时原队列失效。由公共格解锁的建设仍在玩家下次行动时决定。在 270 个种子中，这条规则在 77 桌触发 89 次，66 次拿矿、23 次拿钱，其中 72 次需要烧两枚以上。

四座自弈与上版逐种子、逐座位配对。表中普通联邦不计种族专属标记与地形五级赠送的标记。

| 种子组 | 局数 | 上版 VP/座 | 新版 VP/座 | 桌均配对差 | 新版普通联邦/座 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 7001、9001、11001、12001 | 80 | 101.034375 | 101.800000 | +0.765625 | 1.546875 |
| 27001、36001、38001 | 90 | 97.975000 | 98.002778 | +0.027778 | 1.491667 |
| 73101–73200 | 100 | 99.367500 | 99.460000 | +0.092500 | 1.572500 |
| 上述去重合计 | 270 | 99.397222 | 99.667593 | +0.270370 | 1.537963 |

270 桌的配对标准误为 0.2306 VP，45 桌总分提高、30 桌降低。另取 77101–77180 的 80 个开局，99.721875 → 100.087500（+0.365625，标准误 0.4115）。在 7001–7020 的上版轨迹上交替执行两版决策，共 7,559 次，进程 CPU 累计 70.12 → 70.24 秒。同轨迹计时只度量这项支付检查。实验产物为 `pass-burn-resource-{pilot,expand,blind}`，正式入口为 `passpower-release-*`。早期误传实验模式的 `passpower-mixed-88101` 已中止，未纳入任何统计。

在与四座自弈种子不重叠的 180 个开局里，每局放两名新版和两名上版，再交换新旧 AI 的座位和种族重打，对应座位相减。87101–87180 为 +1.5875 VP/座，88101–88200 为 +0.3700；按种子合并为 **+0.911111 VP/座**（标准误 0.400582，31 个开局提高、25 个降低，其余持平）。正式入口 270 桌的逐座终分与普通联邦数均复现原型，另 80 局逐座复现终分。固定的两份源码在修正安巴斯换位后的 78 个人类桌各从 R2、R3、R4 轮首接管，终分差分别为 +0.160256、−0.022436、+0.153846 VP/座。各轮使用同一批桌。复核摘要见 `passpower-release-verification.txt`。

另把门槛放宽到两种资源格只需一个仍开放，270 个种子相对上述生产候选再 +0.154630 VP/座（标准误 0.148097），固定 80 局 −0.031250，另一组 80 局 +0.643750。但是 89101–89200 的 100 个独立新旧换座种子平均 −0.032500（标准误 0.4436）。保留两格均开放的已验收版本。比较在 `passpower-one-open-{pilot,expand,blind}` 与 `passpower-one-space-mixed-89101`。全仓类型检查、62 个测试文件共 914 项测试以及 `git diff --check` 通过。

### 前四轮建设前的免费兑换

在同一批 78 桌四人 LF 人类对局中，R1–R4 有 5,291 条建矿或升级通知。用兑换前后的玩家面板核对矿、钱、知识与 QIC，要求同一座位随后实际支付所记录的建设费用，中间没有其他主行动或资源收入。582 次建设符合这个匹配条件。其中 481 次在兑换前确实付不起，208 次缺矿、288 次缺钱、22 次缺 QIC，缺口可以重叠。单独用 3 魔力换 1 矿后建设有 61 次，用 1 QIC 换 1 矿有 59 次，后者有 31 次花掉最后一枚 QIC。这是可逐笔核对的子集。

按最终得分筛出每桌第一名，78 个获胜座位合计有 109 次建设确需事先兑换，其中有 9 次单独用 QIC 换矿，3 次用于实验室或学院。

这 59 次中有 28 次用于升实验室或学院。跟到同一建筑的科技与升轨奖励，跳过对手的被动充能，5 次在下个普通主行动前直接拿回了 QIC。由此检验一项有限的支付机会：当前库存差一矿或少量钱、通过真实免费兑换取得的科技升级分值高于原行动，而且升级本身能把兑换掉的资源补回。魔力按实际可花数，矿石按扣除正常建筑造价之后的库存核对。提前兑现一次升级的效果和同一策略整局反复使用的效果分别测试。

另测用一笔兑换补足一矿后，立即执行原估价偏好的新建矿或升级，不要求当下回款。每个种子预先指定 R1–R4 的一轮，只改变整桌第一个符合条件的玩家的一次建设支付，随后由原版打完。最初 40 个种子触发 35 次，行动者 +7.66 VP。另 230 个种子触发 203 次，行动者 −1.73 VP（按触发桌标准误 1.32），全部 230 桌每座 −0.087 VP。让四人反复使用这条宽松策略，35 桌改变 255 次支付，每座 +0.607 VP，标准误 1.190。未启用这条宽松策略。原始记录在 `funded-human-construction.jsonl`、`ore-pair-native-{pilot,holdout}` 与 `ore-policy-native-pilot`。

生产实现对同一建筑只报价最低笔数，保留现有升级域剪枝。真实结算后的库存必须覆盖被兑换的资源。已可支付的升级、只能通过预期收入补回资源的升级以及没有超过原选项分值的报价都跳过。原有按局面逐步核对的支付队列处理后续动作。定向回归覆盖最后一枚 QIC、实际返还、分值门槛与一钱升实验室/两钱升学院的最少笔数。

| 四人 LF 自弈 | 种子数 | 每座配对差 VP | 按桌标准误 |
| --- | ---: | ---: | ---: |
| 7001/9001/11001/12001 固定组 | 80 | +0.3500 | 0.5007 |
| 27001/36001/38001 | 90 | +1.2250 | 0.4528 |
| 73101 | 100 | +0.8625 | 0.4659 |
| 上述三组合计 | 270 | +0.8315 | 0.2729 |
| 77101 | 80 | +0.0594 | 0.5197 |

270 个种子有 57 桌均分上升、36 桌下降，99.667593 → 100.499074 VP。固定 80 局为 **101.800000 → 102.150000 VP**，普通联邦 1.546875 → 1.543750。通过正式 bench 入口逐座复核 270 局的终分、画像、步数、赢家与决策数，均与候选实现相同。对同一批种子，另将干预限制为整桌第一次符合条件的升级支付，其后交还原版。97 桌触发，行动者 +4.77 VP（标准误 2.14），每位对手平均 +1.06 VP。该反事实只改一次支付，不能外推为任意一次兑换的收益。

再用 94101–94220、95101–95220 共 240 个此前未用于候选筛选的种子，配对上版全桌、新版全桌、新旧各两座并互换座位。每个配置保持地图、种族及座位一致。四名新版自弈相对原版为 **−0.043750 VP/座**（标准误 0.239067），两名新版对两名旧版为 **+0.251042**（0.345033）。同样的 240 个开局也测试了只允许 QIC 换一矿的版本，自弈 −0.153125，换座 +0.360417。该简化版在常用 270 种子上 +0.504630。综合全桌均分保留多种兑换的版本，独立 240 种子的结果不足以确认自弈涨分能稳定外推。

590 个不重复自弈开局（270 + 80 + 240）合计 **100.067373 → 100.438136 VP/座**，配对差 +0.370763，按开局标准误 0.173825。另在 92101–92180 与 93101–93200 分别得到新旧换座 +0.568750 和 −0.132500。连同上述 240 种子，共 420 个换座开局，均值 +0.220238、标准误 0.266778。自弈和换座有 240 个共用种子，分别统计。换座比较的是同一座位在新旧策略下的终分，胜率未用于筛选。正式 270 局普通联邦 1.537963 → 1.547222。独立比较产物在 `refunded-fresh-factorial-94101`、`refunded-qic-factorial-95101`、`refund-cross-*`、`refunded-final-duel-*` 和 `refund-{wide,qic}-release-*`。

人类每桌分别从 R2/R3/R4 轮首开始，全桌交给同一版 AI 到终局，78 桌逐座比较为 +0.6987 / −0.0865 / −0.2308 VP。计时单独测量 20 局、7,589 次沿用上版轨迹的决策：只加支付报价 73.881 → 74.821 CPU 秒；包含下节联邦枚举提速后的生产版另一次为 75.601 → 72.826 CPU 秒。两次均交替新旧版本的执行顺序。产物为 `funded-tech-release-*`、`refunded-{minimal-self,first-native,final-human}`、`funded-release-timing`。

### 联邦形状的卫星删减

连通性检查逐颗试删候选卫星。如果第一次去掉某颗会断开星球，之后再去掉别的卫星也无法把这些星球重新连通。因此按原有顺序处理一遍即可。现在对同一条线路只建立一次可通行的邻接表，每次试删在找到全部目标星球时结束。定向用例里六颗候选卫星可删掉一颗绕路卫星，其余五颗连接同一组五个星球。

在 78 桌人类 R2–R6 轮首的 1,560 个座位局面上，新旧引擎的 12,075 个联邦形状、卫星及返回顺序逐项相同。交替测量枚举 CPU 时间为 1.953 → 1.469 秒。在固定 20 个原生开局逐决策沿用原版轨迹，7,589 个动作全部相同，AI 决策累计 CPU 为 75.167 → 70.704 秒（−5.94%）。单独启用此提速时，270 个种子全部 1,080 个座位的终分与普通联邦数逐一一致。原始比较在 `satellite-reduction-{human-parity,human-timing}.json`、`satellite-reduction-parity-self` 和 `satellite-reduction-timing`。

本批修改通过全仓类型检查，62 个测试文件共 918 项通过，`git diff --check` 通过。

## 2026-11-30　船载科技编号复核与第四轮空间站

### BGA 船载标准科技片

在 78 桌日志中，从每次拿片追到同一玩家的升轨或下一个普通行动。40 号共拿 137 次，133 次在升轨或下一行动前明确建了矿。41 号的 96 次均未在该窗口建矿。42 号的 174 次全部立即收到 1 矿 3 知。另核对普通颜色星球上的普通建矿，要求行动前有完整地图、导航面板、仅持 40/41 其中一张生效片，且基本射程与基本射程加一会产生不同补程费用。持 41 的 75 次实付 QIC 全部符合加一，持 40 的一例符合基本射程。由此更正 **40 = 两步免费改造建矿（techlf1），41 = 基本射程 +1（techlf2），42 = 1 矿 3 知（techlf3）**。船槽与玩家面板共用一份编号表，定向测试检查实际效果。原始统计在 `fleet-tech-notifications.jsonl` 和 `fleet-tech-range-evidence.jsonl`。

从原始日志重新还原 R2–R6 各 78 个轮首，共 390 个完整四座局面。逐个与旧根比较，所有差异都只涉及这两张片的身份，包括持片、覆盖、船槽及获得记录。后续人类接管使用 `human-turn-roots-fleet-tech`。旧 `human-turn-roots-ambas` 及更早轮首上的接管终分和选点数据应按旧映射解读。直接按通知统计的终分、行动次数以及原生引擎的随机种子 benchmark 独立于此导入。

### 第四轮建筑电力的去向

从上述第四轮轮首由 102.150000 版 AI 控制四座，到第五轮收完收入、处理完盖亚阶段待决后，与人类同桌同座比较。以下 294 座排除伊维茨，其联邦按整张旧网络扩张。新增电力取逐格正增量，含科技片赋予既有大建筑的电力。形状与可支付率以引擎枚举为准。

| 第四轮末每座 | 人类 | AI |
| --- | ---: | ---: |
| 新增建筑电力 | 4.40 | 3.48 |
| 其中原先零电力格上的新增 | 2.71 | 2.36 |
| 其中既有建筑格上的新增 | 1.69 | 1.12 |
| 本轮已组普通联邦 | 0.58 | 0.74 |
| 仍可用于以后联邦的建筑电力 | 7.90 | 5.53 |
| 第五轮首已有下一联邦的形状 | 60% | 38% |
| 第五轮首已有可支付的下一联邦 | 34% | 5% |
| 可用于卫星的魔豆 | 6.37 | 5.09 |

人类和 AI 从同样的 7.46 可用电力出发，建在已入联邦格上的新增电力分别只有 0.03 与 0.11。第四轮人类 49 次使用火星改造号的即时盖亚格，AI 仅一次；相应推进片为 10 次和零次。人类前四轮 231 次即时转化中，214 次同一轮在同一坐标建矿，其余 17 次都在下一轮建矿。35 个原生 AI 种子只有 5 个第四轮决策能合法使用即时转化。三种局部替换（普通盖亚改即时、先于 Pass、替代原定付费矿）在这 35 个种子上均未改变行动。主要产物为 `r4-pv-{flow,states}-fleet-tech`、`human-instant-construction.jsonl` 和 `instant-availability`。

伊维茨的 18 名人类玩家共放了 106 个空间站，前四轮每轮 18 个，第五和第六轮各 17 个。AI 接管第四轮只放 10 个，其余 8 座在 Pass 时仍有合法站位。对人类建矿复原同轮最近一次站位、之前的其他射程起点、实际导航等级、射程科技与 QIC 支出。66 次普通建矿费用与日志相符，其中 24 次因该站省 1 QIC，全部 66 个对应站位都没有补程费。32 次附带其他行动、19 次地图或留置盖亚机条件不符、8 次缺地图或面板被排除。产物为 `human-ivits-range-verified.jsonl`。早期探索脚本一度混用了地改轨与导航轨，并读取了错误的科技编号，其 47 次付款口径弃用。

### 空间站使用与知识溢出

伊维茨已经选好一处普通矿点后，比较直接建矿的 QIC，与经候选空间站建在同一处所需的 QIC（放站补程与建矿补程合计）。只在净费用严格下降时改为先放站。省下同样多 QIC 的站位用原版选址估价比较。原定 Pass 时，若本轮站位能力还在，可先在无需补程处放站。两种情况下都把下一步交回正常决策，期间对手可以行动。用真实放站后的引擎状态逐格报价作为对照，48 个含伊维茨的独立原生开局、577 次建矿或 Pass 决策，快速报价与对照返回同一动作。产物为 `ivits-station-geometry-parity`。

在 99101–99800 的 700 个随机种子中过滤出含伊维茨的全部 132 桌，单独使用建矿前放站，伊维茨本人 +3.9091 VP（按桌标准误 1.3962）。在另 1,000 个种子中的全部 220 桌，单独使用 Pass 前免费放站，本人 +1.0636（0.6245）。再对 102101–103060 中含伊维茨的全部 213 个开局，同种子坐同一座位，分别跑原策略、仅 Pass 前、仅建矿前、两者同时启用。本人依次相对原版 +0.8498、+3.2629、+4.4272 VP，两者合用的标准误为 1.3345，全桌每座 +1.0763（0.4142）。包括完全没有改动作的桌。回到修正后的 18 个人类第四轮开局，两项合用本人 +1.6111（1.4756），全桌每座 −0.7917（0.9939）。先在联邦前放站以及仅为减少下一联邦所花卫星而改空间站落点，分别在独立 236 与 131 个含伊维茨的开局中，每桌每座 +0.0180 与 +0.0153，未纳入生产。产物为 `ivits-factorial-102101`、`ivits-corrected-human-policy` 与 `ivits-{prestation-ivits6,pass-free,premine-always,siting}-holdout-*`。

另一处改动作用于所有 LF 种族。R1–R5 准备 Pass 时，用本次选定的推进片与已揭开的收入计算下一轮知识。只有当前至少 4 知、预计超过 15 且有合法的普通研究选项时，才改为按原估价选一次研究。其余玩家仍可能先拿走推进片。单独启用该项，常用 270 种子每座 +0.2954 VP（按桌标准误 0.1669）。104101–104220 另 120 个种子，全桌自弈 +0.3729（0.2214），两新两旧换座 +0.4917（0.3231）。

| 两项空间站规则和知识溢出研究同时启用 | 开局数 | 上版 VP/座 | 新版 VP/座 | 配对差及按桌标准误 |
| --- | ---: | ---: | ---: | ---: |
| 固定 7001/9001/11001/12001 | 80 | 102.1500 | 102.0281 | −0.1219 ± 0.3875 |
| 27001/36001/38001 | 90 | 99.2278 | 99.8056 | +0.5778 ± 0.4267 |
| 73101 | 100 | 100.3225 | 100.8700 | +0.5475 ± 0.5117 |
| 独立 106101–106300 | 200 | 99.6650 | 100.7450 | +1.0800 ± 0.3176 |
| 以上不重复开局合并 | 470 | 100.1441 | 100.8101 | +0.6660 ± 0.2032 |

固定 80 局普通联邦 1.543750 → 1.565625，470 局合计 1.521809 → 1.545213。独立 200 桌保持地图、种族和座位不变，另外让新旧策略各占两座并互换，候选同座分差 +0.0600 VP（标准误 0.4046）；直接对局的分差不足以确认竞争优势。全桌自弈有 56 桌均分上涨、26 桌下降。单独使用两项空间站规则在常用 270 种子上为 +0.0241（0.1981），单独使用建矿前放站为 −0.0019（0.1773）。产物为 `ivits-{mine,both}-release-*`、`overflow-research-native`、`overflow-versus-104101`、`station-overflow-release-*`、`station-overflow-versus-106101`。

已选择组联邦时，也试过先做能为同一标记严格减少卫星的公共行动、特殊行动或飞船行动。最初 35 桌 +0.8429，余下 235 桌 +0.1947；独立 120 桌反为 −0.3042 VP/座，新旧换座 −0.2542，未启用。在准备建矿时先升能节省该矿点矿石或 QIC 的地改或导航轨，35 桌为 −0.1214，排除对手已能支付该点后为 +0.0214。只替换同矿点的付款来源，35 桌按叶估价比较为 −0.5143。按下一轮收入把会溢出的矿/知识免费换钱或魔豆，40 桌 +0.4625（0.4898），这一小批未纳入生产。产物为 `ship-fed-{all-pilot,all-heldout,versus-97101}`、`research-mine-discount-*-pilot`、`mine-source-*-pilot` 与 `overflow-exchange-native`。

### 空间站结算耗时

先前落一座空间站会重扫全图寻找该格。现在枚举时复用射程起点，结算时只对所选格做相同的占位、距离与费用检查。在 90 个真实伊维茨轮首逐格比较，7,946 个合法位置的顺序、费用及行动后的完整状态一致；另外 12,304 个不可放位置（含图外格）的拒绝结果一致。合法放站实测 CPU 时间 4.929 → 2.362 秒。

独立选取 20 个含伊维茨的原生开局，在原版轨迹上交替先跑新旧代码。只改引擎结算时，7,596 个决策全部一致，整局累计决策 CPU 117.996 → 112.345 秒。有合法站位的 482 次决策为 58.336 → 51.849 秒。另取常用种子中未按族筛选的 20 桌、7,651 次决策，单改结算 69.707 → 70.359 秒，同时启用三项估价改动 69.354 → 70.049 秒；这批普通桌未测出整局提速。产物为 `station-cost-{parity-full,ivits-timing,native-timing}`、`station-final-native-timing`。

### 同一批人类开局分别从哪一轮交给 AI

每轮各取同样 78 桌的四座完整局面，从当轮第一个普通行动起交给相应版本打到终局。按 BGA 玩家 ID 与原桌终分配对，每行均含 312 个座位。各行重复使用同一批桌。资料在 `human-fleet-tech-final`。

| 接管轮次 | 上版 AI 终分 | 新版 AI 终分 | 人类完成原局 |
| --- | ---: | ---: | ---: |
| R2 | 116.522 | 117.337 | 167.926 |
| R3 | 128.760 | 129.019 | 167.926 |
| R4 | 138.901 | 138.894 | 167.926 |
| R5 | 153.481 | 153.686 | 167.926 |
| R6 | 162.474 | 162.471 | 167.926 |

让人类多打完第四轮再接管，两种接管起点下新版的终局均分相差 14.792。轮首已经计入人类在之前轮次得到的分数与发展。BGA 40 号通常在升轨前结算免费矿。当前本地 `applyTechTileChoice` 在同一行动里先结算所选轨，再由 pending 放免费矿。升轨会改变射程、库存或落点时，两种时序可能产生不同的后续选择。

耗时最大的 R6 接管桌之一为 917893455。对进行中的一段决策采样，742 个 CPU 样本中 711 个在 `formationTokenOutletValue` 的调用栈内，635 个涉及升级拿板后的 `immediatePendingValue`。这些数值对应单次采样窗口，不能外推为一局的占比。

正式 `builtin:eval` 入口重跑 270 个种子，与采用相同策略的隔离测试版本逐项对照了全桌座位标签、终分、发展画像、赢家、行动步数与决策数，全部一致（`station-verified-release-*` 与 `station-overflow-release-*`）。基础游戏 2/3/4 人各四局共 3,193 个决策与上版逐一一致，LF 2/3 人各四局均经合法性校验打到终局。全仓类型检查、62 个文件的 923 项测试和 `git diff --check` 通过。

## 2026-11-30 第四轮建设、个人行动与联邦奖励

### 从人类轮首继续还原普通行动

在 78 桌四人 LF 对局的 390 个 R2–R6 轮首，逐个比对 BGA 当手玩家和引擎行动者。将行动前的兑换、烧豆、主行动的目标和科技选择、其他座位的充能响应、行动后的免费兑换与确认依次交给引擎。对照日志中当时可核对的玩家面板字段，包括资源、建筑供应、研究、分数、魔力碗和脑石。出现撤回、行动或支付方式不唯一、充能结果或面板对不上时，截断该轮。Bescods 的免费升轨按能力通知匹配，Firaks 的降级按建筑通知匹配。单独核对了 150 笔火星改造号 31 号行动的奖励，全部为 2 加所持标准科技片数，已覆盖的片也计入。

355 个轮首至少还原一手，五轮依次得到 680、823、720、646、468 手，共 3,337 手。每一手核对了至少两个当时可见的面板字段。日志在行动边界提供的完整面板数量不同，因此这个数据集是可重放、通过可见字段校验的前缀。原始输入和脚本分别在 `human-turn-roots-fleet-tech`、`human-prefix-observed` 与 `reference/harness/human-prefix-{proof,match}.*`，逐手行动保存在 `human-prefix-confirmed-ability`。

从相同的 78 个第四轮轮首出发，上版 AI 普通付费矿升贸易站 191 次，其中邻近折扣 172 次，原价 19 次。人类相应为 323 次，其中折扣 316 次，原价 7 次。叛乱号矿升站为 41 / 73 次，暮光号站升实验室为 58 / 69 次（AI / 人类）。人类建行星首府 41 次，安巴斯占 15 次、异星人占 9 次。AI 建了 5 次。将每桌每轮首个已匹配的人类首府行动及其必要支付代入，再由同一个上版 AI 打完，48 个位置涉及 37 桌，7 次两边首段行动相同。行动者终分差 +2.229 VP，按桌聚类标准误 2.998，全桌每座差 +0.526（0.844）。样本不足以支持按种族强制建首府。原始记录在 `human-upgrade-payment-ledger.jsonl`、`r4-dev-current-flow` 和 `human-prefix-pi-forks`。

### 个人资源行动的使用时机

在第四轮开始时，180 个座位持有仍生效的四充科技片。人类有 178 个在该轮使用，上版 AI 有 78 个。已建 Q 学院的 37 个座位中，人类全部使用，AI 使用 19 个。计入当轮新建的学院后，人类 84 个全部使用，AI 使用 71/113 个。另核对 214 次获得四充片，210 次同轮使用，104 次就在下一次本人主行动使用。193 次实际充了 4 点。这个差异包含拿片后的用法与拿片选择。

`collectBeforePass` 接在原有支付、空间站与溢出研究决策之后。原定 Pass 时，从当轮合法的 Q 学院、四充片和三张给资源的高级片行动中，用引擎执行并检验实际库存或魔力碗的变化。仍有收益的行动沿用原估价比较。下次主行动重新决策，其他玩家在此期间可以拿走推进片。在 270 个原生种子的隔离实验里，触发了 70 次学院、11 次四充、2 次高级片拿矿。单独启用这项策略，正式入口逐座复现原型的终分与普通联邦数。固定 80 局 +0.715625 VP/座，其余两个 90/100 局组分别 +0.333333 / +0.060000。独立 200 个原生种子四座自弈 +0.157500（按桌标准误 0.121526），新旧各两座、交换座位后 +0.358750（0.182025）。78 桌分别从人类 R2/R3/R4 接管至终局，相对上版 +1.339744 / −0.355769 / +1.073718 VP/座。产物为 `expiry-release-native-*`、`expiry-release-versus-107101`、`expiry-release-human`。

另试在 R1–R4 改选同来源、同建筑、同轨道、同翻面和落点的四充科技片，条件是实际四充后新付得起一个资源格或发展船格。35 个原生种子触发 34 次，均分相对仅改 Pass 使用时机的版本 −0.7786 VP/座。先以魔力换钱再用四充、且充完后各碗与直接四充完全相同，作为 Pass 的附加选择，在 35 和其余 235 局分别 +0.0786 / −0.0085，人类 R4 接管 −0.3429。两项均未启用。只把原定的普通升级换成同格、同板、同轨且已付得起的船格，35 局触发 17 次，+0.0571（0.3194）。产物为 `tech9-human-after-acquisition.jsonl`、`tech9-paid-outlet-pilot`、`expiry-refund-comparison` 和 `ship-ts-same-paid-pilot`。

### 联邦标记的资源收益与绿面资格

评估拿矿的 fed4、拿钱的 fed5 时，旧算法把组联邦前后枚举的升级行动逐个比较。第一枚绿面标记解锁的 L5、失落星和高级科技片会改变升级行动的字段，即使建筑原本付得起，也会被列入这枚资源标记带来的新增选择。现在只在矿或钱跨过某种建筑的实际价格时复核，按具体升级位置的邻近折扣定价。估价仍将这些新付得起的升级与同一局面其他可用行动比较。回归用例分别覆盖补齐实际造价和持有 6 矿 6 钱、首枚绿面只打开导航 L5 的情形。

对导航 L5，候选枚举复用已经解析的射程起点。实际放失落星时，只检查所选格的占用与补程费用。78 桌人类的 390 个轮首、四座各用四档 QIC 预算，6,240 份候选列表逐项同序，共 740,230 个返回项。枚举累计 CPU 用时 2.804 → 1.129 秒。单独更换这段引擎代码，20 个原生开局的 7,669 个决策相同，决策累计 CPU 用时 52.421 → 51.634 秒。

人类局 917893455 第六轮接管后第 9 步有 992 个联邦选项。单改失落星计算，整局 117 个决策相同，CPU 用时 359.134 → 243.131 秒，其中该步 340.917 → 229.642 秒。在同一步再修正联邦奖励估价，CPU 用时 35.115 秒。还试过每种标记只预选少量形状，该步降到 20.389 秒，但用这种办法会跳过其他形状的后来收益，未引入生产。计时分别在 `lost-range-parity` 和 `lost-geometry-human-timing`。

### 两项策略合并后的正式入口

每个种子固定地图、种族与座位。标准误对每桌四座取均值后计算。270 局正式入口逐局复现隔离实现的座位终分、发展画像、赢家、步数与各座位决策数。下表中固定 80 局计入 270 局。另 200 个独立开局没有用于这两项策略的选择。

| 四人 LF 全桌自弈 | 局数 | 上版 VP/座 | 本版 VP/座 | 配对差及按桌标准误 |
| --- | ---: | ---: | ---: | ---: |
| 固定 7001/9001/11001/12001 | 80 | 102.028125 | 102.746875 | +0.718750 ± 0.273333 |
| 27001/36001/38001 | 90 | 99.805556 | 100.138889 | +0.333333 ± 0.187175 |
| 73101 | 100 | 100.870000 | 100.982500 | +0.112500 ± 0.284187 |
| 上述合计 | 270 | 100.858333 | 101.224074 | +0.365741 ± 0.146970 |
| 独立 107101–107300 | 200 | 100.171250 | 100.258750 | +0.087500 ± 0.131594 |

470 个不重复开局合计 +0.247340 ± 0.101411 VP/座。在独立 200 个种子另跑两新两旧，互换奇偶座位，新版相对旧版在同一座位的均分为 **+0.288750 ± 0.191743**。独立组的两项估计均有较大不确定性。固定 80 局普通联邦 1.565625 → 1.578125 个/座，常用 270 局 1.573148 → 1.577778，独立 200 局增加 0.010000 个/座。固定 80 局相对最初的 89.415625 增长 13.331250，距 147.926 尚差 45.179125。

多数均分收益来自 Pass 前使用个人行动。只对比联邦价格修正，常用 270 局有三桌终分改变，四座合计分别 +1、+11、+10 VP。独立 200 局有四桌终分改变，均分为 −0.070000 ± 0.049373。保留这项修正的依据是准确区分资源和绿面资格，并显著减少特定局面的估价成本。产物在 `funded-expiry-release-*`、`formation-price-native-*`、`formation-price-versus-107101`，复核命令为 `python3 reference/harness/funded-expiry-final-report.py`。

| 从同一人类轮首接管至终局，各 78 桌 | 上版 VP/座 | 本版 VP/座 | 配对差及按桌标准误 |
| --- | ---: | ---: | ---: |
| 第二轮 | 117.337 | 118.679 | +1.343 ± 0.661 |
| 第三轮 | 129.019 | 128.660 | −0.359 ± 0.584 |
| 第四轮 | 138.894 | 140.029 | +1.135 ± 0.536 |
| 第五轮 | 153.686 | 153.718 | +0.032 ± 0.048 |
| 第六轮 | 162.471 | 162.526 | +0.054 ± 0.043 |

后期接管的终分包含人类在此前轮次的得分和布局。同桌多个轮首相关。正式入口覆盖全部 390 个轮首，并逐座复现此前隔离跑过的 156 个 R4/R6 局面。五种额外配置（基础 2/3/4 人、LF 2/3 人）各 4 局经正常合法性检查全部打到终局。沿本版轨迹与旧版比较决策时，四人基础的一处从 fed4 改拿 fed2，三人 LF 的一处从 Pass 改用 Q 学院。产物在 `funded-expiry-human-final`、`funded-expiry-variants` 和 `funded-expiry-variant-detail`。

### 从人类实际行动检验建设与研究的替代选择

从 R3–R5 各桌各轮每种动作的首个可匹配位置分支。一支用当时的 AI 选择，一支照人类日志执行实际升级及所需支付，之后各座均由同一 AI 接管。以收紧后的行动前缀过滤，普通矿升站 99 个位置（62 桌），行动者终分差 −1.293 ± 1.857；船格矿升站 117 个位置（63 桌）+0.282 ± 1.726；船格站升实验室 82 个位置（50 桌）+1.963 ± 1.688。标准误按原桌聚类。建设次数的差异未单独支持提高三类行动的通用估价。详见 `expiry-human-construction-forks` 与 `reference/harness/prefix-proof-report.py`。

另从 78 桌 R3、R4 中各取首次满足条件的行动。要求 AI 与人类都选同类拿片来源（同类升级或同一船格），保留 AI 原来的支付、目标、科技片、翻面和其他字段，只替换研究轨。替换后的行动必须确实在合法集合。R3 有 15 个位置，行动者 +7.933 ± 4.244，整桌每座 0.000 ± 1.032；R4 有 17 个位置，行动者 −6.176 ± 6.510，整桌每座 −0.103 ± 1.852。其中人与 AI 原本就同位置同片的分别 4 和 3 个。若每轮板上同类触发只计一次当轮与下轮研究适配，另 35 个原生种子为 +0.0929 ± 1.3389。这两组结果未据以调整生产研究轨权重。产物在 `funded-human-tech-track-forks`、`track-current-next-distinct-35`。

### 种族免费兑换的配对检查

BGA 记录中有 103 次异星人以矿换 III 区新豆。在最后一次这种兑换后紧接后续兑换的 38 组中，15 组付 1 魔力换 1 钱，7 组付 2 换 2 钱，1 组付 4 换 4 钱，9 组付 4 换 1 QIC。比较 AI 已决定把矿换钱时，先用种族能力添一颗 III 区豆再用该点魔力换钱。对于原版整局都不选择矿换钱的种子，两策略执行相同行动。第一组 600 个随机开局中有 146 个异星人座位，全部计入，本人 +0.3562 ± 0.2124，全桌每座 +0.0582 ± 0.0369。另 1,500 个随机开局中有 332 个异星人座位，本人 +0.0693 ± 0.1145，全桌每座 +0.0407 ± 0.0287，只有 15 桌的终分变化。另一种用多余矿补足魔力以支付 QIC/知识的测试，在 420 个种子中含异星人的 88 桌，本人 +0.4773 ± 0.4367，全桌每座 −0.1165 ± 0.1499；均保留为实验。

同一套随机选族下，Bescods 同轨免费升轨替代付费或在 Pass 前先用，117 桌触发 52 次，本人 +0.8462 ± 1.2597。Baltaks 在 Pass 前用盖亚机换 QIC，142 桌触发 2 次，本人 +0.1056 ± 0.0759。产物在 `xenos-ore-currency-109101`、`xenos-ore-currency-110101`、`xenos-ore-pay-qic-112101` 和 `expiry-frozen-faction-108101`。

全仓类型检查通过，62 个测试文件共 927 项通过，`git diff --check` 通过。

## 2026-11-30　联邦支付、被动充能和小行星建矿

### 核对人类付款和联邦选择

继续使用经过船载科技编号校正的 78 桌四人 LF 轮首。原有行动前缀经常在小行星建矿前中断。BGA 在建筑通知前另外记“放弃支付盖亚机”或“耗用盖亚机”。前者要求是日蚀号小行星船格、目标确为小行星，且建造通知中玩家的可用盖亚机数不变；后者要求同一目标上的普通或加程建矿，可用数恰少一架。普通矿换 I 区豆的记录逐次用引擎支付，并核对事件中实际的矿和四区魔力。保留原有面板、合法行动唯一性、充能响应及撤回检查。

新增 1,389 手，其中有 81 次日蚀号小行星建矿、49 次组联邦。原先的 3,337 手逐手一致。共 365 个轮首至少还原了一手；R2–R6 分别有 976、1,169、1,117、861、603 手，共 4,726 手。全量人类均分仍按 78 桌全部 312 个座位统计。另在有赛后排名分和本桌变动的数据中，以两者之差估算赛前排名分，取这 300 个座位的最高四分之一（至少 1659.72）。这 75 个座位来自 55 桌、32 名玩家，终分均值 185.787，有 1,091 手通过上述检查。该分组包含同一玩家的多次出场。产物为 `human-prefix-token-observed`、`human-prefix-asteroid` 与 `reference/harness/token-payment-expert-seats.py`。

人类选择日蚀号小行星船格的 81 次中，70 次手中没有可用盖亚机。在这 81 个局面，固定人类实际支付与选点，然后把所有座位交回上版 AI；相对由 AI 全程选择，行动者终分 +0.457 ± 1.934 VP（按原桌聚类，49 桌）。同一口径 65 次普通小行星矿为 −0.092 ± 1.255（38 桌）。把 AI 原选的日蚀号建矿换成同格可付的普通建矿，35 个原生开局一次都没有触发。只把日蚀号建矿的行动基础分从 6 调到普通矿的 10，同一批 35 局 −0.0286 ± 0.6958 VP/座。两项没有进入生产。见 `human-asteroid-source-forks`、`asteroid-same-source-paid-pilot`、`asteroid-ordinary-mine-base-pilot`。

### 被动充能的实充步数

从原先 3,337 手的响应队列中，还原 1,541 个被动充能选择。逐次以接受该邀约的实际 VP 支出核对旧估价的成本，其中 79 次少算。46 次显示为免费、实际付 1 VP，16 次从 1 算到 2，11 次从 2 算到 3，5 次从 1 算到 3，另 1 次从 3 算到 4。I 区只有一枚普通魔豆时，一次足够大的邀约可以先将它推入 II，再推入 III；直接数未充满的魔豆会漏掉一步。新报价 `passiveChargeQuote` 在玩家副本上调用与接受邀约相同的结算函数，处理可付 VP、Taklons 首府先拿的新豆与脑石。行动栏显示与启发式 v2 系列评分共用该报价。引擎实际响应还按原口径执行。产物为 `human-passive-charge-cost`。

### 在支付魔豆前兑现可用魔力

对于已选定的 LF 组联邦、检视圣器、盖亚计划或登船（包括射程特技），比较两条实际执行结果。一条直接执行，另一条先按 1 魔力换 1 钱兑换，再执行同一主行动。只有 I、II、III、Gaia 以及脑石的终态全部相同且实际库存多钱才预先兑换，逐次到再换就损失魔力或钱封顶为止。保留飞船行动本身的印刷魔力费用。兑换与主行动之间沿用既有支付队列，正式服务器仍逐步检验合法性。该规则既能回收马上要交出的 III 区魔力，也能在登船充能前给即将充满的碗腾出位置。

最初原型试过在火星改造号即时盖亚时提前兑换，但没有预留行动格的 2 魔力；种子 38001 开始的五局组中断。那份目录及据其启动的批次不计入结论。修正后的隔离版本用新目录完整复跑。35 局核对到 107 次这样的行动，共多收 209 钱，其中 55 次组联邦、27 次普通登船、13 次圣器、7 次普通盖亚计划、5 次船格或特殊行动。只在 R6 开启，35 局 +0.0500 VP/座；全轮启用的现金规则为 +1.3929 ± 0.8170。更早的 `r4-discard-pilot` 在当时的估价下按资源单价从多种兑换中挑选，35 局 +0.007。这次的候选只换钱，并覆盖会立即补充魔力的登船。用例逐步经过实际枚举和 apply，校验三次换钱后的状态与直接拿圣器只差 3 钱，同时覆盖库存上限、较低魔力碗足付、保留船格费用。

### 组联邦时分开替换标记与布局

133 个可复现的人类组联邦决策来自 56 桌。两边都先执行同一段人类免费支付，一边再走人类主行动，一边由上版 AI 自选，后续各座都用同一 AI 打完。行动者终分差为 +1.805 ± 1.399 VP，全桌每座 +0.190 ± 0.357。人类实打的全部后续选择没有代入。87 个位置 AI 自己也要组联邦；在两种组合都能通过合法行动枚举时，保留 AI 的星球、卫星和支付，只改用人类的标记，行动者 +2.471 ± 1.586，全桌每座 +0.578 ± 0.451；只用人类的几何布局并保留 AI 标记，行动者 +0.207 ± 0.384，全桌每座 −0.057 ± 0.059。标准误按原桌聚类。这些结果涵盖能与引擎枚举唯一对应的形状。赛前排名分上四分位的相应子集仅有 21 个位置，单换标记的本人均值为 −1.857，未由此更改标记权重。产物为 `human-federation-choice-extended`。

### 联邦等行动前兑换与充能报价同时启用

每个原生开局均固定地图、种族和座位；以下差值和标准误先对四座取均值，再按不同开局计算。27001/36001/38001 共 90 局的配对差为 −0.002778，73101 的另外 100 局为 +0.570000。

| 四人 LF | 局数 | 上版 VP/座 | 本版 VP/座 | 配对差及按桌标准误 | 本版普通联邦/座 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 固定 7001/9001/11001/12001 | 80 | 102.746875 | 103.087500 | +0.340625 ± 0.552580 | 1.603125 |
| 含固定组的常用种子 | 270 | 101.224074 | 101.535185 | +0.311111 ± 0.275821 | 1.581481 |
| 107101–107300 | 200 | 100.258750 | 100.980000 | +0.721250 ± 0.273099 | 1.570000 |
| 113101–113260 | 160 | 100.759375 | 101.590625 | +0.831250 ± 0.328517 | 1.531250 |
| 以上 630 个不同开局 | 630 | 100.799603 | 101.373016 | +0.573413 ± 0.168665 | 1.565079 |

后两个验证组 360 局合计 +0.770139 ± 0.210286；其中 160 局另跑两新两旧并互换座位，按同一座位比较为 +0.629688 ± 0.382582。该 160 局的全新版座位终分与联邦数由正式 benchmark 入口逐座复核。只加入现金规则时，在常用 270 局和另外 200 局上的增量依次为 +0.299074 / +0.632500；再加入充能报价修正分别 +0.012037 / +0.088750。固定 80 局相对项目最初的 89.415625 高 13.671875，距 147.926 尚差 44.838500。

| 人类轮首起算到终局，各 78 桌 | 上版 VP/座 | 本版 VP/座 | 配对差及按桌标准误 |
| --- | ---: | ---: | ---: |
| R2 | 118.679487 | 120.083333 | +1.403846 ± 0.700546 |
| R3 | 128.660256 | 130.657051 | +1.996795 ± 0.700416 |
| R4 | 140.028846 | 141.288462 | +1.259615 ± 0.437304 |
| R5 | 153.717949 | 154.307692 | +0.589744 ± 0.262863 |
| R6 | 162.525641 | 162.961538 | +0.435897 ± 0.117772 |

同桌各轮相关，后期接管含人类已取得的分数和布局。赛前排名分上四分位的 75 个原座位从 R2 至 R6 接管，五组配对差依次为 +0.307、+0.627、−1.573、+1.400、+0.200。R4 的全桌增益没有延续到该子集。

在原版轨迹的 20 个种子上交替调用同一座位的新旧 AI，共 7,707 个决策，71 处选择不同；旧版与新版累计决策 CPU 用时为 64.276 与 63.597 秒。另以正常 apply 合法性检查打完基础版 2/3/4 人与 LF 2/3 人各四局，三个基础组沿本版轨迹均选同一行动，两个 LF 组分别有 5、13 处分歧。报告脚本 `reference/harness/token-payment-final-metrics.py`，原生、自弈换座、人类接管和计时产物分别在 `token-payment-official-*`、`token-payment-cash-duel-113101`、`token-payment-human-final` 与 `token-payment-speed`。

### 四充科技片与研究升三级前的兑换

在可逐手还原的 4,726 手人类行动里，筛选本来能直接执行、会支付魔豆或充能的主行动。1,135 个位置符合条件。在其中 41 次，人类在主行动前最后一段货币兑换中，先用 III 区魔力换钱；逐枚执行后与直接做同一主行动比较，有 44 钱可以在各魔力区及脑石完全相同的情况下获得。这 41 次含 16 次使用四充科技片和 9 次直接推进研究。计数只纳入兑换前就付得起的主行动，以及连续位于这段兑换开头的钱币兑换。还原及逐步核验见 `human-charge-when-paying`。

在上节中间版本之上，生产 AI 增加两种候选：已选用四充科技片，以及已选行动会使任一研究轨从二级升到三级。升轨入口包含普通研究、建筑升级拿科技和船格等。两种候选沿用相同的实际结算检查，库存钱必须逐枚净增，并为行动格预留强制魔力费用。已选行动和原支付路径依次经过正常合法枚举。定向用例涵盖升三级的充能、其他等级的排除、四充片的完整执行和行动后魔力状态。

单独加这两种候选，常用 270 局 +0.485185 ± 0.182412 VP/座，107101 组 200 局 +0.041250 ± 0.221460，113101 组 160 局 +0.535937 ± 0.203532，合计 630 局 +0.357143 ± 0.117296。另用 114101–114220 的新种子只对这部分增量作检验，120 局全座自弈 +0.160417 ± 0.216644，两新两旧同座互换 −0.183333 ± 0.270156。这部分改动的独立混打未测出增益。数据在 `charge-research-cash-native-*` 和 `charge-research-cash-duel-114101`。

### 人类推迟组联邦的局面

在 4,726 个已核对动作上，先执行人类同手的免费支付，再询问引擎该座位的最低卫星数。1,510 次此时能组联邦。上版 AI 与人类都立即组的有 87 次、都选择其他行动 917 次、仅人类立即组 46 次、仅 AI 立即组 460 次。最后这 460 次中，人类行动后仍可用同样或更少卫星组联邦的有 452 次。人类最常改做建矿 49 次、研究 49 次、升贸易站 44 次、使用四充片 41 次和 Pass 33 次。这里的行动后报价仅检验版图、卫星预算和标记供应；它不保证玩家在 Pass 后本轮还有下一手。原始数据在 `human-available-federation-timing`。

从上述 452 个分歧中，每桌每轮只取最早的一次，共 152 个位置、69 桌。分别执行上版 AI 的联邦行动和人类原选行动，随后四座都交给同一上版 AI 打到终局。选择人类那一步的行动者平均 −1.993 ± 1.150 VP，全桌每座 −0.525 ± 0.465，标准误按原桌聚类。事前高分组有 33 个位置、21 桌，本人 −1.273 ± 2.571，全桌每座 +0.455 ± 1.212。152 个位置里，先普通建矿的 12 次本人 +7.333 ± 4.520，全桌每座 +3.604 ± 1.371；先取 7 钱的 15 次本人 +5.667 ± 3.748，全桌每座 +1.300 ± 1.687；先升贸易站的 15 次本人 −7.200 ± 4.709。上述分组样本量小，同一人类原局后续的计划没有带入。原始数据在 `human-federation-defer-forks`。

### 正式版本与上版的最终对照

| 四人 LF 全座自弈 | 不同开局 | 上版 VP/座 | 新版 VP/座 | 配对差与标准误 | 新版普通联邦/座 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 项目固定组 | 80 | 102.746875 | 103.443750 | +0.696875 ± 0.559100 | 1.637500 |
| 所有常用种子（含固定组） | 270 | 101.224074 | 102.020370 | +0.796296 ± 0.302305 | 1.590741 |
| 107101–107300 | 200 | 100.258750 | 101.021250 | +0.762500 ± 0.316410 | 1.575000 |
| 113101–113260 | 160 | 100.759375 | 102.126563 | +1.367188 ± 0.344372 | 1.551562 |
| 最后留出的 115101–115220 | 120 | 99.806250 | 100.818750 | +1.012500 ± 0.435661 | 1.535417 |
| 四组去重合计 | 750 | 100.640667 | 101.584333 | +0.943667 ± 0.170818 | 1.569333 |

最后留出的 120 桌同时做了两新两旧的同座互换，按开局配对为 +0.891667 ± 0.567847 分/座。固定组普通联邦从 1.578125 到 1.637500，高级片 0.519 到 0.528，探船 2.016 到 2.028，前三轮科技片 2.163 到 2.178。固定组从本项目 89.415625 基线累计提高 14.028125，距人类均分减 20 的 147.926 仍差 44.482250。在 630 个原生种子上，正式 benchmark 与隔离的开发版本逐座核对终分、发展画像、胜者、行动步数和决策数，全部相同。

| 从人类轮首接管至终局，各 78 桌 | 上版 VP/座 | 新版 VP/座 | 配对差及按桌标准误 |
| --- | ---: | ---: | ---: |
| R2 | 118.679487 | 120.951923 | +2.272436 ± 0.774911 |
| R3 | 128.660256 | 131.618590 | +2.958333 ± 0.718992 |
| R4 | 140.028846 | 141.740385 | +1.711538 ± 0.460907 |
| R5 | 153.717949 | 154.858974 | +1.141026 ± 0.277672 |
| R6 | 162.525641 | 163.192308 | +0.666667 ± 0.153402 |

单看 75 个赛前排名分上四分位的座位，同样五个轮首的新旧差依次为 −0.1733 / +2.3067 / +0.6267 / +2.1333 / +0.6800。该组在 300 个可计算赛前排名分的座位中选出（阈值 1659.72，来自 55 桌、32 名玩家，人类原局平均 185.7867）。其 262 次可核对的相关行动里有 12 次采用可回收的换钱，共 12 钱，来自 10 桌。同时看全部 78 桌，让人类先打完 R4 再用新版接管，比在 R4 轮首即交给新版的终分高 13.119 ± 0.808；75 桌提高。这个差值包含人类整轮的全部选择。

20 个固定开局，沿上版轨迹逐决策交替调用两个版本，7,707 次选择中有 115 处不同；旧 / 新决策调用累计 CPU 70.587 / 70.102 秒。基础版 2/3/4 人、LF 2/3 人各用常规合法性检查跑完四局，沿新版轨迹基础三组的全部选择相同，LF 两组分别有 9 和 17 处分歧。全仓类型检查与 62 个测试文件、932 项测试均通过。汇总脚本 `reference/harness/power-cash-final-report.py`；正式原生、换座、人类接管、计时与变体分别在 `power-cash-official-*`、`power-cash-official-duel-115101`、`power-cash-human-final`、`power-cash-speed` 与 `power-cash-variants`。

另补同一批 78 桌的第一轮，起点在真人选族、放完起始建筑、拿完推进片且已结算首轮收入之后。逐桌各自从首个普通行动开始打完整局，上版 107.560897，新版 109.176282，差 +1.615385 ± 0.497950 VP/座。75 个赛前高分座位的同座差为 +3.000。首轮另外验出 1,494 手可连续重放且有行动后公开面板核对的普通主行动，来自 75 桌，含高分座位的 356 手。与后五轮的 4,726 手合计 6,220 手、其中高分座位 1,447 手。数据在 `power-cash-human-r1-{roots,old,new}` 与 `human-prefix-r1-asteroid`。

针对人类先拿 7 钱的分歧，另在隔离版中仅调整这种先后顺序：AI 原本要花卫星组联邦，付完会失去使用公共 7 钱格的能力，当前可拿足 7 钱，且先拿钱后原选联邦标记仍有供应、卫星需求不增。35 个原生种子触发 10 次，实际每座均分 −0.350 ± 0.333。保留原先联邦决策。试验在 `federation-seven-credit-pilot`。

把先建普通矿的分歧从“每桌每轮最早的一次”扩大至所有能保留原卫星预算的局面，共 49 次、32 桌。当时先执行人类建矿的行动者 +1.469 ± 1.863 VP，全桌每座 +1.250 ± 0.888；其中卫星需求严格减少的 10 次本人 +5.400 ± 3.683，卫星数相等的 39 次本人 +0.462 ± 2.106。此前 12 次的终分在重跑中逐项一致。按其他未 Pass 玩家当前能否付得起同一格普通矿拆分，16 个存在竞争的落点本人 −3.438 ± 2.543，33 个其余落点 +3.848 ± 2.467。这个判定只检查普通建矿费用，不含飞船或特殊行动。数据在 `human-federation-mine-{forks,threat}`。

首轮可还原的 61 个高分座位（46 桌）就各自第一手分别比较。两支从同一根出发，一支走高手当手实际免费支付和主行动，一支用当前生产 AI 自选，其余手都交给该 AI。15 个座位的首段完全相同；全部 61 个位置的行动者 −1.541 ± 3.324 VP，全桌每座 −1.037 ± 0.837。43 人首手升贸易站，其中双方同选升站的 14 人终分均相同；另 29 人的原 AI 选其他行动，只换成高手这手，本人 −10.034 ± 5.270，全桌每座 −2.095 ± 1.639。标准误按桌聚类。这项试验测的是单手接续到现有 AI 的表现。由人类实打整个首轮再接管，同一批 78 桌终分比从首轮开头接管高 11.776 ± 1.411。数据在 `human-expert-r1-first-forks` 和 `power-cash-human-r1-new`。

在同时能连续还原首轮前 16 个全桌普通主行动的 43 桌，分别执行人类前 4/8/12/16 手，含各手的免费行动和已核对的充能响应，再把全部座位交回当前生产 AI。与同桌从开头即接管相比，终分每座依次 −2.727 ± 1.589、+0.180 ± 1.463、+1.285 ± 1.521、+1.860 ± 1.889。若按各检查点全部可核验的桌分别计，样本数为 61/55/47/43，上述差值为 −2.025 / +0.036 / +1.170 / +1.860。这里按全桌轮流行动数截断，各座实际走了几手由真实回放决定。数据在 `power-cash-r1-segments`。

上述 43 桌让人类打完整个首轮再交给 AI，比同桌第 16 手后即交给 AI 的终分高 9.052 ± 1.811。对两条路径进入第二轮、收入与盖亚阶段都已结算的同座局面作比较。人类路径每座多 0.227 ± 0.040 张标准科技片、0.471 ± 0.066 个研究等级、0.372 个在图上的矿、0.134 个首府和 0.064 个学院，少 0.250 个贸易站和 0.116 个实验室。库存钱少 2.273，矿多 0.453，QIC 多 0.256。届时只按版图即时结算，人类路径反而低 0.326 ± 0.727 VP。这些是同一段人类行动的联合结果。逐座结果在 `power-cash-r1-development`。

另测前四轮“先建便宜的普通矿，再花相同卫星组联邦”：要求普通矿实扣最多 1 矿 2 钱、零 QIC、零付费转化步且建设后原标记可取。相对当前正式版本，35 局仅一桌终分改变，+0.0500 ± 0.0500；另 200 局 +0.1150 ± 0.1087。新抽 116101–116220 的 120 局自弈 +0.0771 ± 0.1003，同座互换 +0.1021 ± 0.1248，两种比较都各只有两桌终分不同。355 个不同开局合计 +0.0958 ± 0.0700。该候选仍处于实验状态。原始数据在 `cheap-mine-before-federation-{pilot,107101,duel-116101}`。

再用逐座标准片持有量的净增交叉核对 BGA `notifyGainTech` 来源，43 桌中有 41 桌四座都能对齐。共同起点后到第二轮轮首，实盘共新拿 121 张标准片，AI 为 84 张。可比的直接来源中，人类 / AI 用叛乱号 3 QIC 拿片为 20 / 11 张、用暮光号贸易站升实验室为 13 / 5 张、普通升学院为 26 / 15 张、普通升实验室为 43 / 50 张。余下还包括其他来源和待决结算。这一拆分说明上述标准片差距落在哪些行动上；不能把单次拿片直接折算成最终 VP。数据在 `power-cash-r1-tech-sources`。

### 同一张人类地图上分离起始建筑与推进片

从 78 桌 BGA 四人 LF 对局重建放置第一座建筑之前的局面。按实盘顺序逐手使用引擎合法行动完成 setup，并按玩家 ID 核对所有建筑的格子、类型和推进片，78 桌均相符。随后交叉替换四个座位的建筑布局和推进片选择，各跑四局，setup 后全部决策交给上版生产 AI。包括首轮收入顺序、Tinkering 和首个普通行动。每桌的地图、种族、顺位、供应均固定。

| 起始建筑选择 | 推进片选择 | 78 桌终分 VP/座 | R1 用叛乱号拿片的桌数 |
| --- | --- | ---: | ---: |
| 人类 | 人类 | 109.4776 | 4 |
| 人类 | AI | 109.0096 | 3 |
| AI | 人类 | 104.8942 | 1 |
| AI | AI | 105.7308 | 1 |

使用人类推进片时，人类布局比 AI 布局高 4.5833 ± 1.2506 VP/座。使用 AI 推进片时高 3.2788 ± 1.2319。两种布局下只换人类推进片的差值分别为 +0.4679 ± 0.9623、−0.8365 ± 1.1186。单看赛前排名上四分位的 75 个座位，换成人类布局后自己的差值依次为 +5.9067 ± 3.1763、+6.4400 ± 2.7657。这里四个位置一起改变，高分座位的标准误按桌聚类。

用每个座位最近的自家起始建筑到各船计算距离，人类布局平均 3.883 格，AI 布局 5.438 格。两格内的船分别有 1.212、0.660 艘，普通登叛乱号平均补程费 1.596、2.298 QIC。起始建筑两格内已有对手的比例分别是 66.1%、74.7%。另在 100 个原生开局，AI 的叛乱号补程费均值为 2.675 QIC。按两组地图分别从同类印刷星球等概率抽取同数量的起始格，原生、人类地图的费用均值分别为 2.497、2.332 QIC。这是几何参照，未模拟对手顺位及抢点。重建、交叉分支、几何画像见 `ship-setup-position-roots`、`ship-setup-factorial`、`ship-setup-profile.py`、`ship-setup-opportunity-{native,human}`。

### 首轮科技来源与实付 QIC

首轮 1,494 手可逐手核验的主行动中，选出 36 桌、64 手人类用叛乱号拿板、暮光号升级实验室或普通升级学院的局面。从人类开始支付之前分支，分别执行实盘支付和主行动、实盘支付后由 AI 从同一购买来源选片/升轨/位置、以及完全由 AI 自选。之后都由相同 AI 打到终局。表中为相对完全自选的行动者终分差，标准误按桌聚类。

| 购买来源 | 手数 | 人类支付及实际选择 | 人类支付、AI 选该来源内的动作 |
| --- | ---: | ---: | ---: |
| 叛乱号 3 QIC 拿板 | 29 | +2.55 ± 5.15 | +8.45 ± 4.50 |
| 暮光号贸易站升实验室 | 16 | −9.75 ± 7.46 | +5.25 ± 3.79 |
| 普通升 AC1 | 18 | −10.78 ± 5.47 | 0.00 ± 1.45 |
| 普通升 AC2 | 1 | +33 | +26 |

叛乱号的 29 个买家里，19 人首轮开头有 2 QIC，8 人有 1 QIC，2 人有 3 QIC。在完全相同的首轮开头，用生产 AI 打到买家同一第几次普通行动，若 AI 更早 Pass 则取其 Pass。人类在拿片动作前平均有 3.034 QIC，29 人均已登船。AI 在对应时点有 0.897 QIC，6 人已登船，1 人有至少 3 QIC，2 人已到 Pass。逐次核算之前的实际库存变化，买家普通建矿合计净花 1 QIC，AI 花 22。人类通过叛乱号 2 知兑换共净得 9 QIC，通过普通导航研究得 8，通过实验室升导航的整步结算得 9。AI 对应的三个来源分别得 0、6、0 QIC。该比较按实盘最终拿到船上科技片选人。另取 117101–117200 的 100 个原生开局，共 400 座，首轮已经能直接支付该船格的普通决策只遇到 1 次，AI 当即拿片。数据在 `r1-tech-payment-forks`、`r1-tech-currency-ledger`、`ship-round-one-cashflow` 和 `ship-approach-r1-native`。

只按节省的叛乱号补程费给起始建筑加分，以半个或一个 QIC 估价单位折算，35 个开局相对上版分别 −0.650、−1.529 VP/座。估计未来邻近对手起始建筑出现的概率，按贸易站折扣或邻居数折算，分别 −2.079、−2.821。只改局部支付，允许为眼前的叛乱号科技或暮光号实验室烧豆/兑换，35 局 +0.157 ± 0.906，另 100 局 −0.115 ± 0.413。单开叛乱号或暮光号在该 100 局分别 +0.050 ± 0.331、−0.020 ± 0.308。交换两项仍可执行的行动顺序，35 局逐座终分均相同。

只在原选研究或同一次升级拿片有替代升轨时，验证换升导航/人工智能轨能独有地打开叛乱号购片机会。费用和登船均按实际行动结算。直接获取机会的版本在 300 局 +0.1242 ± 0.0802，换到第三个 QIC 才能拿片的扩展版 +0.0300 ± 0.1938。直接版另取 119101–119220，120 局自弈 +0.1979 ± 0.1667，同座位新旧对换 −0.0979 ± 0.2433。两种升轨方式均保留作实验。数据在 `rebellion-track-window-*`、`tech-source-*`、`setup-rebellion-fee-*` 和 `setup-future-neighbors-*`。

### 末轮付分充能的终局资源报价

LF 第六轮接受邀约时，用引擎实际会移动的魔豆、脑石、Taklons 首府新豆和实付 VP，比较充能前后可结算的资源分。若资源分增量已经覆盖费用则接受。若未回本且当下能直接花的魔力没有增加，则拒绝。其余邀约沿用现有阶段估价。这只需复制玩家的魔力状态与统计，和实际响应共享同一个结算函数。定向覆盖无可花魔力、终局烧豆恰好回本、可以立即花魔力、免费邀约，以及第五轮原有行为。

从完整盘面核验的 256 次人类末轮响应中，原生产 AI 愿付分、充后可花魔力不变且资源分不回本的有 41 次。实盘 21 次接受，20 次拒绝。从这 41 个现场分别强制拒绝与接受，之后交还同一 AI，拒绝一方的行动者终分 +0.293 ± 0.575。另在 35 个原生局对照三种报价，完全按即时资源分决策为 −0.0143 ± 0.1827，只增加确定回本的接受为 0.000，保留直接可花魔力的旧估价并排除上述亏分邀约为 +0.1429 ± 0.0609。后者随后进入大样本验证。

隔离候选在 630 个不重复的原生开局全 AI 自弈，均分从 101.730159 到 101.828968，配对 +0.098810 ± 0.019668，204 桌终分有变化。相同旧轨迹的 20 局交替调用新旧决策器，7,973 次选择中有 9 处不同，决策调用累计 CPU 分别为旧 74.060 秒、新 73.543 秒。基础版 2/3/4 人、LF 2/3 人各跑 4 局，正常合法性检查均打到终局，这 20 局沿新轨迹的选择逐步相同。数据位于 `terminal-passive-human-forks`、`terminal-passive-noout-native-*`、`terminal-leech-speed`、`terminal-leech-variants`。

### 单座位起始布局与人类选址估价

进一步固定同桌三人的实盘建筑及全桌推进片，只让受测座位改用旧 AI 选址。从同一张未放建筑的地图开始打到终局，78 桌共 312 次。各次都保留其他人的后续实盘格，实际没有一手需要因此剔除合法候选。243 个座位最终摆出了不同布局。按同桌原来四人均用实盘布局的结果配对，保留该座位的人类选址，本人 +4.2147 ± 1.1781 VP，全桌每座 +1.6779 ± 0.6666。75 个赛前排名上四分位座位中有 58 人换点，本人 +6.6000 ± 2.2394，全桌每座 +2.2567 ± 1.0625。标准误均按桌聚类。数据在 `ship-setup-single-seat`。

用人类确实选的格子做监督标签，普通有母星种族的前两次放矿共得到 516 手、78 桌。对当时所有合法候选使用同一组 11 项几何量，包括与已放对手建筑的接触、附近母星和待开发星球、飞船覆盖，以及与自己前一个落点的距离。按桌分五组，使用带 L2 正则的条件逻辑回归，每桌的预测均来自其余四组。候选首选与实盘一致的次数由旧 AI 的 36.24% 提高到 59.11%。只在高分座位训练和交叉验证，128 手、49 桌，38.28% 到 62.50%。玩家可能参加多桌，分组按桌划分。放回原 78 张地图时每桌仍用该桌留出的模型，其他种族、额外放置、推进片与开局后的动作都交给旧 AI。每座终分相对原 AI 选址 +1.8526 ± 1.0871，距全桌采用人类布局另差 1.4263 ± 1.0387。按穿梭机数量取最近几艘船、计算平均补程费的候选在这 78 张地图上 +1.1058 ± 1.1581。数据在 `setup-human-{options,all-heldout.json,heldout-play}`、`setup-fleet-human-play`。

### 舰队补程费与首轮的实际支出

在每个候选起始建筑格，把该格加入本方已有射程起点，用当前基础射程算到各艘船的普通补程费。按本局穿梭机数取费用最低的两艘或三艘，平均费用乘原有 QIC 单价，从原起始建筑估价中扣除。已放的两个建筑可以各自覆盖不同的船。首、次起始建筑与两人局的取船数有独立构造回归。

73101–73200 的 100 个相同开局，放置完成后每座最近三艘船的平均普通补程费从 2.1433 降到 1.4192 QIC。首轮实际登船从每座 0.710 增到 1.085 艘。首轮用于登船的净 QIC 支出从 0.4075 到 0.4850，用于普通建矿的净 QIC 支出从 0.6675 到 0.6900。同期新增标准片从 0.9075 到 0.8775，叛乱号首轮购片共从 2 次到 1 次。数据在 `ship-setup-fleet-profile`。

另根据 29 个实盘买家的开支试验了一个更窄的决策。原定建矿、特殊建矿或探索要花 QIC，而且会失去已可执行的叛乱号购片路线时，尝试先登船或先用船上 2 知兑换，沿途费用与拿片都用引擎校验。35 个开局 +0.4929 ± 0.3857，另 100 局 −0.0050 ± 0.2005、200 局 +0.2650 ± 0.1435。后 300 局合计 +0.1750 ± 0.1167。把可先升导航/人工智能或升级拿 QIC 片也纳入，35 个开局相对上述候选只有一桌终分不同，增量 +0.1071 ± 0.1071。两种购片路线均保留作实验。数据在 `hold-qic-ship-tech-{dock,funded}-*`。

单看末轮充能，再取 118101–118260 的 160 个开局与 121101–121400 的 300 个开局，纯自弈相对上版分别 +0.0797 ± 0.0625、+0.0475 ± 0.0313。前者从头运行四臂，后者共用原版到第六轮的完全相同前缀，再分别运行四臂。与前述 630 局合并，1,090 个不同种子的均分从 101.5344 到 101.6163，差 +0.0819 ± 0.0169。新抽的 460 局两新两旧互换每个座位，差 +0.0190 ± 0.0480。对 78 桌人类对局分别从 R1–R6 轮首接管，各轮配对差为 −0.0288、+0.1122、+0.0962、+0.0769、+0.2276、−0.0321。所有改动只发生在第六轮，轮首不同会使 AI 抵达不同的末轮盘面。原始数据在 `terminal-passive-noout-mixed-118101`、`terminal-leech-prefix-mixed-121101` 与 `terminal-leech-human{,-r1}`。

### 正式采用舰队补程估价与末轮充能报价

两项均进入 `builtin:eval`。下表按相同种子、相同种族与座位，从 setup 自弈至终局。每个种子只算一次，每行给出新旧 VP/座及按桌配对标准误。

| 开局 | 桌数 | 旧 VP/座 | 新 VP/座 | 配对差 ± 标准误 | 新普通联邦/座 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 固定池 | 80 | 103.443750 | 104.134375 | +0.690625 ± 0.926665 | 1.668750 |
| 27001、36001、38001 组 | 90 | 100.769444 | 103.375000 | +2.605556 ± 1.100498 | 1.661111 |
| 73101–73200 | 100 | 102.007500 | 101.872500 | −0.135000 ± 1.047040 | 1.680000 |
| 107101–107300 | 200 | 101.021250 | 104.683750 | +3.662500 ± 0.709286 | 1.615000 |
| 113101–113260 | 160 | 102.126563 | 102.765625 | +0.639062 ± 0.738805 | 1.595312 |
| 新留出 122101–122220 | 120 | 103.318750 | 104.660417 | +1.341667 ± 0.926382 | 1.606250 |
| 去重合计 | 750 | 101.984333 | 103.680333 | **+1.696000 ± 0.361972** | **1.629333** |

750 局的旧版普通联邦/座为 1.574000。最后 120 个新开局另以两新两旧混坐，逐种子对调同一个座位，合并版 +4.350000 ± 1.239220 VP/座，只改舰队选址 +4.310417 ± 1.240828。660 个同时有两项消融数据的开局，舰队选址相对旧版 +1.468182 ± 0.385139，在该选址基础上加末轮充能 +0.103788 ± 0.024603。两种开关都保留在生产配置中，阶段目标 147.926 比固定基线高 43.791625。

用全部人类样本拟合的选址估价在另外 300 个原生开局相对旧版 +1.824167 ± 0.559873。最后新抽的 120 局相对旧版 +0.679167 ± 0.950040，相对只算舰队补程的策略 −0.675000 ± 0.863351。直接与后者两两混坐换座 +0.058333 ± 1.176631。生产采用无需拟合系数的舰队补程规则，人类选址模型保留作对照。

有完整发展画像的 630 个开局，终局平均探船 1.9881 → 2.3726、高级片 0.5099 → 0.5460、研究等级总和 12.1746 → 12.3079。前三轮累计标准片 2.1472 → 2.2139、普通联邦 0.6802 → 0.7071、高级片 0.0254 → 0.0266。固定 80 局对应终局探船 2.0281 → 2.4219、高级片 0.5281 → 0.5719、前三轮科技片 2.1781 → 2.2406。

在旧版轨迹上逐手交替计时，20 局、7,973 次决策，新旧有 99 处选择不同，累计 CPU 旧 76.036 秒、新 75.879 秒。基础版 2/3/4 人与 LF 2/3 人各用正常合法性检查跑完 4 局。基础三组沿新版轨迹选择逐手相同，LF 两组分别有 5 和 11 处分歧。隔离候选与工作区引擎、协议和 AI 的 TS 源码逐文件核对，仅有注释差异。工作区常规 benchmark 另跑 170 局，其中与隔离候选重叠的 80 局，逐座终分、画像、胜者、步数和决策数全部一致。只开末轮充能的旧中间版本也已在 630 局逐项复核。全仓类型检查、62 个测试文件共 939 项测试与 `git diff --check` 通过。正式汇总脚本为 `reference/harness/fleet-range-final-report.py`，数据见 `fleet-range-official-*`、`setup-fleet-combined-native-*`、`setup-combined-final-mixed-122101`、`setup-learned-fleet-mixed-122101`。

## 2026-12-01 早期高级片的取得条件与实盘反事实

以 104.134375 VP 的生产版从 78 桌四人 LF 的真实首轮行动阶段开始接管。地图、座位、起始建筑、推进片和已结算的首轮收入相同。下表对照每轮首 312 个座位的实盘和 AI 局面。“资格齐备”限尚未取得首张高级片的座位，要求有可翻联邦标记、未覆盖的标准片和至少一个符合轨道或扩展条条件的现存高级槽。此处未要求能立即支付买片行动。

| 轮首 | 已有高级片，人类 / AI | 首张资格齐备，人类 / AI | 持有可覆盖的一次性标准片，人类 / AI |
| --- | ---: | ---: | ---: |
| R2 | 2 / 0 | 2 / 3 | 107 / 14 |
| R3 | 12 / 1 | 35 / 30 | 172 / 95 |
| R4 | 73 / 4 | 97 / 122 | 183 / 228 |
| R5 | 153 / 27 | 91 / 153 | — |

首轮人类获四充科技片 112 座、1 矿 1 QIC 片 74 座；AI 分别为 0 和 1。R3 轮首已经具备首张高级片资格的人类座位中，28/35 有一次性片可盖，AI 为 16/30。到 R4 轮首，该比例为 73/97 和 94/122。前期标准片组合的差距随轮次变化。AI 第四轮初的闲置门票多于实盘。

在可逐手核验的实盘前缀中，找出 51 次人类实际拿了高级片、同一购买来源和同一建筑位置也能拿标准片的行动。固定该手的实际免费支付，用生产估价分别选该来源内的高级和标准选项，再由同一 AI 打到终局。51 次涉及 39 桌，高级相对标准的行动者终分差 +3.275 ± 2.937 VP。前三轮的 19 次涉及 15 桌，差值 +12.632 ± 4.721；实盘原动作相对完全让 AI 自选为 +9.316 ± 4.798。赛前排名上四分位玩家有 14 例，实盘原动作相对 AI 自选为 +13.286 ± 3.883，但由 AI 在该来源内选高级片相对 AI 自选仅 +2.000 ± 4.713。这里与下文的分支标准误按原桌聚类。19 张早期高级片有 7 张按事件计分、6 张按 Pass 计分、6 张是私人资源行动；18/19 盖掉的是已结算的一次性标准片，其中 10 张为 1 矿 1 QIC，5 张为 1 矿 3 知。

同样的分支若取 AI 实际决定拿标准片、却合法可拿高级片的首次机会，结论不同。在上述实盘布局上由 AI 自己走出的路径，前三轮 42 处强制改高级片，行动者 −7.738 ± 2.964；另 100 个原生开局（123101 起）有 38 处，−1.316 ± 2.970。原生组若盖一次性片，18 处为 +7.222 ± 3.545；盖持续片的 20 处为 −9.000 ± 3.934。实盘布局接管组中盖一次性片的 22 处仍为 −3.182 ± 3.610。两种抽样分别取自人类选了高级片和 AI 放弃高级片的局面，不能据前者给所有早期高级片加分。

另从 53 桌 170 次可重放的人类首轮标准片购买出发，固定已付费用、升级位置或船格，分别自由选片与轨道、固定人类片选轨道、固定人类轨道选片。相对全部交给当前估价，固定人类片的行动者 −4.559 ± 2.005，固定人类轨道 +1.324 ± 1.679，片和轨道都用实盘选择 −4.212 ± 2.128。32 次人类选 1 矿 1 QIC 时，固定该片为 −9.938 ± 4.148。59 次选四充片为 −3.542 ± 4.125。该对照只考察与既有 AI 后续打法的配合。一局中的多次购买分别从各自实盘根分支。

原始配对与复算分别在 `early-advanced-cover-portfolio`、`early-advanced-source-forks`、`early-advanced-ai-skip-{human,native}`、`first-standard-cover-forks` 和 `reference/harness/{early-advanced-report,early-advanced-skip-report,advanced-cover-mix,standard-cover-final-report}.py`。

### 首轮拿资源片后再走一至三手

另取 39 桌 81 个座位。每座取首个符合条件的购买点，要求人类选了四充片、1 矿 1 QIC 或 1 矿 3 知片，AI 在同一购买来源与位置选出的片或轨道不同，并且回放里至少还有一次已核验的本人主行动。两臂均从原局同一手已付款的局面出发，先选人类或 AI 的片和轨道。随后让三位对手立刻由同一生产版 AI 接管，对本座分别尝试接入零、一、最多三手人类原行动。每手含原免费支付，每一步都通过当时的合法枚举，遇到第一笔不可执行就把余下行动交回 AI。所有分支均打到终局。研究使用改动前冻结的 104.134375 版本。

| 本座终分差，VP ± 按桌聚类标准误 | 只接下一手 | 最多接三手 |
| --- | ---: | ---: |
| 人类选片升轨后续走实盘，相对只用人类首手 | +6.444 ± 2.851 | +9.741 ± 3.263 |
| AI 选片升轨后续走实盘，相对只用 AI 首手 | +0.481 ± 2.191 | −0.136 ± 2.019 |
| 人类首手加后续，相对完全交给 AI 选片、升轨和后续 | +0.679 ± 3.205 | +3.975 ± 3.108 |

在该子集里，只用人类首手相对 AI 首手为 −5.765 ± 3.326。拿人类选的片并走对应轨道，74/81 座接得上实盘下一手，43 座接满三手。用 AI 的片和轨道则为 51/81 和 11/81。前一组的下一手含研究 14 次、登船 12 次、用四充片 12 次。赛前排名上四分位子集仅 26 座、18 桌，最多三手相对只用人类首手为 +9.154 ± 6.654，相对全 AI 为 +4.269 ± 6.438。两臂都读取了后续实盘行动，这些分支只用于定位估价缺口。数据在 `first-standard-{one,own}-confirmed`，复算为 `reference/harness/first-standard-confirmed-report.py`。

逐项检查实盘下一手仍合法的 74 个选片分支，AI 自行操作时只有 7 个能复现整笔支付和主行动。11 个下一手普通登船且仍可执行的局面，按人类选船登船后由 AI 打完，相对在该处也由 AI 决策，本人 +14.455 ± 7.356。扩大到所有连续核验过的首轮前缀，每座取第一次普通登船，得到 62 桌、162 座。在同一已付免费成本的实盘局面里，AI 自行决定主行动时只有 14 次直接登船，但强制人类该次登船，本人 −1.154 ± 1.824；让 AI 自选一艘船强制登船，则 −1.556 ± 1.652。两种选船有 108/162 次相同。赛前高分组 38 座，按实盘登船 −1.579 ± 3.654。162 座中只有 9 座是前一手刚购上述三种资源片，该组 +4.556 ± 8.037。这里以各座第一次可核验的普通登船抽样，与 81 个选片分支的取样点不同。数据在 `first-standard-next-choice`、`r1-human-first-dock-forks`，复算为 `reference/harness/r1-human-first-dock-report.py`。

### 早期估价的消融

- 从 124101 起的 80 个原生开局，记录真实落地行动发出的研究、建矿、地改、QIC 等计分事件。第三轮拿科技片后，至终局同座平均再推进研究 7.2 次，原估价为 2.4 次。用观察次数计算触发片购买收益，35 局每座 −0.4000；同时用于购买和持有估价为 −0.2286；仅持有为 +0.3000，另 100 局为 +0.0425 ± 0.1206。按剩余收益计早期仍可用的私人高级片，35 局 +0.2571，另 100 局 −0.0050 ± 0.132。数据在 `advanced-event-trace`、`advanced-trigger-*`、`held-advanced-*`。
- 同批取 60 桌拟合、20 桌留出，按发展数量预测以后各次 Pass 累计计分的单位数。训练/留出为 700/240 个拿片时点。留出上，联邦标记、实验室、星球种类、小行星、深空扇区的均方根误差分别从 4.18/3.98/11.37/5.12/4.06 降为 1.98/3.17/4.82/3.48/2.78。用于购买和持有估价的 35 局为 +0.3286 ± 0.7607，仅购买 −0.5429，仅持有 −0.2143。拟合目标是未来使用次数，原生自弈评估目标是终分。数据在 `pass-tile-forecast-*`，复算为 `pass-tile-calibrate.py`。
- 从可解锁高级片的局面估值中扣除最低的实际覆盖损失，35 局 +0.8714 ± 0.7353，另 100 局 +0.1125 ± 0.2807、200 局 +0.2600 ± 0.1794。只对已具备拿片资格或当下可支付的机会报价为 +0.0571、+0.0643。将首两轮发展计划的资源预留改按当前必须先盖的贸易站、实验室或最终建筑结算，35 局 +0.3000 ± 0.7321，另 100、200 局分别 +0.5900 ± 0.4939、+0.1875 ± 0.3707。数据在 `advanced-net-cover-*`、`opening-prerequisite-*`。
- 365 次实盘普通登船的 QIC 支出与地图、导航和射程来源逐手吻合。其中 89 次由同座刚增加射程起点，单独去掉新起点后有 34 次多付 1 QIC、3 次多付 2 QIC。把普通建矿直接按到船的成本节约估价，在 35 局按后几艘平均、只计首艘、只计新获访问分别 +0.2500、−0.4571、−0.2714。再实际执行候选矿、处理充能并检验下一主行动可登哪艘船，三个口径是 0、0、−0.0357。数据在 `human-mine-to-ship-cost`、`mine-fleet-marginal-*`、`board-after-mine-verified-*`。
- 第六轮已可负担的计分船格，本座先做别的主行动后，若已有对手登船且付得起，在可追踪到本座下次主行动或该船格被取走的实盘中，19/39 次被对手先取；无该类对手则是 7/67。120 个原生开局对应 90/360 和 2/433。原生组每桌首次机会直接改拿船格，64 座本人 +0.8125 ± 0.7234。按有资金竞争者的人数折减将来的船格收益，两种折扣在 35 局为 −0.7714、−0.3429；把叛乱号 2 知兑换也纳入末轮研究预算为 −0.6643。先领私人资源再报价需兑换的行动，相对下节采用的私人行动预算为 −0.0857 或 −0.0357。数据在 `closing-market-evidence-*`、`closing-ship-market-*`、`claim-before-purchase-*`。

### 正式采用 LF 第五、六轮的私人资源行动预算

原生产版在 Pass 前会兑现尚可使用的 Q 学院和资源科技片，但在比较两个收官方案时只看当前入库量。例如已有 1 QIC、已登陆火星改造号且有未用 Q 学院时，实际还付得起 2 QIC 的科技片计分格。新版先用引擎的资源收益结算把未用学院、未覆盖的四充片、给 5 钱 1 QIC / 3 矿 / 3 知的高级片计入临时库存，再比较研究、联邦、船格与余料。在第五轮预估下一轮时连同收入和盖亚阶段结算，并按新一轮刷新个人行动。当前已用、已覆盖、已 Pass 及游戏结束的状态分别处理。各族转换与上限沿用引擎，包括巴尔塔克学院给 4 钱、格伦星人建 Q 学院前将所得 QIC 转矿。私人行动仍占各自的一次主行动，期间对手可能抢先占用船格；估价没有模拟这些对手决策。

35 个小样只改 R6 为 −0.2786 ± 0.3016，只改 R5 的下一轮预测为 +0.0500 ± 0.4545，同时改为 +0.5929 ± 0.3996。扩样按同种子、同种族、同座位从 setup 打到终局。750 个既有开局每座 103.680333 → 104.141000，差 +0.460667 ± 0.130988，普通联邦 1.629333 → 1.629000。固定 80 局为 104.134375 → **104.481250**（+0.346875 ± 0.339469），普通联邦 1.668750 → 1.634375。其余 90、100、200、160、120 局各自的每座差为 +0.977778、+0.947500、+0.437500、+0.154688、+0.189583。另从 78 桌人类实盘的 R4、R5、R6 轮首分别交给两版 AI，至终局的每座差为 −0.0737 ± 0.4691、−0.1891 ± 0.4917、+0.0353 ± 0.2970。

另抽 320 个开局，在每个开局分别跑纯新、纯旧以及两新两旧互换座位，共四局。125101 起的 120 个种子，自弈每座差 +0.0229 ± 0.2902，混坐同座差 +0.3167 ± 0.4207。128101 起的 200 个分别为 +0.3500 ± 0.2625 和 +0.1763 ± 0.3811。合计 320 个新种子，自弈 +0.2273 ± 0.1968，混坐 +0.2289 ± 0.2853，混坐同座胜率差 −0.0781 ± 1.0351 个百分点，并列第一平分胜局。以上误差均为按桌配对标准误。合并全部 **1,070 个去重开局**，纯自弈每座 103.741589 → **104.132477**，增量 **+0.390888 ± 0.109053 VP**，普通联邦增量 +0.000701 ± 0.004539。固定池距 147.926 的阶段参照还差 43.444750 VP。

工作区的正式 benchmark 重跑 170 局，逐座终分、画像、胜者、步数和决策数均与隔离候选一致。另在旧版轨迹的 20 局 8,319 次决策上交替计 CPU，169 处选择不同，旧 93.732 秒、新 93.344 秒（R6 单独 21.537、21.532 秒）。基础版 2/3/4 人、LF 2/3 人各 4 局用正常合法性校验打完，在相同盘面逐手比较，基础版均相同，LF 两组分别有 22、38 处不同。最初的计时脚本两边导入了同一版本，已弃用，仅 `private-closing-verified-{speed,variant-smoke}` 用于该对照。全仓类型检查、62 个测试文件 944 项测试及 `git diff --check` 通过。

复算为 `reference/harness/private-closing-final-report.py`，配对数据在 `private-closing-both-native-*`、`private-closing-official-*`、`private-closing-mixed-{125101,128101}` 和 `{setup-fleet-combined,private-closing-both}-closing-handoff`。

## 2026-12-01　首轮选片、后续行动与资源库存的独立对照

### 用合法选项学习实盘选择

从 75 桌可连续核验的首轮前缀得到 1,494 个本人主行动。先还原该手的人类免费支付，再枚举合法选项。用分别拟合的条件多项逻辑回归预测主行动类别、标准片、研究轨。普通登船按船区分，普通升级按目标建筑区分。选片时固定购买来源和建筑位置，选轨时再固定科技片。输入包括库存、建筑、魔力、收入、种族、轨位、已取得和已使用的片及船上对手人数。按原桌分五折；同一人可能参加多桌。线上选择只看当前局面。选择付款和具体建筑位置继续用原有估价。下表命中率仅取有两个以上合法选项的对应决策。

| 首轮决策 | 样本数 | 本版估价 | 按桌留出的模型 | 加入本人上一主行动、片和轨道 |
| --- | ---: | ---: | ---: | ---: |
| 主行动类别 | 1,478 | 30.51% | 48.38% | 48.78% |
| 选标准片 | 170 | 10.59% | 34.71% | 35.29% |
| 选轨 | 347 | 53.31% | 64.84% | 64.84% |
| 赛前高分座位的主行动类别 | 354 | 27.12% | 49.72% | 51.41% |

149 个紧接拿片的、多种主行动均可选的局面，含上一手的模型命中 44.97%，原估价为 23.49%。无历史的模型在 97 个最高选片概率至少 0.45 的样本里命中 36.08%，同组原估价为 15.46%。实际免费支付、符合条件的实盘样本、离线命中与整局结果使用不同分母。代码和权重在 `reference/harness/r1-{action,sequence}-pref*` 和 `bench/out/r1-{action,sequence}-preference-*`。

把无历史模型接回首轮决策。主行动最高概率至少 0.45 才进入所选类别，类别内依旧用当前估价选具体行动；原 AI 还想继续时，模型不能强制 Pass。只替换主行动类别的 35 个配对开局每座 +1.1143 ± 1.5628，另 100 和 200 个开局分别 +0.2375 ± 1.0406 和 −0.2050 ± 0.6641，后 300 局合计 −0.0575 ± 0.5616。只替换标准片、升轨交给原有估价，35 局 +0.2429 ± 1.7123，另 100 局 −1.9575 ± 0.9498。首轮同时替换三个选择的 35 局 −0.6857 ± 2.1273。不同桌相互独立是这里计算配对标准误的单位。

另用 130101–130460 的 360 个新开局，由当前生产版从 setup 打到第二轮。每桌从首轮可采用模型建议的决策里用种子抽一个，奇偶种子分别优先取已拿片和未拿片的座位。每个根分别只强制一手原版或模型选择，余下四座均用原版打至终局。266 个可改单独主行动的根，按模型走，行动者 −0.406 ± 1.271，全桌每座 −0.235 ± 0.450。108 个可改片或轨的根，本人 −3.231 ± 2.655；三个选择均交模型，360 个根本人 −1.853 ± 1.226。再用前 180 桌的真实分支终分差拟合候选取舍，并在后 180 桌冻结验证。两档正则化只在 80 或 72 桌选择偏离原版，按全部 180 桌计算，本人分别 −1.222 ± 0.950 和 −1.000 ± 0.936。数据在 `r1pref-native-forks` 与 `r1pref-counterfit`。

### 没有首轮拿的那张片，后来能否补拿

170 个可核验的同来源首轮标准片决策里，有 152 次 AI 与人类选了不同的片。AI 首选为 74 次 tech8、50 次 tech6、18 次 tech5、10 次 techlf1。依次追到人类实盘 R1–R5 各轮结束，有 19、41、59、67、76 座后来持有了原 AI 首选片。同样 152 个点，强制人类原选片和轨道、随后让当前生产版接管，到 R1–R6 各轮结束累积补到 AI 首选片的有 42、74、77、82、84、85 座。反过来先由 AI 选片和升轨，后续 AI 累积取得人类那片的有 4、20、32、34、47、53 座。每个根各自打到终局，同座可能贡献不止一个根。实盘最后一次计数取 R6 轮首。数据在 `r1-deferred-tile-forks`。

前三轮试验把下一次可取得的最好收入片计入持有估价。按实际剩余供应、穿梭机和本人持有情况确定可选片，并扣除一轮延迟收入。35 个原生开局 +0.5643 ± 0.6679，另 300 局 −0.2100 ± 0.2180。只在购买时扣除取走当前最高价值片造成的选择损失，35 局 −0.4214 ± 0.7985；购买和持有均计 +0.0857 ± 1.1067；把一次性片也计入下一张的候选，购买时计 −0.5643、持有时计 +0.0857。数据在 `r1portfolio-*`。

### 一整桌轮首的库存互换

从每桌同一个人类 R1 轮首出发，由生产 AI 走到 R2 和 R4 的第一手普通行动。在相同原桌、轮次、座位和种族下，将全桌四人的钱、矿、知识、QIC 按座位一起互换，再分别用新建的生产 AI 实例接管至终局。其余局面随原局面保留，包括已经取得的 VP、建筑与地图、魔力、研究与持有片、登船状态、推进片、先手和行动顺序。每个轮次均有完整的 78 桌；人类原局面分支的 312 个终分逐座等于单独接管跑批。下表是引擎原始 VP，未扣 BGA 竞拍分。

| 接管时点 | 人类局面与人类库存 | 人类局面与 AI 库存 | AI 局面与人类库存 | AI 局面与 AI 库存 |
| --- | ---: | ---: | ---: | ---: |
| R2 | 121.3045 | 122.7083 | 107.3622 | 108.2500 |
| R4 | 141.7436 | 141.2276 | 109.6250 | 109.1731 |

在两种局面上分别求换入人类库存的增量，再等权平均，R2 每座 −1.146 ± 0.945，R4 +0.484 ± 0.680。按同一口径，换入包含既有 VP 的其余人类局面，R2 为 +14.200 ± 1.238，R4 为 +32.087 ± 1.283。减去轮首已入账的 VP 差（R2 −0.955，R4 +4.647），后来才兑现的差异仍有 +15.155 ± 1.291、+27.439 ± 1.048。混合局面是归因实验，换入的库存不一定能由实际走法恰好达到。结果尚未拆分此前的建造、研究和行动时机。数据在 `round-currency-factorial`，复算用 `early-preference-diagnostics.py`。

### 对学习策略和 Pass 决策的复核

同一局面由实盘开局交给原版或按桌留出的模型，再用各自策略走完首轮，R2 起均由原版接管。78 桌里采用模型的主行动类别每座 +0.6282 ± 1.1232，同时采用主行动、片与轨 −4.5769 ± 1.2866，仅在已经持有科技片后同时采用三项 −0.2179 ± 1.0143，只用模型选标准片 −5.6763 ± 1.0679。加入本人上一手的模型也做了完整自弈。35 个随机开局，拿片后只改紧接着的下一主行动 −1.8214 ± 1.2856；再结合购买时选片和升轨 −1.9857 ± 1.8582。扩大触发范围的三档变体同组均为负。

在探索样本中选择了一个限制，只有模型推荐动作的原估价值比原决策低 2 到 10 时才改动。独立于选择该区间的 580 个已有原生种子，四组自弈每座分别 +1.0875、+0.0188、+1.2109、−0.1250，合计 +0.5022 ± 0.3682。132101 起另取 120 个新种子，每个开局跑四次。全新对全旧每座 −0.1104 ± 0.8194；两新两旧再同座互换，模型座位 +1.0312 ± 1.0718。保留为隔离实验。数据在 `r1pref-selective-margin-*` 和 `r1pref-margin-fresh-132101`。

之前能核对行动、支付和面板的前缀里有 76 个非终轮的首个 Pass（每桌每轮至多一个）。固定人类 Pass 的时点，强制原推进片和同来源 AI 首选推进片分别打到终局。两者在 40 处选了同一张；按行动者结算，人类片相对 AI 片 −1.474 ± 1.472 VP。人类原 Pass 相对 AI 完全自由决策为 −2.079 ± 1.875 VP。在其中 19 个赛前高分座位，两项分别 +2.474 ± 2.198、+1.263 ± 2.560。这里对同桌重复观察使用按桌聚类的标准误。数据在 `pass-selection-human-forks`。

另一项仅在当前 AI 已要 Pass、依照选定推进片预测下轮收入能把新旧魔力豆全部充满时预兑 III 区魔力。159 个已核验实盘 Pass 中有 6 个可用，令其余各座直接 Pass，以真实引擎结算收入，六处魔力碗相同、合计多 9 钱。实际对手仍可能在轮末提供充能。原生四人自弈先兑钱 35 局 +0.3357 ± 0.4480，另 300 局 +0.1100 ± 0.1620。其他候选包括建造前避免资源溢出（300 局 −0.0550 ± 0.0571）、在已有支付路径选两族更省豆的换钱方式（750 局 +0.0123 ± 0.0345）、只在能回收魔力的行动上选两族换钱（750 局 −0.0040 ± 0.0283）、扩大立即返还成本的拿板升级集合（35 局四种条件均为负）。未采用这些策略。数据见 `pass-income-power-*`、`in-action-cap-*`、`efficient-credit-*`、`eligible-refund-*`。

### 用地图实证延长人类行动前缀

伊维茨空间站使用通知给出的坐标，并在同一通知的地图中核对建筑、玩家编号及补程 QIC。安巴斯换位同时核对通知的两个坐标及原有 PI 和矿。莫维德放环的文字本身没有坐标，只在紧邻通知的地图快照上、所有放环建筑的所有者与坐标完全等于某个唯一合法选项的行动后地图时接受。与此前相同，每手还须连续通过轮到谁、支付、充能和面板核对才计入。全部 468 个轮首的旧前缀逐条保持完全一致。在此版本 R1 从 1,494 扩到 1,874 手，R2–R6 从 4,726 扩到 5,264 手。已冻结的首轮模型在新增 21 桌的 380 个决策上另行评估，仍对每桌使用未以该桌训练的权重。374 个多类别选择，模型 47.59%、原 AI 38.77%；其中 97 个赛前高分座位为 53.61%、36.08%。42 个选片决策为 23.81%、21.43%，75 个升轨决策为 65.33%、60.00%。数据在 `human-prefix-faction-*`、`faction-prefix-r1-samples`，迁移验证用 `faction-prefix-transfer.py`。

又从相同的 78 个 R2 局面分别交换研究板供应的标准片、五条研究轨，或同时交换两者。按座位交换已持有片，研究板供应同步转移，并核对人数与供应总数守恒。保留船上片、已覆盖的标准片、已入库的一次性收益、此前的 VP 和本人已经拿到的本轮收入；Gaia 轨、改造器与五级独占奖励仍随原局面。77 桌交换全部 9 种研究板标准片，另 1 桌的一种片已有高级板覆盖，两边都保留它。五条非 Gaia 轨在这批轮首都尚无五级。人类局面换入 AI 的片、研究、两者，相对原人类局面分别 +2.0000 ± 0.9462、+0.3077 ± 0.9856、+0.4872 ± 1.1984；AI 局面换入人类的对应部分，分别 −0.2756 ± 0.9782、−0.2404 ± 1.1692、−2.0705 ± 1.2382。这些分支只检验从轮首起继续使用片和轨道的价值，没有倒推此前用它们买到的建筑、领取的收入或已经触发的收益。数据在 `r2-development-swap`。

领取金框联邦片 fedlf2 有单独的拿板响应。把形状、卫星和标记先与成联动作匹配，再按实盘的标准片、升轨、失落星球位置和唯一合法响应继续复核。共增加 16 个直接领取 fedlf2 的事件，R1 前缀增到 1,946 手、R2–R6 增到 5,323 手，保留前版全部已核验行动。数据在 `human-prefix-fed-tech-{r1,r2r6}`。

### 莫维德的早期研究所与能量环

11 个人类莫维德座位中，到 R2 轮首有 10 个建成研究所、共放了 10 个环。R3 轮首 11 个均已建成、共 21 个环。新前缀可验证 24 次放环，分布在 11 桌。分别强制人类原位置、强制放环但让生产 AI 选择位置、允许 AI 自由决策，再由原 AI 打到终局。原 AI 当时只有 4 次也想立即放环；限定必须放环时，14 次与人类选址相同。人类原行动相对自由决策，本人 +13.50 ± 4.65 VP；固定放环时机，人类位置相对 AI 位置仅 +1.08 ± 1.24。这里以每一手为观察值，按原桌聚类计算标准误。42 次伊维茨放站采用相同设计，人类位置相对 AI 位置 +5.29 ± 2.71、人类原行动相对自由决策 +3.83 ± 2.07。安巴斯只有 5 次、3 桌，两项都是 +0.80 ± 0.96。数据在 `faction-position-forks-*`。

进一步核对莫维德建研究所之前的选择。能定位人类首轮最早可直接升级位置的 9 桌，当即强制升研究所相对原 AI 本人 −12.00 ± 9.02，其中 3 桌可再放一环直接开放合法联邦。能定位到人类实际升级时点的 8 桌，强制升级 +4.75 ± 8.04，其中 7 桌可再放一环开放联邦。两组可能来自同桌。这提示要检查当时已有的殖民布局和资金。

136101 起的 750 个新随机种子里有 165 个莫维德座位，生产版仅 2 人在前两轮建成研究所。153 人在前两轮至少有一手能直接升研究所，在第一次付得起时强制升一次，本人相对自由决策 −9.412 ± 1.932。117 人遇到首次升贸易站后还付得起研究所的情形，当时只强制升贸易站、把后续决策交还 AI，−2.350 ± 2.141。独立用 137101 起的 600 个种子筛出 127 个莫维德座位，全部在前两轮能启动贸易站→研究所→环或研究所→环，逐手检查合法性，其余座位照常行动。与原 AI 比，本人 −9.858 ± 2.472；这些最早时点连续打完都没有立即开放可支付的联邦。对应脚本与输出是 `moweyds-{human-pi,pi-affordability,first-ring-package}`。

另在既有池中取 35 个含莫维德的开局，原定 Pass 时先用环，本人 −0.771 ± 0.600，排除已入联邦位置后 −0.400 ± 0.601。只在研究所→环使原来无可支付联邦的局面开放一条最多两颗卫星的联邦时优先执行，另允许无贸易站时从矿开始升级，两档本人分别 −1.829 ± 2.503 和 −3.314 ± 2.400。个人普通联邦均增加 0.429 个，但全桌每座各 −0.843 ± 0.711、−0.893 ± 0.704。只容许零卫星时本人 −0.143 ± 1.225。以上路线未加入默认策略。数据在 `expiry-ring-*` 与 `moweyds-backed-*`。

### 终局 Pass 前卖出会挤掉 QIC 折矿的余矿

终局引擎先将 QIC 折成矿（上限 15），将可烧、可花的魔力折成钱（上限 30），再按三份资源一分取整。若此时已经决定 Pass，AI 可以先做合法的 1 矿换 1 钱。只在第六轮 LF、确定仍可兑换、实际终局资源分严格增加时才出手，并只卖到取得最高整分所需的最少次数，然后执行同一个 Pass。沿用现有连续支付机制，每一步核对实际局面和合法动作。此次没有调整引擎的终局计分。

先用完整的免费兑换原型逐一检查 78 个人类终轮和 160 个新原生开局的 952 次终轮 Pass。只有两个座位可以多得分，都是兰提达分别卖两矿、一矿，各得 1 VP；从 setup 重打 160 个种子、从原轮首重打 78 桌，新的默认决策恰好复现这两分，另 950 个座位终分逐一相同。该范围没有观察到其他终轮兑换获益。较小的 35 局试验逐座相同。

750 个既有开局，3,000 个座位中有 12 个各多得 1 VP，其他座位终分与全体座位的普通联邦数和发展画像相同。每座 104.141000 → 104.145000，配对增量 +0.004000 ± 0.001146。固定 80 局仍为 **104.481250 VP / 1.634375 普通联邦**。样本外 160 个新开局每座增量 +0.003125。只作机制明确的小收益采纳；它无法解释与人类均分相差的数十分。复算见 `early-position-final.py`、`terminal-ore-cap-native-*`、`terminal-settle-verified-audit`、`terminal-ore-confirmed-replay`。早期 `terminal-settle-audit` 引用了未导出的 burnPower，未用其结果。

发布入口复跑固定 80 局及另 90 局，与隔离候选逐桌核对；除运行耗时，全部 benchmark 输出字段一致。全仓类型检查、62 个文件的 946 项测试和 `git diff --check` 通过。轮首接管和上述单手反事实都会为各座重新创建 AI 实例；从 setup 连续走到终局的自弈保留每座自己的开局计划，故重新接管 AI 自己的 R2 时也可能与全程同实例的终分不同。

### 首轮同类升级的落点

用扩展后的首轮前缀，在每桌每个目标建筑类型上取第一次可升至同一建筑、至少有两个落点、其余行动字段（含拿片、升轨和翻面）完全相同的升级。73 桌有 78 个这样的决策，两个分支的升级费用在全部 78 处都相同。先强制人类或 AI 的位置，此后由同一生产版继续至终局。51 次两者选址相同；按全部决策，人类原位置的行动者差 −0.756 ± 1.813 VP（按原桌聚类）。73 个贸易站落点中 51 个相同，行动者差 −1.356 ± 1.835；研究所只有 3 个、实验室只有 2 个可比较。不据此修改全局升级选址。数据在 `r1-upgrade-location`。

### 伊维茨放站与下一艘飞船

42 个已核对坐标的实盘放站行动里，有 7 次的下一手本人主行动可确认是普通登船。用人类原站位和同手 AI 首选站位对同一艘船报价，7 处建站的补程费都相同，5 处人类原位置恰好少付 1 QIC 登船，另 2 处相同。在全部 42 处，按未派穿梭机数量取最便宜的未到访船，未来补程总额有 7 处人类更低，2 处更高，33 处相同。

当原 AI 已选择普通登船或盖亚计划时，试验改为先放站，限定两步合起来前往同一目的地的补程费严格更低，下一次主行动再正常决策。35 个含伊维茨的原生开局全桌每座 +0.3929 ± 0.3389，另 138 个同族开局 +0.0036 ± 0.0459；既有完整 750 种子池按全体计 +0.0190 ± 0.0180。另用 138101 起的 600 个新开局，筛出的全部 131 个伊维茨开局逐座对照。伊维茨本人 +0.4122 ± 0.3857 VP，全桌每座 +0.0840 ± 0.0789。直接把未派穿梭机前往最便宜的几艘船合计能省的 QIC 折价计入所有站位，35 局本人 −2.029 ± 2.036；仅在 AI 已要放站时，用原站位估出下一手意图再改选同价或更便宜的位置，只看下一手普通登船为 −0.600 ± 0.580，亦看建矿和盖亚为 −0.743 ± 1.398。未将这些放站候选加入默认 AI。复算工具为 `ivits-fleet-final.py`。

## 2026-12-01　首轮落点与配对局面估价

### 莫维德第一联邦之前的建造

沿着 11 桌的首轮已核验前缀，取建成研究所前所有可直接还原的新矿和贸易站。16 次新矿中 7 次用火星改造号地改。固定人类落点后，AI 有 15 次选相同的建矿来源；固定来源后有 10 次选相同落点。强制一手再交给原 AI，在全部 16 次里，人类落点相对同来源 AI 落点本人 +1.938 ± 2.141 VP。10 次贸易站里有 6 次选址相同，人类原位置 +1.700 ± 2.606。每一手算一条观察，标准误按原桌聚类。样本来自连续可重建的前缀。

对 6 个不同矿点及 4 个不同贸易站落点再做续走验证。保留所有玩家后续实盘主行动、兑换和已知充能选择，把本座的后续升级和放环坐标映射到替换位置；改变贸易站落点时交换两个位置。因位置改变而新收到的充能邀约一律拒绝；联邦只准同一批映射后建筑和同一标记，容许改用引擎枚举的卫星。每步在原分支也用同一重放器核对完整局面。10 条路线中，2 条走完整个剩余前缀，3 条均能沿两种选址取得同一联邦片。其余分支在某个实际行动不再合法时停止，在双方已走完的相同步数交回 AI。两处其他座位的公共魔力行动先失去合法性，当时其 III 区分别由 5 变 3、由 4 变 2。另有本座补程库存和占用目标格改变后无法原样执行的行动。直接给建矿来源或落点加固定价值缺乏同桌终分支持。数据为 `moweyds-opening-sites`、`moweyds-site-continuation-verified` 和 `moweyds-site-breakpoints`。

### 从持有局面预测后续得分

78 桌都从同一实盘 R1 轮首让生产版连续进行，另取各桌真实 R2–R6 的轮首；每个轮次形成 78 个人类与 AI 的配对局面，共 1,560 对同座观察。每座用同一版 AI 从每个分支重新接管至终局，记录轮首 VP、现有叶估价、后来实际取得的 VP。另一组 139101 起的 320 个新原生开局，从 setup 正常自弈，记录每轮每座相对本桌均值的特征与后续得分。输入仅包含建筑、持有片与舰船、研究、除推进片外的轮收入、库存、魔力以及可以用于新联邦的建筑电力分量。两个数据源独立按桌分五折，镜像没有作为训练样本。

结构特征可以在留出桌上分辨 R2 的人类局面和 AI 局面，正确率 95.8%；加上库存为 96.5%。同一图上，首轮结束时人类每座持有四充片约 0.36 张、AI 接近零；钱收入则为 2.65 对 5.46。另用岭回归估计原有叶估价对实际后续终分差的误差，分别从人机同桌差、原生桌内座位差及两者联合拟合。含库存的联合模型在留出实盘配对的 R2 把均方根误差从 39.03 降到 33.80 VP，R4 从 39.11 降到 28.29；原生桌内座位的相应误差 24.72 → 20.65、24.79 → 17.63。这验证了对已经持有的局面的预测。把同一模型应用到只改变一手行动的决策还需要检验增益。

实验策略只给真实模拟的主行动增加当手的模型差值，前后使用同一阶段的系数，Pass 与免费兑换没有额外分数；仍沿用原有候选宽度。35 个固定小样只用人类配对训练、0.35 倍修正 R1–R4，每座 +0.900 ± 1.675；独立 100 与 200 个既有种子合计 −0.2733 ± 0.4755。0.5 倍联合训练、0.5 倍原生训练同一小样分别 +0.050、−0.579。用人类局面分辨器改 R1–R4 为 −0.986，只改 R1 为 +0.007。两类离线目标均未进入生产。数据见 `development-pairs`、`development-native-139101`、`development-pairs-fit` 与 `development-*-pilot`。


另在 140101–140460 的 360 个新开局，每桌事先指定 R1–R4 中的一轮，让生产版从 setup 连续进行。所指定轮的 9,303 次双方均考虑主行动的决策中，人类配对修正（0.35 倍）有 807 次与原选择不同。在各桌的分歧中等概率取一手，随后四座均用新建的原 AI 打完两条路径。330 桌有分歧，行动者 −0.321 ± 1.064 VP，全桌每座 −0.467 ± 0.302。按 R1 至 R4 分开，行动者差依次为 −1.622、−0.506、+0.949、+0.059。数据为 `development-counter-all_human_0.35_r4-140101`。没有用这批终分来拟合上面的局面分辨器。

### 拿标准片时剪枝留下了哪些选项

从 78 桌可连续还原的首轮前缀，取得 221 次可核验的标准片行动。先按人类实际完成免费支付，在原局面、同一购买来源（包括普通升级的目标建筑类型）与同一建筑位置检查候选。每座随前缀更新开局计划，首轮首手以前的 AI 私有计划没有从 setup 复原。表中的“整手”还要求轨道、翻面等全部字段相同。两个学得的排序使用全部 78 桌拟合过的局面模型，在此表按样本内覆盖率报告。各方法的通用 topK 不增加。

| 剪枝时的改动 | 留下人类所选片 / 221 | 留下人类整手 / 221 | 四充片被留下 / 72 |
| --- | ---: | ---: | ---: |
| 原版 | 90 | 61 | 24 |
| 用人类配对后续终分修正排序 | 113 | 96 | 59 |
| 用人类局面分辨器修正排序 | 136 | 91 | 54 |
| 同来源同位置保留不同的片 | 166 | 91 | 50 |
| 同来源同位置保留不同的研究轨 | 55 | 51 | 3 |

同来源重排在原有入围者中保留第一条，对已经出现的科技片或轨道才尝试换入该来源分数最高的未入围选项。所有有效替换都保持候选数相同。35 个完整配对开局，人类后续终分排序 −0.064 ± 1.783、局面分辨排序 −1.721 ± 1.529，同时修正剪枝与单步叶分 +0.079 ± 1.602；只按不同片保留候选 +0.236 ± 0.800，只按不同轨 −0.236 ± 0.916。此处是从 setup 打到终局的每座 VP。数据在 `r1-tech-frontier-audit`、`r1-tech-diverse-audit` 与 `r1-tech-*-pilot`。

同来源保留不同片的策略完成了另外 300 个独立于小样的配对开局（73101 起 100 局，107101 起 200 局）。按种子和座位对齐后，相对现版全桌均分 −0.530 ± 0.320 VP/座。该策略让更多实盘选择通过剪枝，未提高这次自弈均分。未调整默认剪枝。

### 成联前先登船取得金框片

78 桌首轮通知中有 33 次组联邦，14 次直接取得可再拿科技片的 fedlf2。以此检验一种次序。原生对局前四轮已经决定组联邦时，检查能否先合法登船、再用同一组建筑和卫星取船上标记。登船后对新旧两枚标记分别评分，要求新片估价更高。141101 起的 480 个新开局按种子奇偶事先分组，一组只看 fedlf2，另一组允许全部金框片。每桌至多一次，在真实对手行动后逐手复核。一个分支照原计划直接组联邦，另一个先登船，下一主行动仍能照原形取得标记才执行。

只看 fedlf2 的 240 桌有 20 处触发，19 处成功领取。20 处行动者 +9.900 ± 5.325 VP，全桌每座 +2.088 ± 1.383。限定标记估价差还超过本次登船实际 VP 加补程 QIC 的估价，11 处行动者 +13.909 ± 5.320。允许所有金框片的另 240 桌触发 70 处、兑现 68 处，行动者 −4.800 ± 2.599，全桌每座 −1.746 ± 0.685。以上统计包含未能领取的例子，只在触发局面计差；不表示整局策略的每座效果。数据为 `gold-dock-native-141101`。

### 末轮 Pass 前的可得分行动与批次状态

78 桌真实第六轮轮首由生产版接管，共 312 次终轮 Pass。按当时的合法主行动逐个结算，排除还有非充能待决的分支，10 次仍有行动能提高当下直接终局结算的本人分数。其中 8 次是可以通过升级取得 7 分科技片，一次是其他科技片升级，一次是研究。此处比较的是按当前版图立即结算的分数。其他玩家随后行动可能改变终分。定向候选在原有剪枝名额内给 7 分片留一个位置，35 桌从 setup 重打，每座 +0.314 ± 0.243 VP。独立验证因限制并发而中止，部分分片没有计入完整结果。人类轮首审计数据为 `final-pass-action-audit-human`。

本轮资源奖励分支、普通科技片多选一终分、科技与登船状态互换、快照复制耗时等跑批均已停止。相应目录保留单局输出。后续补样另开目录，按原桌与轮次或种子去重并校验完整性。现版基线沿用 104.481250 VP/座。

## 2026-12-01　终轮七分科技片与首轮行动选择

### 终轮即将 Pass 时购买七分科技片

对 78 个完整的人类第六轮轮首和 300 个原生四人 LF 第六轮轮首分别重放。原生轮首由相同旧版从 setup 打出，两个种子段分别从 73101、107101 开始。原版从这些轮首继续的终分逐座重现此前的整局结果。考察两种改法。第一种在原有拿板候选名额内为七分片保留一个位置。第二种等原版已选 Pass 且处理完可能的卖余矿后，再看合法的七分片购买方式。用引擎应用整手行动，排除仍有非充能待决的结果，计入终局余料、推进片、升轨与终局排名，只选本人直接结算严格超过 Pass 的选项。之后由四座继续实打到终局。下表为每座实际终分差，标准误按桌计算。

| 决策方式 | 78 个人类末轮局面 | 300 个独立原生开局 | 原生桌总分上升 / 下降 |
| --- | ---: | ---: | ---: |
| 在剪枝时为七分片保留名额 | +0.529 ± 0.179 | +0.108 ± 0.064 | 46 / 28 |
| 原定 Pass 后再购买 | +0.125 ± 0.045 | +0.089 ± 0.026 | 16 / 0 |

保留名额的方案在原生样本有 65 个座位掉分，最大掉 31 分，普通联邦合计少 13 个。采用的 Pass 方案有 1 个座位掉 1 分，该样本联邦总数持平。对手后续行动仍可改变单座终分。正式入口重打其余 450 个既有种子。合并上表中的 300 个原生种子，共 750 个不同开局，旧版 104.145000 → 新版 104.224333 VP/座，配对 +0.079333 ± 0.014511，42 桌总分上升、708 桌持平。固定 80 局 104.481250 → **104.493750**，普通联邦保持 1.634375/座。另选 15 个已知种子，正式实现和隔离候选从 setup 起的 6,122 个行动逐个相同。另用 151101 起的 80 个新开局从相同终轮起点分别续走，四个新版对四个旧版的真实终分差为每座 +0.043750 ± 0.019777；两新两旧对局交换所占座位后，新版本人 +0.050000 ± 0.022414。数据为 `seven-terminal-verified`、`seven-release-frozen`，复算用 `seven-release-report.py`。

### 同族人类首轮行动的跨桌迁移

78 桌人类对局中，57 桌有可还原的连续首轮行动，从中得到 222 条同座序列。每个测试开局事先选定一席，按相同种族、推进片、本轮计分和科技槽位等匹配另一桌玩家。保留选片、升轨、船和已知免费支付，按合法选项把矿点和升级位置映射到新图。遇到无法执行的示范动作即交还生产 AI。另有 160 个随机原生开局（150101 起）采用相同做法。其他三座和接管后的行动均由相同版本继续。下表比较所选席终分，每个开局只算一次。

| 首轮示范 | 57 个人类起点 | 160 个原生起点 | 原生起点的全桌均分差 |
| --- | ---: | ---: | ---: |
| 至多前两手 | 0.00 ± 3.22 | −4.05 ± 2.06 | −1.24 ± 0.73 |
| 至多前六手 | +1.60 ± 3.58 | −3.18 ± 2.13 | −1.43 ± 0.75 |

原生起点平均可执行 1.70、3.06 手。在 57 个人类起点让同一席重演自己原桌的行动，平均可执行 4.46 手，行动者 +1.12 ± 3.24，全桌每座 +0.03 ± 1.12。这些结果没有支持把同族开局照搬成默认策略。数据为 `demonstrated-openings`。

### 贸易站后续升级估价的计算成本

原行动快评在给贸易站之后的实验室或研究所估分时，会生成全部类别的合法行动，随后逐一应用升级。该快评只读取升级前的局面和升级行动。现版在同一局面直接调用引擎的建筑升级枚举，一组升级共用一个评分上下文。需要取得升级后局面的调用方仍逐项调用引擎。定向测试核对当前轮、预测下一轮收入两种模式的完整合法升级集与逐手后继局面。

22 个从 setup 到终局的新开局逐次对照（16 个四人 LF，另 6 个覆盖 2–4 人的基础和 LF 局）。两版在同一进程中交替先后计时，7,900 次决策全同。花在 decide 的进程 CPU 时间从 39.837 秒降至 35.180 秒（−11.7%），其中第六轮 7.082 秒 → 7.069 秒。这是决策耗时，未把两次决策共用的外层合法枚举和执行计入。另外从正式实现启用七分片后的版本重打 8 个已知能触发该行为的种子和 4 个新种子，优化前后 4,638 手全同。数据为 `upgrade-followup-equivalence`。全仓类型检查、62 个文件的 950 项测试及差异格式检查通过。

### 同价贸易站选址与被动充能

从 78 桌的前四个轮首还原 5,222 次当轮建矿或升级通知，其中 5,188 次能匹配轮首可分类的星球。对每位对手，按其建筑类型、星球种类、改造步数、射程和轮次估计该格后续建设次数。只统计两格内、该贸易站能使本人最高邻接建筑电力增加一步的位置。按整桌五折留出，训练端用 20 次父类别观测平滑细分类别的计数。在 932 次有多个同价升级位置的选择中，按预测挑格比在同价位置间均选多覆盖 0.473 ± 0.030 步实际建设，单按现有对手建筑数挑格为 +0.250 ± 0.026 步。这里衡量人类当时实际建在哪里，双方后续选择和能否接受充能会改变收益。

再用 153101 起的 160 个随机原生开局，每桌取前四轮第一处 AI 已要升贸易站、另一同价位置预测高出至少 0.5 步的决策。127 桌触发，两条路径只强制这一手选址，之后均由相同 AI 打完。替换位置在当轮实际多收到 0.378 ± 0.112 步充能邀约，多支付 0.409 ± 0.086 VP 充能费。行动者终分 −3.921 ± 1.734，全桌每座 −0.823 ± 0.608。单独对照原估价对两处评分相同的 53 桌，行动者仍为 −1.245 ± 2.662。保留原选址。数据为 `neighbor-upgrade-data`、`neighbor-upgrade-forks-153101`。

### 研究所与首次殖民的先后

逐项重放 78 桌前四轮可验证的人类前缀。Geodens 有 23 次建研究所，其中 22 次在首轮，16 次在同轮可验证前缀内又取得了新星球类型的知识奖励。Darkanians 有 3 次建研究所，3 次均在该前缀内取得新扇区奖励。前缀结束即停止计数。

另从 154101 起的 400 个随机开局取所有含这两族的 162 桌。沿原 AI 的走法，遇到它已决定首次殖民一个类型或扇区时，检验能否先付研究所、再按原行动殖民，且两步相比先殖民再建研究所确实多入库知识。每桌最多从一处选择分支。共经过 588 次符合首次殖民条件的行动，当手也能升研究所的有 20 次，两个次序均能付清且有额外知识的只有 2 次，都是 Darkanians 第四轮。把顺序改过来后，一桌顺利拿到奖励，另一桌第二手已不可行。此触发点覆盖不到样本内 Geodens 的首轮矛盾。数据为 `pi-before-colony-human`、`pi-before-colony-154101`。

### 第二轮轮首的建筑布局和盖亚改造器

在同一批 78 个人类首轮起点上由原估价打完首轮，并按原桌和座位对齐真实第二轮轮首。两条路径的地图几何和飞船位置相同。互换全桌的建筑布局、对应面板建筑供应、殖民记录、能量环、空间站以及已用在地图上的盖亚改造器。保持接收方的分数、已领取的轮首收入、四种资源、魔力、其他研究、片与穿梭机。分别逐座检查六种建筑和改造器的供应守恒。任一路径已组普通联邦的 30 桌剔除，避免割裂地图联盟和持有标记。

仅换布局、维持原盖亚轨和改造器总数时，37 桌会在至少一个交叉分支出现负库存，合格的 11 桌每座布局效应为 +4.091 ± 2.057。为保留更多匹配局面，对其余实验预先把全桌每个座位的盖亚轨与可用改造器同步处理。第一种让改造器总数和轨位与所换布局一起走。第二种将所有分支的每个座位归一到其在两条原路径中实际达到的较高轨位和解锁总数，按当前版图扣除已报废或在图上的改造器。两种方法适用完全相同的 48 桌，均无 Gaia 五级。下表的每格都是换入人类布局后的实际终分变化，标准误按桌计算。

| 同桌交换 | 其余局面取自 AI | 其余局面取自人类 | 等权平均 |
| --- | ---: | ---: | ---: |
| 布局、盖亚轨和改造器一起换 | +11.297 ± 1.544 | +14.573 ± 1.859 | +12.935 ± 1.374 |
| 双方使用相同盖亚轨和解锁总数后，仅换布局及已用改造器 | +6.964 ± 1.551 | +7.724 ± 1.637 | +7.344 ± 1.198 |

这批人类轮首有更多矿、研究所和学院，AI 有更多贸易站和实验室。交换实验保留各自已入账的 VP，且无需重付此前的建设与升轨费用，因此测的是现有局面的后续价值。相同轨位下仍然存在的差距促使我们检查种族能力是否真正兑现。数据为 `r2-building-layout`、`r2-building-gaia-layout`、`r2-building-common-gaia`。

### Geodens 建研究所后第一座异种矿的费用

前述跨桌首轮行动实验里，Geodens 的正向结果只有 6 个实盘起点和 9 个随机开局。另从 156101 起取连续 400 个新开局，事先只检验其中全部 85 个含 Geodens 的开局。仅该座采用同族其他桌的前两手，之后按原估价继续，Geodens 本人 +13.765 ± 2.671 VP，全桌每座 +3.224 ± 0.950。采用最多六手时本人 +11.553 ± 2.996。在前两手示范为贸易站、同格研究所的 58 个开局，两手均可执行。该分组用于追查奖励来源。

估价改法逐项检查支付能力。Geodens 尚未扩张到第二种星球时，检查能否付清研究所；若尚无可直接升级的研究所，则检查贸易站建成后，能否就地继续升级。扣完建设费用后，有一种尚未殖民、可直接合法建矿的新星球，或仍付得起 Gaia 0 → 1 的普通研究并能实际在射程内用新改造器殖民小行星，才算有知识奖励可取。每次只提交眼前的一手。对手能抢矿点，下一手重新按实盘判断。

| 在含该族的随机开局比较 | 不同种子数 | Geodens 本人终分差 | 全桌每座终分差 |
| --- | ---: | ---: | ---: |
| 仅计建成研究所后马上能建的异种矿 | 85 | +7.294 ± 1.828 | +1.868 ± 0.595 |
| 包含真实可付的 Gaia 一级和小行星矿 | 85 | +17.471 ± 3.019 | +4.368 ± 0.893 |
| 同一规则，在 157101 起的全部含该族开局复验 | 93 | +25.968 ± 2.596 | +3.538 ± 0.963 |
| 原选行动会关闭上述机会时才改走升级，同一批复验 | 93 | +24.978 ± 2.515 | +4.164 ± 0.847 |

采用最后一种。原选行动仍能保住研究所和矿的整笔支付能力时，保留原选择。93 桌内 Geodens 平均每局实际触发新类型知识奖励 0.269 → 6.667 次，首轮已建研究所的桌数 0 → 89。其他三座始终使用原估价。两组都从自然 setup 生成种族与起点。示范策略不进入程序。结果为 `geodens-donor-156101`、`geodens-outlet-{156101,157101}`。

正式默认入口从 setup 运行，固定 80 个不同种子全部重打。其余既有种子里，149 个含 Geodens 的开局也全部重打；521 个不含该族的开局沿用七分片版逐座终分和联邦数。规则只在当前行动者为 Geodens 时执行，另有 8 个不含该族的开局逐手对照两个版本。独立策略实现与正式入口另在 12 个含该族开局逐座终分一致。最后从 158101 起取连续 160 个新随机开局，含 Geodens 的 37 个用新旧两个正式版本从 setup 分别打完，其余 123 个运行共同行为一次。下表标准误按开局计算，镜像均未计样本。

| 四人 LF 随机种族 | 旧版 VP/座 | 新版 VP/座 | 配对差 | 新版普通联邦/座 | Geodens 本人配对差 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 固定 80 局 | 104.493750 | **105.681250** | +1.187500 ± 0.557680 | 1.646875 | +22.048 ± 7.105（21 席） |
| 既有 750 局 | 104.224333 | 104.670667 | +0.446333 ± 0.149570 | 1.650000 | +16.600 ± 2.104（170 席） |
| 独立 160 个新开局 | 104.148438 | 104.864063 | +0.715625 ± 0.409249 | 1.653125 | +18.108 ± 4.631（37 席） |

再从 78 桌真实 BGA 首轮轮首出发，让两个正式版本各自接管到终局。27 桌含 Geodens，该座平均 +21.000 ± 4.903；按全部 78 桌，全桌每座 +1.449 ± 0.756。两版在同一桌使用相同的初始 VP 和竞拍条件，配对差直接可比。数据为 `geodens-release-human`。

固定组较项目最初的 89.415625 增加 16.265625 VP/座，距 147.926 还有 42.244750。真实胜负会受对手抢位和响应影响，估价只用当手已知的棋盘与库存。全仓类型检查、63 个测试文件的 953 项测试及差异格式检查通过。数据为 `geodens-release-official`，复算工具为 `geodens-release-report.py`。

### 第一台盖亚改造器怎样使用

重放 78 桌真实前四轮的连续可验证前缀，127 次 Gaia 从零升一级时首次得到一台改造器。其后同轮前缀中，37 次先用在小行星，25 次先用火星改造号做即时盖亚，22 次先用即时盖亚推进片，6 次先启动普通盖亚项目。其余 37 次前缀在首次使用之前结束或当轮没有再用。火星改造号、推进片的 47 次即时盖亚中有 44 次在前缀内于该格建矿取回改造器。两种来源各有 12 次在仍只有这一台机器时再次付出它，合计 24 次，含 20 次普通小行星建矿。数据为 `gaia-first-grant-human`。

从 159101 起的 160 个新随机开局中，检查前三轮除 Geodens 外的其他玩家。原版已选定研究或附带升轨的拿板行动时，仅把轨道改为 Gaia 0 → 1，其余购买来源、科技片、位置、费用字段完全相同且仍是合法行动。若获得第一台机器后当下能建小行星，或可支付一次即时盖亚及同格建矿，即从该桌第一处符合条件的选择分两路打到终局。153 桌命中，148 个改轨座位在当轮真的使用了机器，但行动者 −5.320 ± 2.015 VP，全桌每座 −0.592 ± 0.741。只看升轨后的估价本来也会选中该用途的 124 桌，本人仍为 −4.105 ± 2.299。只有 6 个局面有即时盖亚和同格建矿的完整机会。没有把 Geodens 的决定推广为通用的 Gaia 升轨偏好。数据为 `gaia-first-grant-forks-159101`。

### 小行星消耗最后一台改造器之前的即时盖亚

在仅剩一台可用改造器且原 AI 已决定将它永久用于小行星时，检查能否先用即时盖亚行动转化另一格，再在该格付费建矿收回机器。两步结算后，原定的小行星行动须仍在合法集内，含原补程与支付字段。允许的即时来源是火星改造号或推进片。对手在各条实打分支中正常行动。每个起点只在第一次满足全部条件时分支，从此处分别重建四座 AI 实例。标准误按原桌计算。

| 起点 | 符合条件的局面 | 先转化和建矿，行动者终分差 | 同分支全桌每座终分差 | 第三步再指定原小行星，行动者终分差 |
| --- | ---: | ---: | ---: | ---: |
| 78 个人类开局的 R1–R4 各轮首，各只观察当轮 | 32 / 312，涉及 25 桌 | +4.063 ± 3.336 | +2.031 ± 1.371 | +1.906 ± 3.506 |
| 160101 起的 240 个原生随机开局，观察前四轮 | 19 / 240 | +7.421 ± 2.894 | +0.776 ± 1.145 | +7.474 ± 2.885 |

人类轮首接管的 32 处有 26 处走船格、6 处走推进片。原生 19 处全部走船格。两组的即时盖亚和同格建矿全部成功；再强制执行原小行星时，分别只有 27 和 15 处等到本人时仍能执行。数据为 `gaiaformer-reuse-verified`。

另从 162101 起取 400 个新开局，事先轮换指定要观察的 R1–R5。setup 或前轮 Pass 时，有 215 桌可取即时盖亚推进片且原 AI 选择其他推进片。一桌只选一个座位，两分支只固定这次选片。改选推进片后，仅 12 人在目标轮确实用它转化，5 人接着同格建矿，2 人又用到机器。行动者终分 −3.823 ± 1.263，全桌每座 −0.022 ± 0.445。用引擎预结下一轮收入、让其余座位直接 Pass，11 个预计可当场转化并建矿的局面中只有 1 人实际兑现，行动者 −4.000 ± 4.382。不提高该推进片的通用估价。数据为 `instant-booster-forks-162101`。

### Nevlas 首轮示范与伊塔盖亚区支付来源

从 161101 起的 400 个新随机开局中取全部 79 个含 Nevlas 的桌，检验 Geodens 实验使用过的同族首轮行动迁移方法。其余三席维持默认 AI。至多借用前两手，Nevlas 本人 −1.038 ± 2.160 VP，全桌每座 −2.152 ± 1.115；至多借用六手，本人 +1.797 ± 2.205，全桌每座 −1.927 ± 1.112。实盘首轮已建研究所的 Nevlas 有 21 次使用魔力付公共或船上主行动，其中 8 次按普通种族的一豆一点魔力付不起。支付折扣确实用得上，固定照搬首轮示范的策略未进入默认 AI。数据为 `nevlas-donor-161101`、`nevlas-human-spending`。

78 桌中有 9 桌含伊塔。核验这些原桌的前五轮支付与下一轮盖亚阶段的换科技通知，以玩家 ID 配对，用通知 UID 去重。17 个玩家轮次共用种族能力取得 23 张片。其中 5 张发生在上轮只烧豆的局面，5 张发生在上轮只启动盖亚项目的局面，13 张发生在上轮两种支付都出现的局面。同轮多张片共用库存，不能指定其中某张究竟用了哪四颗豆。早先对首府估价只依赖已在盖亚区的库存，此处另检验当轮已经付得起的烧豆与盖亚项目。原桌统计为 `itars-human-gaia-sources`。

### 改造器复用的整局复验

四座从 setup 连续决策，各自保留自己的开局计划与支付队列。基线首遇上述可行路线时记录行动全文；两个候选从 setup 单独运行，校验第一次分歧的步骤、座位和候选都与基线相符。若基线前四轮从未遇到可行路线，三个策略的规则相同，共用这桌完整实打结果。固定 80 桌的原版终分逐座与已发布结果核对。

| 4 人 LF 样本 | 触发桌数 | 只改即时盖亚选择，全桌每座 | 下一手同格建矿仍合法就执行，全桌每座 | 两种策略首个触发者的本人分差 |
| --- | ---: | ---: | ---: | ---: |
| 固定 80 桌 | 4 | +0.241 ± 0.138 | +0.241 ± 0.138 | 均为 −14.750 ± 10.858 |
| 163101 起的独立 240 桌 | 17 | +0.064 ± 0.096 | +0.057 ± 0.098 | +3.824 ± 3.789 / +2.471 ± 4.244 |

独立组共触发 18 次。让 AI 自选下一手有 17 次立即收回机器，指定同格建矿有 18 次收回。这里的全桌均分也包含其余座位后续路线改变的得失。两个版本均保留在隔离实验中。数据为 `gaiaformer-reuse-policy`。

### 开局计划估价的重复计算

原实现在判断有无值得推迟 Pass 的候选时先模拟一部分行动，再次逐手模拟时为行动前后各计算一次完整计划优先级。现在一组候选共用行动前的进度、完成状态和支付缺口，每个普通候选只结算一次，同一结果同时用于它自己的分数和整组的 Pass 扣分。预算选项开启时仍按前后覆盖率之差估价。回归覆盖有无推进计划的替代行动、替代行动在 Pass 前后两种排列、预算估价启闭。

165101 起 24 个独立随机开局，覆盖基础及 LF 的 2、3、4 人对局。在同一进程逐手交换新旧版本的调用顺序，7,491 次选择全部一致。前两轮行动阶段的决策 CPU 累计 10.007 → 8.648 秒（−13.6%），全局所有决策合计 32.269 → 30.624 秒（−5.1%）。计时均不含两版共用的外层合法枚举与执行。数据为 `opening-plan-cpu`。

### 伊塔在 Pass 前筹齐四颗盖亚魔豆

第一种策略仅在研究所已建、原定 Pass 且盖亚区不足四豆时，检查当前 II 区能否直接烧够，或能否启动可付的普通盖亚项目后再烧够。第二种也检验升级研究所后的这笔支付能力，包括从矿经同格贸易站升级。原选主行动会关闭此机会时才改走升级。只检查前五轮，指定席的后续科技选择和其他三席的行动皆由默认估价决定。

从 164101 起连续 400 个原生开局取全部 84 个伊塔席。仅在已建研究所后筹豆，84 桌逐座无变化。同时保留建设机会的方案把通过种族能力获得的片由 0 张增为 28 张，39 桌的终分有变化。但按全部 84 桌，伊塔本人 −3.143 ± 1.990 VP，全桌每座 −0.339 ± 0.624。再从 9 个人类开局的 R1–R5 轮首分别接管，45 个局面的种族换片由 5 增至 13 张，本人 −1.667 ± 2.058，全桌每座 +0.022 ± 0.496，误差按原桌聚类。这组证据支持烧豆和盖亚项目确有换片用途，所花研究所建设费及魔豆并未换得稳定的终分优势。数据为 `itars-funded-gaia`。开局估价计算优化后的全仓类型检查、63 个文件的 955 项测试和差异检查均通过。

### Bescods 的建筑路径与首轮免费升轨

Bescods 可从贸易站直接升学院，从实验室升研究所。原开局计划的升级报价已识别该链，但估算“离目标建筑还有多远”仍按普通种族的中间建筑给进度分。隔离候选按种族的实际前置建筑改算进度与可行性，资源单价与费用相同。从 166101 起连续 400 个开局取全部 75 个含 Bescods 的桌，仅此席用候选，22 桌终分有变化。本人 +0.800 ± 1.171 VP，全桌每座 +0.100 ± 0.485。25 个含此族的人类实盘首轮起点，本人 +1.280 ± 3.269，全桌每座 −0.440 ± 0.707。这个进度分改法留作实验。数据为 `bescods-opening-path`。

另在同族的已核验首轮前缀中，有 20 次免费推进最低轨。16 次能继续看到该座同轮下一次升轨，其中 12 次继续推同一条。11 次免费导航之后，有 8 次下一次继续导航、2 次改升 Gaia，另 1 次前缀内没有继续升轨。

从 167101 起连续 600 个随机开局取全部 131 个含该族的桌，原 AI 已选定付费研究或附带研究的行动时，若能先用免费机会推原轨、且原行动按原科技和目标等字段仍合法并能推到二级，则试验先免费再付费。11 桌遇到该机会，行动者 +9.273 ± 8.087，全桌每座 +3.091 ± 2.544；其中 9 次走经济轨，导航和科学各 1 次。另 25 个真实首轮起点只触发 2 桌，分别走经济和科学。人类导航使用频率并未作为决策权重。相反，原 AI 已选免费行动时，按预测的下一次付费研究去更改本次免费轨，原生只触发 2 次，分别损失 14 和 40 分。数据为 `bescods-research-order`，两种改法分开验证。

从 169101 起再取 1,200 个新开局，按引擎相同的抽族方式核对全部 265 个 Bescods 席。只在 AI 已选定的付费行动确能原样接在免费同轨推进之后时换序，下一手让 AI 自己选。仅限首轮有 17 桌触发，触发者本人 −3.529 ± 6.873，全桌每座 −2.235 ± 2.575；按全部 265 桌每座 −0.143 ± 0.164。开放到前四轮有 108 桌触发，触发者 +1.667 ± 2.133，全桌每座 −0.130 ± 0.734。两个版本均未采纳。未触发的局面由相同的基线轨迹验证到第四轮结束。数据为 `bescods-research-order-validation`。

### 已 Pass 玩家下轮能充满时的付分邀约

已 Pass 的玩家本轮只能响应邀约。若已领取的下一轮推进片、建筑、研究和有效科技片等收入足够把 I、II 区现有的豆、脑石以及即将新增的豆全部充到 III 区，就可以省下本次付分。盖亚区在收入之后才结算。Taklons 研究所接受邀约还会新增魔豆，单独保留原先决策；零费用邀约也沿用原判断。现版在 LF 前五轮复用引擎的收入充满条件，在末轮沿用已有的终局资源报价。

78 桌实盘的 390 个 R1–R5 轮首可核验前缀中，有 8 桌共 9 次满足该条件的付分邀约，实盘全部拒绝。在这 9 处分别接受或拒绝，然后让剩余玩家直接 Pass、结算到下一轮普通行动，两支该玩家的魔力碗逐项相同。其他玩家实际会继续建设，后续邀约和 VP 变化会影响终分，另从 setup 运行原生配对局检验。

| 四人 LF 随机开局 | 触发桌数 | 旧 / 新 VP 每座 | 全桌每座配对差 | 触发座位本人差（每桌等权） |
| --- | ---: | ---: | ---: | ---: |
| 固定 80 个种子 | 10 | 105.681250 / **105.718750** | +0.037500 ± 0.011850 | +1.100 ± 0.100 |
| 168101 起的 160 个新种子 | 29 | 103.989063 / 104.020313 | +0.031250 ± 0.029219 | +1.259 ± 0.107 |

两组候选分别拒绝 14 和 39 次原先要支付的邀约。固定组普通联邦保持 1.646875/座。新种子组有 27 桌总分增加、1 桌总分下降，132 桌总分相同，触发座位的终分变化范围为 0 到 +3。固定 80 局较最初提高 16.303125 VP/座，距阶段目标 147.926 还有 42.207250。数据为 `passed-income-charge`。

正式入口又从 setup 跑完相同的 240 桌，共 99,185 手。每桌均与隔离实验逐座核对终分、普通联邦及全部 53 次改选的步骤和实付费用。在 28 个种子的 11,800 手还同时调用新旧决策器，逐条比较行动；其余种子的所有充能响应也逐个比较。再让新旧各占两席、同一开局互换座位，比较同座由新版和旧版执棋时的终分。39 个有触发的种子和 5 个无触发的对照各打两个方向，其余 196 个沿用已验证无分歧的整局结果。固定组同座新版 +0.0375 ± 0.0119 VP，独立 160 桌 +0.0375 ± 0.0236。全仓类型检查、63 个文件共 958 项测试及差异格式检查通过。

### Darkanians 研究所与新扇区的首次矿

已验证的三次真人首轮研究所之后，有一桌接普通研究、建矿，一桌接公共地改和建矿，另一桌接船格即时盖亚、建矿。测试 Geodens 的早期建设判断能否迁移到该族的 +2 钱、+1 知。前四轮至多殖民一个扇区时，按引擎实付费用检验研究所或贸易站接同格研究所，建完后必须仍有行动能真正触发新的扇区奖励。普通矿、公共、特殊及船格建设都考虑，原选行动仍能保留建设机会则照旧。第二个版本也允许先用知识升 Gaia 一级、再在新扇区的小行星落矿。

从 171101 起连续 400 个新随机开局取全部 92 个 Darkanians 席。仅使用当前可建落点，受测座全部对局的新扇区奖励总数从 8 次增至 397 次，本人 +1.380 ± 2.224 VP，全桌每座 −0.041 ± 0.781。计入可支付的 Gaia 研究路线后，奖励总数 543 次，本人 +1.174 ± 2.468，全桌每座 +0.288 ± 0.871。另在 6 个同族实盘开局，本人变化分别为 −1.167 ± 7.778、+0.500 ± 6.835。保留原有估价。数据为 `darkanians-funded-sectors`。

### Tinkeroids 后三轮的建矿计分时机

4 个可逐轮核对的同族实盘席位都在 R1 选择了一步地改。三步地改在 R5、R6 各选两次。旧估价在这 4 个开局和 142 个新的原生同族开局中，后三轮一律依次选择三步地改、2 QIC、3 知识。测试在轮首用引擎核对可支付且实际能省地改的目标，把同一批目标放到剩余各轮的计分板上计价。未来一轮奖金更高、或当前没有这样的目标时，可以先拿资源；相同奖金保留原选。

| 四人 LF 开局 | Tinkeroids 席数 | 同族本人差 VP | 含该族的全桌每座差 VP |
| --- | ---: | ---: | ---: |
| 172101 起 160 个随机种子 | 40 | +2.350 ± 1.668 | +0.644 ± 0.670 |
| 173101 起另 480 个种子 | 102 | +2.431 ± 1.057 | +0.137 ± 0.365 |
| 4 个可核对实盘起点 | 4 | +3.250 ± 7.889 | −0.500 ± 0.743 |

将第二组 102 席的实际选片顺序打乱后分给不同开局，三种顺序的样本数不变。原先按局面安排相对于打乱顺序，本人 +1.618 ± 1.122，全桌每座 +0.174 ± 0.385。再对照已存的 240 局生产基线，固定 80 局全桌每座 +0.109 ± 0.184，独立 160 局 −0.031 ± 0.151（包含没有该族的桌）；后一组 29 个同族席本人 +0.172 ± 1.944。计分时机尚未带来稳定的全桌收益，保留现行选片。数据为 `tinkering-late-window`。

### Firaks 有实验室时为研究所保留建设费用

20 桌有 Firaks 的 BGA 实盘里，14 位玩家在首轮建立研究所。逐条核对升级费用与顺序，14 人都先建过实验室，又在同轮用刚解锁的能力降级并免费升轨。建研究所之前，13 人用过地改研究，6 人用公共魔力格拿过两矿，5 人使用过船格折价升实验室。7 人拿过矿石与 QIC 科技片、6 人拿过四充片，各来源有重合。此前 R2 整桌布局交换中，人类多出研究所的 10 个 Firaks 席平均收益很大，但交换也改了其他建筑和地图，不能直接归到研究所。

按全样本赛前 BGA 排名上四分位单独核对，75 个高排名席位中有 10 席 Firaks，来自 7 位不同玩家。该子组实盘均分 199.7 VP，7 席首轮建研究所。用下述一步筹款候选与原版分别从这 10 桌的首轮起点接管，Firaks 同座位平均高 13.3 VP；这批桌也包含在全部 20 个同族实盘里。

隔离实验要求已有实验室。枚举本轮实际付得起的研究所，或在同格先升贸易站再建研究所，验明建成后当场有合法的降级升轨。某些局面正好差一次地改一级、两矿或七钱的公共行动、或单次免费兑换。两版分别只认可库存，或允许这一步筹款。原选行动保留同样的建设机会时照原选择，每次行动使用当时的真实合法集。

| 从 R1 起点打至终局 | 只用库存，本人 / 全桌每座 VP 差 | 加一步筹款，本人 / 全桌每座 VP 差 |
| --- | ---: | ---: |
| 全部 20 个同族实盘起点 | +9.70 ± 4.16 / +2.43 ± 1.58 | +11.10 ± 4.69 / +3.25 ± 1.91 |
| 174101 起 160 个种子的全部 37 个 Firaks 席 | +13.24 ± 3.07 / +2.93 ± 1.06 | +17.03 ± 3.63 / +3.53 ± 1.25 |

在这 37 席，原策略仅 10 席建成研究所，合计使用降级 10 次；允许一步筹款后，36 席建成、使用 133 次，首个研究所落在 R2、R3、R4 的席数分别为 22、13、1。另在同一组实验室拿片时连带预估是否能筹到研究所，可再改选 3 个首轮开局；20 个实盘起点的终分逐座不变。这项选片扩展未进入正式候选。数据为 `firaks-funded-downgrade`。

正式入口启用已有实验室时的一步筹款版本。包括船格矿升站在内的候选按引擎实付，检查建成后的合法降级升轨。基础游戏以及其他种族继续使用原配置。三组四人 LF 随机开局按种子及座位配对，标准误按桌计算。

| 随机开局 | 含 Firaks / 改选桌数 | 全部桌每座 VP 差 | Firaks 本人 VP 差 | 全部桌普通联邦差 / 座 |
| --- | ---: | ---: | ---: | ---: |
| 固定 80 个种子 | 23 / 21 | +0.925000 ± 0.442778 | +10.261 ± 4.752 | +0.003125 |
| 既有独立组 160 个种子 | 35 / 32 | +1.128125 ± 0.358021 | +17.457 ± 4.020 | +0.007813 |
| 175101 起连续 400 个新种子 | 92 / 86 | +0.907500 ± 0.233627 | +17.913 ± 2.394 | +0.005625 |

固定组 **105.718750 → 106.643750 VP**，普通联邦 527 → 528 枚，即 1.650000/座。独立 160 局 104.020313 → 105.148438 VP。400 个新种子的 92 个同族席本人 92.86 → 110.77 VP，建成研究所 17 → 89 席，使用降级 23 → 317 次。92 席中本人终分 67 升、6 平、19 降，取得全桌最高分的席数由 16 增至 27（并列计入）。新种子组的其余桌对差值贡献为零，未用其绝对终分估计组均分。固定组距阶段参照 147.926 尚差 41.282250 VP。

正式入口在 20 个实盘、37 个原生试验同族起点共 23,461 手，57 桌均逐座复现隔离实验的四人终分。另取固定集 12 桌含 Firaks 和 4 桌其他种族，交替使用新旧版的整局轨迹，在每个相同局面轮换新旧版调用先后。6,831 次决策中有 24 次改选，全部属于 Firaks。仅计 decide 的进程 CPU 时间，每手 4.344 → 4.324 ms。1,187 次 Firaks 决策在两版上共用时 4.330 → 4.525 秒（+4.5%）；这 16 桌刻意多取同族，耗时变化有计时噪声。全仓类型检查、64 个文件的 961 项测试及差异格式检查通过。

对固定 80 和既有独立 160 组补齐全部 179 个原先可复用结果的无此族对局，逐座核对分数和联邦数。两组 240 桌均已从 setup 用正式入口打至终局，共 99,653 手；固定 320 席合计 34,126 VP，独立 640 席 67,295 VP。

### Nevlas 研究所与实际可支付的魔力行动

在 20 个同族实盘中，17 人首轮建成研究所。赛前排名上四分位的 5 席里有 4 人这样做。逐条核对这 17 人当轮的付款，建成前没有用魔力支付公共行动、兑换或升级，建成后发生了 9 次以两颗魔豆取七钱、7 次以两颗魔豆取两矿等支付。两矿的私人兑换也有 9 次，每次实付三颗魔豆。

在前四轮检验当轮能付清研究所、建成后能按双倍魔力支付一个名义费用至少四魔力的公共或船格行动。库存版本只认当下的 III 区；收入版本也认可下一轮既有建筑、研究和持有片的收入，推进片留空，不预支对手充能。保留完工路径的原行动可以照旧，原行动会先花掉 III 区魔豆时优先检查研究所。把公开与船格行动按其名义费用与实扣差累计，作为该项能力确实使用的指标。

20 个同族实盘起点，两个版本的本人终分分别 −3.950 ± 2.712、−8.300 ± 7.831 VP。176101 起 160 个新随机种子的全部 34 个同族席，本人分别 −1.559 ± 1.808、−1.941 ± 3.845，全桌每座 −1.860 ± 1.091、−1.221 ± 1.599。34 席原策略共建成 10 座研究所，两个版本为 16、31 座；公开及船格行动合计分别省下 7、46、102 颗魔豆。保留原策略。数据为 `nevlas-funded-purchase`。

### 第一枚绿面联邦标记怎样用

78 桌原始记录里 303 个座位有可辨认的第一次翻面，179 席用于高级片，124 席用于研究顶级。赛前排名上四分位、且有此次翻面的 71 席中，相应为 38 和 33。前一项直接读取拿科技片的翻面字段，后一项读取研究的翻面字段；一次行动拿高级片并进顶级时按第一笔翻面归类。

在 R2–R6 可逐步重建的实盘前缀中，对每座核对尚未持有高级片或翻过绿面、只持一枚可翻标记且至少有另一个真实支付出口的局面。按人类已做的同手免费支付还原，保留原轨、原标记和失落星球落点比较同一级研究的不同来源，另比较将同一标记用于首张高级片或首次顶级研究。每个分支在同一起点强制一手后交还同一生产 AI，四座均走到终局。不同来源的建筑、科技片、研究及费用均按实结算。

实盘原选高级片且此时也可以买顶级研究的 42 处（31 桌），改走顶级的行动者终分 −11.952 ± 2.977，全桌每座 −2.060 ± 1.022。事前高排名的 10 处原选高级片本人高 16.0 分。原选普通付费研究的 7 处强制改拿合法高级片，本人 −6.857 ± 4.008；原选标准片附带顶级研究的 9 处则为 +0.222 ± 2.437。标准误按原桌聚类。数据包含不同轮次和真实局面，不能把两类座位之间的差异当作拿片收益。

从 177101 起 80 个新随机原生开局作同一对照。AI 原选高级片的 42 处改走顶级研究，本人 −3.881 ± 2.714。原选标准片并进顶级的 57 处改买高级片，本人 −3.614 ± 1.482；原选付费顶级的 9 处改买高级片，本人 −15.444 ± 6.636。同一顶级（含相同失落星球落点）在普通研究和标准片路线之间切换，原选普通研究的 9 处为 −5.444 ± 4.004，原选标准片的 25 处为 −4.520 ± 1.990。保留两种用途的自由选择。数据为 `first-green-use`。

### 把已可组的联邦留到下一轮计分

已验证的人类 Pass 前缀中，有 33 处是当时可以组联邦且上版 AI 要先组的。5 处的下一轮正好计组联邦 +5 VP，实盘 5 席都在下一轮成联；另外 28 处有 19 席下一轮成联。将前 5 个位置分别改为当时的联邦方案或人类实盘的 Pass，之后都交由当前 AI。先 Pass 的本人终分差依次为 −3、−1、−2、+2、+19 VP，来自 3 张桌。前四处拟取得的金框标记会产生待决。仅最后一处，在排除联邦这个选项后和模拟立即成联之后，AI 的下一步都为 Pass。

从 178101 起 200 个新随机开局，74 桌有下一轮计联邦的窗口。原策略在窗口内 50 次选中可立即结清、无需继续处理待决的成联。只在上述两种局面均愿意 Pass 时改为提前 Pass，5 桌 6 席触发，6 席均在下一轮实际成联。按 200 桌每座 +0.070 ± 0.052 VP，触发席本人按桌等权 −1.100 ± 3.516 VP。五分奖金能兑现，全程收益还包含本轮标记与资源推迟、先手和推进片等差别。保留现有成联时机。数据为 `score4-federation-pass`。

### 按剩余 Pass 次数估计持续得分高级片

联邦标记、星球类型、小行星、深空扇区四种计数会随建设增加。实盘持有上述一种且没有其他 Pass 得分高级片的 69 席共观察到 189 次 Pass。63 次可从通知分离出科技片自身的得分，另一些合并了推进片。购买当轮 22 次均值 5.59 VP，再过一轮 22 次为 7.41，两轮后 14 次为 8.29；这三组不同样本的均值不代表同一座位的发展速度。8 席在买片当轮和下一轮均能单独核对，合计 42 → 52 VP。

第一种候选仅改已持有片的局面价值，用当前计数乘以尚可结算的 Pass 数，并排除本轮已经 Pass。第二种也在购片和解锁估价中统一把原先的单次收益乘以剩余次数。两种均只处理上述四片；实验室可升级消失，未按固定库存外推。在固定池均匀预取的 32 局中，已持有版本全桌每座 +0.367 ± 0.240，统一版本 −0.672 ± 0.529。在 179101 起 32 个新开局分别 −0.156 ± 0.114、+0.672 ± 0.647。已持有版在新开局只改变 2 局终分，四种 Pass 高级片实际拿取次数仍为 18。两个版本均保留为隔离实验，数据为 `recurring-pass-technology`。

### Pass 前按原定推进片收入卖出溢出的库存

四人 LF 原生对局分别测试两种兑换时机。第一种先照原选择模拟建矿、拿片等主行动，再逐次检查卖掉一矿或一知后同一行动仍合法、结算后矿知和 QIC 完全相同，且钱严格增加。第二种只在前五轮原本要 Pass 时，按原定推进片、建筑、研究和有效持有片计算下轮收入。只卖收入后会超过 15 的矿或知识，出售量还受现有库存与收入后 30 钱上限限制。先卖矿，再卖知识，每一步都是当前玩家的合法免费行动，之后仍拿原定推进片。

固定组与既有独立组各预取 40 桌，完整打至终局。普通主行动前出售分别为 −0.0875 ± 0.1541、+0.2063 ± 0.2703 VP/座。只在 Pass 前出售分别为 +0.5250 ± 0.4240、+1.3750 ± 0.5659 VP/座，15 和 13 桌触发，实际多取得 91 和 80 钱。两种时机都使用分别为 +0.4438 ± 0.4617、+1.4750 ± 0.6113。后续扩样只验证 Pass 方案，所有标准误均按桌计算。

45 张实盘的 R1–R5 可逐手核验前缀中共有 159 次 Pass。保留同手已经做过的免费行动、沿用人类实际选到的推进片，其中 3 次还有矿会溢出，分别是 R3 Bescods 一矿、R5 Terrans 七矿和 R5 Gleens 四矿。让其余座位依次 Pass，通过引擎进入下轮收入，三处的矿、知识和 QIC 与直接 Pass 完全相同，钱分别多 1、7、4。上述 159 次 Pass 的同手免费行动里没有人卖矿换钱。

| 四人 LF 开局 | 触发桌数 / 座位数 | 上版 → 先兑换的终分/座 | 终分配对差/座 | 普通联邦差/座 |
| --- | ---: | ---: | ---: | ---: |
| 固定 80 桌 | 25 / 28 | 106.643750 → 107.184375 | +0.540625 ± 0.285371 | +0.018750 |
| 既有独立 160 桌 | 58 / 67 | 105.148438 → 105.839063 | +0.690625 ± 0.201757 | +0.020313 |
| 180101 起 160 个新开局 | 50 / 57 | 105.840625 → 106.218750 | +0.378125 ± 0.148813 | +0.006250 |
| 合计 400 个去重种子 | 133 / 152 | 105.724375 → 106.260000 | +0.535625 ± 0.115292 | +0.014375 |

400 桌共 195 次在准备 Pass 时触发，R2 至 R5 分别 5、30、120、40 次。所有 746 次单项兑换均为矿换钱，正式候选据此只处理矿。各桌内先对实际兑换的座位等权、再对触发桌等权，本人终分 +5.807 ± 0.871 VP。这里的触发席是条件样本。固定组普通联邦 528 → 534 枚，达到 1.668750/座。数据为 `capped-resource-sales`。

正式默认入口在全部 400 个开局中共执行 167,633 手。逐桌核对四座终分、普通联邦数和每次出售的轮次、座位、兑换序列及最后所取的推进片，全部与隔离实验一致。正式版对上述三个实盘位置分别强制实际 Pass 或兑换后再取同一片，之后让四座自由进行到终局，本人差为 0、+3、−5 VP。全仓类型检查、64 个文件中的 964 项测试及差异格式检查通过。

在上述新 160 个种子上让新旧版各坐两席，再互换座位。110 桌整局无出售机会，两种编组沿同一轨迹；其余 50 桌各实跑两种编组，共 42,064 手。全组按同一座位在两局里所用的版本配对，采用规则者 +0.310938 ± 0.151897 VP，第一名份额 +1.250 ± 0.728 个百分点，并列平分。

### 兰提达的第八枚附加矿

附加矿能提供收入和联邦电力，但无法升为贸易站。若八枚全成了附加矿，以后便无法通过升级将矿收回版图。在卖矿实验 400 桌中，取每个实际卖过矿的座位的首次出售局面，53 个兰提达席位有 19 席当时已放下八枚附加矿。这是按资源溢出筛过的席位。11 个人类同族席位的 R2–R6 轮首快照，附加矿依次平均 1.55、3.73、5.09、5.82、6.27，五个轮次最大值都不超过 7；其中只有 1 席属全样本赛前排名上四分位。

从 11 个真人 R1 起点用 AI 接管，5 桌在前五轮原本要把最后一矿放到对手星球。仅在普通行动阶段遇到这个选择时，排除立即放出第八枚附加矿的选项，沿用生产版选其余行动，并允许到第六轮再放。全部 11 席本人 +2.273 ± 2.877 VP，全桌每座 +0.614 ± 0.466。五个触发席本人差依次为 +24、−11、−6、+3、+15。181101 起 160 个新随机开局中有 47 个同族席位，20 席触发，全部 47 席本人 +3.362 ± 1.573，全桌每座 +0.809 ± 0.360。只有另有合法普通矿才干预的版本在 47 席为 +2.766 ± 1.409。两批中原本会放下的第八矿全是普通建矿行动。

把限制接到估价入口后，以 182101 起 320 个新种子核对。第一版有 69 席兰提达，同族 +5.870 ± 1.865 VP，但仍有 15 席在前五轮用尽可升级矿，逐局追查有 8 次是在免费支付计划的最后一步，另有 6 次是直接在失落星球建矿、1 次是用射程推进片建矿。已殖民的失落星球也能放附加矿，地图上其所有者由卫星字段表示。修订版在继续支付计划前即筛选合法候选，并覆盖失落星球和拿奖励后的免费建矿。免费建矿若所有合法落点都必须用掉最后一矿，则保留合法选项，玩家可以完成待决。第六轮恢复全部合法建矿位置。

同一组 320 个种子中，上版 69 个同族席有 31 席在第六轮前用完，修订版为 0；第六轮也计入后分别为 39、14。69 席本人平均 +6.507 ± 1.875 VP，四座终分合计增加 384 VP，即每座 +0.3000 ± 0.1093。并列第一按份额均分，同族第一名份额由 12 增至 18。这个种子组用于核对修订，后续用不同种子验证。

在卖矿版本的三组共 400 个种子上复验完整规则。固定 80 桌含 23 个同族席，9 桌改变终分，全桌每座 +0.250000 ± 0.145339 VP，同族 +10.043 ± 3.697。既有独立 160 桌含 39 席，18 桌改分，相应为 +0.104688 ± 0.102936、+4.128 ± 1.657。180101 起 160 桌含 49 席，21 桌改分，分别为 +0.435938 ± 0.177501、+6.510 ± 2.414。固定组全部 80 桌均从 setup 使用默认入口进行至终局，含本族及其余 57 张对照桌。当前固定 320 席合计 34,379 VP、540 枚普通联邦，即 **107.434375 VP / 1.687500 普通联邦**，距 147.926 的阶段参照尚差 40.491625 VP。

合并本轮两项生产变更，同一批 400 个去重开局与 Firaks 改进后的上版逐座配对，固定 80 桌每座 +0.790625 ± 0.319013，既有独立 160 桌 +0.795313 ± 0.218729，180101 起 160 桌 +0.814063 ± 0.225459。400 桌整组 105.724375 → 106.526250 VP/座，即 +0.801875 ± 0.140566。普通联邦 1.650625 → 1.671875/座。

183101 起另取 320 个未参与修订的连续种子。有兰提达的 71 桌分别用新旧版本从 setup 打完；其余 249 桌没有该种族，按规则的适用范围计零差。前五轮出现八枚附加矿的席位由 35 降至 0，第六轮新版仍有 15 席放下了第八枚。全部 71 个同族席本人 +8.183099 ± 1.795177 VP，27 升、36 平、8 降；四座终分按全部 320 桌每座 +0.366406 ± 0.126179，普通联邦 +0.006250 ± 0.003653。数据为 `lantids-last-mine`。

最终固定 80 局共 34,365 手。工作区五个包的类型检查、64 个文件中的 965 项测试、差异格式检查均通过。

### 卖出溢出矿后当轮建设

从卖矿实验的 400 个种子中，取 133 桌 152 个实际出售座位的首次出售局面。每卖出一矿就检查一次合法集；只有此时 AI 会选一项原本付不起的建设才分支。一条路径执行最少次数的兑换后建设，另一条按原计划卖完并拿同一推进片，两边随后都由包含兰提达末矿规则的同一版本打到终局。

93 个局面在出售过程中出现新的合法建设，81 个局面中建设成为首选。按原桌聚类，全部 81 处的本人终分差为 +0.704 ± 1.686 VP，全桌每座 −0.147 ± 0.603。普通矿升贸易站的 35 处来自 34 桌，本人 +6.618 ± 2.099，全桌每座 +0.750 ± 0.914；40 处普通建矿本人 −3.577 ± 2.445，全桌每座 −1.019 ± 0.824。此外 6 处升级或特殊行动本人 −3.333 ± 3.827。81 个对照分支里 75 个逐座复现采集根局面时的旧终分；表内比较均采用本次两条实际分支。实盘已验证的 699 次普通矿升站中，47 次带同手免费兑换，其中 42 笔是一魔力换钱、4 笔是卖矿换钱。

在 185101 起另外 160 个新随机开局中，按邻近折扣或原价所缺的确切钱数出售余矿。只在筹资后的估价会选刚刚能付清的贸易站时改升，其他情况按原计划 Pass。9 桌出现 11 次改选，全桌 −0.02031 ± 0.06143 VP/座，触发席本人 +2.667 ± 4.052，普通联邦 +0.00313 ± 0.00383/座。这一策略未纳入默认版本。数据为 `overflow-funded-building`。

### 异星人的研究所与六点建筑电力联邦

78 张实盘中有 23 个异星人席位，22 人建了研究所。可从实际棋子、强电科技片和卫星完整核对的 87 次成联中，79 次建筑电力恰为 6；其余八次为 7。另三次地图不全，未归类。赛前排名上四分位的八个同族席位中，33 次可核对的成联有 31 次恰为 6。18 席在建成研究所的当轮就组了六电联邦，其中 12 人下一次主行动即成联，四人隔一次主行动。上述 18 席在该轮共组了 26 次六电联邦，16 次包含新建的研究所。

在八个可逐手核对的人类研究所决策上，按原来的免费行动付清费用后建研究所，或改为同一局面的 AI 选择，再用当前 AI 从两个分支打到终局。这八处六电联邦的最少卫星都严格少于原局面所需的卫星，并且严格少于建成后用七电成联的最低费用（无合法形状视为不可达）。实际研究所路线的本人终分差依次 +25、+12、+1、−3、+7、+16、−1、+39 VP，均值 +12.000 ± 5.096。

从 R1 接管全部 23 个同族实盘，默认仅一席建研究所。每次能用一手研究所取得上述严格卫星优势就选择它，使 12 席建成，六电联邦由 1 增至 19，全部联邦由 38 增至 42；本人 −1.217 ± 2.026，全桌每座 −0.380 ± 0.666。184101 起 200 个新种子有 56 个同族席位。同一规则使建研究所由 11 增至 29，六电联邦 14 → 53，但全部联邦只有 105 → 106；本人 −3.232 ± 1.585，全桌每座 +0.621 ± 0.453。只认零卫星改变一桌，本人 −0.071 ± 0.071。已有实验室或学院才建则本人 +0.375 ± 1.230，全桌每座 +0.884 ± 0.436。保留当前默认研究所决策。数据为 `xenos-six-power`。

### 八枚矿都在图上时，升贸易站收回一枚矿

在 78 张四人 LF 实盘按桌、轮、玩家与坐标核对贸易站升级前的建筑库存，再查找同一玩家在该轮的下一次建矿。排除了 Firaks 降级与失落星球的免费建筑。用尽八枚矿时有 796 次可核对的升级，296 次紧接着建矿（37.2%），616 次当轮建矿（77.4%）。尚有库存时相应为 154/1,086（14.2%）、663/1,086（61.0%）。两组都有当轮下一手的记录。升级出现的轮次分布不同。

取 R3–R5 有完整前缀的 54 张不同实盘，每桌只取首次用尽矿后升站。保留人类同手的免费支付，在同一局面走人类原选的贸易站或当前 AI 首选，其余行动交给同版 AI。49 桌两者选项不同。全体行动者终分差 +2.685 ± 1.890 VP，全桌每座 +0.255 ± 0.662。13 桌还能核对到人类下一手就用了矿，这些座位本人 +6.769 ± 4.484。下一手选其他行动的 31 桌 +1.484 ± 2.369。前缀未覆盖下一手的 10 桌 +1.100 ± 4.191。标准误均按桌计算。

186101 起的 80 个原生随机开局分别测试四种决策。R1–R5，在升站后的自有库存与行动费用下重新决策，只有其首选会用掉收回的矿才考虑改升。原定 Pass 时改升，7 桌触发，全桌每座 +0.237 ± 0.157，触发席按桌等权 +6.714 ± 2.714。原定行动还会让该升站与目标组合失去时也改升，16 桌触发 26 次，全桌每座 +0.566 ± 0.231，触发席 +8.750 ± 3.350。R6 则比较当下 Pass、只升站、升站再建矿的本人直接结算分，最后一种必须严格胜过前两种。到本人再动时仍查合法性与实际增分。12 桌触发 16 次，全桌每座 +0.209 ± 0.077，触发席 +8.458 ± 2.030。仅在其余三座已 Pass 时改升只触发 3 桌，全桌每座 +0.016 ± 0.023。四种候选分别与同一原版对照。数据为 `mine-supply-upgrade`。

末轮另验证一个可以直接用于对局的版本。当前策略准备 Pass 且矿库存为零时，逐个结算可支付的普通升站和叛乱号升站，再枚举升站后实际付得起的普通建矿。选择两手后的本人结算分最高、且严格超过当前 Pass 和只升站的选项。真正轮回本人时按当时的地图和资源重新选择，允许改走其他行动。单独测试了矿库存大于零时检查直接建矿，以下三组均未改变任何选择。

| 四人 LF 样本 | 触发桌 / 升站次数 | 全桌每座终分差 | 触发席本人终分差 | 全桌每座普通联邦差 |
| --- | ---: | ---: | ---: | ---: |
| 78 张人类实盘的 R6 轮首 | 23 / 29 | +0.31410 ± 0.13659 | +5.732 ± 1.591 | +0.00321 |
| 187101 起 160 个新开局 | 41 / 54 | +0.35781 ± 0.09994 | +9.752 ± 1.167 | +0.01563 |
| 固定 80 个开局 | 17 / 22 | +0.39063 ± 0.16817 | +8.843 ± 1.718 | +0.00938 |

触发席先按每桌取均值，再取跨桌均值与标准误。160 个新开局全部从 setup 生成，原版和候选从同一第六轮起点继续。有触发的桌先核对原版在该起点重打的四座终分、联邦数、每次拟改选择与从 setup 的完整记录。固定 80 桌的原版终分和联邦数逐座复现上一版记录。人类轮首的 29 次升站中，8 次使用叛乱号。新 160 桌和固定 80 桌各有 3 次使用叛乱号。

在新 160 桌中，正式入口从 setup 重打了有改选的全部 41 桌。逐手对照上一版加隔离策略，复现 54 次改选和四座终局结果。随后在共同的 R6 起点由新旧版各坐两席，再交换座位。其余 119 桌的上一版全程未出现触发机会，两种座位分配沿用同一行动序列，差为零。按 160 桌聚合，换成新版的同一座位平均 +0.884375 ± 0.160365 VP，普通联邦 +0.015625 ± 0.004799/座。

正式入口在固定 80 桌共执行 34,645 手，四座终分、普通联邦和全部 22 次改选逐桌与隔离验证相同。固定 320 座合计 34,504 VP、543 枚普通联邦，均值为 **107.825000 VP / 1.696875 普通联邦**。与新增的 41 张触发桌合计执行 52,684 手，其中 21,614 手还逐手比较了实际选择与隔离策略。前五轮升站的证据目前只有探索用的 80 桌，默认版本只启用末轮规则。

全仓五个包类型检查通过，64 个测试文件的 968 项测试全部通过，差异格式检查通过。

### 前五轮收回矿的独立复验

在 188101–188260 的 160 个新开局中，四座从 setup 打到终局，两边都启用已验证的末轮升站。只在原定 Pass 时提前升站，15 桌共改选 16 次。16 次都在本人下一次主行动用掉刚收回的矿，其中 15 次使用原来估算的同一选项。全桌每座 −0.1234 ± 0.1434 VP，触发席按桌等权 +3.3000 ± 3.1862，普通联邦每座 −0.0016 ± 0.0065。

如果原定行动会失去该升站与建矿组合，也允许改升。36 桌共改选 58 次，55 次下一手用掉了矿，50 次使用原先估算的选项。全桌每座 +0.0141 ± 0.2104，触发席 +1.2222 ± 2.1730，普通联邦 +0.0031 ± 0.0086。两种策略都能频繁兑现第二手，但新开局的实际终分没有复现探索组的提升。保留前五轮的原决策。数据为 `mine-supply-upgrade/prefinal-fresh160.jsonl`。

### 末轮建造后组联邦

78 桌实盘在 R6 有 417 次成立联邦。同一玩家的上一次主行动中有 94 次记有建矿、94 次记有升贸易站、9 次记有升研究所。这里按原始通知归类，一手有多项效果时优先记升级。能够逐手重建的连续前缀包含 18 次联邦，其中 9 次上一手是普通建矿、升贸易站、升研究所或叛乱号升站，且建设后可以直接核对本座的局面。6 次在建造前没有任何可支付的联邦，建造后玩家实战所选的建筑、卫星和标记已全部合法，均包含新建或升级的地块。另外 2 次建设前已可成联，仍选择了包含该建筑的形状。其余 1 次实际形状没有包含该建筑。

让当前默认 AI 从 78 张人类 R6 轮首接管，另从 189101 起完整重打 80 个新开局。632 次末轮 Pass 中，检查可支付的普通建矿、升贸易站、升研究所和叛乱号升站，没有找到原本无法成联、建造后能用包含该格的合法形状和标记提高本人结算分的机会。再检查 AI 已选择上述建造时的同类落点。要求资源净支出相同，落点本身的直接结算分不低于原选择，且能新增可立即结算的联邦。这 158 桌共检查 1,121 次相应建造，改选为零。

从 R2–R6 经逐步核验的人类前缀，每桌只取第一处由上一手建设新解锁、且能立即按真实成员、卫星、标记成联的案例，共 20 张不同桌。在原始支付状态固定人类的行动类型和净资源支出后，用 AI 从合法落点中选择，20 桌都保留了成联机会，15 桌与人类同格。按人类原选落子相对同类 AI 落点，随后四座用当前策略打完，本人 −0.600 ± 0.478 VP。相对允许 AI 自由选择主行动，本人 +4.700 ± 2.577。保留原版的选址。数据为 `final-build-federation`。

### 末轮用库存矿和 QIC 为暮光号圣器补豆

对 78 张实盘按当轮行动者检查拿圣器前的免费兑换。末轮 73 次拿圣器中，50 次同手有兑换，30 次的兑换通知同时记录付矿和取得实体魔豆。12 次在弃六豆之前只有一笔等量矿换豆，其中 11 次弃豆记录无脑石。从弃后魔力碗、六豆费用和换入数量可还原，至少 7 次在兑换前付不起。第 2 至 5 轮共 141 次拿圣器，同手付矿并取得魔豆 8 次。

隔离候选只检查已登陆暮光号、仍有圣器、原策略准备终轮 Pass 且实体魔豆少于六颗的局面。优先用已有矿，矿不足则用 QIC 按颗换矿，补至刚好六颗。按引擎实际支付、弃豆和圣器效果结算，只在本人分数严格超过直接 Pass 时整笔执行。仍有待选科技或免费矿的圣器结果不参与报价。78 张人类实盘从第六轮轮首接管，18 桌触发 20 次，全桌每座 +0.37179 ± 0.12591，触发席 +6.27778 ± 1.07270。190101 起 80 张新开局，16 桌触发 18 次，全桌每座 +0.37812 ± 0.09611，触发席 +7.00000 ± 0.90830。两组普通联邦总数均持平。试验中首次遇到需要枚举 Firaks 特殊行动时，脚本调用了未导出的符号。修复后从未完成桌继续，按桌号去重核对了 78 + 80 张完整结果。

同一批分别对照了回收贸易站或实验室的末轮策略。库存为零时，按可回收的棋子、升级来源及目标，在每组内先用当前策略选第一手，再实际结算能立即用掉该棋子的第二次升级。要求两手后的本人结算分严格超过 Pass 和只升一次。两组均未触发。人类第 2 至 6 轮有 167 次在贸易站库存为零时收回贸易站，28 次下一手即用，99 次同轮再用。实验室分别是 183、9、80 次。数据来自升级前库存与同轮本人的行动记录，含 Firaks 降级与 Bescods 的建筑链。

191101 起的另 160 个开局分别对照两种支付顺序。只补足魔豆，43 桌共领取 51 件，全桌每座 +0.47969 ± 0.07964。补足后，对每个可选圣器复用原有的弃豆前换钱规则，再比较本人结算分，43 桌共领取 52 件，合计执行 31 次魔力换钱。全桌每座 +0.52344 ± 0.08891，普通联邦每座 +0.00156 ± 0.00156。触发席按桌等权 +7.18605 ± 0.74338 VP，按实际席位计 46 席上升、1 席持平。两种报价逐桌配对，加入换钱每座另增 +0.04375 ± 0.02403。种子 191104 中莫维德先用一矿换豆，再用一 QIC 换一矿补第二豆，弃豆前用一魔力换钱，拿到科学圣器后由 111 升至 119 VP。两条分支都使用当前的末轮收回矿规则。

固定 80 桌用上一版逐座核对终分和普通联邦，再与含换钱的新版配对。23 桌领取 25 件圣器，弃豆前额外换钱 21 次，320 席合计 34,651 VP、543 个普通联邦。均分由 107.825 升至 108.284375，差值 +0.459375 ± 0.09595 VP，每座普通联邦维持 1.696875。实际购买的 24 席中 23 席得分提高。种子 9015 的达卡尼人领取三钱三矿圣器时预计比 Pass 多 1 VP，打完后比旧版少 1 VP。以上误差均为逐桌配对的标准误。

生产默认插件从 setup 重打全部固定 80 桌，共 34,819 步。另从已核验的第六轮轮首重打独立样本中触发的 43 桌。这 123 桌逐座终分、普通联邦和每桌补豆购买次数均与实验实现一致，其中 16,336 步也核对了所选行动。在这 43 桌分别让新旧版各坐两席，然后交换座位重打，另外 117 桌在旧策略路径上没有首次分歧。按 160 桌汇总，同一座位使用新版平均 +0.55000 ± 0.09115 VP，普通联邦 +0.00156 ± 0.00156。采用含弃豆前换钱的方案，数据为 `final-build-federation/artifact-validation.jsonl` 与 `artifact-release.jsonl`。固定池均分距人类对照 167.926 VP 仍差 59.641625 VP。

### 哈什·哈拉建研究所后，用信用点补足船格费用

78 桌有 29 个哈什·哈拉席位。28 人建成研究所，按 R1 到 R6 分布为 2、3、5、2、10、6 人。26 人至少做过一次纯信用点兑换。110 笔单一资源的兑换中，54 笔共换 94 矿，51 笔共换 97 QIC，另 5 笔各换 1 知识。23 笔涉及多种资源的通知另列。15 桌有 29 次在信用点换 QIC 后同手支付暮光号重结算或叛乱号拿科技片，分别是 18、11 次。逐次扣除刚换入的 QIC，29 次在兑换前都不足三颗，其中 28 次恰好买足，另一次多买。5 次在建研究所的同一轮，3 次在建成后的两次主行动以内。

逐手核验的实盘前缀有 15 张不同桌能复现研究所升级，另有 6 张不同桌能复现上述信用点支付和船上行动。分别固定人类这一手，再由当前 AI 打完，对照分支从相同局面全权交给当前 AI。研究所分支的本人终分差为 −1.067 ± 4.063 VP，换 QIC 上船格为 −9.000 ± 3.044。先在两边完成同一笔人类免费支付、仅替换主行动时，本人分别为 −0.600 ± 3.975、−10.000 ± 5.955 VP。每类每桌只取最早一处。对照组的 AI 自行完成跨免费行动的支付计划。

在 29 张同族人类桌从 R1、R4 分别接管，另在 192101 起 200 个随机种子中，从 setup 跑完全部 41 张同族桌。只在前五轮原选 Pass 时，以信用点补足三颗 QIC，要求兑换后的首选确实是这两种船格。另测按原定推进片结算下轮收入，把会溢出的整四钱换一 QIC。两项均未触发。从人类 R1 轮首接管时，AI 只有 5 席最终建成研究所；41 个原生同族席只有 8 席建成，其中 6 席到末轮才建。

再测提前建造研究所。要求原本准备 Pass，或原选主要行动会使玩家失去所有当前可支付的研究所升级。先实际结算研究所，再检查用恰好补足的信用点买 QIC 后，船格是否成为首选。另一版也允许以信用点逐矿兑换，让原本付不起的实验室或学院升级成为首选。只替换第一手，下一手仍按对手回应之后的实际局面决策。仅认船格时，29 张人类桌从 R1、R4 接管的同族本人分别 −1.828 ± 1.746、−1.241 ± 1.037 VP，41 个原生同族席 +0.585 ± 2.214；也认拿科技片的建筑升级时分别 −2.276 ± 2.070、−1.448 ± 1.495、+0.024 ± 2.988 VP。原生同族席建成研究所的数量由 8 增至 24，按全部 200 桌计每座 +0.049 ± 0.166 VP。两版均未采用。数据为 `hadsch-cash-funding`。

### 每轮收入直接获得两颗 III 区魔豆的圣器

按 78 桌实盘的首轮轮首核对暮光号供应，25 桌有这件圣器。原桌 22 人首轮领取、2 人第二轮领取，1 桌直到终局都在船上。用当前默认 AI 从这 78 张人类轮首打完，同一批可购买的桌只有 7 桌在 R1 领取、2 桌在 R2 领取、1 桌在 R4 领取，15 桌无人领取。另从 193101 起取 160 个原生开局，其中 42 桌有这件圣器，原策略分别在 R1、R2 领了 14、6 次，22 桌无人领取。作为对照，另一件每轮给一知一矿的圣器出现在 23 张人类桌，原桌 10 人首轮领取，第二、三轮分别 3、2 人领取。

隔离实验要求已登陆暮光号，余下的收入阶段合计至少能返还六颗实体魔豆，即购买费。在可直接支付时只看两种情况：未 Pass 的其他座位也已登陆且付得起，或原行动会令本人退出当轮或支付后少于六豆。购买前沿用既有的实付弃豆前换钱逻辑。只因其他座位付得起而改选，人类起点和新 160 桌都只触发 4 桌，两组每座终分差分别为 −0.106 ± 0.081、+0.022 ± 0.029 VP。也包含本人会放弃购买资格时，分别触发 16、22 桌，触发者 +8.625 ± 7.460、+12.727 ± 3.127 VP，按所有桌的四座均分分别 −0.301 ± 0.232、+0.464 ± 0.262 VP。另一项只在原选 Pass 且豆不足时，用库存矿和 QIC 凑足购买费，两组触发 2、7 桌，全桌每座 +0.401 ± 0.298、+0.105 ± 0.091 VP。每桌只有一件，差值按桌配对。数据为 `income-artifact-before-pass/pilot.jsonl`。

在 194101 起的 320 桌中有 101 桌提供该圣器，原策略领了 42 件。另在固定 80 桌中有 29 桌提供，原策略领了 12 件。两批分别比较只替换原选的另一件同价圣器、只在 Pass 前补豆，以及在这两类原决定中择机购买的方案。后一方案也会在准备 Pass 且库存足够时直接购买。所有组均须满足余下收入可返还六颗，使用同一套弃豆前换钱和最少补豆程序。

| 改选的条件 | 320 个新开局，每座 VP 差 | 固定 80 个开局，每座 VP 差 |
| --- | ---: | ---: |
| 另一件同价圣器 | +0.3063 ± 0.1653 | +0.0031 ± 0.4382 |
| 原选 Pass 且需要补豆 | +0.0914 ± 0.0457 | +0.0938 ± 0.2689 |
| 原选 Pass 或另一件圣器 | +0.4250 ± 0.1852 | 0.0000 ± 0.4642 |
| 也允许为已登陆的对手或即将花掉的六豆改变其他主行动 | +0.3820 ± 0.1798 | +0.2219 ± 0.4623 |

选第三种条件另作独立检验。320 桌有 54 桌改选，其中 44 桌原本终局无人购买，9 桌原本由另一人买到，1 桌原本由本人稍后买到。购买者本人 +13.574 ± 3.184 VP，全部桌普通联邦 +0.0102 ± 0.0061/座。固定池 16 桌改选，14 桌原本无人购买。购买者 +7.938 ± 5.706 VP；四座合计仍为 34,651 VP，普通联邦由 543 降至 541。数据为 `income-artifact-before-pass/validation.jsonl`。

195101–195580 另取 480 张未用于选择条件的新桌，固定采用“原选 Pass 或另一件圣器”并重新验证。169 桌有圣器，83 桌改选，其中 47 次原要拿另一件圣器、36 次原要 Pass，14 次须先补魔豆。四座都用候选时，按全部 480 桌每座 +0.18802 ± 0.13529 VP、普通联邦 −0.00104 ± 0.00547。改选者本人 +11.6024 ± 2.6656 VP、普通联邦 +0.1928 ± 0.0695；55 人上升、2 人持平、26 人下降。再让新旧各坐两席，交换座位后，同一座位用新版平均 +0.66979 ± 0.21940 VP、普通联邦 +0.01250 ± 0.00614，第一名份额 +1.146 ± 0.583 个百分点，并列等分。圣器只有一件；混合桌如沿原版路径直到同一人首先改选，领走后与已完成分支完全相同，按首个分歧核对并复用。这批实际执行 117,125 步。条件选择用的 320 桌和本批 480 桌合计，四座均用候选时每座 +0.28281 ± 0.10991。独立复验单独如上。

24 名真人购买者都在对局中实际登陆了暮光号，其中 8 人在自己的下一次主行动就买。领取时 16 桌另有玩家已登陆。7 个能够逐手重建的实际购买位置均来自不同桌的 R1。其中 5 个当时有其他仍有行动资格的玩家已登陆、实体豆也足付。固定同一笔人类免费支付，一边拿原选魔力圣器，另一边由原版 AI 自选，随后四座均由原版 AI 打完。购买者 +17.000 ± 13.051 VP，四座平均 +5.929 ± 4.309；这七例没有额外的弃豆前换钱，样本不用于决定是否采纳。

正式入口从 setup 跑完固定 80 局（34,894 步）以及独立 480 局里全部 83 个触发桌（35,844 步），所得 163 桌四座终分、普通联邦和每桌改选数逐一复现隔离结果。在其中 106 桌共 46,194 步同时与冻结原版加实验规则逐手核对。种子 195157 的购买者 R1 原要 Pass，用一矿补一豆、弃豆前换一钱后购入，终分 103 → 146 VP，普通联邦 1 → 3。正式固定 320 席仍为 **108.284375 VP**，普通联邦 **1.690625/座**。正式策略只覆盖原选 Pass 或圣器，保留其余主行动；检视、弃豆及收入沿用引擎规则。数据为 `income-artifact-before-pass/confirmation.jsonl`、`official-final.jsonl` 及 `human-forks.jsonl`。

### 用矿石补联邦卫星支付

78 张四人 LF 人类桌记录 1,112 次组联邦，其中 1,036 次来自非伊维茨玩家。核对非伊维茨、非塔克隆的有卫星联邦，按结算后循环三区普通豆倒推支付前库存，盖亚区单列。前五轮 544 次中，437 次能核对全部支付且无混合兑换和撤回。可核对的 11 次先用矿换豆分布在 10 桌，合计花 12 矿；只有 4 次原本缺豆，合计缺 5 颗，其余 7 次原库存足以支付。第六轮 356 次中可核对 217 次，21 次先买豆，16 次原本缺豆，实际用了 42 矿，原本合计缺 33 颗。这些计数限于支付记录单纯的样本。

在原版 AI 准备前五轮 Pass、手头没有合法联邦且库存矿足以补齐最少卫星费用时，模拟换豆、弃豆前换钱和实际成立联邦。人类 R3 起点 78 桌，原生 196101 起另 80 桌。无条件补缺分别触发 23、25 桌，按桌配对的四座均分差 −0.1154 ± 0.3218、−0.0656 ± 0.3067 VP。只在付款后 AI 也首选建联邦时做，分别触发 6、13 桌，−0.0256 ± 0.1226、−0.1656 ± 0.2271 VP。另要求结算可回收所付矿或至少留有相当于缺口的豆，两组各触发两桌，改选者本人分别 +8.5、−9.0 VP。在本就准备建的联邦前把会被矿上限截掉的收益用于保豆，要求相同结算资源且实际多留相应豆数，两组均未触发。这些方案未采纳。数据为 `federation-token-stock-verified`。

### 塔克隆被动充能的脑石和研究所新豆

官方基础规则的塔克隆条目明确允许研究所新豆在被动充能前或后领取。参考引擎在每一区内提供普通豆或脑石的移动选择，I 区所有实体都参加顺序判定。对 78 桌中的 18 张塔克隆桌按被邀玩家、行动玩家和前后魔力快照核对。424 次被动充能能逐项核对，另有 1 次前后库存不一致，排除。建研究所前共 271 次，其中 155 次旧处理得不出实际结果，102 次只有同区先移脑石能重现。建成后共 153 次，99 次旧处理得不出实际结果，34 次只有先充能再拿豆能重现，63 次只有同区先移脑石能重现。统计限于已接受且能识别的邀请；后两类可以重叠。数据为 `taklons-passive-decisions/observations.jsonl`。

正式引擎用三只普通豆碗、脑石位置和实际 VP 扣费合并等价选择，网页提交所选结果。新局写入独立规则版本；旧局按原版位置重放。种子 42 的双人塔克隆局以 SQLite 实际走完新旧两个版本。新局 176 步，塔克隆接受 6 次，其中 3 次使用显式顺序。旧局 175 步，移除数据库中充能版本字段后重放。两局均核对了响应后重启恢复、单步撤销、重新提交，以及网页从导出记录重放到终局，与服务端逐字段相同。

固定 80 桌按新旧规则分别从 setup 打完，旧版四座终分、普通联邦、步数逐桌复现上一次正式结果。新版 35,007 步，四座均分 **108.45625 VP / 1.70625 普通联邦**，每座分别 +0.17188 ± 0.35349 VP、+0.01563 ± 0.01625 普通联邦。22 个塔克隆席 +6.818 ± 4.119 VP。78 张人类桌从 R1 轮首接管的 18 个塔克隆席 +3.444 ± 2.294 VP。新抽 197101–197420 的 320 桌，71 个塔克隆席 +3.451 ± 2.426 VP，全部桌均摊 +0.50625 ± 0.20865 VP。差值按相同起点配对，误差为按桌计算的一倍标准误。无塔克隆的新随机桌，两条规则和策略路径一致，计零差。

独立的 198101–198420 共 320 桌另加一个同规则对照：两边都按新规则结算，比较 AI 在真实邀约时可以择序，或只允许该 AI 使用默认结算顺序（先拿豆、同区先移普通豆）和放弃。82 个塔克隆席，可择序相对默认顺序的本人终分 +1.488 ± 2.225 VP，按全部桌每座 −0.07031 ± 0.19299 VP。可择序相对完整旧版，本人 +1.610 ± 2.291 VP，全部桌每座 +0.01250 ± 0.19426 VP。两批新增随机种子合计 640 桌，相对旧版本人 +2.464 ± 1.662 VP（153 席），全部桌每座 +0.25938 ± 0.14277 VP，普通联邦 +0.00742 ± 0.00531/座。独立组估计仍跨零。完整配对数据为 `taklons-passive-decisions/{fixed80,human-final,fresh320,independent320}.jsonl`。

逐局取出引发邀约的实际建造坐标，按半径二内的塔克隆建筑和未覆盖的科技片重建了上述全部 424 次邀约，金额为 1/2/3/4 的次数分别为 194/154/63/13。34 次实充低于邀约，4 次原有 VP 不足以支付全量。把同一邀约金额、原 VP、普通豆四区和脑石位置送入正式枚举、预览与 apply，424 次都能复现实充量与最终分布，旧规则下能复现 170 次。194 次可选不同脑石位置时，193 次真人选择更靠近 III 的那个；88 次可选不同即时可花魔力时，82 次真人选择较高值。对照逐颗分支移动的独立枚举，在 2,400 个构造局面（含 VP 上限、脑石在盖亚区和已移除）核对结算全集及去重，最多有四种不同的接受结果。数据为 `taklons-passive-offer-reconstruction`。

另核对同批实盘中本人为主要行动者、处在 BGA 状态 21 或 27、可由纯充能解释的 175 次充能。既有普通充能函数在其中 105 次给不出实盘分布。41 次库存前后或普通豆净增无法用纯充能解释，已排除。本次版本只增加被动邀约的玩家选择，个人行动产生的充能需要独立处理。数据为 `taklons-own-ordinary-charges`。

### 塔克隆研究与科技板的主动充能

上轮的 175 次同一玩家主动充能按实际移动数核对，其中 97 次同区可选两种不同分布，97 次真人都把脑石往更高的区移动。这轮从事件还原奖励面值。研究事件必须能从上一份本人研究快照确认是升到三级，四充科技片由 BGA 行动格 20 识别，停靠由探索记录及船上穿梭机顺序识别并先结算盖亚区费用。216 条候选中，34 条魔力快照或费用无法对上，另有 4 条未确认来源、2 条升轨前级别未核实。可逐项核对的 176 条包括升三级 56 次、四充片 90 次、停靠 30 次。前两类分别 38、55 次可以选择不同脑石位置，真人全部选择靠近 III 区的分布。46 次升轨、76 次四充让脑石进入 III 区。塔克隆先付停靠费用，30 次停靠的普通豆可以充能，脑石位置都已确定。三类观察均实际充满了奖励的移动步数。数据为 `taklons-own-sources`。

普通充能原先会在脑石还留在 I 区时，把 II 区的普通豆移入 III 区。新局主动奖励先清空整个 I 区，同一区的两种分配如果结果不同，玩家可选最终脑石位置。正式引擎从普通升轨和四充科技板入口重现上述 146 次局部结算，另核对 30 次停靠付款后结算。原处理分别能重现 15/56 次升轨、30/90 次四充和 30/30 次停靠。种子 199149 的四人局让塔克隆首个待选主动充能取普通豆优先，在选择前后从 SQLite 恢复、撤销并改回同一选择，终局与网页从头复盘、服务器恢复均逐字段一致。新局 386 步（两次脑石选择），只开放被动择序的旧版 393 步，缺少版本字段的历史局 390 步。三套规则分别重放。

先隔离比较直接执行脑石优先且沿用既有收入分批和拿豆顺序的策略。78 张人类 R1 接管桌有 18 个塔克隆席，199101 起 160 个新开局有 41 席。只改主动充能，同族本人分别 +0.556 ± 2.030、−0.707 ± 1.158 VP；只改轮初收入，分别 +0.667 ± 0.918、+0.707 ± 0.890 VP；两者都改，分别 +0.667 ± 2.093、+2.122 ± 1.529 VP。这里通过原子结算比较，未给真人增加待决。主动充能加入真实玩家选择后，两组分别出现 14、34 次选择；AI 选择脑石优先的正式候选，相对前版同族本人分别 +2.222 ± 2.033、−1.927 ± 1.344 VP，全桌每座 +0.07372 ± 0.12436、−0.13594 ± 0.14292。差值按桌配对，误差是一倍标准误。这一轮的收入实验只用于区分充能来源。数据为 `taklons-own-policy/{human,fresh160,release-human,release160}.jsonl`。

正式版也修正了末轮私有资源行动的模拟，使四充板使用与对应对局一致的脑石规则。固定 80 个种子从 setup 重跑完 35,083 步，四座均分 **108.328125 VP / 1.70000 普通联邦**，相对上一版分别 −0.12813 ± 0.17961 VP、−0.00625 ± 0.00625 联邦。22 个塔克隆席平均 −2.409 ± 1.818 VP。最终版本与修改末轮模拟前的主动充能版本在这 80 桌逐桌一致，包括步数和选择数。

另取 200101–200420 独立验证，有 77 个塔克隆席、50 次主动选择。这些席位相对上一版平均 +2.169 ± 1.150 VP（19 升、48 平、10 降），全部桌每座 +0.09453 ± 0.11318 VP、+0.00156 ± 0.00495 普通联邦。固定使用同一套新规则、仅在实际待决把 AI 改为普通豆优先，脑石优先相对它的本人差为 +0.714 ± 1.113 VP，全桌每座 −0.05078 ± 0.08331 VP。主动充能规则修正保留；配对结果未显示整体得分稳定提高。类型检查、64 个测试文件中的 985 项测试及差异格式检查通过。结果见 `taklons-own-policy/{fixed80,final-fixed80,confirmation320}.jsonl`。

在相同主动充能规则下，再对四充科技片分别试了三种估价改动。第一种按实际充入步数估使用价值，若脑石由 I 或 II 区进入 III 区，额外计两点可花魔力。第二种只在拿片时计入本轮尚未使用的这项额外收益，沿用行动格的 0.6 系数。第三种在前瞻中立即处理原 AI 将会选择的脑石分配，继续评估后继行动。78 张人类首轮接管桌有 18 个塔克隆席，基线只有 1 席取得这张片、使用 3 次；同时改拿片和使用估价后有 2 席取得、使用 7 次，同族终分差 +0.056 ± 0.286 VP，全桌每座 −0.032 ± 0.024 VP。在 201101–201200 的 100 个新开局中，22 个塔克隆席在各方案下均未取得四充片。模拟立即完成脑石选择在两组均未改变任何座位终分。三项调参均未采用。数据为 `taklons-own-tile/{human,fresh100}.jsonl`。

用这 18 张原桌每个真实轮首重建的 108 个局面，再次逐手核验行动前缀。所有主要行动照常枚举，塔克隆的被动和主动充能都要求选择后的普通豆四区与脑石位置同时符合通知。保留每手后的资源、得分、建筑、研究与魔力面板校验。相较旧重建，54 个轮首前缀延长、54 个等长，总共从 544 手增至 1,164 手，核对 34,226 个面板字段。新增可还原的选择包含 47 次带被动充能顺序的接受和 18 次主动充能响应。前缀中的塔克隆本人选四充板从 4 桌增至 7 桌，实际使用四充板从 4 桌 4 次增至 12 桌 22 次。

上述 7 桌均能在真人拿四充板的同一局面固定已经发生的免费支付，保持行动来源、建筑、研究轨与其他载荷字段相同，改拿原 AI 在这些候选中选择的另一张标准片。每桌取最早的一次，5 桌在 R1、2 桌分别在 R2 和 R3。从这里均由同一正式 AI 打到终局。拿四充片的塔克隆以后实际使用 3 至 6 次；相对改拿另一片，本人终分差逐桌为 +26、−13、−22、+17、+11、−26、−25 VP，平均 −4.571 ± 8.300 VP。另和解除来源与轨道限制的原 AI 选择相比，本人 +3.286 ± 6.802 VP。7 桌不足以确认强制选片能提高终分。数据为 `taklons-verified-prefix/{old,new,forks}.jsonl`。

### 轮初魔力收入的实际来源和结算顺序

以 78 张普通四人 LF 桌逐轮的收入通知为起点，要求玩家快照、印刷新豆数、充能额、盖亚区、普通豆净增可以对齐。可核对 1,497 次，其中塔克隆 69 次。另从各桌开局重建的经济覆盖板，加上当时的族板、建筑余量、助推片、研究等级、科技片与覆盖状态，逐个还原收入图标。1,497 次均得到与通知相同的新豆和充能总额。按基础规则书要求，每个收入图标一次结清。在图标间枚举顺序，塔克隆在同一区也可选择移动脑石；全部 1,497 次均可重现普通豆和脑石终态。当前引擎的两种整批顺序和轮初脑石处理可以重现其中 1,456 次。

其中 13 次即使允许正确移动脑石，也无法用“全部新豆在充能之前或之后”得到，均能在完整图标间排序后重现。一个席位只有单个 +2 豆图标，必须把这枚图标放在两次独立充能之间。其余 12 次也有不同图标可以前后分配。908 次在完整来源顺序下存在不同终态。1,497 次实盘都实现了可充的最大步数，在此基础上有 1,465 次也使立即可用的魔力达到最高。69 次塔克隆两项都达到。该样本包含 BGA 的自动收入设置；相符率描述平台记录到的选择。数据为 `human-income-bowl-order/{observations,source-order}.jsonl`。

只看现有引擎已经提供的两个选项，按相同的充能规则比较实充步数和 III 区可用魔力。1,497 个实盘终态中，有 393 次与一律先拿新豆相比，实充步数相同、立即可用的魔力更高。实盘的 556 个局面按现有条件会弹出两种顺序，374 次先充能比先拿豆能达到更高的实充步数，或在步数相同时提供更多可花魔力。其余选择仍可能影响以后烧豆或充能的机会。

把这两项作为 AI 轮初选择的优先次序，只有一项严格更好才改选；相同时保留原 AI 的选择。202101 起 48 个新开局中四座共改选 115 次，相对原版多出 138 点立即可用的魔力，每座终分 +0.6094 ± 0.3461 VP，普通联邦 +0.0104 ± 0.0148。同批只改一个由种子轮换的座位，改选 27 次，该座终分 −0.0833 ± 0.4177 VP。固定 80 桌四座共改选 220 次、多出 257 点立即可用魔力，每座终分 −0.2375 ± 0.3914 VP、普通联邦 +0.00625 ± 0.01175。两组均从 setup 打到终局。

另在隔离版本中用每个收入图标的面值枚举完整顺序，同一区可选择移动塔克隆脑石。每次先最大化充入步数，再最大化可花魔力。对照逐个枚举原始图标的独立程序，在 1,497 个实盘起点均给出合法的最优终态。48 个原生开局共 1,152 次收入，7 次实际采用了能超过“两种整批顺序均允许脑石择序”的交错结算，多 9 点可花魔力，2 桌的座位终分改变。完整图标结算相对整批结算全桌每座为 0.0000 ± 0.0596 VP。两者均在隔离引擎直接结算轮初收入，策略搜索中的假设行动仍用原规则。数据为 `income-ready-order`、`income-source-trial`。

固定策略后另测两组独立的 160 个随机 LF 开局。从 203101 起的一组全桌每座 +0.54844 ± 0.35313 VP、普通联邦 +0.01563 ± 0.01101；从 205101 起的一组 +0.41875 ± 0.24829 VP、+0.01875 ± 0.01076 普通联邦。前一组按原策略决策后比较两个真实结果，后一组直接在正式插件的轮初待决入口比较，引擎预览与落子结算共用充能函数。两种实现还在前一组的前 8 桌逐座核对了终分、普通联邦与行动数，新、旧两种配置均相同。

320 个独立种子合计，四座平均 **106.77500 → 107.25859 VP**，配对 +0.48359 ± 0.21553 VP；普通联邦 1.67031 → 1.68750，配对 +0.01719 ± 0.00769。按桌计 78 升、189 平、53 降。连同最初 48 桌和固定池 80 桌共 448 个不同开局，每座 +0.36830 ± 0.17334 VP、+0.01451 ± 0.00608 普通联邦。生产 LF 估价 AI 采用两种现有收入顺序之间的比较，完整图标间的交错结算仍只在隔离实验中使用。配对明细为 `income-ready-order/{pilot48,fixed80,independent160}.jsonl` 和 `income-ready-implementation/{parity8,holdout160}.jsonl`。

从正式工作树重跑固定 80 桌，共 34,878 步，每一桌四座终分、普通联邦数及行动步数都与隔离候选一致。新默认在固定池为 **108.090625 VP / 1.70625 普通联邦**，原版为 108.328125 / 1.70000。206101–206180 另取 80 张新桌，两座用新版、两座用旧版，再交换四座的策略，同一座位在相同开局下配对。320 个座位平均 +0.2031 VP，按桌标准误 0.4465（53 升、224 平、43 降）；普通联邦 −0.0031 ± 0.0151。直接交手的结果尚不能确认竞争优势。全仓类型检查、64 个文件共 987 项测试及 `git diff --check` 通过。结果为 `income-ready-implementation/{final-fixed80,mixed80}.jsonl`。

### 塔克隆脑石与 Nevlas 研究所的换钱记录

在 29 张人类桌核对单颗实体魔豆的实际兑换收入，要求兑换通知、普通豆四区、脑石移动、钱的实际增量与其他库存相符。65 次塔克隆用脑石拿 3 钱、1 次用脑石拿 2 钱。92 次 Nevlas 在有研究所时用一豆拿 2 钱、1 次拿 1 钱。两次未取满时钱库均有足够空间。把 BGA 的脑石支付记号及脑石和普通豆合付换钱接回严格的逐手重建，支付后与通知的魔力、脑石和四项库存核对。塔克隆 108 个轮首的可验证前缀由 1,164 手增为 1,302 手，16 个前缀延长，核对 38,481 项面板字段。数据为 `power-unit-cash-trial/verified-receipts.jsonl` 和 `taklons-verified-prefix/cash.jsonl`。

在已启用新收入策略的 AI 上隔离测试同一颗魔豆换更多钱。当原 AI 已选择一魔力换一钱，且塔克隆需要花 III 区中唯一可花的脑石，或 Nevlas 已建研究所时，用同一颗实体豆试付三钱或两钱。每笔必须合法、库存钱实际增加，结算后逐字段比对所有玩家、棋盘和行动权，确认只有钱数增加。支付计划的后继步骤按新库存重新核验。固定 80 桌有 39 桌含这两族，6 桌实际改选 8 笔，多 13 钱；四座终分平均 −0.0063 ± 0.0618 VP。78 个真人 R3 轮首接管局面，35 桌含这两族，23 桌改选 44 笔，多 61 钱；四座平均 +0.1474 ± 0.1863 VP。多拿钱的收益尚不能稳定延续到终局，默认策略保持此前的支付路径。严格重建新增样本后也用新默认重跑了符合条件的同轨四充片替换，仍是 7 桌，本人相对另一张片 −4.857 ± 8.672 VP。数据为 `power-unit-cash-trial/{fixed80,human3}.jsonl` 及 `taklons-verified-prefix/cash-forks.jsonl`。

### 巴尔塔克人用盖亚改造单元换 QIC

78 张人类四人 LF 桌中有 15 个巴尔塔克人席位。按通知去重后，六轮分别记录到 29、32、35、40、41、34 次用一台改造单元换一个 QIC。211 次兑换中，209 次能在下一份玩家面板核对盖亚区机器数的相应增加，其中 198 次也能核对可用数等量减少。排除当轮任何座位撤回过行动的记录，剩下 76 个玩家轮次、176 次兑换。第二轮开始 14/15 席已达盖亚三级，第五轮开始 15/15 席都已达四级。首轮有 12 席先靠科技片升二级，再用 4 知识升三级。54 个从四级开始且当轮不再升盖亚的玩家轮次，合计轮初可用机器 141 台，当轮兑换 138 次；当轮可以从地图取回机器，两数没有逐台配对。

从这 15 个相同首轮局面交给生产 AI，六轮兑换合计 91 次，第二轮开始只有 2 席达到盖亚三级。人类在第二轮轮首没有已报废的机器，AI 在同期开局累计报废 9 台。普通小行星建矿会永久失去机器，换 QIC 的机器下轮会回来。隔离测试把面板和盖亚区的机器每轮各按一枚 QIC 估价，沿用全族统一的 QIC 单价、剩余收入次数和折减；留置在地图上的机器只在实际回收到面板后恢复这项估值。仅改局面估价时，人类开局的兑换由 91 到 109，同族本人 +7.733 ± 4.562 VP，全桌按全部 78 桌计每座 +0.394 ± 0.301 VP。207101–207196 的 96 个原生开局有 29 个同族席，兑换 217 到 245，本人 −0.517 ± 2.081，全桌每座 −0.104 ± 0.249。再把实际发给机器的研究奖励计入同样的未来收入，两组本人分别 +7.467 ± 4.668、−0.690 ± 2.267。两版均未改变两组中第二轮达到盖亚三级的人数。另只在末轮资源预算中兑现手中可用机器，本人分别 −0.533 ± 1.483、−1.552 ± 1.070。误差为按桌配对的一倍标准误。

从 90 个人类轮首逐手匹配并执行合法行动，核对了 1,243 个主行动及其响应，逐次比对了 36,197 项面板字段。首轮能连续核实 10 席的盖亚一升二。固定这一步再让 AI 接管，相对从同一决策点完全交给 AI，本人 +0.700 ± 9.283 VP。同一来源、科技片、地点和费用都有其他合法轨道的 6 席，只改为 AI 选出的其他轨道，盖亚相对该替代为 −2.500 ± 7.869 VP。沿用人类原手，其后实际轮到本人时能立即付 4 知识升三级的 8 席，固定这次研究再接管，相对只固定原手为 +12.750 ± 9.939 VP，全桌每座 −2.625 ± 5.135。两步路径收益有正有负。原始通知、轮首、逐手前缀、决策分支及跑分在 `bench/out/baltaks-machine-income/`。

在同时估价持有机器与实际发机奖励的版本上，测试两次升轨的选择。前四轮，若已选直接研究、建筑升级或船上 / QIC 行动附带的研究，检查同一来源有没有升盖亚二级的合法载荷。拿板时保留地点、科技片、船和支付字段。分别实际结算原手和改轨，两条路都能再付 4 知识才比较。原手后评所有合法的付费研究，改轨后评盖亚三级发机，两边都计两手的行动分和第二手后的局面。规划时跳过对手的行动和充能回答，只在下一次真的轮到自己、轮次未变、研究仍在二级且行动合法时支付。没有改变研究轨或资源的全局单价。

人类首轮接管 15 席中有 11 次改轨，均实际支付第二手。相对仅估价机器收入，同族本人 +4.533 ± 5.105 VP；相对生产基线为 +12.000 ± 5.621，全桌每座 +1.032 ± 0.382。96 个原生开局的 29 席中，12 次改轨都完成了第二手，相对仅估价机器收入，本人 +3.655 ± 2.748；相对生产基线为 +2.966 ± 3.255，全桌每座 −0.047 ± 0.334。该批第二轮达到三级的座位从 5 增至 14，六轮兑换从 217 增至 296。固定 80 桌有 14 个同族席，7 次改轨全部完成；本人 +12.143 ± 6.199，全桌每座 +0.2594 ± 0.3119 VP、+0.01250 ± 0.01467 普通联邦。数据见 `route-{human,native,fixed}.jsonl`。

固定方案后，208101–208260 的 160 张新桌有 40 个同族席，16 次改轨全部完成。相对原版，同族本人 +5.225 ± 3.397，全桌每座 +0.7438 ± 0.2865 VP、+0.02031 ± 0.01060 普通联邦。209101–209340 的 240 张新桌有 53 席，29 次改轨也都完成。本人 +4.868 ± 3.275，全桌每座 −0.1167 ± 0.2219 VP、普通联邦 0.0000 ± 0.0081。两批合计 93 个同族席，本人 +5.022 ± 2.358 VP、+0.108 ± 0.056 普通联邦；按全部 400 桌计算，每座 +0.2275 ± 0.1767 VP、+0.00813 ± 0.00646 普通联邦。没有巴尔塔克人的桌面计零差。两批之间，同桌其他三席的平均分变化方向相反。数据为 `route-holdout160.jsonl` 和 `route-confirm240.jsonl`。

正式插件实现又在 210101–210340 的 240 个独立开局中与关闭该功能的同版本插件配对。48 个同族席有 26 次改轨，全部在实际对手回合后完成研究。同族本人 +7.063 ± 2.408 VP，全桌每座 +0.1271 ± 0.2418 VP、−0.00938 ± 0.0088 普通联邦。去重合并三批验证共 640 桌、141 个巴尔塔克人席。本人从 101.177 到 106.894 VP，配对 **+5.716 ± 1.755 VP**（64 升、34 平、43 降）；本人普通联邦从 1.326 到 1.433，配对 +0.1064 ± 0.0458。第二轮开始达盖亚三级由 38 席增至 96 席，六轮兑换 1,168 → 1,478，71 次启动的两步改轨均买到了新机器。全桌每座配对为 **+0.18984 ± 0.14279 VP、+0.00156 ± 0.00522 普通联邦**。提高该族竞争得分的证据比提高整桌总分更清楚。默认 LF 估价 AI 采用此项；基础版和其他种族沿用现有估价。第三批数据见 `official-240.jsonl`。

从正式工作树的默认插件入口重跑固定 80 桌，共 35,088 步，**108.35 VP / 1.71875 普通联邦**，此前为 108.090625 / 1.70625。14 桌含巴尔塔克人，四座终分、联邦数、步数以及 7 组改轨和付款与隔离候选完全一致；其余 66 桌逐座和步数与前版一致。3 个定向回归覆盖机器所在区域、兑换、发机等级、可支付的两手、玩家回合重新到来后的合法性，及基础版和其他族。全仓类型检查、65 个测试文件的 990 项测试与差异格式检查通过。结果为 `release-fixed80.jsonl` 和 `workspace-check.log`。

### 同为一矿收入的推进片与第五轮最后一次换片

拿片与归还之间只隔一轮。四张推进片同给一矿、均无专属行动，归还时分别按矿数、贸易站、仍持有的盖亚改造单元和已殖民星球类型计分。只在当前 AI 已经选定 Pass 和其中一张片、同收入同类的另一张在当下版图上分数严格更高时换片，支付和 Pass 时机照旧。从 78 张真人第四轮轮首交给生产版，原路径有 49 次可对比选择，其中两次当前分数偏低。在原路径下等到本人下次 Pass，另外那张平均多 3 分。实际改选并让所有座位走完后，全桌每座 −0.0256 ± 0.0328 VP。211101–211148 的 48 个新开局，原路径有 113 次可比选择，10 次当前分数偏低；这 10 次当下平均少 1.30 分，等到原路径下次 Pass 平均少 1.90 分。实际改选共 11 次，全桌每座 −0.3333 ± 0.4684 VP、−0.0052 ± 0.0117 普通联邦。中途改变可选片池和后续决策会影响全桌，固定轨迹上多得的 Pass 分不能直接当作终分增量。保留现有排序。数据为 `same-income-pass/{human4,native48}.jsonl`。

用人类真实 Pass 通知核对上述四种片的实收分。R1–R5 用下一轮首版图计算本轮归还的推进片与高级科技板得分，并核对 Pass 后面板的六轨和持片数。R6 用同轮地图与建筑供应核对。排除有撤回、交接未核实的记录后，961 笔实收分逐笔相符，其中 270 笔为这四张片。26 桌留下 40 次同时有两个同收入选项、实际所选片的下一次实收也可核实的换片。8 次选择了当前得分较低的片；沿原轨迹到下次 Pass 才计，两种选法平均分差为零。原始交接和核实结果见 `same-income-pass/{handoff,matched-observed}.jsonl`。

第五轮最后一个 Pass 时，其他三人已经选好推进片。把当时可选的三张片各走到终局，四席均由同一生产策略接管。在 78 个真人第五轮轮首接管的开局，事后按本人最高终分挑片的上限是 +1.590 ± 0.485 VP。在换片时模拟结清第六轮真实收入与强制选择，再按共同的研究和 QIC 预算估价，实际更换 13 次，本人 −0.077 ± 0.284 VP，全桌每座 −0.035 ± 0.112 VP。48 个独立随机开局（212101–212148）事后上限 +3.750 ± 1.023 VP，同一估价更换 8 次，本人 +0.750 ± 0.568 VP，全桌每座 +0.177 ± 0.145 VP。两个来源尚未显示一致收益，保留现有选片。数据为 `same-income-pass/{last-human,last-native}.jsonl`。

### 拿科技片后下一手自费升同轨

在人类四人 LF 桌中，排除当轮撤回，R1–R4 共有 59 桌、126 对相邻的本人主行动，先拿片推进、下一手再用四知识升同轨。最常见的是第二手到地改三级（29 对）、航行二级（21 对）和盖亚三级（16 对）。排除已单独验证过的巴尔塔克人，剩 56 桌。逐手核对原始行动、兑换与对手响应后，33 桌能合法复现到第二手。每桌只取最早的可复现案例，从人类付费前的实际局面分别走到终局。沿用人类选轨对比生产 AI 自由选择，本人 +5.121 ± 3.155 VP，全桌每座 +2.144 ± 1.082 VP。32 桌另有同翻片、同坐标载荷的合法付费异轨候选，对比生产 AI 在这些异轨候选中的首选，本人 +8.500 ± 3.648 VP。这里先按人类已经选同轨的行为筛过样本，尚未估计 AI 自己开局时普遍采用该选法的收益。数据为 `paid-research-after-tech/{observed,prefixes,forks}.jsonl`。

在原生随机开局上分别检查地改三级与航行二级。仅取非巴尔塔克人、前四轮、真实拿片升轨后已经有四知识，而且跨过其他座位行动后下一次本人主行动仍可合法付款的情况。保留本人已经做过的免费兑换，每桌每轨只替换首次不同选择。两个分支各自从 setup 走到终局，对首次分歧前的全部行动逐项核验。新 48 桌（213101–213148）地改三级有 5 次改选，行动者平均 +11.600 ± 5.419 VP，全桌每座 +0.1198 ± 0.3056 VP。航行二级有 2 次，行动者分别 −8、0 VP。地改三级独立复验 128 桌（214101–214228），13 次改选，行动者 −4.462 ± 5.429 VP，全桌每座 −0.2012 ± 0.1796 VP，13 个改选者的普通联邦数均与原版相同。能立即多买得起普通矿的 4 处，行动者 +2.0 ± 14.2 VP。两批改选的 18 个行动者终分差加总恰为零。实盘非巴尔塔克人地改三级的 27 次二连升中，有 14 次在同轮下次升地改之前实际支付过普通地改矿。核对星球、建筑费用和改造步数后，共 16 笔、27 步；另 6 笔复合来源或不符合费用核验，未计入。保留默认自由选轨。数据为 `paid-research-after-tech/{native48,terra-holdout128,terra-human-mines}.jsonl`。

### 地球人盖亚阶段兑换与改造器的去向

17 张有地球人的人类桌共有 14 笔研究所盖亚兑换，集中在 5 桌。逐笔核对收入后的四碗、四项库存、通知列出的全部兑换和下一轮轮首。87 颗用于兑换的魔豆全部回到 II 区，合计拿到 24 钱、9 矿、8 QIC 和 1 知识；研究所的兑率为 1/3/4/4。把人类兑换前的库存和碗放回实际轮首，保留其他座位轮初已结算的选择，用引擎重做每一项兑换及结束响应，14 个完整局面都与实际轮首一致。

只在这一次盖亚阶段改变决策，其余各轮和其他座位均用此前的生产 AI。旧 AI 在 14 个起点直接结束，87 颗魔豆均未领取资源。原选结束或所得资源已满时，在仍能增加库存的合法兑换中按原策略选择，14 处合计得到 87 钱，本座终分 +5.357 ± 2.004 VP，全桌每座 +0.857 ± 0.436。以真实人类兑换分配起步分别为 +2.929 ± 2.125、+0.107 ± 0.762 VP。穷举本阶段的库存组合、按原局面叶估价选，分别为 +4.286 ± 3.591、+0.393 ± 1.052 VP。误差按 5 张原桌聚类，多个轮初共用一张桌。215101–215260 的 160 个普通随机开局含 44 个地球人，原策略没有进入过一次研究所兑换阶段。此批对整局强度的差值为零。数据为 `terrans-gaia-income/{phases,verified-roots,human-phases,native160}.jsonl`。

另取 217101–217292 的独立随机开局，其中 44 桌有地球人。为检验这项兑换在其他版图上的效果，用合法行动准备局面：有可建研究所时优先建设；已有研究所、原打算 Pass 或把机器用于小行星时，允许先启动盖亚项目。其余座位全程正常行动。从每桌首次真正进入盖亚兑换时分支，3 桌未进入，余下 41 桌中 38 桌在第二轮。对照策略全部直接结束，合计 242 颗魔豆都没有兑换。只在此次待决中先领取仍能入库的资源，全部魔豆回到同样的碗，本人 +3.512 ± 2.294 VP，全桌每座 +0.805 ± 0.989 VP。准备前缀改变了起始策略；这 41 处检验的是已有兑换机会时的决策。正式插件的普通入口在全部 14 处人类和 41 处准备局面中复现了隔离策略的逐步兑换与结束动作。数据为 `terrans-gaia-income/{controlled192,controlled-forks,release-phases}.jsonl`。

再从 17 张有地球人的真实首轮轮首接管四座。人类打到第二轮时，15 席有机器在图上、2 席已报废一台；旧 AI 只有 1 席在图上留有机器，该席留有 2 台，全体累计报废 15 台。隔离测试在原选 Pass、或原选普通小行星矿会永久失去最后一台机器时，比较合法普通盖亚项目。要求不花 QIC 或 III 区魔力，下一轮有矿棋且付得起一矿两钱，并按下轮收入、盖亚豆回 II 后的 III 和 II+III 数分别核对，二者均不低于本轮不发机器的预计库存。准备 Pass 时用原定推进片，准备建小行星时检查当前池和各座持有的所有推进片。真实下轮照常选片、充能、行动。17 席有 10 席改选，第二轮初图上机器合计由 2 到 10，报废数由 15 到 8。本人 +0.412 ± 4.761 VP，整桌每座 +2.235 ± 1.255 VP。216101–216220 的 120 个随机种子有 22 个同族席，16 席改选，第二轮初图上机器 4 到 17，报废数 21 到 8；同族本人 +8.500 ± 4.335 VP，按 120 桌的每座 +0.371 ± 0.246 VP。两批单独采用兑换策略、照旧发展，均未触发研究所兑换。数据为 `terrans-gaia-income/{route-human17,route-pilot120}.jsonl`。

在 218101–218340 的 240 桌独立复验，56 个地球人席位中 36 席改选，共 46 次替换小行星建矿、5 次替换 Pass。第二轮初图上机器由 9 台到 36 台，累计报废由 59 台降到 27 台。本座终分 −1.554 ± 2.315 VP（15 升、21 平、20 降），按全部 240 桌每座 −0.2302 ± 0.1724 VP，本座普通联邦 −0.0179 ± 0.0597。地球人的生产策略仅调整已经进入兑换阶段时的选择。发展路线沿用原先的建矿与 Pass 决策。数据为 `terrans-gaia-income/route-confirm240.jsonl`。

再核对首轮人类实际派出、第二轮开始时仍留在同一格的改造器。排除首轮撤回后有 14 桌、14 个位置，支付通知都为 6 魔豆、0 QIC，其中 2 次借推进片增加射程，另外 12 次没有附带行动。第二轮有 12 席先建该格收回机器，随后同轮又启动至少一次盖亚计划；其中 5 席同轮启动两次，没有逐台识别第二次派出的实体机器。对 12 次普通来源，有 8 桌可逐手还原到实盘支付前并复核实际费用。此时原 AI 有 7 桌要建小行星矿、1 桌要探船。仅把选择限制到合法普通盖亚项目，AI 在全部 8 桌都选中了人类的原坐标。在实盘时机执行这一手再交回生产 AI，本座相对自由选择 +5.750 ± 4.447 VP，全桌每座 +1.063 ± 3.163 VP。实盘样本中主要分歧在何时派机器。更早的独立 240 桌结果仍不支持遇到小行星或 Pass 就替换。数据为 `terrans-gaia-income/{opening-observed,opening-prefix,opening-forks}.jsonl`。

正式默认插件从 setup 重跑固定 80 个去重种子，共 35,088 手。各座终分、普通联邦、每桌步数逐一与 108.35 版本一致；这些桌没有地球人研究所兑换待决。固定均分为 **108.35 VP / 1.71875 普通联邦**，目标为 167.926 VP。全仓类型检查、65 文件 992 项测试与差异格式检查通过。新增测试涵盖库存只差一钱、剩余魔豆归 II、转到下一玩家待决、矿石上限与无上限的 QIC。数据为 `terrans-gaia-income/{release-fixed80.jsonl,workspace-check.log}`。

### 首座学院的知识收入与可用行动

78 张四人 LF 实盘中，排除含撤回的轮次，记录到 247 座首建学院。对前五轮逐座检查下一轮轮首两座学院的供应，终轮使用实际升级通知。只有一侧已建时的 234 次学院行动均来自 BGA 的 8 号建筑，其中普通行动 213 次、巴尔塔克人的钱行动 21 次。BGA 的 7 号建筑对应知识收入。按轮次统计两侧的首建次数如下。原生 AI 数据来自固定 80 张桌从 setup 重跑；80 桌的各座终分、普通联邦和每桌步数与正式基线逐一相等。

| 首座学院 | R1 | R2 | R3 | R4 | R5 | R6 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 人类，知识 / 行动 | 39 / 7 | 17 / 11 | 29 / 13 | 22 / 22 | 9 / 40 | 0 / 38 |
| 默认 AI，知识 / 行动 | 8 / 0 | 31 / 5 | 15 / 38 | 10 / 26 | 23 / 46 | 10 / 27 |

保留实盘当手升级前的免费兑换，并严格匹配同一格、同科技片、同轨道和翻片的另一侧学院。每桌按前三轮、第四至五轮、终轮三段各取最早可复原的一次，共得到 52、39、15 个起点。在 15 个实盘终轮起点，先建行动侧相对知识侧的本人终分 +1.667 ± 1.194 VP，全桌每座 +0.333 ± 0.268。在 30 个原生终轮起点，同样分支得到 +1.567 ± 1.056、+0.308 ± 0.238。动作侧在 45 个分支都实际用过。单看原生中原本选知识侧的 9 个起点，本人 −1.556 ± 1.556。两种统计筛选的决策不同。数据见 `academy-sides/{human,human-verified,fixed80,fixed80-games,human-final-forks,native-final-forks}.jsonl`。

仅在第六轮原本决定首建知识学院时才换成完全同载荷的行动侧，排除会改变以后 QIC 收益种类的 Gleens。固定 80 桌有 10 席改选，本人 −0.700 ± 1.633，全桌每座 +0.0094 ± 0.0331 VP。独立的 219101–219196 有 16 席改选，本人 +3.438 ± 1.519，全桌每座 +0.1224 ± 0.0613。两批均从正常 setup 对照到终局。从全部 78 张人类桌的末轮轮首接管，18 席发生改选，本人 +1.556 ± 1.562，全桌每座 +0.1346 ± 0.0659。九个原选知识侧的原生分支中，行动侧有时先领取 QIC 再更改后续船格、研究或升级；多一次合法行动会改变实际出手顺序。数据见 `academy-sides/{final-policy-fixed,final-policy96,final-policy-human,native-final-traces}.jsonl`。

再取 221101–221292 共 192 个独立随机开局。28 桌、31 席改选，改选席平均 +3.613 VP，按全部 192 桌计每座 +0.1445 ± 0.0517 VP。两组独立原生样本合计 288 桌、47 席改选，全桌每座 +0.1372 ± 0.0400 VP。数据见 `academy-sides/final-policy192.jsonl`。

### Firaks 第一座实验室的科技片和研究所费用

20 张人类 Firaks 桌均分 189.3 VP，固定 80 桌里 23 个 AI 同族席位均分 104.3 VP。这两组来自不同对局。对人类记录排除整轮撤回，用下一轮轮首核对交易站、实验室、学院和研究所供应，得到 105 个可用的玩家轮次（终轮用当轮通知）。其中有 91 次降级，下一次本人主行动就是升级实验室的有 9 次，同轮再升的有 27 次，其中 19 次同格、8 次异格。12 个通过首轮核验且在首轮建研究所的案例全都先出了实验室。从轮初至研究所当手的 11 笔免费兑换中，3 笔用 3 魔力换 1 矿，1 笔用 6 魔力换 2 矿，3 笔用魔力换钱，2 笔用 QIC 换矿，2 笔用矿买魔豆。数据见 `firaks-first-lab/{rounds,rebuild}.jsonl`。

在真实前缀中逐手复原 42 次已有交易站、尚无实验室和研究所的决定。11 处已有能付清后续研究所并做降级的实验室选项，4 处人类选了这样的实验室。把“原行动会放弃这条已付清路线时先建实验室”放回整局后，20 张人类首轮接管和 220101–220196 的全部 28 个同族席位均无改选。相同起点上，旧 AI 已分别有 18 席和 26 席在首轮建了实验室。

只在已有实验室且原有一步筹款规则不能保住研究所时，尝试多笔免费兑换。普通升级按实际格价，叛乱号升站时为船费留出魔力；每条候选在兑换后用引擎验证能建研究所并降级。20 张人类开局 2 席改选，本族均分 +3.500 ± 2.890，全桌每座 +0.550 ± 0.900。96 个原生种子里 3 席改选，28 个同族席均分 +2.286 ± 1.304，全 96 桌每座 +0.0286 ± 0.0359。再允许更换首次实验室的同格同来源科技选择，并计算四充片带来的实充魔力，两个样本首轮研究所分别由 0 增至 10、12。本族均分分别 +6.500 ± 5.323、−2.179 ± 4.005，全桌每座 +0.400 ± 2.054、−0.2891 ± 0.2412。数据显示首轮建成率和终局收益有不同走势。数据见 `firaks-first-lab/{human-verified,before-lab-human,before-lab96,cash-human,cash96,payment-human,payment96}.jsonl`。

对只补免费兑换的候选，再取 222101–222420 共 320 个独立种子。65 个 Firaks 席位里 7 席改选，6 升 1 降，全体同族席均分 +2.277 ± 1.228 VP，全 320 桌每座 +0.1156 ± 0.0748。新增 15 次降级升轨、2 个普通联邦，4 个原局直到终局都没有研究所的席位在第三或第四轮建成。20 个实盘开局、96 个和 320 个原生种子的首张科技片均沿用原策略。两组原生合计 416 桌，本族 93 席均分 +2.280 ± 0.940，全桌每座 +0.0956 ± 0.0581。数据见 `firaks-first-lab/cash320.jsonl`。

另验证首张实验室科技片能否在保留知识、矿只用于建造的条件下资助研究所。只在新增的连续兑换中使用 QIC 换矿或 III 区魔力换矿、钱。20 张人类桌的首轮研究所由 0 到 3，本人 +1.450 ± 3.519 VP，全桌每座 −0.388 ± 1.279。首批 96 种子的 28 个同族席位中，首轮研究所由 0 到 7，本人 +1.000 ± 4.052，全桌每座 −0.2083 ± 0.2012。此次正式候选保留已有的首次实验室选片方式。数据见 `firaks-first-lab/{reserve-human,reserve96}.jsonl`。

上述 91 次人类降级所选研究等级也按轮首轨位逐次重建，并核对下一轮的六条轨道。首轮 12 次降级中 9 次升经济，其中 7 次从一级升二级，另外 3 次各选科学、地改、航行。第二轮 15 次只有 1 次升经济，导航和盖亚各 4 次。数据见 `firaks-first-lab/down-research.jsonl`。

从前四轮的降级记录再取每桌最早、能从轮首严格重放到降级前的一次，共 15 张桌。固定实际降级格并要求升轨，让正式 AI 在这些合法轨道中选，再与实际人类载荷分别打到终局。6 桌完全同选；沿用人类轨道相对 AI 轨道的本座 −5.400 ± 7.965 VP，全桌每座 −3.533 ± 2.089。5 个首轮起点中，经济一升二的两处 AI 本就同选，人类从零升经济的两处相对 AI 升地改分别少 42、27 分。其余行动由 AI 接管，结果依赖后续策略。数据见 `firaks-first-lab/{down-prefix-cached,down-prefix-extra,down-track-forks}.jsonl`。

### 连续兑换和末轮学院合并后的正式入口

分别启用单项改动，用默认注册插件跑完涉及改选的对局。三个样本的 12 张 Firaks 桌、22 次新增兑换，两个独立种子的 44 张学院桌、47 次改选，均与隔离策略的行动序号和载荷一致，各桌行动数、四座终分和普通联邦也一致。再同时启用两项，从 setup 重跑固定 80 个种子。对照含两项规则的隔离插件，在同一真实局面逐手比较，35,098 手全部一致。10 席改建学院，另 1 席做了 5 笔研究所兑换；其余 69 桌的步数和各座终分与上版一致。新均分 **108.284375 VP / 1.71875 普通联邦**，相对上版 108.35 VP 每座 −0.065625 ± 0.082094。唯一涉及兑换的 12020 中，Firaks 从 68 升至 78 分，另三座合计少 34 分，普通联邦的全桌总数持平。

全仓类型检查、65 个文件的 995 项测试及差异格式检查通过。新增用例覆盖两种资源缺口的连续兑换、完整建研究所并降级、保留船费、只返回调用方提供的兑换、末轮学院同载荷匹配和 Gleens。数据见 `firaks-first-lab/{release-cash,release-academy,release-fixed80}.jsonl` 和同目录的 `workspace-typecheck.log`、`workspace-tests.log`。

用两项策略选择时都未用过的 223101–223260 共 160 个种子检验合并效果。每桌从 setup 运行上版，并在原版轨迹上检查两项改选条件。122 桌始终未触发，沿用该桌原终分；38 桌触发后由正式默认插件从 setup 重跑，逐手核对首处分歧前的前缀和首次改选。8 桌只换研究所费用，28 桌只换学院，2 桌两者都换。四座均分由 **107.2015625 增至 107.28125 VP**，配对差 **+0.0796875 ± 0.163227 VP/座**，普通联邦差 0.0000 ± 0.0038。按每桌四座合计，20 桌升、128 桌平、12 桌降。发生兑换的 10 个 Firaks 席位本人平均 −3.3 ± 5.9，改选学院的 32 席平均 +0.28；两组有共桌，后续还会互相影响。本批与固定 80 桌的点估计方向不同，现阶段无法确认两项合用能稳定提高四座均分。数据见 `firaks-first-lab/joint160.jsonl`。

### 同一落点的专属折扣与主行动后的单次换钱

在 271 个持有相关推进片或种族能力、当轮无撤回的人类桌轮中，逐次复原主行动前的实际付款。对同一落点分别执行普通行动及专属地改或射程行动，核对除矿、QIC 和能力使用标记外的整个状态。在 139 项没有资源折扣的比较中，人类都选了普通行动。有明确折扣且普通行动也付得起时，72 项用了能力、7 项用了普通行动。另有 110 项只有能力能完成。一次决定可以对应多个专属来源。

四人 LF 原生局从 setup 开始配对。224101–224132 共 32 桌中，只在有折扣时替换已选普通行动，5 桌改选，全桌每座 +0.227 ± 0.151 VP。只在没有折扣时保留能力，4 桌改选，每座 −0.188 ± 0.188 VP。合用两条规则时，8 桌改选，每座 +0.047 ± 0.240 VP。对有折扣的候选另取 225101–225212 共 112 桌，16 桌的 17 席改选 18 次，共省 21 矿、7 QIC，全桌每座 +0.049 ± 0.089 VP，普通联邦 −0.002 ± 0.004。误差为按桌配对的一个标准误。数据见 `private-terraform-range/{observed,pilot32,discount112}.jsonl`。

另一组审计覆盖前五轮 326 个无撤回的人类桌轮，共 6,259 个可重放的主行动。排除 Taklons、Nevlas、其他兑换组合和无法追到同轮本人下一手的案例后，64 次主行动后单用 1 魔力换 1 钱，其中 63 次起初所有普通魔豆都已充满。按实际对手行动重放到本人下一手，对照当时直接完成回合的分支，这 63 次都多得 1 钱。换出的魔豆有 31 次还在 I 区，15 次回到 II 区，17 次回到 III 区，后者 14 次花了 1 VP。守住人类原有的充能选择，仅在多出的邀约中接受充能。

原生候选仅在正式 AI 已选完成回合、前五轮普通魔豆全满，且有尚未跳过的对手矿、交易站或实验室位于充能距离内时，额外换 1 钱。226101–226148 共 48 桌中，只要求能换时 48 桌共换 536 次，每座 −0.396 ± 0.839 VP；要求换后仍留 4 魔力时，42 桌共换 145 次，每座 +0.854 ± 0.778 VP。两者的普通联邦分别为每座 +0.021 ± 0.027、+0.031 ± 0.025。保留 4 魔力的结果来自同一批探索样本，仍需独立检验。本批候选均未启用。数据见 `after-main-charge/{human-windows,pilot48}.jsonl`。

独立复验用 228101–228260 共 160 个开局，保留 4 魔力的策略在 131 桌换钱 426 次。四座自弈均分 107.4578125 → 107.1828125 VP，配对差 −0.2750 ± 0.4207，普通联邦差 0.0000 ± 0.0167。实盘的 64 个实际单次换钱窗口里，63 个即使没有提前换钱也能原样支付下一手，余下 1 个在下一手临时换 1 钱也能支付。在没有换钱、当时碗已满、附近有未 Pass 对手建筑且兑换后还留至少 4 魔力的 48 个窗口中，模拟提前卖掉一颗后有 2 次无法执行原定的下一手，都是 5 魔力的两步地改行动。支付检验沿用人类下一手的原兑换序列。独立自弈未复现首批增益，保留原有完成回合决策。数据见 `after-main-charge/{next-funding,independent160}.jsonl`。

把同落点审计扩展到公共地改、舰队地改和舰队加程。389 个无撤回桌轮、6,871 手可重放主行动中，144 次人类已选付费公共来源且能与同目标的普通或专属行动比较。仅有 5 次换来源可以严格省资源或可花魔力、其他库存无损；扣除费用、能力章和使用标记后，还核对整盘其余状态。反方向 543 次比较中，改用公共来源没有一次严格省费。227101–227140 的 40 个原生开局里，分别只考虑库存改善和也考虑魔力改善，均未触发。数据见 `public-terraform-range/{human,pilot40}.jsonl`。

### 烧豆支付船格与后续建设

上述可重放前缀中，人类烧豆后紧接船格即时盖亚或建筑升级共 44 次，其中 42 次仅需烧豆，少烧一次就不能执行原动作。16 次火星改造号即时盖亚、13 次叛乱号升贸易站、13 次暮光号升实验室。实验室的 13 个位置都付不起同格、同片同轨的普通升级。付完烧豆费用后交给 AI，10 次会自行选择同一个船格和实验室位置。贸易站的 13 个位置中已有 12 个付得起同格的普通升级，烧豆后仅 1 次 AI 选择了同一个船格和位置。

每桌取最早一例，共 31 桌，从同一原始库存分别直接交给 AI、只强制支付人类的烧豆、执行人类的烧豆和主行动。只强制烧豆相对原版，本人 +1.484 ± 3.605 VP，全桌每座 −0.194 ± 1.232。执行整手相对原版，本人 +5.290 ± 3.560，全桌每座 +1.605 ± 1.164。按每桌第一例划分，13 个即时盖亚位置执行整手后本人 +8.846 ± 5.319，9 个升贸易站位置 +2.444 ± 8.444，9 个升实验室位置 +3.000 ± 5.207。它们是人类实际选择过的机会；尚未将该支付方式加入原生局的默认策略。数据见 `fleet-burn-payment/{roots,forks}.jsonl`。

### 实盘联邦的卫星费用与大地图漏枚举

78 张四人 LF 实盘中，从 389 个无撤回轮首逐手核验，6,871 个主行动块可严格重放，101 个轮次在联邦处首次无法匹配。旧版在其中 98 处给出可选联邦和人类所取的标记。按同一批星球独立计算卫星数下界，能检验的 96 处人类都付了最少费用。74 处能直接换成同价且不额外并入己方建筑的真实路线，共涉及 51 桌。沿人类手顺，有 4 桌的后续联邦会被引擎原选的卫星位置挡住。每桌只在最早一处换成人类的卫星坐标，其他行动由正式 AI 走完，全桌每座 −0.098 ± 0.095 VP，本人 −0.529 ± 0.371 VP。等价路线仍按已有顺序选择。这批实盘见 `federation-alternate-path/{proof,checked,later-real,human-forks}.jsonl`。

两例直接影响规则。917906831 第五轮的矿、行动学院和实验室共有 7 电力，可用 4 颗卫星在分叉点接通，旧版收 5 颗。918108077 第六轮共有 14 个己方建筑群，研究所和两座贸易站用 3 颗卫星即可成邦，旧版完全没有可支付联邦。把实际地图及各格电力重建到参考引擎，两例都通过标准模式 `checkAndGetFederationInfo`，也都在 `availableFederations` 中给出相应的卫星数。取消强制行动，让四个正式 AI 分别从这两个局面走完，前一席 222 → 221 VP、普通联邦 3 → 3，后一席 145 → 158 VP、普通联邦 0 → 2。见 `reference.jsonl`、`checked-human.jsonl`。

第一版在 14 分量局面增加了 51 条付得起的路线。参考引擎对 26 条给出相同星球和费用，另有 4 条会并入额外建筑，21 条可借其他己方建筑少付卫星。修正后的引擎检查卫星邻接的所有己方建筑群，并用可免费穿过己方建筑的最短树核对付款。在同一局面只增加上述 26 条。在 101 个联邦中断位置和 63 张第六轮轮首的全部四座合计 353 个座位局面内，再把所有新出的可支付路线逐一交给参考引擎标准模式。排除仅支付或标记不同的重复项后，共 13 个局面有 65 条新增路线，建筑、卫星位置和费用全部一致。这两个实盘样本取自相同桌池。见 `final-breaks.jsonl`、`final-roots.jsonl`、`reference-353.jsonl`。

从正式入口重跑固定 80 个去重开局，每座 108.284375 → **108.39375 VP**，配对差 +0.109375 ± 0.139353，每座普通联邦 1.71875 → **1.715625**。8 桌终分变化。误差按桌取一个配对标准误。采纳依据是实盘可合法执行的路线与正确费用，当前分数不足以判定自弈实力提升。新局显式保存 `federationRoutes`，无标记的旧记录按原规则重放。全仓类型检查及 65 个文件的 999 项测试通过。数据见 `federation-alternate-path/{checked-fixed80.jsonl,final-typecheck.log,final-tests.log}`。

独立抽取 230101–230180 共 80 个新开局，同一开局用新旧规则分别从 setup 走到终局。每座 105.771875 → 105.765625 VP，配对差 −0.00625 ± 0.03267，普通联邦 1.671875 → 1.66875。4 桌终分变化。这次串行对照中，80 局旧版累计 CPU 189.52 秒，新版 193.10 秒；两组包含规则分歧后的不同行动轨迹。见 `federation-alternate-path/independent80.jsonl`。

固定样本里有 9 桌的终分或步数变化。对这 9 桌各用新旧规则走服务器的正常提交入口，再分别从 SQLite 恢复、从客户端 `replayFrame` 重放。18 份记录、7,740 条行动均逐字段还原原始终局。旧版记录在落库后移除 `federationRoutes` 字段，其中有 5 条旧联邦行动在新规则下已不能照原样提交。见 `federation-alternate-path/archive-replay.jsonl`。

### 暮光号升实验室的烧豆、科技片与轨道

在 LF 前五轮，贸易站在图、还能升实验室、两矿已备，但所有普通实验室升级都付不起时，核对暮光号 3 魔力的船格。只有烧最少数量的豆就能付款、付完后正式 AI 在全部合法行动里自己选择该船格，且计入实际付款后的一步估价仍超过原选行动，才在隔离策略里改走。每次烧豆和升级都按当前合法集核对。对照从同一种子、同种族的 setup 走完。

231101–231140 的 40 桌有 5 桌各触发一次，每座 +0.46875 ± 0.32203 VP、−0.01250 ± 0.01250 普通联邦。232101–232260 的独立 160 桌有 11 桌各触发一次，每座 +0.10938 ± 0.13221 VP、+0.00156 ± 0.00470 普通联邦。独立组触发者本人 +11.82 ± 7.46 VP。按全体 640 个座位，到第三轮结束时每座科技片只多 0.00313 ± 0.00383 张，实验室多 0.00938 ± 0.00661 座。误差为按桌配对的一个标准误。

把同一选择条件放回 13 个仅烧豆就能支付、真人实际用暮光号升实验室的局面。5 桌满足阈值，AI 与真人 5 次都选了同一个实验室，只有 1 次科技片和研究轨道也相同。只在首手执行候选的支付和升级，往后四座用正式 AI。本人相对原选行动 −17.60 ± 4.57 VP，全桌每座 +0.70 ± 2.28 VP。原生小批的正向均值与实盘接管的本人结果应分开看。见 `fleet-burn-payment/{lab-pilot40,lab-independent160,lab-human}.jsonl`。

另外把实验室位置、船格和烧豆过程全部固定，只比较随后拿的科技片与升轨。13 个实盘局面来自 12 桌，只有 2 次所有载荷全同。已付款局面的正式 AI 如果首选同一座实验室，保留这步；否则只在该实验室的合法组合中选。每桌取最早一处走三条分支到终局。与原定决策相比，按真人拿片和升轨，本人 +2.33 ± 4.40 VP；按 AI 拿片和升轨，本人 −7.67 ± 6.49 VP。两者直接对比，按真人选择本人 +10.00 ± 5.54 VP，全桌每座 −1.90 ± 1.54 VP。涉及不同轮次、不同片和轨道，无法据此指定统一的换片规则。默认 AI 沿用原支付选择。见 `fleet-burn-payment/lab-buy-tech.jsonl`。

### 焊修智械在 Pass 前使用本轮修补片

四人 LF 实盘中有 4 席焊修智械。从选片通知到该轮结束，排除撤回，核对剩余池长度、当前片、45 号种族行动和本人随后收到的实际效果。可验证的 15 轮都有一次使用，含 6 次建矿、3 次充能、4 次拿 QIC、2 次拿知识。原生候选只在 AI 的最终决策已是 Pass、当前资源片确实可用且能让库存或魔力碗发生变化时先用它，下次主行动重新选择。建矿片沿用原决策。

233101–233300 的 200 个去重开局中有 42 席该族，21 桌原策略会在资源片仍有收益时 Pass。改选后实际领了 12 次充能、11 次 QIC。按全部 200 桌，每座 +0.2500 ± 0.1062 VP；焊修智械本人按 42 席 +4.119 ± 1.447 VP。234101–234420 的独立 320 桌中有 70 席该族，42 桌触发，改选后领 28 次充能、17 次 QIC。按全部 320 桌，每座 +0.01797 ± 0.11985 VP、−0.00234 ± 0.00449 普通联邦，焊修智械本人按 70 席 −1.371 ± 1.515 VP。无该族的种子按相同规则逐一种族洗牌核对，策略只读取该族的选择，分差计零。四张真人轮首分别交给同一 AI 从第一轮走完，3 桌改选，本人 −13.50 ± 13.67 VP，全桌每座 −3.25 ± 2.36 VP。

对 63 张实际触发的原生桌重跑候选，校验四座终分、步数和每次领取。每桌只追踪首次延后 Pass 的原定推进片，19 次在本人再动前被对手取走，10 次在本人再动时仍可选、但真正 Pass 时已被取走，另有 1 次仍可选而本人改选。其余 33 次拿到原定推进片。实盘接管的 3 次分别是 2 次立即失去推进片、1 次本人先升贸易站后才被拿走。首批全桌增益未在独立样本复现，保留原策略。数据见 `tinkering-collect/{human,human1,human-extra,pilot200,confirmation320,race-human,race-pilot200,race-confirmation320}.jsonl`。

### 同一座暮光号实验室的科技片与升轨

把比较从需要烧豆的 13 处扩展到所有已通过逐手面板校验的暮光号实验室升级。70 桌共 169 次，涉及 4,091 个行动后面板字段。按实盘先支付免费行动，固定实际船格、贸易站位置和合法拿片机会。105 次正式 AI 在全行动集中自己就会升同一座实验室，其余 64 次只在同一座实验室的合法载荷里选。169 次选择有 21 次完整行动相同，31 次轨道相同但科技片不同，15 次科技片相同但轨道不同，100 次两者都不同，另有 2 次同片同轨、其他载荷不同。

人类选导航 34 次、AI 77 次，科学分别 25 次和 6 次。四充科技片分别 25 次和 1 次，两步免费建矿的船载科技片分别 8 次和 36 次。同一座实验室的合法组合中位数为 33，真人组合在静态排序中的名次中位数为 8。不同局面来自各座实际已经付费升实验室的决策，选片频数本身不能量化终分差。见 `twilight-lab-choice/survey.jsonl`。

每桌只取最早一次，固定已经发生的支付，从同一实验室分别执行真人载荷或 AI 载荷，随后四座都由同一正式 AI 走完。70 桌里 7 次载荷相同，5 次同片异轨，13 次同轨异片，44 次片与轨道都不同，1 次同片同轨、其他载荷不同。真人载荷相对 AI 载荷，本人 +2.386 ± 2.500 VP、+0.171 ± 0.070 个普通联邦，全桌每座 +0.596 ± 0.740 VP。误差按桌取一倍配对标准误。见 `twilight-lab-choice/paired.jsonl`。

对同一批 70 个付费后局面再分别固定单项。固定真人科技片时，除研究轨道外的行动字段完全一致（含落点、覆盖和翻面），68 桌有多种合法选项。固定真人轨道时，也固定建筑、翻面、覆盖和基础/高级类别，只开放同类片及其供应位置，66 桌有多种合法选项。每个不同的首手均由四座正式 AI 接管到终局。表中差值为真人完整选择减去只允许 AI 改指定项目的结果。

| 允许 AI 改动 | 实际改选桌数 | 本人 VP | 全桌每座 VP | 本人普通联邦 |
| --- | ---: | ---: | ---: | ---: |
| 只改轨道 | 26/70 | +1.257 ± 1.596 | +1.029 ± 0.488 | +0.029 ± 0.041 |
| 只改科技片 | 49/70 | +2.014 ± 2.310 | −0.368 ± 0.667 | +0.014 ± 0.059 |

固定真人科技片后，有 11 桌 AI 会把真人原选轨道改成导航。这些桌里，真人轨道相对 AI 导航的本人终分为 −1.09 ± 6.66 VP。固定真人轨道后，另有 11 桌 AI 改选免费矿船片，真人选片相对它的本人终分为 +3.64 ± 4.25 VP。单凭导航和免费矿船片的出现频数，都不足以改生产权重。结果见 `twilight-lab-choice/isolate.jsonl`。

### 导航五级放置失落星的实际射程、付款和联邦归属

基础规则书第 22 页规定，放置失落星使用建矿的可达规则。扩展的未覆盖射程科技片给基本射程加一。参考引擎从 `possibleSpaceLostPlanet` 调用 `qicForDistance`，按 `effectiveRange` 计费。在同一张双人扩展地图放置一个己方起点，将 QIC 库存分别设为 0、1、9。没有射程片和片已覆盖时，新旧引擎都与参考实现逐格相符。片生效时，旧版三档分别有 18、33、37 个落点缺失或费用错误，其中零 QIC 时只有 38 个候选，参考实现有 56 个。改后九组的候选和每格最低补程费全部一致。见 `lost-placement-range/{reference-before,reference-after}.json`。

拿板与升轨合在同一手时，先付行动格费用，落地学院，结算新拿或盖掉的片，再放失落星。按这个时点列出落点，能排除花完 4 QIC 买研究板科技或花完 3 QIC 买叛乱号科技后仍要补程的非法组合，也能列出即时科技奖励付得起的新格。格伦人同手新建 QIC 学院时可以用这笔 QIC。引擎列举、落子扣费、AI 科技选择和终局筹资均按实际射程核算。伊塔盖亚阶段的高级片也遵守该响应原有的升轨范围，避免给出无法提交的翻面选择。

从 78 张四人 LF 实盘提取无撤回轮次的放置记录，65 次同时有完整地图、放置坐标及本座导航五级面板，其中 6 次持有效射程片。实际落点距最近己方射程起点均不超过四格。65 条放置通知都没有单列补程付款字段，距离和费用的边界验证使用上面的参考引擎对照。

65 次放置中，2 次紧贴已有己方联邦。规则书第 14 页要求新殖民的相邻星球并入已有联邦，参考实现的 `moveLostPlanet` 也通过建矿结算执行这步。逐格恢复落子前的己方联邦成员，对地图快照之后才形成的联邦使用中间的真实组联通知补齐。投影保留己方建筑是否有联邦电力、空间站和联邦格，单独执行失落星的放置，再核对全图成员。917893455 的 (6,0) 和 918624111 的 (−1,6) 在实际放置后立即入邦，原引擎都漏记。新版在 65 图上与参考引擎和放置后的实盘成员集均逐格相同。实盘最终有 46 颗失落星入邦，含上述 2 颗及稍后入邦的 44 颗。见 `lost-placement-range/{receipts,federation-verified}.jsonl`。

拿失落星时复用普通建矿的联邦并入规则，连到的整组己方建筑都会登记。AI 遇到“联邦内建筑数”终局片会按实际并入的建筑估计位次变化。旧记录未写 `lostPlanetRules` 时沿用当时的射程、预算和联邦归属。

固定 80 个四人 LF 开局的四座均分从 108.39375 到 **108.64375 VP**，配对差 +0.25000 ± 0.13657 VP/座；普通联邦从 1.715625 到 **1.734375**，差 +0.01875 ± 0.00972。9 桌终分变化，11 桌终分或步数变化。80 次放置都无需补程，其中 17 次立即并入联邦，另有 1 次借助有效射程片省去原版收取的 1 QIC。只修正射程和拿板付款的中间版本均分为 108.440625。全部比较复用相同的种子、种族与座位，从 setup 走完，误差按桌计算一个配对标准误。见 `lost-placement-range/{fixed80,complete-fixed80}.jsonl`。

另从实盘已验证的行动前缀中找到 21 桌，放置坐标、玩家、轮次、放置后 QIC 余额和即时联邦归属均可核实。固定实际已付费用、建筑、科技片、翻面和轨道，只允许同一手更换落点。8 桌正式 AI 在完整行动集中就选择了相同的其他载荷，余下 13 桌在固定载荷下比较。落点选项中位数为 118 个，其中免费格中位数为 98 个。AI 21 次全部选免费格，与真人落点相同 2 次。分别从两种落点让四座同一正式 AI 接管到终局，使用真人落点相对 AI 落点，本人 −0.43 ± 2.72 VP、普通联邦 −0.095 ± 0.118 个，全桌每座 −1.35 ± 1.01 VP。两条分支分别有 9 颗和 13 颗失落星最终入邦。此批没有发现需要另加“优先免费格”权重的情况。见 `lost-placement-range/human-forks.jsonl`。

在上述 21 桌实盘的原定后续中，14 颗失落星最终入邦。从完全相同的真人落点切为 AI 接管后，其中 6 颗仍入邦，另有 3 颗原本未入邦的失落星最终入邦。相同首手下，后续建筑升级、卫星选择、资源与对手行动也会影响最终归属。

逐个复核上述 21 桌落子后的库存与联邦候选。在真人落点的分支中，5 桌当下就有付得起且包含失落星的新联邦，随后按原实盘走时 5 颗均最终入邦，交给 AI 时为 3 颗。16 桌当下还没有这样的候选，原实盘 9 颗最终入邦，交给 AI 时为 6 颗。8 颗原本会入邦、同落点交给 AI 却未入邦的失落星中，有 6 颗在放置时尚无能直接组建的联邦，另两颗当下最少需付 6、13 颗卫星。此处按放置后即时版图检查可支付性，尚未轮到玩家执行下一手。见 `lost-placement-range/following-federation.jsonl`。

另复跑 230101–230180 的独立 80 个开局，每座均分 105.765625 → 105.64375 VP，配对差 −0.12188 ± 0.20038，普通联邦从 1.66875 到 1.659375，差 −0.00938 ± 0.01038；13 桌终分变化。80 次放置均在免费射程内，17 次立即并入联邦，37 次后来才入邦，26 次终局仍未入邦。两组终分差方向不同。本次采用的是有规则和实盘对照的修正，尚无稳定提高四座均分的证据。见 `lost-placement-range/complete-holdout80.jsonl`。

追到实际组联通知且期间无人撤回的 39 桌里，18 桌在放置当轮成邦、14 桌在下一轮、7 桌在两轮后。23 桌至少有一个最终加入这座联邦的己方建筑，在放置失落星时尚未建成。五张最终入邦但后续曾撤回的桌未用于这项统计。见 `lost-placement-range/future-group.jsonl`。

对固定组中终分、步数或实际放置费用/并入联邦发生变化的 18 个种子，分别用新旧配置通过服务器正常提交入口完整走到终局。36 份记录、15,883 手，SQLite 恢复和客户端回放的全状态均与各自原终局一致。旧配置落库后移除了 `lostPlanetRules`。全仓类型检查、65 个测试文件的 1,008 项测试和差异格式检查通过。见 `lost-placement-range/{archive.jsonl,final-typecheck.log,final-tests.log}`。

### 五个建筑群的联邦路线缺口

在上述 21 桌的 918108077，第六轮地球人把失落星放在 (12,−7)。随后真人用 5 颗卫星把它与另四个己方建筑连成 7 电力联邦。即使在失落星刚落子、还剩 7 颗可弃魔豆时，当前引擎给这五个坐标只列 6 颗卫星的方案。用实盘同一张图、按格校验电力，参考引擎的标准模式接受真人路线且主动列出 5 颗的解。独立最短树计算也得到 5，恢复的另一组 5 颗卫星同样通过参考引擎。改换贪心连接的首个建筑时，五种起点有两种可找到 5 颗，其余三种用 6 颗。此处验证的是该特定局面。

从失落星放置后交给四个正式 AI，先待对手完成行动，等地球人下一次能做主行动时重新向参考引擎校验路线。原候选集首选 QIC 换矿，本座终局 106 VP、2 个普通联邦。只在这个决定加入经核验的 5 颗路线与当时可拿的联邦标记，AI 自行选择该路线和 fed1，终局 115 VP、3 个普通联邦。指定同路线取真人的 fed4 时为 109 VP、2 个普通联邦。其余决策都由默认 AI 接管。这条五分量路线还没有加入生产枚举，后续须核对其他局面的合法性、前版记录和搜索开销。见 `lost-placement-range/{route-position.jsonl,route-check.jsonl,route-search.json,route-search-check.jsonl,route-forks.json}`。

### 四个及以上必需建筑群的最短路线与卫星库存

实盘 918108077 的五分量解已接入新局枚举。同一轮失落星落子后，按真实轮序让四个默认 AI 使用正常行动列表并逐手校验到终局。旧版地球人首选 QIC 换矿，终局 106 VP、2 个普通联邦。新版首选与真人坐标一致的 5 颗卫星路线并拿 fed1，终局 115 VP、3 个普通联邦，其他三座终分相同。见 `multi-group-routes/normal-target.jsonl`。

另外抽取 101 个实盘行动前缀和 63 个第六轮轮首的四座版图，加上目标局，共 354 次逐座报价。103 条路线缩短、5 条此前未列出，未丢失原先出现且当下可支付的建筑组合。按建筑群去重，同价保留原路线。108 条变更中 11 条超过玩家剩余卫星数量，仅出现在几何查询；其余 97 条在参考引擎标准模式中逐条验证了费用与全部坐标，其中 31 条按原钱包即付得起，9 条首次可负担。参考引擎与本地逐格核验了建筑电力。基础规则书组件表及参考引擎均为每人 25 颗卫星。已用数量直接限制当前联邦和换资源后的联邦报价，伊维茨即使 QIC 充足也受库存约束。见 `multi-group-routes/{final-broad.jsonl,final-target.jsonl,final-checked.jsonl}`。

四个及以上建筑群中任一群拆去即达不到联邦电力要求时，精确计算连通所需卫星。最少费用的比较允许经所有己方建筑；恢复路线时只走选中的建筑群，并跳过紧贴未选建筑群的卫星格。已有联邦的伊维茨扩建仍沿用原路径。记录的 `federationRoutes` 区分新版 `multi-group`、前版 `standard` 及更早缺字段的 `legacy`。

全仓类型检查、65 个文件的 1,012 项测试及差异格式检查通过。固定与独立各 80 局的既有分数仍属前版，新走线的全局均分在下段复测。

固定 80 个和独立 80 个开局的四座默认 AI 均已逐局复测。只有多群组走线和卫星库存修正时，固定组 108.64375 → 108.6625 VP/座，配对差 +0.01875 ± 0.18036，普通联邦 1.734375 → 1.75000。独立组 105.64375 → 105.540625 VP/座，配对差 −0.10313 ± 0.15816，普通联邦 1.659375 → 1.67500。两组普通联邦均多 5 枚，终分与步数至少一项有变的分别为 24 桌、15 桌。误差按整桌四座均值计算。见 `multi-group-routes/{fixed,holdout}.jsonl`。

### 伊维茨空间站入邦与既有联邦达标领奖

在人类普通四人 LF 样本中，18 桌含伊维茨，取得 104 次放站前后完整地图。64 次站位邻接既有联邦，全部随即入邦；其中 28 次还将原来不在邦内的其他格一并纳入，共 41 格。其余 40 次地图上的成员集不变。有 4 次空间站与对手的卫星共用一格，旧版全都拒绝放置。按放站前的地图执行后，本地引擎和参考引擎的成员集合均与这 104 次实盘结果逐格一致。参考实现允许对手卫星，禁止自己的卫星及含己方卫星的共用格。见 `ivits-fed-growth/{positions,verified}.jsonl`。

75 次伊维茨组联都有明确的后续领标记通知与玩家面板。37 次发生在既有联邦单独达到下一档电力后，实盘新增建筑、卫星均为零；涉及 17 桌，从 14 至 35 电力均有。还原全部 37 个既有联邦的坐标和电力，前版 18 次没有可报形状，另外 19 次最少报价 1–3 颗卫星。新版和参考标准模式均列出对应原坐标零新增卫星的方案。严格行动提交会发对应标记并保留成员，新放空间站当下只登记成员，仍须另做主行动领标记。修正时另发现严格提交前的形状校验把旧形状写入结果局面的缓存，已改在可变副本上直接校验，并测试组联后立即重报下一档费用。

规则对照使用基础规则书第 14 页和伊维茨种族说明、参考引擎 `possibleSpaceStations`、`addBuildingToNearbyFederation`、`availableFederations` 与 `checkAndGetFederationInfo`。旧记录按落库配置重放，新增 `ivitsFederationRules` 未写入的记录沿用原站位、成员和组联选项。

四座默认 AI 复验中，固定 80 桌中的全部 10 个伊维茨开局，相对仅改走线版，本族 +3.30 ± 4.18 VP，全池每座 +0.0625 ± 0.0745；独立 80 桌中全部 16 个伊维茨开局，本族 +7.625 ± 3.112 VP、普通联邦 +0.25 ± 0.144，全池每座 +0.4125 ± 0.2516。两组各重跑 2 个无伊维茨的控制种子，步数、四座终分及联邦数与旧版一致；合并均值复用其余无该族桌的逐座结果。两项规则修正都启用时，固定 80 局 **108.725 VP / 1.75 普通联邦**，独立 80 局 **105.953125 VP / 1.69375 普通联邦**。固定组 60 次放站中 7 次入邦，独立组 96 次中 18 次入邦；从已有联邦直接领标记合计仅 1 次，远少于人类样本。见 `ivits-fed-growth/{native-fixed,native-holdout}.jsonl`。

另从 16 个有伊维茨的可复原第四轮真人局面出发，双方使用同样的四座默认 AI，配对接管到终局。按座平均差 +1.3281 ± 0.7464 VP，伊维茨本人 +1.5625 ± 0.8513 VP、普通联邦 −0.0625 ± 0.0625。新版在这 16 桌的后半局共放 48 个站，18 个立即入邦，5 个与对手卫星共格；另有 5 次在原联邦领标记。这是相同人类中盘的接管对照。见 `ivits-fed-growth/human.jsonl`。

在独立组前 8 个种子上，以相反顺序交替重跑新旧走线，每个运行均锁为单计算线程。前版 8 局共 12.72 CPU 秒，多群组走线 12.96 CPU 秒；四座终分、步数、普通联邦均逐种子复核。此处只比较走线，伊维茨规则保持旧版。见 `multi-group-routes/timing.jsonl`。

在上述 104 次放站的行动前地图上逐个比较同价或更便宜的位置，按导航、未覆盖的射程科技片和起点计算出的实付 QIC 全部与通知相符。有既有联邦的 81 次放站全部可选一个入邦位置，实际选择 64 次；38 次可用新空间站一并纳入至少一个原有建筑或空间站，实际选择 28 次；19 次可让既有联邦的电力当即跨过下一档，实际选择 14 次。见 `ivits-fed-growth/station-ranks.jsonl`。

在 37 次既有联邦直接领奖中，26 次持有生效的高效研究所科技片（tech3）。按当时联邦内实际研究所和学院数量扣去每座额外的一点电力，25 次会回到门槛以下，涉及 14 桌。这里保留当时的所有落子、已有联邦与领取时点，只核对电力算术；该数字不能据以给早期科技片增加固定分值。见 `ivits-fed-growth/high-buildings.jsonl`。

对两组中走线引起整桌终分变动最大的正负种子，以及全部有伊维茨且出现终分/步数变化、原联邦领奖或共用对手卫星的种子，通过服务器正式入口完整提交。21 个种子、59 份配置记录，共 25,528 手。将旧版记录的伊维茨规则字段从 SQLite 中移除，再从 SQLite 和客户端回放各自还原，每份终局均与原全状态一致。全仓类型检查、65 个文件的 1,014 项测试与差异格式检查通过。见 `ivits-fed-growth/{archive.jsonl,final-tests.log,final-typecheck.log}`。

只在正式 AI 本来就要放空间站时改选位置，限定新位置的补程费用不超过原位。用已建成的联邦和站位相邻建筑计算即时新增电力，优先能达到下一档的格；否则须能将至少一个原有建筑或站一并纳入，且入邦电力高过原位，达到门槛后的多余电力不再加价。固定组 10 个伊维茨开局中 8 桌有替换，共 12 次，本族 −3.00 ± 5.74 VP、普通联邦 −0.30。独立组 16 桌中 11 桌有替换，共 18 次，本族 +1.00 ± 3.20 VP、普通联邦 −0.0625。即使改变位置可让更多站即时入邦，也未形成稳定的本族终分或联邦收益，保留原站位策略。见 `ivits-fed-growth/sites-{fixed,holdout}-extra.jsonl`。

18 桌真人伊维茨中有 16 桌最终持有 tech3。用首次取得通知前的玩家面板核对，这 16 次全部已有其他科技片及普通联邦标记，其中 4 次已持一枚、9 次两枚、3 次三枚。曾用该片电力在既有联邦领标记的 14 桌中，首个需要这张片才能达到该电力门槛的领标记回合，10 桌是拿片当轮、3 桌在下一轮、1 桌隔两轮。见 `ivits-fed-growth/{tech3-human-panels,high-buildings}.jsonl`。

只在默认 AI 本来要拿一张普通片时，用同一建筑、落点或船格的合法 tech3 替代；轨道可随片位变化，原载荷的翻面和其他字段保留。将其作为第一张科技片时，固定/独立组的 10/16 个伊维茨开局分别改了 8/12 桌，本族配对终分差 −11.10 ± 9.95 / −3.625 ± 4.689 VP。改为已有至少一枚普通联邦标记后的第一次同来源机会，两组分别改了 10/16 桌，本族 −6.40 ± 8.60 / +1.688 ± 2.420 VP。两种取片顺序都没有引入正式策略。见 `ivits-fed-growth/tech3-{fixed,holdout}-{first,formed}.jsonl`。

把正常取得 tech3 的 16 桌进一步定位到取片时点，用当时既有联邦内的建筑逐格计算电力，地图包含同手已经完成的建筑升级。7 桌在拿片前低于下一档、拿片后达到门槛；这 7 桌的后一张地图也逐格确认了原成员和建筑电力。其余 9 桌取片后尚差 2–4 电力（1 桌差 2，7 桌差 3，1 桌差 4）。16 次中 15 次可以在随后本人再改变版图之前取得地图复核，另 1 次只有取片前地图。下一项对照应保留所选建设和研究来源，检验同手拿片之后确实开放零新增卫星联邦的局面。见 `ivits-fed-growth/tech3-at-purchase.jsonl`。

### 伊维茨的科技片能立即让既有联邦达标时

从 7 桌实盘的当轮轮首还原到取片，依次重放取片前的 104 个主行动块及其兑换、充能和确认。连同取片当手，共核对 3,274 个通知面板字段。前缀中有 3 桌的实盘走线未列在当时的引擎选项中。两处用参考引擎标准模式核对成员和卫星数，另一处复用已验证的等价路线和完整付款后局面，再按实盘坐标继续。取片主行动本身 7 桌都通过正常合法性校验，包括 6 次学院升级和 1 次叛乱号拿片。拿片后按原成员逐格计算电力，7 桌都列出了原联邦零新增卫星领标记的合法行动。

在同一取片前局面做配对，每个分支的第一手之后由四座默认 AI 接管到终局。执行人类的取片与升轨后，AI 在 7 桌都于当轮从既有联邦领到标记，其中 5 桌在下一个主行动就领。与同一座学院或同一船格下 AI 最喜欢的**其他普通片**相比，真人选法使伊维茨的终分差依次为 0、+20、+19、+9、+33、−10、−15 VP，平均 +8.00 ± 6.56（按 7 桌配对标准误），合计多 4 枚普通联邦标记。要求替代片也升真人同一条轨道，平均 +5.71 ± 5.99。若让 AI 在同来源的全部合法普通片中正常选择，它本来就有 4 桌会选 tech3，含 1 桌改升其他轨道。相对这一对照，真人选法仅 +0.71 ± 3.73 VP。若允许所有合法行动，相对默认决策为 +3.86 ± 6.66 VP。这 7 桌都因真人选择恰好带来零卫星机会而入样，用于检验选法的后果。局面、候选数、各分支行动、终分及实际领标记记录在 `ivits-tech3-unlock/{<table>,fork-<table>}.json`。

原生固定与独立两组各 80 个随机种子，共 26 个伊维茨座位。逐手保留 AI 已选的拿片来源，只在替代片能把既有联邦推过下一档时才允许替换，26 桌均无触发。各桌的四座终分、普通联邦数与步数均复现正式基线。查所有当手可买的普通片，3 桌可通过更换主行动达标。按各桌第一次出现该机会分支，AI 在可达标行动中自选，再正常打完。相对原决策，7015、230161、230162 三桌伊维茨分别 +2、0、+22 VP，普通联邦分别持平、持平、+1。第三桌原本即要花两颗卫星组联邦，改为先升学院，随后靠原联邦领标记。见 `ivits-tech3-unlock/{native-fixed,native-holdout,other-source}.jsonl`。

另核对 18 桌全部 75 次伊维茨联邦，而不只看零新增卫星的 37 次。按领标记前的公开面板、付款和实际坐标逐格交参考引擎标准模式校验，逐项比对成员、电力及卫星数。各次付款前的 QIC 均与付款后余额加卫星数相符。18 次首联邦、20 次花 QIC 的扩建和 37 次仅用原成员的领奖，正式引擎都能按人类当时的钱包和同一建筑组合给出同价方案；其中 70 次卫星坐标也完全相同。见 `ivits-tech3-unlock/{route-inputs,routes}.jsonl`。

从相同的真实首轮开局检查差距出现的时点。18 桌中 16 桌能恢复首轮，保留四家的起始资源、建筑与版图，由四座默认 AI 行动；人类首联邦有 12 桌不用卫星，AI 有 7 桌。和真人都有第四轮轮首记录的 14 桌，双方均已放置三座空间站。真人/AI 本族版图总电力分别为 15.71/13.79，既有联邦电力为 12.43/7.64，普通联邦数为 1.36/1.00，普通科技片为 3.00/1.43。既有联邦电力按桌配对相差 4.79 ± 0.78，13 桌真人较高、1 桌相同。第二轮轮首的 15 对中，既有联邦电力尚为 3.47/3.33。各轮配对只取两边都有该轮记录的桌；四家在首轮以后都可能采取不同决策。见 `ivits-tech3-unlock/paired-openings.jsonl`。

独立再按预定种子 340101–340300 的四人 LF 随机选族复验。逐种子核对全部 51 个伊维茨座位，从第一次可通过换主行动拿 tech3 达到原联邦下一档的决策点分支，保留其余行动及另外三座的默认决策。6 桌触发，6 桌均从既有联邦实际领到标记。本族终分差 −13、+5、0、−9、−12、+8 VP，受影响座位平均 −3.50 ± 3.69。6 桌本族终局联邦数全都与原选择相同。包括其余必然相同的桌在内，200 桌全座平均差 +0.01375 ± 0.0314 VP。未采用换主行动抢这张片的策略。见 `ivits-tech3-unlock/independent-340101.jsonl`。

14 对开局前三轮的普通科技片逐张核对，真人的 42 张包含普通升实验室 20 张、升学院 8 张、船上升实验室 5 张、叛乱号直接拿片 6 张、成联结算 2 张及船上重结算联邦标记 1 张。AI 的 20 张分别为普通升实验室 14 张、升学院 3 张、成联结算 3 张。所有桌的取得通知累计都与第四轮轮首持片数吻合。到第四轮，双方各有 42 座空间站，真人 38 座已入邦，AI 为 18 座。既有联邦中的矿为 31/14 座、实验室为 16/8 座、学院为 7/3 座。见 `ivits-tech3-unlock/opening-sources.jsonl`。

### 伊维茨扩建时可省去的卫星和路线旁的建筑

在同一批 75 个领标记前局面上，遍历正式引擎报给伊维茨、当下可支付的全部路线，按每个局面的建筑与卫星坐标去掉标记奖励造成的重复。99 个不同的报价逐项交参考引擎标准模式核对。81 条在费用及完整成员集上吻合，17 条因存在更便宜的相同星球集或子集而被拒绝，另外 1 条可走，但正式引擎漏列了应同时入邦的己方建筑。18 条差异全部出在有既有联邦的扩建。基础规则书第 14 页规定可同时省去星球和卫星时须改变联邦；参考 `checkAndGetFederationInfo` 先经 `addAdjacentBuildings` 纳入相邻建筑，再用 `isOutclassedBy` 比较已殖民星球集和卫星数。原先的子集生成对伊维茨扩建跳过了这项比较。

例如桌 916704996 的第 1972 个去重通知前，扩建方案用到卫星 (2,−1) 和 (3,−3)。相同局面只用 (3,−3) 和其中一部分星球即可领同一标记，参考引擎确认了这条 1 QIC 路线。桌 917581385 的第 3746 个通知前，付费卫星 (3,−5) 与 (3,−6) 会把 (2,−5) 的己方建筑一并纳入。另两条桌 920778251 的报价在计入 (−4,4) 的己方建筑后，都有只用 (−3,4) 的更便宜方案。完整坐标及参考给出的替代路线在 `ivits-tech3-unlock/{payable-routes,payable-witnesses}.jsonl`。

离线试验先纳入路线及其邻格相连的全部己方建筑，再比较每个候选的已殖民星球集与新增卫星数。只在星球集相同或为子集且卫星严格较少时淘汰较贵报价。75 个局面仍各有相同建筑组、相同费用的真人选择；剩余 81 个报价逐个与先前通过参考的 81 个完全相同。再以 18 桌其他 69 个有既有联邦的轮首局面检验，18 个可支付报价中排掉的 5 个全被参考拒绝，留下的 13 个全部逐格通过。两批有同桌局面，未作独立对局计数。当前试验在报价输出后处理，正式规则尚未变更。进入引擎时需覆盖枚举、严格提交、筹资报价和既有规则版本的服务器重放，并复验原生终分。见 `ivits-tech3-unlock/{closed-routes,broad}.jsonl`。

新局的 `ivitsFederationRules=minimal-extensions` 已将成员补全与卫星比较接入正式引擎。按所有已连入的己方建筑群计算扩建，自己的空间站归入建筑，不消耗新卫星。比较已殖民星球集时，空间站和此前支付的卫星不算星球。相同星球集的等价走线及不同星球集的等费用走线仍可选。明确保存 `standard` 的旧局继续使用原扩建选项，缺少字段的旧局仍按 `legacy` 恢复。

正式入口复验在 75 个实盘局面逐条对照旧版和新版报价。新版留下的 81 条在参考标准模式的成员、卫星数，以及本地严格提交后的完整成员、实付 QIC 上均一致。同一预算查询在 0 颗、现有钱包、最低花费前后一颗和 25 颗上均与枚举一致。旧版可提交的其余 18 条在新版均被拒绝。其他 69 个有既有联邦的真人轮首局面中，留下的 13 条、排掉的 5 条也均与参考结果一致。独立原生组另取每桌每轮第一次存在付费扩建的决策，得到 25 个局面。旧版 30 条可付报价中有 28 条可按原坐标结算，新版保留全部 28 条，另两条分别漏列建筑和使用多余卫星。见 `ivits-minimal-extensions/{verified-receipts,verified-rounds,verified-native-audit}.jsonl`。

服务器全局提交、SQLite 恢复及客户端回放覆盖 62 份完整记录，共 26,986 手，恢复后的终局逐字段一致。包括两个版本各跑固定组的 10 个伊维茨开局与独立组的 16 个伊维茨开局，两组各有 2 个无该族的控制桌，并分别抽一桌重放缺字段的 legacy 版。另在种子 230143 第六轮与 230146 第四轮重建相同的可达局面，刻意向两版服务器提交旧版接受的路线。新版均报 illegal-action，状态与序号不动。旧版入库后立即从 SQLite 与客户端回放恢复；再提交下一手并撤回，这两条历史行动均保留，继续到终局后再次逐字段恢复一致。两份额外记录为 396 手和 387 手。见 `ivits-minimal-extensions/{verified-fixed,verified-holdout,historic}.jsonl`。

新旧版本在固定 80 个开局的终分、普通联邦与手数均一致，生产均分 **108.725 VP / 1.75 普通联邦**。独立 80 局中只有种子 230143 改变四座终分，从 123/125/140/88 变为 124/123/137/81，普通联邦数相同。新均分 **105.91875 VP / 1.69375 普通联邦**，全座按桌配对差 −0.034375 ± 0.034375 VP。两组汇总复用没有伊维茨的其他桌，重跑的 4 个无该族控制桌均复现原结果。两版默认策略各自实际选中的 66 次伊维茨组联都通过了参考标准模式；上述刻意提交的两手来自其他可选路线。

本次正式规则变更通过全仓类型检查和 1,017 项测试，Web 生产包在临时目录构建成功。

### 伊维茨前三轮在飞船上获得普通科技片

14 桌配对开局中，真人有 11 次通过暮光号升实验室或在叛乱号取得普通科技片，来自 8 桌。逐一在相同首轮起点由四家默认 AI 自然发展，检查对应桌、轮及同一艘船。11 个窗口均未出现本族可直接提交的对应购片行动。8 个窗口本族尚未登船，其中 6 个在该轮至少有一次合法的探索机会。其余 3 个窗口已经登船且行动格仍可用，但资源或建筑条件未同时满足。见 `ivits-minimal-extensions/ship-windows-verified.jsonl`。

另从这 11 次真人购片的上一手精确恢复局面。逐次核对所购普通片、研究轨与行动后的面板；有一次按日志处理撤销，以撤销前后的 21 项面板字段还原实际付款。从各自相同的局面给默认 AI 全部合法行动时，10 次选择了真人使用的船上行动（9 次拿普通片、1 次拿高级片），另 1 次组联。分别从真人原行动与默认首选继续到终局，伊维茨座位按 11 个决策平均相差 +4.18 VP；同桌先平均后，8 桌均值为 +5.75 ± 4.79 VP（均值标准误）。如果只让 AI 在同一船上行动、同一升级地点的普通科技片选项中挑选，真人分支对此分支的桌均差为 −2.38 ± 9.95 VP。人类发展到的局面上 AI 多会使用已经开放的船上行动；单次选择的终分差异不足以归因于统一的购片偏好。见 `ivits-minimal-extensions/{ship-forks.jsonl,ship-state-*.json,undo-panel.json}`。

### 伊维茨在原定组联的卫星位置先放空间站

在四人 LF 原生开局中，只在 AI 已选付费组联时查同一位置的合法空间站。严格执行放站，计入补程费，要求原来选中的星球、建筑和标记加上该站仍有可支付的组联方案，总 QIC 费用须降低。每局只替换首次满足条件的行动，此后四座都正常决策。两条分支从开局重放到分歧处，逐手核对选择和完整局面，保留各座 AI 的既有计划。26 桌含该族的默认分支都复现正式服务器记录的四座终分、联邦数和手数。最初从分支处重建 AI 的试跑在 230115 未复现原轨迹，未纳入汇总。

固定 80 个开局中 10 桌含伊维茨、5 桌触发；独立 80 个开局中 16 桌含该族、12 桌触发。17 次都可净省 1 QIC，17 次都在下一主行动组联，其中 13 次采用预计的成员、标记和卫星。按触发桌对照，伊维茨本人终分在两组分别为 +2.40 ± 5.39、−1.25 ± 3.98 VP，普通联邦 −0.20 和 0。把其余种子分差计零，全座两组分别 −0.009375 ± 0.0919、+0.29375 ± 0.1935 VP。种子 230143 第六轮直接用 2 QIC 领 fed2 时伊维茨终分 81；先把空间站放在 (9,−9)，再用 1 QIC 在 (8,−8) 放卫星，仍领 fed2，终分 87。两条分支均按新版规则执行。保留既有组联策略。见 `ivits-minimal-extensions/station-retained-{fixed,holdout}.jsonl`。

### 实盘先登船的轮次与购片支付

逐张倒查上述 8 桌的 11 次伊维茨飞船普通科技片购买。9 次不同的登船通知、付款及购片前的穿梭机落点均与重建状态吻合。其中 8 次登船在首轮，1 次在第二轮。按购买次数计，有 10 次在购片的更早轮次已经登船，只有 1 次当轮登船后购片。其中两桌在不同轮次从同一艘船各买了两次。6 次叛乱号购片前均恰有 3 QIC；5 次暮光号升实验室前均恰有 1 座贸易站。见 `ivits-minimal-extensions/ship-dock-receipts.jsonl`。

从这些真人的首轮开局逐手复验，另用独立 AI 实例给探船备选排序，11 条观测与原输出逐字节一致。按 9 次不同的真人登船来比较，在对应轮次、目标船可探索的首个决策把一个主行动改成登船，6 次有替换，另外 3 次整轮无机会。在 11 个指定购片窗口，改选登船后仍无一次可直接付款。逐次严格枚举购片缺额涉及的普通免费兑换与烧豆，默认路径中仅 917942975 第三轮能补齐，以 8 魔力分两次换取 2 QIC。按 AI 选择的船上片购入后，本人终分 +2。改选登船的路径另有 3 个窗口可补齐费用，实际依次支付 4 魔力换 1 QIC、烧 2 次、3 魔力换 1 矿强制购片，本人相对只提前登船分别 −22、−29、−7 VP。另取 6 个购片当轮有机会、但默认路径无登船的窗口，改成当轮首个机会登船，也均未直接买片。登船目标与轮次取自事后的实盘购买，属于诊断。见 `ivits-minimal-extensions/{ship-dock-round,ship-access-forks,ship-affordable-forks}.jsonl`。

### 78 桌实盘的前三轮船上科技，与相同开局的默认 AI 对照

逐桌按 78 份实盘首轮轮首重建四座的种族、地图、建筑、资源与推进片，让四家当前默认 AI 自由发展到第四轮。实盘逐个对齐每轮每艘船的公共行动通知、购片座位与对应科技片，每船每轮最多一条。AI 在每个可做主行动的决策点检查该船仍开放、是否已登船以及合法行动中是否立即有相应购片。另检查能否只靠一个合法的免费行动补足，经引擎严格提交核验该支付和一条购片。每船共 234 个桌次轮，每格每轮至多使用一次。

| 前三轮合计（桌次轮） | 实盘使用 | AI 使用 | AI 有人登船且格子仍开放 | AI 有立即可买机会 | 连同一步免费支付可买 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 叛乱号用 3 QIC 拿科技 | 189 | 18 | 213 | 19 | 37 |
| 暮光号升实验室拿科技 | 153 | 28 | 190 | 35 | 43 |

叛乱号的实盘普通片为 179 张、AI 15 张，暮光号分别为 142 张、27 张，其余是高级片。按桌配对，前三轮平均每桌实盘多用叛乱号 2.192 ± 0.102 次、暮光号 1.603 ± 0.105 次。只看实盘实际拿片的座位，AI 在同一桌轮以该座位有过立即可买机会的次数分别为 8/189、9/153；同桌其他座位可能先占船格。叛乱号 189 次购买中，AI 有 119 次在对应座位已经登船且格子仍空。见 `ivits-minimal-extensions/{fleet-purchase-all-roots,fleet-purchase-all}.jsonl`。

同一批 78 桌再按真实叛乱号两知识换两钱一 QIC 的付款与收益通知核对。前三轮真人用该格 165 次，AI 98 次；同座位在同轮先兑换再从叛乱号拿片，真人 75 次、AI 7 次。以实盘买家座位配对，各座首轮起始 QIC 完全一致；第二轮 63 个买家座位的轮初 QIC 均数为真人 1.746、AI 0.587，第三轮 66 个座位分别为 1.545、0.424。这是按后来确实买片的人选样。189 次购买中有 30 次在同一回合开始后、买片前用免费兑换取得 QIC，含 5 次一次换 2 QIC；对两次撤销均按通知顺序只计最后保留的兑换。见 `ivits-minimal-extensions/fleet-purchase-currency.jsonl`，复算用 `lf-ship-tech-currency-report.py`。

不按实盘买家筛人，逐桌取前三轮第一个只差一次免费行动即可在叛乱号买片、但眼前无法直接拿片的决策。16 桌触发，全部为持有 2 QIC、可付 4 魔力换第三颗。各自从首轮开局重放，全桌保留原 AI 的既有计划。默认分支这 16 个座位当轮均未从叛乱号买片。只强制兑换后交回 AI，9 人下一手就买片，13 人当轮买片；16 人终分相对原选择平均 +1.50 ± 6.53 VP。兑换后要求同一手买片、由 AI 在合法片与升轨中选择，16 人均成交，终分差 +1.94 ± 7.04 VP。两条分支在受影响桌的全座均差分别为 −0.31 ± 2.00、−1.92 ± 2.36 VP。公开获得科技片的次数上升，终分未呈现稳定增益。见 `ivits-minimal-extensions/fleet-one-free-rebellion.jsonl`。

再单独检验用叛乱号公共行动花 2 知识得 2 钱 1 QIC。在前三轮逐桌取最早一个已有 2 QIC、同一座位现在可用兑换格、购片格也开放的决策。28 桌满足条件；严格结算后均达到 3 QIC 并解锁可购片选项。用真实的另外三座决策继续，28 人下一次主行动时购片格都仍可用。默认分支当轮有 7 人在该船购片。优先执行这次兑换后交回 AI，有 14 人下一主行动购片、22 人当轮购片，本人终分平均 −4.61 ± 3.75 VP。要求下一主行动也买片时，28 人均买片，本人 −3.04 ± 5.12 VP、普通联邦 −0.107 ± 0.119 个。其中两桌原本就选了兑换，两次正常续局与默认分支的步数和四座终分完全相同。按完整 78 桌、其余桌分差计零，兑换与接续购片两组的全座平均分差分别为 −0.574 ± 0.534、−0.061 ± 0.577 VP。保留现有支付策略。见 `ivits-minimal-extensions/fleet-exchange-rebellion.jsonl`。

### 同开局前三轮 QIC 账目及人工智能研究轨

78 桌、312 席从真实第一轮盖亚阶段结束算起，到第四轮盖亚阶段结束。真人按通知 UID 去重，从实际收付文字、科技费、种族弃改造器和撤销记录计数。逐轮用下一张真人面板核对 QIC 库存，936 个座位轮次全部对平。导航和人工智能轨逐级核对研究通知、实际给资源的通知及下一轮轨道快照；格伦人的 8 次导航奖金实际变成了矿。AI 从相同地图、座位、资源开始，用临时 Vite 插件仅在正式选定行动落地时读取 `gainResources` 和 `spendResources` 的实付实收，按结算后玩家对象剔除内部模拟。每个原子行动的每个钱包均与入账金额吻合。第四轮有 45 桌还要处理轮首待决才与真人快照处于同一时点；这些响应都已走完。相关产物在 `early-qic-ledger/{human-v2,engine-aligned-78}.jsonl`，复算用 `qic-ledger-report.py`。

两边起始共 412 QIC。真人收入 1,366、支出 1,518、剩 260；AI 收入 749、支出 956、剩 205。下表只列绝对差额较大的收付，同一笔收入按来源记一次。

| QIC 收付项目 | 真人 | AI |
| --- | ---: | ---: |
| 人工智能轨奖励 | +304 | +3 |
| 导航轨奖励 | +307 | +373 |
| 一矿一 QIC 科技片 | +122 | +20 |
| 普通及种族免费兑换所得（不含巴尔塔克弃改造器） | +103 | +2 |
| 巴尔塔克弃改造器 | +96 | +62 |
| 叛乱号付两知识的行动 | +165 | +93 |
| 叛乱号购片 | −567 | −54 |
| 建矿 | −489 | −618 |
| 探船补程 | −144 | −214 |

人工智能轨的 301 QIC 差额占收入差额的 48.8%。真人从该轨获得 224 次推进，AI 仅 3 次。真人有 66 次支付 4 知识，8 次支付 2 知识。其余包括固定在人工智能轨下的片 53 次，同一张片可选其他轨的 87 次（自由标准位 36、船载标准片 36、高级片 15），以及没有同手拿片的零知识推进 10 次。

从各轮的可验证真人行动前缀中，严格回放到 98 个升人工智能轨的局面，每个保留的行动块均核对实际付款、研究、建筑、分数等有通知的面板字段。其中 30 个买片局面可保留原来的升级建筑、付款、科技片、覆盖与标记，单独改升其他轨。每桌取第一次，共 25 桌。以相同局面由四座现版 AI 接手至终局，真人升人工智能轨相对 AI 在同一张片的合法升轨中自选，本人 +5.92 ± 2.95 VP，全座平均 −0.83 ± 0.94 VP，第四轮开始时本人多 0.36 ± 0.16 张科技片。18 桌的选轨不同，其中 13 桌本人终分较高。其余 7 桌本来就会选人工智能轨，全部是在升三级或四级。样本由人类已经选中该轨的局面构成，不能据此判定原生策略应优先选它。见 `early-qic-ledger/{human-int-states,human-int-coverage,human-flexible-forks}.jsonl`。

在 78 桌中筛出全程至少组建三个普通联邦的 285 席，从第三轮盖亚阶段结束时的六轨面板累加本轮实际研究通知，轮末人工智能轨均值 0.793、导航 2.267。全部 312 席分别为 0.788、2.231。旧记录把三联邦以上玩家的轮末人工智能轨写为 2.26，已在原处校正。

原生随机开局从固定和独立种子各预取 20 桌，每组连续 20 个种子取头 5 个。逐桌核对默认四座的终分、联邦及行动数。候选只在前三轮已经决定拿片、该片可自由选轨且本人在人工智能轨零级或一级时，把所选轨换成人工智能轨。建筑、片、付款与其他载荷相同，之后继续自由决策。每席至多改一次或两次。四席均采用时，表内为相对同种子对照的每座差额，误差按桌配对，取一倍标准误。

| 每席改选次数上限 | 固定 20 桌终分 | 独立 20 桌终分 | 合计 40 桌终分 | 合计普通联邦 | 前三轮叛乱号购片 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 一次 | −1.475 ± 2.559 | +1.338 ± 1.713 | −0.069 ± 1.536 | −0.131 ± 0.061 | +0.063 ± 0.031 |
| 两次 | −3.213 ± 2.472 | +2.613 ± 2.196 | −0.300 ± 1.697 | −0.194 ± 0.056 | +0.119 ± 0.035 |

两组共 160 席，单次方案触发 133 席，两次方案触发 134 席、198 次。三轮末平均人工智能轨各多 1.000、1.744 级，科技片只多 0.025、0.100 张。单独只干预每桌首个符合条件的座位时，一次方案的本人终分在固定组 +5.35 ± 4.09、独立组 −2.10 ± 5.78，两次方案分别 +3.60 ± 3.41、−2.15 ± 5.90。四座普遍提前升轨未带来可复现的终分收益，两个种子组的普通联邦均减少。产物为 `early-qic-ledger/{native-tile,all-seats}-{fixed,holdout}-pilot.jsonl`。

另在相同两组各 20 桌单独检验付知识研究。仅当默认已决定从零级升导航、改升人工智能轨同样立即实收 1 QIC、有效航程和两条轨以外的完整局面逐字段相同时，才给首个符合条件的座位改选。改一次时固定组和独立组的本人终分分别 −7.05 ± 5.21、+2.95 ± 3.76。允许改两次时分别为 +1.10 ± 5.83、+1.90 ± 4.10，全桌每座 +1.76 ± 1.77、+1.70 ± 1.36，本人普通联邦各少 0.15、0.20 个。这个单席结果尚不足以改生产选轨。产物为 `early-qic-ledger/native-paid-{fixed,holdout}-pilot.jsonl`。

### 一矿一 QIC 科技片能否接上叛乱号购片

78 桌前三轮的实盘共有 124 次拿这张片。122 次实收一矿一 QIC，另外两次格伦人各收两矿。对每次实际收到的 QIC，各自从结算余额扣掉这一颗，保持其后每一笔实际收付，找到第一次余额不足的付款。103 次在第四轮盖亚阶段结束前用到该颗，66 次在取片当轮用到。第一次不足发生在叛乱号买片的有 41 次，其中 25 次在取片当轮，其余 16 次在后续轮次。这个计算只检验支付路径，不预测少了 QIC 时会选哪手。见 `early-qic-ledger/ore-q-marginal-receipts.jsonl`。

逐次核对原手与付款通知，25 笔当轮购片中有 13 笔取片时已经登船、12 笔尚未登船。7 人在自己的下一手就买片。6 人在首轮连续三手升实验室拿一矿一 QIC、普通探索叛乱号、在船上花三颗买另一张片。6 人取片奖励入账时均有 3 QIC。两人登船需补 1 QIC，其中一人的升轨随后又给了 1 QIC，另一人用 4 魔力免费换取。

从可验证的实盘行动前缀还原了 65 次取片决策，共有 45 个首轮、15 个第二轮、5 个第三轮局面。对照只允许改选标准片，固定建筑、行动来源、实际升轨、翻面和失落星落点，支付已按实盘结清。6 人已登船，取实盘片能够凑足船费，AI 在该组合法选项中的首选无法凑足。让对手照常行动，6 人下一次主行动时购片格都仍然开放。换片后自由决策，4 人当轮购片，本人相对 AI 选片的终分差为 +1.00 ± 11.49 VP；再要求下一手购片，6 人全部成交，本人 −5.50 ± 11.24。对照组没人当轮购片。样本由真人取片筛出。见 `early-qic-ledger/ore-q-{human-states,purchase-human}.jsonl`。

另把 6 条首轮连续三手的路线，从同格实验室升级前重新分支。每条路线都核对真人的两处付款、两张片和两次升轨。对手自此由生产 AI 自由决策。第一手的对照仍固定实盘升轨、由 AI 在同格实验室的标准片里选择。

| 同一行动者的后续选择 | 当轮本人购片人数 | 相对对照的本人终分 | 相对对照的全桌每座终分 |
| --- | ---: | ---: | ---: |
| AI 选第一张片后自行决策 | 1/6 | — | — |
| 改拿一矿一 QIC，随后自行决策 | 3/6 | −11.50 ± 12.87 | −1.88 ± 1.95 |
| 改拿片并在下一手按真人付款登船，随后自行决策 | 6/6 | +22.33 ± 7.51 | +4.79 ± 3.17 |
| 改拿片、登船，再于下一手在船上购片，由 AI 选片升轨 | 6/6 | +15.67 ± 8.49 | +2.29 ± 3.47 |
| 三手均按真人的片、轨道与付款 | 6/6 | +20.83 ± 11.18 | +3.25 ± 1.53 |

第一张片由 AI 选时，再尝试示范里的同一次登船和指定购片，6 桌都至少缺少一步合法行动。仅要求改拿片、登船后自由决策的 6 桌中，5 位行动者终分提高。该组全部取自真人已经走通三手的局面。见 `early-qic-ledger/ore-q-dock-real.jsonl`。

再由 AI 从全部 78 个实盘首轮开局自行发展，并在两批各 80 个四人随机开局复验已登船时的选择。只改每桌最早一次够得着的门槛。AI 本来已决定拿普通科技片，当前同源同轨换一矿一 QIC 能把结算后的库存从两颗提高到三颗。叛乱号本轮格子仍开放，实际换片后下一次本人主行动又逐手核验。下表为触发者本人终分差及所有开局按桌配对的四座均分差，未触发桌按零计。三组分别发现 8、8、6 个可改选的时点。

| 开局 | 触发桌数 | 换片后自由选择，本人 / 全座 | 换片后下一手买片，本人 / 全座 |
| --- | ---: | --- | --- |
| 实盘开局由 AI 接管 | 5 / 78 | −1.60 ± 7.39 / +0.103 ± 0.110 | −1.00 ± 6.97 / +0.042 ± 0.122 |
| 固定随机组 | 7 / 80 | −4.29 ± 9.89 / +0.253 ± 0.365 | −5.14 ± 9.20 / +0.278 ± 0.363 |
| 独立随机组 | 6 / 80 | −7.50 ± 6.45 / −0.394 ± 0.351 | −2.83 ± 10.94 / −0.291 ± 0.302 |

原生两组合计 13 个触发座位。原分支有 5 人当轮买片，换片自由续局有 12 人买片，指定下一手买片有 13 人成交。两种改法在全部 160 桌的每座终分差分别为 −0.070 ± 0.254、−0.006 ± 0.236 VP。每桌完整对照与当前默认的终分、联邦数、行动数均已核对。见 `early-qic-ledger/ore-q-purchase-{bga,fixed,holdout}.jsonl`。

对上述三手路线再作事前筛选。首轮 AI 自己决定把贸易站升实验室时，如果拿一矿一 QIC 保留同格、同轨、同翻面，比较原片和换片后的真实库存。只在尚未登船、船上购片格仍开放，换片能付起普通登船的 VP、补程和余下三颗船费，且比原选择少用一次四魔力换 QIC、或原选择即便换一次也付不起时，才试这个分支。预测中暂时轮回本人，仅接受无需待决或只等对手充能的取片结果；实际下一手须重新通过当时的合法枚举。只在每桌首个符合条件的座位尝试，买哪张第二片、是否购买交回原 AI。

在 6 个实盘示例中，固定真人升轨时，有 5 桌能在拿片时即预见可付清。另一桌到实际登船前才凑足四魔力。不限制行动时，当前 AI 在 6 桌里只有 1 桌本来就选了同格实验室和同一研究轨。

固定 80 桌有 5 桌触发，原独立 80 桌仅 1 桌。合计 6 席在下一次主行动都仍能付清。先换片再登船、随后自由决策，相对原选项，本人 +6.50 ± 4.06 VP，全桌每座 +0.159 ± 0.093。在 343101–343300 的 200 个新开局中，7 桌触发，7 次登船后购片格都仍开放，7 人当轮购片（对照 1 人）。本人 −9.57 ± 7.68，其他三座平均 +9.14 ± 2.55，全桌计所有 200 桌每座 +0.156 ± 0.104。仅换片时，这 7 人为 −13.14 ± 10.66。全部 360 桌合并，换片后登船的 13 个行动者 −2.15 ± 4.94，其他三座 +6.54 ± 1.88，全桌计所有开局每座 +0.158 ± 0.071；后续单席决策不能据全桌均分认定该行动者变强。产物为 `early-qic-ledger/funded-dock-{witness,fixed,holdout,fresh}.jsonl`。

从 78 个实盘首轮开局改由 AI 自己决定第一手，5 桌出现同样的换片登船机会。等真实对手走完再到本人，4 桌还付得起，4 人都登船并在当轮买片，对照组为 1 人。5 位行动者终分 −5.80 ± 13.48，全座按 78 桌计 −0.170 ± 0.239。见 `early-qic-ledger/funded-dock-bga.jsonl`。

复核先前只能覆盖 65 次取片的实盘前缀。改用能从本人主动充能和对手蹭能通知核对塔克隆脑石及四个魔力区的解码器，应用当前联邦规则，重新从全部 234 个轮首出发。每个纳入的主行动、免费行动、响应和确认都通过严格提交，再核对通知里出现的玩家面板字段。复核版在前三轮验证 4,765 个主行动块，旧前缀为 4,446 个。39 个桌次轮延长，16 个缩短。两种解码路径都还原的 62 次选片，行动前完整局面与行动载荷均相同。复核版额外还原 9 次，其中 8 次的旧前缀在充能碗处中断；旧版另外 3 次选片仍可从轮首用当前规则严格重放。合并共有 74 次取片（52/17/5 次分别在第一、二、三轮），其中 73 次实收 QIC，覆盖 25 笔当轮关键购片中的 19 笔。见 `early-qic-ledger/{strict-prefix-expanded,ore-q-human-union}.jsonl`。

用合并后的 74 个局面重新枚举同轨标准片并比较支付，增加的 9 个均未触发「已登船且换片从两颗变三颗」。6 个命中的原桌、行动、两种后续及四座终分与首批记录逐项一致。见 `early-qic-ledger/ore-q-purchase-human-expanded.jsonl`。

### 同价付知识升轨的四席复验

沿用普通研究已选导航零升一的条件，两条合法研究都必须实付四知识、实收一 QIC、当下实际航程相同，结算后的完整状态除了本座导航和人工智能两条轨道外逐字段相同。前三轮由四席同时使用改选策略，其他行动照常。固定和独立种子各预取 20 桌。从每席至多改一次，到至多改两次，40 桌分别有 97、97 席改选，改选总次数 97、154。全桌每座终分分别 +1.619 ± 1.153、+2.500 ± 1.290 VP，普通联邦分别 −0.100 ± 0.044、−0.094 ± 0.051。两次方案的三轮末人工智能轨、科技片、叛乱号购片分别多 1.525 ± 0.115 级、0.150 ± 0.045 张、0.069 ± 0.024 次。选择两次方案，用两池剩余的 60 + 60 桌单独检验。

余下 120 桌首轮布局、选族和基线均按原组保留，各完整默认局在之前的同轮实验中已逐桌核对终分、普通联邦数和步数。确认脚本另在两组各取一个已完成的种子，重现先前候选的全部行动替换和终局。下表误差为按整桌配对的一倍标准误。

| 两次改选方案 | 桌数 | 每座终分差 | 每座普通联邦差 |
| --- | ---: | ---: | ---: |
| 固定池其余种子 | 60 | +0.038 ± 1.018 | −0.125 ± 0.040 |
| 独立池其余种子 | 60 | −0.783 ± 0.793 | −0.046 ± 0.029 |
| 两池确认批合计 | 120 | −0.373 ± 0.644 | −0.085 ± 0.025 |
| 包括首批的全部种子 | 160 | +0.345 ± 0.587 | −0.088 ± 0.023 |

确认批有 292 席共 457 次改选，首批的终分增益未复现，两个确认组的普通联邦均减少。两次改选方案在全部固定、独立 80 桌分别为 109.275、106.059 VP/座。默认策略维持在原先的 108.725、105.919 VP/座。原始配对为 `early-qic-ledger/{paid-all-seats-*-pilot,paid-confirm-*}.jsonl`；复算为 `qic-ledger-paid-confirm-report.py fixed holdout`。

### 联邦标记翻面与暮光号重结算

78 个四人实盘共有 241 次暮光号重结算。逐条核对行动前持有的标记、实付的三颗 QIC 和实际收到的奖励。150 次的奖励只能来自灰面，86 次只能来自绿面，另 5 次同种奖励在两面都有。至少 149 次只能来自原本可翻面、此时已翻灰的标记。引擎也按持有资格结算，翻灰后仍可再次领取印刷奖励。先前 71 次翻面的审计记录了 AI 选择哪枚，不能据此认定翻灰会损失该枚的重结算收入。

在固定和独立随机池中各预取 20 桌，四席使用同一策略从开局走到终局。保留消耗一枚绿面的基础成本，单独移除按印刷资源收取的翻面附加成本，或在相同候选仅翻面标记不同的情况下仅留评分最高的一项。保留翻面次数、其他行动字段与候选宽度。下表为与整桌配对基线相比的每座终分差，误差为按桌的一倍标准误。

| 改动 | 固定 20 桌 | 独立 20 桌 | 合计 40 桌 |
| --- | ---: | ---: | ---: |
| 去掉印刷资源附加成本 | +0.288 ± 0.520 | +0.088 ± 0.324 | +0.188 ± 0.303 |
| 合并等效翻面选项 | 0.000 ± 0.000 | +0.263 ± 0.216 | +0.131 ± 0.109 |
| 同时使用两项改动 | +0.288 ± 0.520 | +0.400 ± 0.358 | +0.344 ± 0.312 |

合并选项单独使用时，只改变了 2 桌的终分。两项改动合用时，普通联邦差为每座 −0.013 ± 0.018。小批结果尚不足以改动默认策略。

241 次重结算中，49 次领取科技片，14 次领取免费建矿，178 次取得印刷分数或资源。41 桌开局有金框科技联邦标记，40 桌实际拿到。40 位持有人领标记时均已探索标记所在的船，逐桌核对了成立联邦与领取科技片的通知。他们分别在第一至四轮取得 14、14、8、4 枚。27 人至少通过暮光号再领一次科技片，合计 49 次，其中 31 次发生在前三轮，14 次与首次领取同轮，11 次拿了高级片。这些记录给出真人使用条件，尚未衡量 AI 在同一联邦形状下改选科技标记的终分收益。

逐次收据与逐桌归属见 `bench/out/federation-marker-faces/{observed-v2,tech-token-observed}.jsonl`，四臂配对见同目录的 `{fixed,holdout}-pilot-base-neutral-collapse-both.jsonl`。

## 2026-12-02　目标 137.926 VP：人机终态账本与魔力就绪价值拆分负实验

以人类 78 桌普通四人 LF 均分 167.926 VP 为参照，阶段目标定为 **137.926 VP（人类均分 −30）**。
从当前未提交工作区完整重跑独立池 `230101–230180`（`bench/out/goal-base-230101`），320 座均分 **105.91875 VP / 1.69375 普通联邦**，
与此前拼接记录一致；其中 `230112`、`230120` 为 41s / 63s 的慢尾局，其余多在 2–4s。

读取 78 桌实盘最终玩家面板（`notifyGaiaDone` 建筑/科技/研究，不含终局加分）与本池 320 座终态对齐：

| 指标 | 人类（312 座） | AI（320 座） | 差值 |
| --- | ---: | ---: | ---: |
| 高级科技片 | 2.59 | 0.56 | −2.03 |
| 普通联邦 | 3.72 | 1.69 | −2.03 |
| 研究所 + 学院 | 2.53 | 1.50 | −1.03 |
| 贸易站 | 2.53 | 1.10 | −1.43 |
| 实验室 | 2.36 | 2.00 | −0.36 |
| 地图矿 | 6.98 | 6.20 | −0.78 |
| 研究总级数 | 17.76 | 12.80 | −4.96 |

低分座位（<80 VP，43/320）集中表现为：R1 把矿石/信用耗尽后，R2–R4 每轮仅 2–3 个主行动即 Pass，首联邦拖到 R6 或花 6–8 颗卫星；
高分座位（>130 VP，46/320）则平均 R1 登船 1.35 艘、全程使用 7.0 次飞船行动。

### 已撤回：魔力实体价值与充能就绪溢价拆分

观察发现 `EVAL_OVERRIDES` 中 I/II 区 `powerToken=2.0` 高于 III 区 `spendPower=1.8`，导致 `evaluatePosition` 在 II→III 充能时库存分下降
（四充片等主动充能在前瞻中被扣叶值）。尝试新增 `resources.powerReadyPremium`（默认 null 保持逐位一致；设为 1 时 III 区库存 = `powerToken + 1`，
花费 III→I 只扣 1），并同步覆盖 Nevlas、Taklons 脑石、Xenos 直接入 III 区新豆、art-pwt、fedlf8 与圣器弃豆。

在 `230101–230140` 共 40 局同种子配对（`bench/out/goal-ready1-230101`），均分 **105.92 → 95.0 VP（约 −10.9 VP）**，明确不采用。
逐手探针定位到两个放大副作用的现有机制，后续改动须避开或单独评估：

1. **中性免费兑换在 `turnHold` 中抢占 `confirm-turn`**：当 `pw1-c` 静态分与叶增量都为 0 时，与 `confirm-turn` 同值；
   `scoredActions` 按 `stableStringify` 字典序破平，`"conversion"` 排在 `"type"` 前，导致 AI 每回合把 III 区魔力全部换成钱（每座 16.79 次），
   公共魔力行动从 2.21 跌至 0.41 次。
2. **`scoreBurn` 的未兑现解锁分**：`scoreBurn` 对烧豆后新够得着的公共格直接记 `scoreBoardAction` 全额静态分（如 +3.9），不验证下一手是否真会执行；
   在花费变便宜后烧豆升至每座 3.36 次，随后却换成钱而未用公共格。原基线 80 局 115 次烧豆大多确实接公共/船格或对应兑换，暂未证明原基线存在同类显著漏分。

实验代码与定向测试已精确撤回，撤回后 `cfg.ts/position.ts/score.ts/values.ts/eval-v3.test.ts` 的差异行数与实验前完全一致，4 局 smoke 与基线逐座相同。

### 高级科技片机会审计与付费导航虚构射程修正（已采纳）

在 `230141–230148` 共 8 局（32 座，固定族池诊断）审计 R2–R5 的合法高级片机会（工具 `reference/harness/goal-adv-audit.ts`）：
共 47 次机会（人均 1.47 次，远低于人类终局 2.59 张），仅选 6 次；12 次被 topK 剪掉，41 次未选中 29 次前瞻差 >10。
`advTechTileValue` 对 Pass 类高级片只按当前单位 ×0.8（单次）计值，`boosterPassPotential` 也只算助推片而不算高级片的后续 Pass 收益；
`triggerNpv` 对 R3 后研究触发估 2.4 次，而实盘平均再推进 7.2 次（此前 35 局购买侧替换 −0.40 VP，尚未在当前基线扩样复测）。

沿样本中“高级片静态分已领先却仍输给普通付费研究”的线索，核对 78 桌人类与 80 桌 AI 的付费研究轨道分布：

| 付费研究轨道 | 人类（2,785 次） | AI（1,943 次） | R3 每座（人类 / AI） |
| --- | ---: | ---: | ---: |
| 导航 nav | 19.8% | 38.8% | 0.26 / 0.70 |
| 地形 terra | 19.6% | 14.5% | 0.31 / 0.06 |
| 智能 int | 19.4% | 12.7% | 0.13 / 0.01 |
| 盖亚 gaia | 18.9% | 15.3% | 0.24 / 0.06 |
| 经济 + 科学 | 22.3% | 18.7% | 0.24 / 0.11 |

根因在 `scoreResearch`：`research.navNonRangeMult` 默认 1 时，连不增加射程的 nav L0→L1 / L2→L3 也按“假想射程 +1”加 `(新增可及星球)×3` 的静态分。
早期记录中 `navNonRangeMult=0` 两批 40 局 VP +163 曾仅因联邦/矿/船代理指标下降被放弃。在当前已具备 QIC/资源收官出口的版本上重新配对验证：

| 四人 LF 池 | 桌数 | 基线 VP | navNonRangeMult=0 VP | 配对差（按桌标准误） | 联邦差 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 独立池 230101–230180 | 80 | 105.91875 | 107.15000 | +1.23125 ± 0.96136 | −0.10625 |
| 全新池 360101–360180 | 80 | 108.015625 | 109.209375 | +1.19375 ± 1.06458 | −0.071875 |
| 固定池 7001/9001/11001/12001 | 80 | 108.72500 | 109.709375 | +0.984375 ± 1.14534 | −0.08750 |

三池共 240 桌全部正向，合计约 **+1.13 VP/座**；同时消除了 `230112`（41s→2s）与 `230120`（63s→4s）的慢尾局。
副作用是联邦（−0.09）与登船数略降：智能/地形/盖亚轨分流了导航投入，而登船仍受射程与 5 VP 费用约束，后续切片需单独补足早起登船与联邦簇密度。

正式采纳 `EVAL_OVERRIDES.research.navNonRangeMult = 0`（`packages/llm/src/agents/eval.ts`），新增生产口径回归（L0→L1 不计虚构射程，L1→L2 才计新可及星球）。
全仓 typecheck、65 文件 1,018 项测试与 `git diff --check` 通过。
跑批目录：`goal-nav0-230101`、`goal-nav0-230141`、`goal-nav0-360101`、`goal-base-360101`、`goal-nav0-fixed-{7001,9001,11001,12001}`。

### Pass 高级片剩余轮次估值与拿板升 int 科技链（均已撤回）

以采纳 `navNonRangeMult=0` 后的版本为基线（`230101–230140` 均分 109.1625 VP），继续检验两项由人类复盘提出的候选：

1. **Pass 高级片剩余轮次估值（`tech.passAdvancedRoundsMult=0.8`）**：78 桌实盘中，`advtech5`（每实验室 3 分）平均 R3.63 入手、后续结算 3.37 次 Pass（含助推合计 42.5 VP），`advtech1` 平均 R3.79 入手、结算 3.21 次（45.7 VP）；原 `advTechTileValue` 仅按当前单位 ×0.8 计单次。按剩余 Pass 次数（含当轮）×0.8 重估后，40 局配对 **+0.1125 VP**（109.1625 → 109.275），17 局变化，高级片总数反而 93 → 90。原因是同一函数同时抬高绿票 `advTicketExpectation` 与 L4 期权，干扰了前期节奏。已撤回开关与测试。
2. **拿板/船格升 `int` 的叛乱号科技链（`research.intTechChainMult=1` 推广）**：人类 224 次 `int` 推进中约 140 次来自拿板附赠升轨，而原 `intTechChainValue` 限定 `action.type === 'research'`。将其推广到升级/船格/公共格/pending 升 `int`（并排除 Gleens 未建 Q 学院的转矿情况）后，40 局配对 **−1.000 VP**（109.1625 → 108.1625，研究级数 −0.1875）。单步模型为下一手 3Q 买片牺牲当手发展仍不划算。已精确撤回，保留原裸研究消融位。

### 联邦断档与布局探针

在 `230101–230108` 共 8 局审计主决策与 Pass（工具 `reference/harness/goal-fed-audit.ts`）：
1,180 次主决策中仅 52 次出现合法联邦（选 42 次）；160 次前五轮 Pass 中，**0 次留有可付联邦**，29 次有形状但卫星预算不足，
67 次未入邦总电力仅 4–6，61 次不足 4。常见病例是总电力 8–10 却碎成 5–6 个分量（需 5–13 颗卫星）。
`federationPlacementValue` 对超 7 电力仅每点 −2、对合并达标分量仍给整组正值；但历史 `bridgeCostRate=1`（仅 4 局）与全局 `leechPull` 调整均未证明有效。
布局探针（`goal-layout-probe.ts`）显示许多分散受起始矿远距离、星球颜色与对手占位约束，单纯加相邻分或超 7 罚分不能直接复制人类的 2.55 卫星/联邦布局。

**阶段小结**：连续三项局部补丁（魔力就绪拆分 −10.9、Pass 高级片 +0.11、拿板 int 链 −1.0）均未能突破 ±1 VP 量级；目前唯一正式采纳项为 `navNonRangeMult=0`（240 桌 +1.13 VP，固定池 109.709375 / 独立池 107.15）。
下一步需转向**前中期去重后的多手规划/包级估价**（避免现有 `scoreAction` 与 `evaluatePosition` 双重计价在多步链中放大偏差），并以人类 R2–R5 轮首接管作为辅助校验。

### 勘误：人类终局面板高级片计数口径

此前 2026-12-02 账本中用 `techId >= 10` 统计人类面板高级片，误将 BGA 船载标准科技片（40/41/42 号）计入。
按 `10 <= techId <= 35` 重新核算 78 桌 312 座：人类真实高级片为 **1.285 张/座**（每桌 5.14/7 张），船载标准片 **1.304 张/座**，研究板标准片 **4.901 张/座**，L5 轨道 **1.372 条/座**。
修正后人机高级片差距为 **1.285 vs 0.54（−0.75/座）**，而非 −2.03；最大单项差距仍为普通联邦（3.72 vs 1.59）与建筑电力布局。

### R4 轮首版图几何、六轨结构与收入轨降权负实验

为定位“首联邦时点与真人几乎一致（R3 前 67.5% vs 71.5%），但后续联邦停滞（人均 1.59 vs 3.72）”的原因，
用 `bga-round-handoff.ts` 导出全部 78 桌真人 R4 轮首局面（`bench/out/goal-human-r4-roots.jsonl`），与当前 `nav0` AI 的 R4 轮首对比
（工具 `goal-geometry-compare.ts` / `goal-r4-tracks.ts`）：

1. **几何形态并非首要差异**：双方完全孤立建筑数几乎相同（真人 1.39 vs AI 1.41），旧联邦邻接死区电力均为 0.00，每格平均电力密度均约 1.57。
   核心差距是**殖民格数与总电力**：真人 R4 初有 **8.30 个殖民格 / 13.15 总电力 / 7.23 未入邦可用电力**，AI 仅 **5.41 格 / 8.48 / 4.14**。
2. **六轨结构差异显著**（R4 初均值）：

   | 轨道 | 真人 | AI (`nav0`) |
   | --- | ---: | ---: |
   | 导航 nav | 2.24 | 0.97 |
   | 地形 terra | 1.43 | 0.53 |
   | 盖亚 gaia | 1.45 | 0.57 |
   | 智能 int | 0.79 | 0.14 |
   | 经济 eco | 0.89 | 1.86 |
   | 科学 sci | 0.71 | 1.16 |

   AI 将 55% 的轨位投入经济/科学收入轨（真人 21%），扩张四轨（导航/地形/盖亚/智能）全面偏低，导致射程与改造能力不足、信用积压（15.2 vs 9.4）而矿石枯竭。
   但真人较低的 eco/sci 占比建立在更多总研究级数（7.51 vs 5.23）与飞船行动刷片（叛乱号 189 vs 18、暮光号 153 vs 28）之上。
3. **已撤回：`research.incomeMult=0.5`**：压低经济/科学升轨的静态收入增量后，`230101–230140` 40 局配对 **−2.6375 VP**（109.1625 → 106.525），
   总研究级数 −0.84、R3 科技 −0.09、高级片 −0.025。在缺乏飞船刷片引擎时直接压制收入轨只会让 AI 更穷，不能靠压低收入轨占比模仿真人。
4. **Pass 窗口诊断**（`goal-pass-fed-window.ts`，12 局 120 次前五轮 Pass）：75%（90 次）已无任何合法建设/船格/公共行动可执行，仅 1 次存在一手建设后即可成联的选项。
   结合此前 28 个真人局面上“2 QIC + 叛乱号 2k 换 1Q 凑 3Q 买片”本人 −4.61 VP 的负结果，单动作补丁已无法解决前中期节奏差距。
   下一切片转向**估值与 rollout 同口径、无 `scoreAction`+`evaluatePosition` 双重计价的轮末推进叶模型**。

### 正式采纳：无双重计价的轮末推进（Round-End Rollout）

针对“`scoreAction` 静态分 + `evaluatePosition` 叶估值在多手链中重复计价、单步视野无法比较成套建设与先 Pass 换片”的结构性问题，
新增 `packages/llm/src/heuristic2/round-rollout.ts`，在 `navNonRangeMult=0` 基线上启用 `EVAL_OVERRIDES.lookahead.roundRollout.enabled = true`：

- **作用域**：仅 R2–R4、无 pending/turnHold 的主决策点；只取现有剪枝前 `rootCap=4` 个根候选（必含原首选），不扩大通用 topK。
- **推演方式**：对手版面冻结（不假设对手全 Pass，也不展开对手树）；己方主行动结清本人 pending 后清闸回到自己，至多续 `depth=2` 手，
  每步仅用静态分预筛 `branch=3` 个分支（并保留 Pass）；对手尚未 Pass 时只为本人预结下轮收入、盖亚转化与行动格刷新（同 `closingValue` 口径）。
- **去重轮首估值 `roundHorizonValue` H**：已入账 VP + 当前终局位次期望 + L3+ 轨道分 + 收入×剩余轮次（`incomeMult=0.85`）+ 库存×`stockMult=0.6`
  + 未入邦联邦可达项 + 未覆盖被动/触发片半值 + Pass 高级片按剩余轮次×0.8 + 飞船期权 + 射程/地形改造余量；R6 直接复用 `closingValue`。
  一次性片与收入片不在持有项重复计价。
- **安全护栏**：根候选单步前瞻分低于原首选超过 `maxLoss=8` 直接跳过；rollout 估值须高出原首选至少 `margin=2` 才改选。

**240 桌严格配对结果**（`GAIA_TUNE_EVAL` 开启 vs `nav0` 基线）：

| 种子池 | 桌数 | 基线 VP | Rollout VP | 配对 ΔVP | 基线联邦 → Rollout 联邦 | 登船变化 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 固定池 7001/9001/11001/12001 | 80 | 109.709375 | **112.703125** | +2.99375 ± 1.006（54 升 1 平 25 降） | 1.6625 → 1.64375 | 2.025 → 1.825 |
| 独立池 230101–230180 | 80 | 107.150000 | **110.418750** | +3.26875 ± 0.864（52 升 2 平 26 降） | 1.5875 → 1.60000 | 1.9625 → 1.809 |
| 全新池 360101–360180 | 80 | 109.209375 | **112.434375** | +3.22500 ± 0.915（52 升 2 平 26 降） | 1.6500 → 1.69063 | 1.9625 → 1.825 |

三池合计 **+3.16 VP/座**，相对本 goal 起点独立池（105.91875）已累计 **+4.50 VP**；R3 科技片（+0.10）、R3 高级片（+0.025）与总研究级数（+0.22）均上升。
耗时单局由约 2s 升至 3–4s，无新增慢尾局。副作用：登船数略降约 0.12–0.20 艘/座，后续需单独检验轮首估值中的飞船项权重。

**人类 R4 轮首接管对照**：78 桌真人 R4 局面由 AI 接管至终局（`bga-round-handoff.ts ... 4 ... play`，扣除各座实际竞价），
开启版净终分 **144.686 VP** vs 关闭版 **143.468 VP**（**+1.218 ± 0.918**，157 升 15 平 140 降，0 错误；真人同桌净终分 **166.833 VP**）。
说明中盘接管同样受益，但 R4–R6 收官仍落后真人约 22 VP/座。

验证：新增 `packages/llm/test/round-rollout.test.ts`（去重估值、Pass 高级片剥离机会项后的剩余轮次计价、R6 复用收官、护栏与不修改输入、生产默认开启）；
全仓 typecheck、66 文件 1,021 项测试与 `git diff --check` 通过。
跑批目录：`goal-rollout-fixed-{7001,9001,11001,12001}`、`goal-rollout-{230101,230141,360101}`、`goal-rollout-handoff-{on,off}`。

### 轮末推进调参：飞船权重（未采纳）与第 1 轮覆盖（正式采纳）

真人 78 桌 R4 轮首平均已探索 **2.346 艘飞船**（49.4% 已集齐 3 艘；Rebellion 65.1%、Twilight 65.7%、Eclipse 53.8%、TFMars 50.0%），
而 AI 打完整局仅 1.81 艘。审计发现 `explore.shipSpecificMult=0` 使 `shipUnlockValue = 3 × roundsLeft`，
`roundHorizonValue` 再乘 0.4 后每轮仅计 1.2 分，低于 5 VP + QIC 登船费，导致 rollout 主动回避登船。
为此将飞船权重提取为 `lookahead.roundRollout.shipMult`（默认 0.4），并分别检验两个单变量候选（均对比 R2–R4 rollout 基线）：

1. **`shipMult=1.0`（未采纳）**：独立池 `230101–230180` 80 局 110.41875 → 110.915625（**+0.497 ± 0.825**，114 升 94 平 112 降），
   登船数 1.809 → 2.009、高级片 0.55 → 0.59。船数确实回升，但 VP 增益不显著——瓶颈在登船后的船上行动兑现率与 QIC/魔力支付能力，而非单纯持有船数。
2. **`minRound=1`（R1 即启用轮末推进，正式采纳）**：

   | 种子池 | 桌数 | R2–R4 基线 VP | R1–R4 VP | 配对 ΔVP（桌级 SE） | 桌胜负 | 联邦 | R3 科技片 |
   | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
   | 独立池 230101–230180 | 80 | 110.41875 | **112.709375** | +2.2906 ± 1.109 | 47 胜 30 负 | 1.600 → 1.691 | 2.263 |
   | 固定池 7001/9001/11001/12001 | 80 | 112.703125 | **114.012500** | +1.3094 ± 1.139 | 44 胜 34 负 | 1.644 → 1.669 | 2.334 |
   | 全新池 360101–360180 | 80 | 112.434375 | **113.190625** | +0.7563 ± 1.025 | 44 胜 32 负 | 1.691 → 1.678 | 2.369 |

   三池共 240 桌全部正向，合计 **+1.452 ± 0.630 VP/座**。相对本 goal 起点独立池（105.91875）累计已达 **+6.79 VP**。
   R1 进入轮末视野后，开局实验室/学院与首联邦所需地形、射程、收入的先后次序更合理，普通联邦、R3 科技片与高级片均受益。

正式采纳 `EVAL_OVERRIDES.lookahead.roundRollout = { enabled: true, minRound: 1 }`（`shipMult` 保持默认 0.4）。
跑批目录：`goal-ship10-230101`、`goal-r1rollout-230101`、`goal-r1rollout-fixed-{7001,9001,11001,12001}`、`goal-r1rollout-360101`。

### 船上行动兑现率诊断与 `resourceUpgradeMult=0` 消融（未采纳）

为定位登船数与科技片差距，用 `reference/harness/goal-ship-diag.ts` 统计当前生产版（R1–R4 rollout）在 `230101–230112` 共 12 局
R1–R4 已登船主决策点（936 个座位回合），并与 78 桌真人日志按 `notifyAction.actionId` 实测映射逐格对照（AI 已按 ×6.5 折算到 78 桌量级）：

| 船上行动（BGA id） | 效果与费用 | 真人 R1–R4（78 桌） | AI R1–R4（12 局） | AI 合法出现却未选（12 局） |
| --- | --- | ---: | ---: | ---: |
| `ship-tech-tile` (34) | 3 QIC → 标准科技片 + 升轨 | 251 | 6 | 680 / 686 |
| `ship-upgrade-mine-ts` (40) | 3 魔 + 1 矿 → 免费升贸易站 | 235 | 7 | 82 / 89 |
| `ship-upgrade-ts-lab` (39) | 3 魔 + 2 矿 → 免费升实验室 + 拿片 | 222 | 4 | 189 / 193 |
| `ship-2c1q` (33) | 2 知 → 2 钱 + 1 QIC | 218 | 22 | 156 / 178 |
| `ship-asteroid-mine` (36) | 6 钱 → 小行星建矿 | 176 | 23 | 180 / 203 |
| `ship-instant-gaia` (38) | 2 魔 → 立即盖亚转化 | 166 | 0 | 55 / 55 |
| `ship-research` (41) | 3 魔 + 2 知 → 升 1 轨 | 141 | 13 | 860 / 873 |
| `ship-terraform-step` (35) | 3 钱 → 1 步免费改造建矿 | 134 | 24 | 582 / 606 |
| `ship-rescore-fed` (30) | 3 QIC → 重结算联邦标记 | 94 | 1 | 6 / 7 |

关键结论：
1. **不是剪枝或 rollout 覆盖问题**：抽样未选船上行动的回合均 `anyPruned=true`，6 局中单步前瞻首选船上行动被后处理覆盖次数为 0。
   是 `chooseWithLookahead` 本身在合成 `c.score * actionWeight + 1.2 * evaluateState` 时更偏好其他行动。
2. **`power-action` 拥有独有的两段双重计价优势**：`resourceUpgradeMult=1`（`bestResourceUpgradeFollowUp`）把下一手新解锁升级的完整静态分（+40~60）
   叠加在已含该升级收益的叶估值之上。`goal-ship-breakdown.ts` 实测 `seed=230103 R1`（hadsch-hallas）`ship-upgrade-mine-ts` 单步 267.93，
   败给裸单步仅 225.84、经两段加成后 276.47 的 `power3`；`R2`（itars）`ship-upgrade-ts-lab` 250.82 同样以 1.28 分惜败 `power3`（252.10）。
   且被抬高的 `current.value` 还会触发 `reevaluateWithRoundRollout` 的 `maxLoss=8` 护栏，提前跳过真实差距仅 8.5 分的船上升级根候选。
3. **直接关闭该链不可行（负结果）**：`GAIA_TUNE_EVAL='{"lookahead":{"resourceUpgradeMult":0}}'` 在独立 80 局（`230101–230180`）
   配对得 112.709375 → **112.100**（**−0.609 ± 0.762**，37 胜 35 负，联邦 1.691 → 1.656）。说明“资源行动→新升级”的两段视野本身有正贡献，
   问题在于 **`ship-2c1q`（同为 `gain` 效果）与船上免费升级没有对称的两段真实结算视野**。
4. 全局 QIC 折价（`early.qicMult=0.625`）此前已证伪（R3 科技升但 VP/联邦降），不重试。

下一步候选：只对 `ship-2c1q` 补齐与 `power-action` 对称的「新解锁升级 / 新解锁 `ship-tech-tile`」真实两段结算（复用 `resourceUpgradeMult` 口径），
对应真人在 R1–R3「先用 2 知换 QIC、同轮再从叛乱号 3Q 买片」75 次 vs AI 7 次的具体链路；严格单变量在独立池先行配对。
跑批目录：`goal-noresupg-230101`。

### 正式采纳：`ship-2c1q` 对称两段真实结算（`shipGainFollowUpMult=1`）

承接上轮诊断：`power-action` 的资源格因 `resourceUpgradeMult=1` 能看到新解锁升级的两段真实结算，
而同是 `gain` 效果的船上行动 `ship-2c1q`（2 知 → 2 钱 + 1 QIC）没有任何后续链。
本轮在 `resource-chain.ts` 新增 `lookahead.shipGainFollowUpMult`（`BASE_CFG` 默认 0），为 `ship-2c1q` 补齐两条对称的真实两段路径：
1. **新解锁建筑升级**：复用 `bestResourceUpgradeFollowUp`（仅枚举行动前不合法、补足 2 钱/1 QIC 后新合法的 `upgrade`，不重复计已有升级）；
2. **新解锁叛乱号购片**：`bestShipGainTechFollowUp`（R1–R4，仅当此前 QIC 不足 3、`ship-2c1q` 后新解锁 `ship-tech-tile` 时触发，
   真实 `applyAction` 并按 `score + leafWeight * evaluateState` 预筛前 2 个拿板 pending 结清终态）。

**240 桌严格配对**（对比 R1–R4 rollout 生产基线）：

| 种子池 | 桌数 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负（不含平局） | 普通联邦 | R3 科技片 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 独立池 230101–230180 | 80 | 112.709375 | **113.050000** | +0.3406 ± 0.380 | 17 胜 12 负 | 1.691 → 1.672 | 2.263 → 2.303 |
| 固定池 7001/9001/11001/12001 | 80 | 114.012500 | **114.075000** | +0.0625 ± 0.406 | 18 胜 14 负 | 1.669 → 1.688 | 2.334 → 2.369 |
| 全新池 360101–360180 | 80 | 113.190625 | **113.931250** | +0.7406 ± 0.516 | 21 胜 15 负 | 1.678 → 1.688 | 2.369 → 2.403 |

三池全部正向，合计 **+0.381 ± 0.253 VP/座**（56 胜 41 负），R3 科技片在三池一致提升约 +0.035–0.041，普通联邦净中性（+0.003）。
相对本 goal 起点独立池（105.91875）累计提升 **+7.13 VP**。

正式采纳 `EVAL_OVERRIDES.lookahead.shipGainFollowUpMult = 1`。
回归测试：`eval-v3.test.ts`「船上资源行动后的真实新升级与购片」（4 人局手术构造，覆盖默认关闭、新解锁 TS 升级、新解锁购片结清 pending、已合法不重复计值）。
全仓 typecheck、66 文件 1,022 项测试与 `git diff --check` 通过。
跑批目录：`goal-shipgain1-230101`、`goal-shipgain1-fixed-{7001,9001,11001,12001}`、`goal-shipgain1-360101`。

### 殖民扩张锁死诊断与轮首矿点结构资产（正式采纳 `mineAssetMult=0.5`）

用 `goal-r4-current.ts`（真实 `evalPlugin` 跑至 R4 轮首，16 局 64 座）对照 78 桌真人 R4 轮首：

| 指标（R4 轮首均值） | 真人 (n=312) | 当前 AI (n=64) |
| --- | ---: | ---: |
| 矿数 mines | 4.86 | **2.64** |
| 殖民格 colonies | 8.33 | 5.58 |
| 未入邦可用电力 freePv | 7.23 | **3.38** |
| 导航 nav ≥ 2 比例 | 73.1%（停在 L1 仅 6.1%） | 均值 0.97 |
| 地形 terra = 1 比例 | 40.7% | 均值 0.53 |
| 信用 / 知识库存 | 9.39 / 4.76 | **15.41 / 7.14** |

进一步拆解（`goal-mine-diag.ts` / `goal-rollout-switches.ts`，12 局 R1–R4）：
1. **轮末推进并未压制建矿**：1,330 次复核中仅 7 次从 `build-mine` 改选，反而将 40 次过早 Pass 改为发展行动。
2. **无矿可建的主因是缺改造矿而非射程**：R1–R3 无合法矿的回合中约 **80% 为 `LOCKED-ore-in-range`**（射程/QIC 预算内有星球但矿不够），
   仅约 15% 为 `LOCKED-range-qic`。R1 建矿合法时 AI 选 `upgrade` 34 次 vs `build-mine` 15 次（升级的单步前瞻因拿片/升轨/收入双重计价高出 20–50 分），
   提前耗尽起始矿且未铺开矿收入；后续 `power3`（4 魔换 2 矿）又竞争不过带 `resourceUpgradeMult=1` 加成的给钱/知识格，导致信用积压、矿荒锁死。
3. **未采纳：`diverseRoots=true`**：怀疑静态前 4 根候选被多个 `upgrade` 变体挤满、建矿/联邦整域缺席，故为缺席行动域补入该域最优根候选（仍受 `maxLoss=8` 约束）。
   独立 80 局 113.05 → 113.428（**+0.378 ± 0.654**，32 胜 33 负，矿数 5.53 → 5.44），未复现矿数增长，保留开关默认 `false`。
4. **正式采纳：`roundRollout.mineAssetMult=0.5`**：`roundHorizonValue` 此前只计矿收入（`2.5 × roundsLeft × 0.85`）却扣全额改造成本（`stockMult=0.6`），
   一个 2 步改造矿净收益约 −1.3 VP；补上与 `position.ts` 同量级的矿点结构资产项 `mines × mine.base × 0.5 × min(1, roundsLeft/3)`（R6 走 `closingValue` 不受影响）。

**240 桌严格配对**（对比 `shipGainFollowUpMult=1` 生产基线）：

| 种子池 | 桌数 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负（不含平局） | 终局矿数 | 高级片 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 独立池 230101–230180 | 80 | 113.0500 | **113.815625** | +0.7656 ± 0.867 | 42 胜 35 负 | 5.53 → 5.68 | 0.566 → 0.634 |
| 固定池 7001/9001/11001/12001 | 80 | 114.0750 | **115.556250** | +1.4813 ± 0.852 | 46 胜 31 负 | 5.84 → 5.99 | 0.578 → 0.619 |
| 全新池 360101–360180 | 80 | 113.9313 | **114.353125** | +0.4219 ± 0.948 | 41 胜 37 负 | 5.72 → 5.80 | 0.566 → 0.591 |

三池全部正向，合计 **+0.890 ± 0.514 VP/座**（129 胜 103 负），终局矿数与高级片在三池全部上升，普通联邦净增约 +0.023。
相对本 goal 起点独立池（105.91875）累计提升 **+7.90 VP**。

正式采纳 `EVAL_OVERRIDES.lookahead.roundRollout = { enabled: true, minRound: 1, mineAssetMult: 0.5 }`。
回归测试：`round-rollout.test.ts` 新增同局面 0.5 与 0 差分精确断言（R3 全额、R5 衰减 1/3）及 `diverseRoots` 合法性检查。
全仓 typecheck、66 文件 1,023 项测试与 `git diff --check` 通过。
跑批目录：`goal-divroots-230101`、`goal-mineasset05-230101`、`goal-mineasset05-fixed-{7001,9001,11001,12001}`、`goal-mineasset05-360101`。

### 导航 L1 跳板负实验与 R4–R6 收官失分全量分解

在 `mineAssetMult=0.5` 基线（独立池 113.815625 / 固定池 115.55625）上继续检验扩张与收官缺口：

1. **已撤回：`research.navL1CommitMult=0.5`**。78 桌真人在 R1–R3 付费 4k 升导航共 251 次（L0→L1 130 次、L1→L2 121 次），
   R4 初 73.1% 达 nav ≥ 2、停在 L1 仅 6.1%。仅对直接付费研究 `nav L0→L1` 预付 0.5 倍 L2 射程可及星球收益后，
   独立 80 局 **−2.003 ± 0.875 VP**（113.816 → 111.813，32 胜 44 负）。终局矿数（5.68 → 6.08）与登船（1.78 → 1.93）虽升，
   但前期 8 知识投入的机会成本无法回本，验证 `navNonRangeMult=0` 口径正确。已精确撤回。
2. **R4–R6 人机收官全量分解**（工具 `goal-r4-r6-ai-breakdown.ts`，78 桌真人 R4 轮首由当前生产 AI 接管至终局，扣除竞价）：

   | 得分构成（VP/座） | 真人 | 当前 AI | 差值 |
   | --- | ---: | ---: | ---: |
   | R4 轮首已有 VP | 19.503 | 19.503 | 0 |
   | **R4–R6 轮中过程 VP** | **92.404** | **72.346** | **−20.058** |
   | 两张终局计分片 | 17.981 | 17.962 | −0.019 |
   | 研究轨终局 VP | 35.494 | 31.038 | −4.456 |
   | 终局资源折分 | 1.452 | 4.849 | +3.397 |
   | **终局净 VP** | **166.833** | **145.699** | **−21.134** |
   | 普通联邦总数 / R4–R6 新增 | 3.724 / 2.89 | 2.503 / 1.68 | −1.22 |

   逐轮主行动对比（78 桌合计）：真人在 R4/R5/R6 建矿 **702 / 705 / 661** 次，AI 仅 **391 / 334 / 321** 次；
   真人 R5/R6 使用公共魔力/QIC 格 **426 / 498** 次，AI 仅 **47 / 63** 次；真人 R6 组联邦 **417** 次，AI 仅 **154** 次。
3. **根因分析**：
   - R5 起 `chooseWithLookahead` 切换为 `closingValue(next) + 0.2 × 静态分`。`closingValue` 在 R5 **假设当前一手做完立即 Pass**，
     直接预结 R6 收入（且漏结 `gaiaProjectsInProgress`），并以 `root.round=5` 调用 `endgameValue`，只按 R6 最多 1 次科研 + 1 联邦估价；
   - R6 `endgameValue` 对后续研究/联邦/船格统一打 **0.7** 折，且不含建矿本身估值，导致 AI 囤积资源折现（4.85 vs 1.45）而非转化为矿与联邦。
4. **已验证不足以单独解决的尝试**：
   - `roundRollout.maxRound=5`（人类 R4 接管）：145.699 → 145.817（+0.118 VP）；
   - `roundRollout.maxRound=6`（人类 R4 接管）：145.699 → 146.205（+0.506 ± 0.646 VP）。
   原因是 `reevaluateWithRoundRollout` 的 `maxLoss=8` 护栏仍以扭曲的单手 `closingValue` 为基准，把 `power-action`/`start-gaia-project` 等铺垫型根候选提前筛掉。
5. **已撤回：`roundRollout.fedPlanMult=1.0`**（用 `federationPlans` 可桥接分量对凸性估值替换单分量线性封顶）：独立 80 局 **−0.469 ± 0.525 VP**（22 胜 27 负）。
6. **已撤回：`roundRollout.boosterPassMult=0.8`**（补上 8 张 Pass 型助推片在剩余 `roundsLeft+1` 轮的 Pass VP）：独立 80 局 **−0.191 ± 0.561 VP**（24 胜 28 负），联邦与 R3 科技微升但总分中性偏负。

生产配置保持不变（独立池 113.815625 VP）。下一步针对 R5（及 R6）在轮末推进开启时解除或同口径化 `maxLoss` 护栏，让铺垫型行动真正进入多手收官推演。
跑批目录：`goal-navl1-05-230101`、`goal-r4-r6-breakdown`、`goal-r5rollout-r4-breakdown`、`goal-r6rollout-r4-breakdown`、`goal-fedplan1-230101`、`goal-boostpass08-230101`。

### 收官护栏放开与 `closingValue` 可观测性检验（生产基线不变）

承接上轮 R4–R6 过程分缺口（−20.06 VP/座），本轮检验三项具体机制：

1. **`maxRound=6, closingMaxLoss=100`（人类 R4 接管，未采纳）**：新增 `roundRollout.closingMaxLoss`（默认 8），在 R5–R6 放开基于单手 `closingValue` 的损失护栏。
   78 桌真人 R4 接管净终分 145.699 → 145.974（**+0.276 ± 0.513 VP**，38 胜 38 负）。R5 公共行动格仅从 47 升至 66、建矿从 334 升至 355。
   原因是 `rootCap=4` 仍按静态分取根，R5/R6 静态前 4 名被“拿片+升轨”的升级占满，`power-action`（静态约 −2~−7）与部分建矿根本不在根候选中；
   上轮 `diverseRoots` 只在 R1–R4 测过，尚未与收官放开组合。
2. **`closingValue` 补结 `gaiaProjectsInProgress`（0 差异，已撤回）**：在 R5→R6 投影中把进行中盖亚计划转为盖亚星后，独立 80 局自对弈 **320 座零差异**。
   定向测试进一步确认：`endgameValue` 只评估现有建筑联邦报价、科研与船格，**不模拟在空星球上新建矿**，因此未殖民盖亚机星球是否已转化在 `closingValue` 中完全不可观测。
   为保持代码精简，已精确撤回该不可观测改动与测试。
3. **真人 R4 局面的 R4 改选统计**（`goal-r4-switches.ts`，3,456 次主决策复核）：`build-mine` 被 rollout 改选仅 20 次；
   而 `pass -> 发展行动` 高达 208 次（特殊能力 84、船上 40、公共格 25、科研 22、盖亚 15）。R4 建矿少（391 vs 702）主要源于单步前瞻在 1,165 个有合法矿回合中偏好升级/船上/科研，以及约 9 手/桌无合法矿。

下一步候选：在 R5–R6 组合 `maxRound=6 + closingMaxLoss 放宽 + diverseRoots=true`，让 `power-action`/`build-mine` 获得根候选席位，
由真实多手 rollout 兑现「拿豆/换矿 → 补建 1 矿 → 当轮组联邦」的即时 token VP（`endgameValue` 静态报价无法看到的跨手组合）。
跑批目录：`goal-r6open-r4-breakdown`、`goal-gaiafix-230101`。

### 收官三开关组合消融：`maxRound=6 + closingMaxLoss=100 + diverseRoots=true`（未采纳）

在独立 80 局（`230101–230180`）检验让 R5–R6 的 `power-action`/`build-mine` 进入轮末推进根候选的组合方案：
- 均分 113.815625 → 113.884375（**+0.069 ± 0.777 VP**，37 胜 40 负）；
- 终局矿数 5.68 → 5.96，但普通联邦 1.728 → 1.678、R3 科技片 2.275 → 2.234、高级片 0.634 → 0.597 均回落；
- 单局耗时从约 4.6s 升至 **9.23s**（翻倍）。

`rolloutFrom` 内部仍用中盘 `scoreAction` 预筛分支，与 R6 `cashOutVp + 0.7×研究预算` 的叶口径混用并未产生净收益，且计算成本翻倍。
不采纳，生产保持 `maxRound=4, closingMaxLoss=8, diverseRoots=false`（与 `mineAssetMult=0.5` 基线逐字节一致）。
跑批目录：`goal-r6div-230101`。

### 轮末推进超参消融：`margin=0.5` 与 `depth=3`（均未采纳）

先核对真人 R1 结束时的推进片分布：78 桌 312 座在 14 张推进片上分布均匀（每片 8–31 次），无单一主导片，不做全局选片加权。
随后在当前生产基线（`margin=2, depth=2, branch=3`）上对两个从未消融的轮末推进参数做单变量配对：

1. **`margin=0.5`（改选门槛由 2.0 降至 0.5，未采纳）**：独立池 307/320 座决策改变，均分 +1.075 ± 0.905（41 胜 37 负，R3 科技 +0.10）；
   但固定池仅 +0.006 ± 0.821（43 胜 36 负），全新池转为 **−0.369 ± 0.910**（38 胜 40 负）。三池 240 桌合计 +0.237 ± 0.507 VP，方向不一致，不采纳。
2. **`depth=3`（根行动后续 3 手，未采纳）**：独立 80 局 113.816 → 113.778（**−0.038 ± 1.110 VP**，36 胜 41 负），
   单局耗时由约 4.6s 升至 **7.16s**（+55%）。加深同轮假想手数不仅增加算力开销，还因冻结对手下的过多连续行动引入噪声。

验证当前 `margin=2, depth=2, branch=3` 已是该估值口径下的稳健局部最优；生产代码零改动。
跑批目录：`goal-margin05-230101`、`goal-margin05-fixed-{7001,9001,11001,12001}`、`goal-margin05-360101`、`goal-depth3-230101`。

### 正式采纳：取消收官估值中确定后续收益的七折折损（`leaf.endgameFutureMult=1`）

审计联邦计价时确认：`createFederationQuote` 只对地图上**现有建筑**已够门槛的联邦报价（形状静态权重属已证伪路线，不再调整）。
而 `endgameValue` 对“当前一手之后、下一手即可执行的联邦 / 研究 / 船格”统一硬编码乘 **0.7**（此前从未消融）。
在 R5–R6，补建 1 矿或升 1 站使已有建筑达到 7 电力后，下一手组联邦是对手无法破坏的确定收益，打七折会平白低估 2.5–3.5 VP，
导致 AI 在收官阶段放弃临门一脚、囤积资源折现。

将 0.7 提取为 `leaf.endgameFutureMult`（`BASE_CFG` 默认 0.7；`endgameValue`/`closingValue` 增加向后兼容的可选参数 `futureMult`，
`lookahead.ts`/`payment.ts`/`round-rollout.ts` 从 `ctx.cfg.leaf.endgameFutureMult` 传入），并检验设为 **1.0**：

| 种子池 | 桌数 | 基线 VP (0.7) | 候选 VP (1.0) | 配对 ΔVP（桌级 SE） | 桌胜负（不含平局） | 普通联邦 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 独立池 230101–230180 | 80 | 113.815625 | **114.406250** | +0.5906 ± 0.402 | 42 胜 35 负 | 1.728 → 1.803 |
| 固定池 7001/9001/11001/12001 | 80 | 115.556250 | **115.731250** | +0.1750 ± 0.454 | 42 胜 35 负 | 1.709 → 1.725 |
| 全新池 360101–360180 | 80 | 114.353125 | **115.118750** | +0.7656 ± 0.494 | 37 胜 37 负 | 1.678 → 1.731 |

三池 240 桌全部正向，合计 **+0.510 ± 0.261 VP/座**（121 胜 107 负），普通联邦（+0.075 / +0.016 / +0.053）与登船数在三池全部上升，耗时不变。
相对本 goal 起点独立池（105.91875）累计提升 **+8.49 VP**。

**回归测试更新**：
1. `endgame.test.ts` 新增「收官估值中下一手可兑现联邦的折算系数」：7 座连通矿（0 卫星）验证 `futureMult=0 / 0.7 / 1` 精确线性关系及生产配置为 1。
2. 修正既有测试「伊维茨末轮缺一颗卫星时，先用魔力补足 QIC」：旧 0.7 下 AI 因放站后成联被打七折，浪费 4 点 III 区魔力先换 QIC；
   1.0 下 AI 先用伊维茨每轮免费空间站（`ivits-sp`）顶替 1 颗卫星，再用已有 1 QIC 成联，同枚标记下保留 4 点魔力，终局结算分严格更高。
   测试已更新为断言该更优路线并与同标记旧路线比大小。

全仓 typecheck、66 文件 1,024 项测试与 `git diff --check` 通过。
跑批目录：`goal-egfuture10-230101`、`goal-egfuture10-fixed-{7001,9001,11001,12001}`、`goal-egfuture10-360101`。

### 当前生产版人类 R4 接管复测与前期兑换桥边界确认

1. **前期兑换桥边界确认**：引擎中 `pw3-o`（3 魔力换 1 矿）、`pw4-k`（4 魔力换 1 知识）、`q-o`（QIC 换矿）均为通用免费兑换，
   R1–R4 因负分免费兑换剪枝且 `endgamePurchase` 仅 R5 起启用，AI 不会为建矿/科研主动做此类兑换。
   复核实验日志第 314–339 行：`lookahead.resourceBridge` 的宽桥接、仅建设、仅学院、仅高级片、仅联邦、仅族 PI 兑换等全部变体均已实测负收益并封板
   （前期烧魔力会破坏充能循环与公共格节奏），**不再重开任何同类兑换桥**。
2. **当前生产版（`endgameFutureMult=1`，自对弈独立池 114.406 VP）78 桌真人 R4 接管复测**：

   | 指标（VP/座） | 真人 | 上版 AI (0.7) | 当前 AI (1.0) |
   | --- | ---: | ---: | ---: |
   | 终局净 VP | 166.833 | 145.699 | **145.253** |
   | R4–R6 轮中过程 VP | 92.404 | 72.346 | 71.631 |
   | 研究轨终局 VP | 35.494 | 31.038 | 31.654 |
   | 终局资源折分 | 1.452 | 4.849 | 4.503 |
   | 普通联邦总数 | 3.724 | 2.503 | 2.490 |
   | 登船数 | 2.346 (R4初) | 2.596 | 2.692 |

   `1.0` 相对 `0.7` 在人类 R4 接管上为 −0.446 ± 0.535 VP（29 胜 47 负），而在 240 桌自对弈中为 +0.510 ± 0.261 VP 且三池联邦全升。
   按项目约定以独立自对弈跑批为准（同桌接管非独立 benchmark），保留 `1.0`。
   机制观察：真人 R4 局面人均已有 2.35 艘船，飞船 VP 格是**全场每轮仅 1 次的争抢格**；`endgameFutureMult=1` 将“对手无法破坏的自有建筑联邦”
   与“对手可能抢先的飞船 VP 格”统一取消折扣后，R6 `explore-ship` 从 14 次增至 31 次（为下一次船格付 5 VP 登船费，存在被抢先风险）。
   下一步可检验将自有联邦（不受争抢）与船格/科研（受争抢）的收官折算系数拆分。
跑批目录：`goal-egf10-r4-breakdown`。

### 收官折算拆分负实验：`endgameFedFutureMult=1.0 + endgameFutureMult=0.85`（已撤回）

为检验“自有建筑联邦无争抢、船格/科研有争抢”的假设，临时实现 `leaf.endgameFedFutureMult`（自有联邦 1.0，船格/科研降为 0.85），
在独立 80 局与当前生产版（统一 `endgameFutureMult=1.0`，114.40625 VP）严格配对：
- 均分 114.40625 → 113.990625（**−0.4156 ± 0.3857 VP**，35 胜 41 负）；
- 普通联邦 1.803 → 1.722，登船数 1.897 → 1.784。

说明 `endgameFutureMult=1.0` 的主要收益来自**科研里程碑与飞船计分格在收官阶段的足额兑现**，而非仅联邦；
在人类 R4 接管上的小幅回落属于局面分布差异，不构成对自对弈三池正向结果的推翻。
拆分参数已完整精确撤回，`endgame.test.ts`（62 项）与 `round-rollout.test.ts`（4 项）及 typecheck、`git diff --check` 通过。
跑批目录：`goal-fedsplit085-230101`。

### `roundRollout.branch=4` 消融、R4 殖民复测与扩张惩罚边界确认

1. **未采纳：`roundRollout.branch=4`**：内部预筛分支由 3 增至 4，独立 80 局 114.406 → 114.459（**+0.053 ± 0.864 VP**，38 胜 33 负），
   普通联邦 1.803 → 1.709，单局耗时 +15%。无净收益，保持 `branch=3`。至此轮末推进全部超参（minRound/maxRound/rootCap/diverseRoots/depth/branch/margin/shipMult/mineAssetMult）完成消融。
2. **当前生产版 R4 轮首复测**（16 局 64 座）：VP 16.61、TS 0.59、实验室 1.25、登船 1.50、高级片 0.06 均较此前改善，
   但矿数仍仅 **2.42**（真人 4.86），信用 15.50、知识 7.03。AI 将大量建矿推迟至 R4–R6（终局矿 5.70），前期扩张节奏仍慢于人类。
3. **扩张前升级惩罚边界确认**：`scoreUpgrade` 的 `beforeExpansionPenalty` 当前为 0。实验日志第 795–798 行显示该惩罚曾使联邦增加但 R3 科技暴跌（−26/−36）、
   VP 大幅下降，已封板；`firstTsCatchUp`、`locationRoomMult` 亦为负结果。不再重开任何固定“先建矿后升级”日程或惩罚权重。

下一步转向**按种族拆解人机分差**：对比 78 桌真人（312 座）各族净终分与当前 AI 自对弈（240 桌 960 座）各族均分，定位拖累整体均分的特定种族机制缺口。
跑批目录：`goal-branch4-230101`。

### 18 族三方得分与发展画像对账（真人 vs AI 自对弈 vs AI 接管真人 R4）

汇总 78 桌真人（312 座，净终分扣除竞价）、当前生产 AI 240 桌自对弈（960 座）及当前 AI 接管 78 桌真人 R4 局面（312 座）：

| 种族 | AI 自对弈 VP（座数） | AI 联邦 / 高级 / 船 / 矿 | AI 接管 R4 VP | 真人 VP（座数） | 真人联邦 / 高级 / 船 / 矿 | 真人 − AI VP |
| --- | ---: | --- | ---: | ---: | --- | ---: |
| ambas | 124.05 (61) | 1.92 / 0.61 / 2.79 / 7.34 | 140.44 | 175.12 (25) | 4.60 / 1.32 / 2.88 / 7.32 | 51.1 |
| baltaks | 112.94 (50) | 1.58 / 0.36 / 0.98 / 5.72 | 129.67 | 150.00 (15) | 3.27 / 1.07 / 2.67 / 6.93 | 37.1 |
| bescods | 125.53 (45) | 2.36 / 0.84 / 2.11 / 6.44 | 139.20 | 170.40 (25) | 4.24 / 1.32 / 2.72 / 6.40 | 44.9 |
| darkanians | 102.39 (49) | 1.57 / 0.24 / 2.29 / 5.80 | 119.17 | 125.17 (6) | 3.67 / 0.50 / 2.67 / 6.17 | 22.8 |
| firaks | 119.38 (56) | 1.46 / 0.57 / 1.98 / 5.88 | 145.25 | 186.80 (20) | 3.25 / 1.45 / 2.70 / 6.70 | 67.4 |
| geodens | 116.59 (56) | 1.66 / 0.59 / 1.84 / 6.61 | **156.30** | 172.56 (27) | 3.74 / 1.07 / 2.81 / 7.30 | 56.0 |
| gleens | 120.47 (51) | 1.73 / 0.75 / 2.86 / 7.08 | 148.68 | 174.11 (19) | 3.32 / 1.21 / 2.68 / 7.68 | 53.6 |
| hadsch-hallas | 114.10 (51) | 1.65 / 0.65 / 1.80 / 5.29 | **151.28** | 170.03 (29) | 3.90 / 1.31 / 2.83 / 6.79 | 55.9 |
| itars | 112.60 (60) | 1.65 / 0.72 / 1.53 / 5.37 | 123.56 | 139.00 (9) | 2.67 / 0.67 / 2.56 / 6.67 | 26.4 |
| ivits | 119.19 (43) | 2.70 / 0.84 / 1.77 / 5.44 | 148.83 | 167.56 (18) | 4.39 / 1.28 / 2.56 / 6.00 | 48.4 |
| lantids | 114.66 (59) | 1.86 / 0.88 / 1.93 / 7.83 | 148.91 | 170.64 (11) | 3.64 / 1.64 / 2.55 / 7.73 | 56.0 |
| moweyds | 110.92 (48) | 1.75 / 0.71 / 1.63 / 4.65 | **150.73** | 158.36 (11) | 4.64 / 1.55 / 2.64 / 6.64 | 47.4 |
| nevlas | 103.30 (53) | 1.34 / **0.19** / **1.13** / 5.15 | 131.40 | 159.60 (20) | 3.40 / 1.25 / 2.80 / 7.30 | 56.3 |
| space-giants | 121.28 (50) | 1.86 / 0.58 / 2.20 / 5.74 | 140.53 | 159.73 (15) | 2.93 / 1.20 / 2.73 / 6.93 | 38.4 |
| taklons | 102.04 (56) | 1.50 / 0.48 / 1.48 / 4.91 | 139.33 | 168.00 (18) | 3.11 / 1.11 / 2.72 / 7.06 | 66.0 |
| terrans | 112.67 (48) | 1.71 / 0.71 / 1.60 / 5.38 | 144.12 | 151.47 (17) | 3.18 / 1.24 / 2.59 / 7.53 | 38.8 |
| tinkeroids | 113.90 (59) | 1.63 / 0.46 / 1.61 / 4.42 | 135.25 | 165.00 (4) | 3.25 / 1.75 / 2.75 / 7.25 | 51.1 |
| xenos | 124.22 (65) | 1.88 / 0.72 / 2.09 / 4.97 | **159.48** | 175.91 (23) | 4.30 / 1.83 / 2.87 / 6.91 | 51.7 |

核心结论：
1. **差距是系统性的而非单族规则 bug**：全部 18 族在 R4 接管上均落后真人约 16–22 VP（Moweyds 仅 −7.6、Geodens −16.3、Hadsch −18.8、Xenos −16.4），
   说明收官模型对各族通用机制有效，主要短板在 R4–R6 过程分（联邦、船格、轮次计分）。
2. **前期弱、收官正常的族**：Geodens、Hadsch-Hallas、Moweyds、Xenos 在真人 R4 局面上能打到 150–159 VP，但自对弈仅 111–124 VP，且终局矿数少 1–2 座，瓶颈在 R1–R3 扩张节奏。
3. **Nevlas 历史边界**：AI Nevlas 高级片（0.19）与登船（1.13）为全族最低，但实验日志已证伪早 PI 门控、PI 权重、`nevlasPiMainActionMult`、
   人类首轮示范迁移（`nevlas-donor`）、补费购买（`nevlas-funded-purchase`）与双倍换钱等全部定向路线，不重复开启。

### 人机整局 VP 来源全量对账（双方均 100% 对平）

从 78 桌真人 BGA 日志（`notifyScore` / `notifyGainResource.prefix` / `notifyPass.args.vp` / `notifyGeneric` 登船扣费）
与当前生产 AI 20 局自对弈（`230101–230120`，工具 `goal-vp-ledger-ai.ts`，逐步 `applyAction` 前后 VP 差分）建立同口径 VP 账本：

| VP 来源（VP/座） | 真人 (n=312) | 当前 AI (n=80) | AI − 真人 |
| --- | ---: | ---: | ---: |
| 起始 VP | 10.00 | 10.00 | 0 |
| **联邦标记 VP** | **32.31** | **14.86** | **−17.45** |
| **Pass 得分（助推片 + 高级片）** | **24.19** | **13.61** | **−10.58** |
| **研究轨终局 VP** | **35.47** | **28.25** | **−7.22** |
| 两张终局计分片 | 17.98 | 17.93 | −0.05 |
| 终局资源折分 | 2.56 | 4.89 | +2.33 |
| 被动充能扣分（leech 成本） | −13.22 | −6.14 | +7.08（真人蹭能量约为 AI 两倍） |
| 探索飞船扣分 | −11.43 | −8.38 | +3.05 |
| 选族竞价 | −1.09 | 0.00 | +1.09 |
| 其余行动 VP（轮次计分、船格 VP、科技触发、一次性 VP、族奖励） | 41.28 | 37.40 | −3.88 |
| **合计（与终局总分完全对平）** | **167.93** | **113.92** | **−54.01** |

关键判读与排除项：
1. **AI 并非蹭能花分过多**：BGA `notifyScore loses` 全部来自 `notifyChargePower`（登船 −5 VP 走 `notifyGeneric.payStr`）。
   真人每座付 13.22 VP 蹭能（换取约 25–30 点魔力），AI 仅付 6.14 VP——AI 建筑更稀疏、贴近对手的蹭能位置更少。
2. **Pass 分缺口不是 `boosterValue` 漏乘轮数**：`boosterValue` 收入乘 `roundsLeft`、Pass VP 不乘是有意设计（每轮 Pass 退回重选，旧片 Pass 分在 `scorePass` 当场结算，
   新片只估下一次 Pass；历史将收入持有期缩为 1 次实测 −102 VP 已撤回）。在 `roundHorizonValue` 中给助推片补剩余轮次 Pass 分（`boosterPassMult=0.8`）也已实测中性偏负。
   真人 Pass 分高（24.19 vs 13.61）源于更多实验室/贸易站/星球类型与更多 Pass 型高级片。
3. **所有主要分项缺口同源**：联邦（−17.45）、Pass（−10.58）、研究里程碑（−7.22）、蹭能与轮次/船格过程分均指向**前中期版图体量不足（R4 初矿 2.42 vs 4.86、总电力 8.97 vs 13.15）**。

下一步检查**开局起始矿选址与初始推进片评估**（`place-initial-mine` / setup 估价）：起始两矿是否最大化了 R1–R2 在射程 1 内的低成本建矿点与成簇潜力。

### 开局起始矿选址边界复核与轮末推进 Pass 选片口径缺口

审计 `scorePlaceInitialMine` 与 `cfg.setup`：生产仅启用 `fleetRangeCost=true` 与 `xenosThirdMineMinDistance=4`，
`futureMineMult`、`regionCluster`、`shipAccess`、`setupPairFollowUp` 均为 0。
复核实验日志第 958–975、2305–2314、2624 行：
- `setup.futureMineMult` 全图最佳后续建矿版与**仅取落点两格内局部版（0.25）**均已实测退化（局部版 11001–11004 VP −2.0、R3 科技 −0.44），封板；
- `setupPairFollowUp=1`（−2.06 VP）、`shipAccess=1`、`regionCluster` 亦均为负结果。不再重开任何静态开局选址权重。

**新发现的内部口径不一致（未改静态权重）**：
`round-rollout.ts` 的 `finishRound` 在模拟轮末 Pass 时，直接取 `scoredActions(ctx, passActions)[0]`（基于 `scorePass`/`boosterValue` 的新旧片差值公式）来选推进片，
随后才用 `roundHorizonValue` 评估下一轮局面。这使得 Pass 分支的估值并非按 `roundHorizonValue` 口径下的最优推进片计算，
在比较“再建设一手后 Pass”与“立即 Pass”时可能错配推进片收益。下一步将 `finishRound` 的选片改为在 `roundHorizonValue` 下取最大值，保持推演叶口径完全自洽。

### 轮末推进选片口径统一与推演内烧豆消融（均未采纳并撤回）

在当前生产基线（独立池 114.40625 VP）上检验两处推演细节：
1. **`passTopK=0`（`finishRound` 对全部推进片按 `roundHorizonValue` 重排选片）**：独立 80 局 114.40625 → 114.39375（**−0.0125 ± 0.292 VP**，9 胜 8 负，
   80 桌仅 17 桌有差异），耗时 +25%。`scorePass` 的选片与轮首估值几乎总一致，已撤回该开关。
2. **`allowBurn=true`（`rolloutFrom` 纳入免费 `burn` 后新解锁的前 2 个主行动）**：独立 80 局 114.40625 → 114.325（**−0.0813 ± 0.606 VP**，23 胜 28 负，
   普通联邦 1.803 → 1.734），耗时 +18%。额外烧豆分支未带来净收益，已精确撤回。

生产配置保持不变；typecheck、`round-rollout.test.ts`（4 项）与 `git diff --check` 通过。
下一项检验：VP 账本显示真人蹭能支出为 AI 两倍（−13.22 vs −6.14 VP，反映真人更积极贴近对手建筑获取魔力），而 `roundHorizonValue` 尚未计入 `position.ts` 中的蹭能位置价值 `leechPotential`。
跑批目录：`goal-passtop0-230101`、`goal-allowburn-230101`。

### `roundRollout.leechMult=1.0` 消融与 R5–R6 后续链提前返回缺口

1. **未采纳并已撤回：`roundRollout.leechMult=1.0`**（在轮首估值中按原权重补入 `position.ts` 的 `leechPotential`）：
   独立 80 局 114.406 → 114.538（**+0.131 ± 0.479 VP**，21 胜 26 负，普通联邦 1.803 → 1.747），属中性噪声，已精确撤回。
2. **公共行动格拆解与勘误**：真人 R4/R5/R6 的 `actionId=8`（77/160/244 次）实为 **AC2（QIC 学院）个人每轮 +1 QIC 行动**（AI 计入 `special-action`，使用正常），
   并非公共格；扣除后真人在 R5/R6 使用公共魔力格仍约 **306 / 236 次**（`power3` 买矿 75/73、`power4` 买钱 71/64、`power5` 买知 42/46、`power7` 买豆 61/53），远高于 AI 的 **47 / 54 次**。
3. **新定位的结构性缺口（`lookahead.ts:612–630`）**：
   `chooseWithLookahead` 在 `round >= endgameFromRound(5)` 且 `endgameActionWeight !== null` 时，在循环结束后**提前 `return best`**，
   完全绕过了主循环中的全部真实两段后续链——包括已开启的 `bestResourceUpgradeFollowUp`（`resourceUpgradeMult=1`）与 `bestShipGainTechFollowUp`（`shipGainFollowUpMult=1`）。
   因此进入 R5 后，AI 看不到「先用 `power3`/`power4`/`ship-2c1q` 拿矿或钱 → 下一手完成新解锁的实验室/贸易站升级（拿片+升轨+成簇）→ 再进 R6」的完整收益，
   只能把资源格按余料折现估价。下一步将在 R5 收官分支中接入真实的「资源行动 → 新解锁建设」两段结算（以 `closingValue` 计终态）。
跑批目录：`goal-leech1-230101`。

### 正式采纳：收官分支接入资源→新建设真实两段结算（`closingResourceChainMult=1`）

承接上轮发现：`chooseWithLookahead` 在 R5–R6 收官分支循环结束后直接 `return best`，绕过了主循环中的全部两段后续链，
导致 AI 在 R5/R6 看不到「先用 `power-action` 资源格或 `ship-2c1q` 拿矿/钱 → 下一手完成新解锁的建矿/升级」的收益（真人在 R5/R6 公共魔力格使用约 306/236 次，AI 仅 47/54 次）。

新增 `lookahead.closingResourceChainMult`（`BASE_CFG` 默认 0）与 `bestClosingResourceBuildFollowUp`（`resource-chain.ts`）：
- 仅 R5–R6、仅资源型行动（`power-action` gain / `ship-action` gain）触发；
- 只枚举行动前不合法、行动后**新解锁**的 `build-mine` / `upgrade`（预筛前 4），不重复计已合法建设；
- 拿板 pending 按 `closingValue + closingWeight × 静态分` 选片（预筛前 3），蹭能 pending 结清；
- 两手终态统一用 **`closingValue`** 计价（不混用中盘 `evaluateState`），并与原单手收官值取 `max`，严格更高才替换。

**240 桌严格配对**（对比 `endgameFutureMult=1` 生产基线）：

| 种子池 | 桌数 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负（不含平局） | 普通联邦 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 独立池 230101–230180 | 80 | 114.40625 | **114.553125** | +0.1469 ± 0.305 | 29 胜 26 负 | 1.803 → 1.784 |
| 固定池 7001/9001/11001/12001 | 80 | 115.73125 | **116.090625** | +0.3594 ± 0.268 | 27 胜 16 负 | 1.725 → 1.741 |
| 全新池 360101–360180 | 80 | 115.11875 | **115.403125** | +0.2844 ± 0.266 | 32 胜 17 负 | 1.731 → 1.722 |

三池全部正向且方差小，合计 **+0.264 ± 0.162 VP/座**（**88 胜 59 负**），单局耗时仅微增约 3%。
相对本 goal 起点独立池（105.91875）累计提升 **+8.63 VP**。

正式采纳 `EVAL_OVERRIDES.lookahead.closingResourceChainMult = 1`。
回归测试：`endgame.test.ts`「收官分支中资源行动后的真实新建设」（R5 缺 2 矿升 TS，覆盖默认关闭、新解锁、`max(单手, 两段)` 契约、R4 不触发、已合法不重复计值）。
全仓 typecheck、66 文件 1,025 项测试与 `git diff --check` 通过。
跑批目录：`goal-closeres1-230101`、`goal-closeres1-fixed-{7001,9001,11001,12001}`、`goal-closeres1-360101`。

### R1–R3 人机 QIC 收支账本复核与成套开局规划假设

先确认盖亚窄链边界：`ship-instant-gaia` 静态转化接同格 `scoreBuildMine` 已在日志第 1180–1183 行实测撤回，不再重开。
随后运行 `reference/harness/qic-ledger-report.py`，复核 78 桌真人 vs 当时对齐 AI 在 R1–R3 的 QIC 逐笔收支（312 座合计）：

| QIC 来源 / 去向 | 真人 | 对齐 AI | 差值（真人 − AI） |
| --- | ---: | ---: | ---: |
| `ship-tech`（叛乱号 3Q 购片） | −567 | −54 | **−513** |
| `research-int`（人工智能轨一次性 QIC） | +304 | +3 | **+301** |
| `tech-tile`（科技片一次性 QIC，如 `tech1`） | +122 | +20 | **+102** |
| `free-exchange`（`pw4-q` 4 魔力换 1 QIC 净额） | −21 | −21（流入 103 vs 2） | 流入 **+101** |
| `ship-exchange`（叛乱号 2 知换 2 钱 1 QIC） | +165 | +93 | +72 |
| `exploration`（登船补程 QIC） | −144 | −214 | +70 |
| `mine`（建矿补程 QIC） | −489 | −618 | +129（AI 射程短、补程更贵） |

结合日志第 4996–5055 行：Astra 对 `int` 轨升轨、`tech1` 选片、`pw4-q` 兑换桥**逐项单独干预均未能稳定提升自对弈终分**。
这说明 R1–R3 的缺口是**「早登叛乱号/暮光号 → 多渠道汇聚 QIC → 3Q 刷片升轨 → 反哺建设成联」的成套开局规划**，
任何单点强制都会挤压其他资源。下一轮审计当前生产的开局规划模块 `packages/llm/src/heuristic2/opening-plan.ts`，检查其目标函数是否仍停留在基础游戏节奏、未计入 LF 飞船与 QIC 链路。

### `opening-plan.ts` 审计与轮末推进时代关闭开局计划消融（保留开启）

审计 `packages/llm/src/heuristic2/opening-plan.ts`：现有三计划（`academy-engine` 基底 3.1、`planetary-institute-engine` 2.8、`mine-spread` 2.7）
不含 LF 飞船/QIC 计划；`academy-engine` 在无实验室时按学院价（6矿6钱）计算支付能力，R1 起始库存刚好满额，天然偏高。
但实验日志已证伪：提高 `mine-spread` 基底至 3.1（−4.125 VP）、计划延至 R3（+0.50 VP 未采纳）、扫切换阈值等均无收益，
且新增固定 LF 登船日程触碰已证伪的“固定日程/门控”红线。

**新消融（轮末推进时代重测 `openingPlan: false`）**：Astra 当年在 11001–11004 测得关闭计划 −1.625 VP；当时尚无 `roundRollout`，
理论上轮末推进已提供多手视野，且计划加成会扭曲 R1–R2 的根候选选择。在当前生产基线（`closingResourceChainMult=1`）上以独立 80 局重测：
- 关闭计划均分 114.553125 → **113.418750**（**−1.1344 ± 0.991 VP**，28 胜 46 负）；
- 关闭计划后终局矿数（5.74 → 5.87）与登船数（1.88 → 1.93）虽上升，但普通联邦（1.784 → 1.722）与总分均下降。

结论：即便有轮末推进，`openingPlan` 仍贡献约 +1.13 VP，与轮末推进互补；**继续保留 `openingPlan: true`**，生产代码零改动。
同时再次验证“单纯追求更多矿/船会牺牲科技片与升轨节奏、反而掉分”。
跑批目录：`goal-noplan-230101`。

### R5 预估 R6 推进片精确化消融：`closingBoosterExact=true`（负结果，已撤回）

检验将 R5 `closingValue` 中的 `projectedBooster`（近似公式：`Pass分 + (钱 + 2矿 + 3Q + 2知 + 0.5充)/3`）
替换为“对池中每张推进片真实结算 R6 收入并直接取 `endgameValue` 最大值”：
- 独立 80 局自对弈 114.553125 → **114.256250**（**−0.2969 ± 0.290 VP**，13 胜 19 负），耗时微增约 5%。
- 原因：`endgameValue` 不模拟 R6 建矿，仅按余料 1/3 折分 + 科研/现有建筑联邦/船格计价；直接最大化 `endgameValue` 会偏向即时 Pass VP 片、
  低估 R6 建设所需的矿/QIC/知识收入片。原 `projectedBooster` 给矿/QIC/知识更高权重，恰好补偿了该模型盲区。

已完整精确撤回该开关，恢复原 `projectedBooster` 逻辑；typecheck、`endgame.test.ts`（63 项）与 `git diff --check` 通过。
跑批目录：`goal-exactbooster-230101`。

### R5 投影 R6 启用完整研究预算消融：`r5FullResearchBudget=true`（未采纳，已撤回）

检验在 R5 `closingValue` 投影到 R6 时也走 `remainingResearchValue` 完整多轨研究预算分支（原为 `root.round === 6` 才启用）：
- 独立 80 局 114.553125 → 114.450（**−0.1031 ± 0.592 VP**，41 胜 38 负），普通联邦 1.784 → 1.734，耗时 +10%。
- 结果中性偏负，无净收益；已完整精确撤回该开关，恢复 `root.round === 6` 原口径。
- typecheck、`endgame.test.ts`（63 项）与 `git diff --check` 通过。生产基线维持独立池 114.553125 / 固定池 116.090625 VP。

下一切片检验**跨轮推演（cross-round ply）**：当前 `round-rollout.ts` 只模拟当轮内己方行动，Pass 后立即以静态 `roundHorizonValue` 收尾，
从未模拟下一轮的真实行动（如 R4 启动盖亚 → R5 建盖亚矿、R3 蓄力换片 → R4 建实验室拿高级片等跨轮组合均被截断）。
跑批目录：`goal-r5budget-230101`。

### 跨轮推演消融：`roundRollout.crossRoundPly=1`（负结果，已撤回）

检验在 `finishRound` 完成轮末 Pass、下轮收入与盖亚转化后，在下一轮额外模拟 1 手己方非 Pass 主行动（预筛前 3，与轮首静态估值取 max）：
- 独立 80 局 114.553125 → **114.093750**（**−0.4594 ± 0.375 VP**，18 胜 18 负），耗时 +15%。
- 分析：在**冻结对手**的前提下增加推演手数会放大乐观偏差——AI 假设把资源留到下一轮后，争抢中的船格、公共格、L5 轨顶与科技片仍会保留，
  从而低估当轮抢占节奏的价值。继续加深冻结对手模型已触及天花板。

已完整精确撤回 `crossRoundPly` / `crossRoundBranch`；typecheck、`round-rollout.test.ts`（4 项）与 `git diff --check` 通过。
下一步检验**低开销对手贪心交错**：在己方两步推演之间，让每个未 Pass 对手各执行 1 手静态 Top-1 主行动（不对对手分支展开），
使共享船格、公共格、科技片、L5 与蹭能在推演中真实结算，检验能否打破冻结对手假设的偏差。
跑批目录：`goal-crossr1-230101`。

### 对手贪心交错推演消融：`roundRollout.opponentInterleave=true`（负结果，已撤回）

在己方两步推演之间让每个未 Pass 对手执行 1 手静态 Top-1 主行动（不展开对手分支，结清其 pending 与己方蹭能响应）：
- 独立池前 40 局（`230101–230140`）：基线 115.35625 → **114.875**（**−0.4813 ± 1.391 VP**，17 胜 23 负），R3 科技片 2.28 → 2.21；
- 单局耗时从约 4.8s 升至 **14.61s（约 3 倍）**。

与历史 `selfSearch.opponentMode=guided` 结论一致：确定性贪心对手模拟会扭曲已校准的绝对局面估值（终局位次、共享槽位假设），
且算力开销成倍增加，不再沿该方向增加预算。已完整精确撤回该开关；typecheck、`round-rollout.test.ts`（4 项）与 `git diff --check` 通过。

下一切片转向 **LF 新族前期专属机制审计**：18 族对账显示 Moweyds（终局矿 4.65）与 Tinkeroids（4.42）矿数为全族最低，
而 Moweyds 接手真人 R4 局面仅落后真人 7.6 VP，提示其前期专属机制（Power Ring / Tinkering 片 / 三步改造面板）在自对弈中可能未被充分利用。
跑批目录：`goal-oppinter-230101`。

### LF 新族机制审计与轮首估值 `stockMult` / `incomeMult` 双向消融（保持默认）

1. **LF 新族与终局资源折算审计**：
   - Moweyds Power Ring 在引擎 `buildingPowerValue` 中为 **+2 电力**（联邦与蹭能共用），`score.ts` 的 `powerRingValue` 传入 `extraPv=2`，口径一致；
     早 PI、强制放环、环解锁联邦优先等定向路线已在日志第 4157–4165 行证伪。
   - Tinkeroids 选片顺序、固定权重与 `charge.tinkeringPhaseMult` 已在第 1085–1090、1942–1947 行证伪。
   - 引擎 `finalResourceVp` 已精确处理 II 区烧豆、III 区转钱（含 15 钱上限）、QIC 折矿，无收官规则漏洞。
2. **轮首估值 `roundRollout.stockMult` / `incomeMult` 消融**（独立 80 局，对照生产默认 `stockMult=0.6, incomeMult=0.85` = 114.553125 VP）：

   | 候选参数 | 均分 VP | 配对 ΔVP（桌级 SE） | 桌胜负（不含平局） | 结论 |
   | --- | ---: | ---: | ---: | --- |
   | `stockMult=0.45` | 113.722 | −0.831 ± 0.762 | 37 胜 39 负 | 花库存过于随意，联邦降至 1.697 |
   | `stockMult=0.75` | 113.584 | −0.969 ± 0.706 | 27 胜 44 负 | 过度囤积库存，错失发展 |
   | `incomeMult=1.0` | 113.531 | −1.022 ± 0.726 | 20 胜 27 负 | 未来收入满额高估，挤压即时 VP 与节奏 |

   三个偏移方向均显著掉分（约 −0.8 ~ −1.0 VP），验证 **`stockMult=0.6, incomeMult=0.85` 已是稳健最优峰顶**，不再扫描这两个参数。
   生产代码零改动，`git diff --check` 通过。
跑批目录：`goal-stock045-230101`、`goal-stock075-230101`、`goal-horizinc10-230101`。

### 全新第四池稳定性复验与联邦形状拓扑缓存优化（零行为差异，提速 10%）

1. **全新独立池 `470101–470180`（80 桌）复验**：当前生产版均分 **115.3625 VP / 1.778125 普通联邦**，平均单局 **4.69s**、最慢 **9.12s**；
   与既有三池 240 桌（115.349 VP / 1.749 联邦）高度一致。四池共 **320 桌（1,280 座）总均值 115.352 VP**。
2. **慢尾局 `seed 230112`（49.1s）CPU 采样定位**：
   - 按轮耗时：R1–R4（轮末推进开启）合计仅 **5.1s**；**R5 16.0s + R6 26.4s 占 87%**；
   - 热点：`actions/federation.ts` 占约 78%（`minimizeSatellites`、`minimalIvitsExtensions`、`computeFederationShapes`）。
     该桌为 `tinkeroids/lantids/moweyds/ivits`，Ivits + Lantids 在收官轮形成 11+ 个可扩展分量，触发 2¹¹ 子集枚举与 O(S²) 超集过滤；
   - 直接原因：原 `FEDERATION_SHAPES_CACHE` 为 `WeakMap<GameState>`，R5–R6 `endgamePurchase` 每次免费兑换都会克隆新 `GameState`，
     **地图拓扑未变却 100% 缓存失效**。
3. **正式采纳：联邦形状有界拓扑缓存（`packages/engine/src/actions/federation.ts`）**：
   - 新增 `federationTopologyKey`（头部含 `federationRoutes / ivitsFederationRules / faction / threshold / extending`，
     每格无碰撞编码 `8×pv + 4×入邦 + 2×可放卫星 + 是否空格`；已核实 `satellitePlaceable` 仅依赖地图，与库存/魔力/分数无关）；
   - 保留 `WeakMap<GameState>` 一级缓存，新增 **512 项 LRU 二级缓存**（防常驻服务器内存膨胀），返回仍为独立数组拷贝；`cheapestFederation` 复用同一拓扑键。
   - 效果：`230112` 从 **48.7s → 38.7s**（终分 `[127,117,115,169]` 完全一致）；`230101–230140` 共 **40 局终局 VP 与完整画像 0 差异**，平均单局耗时 **5,420ms → 4,893ms（−10%）**。
   - 回归测试：`federation.test.ts`「拓扑缓存跨免费兑换新状态共享结果，并按地图变更与种族门槛正确隔离」（PI 3电 + AC1 3电 = 6电跨卫星桥接，覆盖免费兑换新状态、数组防污染、Xenos PI 门槛 6 与 Terrans 门槛 7 隔离、补矿达 7 电后拓扑失效）。
   - 全仓 typecheck、66 文件 **1,026 项测试**与 `git diff --check` 通过。
跑批目录：`goal-prod-470101`、`goal-topocache-230101`。

### 逐轮轮次计分（Round Bonus）人机对照与 R5 轮末推进复检假设

从 78 桌真人日志（`Round bonus:` 通知）与当前生产 AI 10 局自对弈（`goal-roundbonus-ai.ts`，未含地形改造步与公共格建矿触发，属下限）统计每座每轮的轮次计分 VP：

| 轮次 | 真人 VP/座 | AI VP/座（下限） | 差值 |
| --- | ---: | ---: | ---: |
| R1 | 3.98 | 3.60 | −0.38 |
| R2 | 3.48 | 1.13 | −2.35 |
| R3 | 4.69 | 1.18 | −3.51 |
| R4 | 5.54 | 1.52 | −4.02 |
| R5 | 5.93 | 2.77 | −3.16 |
| R6 | 6.26 | 3.98 | −2.28 |
| **合计** | **29.88** | **14.18（含改造步约 16–17）** | **约 −13** |

- AI 的 `scoringVp` 在单步前瞻中按 `c.score + 1.2 × p.vp` 约 2.2 倍计价，估值权重并不低；
- **R1 双方几乎持平，差距从 R2–R4 拉开**：真人在 R2–R4 通过飞船科研/免费升级/3Q 刷片与密集建矿，每轮触发 3.5–5.5 VP 的轮次计分，
  AI 则因 QIC 与改造矿不足、登船偏晚而触发次数锐减。

**下一步复检假设**：此前测 `roundRollout.maxRound=5` 时，R5 尚无 `closingResourceChainMult=1` 的两段建设链、仍受 `endgameFutureMult=0.7` 折损，且无拓扑缓存提速。
现三项均已落地，重新在独立 80 局上检验 `maxRound: 5`（决策等价基线为 `goal-closeres1-230101`，拓扑缓存不改变决策）。

### 收官修正后复检 `roundRollout.maxRound=5`（仍为负结果，保持 4）

在已采纳 `closingResourceChainMult=1`、`endgameFutureMult=1` 与联邦拓扑缓存后，于独立 80 局（`230101–230180`）复检 `maxRound=5`：
- 均分 114.553125 → **114.103125**（**−0.450 ± 0.520 VP**，36 胜 42 负），耗时 +12%。
- 与此前人类 R4 接管结论一致：冻结对手模型在第 5 轮继续推演无净收益，**保持 `maxRound=4`**。
- 另核实 `lookahead.upgradePayloadCap=2`（限制同落点升级载荷变体数）在日志第 872、2752 行已实测负收益并封板，不重跑。

下一步审计 `scoreTechChoice`（拿科技片时的附赠升轨选择）：QIC 账本显示真人 R1–R3 从 `int` 轨获得 +304 QIC（约 140 次来自拿板升轨），而 AI 仅 +3。
生产代码零改动，`git diff --check` 通过。
跑批目录：`goal-r5recheck-230101`。

### 科研来源与 L5 顶格人机对照，定位 `scoreResearch` 的 L5 罚分盲区

1. **科研来源拆解（78 桌真人 R4/R5/R6）**：
   - R4：付费 4k **414** + 飞船 2k **54** + 免费（拿板/能力）**422** = 890 级；
   - R5：付费 4k **539** + 飞船 2k **60** + 免费 **468** = 1,067 级；
   - R6：付费 4k **701** + 飞船 2k **60** + 免费 **527** = 1,288 级（每座 R6 推进约 4.1 级）。
   AI 在 R4/R5/R6 的付费 4k 科研分别为 368 / 435 / 499，且持有科技片更少、免费升轨同步偏少。
2. **L5 顶格数量对照**：
   - 真人终局每桌平均 **5.49 条 L5**（44 桌全满 6 条、28 桌 5 条、6 桌 4 条，**0 桌 ≤3 条**；42% 座位拥有 ≥2 条 L5）；
     达成轮次：R3=4、**R4=61**、R5=124、**R6=207**（78 桌合计 396 条）。
   - AI 自对弈（20 桌）终局平均 **3.80 条 L5**（9 桌仅 3 条、8 桌 4 条、1 桌 5 条、2 桌 6 条）；
     达成轮次折算到 78 桌：R4≈23、R5≈101、R6≈117。
3. **`scoreResearch` 的 L5 罚分盲区（`score.ts:1491–1493`，从未消融）**：
   ```ts
   const hasL4 = Object.values(ctx.me.research).some((l) => l >= 4);
   const covered = new Set(ctx.me.advTechTiles.map((t) => t.covers));
   if (hasL4 && ctx.me.techTiles.some((t) => !covered.has(t))) s -= 6;
   ```
   设计意图是“还有高级片机会时把绿面门票留给高级片”，但实现只查 `hasL4`，**不检查可达高级片槽位是否仍为空（`tile !== null`）**——
   一旦高级片被自己领走或被对手抢光，绿面标记只剩冲 L5 的用途，付费冲 L5 却仍被白扣 6 分（拿板/飞船升 L5 均无此罚分，口径不一）。
   同文件已有 `advTicketReady(ctx)` 精确判定“空槽位 + 绿票 + 可覆盖片”三条件。下一步以 `research.l5SlotAwarePenalty` 开关验证仅在真实存在高级片机会时计这 6 分机会成本。

### L5 槽位感知罚分（近似零差异撤回）与 `shipMult=0.7` 复测（方向不一致不采纳）

1. **`research.l5SlotAwarePenalty=true`（已撤回）**：将付费冲 L5 的 −6 分留票罚分改为 `advTicketReady(ctx)`（要求可达高级片槽位仍空）。
   独立 80 局仅 **4 桌**发生变化（2 胜 2 负，−0.050 ± 0.090 VP）——R1–R4 玩家刚到 L4 时槽位几乎总为空，两种判定 96% 以上一致。已精确撤回。
2. **`roundRollout.shipMult=0.7`（未采纳）**：在补齐船上两段链与收官修正后复测飞船权重（0.4 → 0.7）：

   | 种子池 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负（不含平局） |
   | --- | ---: | ---: | ---: | ---: |
   | 独立池 230101–230180 | 114.553 | 115.169 | +0.616 ± 0.798 | 33 胜 29 负 |
   | 固定池 7001/9001/11001/12001 | 116.091 | 116.359 | +0.269 ± 0.869 | 28 胜 23 负 |
   | 全新池 360101–360180 | 115.403 | 114.400 | **−1.003 ± 0.823** | 25 胜 32 负 |

   三池合计 −0.039 ± 0.484 VP，全新池显著为负，**保持 `shipMult=0.4`**。

当前配置在各参数维度均呈尖锐局部最优。下一切片转向**极端崩盘局复盘**（如 `360172` Nevlas 59 VP/0 矿/0 船、`360159` Itars 64 VP/0 矿、`230170` Geodens 65 VP/1 矿），
直接读取已有 `decisions.jsonl` 诊断是否存在“过早耗尽起始矿 → 射程/资源锁死 → 连续 Pass”的结构性死局。
跑批目录：`goal-l5slot-230101`、`goal-ship07-230101`、`goal-ship07-fixed-{7001,9001,11001,12001}`、`goal-ship07-360101`。

### 极端崩盘局复盘与起始矿舰队锚定消融（保留原 `fleetRangeCost=true` 按穿梭机数）

1. **崩盘局逐手复盘**（`360172` Nevlas 59 VP/0 矿/0 船、`360159` Itars 64 VP/0 矿、`230170` Geodens 65 VP/1 矿/0 船）：
   - 共同特征：起始两矿相距较远（4–12 格），前期将矿石投入升级与 eco/sci/nav 爬轨，全程未登船，R4–R5 因缺改造矿/知识提前 Pass，R6 资源枯竭直接收尾；
   - 假设：`fleetRangeCost` 按 3 艘船（4 人局穿梭机数）平均补程费扣分，是在 AI 探船 2.42 艘时代（日志第 4044 行）采纳的；当前 AI 探船降至 1.88 艘，是否因强凑第 3 艘船而破坏了聚簇？
2. **独立 80 局消融 `setup.fleetRangeCost: false`**：114.553 → **112.172**（**−2.381 ± 1.090 VP**，29 胜 47 负），终局探船暴跌至 **1.525**、矿 5.54。
   证明开局锚定飞船位置在当前策略下仍至关重要。
3. **240 桌消融 `setup.fleetShipCount: 2`（只锚定最近 2 艘船）**：独立池 +0.219 ± 0.727、固定池 **−0.903 ± 0.805**、全新池 **−0.419 ± 0.859**，
   三池合计 **−0.368 ± 0.467 VP**。只锚 2 艘船同样掉分。

结论：**保留原 `fleetRangeCost=true` 且按 `shuttlesPerPlayer`（4 人局 3 艘、2 人局 2 艘）计补程费**，崩盘局属分布尾部而非选址公式缺陷。
实验开关 `fleetShipCount` 已精确撤回；typecheck、补程费回归测试与 `git diff --check` 通过。
跑批目录：`goal-nofleetcost-230101`、`goal-fleet2-230101`、`goal-fleet2-fixed-{7001,9001,11001,12001}`、`goal-fleet2-360101`。

### Eclipse 收官折价科研边界核实与 `diverseRoots=true` 240 桌完整配对（不采纳）

1. **历史边界核实**：
   - R6 研究预算接入 Eclipse `ship-research`（3 魔 + 2 知折价科研）已在日志第 3614 行实测（270 局 +0.071 VP、换座 140 局 −0.154 VP；无争抢限定版亦中性偏负），未启用，不重复；
   - `federation.planWeight` 在生产中为 `0`，`index.ts` 与 `round-rollout.ts` 的 `plan` 回调差异在生产口径下无影响。
2. **`roundRollout.diverseRoots=true` 补齐固定池与全新池配对**（此前仅测独立池 +0.378 ± 0.654）：

   | 种子池 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负（不含平局） |
   | --- | ---: | ---: | ---: | ---: |
   | 独立池 230101–230180（前测） | 113.050 | 113.428 | +0.378 ± 0.654 | 32 胜 33 负 |
   | 固定池 7001/9001/11001/12001 | 116.091 | 115.291 | **−0.800 ± 0.868** | 28 胜 38 负 |
   | 全新池 360101–360180 | 115.403 | 115.328 | −0.075 ± 0.796 | 30 胜 32 负 |

   固定池显著为负，三池合计 −0.166 ± 0.478 VP，**确定不采纳，保持 `diverseRoots=false`**。

下一步反向检验收紧根候选数 `roundRollout.rootCap: 3`（默认 4）：检验静态第 4 根候选是否在冻结对手估值下主要引入噪声，收紧能否在提速 25% 的同时保住或提升均分。
跑批目录：`goal-divroots2-fixed-{7001,9001,11001,12001}`、`goal-divroots2-360101`。

### `roundRollout.rootCap` 双向消融（3 / 4 / 5 完整曲线，确认 4 最优）

在独立 80 局（`230101–230180`）检验收紧或放宽轮末推进根候选数（对照生产默认 `rootCap=4` = 114.553125 VP）：

| `rootCap` | 均分 VP | 配对 ΔVP（桌级 SE） | 桌胜负（不含平局） | 单局均时 | 画像变化 |
| ---: | ---: | ---: | ---: | ---: | --- |
| 3 | 113.891 | −0.663 ± 0.830 | 36 胜 41 负 | 3.76s（−23%） | 高级片 0.603 → 0.556，联邦 1.784 → 1.747 |
| **4（生产）** | **114.553** | — | — | ~4.8s | — |
| 5 | 113.053 | **−1.500 ± 0.739** | 22 胜 42 负 | 4.79s | 低分静态根引入显著噪声 |

`rootCap=4` 为尖锐最优峰。至此轮末推进全部 10 个参数（`rootCap/depth/branch/margin/stockMult/incomeMult/shipMult/mineAssetMult/minRound/maxRound`）均完成峰值验证，不再扫描超参。
生产代码零改动，`git diff --check` 通过。
下一步用 78 桌真人 R4 接管复测最新生产版（`closingResourceChainMult=1` + 拓扑缓存），检验 R4–R6 过程分差距的变化。
跑批目录：`goal-rootcap3-230101`、`goal-rootcap5-230101`。

### 最新生产版 78 桌真人 R4 接管复测（收官两段链在人类局面同样正向）

以当前生产版（`closingResourceChainMult=1` + 拓扑缓存）接管 78 桌真人 R4 轮首至终局，与上一版（仅 `endgameFutureMult=1`、无收官两段链）同桌配对：
- 净终分 145.253 → **145.904 VP**（**+0.651 ± 0.344 VP**，**34 胜 26 负**）；
- R5 公共魔力资源格使用 63 → **95**（+51%），R6 组联邦 152 → 158，普通联邦总数 2.490 → 2.510，研究里程碑级数 7.913 → 7.936；
- R4–R6 轮中过程 VP 71.631 → 72.090（真人 92.404）。

`closingResourceChainMult=1` 在自对弈 240 桌（+0.264 ± 0.162）与人类 R4 接管 78 桌（+0.651 ± 0.344）两个分布上均显著正向，机制有效性跨分布成立。

下一步检验 **R5–R6「烧豆 → 资源格 → 新建设」三段衔接**：R2–R4 已有 `constructionPowerPurchase` 允许烧豆凑 4 魔力用 `power3`/`power4` 解锁建设，
而 R5–R6 的 `endgamePurchase` 只模拟单个主行动，`bestClosingResourceBuildFollowUp` 要求资源格本身已合法（III 区魔力足够）。
当 III 区魔力差 1–2 点、II 区有可烧豆且烧豆后 `power3`/`power4` 能解锁高价值建设时，目前收官阶段无入口触发该链。
跑批目录：`goal-cr1-r4-breakdown`。

### R5–R6 烧豆衔接资源格→新建设三段链消融：`closingBurnChain=true`（负结果，已撤回）

检验在 R5–R6 III 区魔力不足时先真实烧豆凑资源格费用，再用 `bestClosingResourceBuildFollowUp` 检验新解锁建设的两段收官值：
- 独立 80 局仅 14 桌发生变化（5 胜 9 负，42/320 座改变），均分 114.553125 → 114.450（**−0.1031 ± 0.117 VP**）。
- 触发面窄且略为负收益，不采纳；已完整精确撤回 `closingBurnChain` 与 `closingBurnResourceChain`。
- 同步在 `AGENTS.md` 联邦枚举条目补充 `federationTopologyKey` 缓存键维护不变量。
- typecheck、`git diff --check` 通过，生产基线维持独立池 114.553125 / 固定池 116.090625 VP。
跑批目录：`goal-closeburn-230101`。

### 对手全 Pass 场景加深推演消融：`roundRollout.soloDepth=4`（负结果，已撤回）

检验在“所有对手均已 Pass（本轮剩余无争抢，冻结对手为精确假设）”时将推演深度从 2 放宽到 4：
- 独立 80 局仅 **7 桌**发生变化（2 胜 5 负，25/320 座改变），均分 114.553125 → 114.278125（**−0.275 ± 0.294 VP**）。
- 对手全 Pass 时玩家剩余资源通常仅够 1–2 手，加深推演几乎不改变选择且略增分支噪声。已完整精确撤回 `soloDepth`。
- 全仓 typecheck、66 文件 **1,026 项测试**与 `git diff --check` 通过。
- 备注：BGA 拉取守护进程自 2026-11-23 触达日限额后休眠未唤醒（最新日志停在 11-23），本地缓存共 6,620 份日志、7,793 份 infos。
跑批目录：`goal-solod4-230101`。

### 本地 BGA 人类样本全量核查与研究给矿→新矿两段链消融（负结果，已撤回）

1. **本地 BGA 缓存全量核查**：扫描全部 7,793 份 `infos`（人数字段为 `max_player`，`game_player_number` 是推荐人数对象），
   满足「4 人局 + `107.value='2'`（LF 开启）」的桌数**恰好为 78 桌**，全部已有日志且均已纳入 `lf-four-player-cohort.txt`，无额外本地人类 LF 样本。
2. **`lookahead.researchOreMineMult`（研究一次性给矿 → 新解锁建矿真实两段结算）**：
   - 假设：`terra L1` 立给 +2 矿（真人 R4 拥有率 40.7%），像 `power3` 一样能解锁新矿，但 AI 看不到该两段收益；
   - `researchOreMineMult=1.0`：独立 80 局 114.553 → **113.534**（**−1.019 ± 0.470 VP**，8 胜 22 负，矿数 5.74 → 5.91）；
   - `researchOreMineMult=0.4`：独立 80 局 114.553 → **113.931**（**−0.622 ± 0.245 VP**，仅 14 桌触发，**2 胜 12 负**）。
   - 结论：**花 4 知识（约 10 VP 成本）专门买 2 矿去建矿是负 EV**；真人高比例拥有 terra L1 主要源于拿板免费升轨或本就规划冲 L2/L3 改造减费，而非花知识买矿。
   - 两档均负，已完整精确撤回该开关与 `bestResearchOreMineFollowUp`；typecheck、`round-rollout.test.ts` 与 `git diff --check` 通过。
跑批目录：`goal-terramine1-230101`、`goal-terramine04-230101`。

### 拿板免费升轨改选边界确认与轮末推进内部分支策略不一致定位

1. **免费升轨改选历史边界**：日志第 4698、4989–4998 行已实测并封板——
   拿板免费升轨改选 `int`（40 桌 −0.07 / −0.30 VP，联邦减少）、改选 `terra L3` 或 `nav L2` 衔接后续付费科研（176 桌 18 位行动者净差恰为 0），均保留默认自由选轨，不再重开。
2. **新定位：`round-rollout.ts` 的推演内策略与根策略脱节**：
   - 根节点 `chooseWithLookahead` 包含 `resourceUpgradeMult=1`（资源格→新升级加成）与 `shipGainFollowUpMult=1`（`ship-2c1q`→新升级/购片加成），真实 AI 常走“先拿资源再建设”；
   - 但 `rolloutFrom` 在第 2、3 手仅用**裸静态分 `scoredActions`** 预筛 `branch=3` 个分支，而 `power3`（静态 −2.3）、`power4`（−0.5）、`ship-2c1q`（+0.7）裸分极低，几乎从不入选——
     导致多手推演中的虚拟玩家在后续手数里**从不做资源铺垫**，低估了需要中期补资源的成套路线。
   - 下一步实现 `roundRollout.branchLookaheadWidth`：推演步骤中对静态前 N 个候选先计算含后续链的单步前瞻值，再取前 `branch` 个进入递归，使推演内策略与根节点口径一致。

### 推演内部分支改用单步前瞻值预筛消融：`branchLookaheadWidth=8`（负结果，已撤回）

检验在 `rolloutFrom` 第一后续层用含后续链的单步前瞻值（而非裸静态分）重排预筛前 3 个分支：
- 独立 80 局 114.553125 → **113.403125**（**−1.150 ± 0.924 VP**，28 胜 44 负）。
- 原因：单步前瞻值中 `resourceUpgradeMult=1` 对公共魔力资源格有双重计价加成，用它做推演内预筛会优先选中 `power-action`，
  在冻结对手的多手推演中放大“拿资源→升级”的偏好、挤压即时高节奏行动（船上升级/登船/成联）；
  原实现用**裸静态分**做推演内预筛恰好对冲了根节点资源格的高估，起到正则化作用。

已完整精确撤回 `branchLookaheadWidth`；typecheck、`round-rollout.test.ts`（4 项）与 `git diff --check` 通过。
生产基线维持独立池 114.553125 / 固定池 116.090625 VP。
跑批目录：`goal-branchla8-230101`。

### 根节点资源格两段加成温和折减消融：`resourceUpgradeMult=0.7`（负结果，不采纳）

承接 `branchLookaheadWidth=8` 负实验中观察到的“根节点资源格→新升级两段计价可能偏高”，检验是否仅高估了 30%：
- 独立 80 局（`230101–230180`）：114.553125 → **114.159375**（**−0.394 ± 0.539 VP**，座位 59 胜 81 负 180 平，桌级 12 胜 23 负 45 平）。
- 发展画像同步走弱：矿 −0.091、船 −0.047、联邦 −0.022、研究等级 −0.059（高级片 +0.028）。
- 结合此前 `resourceUpgradeMult=0`（−0.61 VP），呈 `1 > 0.7 > 0` 单调关系：根节点显式奖励“先取资源、下一手真实升级”确实促成了更多有效建设与殖民；
  `branchLookaheadWidth=8` 的失分并非根节点加成错误，而是冻结对手的多手虚拟推演中重复模拟资源格所致。维持生产值 `1`，无需改代码。
跑批目录：`goal-resupg07-230101`。

### 人类/AI 联邦标记节奏对照与 R5–R6 拿板 pending 结清消融（负结果，已撤回）

1. **人类 vs AI 联邦轮次分布**（人类 78 桌 312 座位，BGA `notifyTakeFedToken`；AI 为 `230101–230120` 共 80 座位）：
   - 总联邦标记：**人类 3.564/座 vs AI 1.863/座**；其中 R4 0.65 vs 0.24、R5 0.88 vs 0.16、**R6 1.37 vs 0.56**。
   - 人类 `fed1`（12 分双灰）146/147 次留到 R6 领最后一枚；`fed4`（7分+2矿）0.673/座 vs AI 0.200，`fed3`（8分+2豆）0.282 vs 0.037。
   - R6 抽样 148 个 AI 局面：平均仍剩 **2.39 矿、3.62 循环魔豆、3.51 个合法矿点**，但未入邦且不贴既有联邦的最大直连分量仅 **2.18 PV**（0 次 ≥5 PV）。
     单点复核（`goal-xenos-probe.ts`）确认 AI 在 R6 已能通过 `endgamePurchase`（`o-t` 换卫星豆）或 `closingValue` 抓住一手可成的联邦；
     R6 联邦少的主因是**前中期建筑总量与独立后备簇不足**（与 R4 真人 4.86 矿收入 vs AI 2.42 一致），而非 R6 不会结账。
2. **R5–R6 根候选拿板/免费矿 pending 未结清漏洞定位与消融**：
   - `lookahead.ts` 与 `payment.ts` 的 R5–R6 收官分支对 `applyAction` 结果直接调 `closingValue`，未结清 `gain-tech-tile`（`fedlf2` 金框标记、升级拿板、船上购片）与 `free-mine`（`fedlf3/4`、`techlf1`）pending。
   - 20 局诊断（`goal-closing-pending.ts`）：2,103 次 R5/R6 根决策中 21 个候选带 `gain-tech-tile`，未结清时平均低估 **12.76 VP**（p50 13.33、p90 16.33、最大 19 VP）；如 `230112` Moweyds 的 `form-federation(fedlf2)` 被低估 12.7 VP。
   - 实现 `closingPendingMult=1`（拿板静态预筛前 8、免费矿前 4，用 `closingValue` 重排结清）并在独立 80 局（`230101–230180`）配对：
     **−0.381 ± 0.313 VP**（114.553 → 114.172；座位 44 胜 47 负 229 平，桌级 13 胜 14 负 53 平；研究等级 −0.056、船 −0.009），耗时 −11%（4415ms vs 4963ms，属分片负载波动）。
   - 负向原因：`fedlf2` 票面 0 分，在收官阶段须与 `fed1/fedlf1`（12 分）及资源标记竞争；R5 投影 Pass 估值还会放大 Pass 型高级片吸引力，挤占科研/登船预算。
   - 已完整精确撤回 `closingPendingMult`、`settleClosingPending` 与两处接线；`@gaia/llm` typecheck、351 项相关测试与 `git diff --check` 通过。生产基线维持不变。
跑批目录：`goal-closepend1-230101`。

### R1–R3 人机主行动分布对照、R4 六轨更新与轮首射程/地形权重曲线消融（维持默认，已撤回开关）

1. **诊断脚本口径勘误**：在插件外直接调用 `evalCtx(state, seat)` 而不传 `EVAL_OVERRIDES` 会退回 `BASE_CFG`（如 `topK.federation=2`），
   打印出的剪枝保留情况不代表生产；生产 `evalPlugin.decide` 内部始终传入合并后的 `EVAL_OVERRIDES`，跑批结论不受影响。
   后续所有 `goal-*.ts` 探针必须显式传 `EVAL_OVERRIDES`（`goal-closing-pending.ts` / `goal-r4-tracks.ts` 已修正）。
   `scoreFormFederation` 在 R6 出现 −9.30 静态分系 `7 卫星 × satelliteCost(4) = 28` 扣减所致，非计价 bug。
2. **R1–R3 每轮主行动分布（人类 78 桌 312 座按 `move_id` 归类，`knowledgeCost=0` 的拿板附赠升轨不计主行动；AI 为 `230101–230120` 80 座）**：
   - R1：人类 **7.25 手**（建矿 **1.31**、登船 **1.26**、TS 1.24、Lab 0.72）vs AI **6.39 手**（建矿 **0.76**、登船 **0.80**、TS 1.38、Lab 0.80）；
   - R2：人类 **6.32 手**（建矿 **1.13**、登船 0.47）vs AI **3.80 手**（建矿 **0.23**、登船 0.16，Lab 0.45、科研 0.59）；
   - R3：人类 **7.60 手**（建矿 **1.46**、登船 0.38）vs AI **5.67 手**（建矿 **0.44**、登船 0.25）；
   - 盖亚计划 R1–R3 合计：人类 0.43 次/座 vs AI 0.04 次/座（核实引擎 `settleGaiaPhase` 与 `applyImmediateGaiaProject` 均为改造机留置星球、不自动放矿，`round-rollout.projectMyNextRound` 与引擎一致）。
   - **当前生产版 R4 初对比**（`goal-r4-current.ts` / `goal-r4-tracks.ts`）：AI 的 Lab（1.25 vs 1.31）、PI/AC（1.27 vs 1.44）、TS（0.59 vs 0.72）已与真人相近，
     差距集中在**地图矿数（2.42 vs 4.86）与总殖民格（5.53 vs 8.33）**，同时积压 **15.50 钱 / 7.03 知识**（真人 9.39 / 4.76）。
     六轨等级：`eco 2.35 vs 0.89`、`sci 1.29 vs 0.71` 仍显著偏高，`nav 1.16 vs 2.24`、`terra 0.35 vs 1.43`、`gaia 0.65 vs 1.45`、`int 0.21 vs 0.79` 偏低。
3. **轮首估值射程/地形余量权重消融**（`round-rollout.ts` 原硬编码 `(rangeOf(p)-1)*4 + (3-terraCost)*5`，此前从未提取消融；独立 80 局 `230101–230180`）：
   - `rangeMult=2`：113.86875（**−0.684 ± 0.334 VP**，座位 20 胜 32 负，桌级 3 胜 10 负，联邦 −0.044）——降低射程权重显著掉分；
   - `rangeMult=8`：114.828125（**+0.275 ± 0.502 VP**，但座位 66 胜 68 负、桌级 **16 胜 18 负**，科研等级 −0.103）——均值微正但胜负倒挂，属噪声平台；
   - `terraMult=10`：113.165625（**−1.388 ± 0.722 VP**，桌级 18 胜 30 负，联邦 −0.066、矿 −0.041、科研 −0.122）——抬高地改权重显著掉分。
   - 结论：原硬编码 `(4, 5)` 已处最优区间，不为噪声微调；临时开关已完整精确撤回。
   - 边界确认：`ship.freeUpgradeFederationMult=1`（日志 390 行方向相反）与 R1–R4 `q-o`/`pw3-o` 主动兑换桥（日志 5457 行封板）均不重开。

验证：`@gaia/llm` typecheck、`round-rollout`/`eval-v3` 288 项测试与 `git diff --check` 通过；生产配置与基线（独立池 114.553125 VP）不变。
跑批目录：`goal-rangem2-230101`、`goal-rangem8-230101`、`goal-terram10-230101`。

### 叛乱号/暮光号兑现率口径勘误与轮首多簇电力聚合消融（负结果，已撤回）

1. **船上行动统计口径勘误（重要）**：
   - 日志第 5257–5268 行 `goal-ship-diag.ts` 的旧表将每个 `ship-action` 的**载荷组合数**（`ship-tech-tile` = 片×升轨×翻面，单状态可达 27–96 个）当作“合法出现次数”。
   - 按真实**主决策状态**重测（`goal-rebellion-probe.ts`，显式传 `EVAL_OVERRIDES`，`230101–230108`）：`ship-tech-tile` 合法状态共 8 个，
     `chooseWithLookahead` **8/8 首选**，最终执行 **7/8（87.5%）**（拿了 `techlf1`、`tech4`、`tech1`、`advtechlf4`）。已修正 `goal-ship-diag.ts` 按行动 id 去重。
   - 结论：AI 并非“拒绝用叛乱号 3Q 买片”，而是**同时满足「已登叛乱号 + 手留 ≥3 QIC」的状态太少**（QIC 多被建矿/登船补程消耗）；
     `intTechChainMult` 及其推广均已在日志第 510、5151 行封板，不重开。
   - 暮光号圣器全周期对照：真人整局 **0.885 件/座**（R1–R3 约 0.35 件，R4–R6 约 0.54 件，以 `art-track`/`art-deep`/`art-sci`/`art-planet`/`art-fed` 为主）；
     AI R1–R3 已领 0.29 件/座、整局 **0.588 件/座**，差距主要源于登暮光号比例（总船数 1.81 vs 2.35+），`cashOutVp` 在 R6 已正确按盖亚区魔豆零残值计价圣器。
2. **轮首估值未入邦电力聚合项 `roundRollout.fedMassMult`（负结果，已撤回）**：
   - 原 `roundHorizonValue` 仅奖励最大未入邦分量 `min(1,pvs[0]/7)*10` 与第二大 `min(1,pvs[1]/7)*5`（需 ≥2 联邦时），第 3+ 分量为 0；
     假设真人 R4 初有 7.23 未入邦电力（AI 3.47）源于跨 3+ 分量储备后续联邦。
   - 将第二梯队改为“全部未入邦分量电力总和（封顶 `need × 门槛`）减去首分量”，独立 80 局配对：
     - `fedMassMult=1`：113.796875（**−0.756 ± 0.526 VP**，座位 69 胜 69 负，桌级 15 胜 21 负；联邦 −0.028、高级片 −0.041、科研 −0.147）；
     - `fedMassMult=0.5`：114.050000（**−0.503 ± 0.465 VP**，座位 44 胜 48 负，桌级 11 胜 13 负；联邦 −0.019、高级片 −0.034、科研 −0.091）。
   - 结论：与历史 `mine.clusterFlat`、`setup.cluster`、`fedGroup2/3Mult` 完全一致——**任何鼓励几何分散/多铺簇的估值项都会挤占科研与拿板升级、降低终分**；
     真人的多联邦是经济与船载引擎吞吐量的结果，不是分散选址偏好的结果。已完整精确撤回该开关。

验证：`@gaia/llm` typecheck、`round-rollout`/`eval-v3` 288 项测试与 `git diff --check` 通过；生产基线维持独立池 114.553125 VP。
跑批目录：`goal-fedmass1-230101`、`goal-fedmass05-230101`。

### 正式采纳：放宽轮末推进单步损失护栏 `roundRollout.maxLoss=20`（四池 320 桌 +1.359 VP）

1. **被动充能响应审计（关闭该方向）**：
   - `goal-leech-audit.ts`（显式传 `EVAL_OVERRIDES`，20 局 80 座）：AI 在 R1–R4 的被动蹭能接受率分别为 **100% / 98.3% / 96.2% / 97.7%**（共 656 次邀约仅拒 12 次，
     且全部命中生产有意规则 `passedIncomeCharge`——已 Pass 且下轮收入能独自充满时保留 VP）。
   - R5–R6 因 `phase.late.chargeMult=0.7` 拒绝 89 次，但精确核验「本轮未用 + 充能前魔力不足 + 充能后合法」的公共/船载魔力格解锁，仅 **1 次/40 座（0.025 次/座）**。
   - 结论：人机蹭能 VP 支出差（真人 −13.22 vs AI −6.14）完全源于 AI 每轮新建建筑少、收到邀约少，**不是接受率问题**；不重开 `vpCostRate`（日志 1573 行已证伪）或 R5 蹭能公式。
2. **`maxLoss` 机制定位**：
   - `chooseWithLookahead` 中 `power-action` 等经 `resourceUpgradeMult=1` 双重计价、或登船/特殊行动含后续链时，`current.value` 单手值被抬高；
     原 `maxLoss=8` 将单步损失在 8–20 之间的**爬收入轨（如 R1 `research:eco`）、建矿、导航/智能科研**等需多手兑现的候选在轮末推演前直接筛掉。
   - 真实案例（`230101` R1 seat=1 step=59 Xenos）：单步首选 `explore-ship`（224.9），`research:eco` 单步损失 **15.00**，`maxLoss=8` 跳过、`maxLoss=20` 推演后改选 `research:eco`；
     `230101` R2 seat=0 step=82 Bescods：`build-mine` 单步损失 **8.49**，仅差 0.49 被旧护栏筛掉。
3. **单变量曲线与四池 320 桌严格配对**（均通过 `GAIA_TUNE_EVAL` 注入）：
   - `maxLoss=4`（`230101`）：**−3.656 ± 0.923 VP**（桌级 26 胜 54 负）——收紧护栏严重拖分；
   - `maxLoss=40`（`230101`）：+1.956 ± 1.014 VP，但相对 `20` 桌级 37 胜 41 负，且登船数降幅扩大到 −0.22（`20` 为 −0.09/−0.15），过度放开会进一步冷落被低估的登船；
   - **`maxLoss=20` 四池全部正向**：

   | 种子池 | 桌数 | 基线 VP | `maxLoss=20` VP | 配对 ΔVP（桌级 SE） | 桌胜负 | Δ矿 / Δ科研 / Δ船 |
   | --- | ---: | ---: | ---: | ---: | ---: | --- |
   | 独立 `230101–230180` | 80 | 114.5531 | **115.9000** | +1.347 ± 1.089 | 41 胜 37 负 2 平 | +0.316 / +0.250 / −0.091 |
   | 全新 `360101–360180` | 80 | 115.4031 | **115.8656** | +0.463 ± 1.036 | 40 胜 37 负 3 平 | +0.244 / +0.088 / −0.150 |
   | 第二全新 `470101–470180` | 80 | 115.3625 | **117.4000** | +2.038 ± 1.100 | 45 胜 35 负 | +0.241 / +0.116 / −0.069 |
   | 固定 `7001/9001/11001/12001` | 80 | 116.0906 | **117.0406** | +0.950 ± 0.976 | 46 胜 34 负 | +0.369 / +0.222 / −0.094 |
   | **合计** | **320** | **115.35234** | **116.55156** | **+1.359 ± 0.524** | **172 胜 143 负 5 平** | **+0.292 / +0.169 / −0.101** |

   联邦数持平（+0.001），高级片 +0.033，单局耗时不变（约 4.9s）。
4. **正式采纳**：`EVAL_OVERRIDES.lookahead.roundRollout = { enabled: true, minRound: 1, mineAssetMult: 0.5, maxLoss: 20 }`。
   新增 `round-rollout.test.ts` 真实重放回归（前 59 步复现 R1 Xenos 案例，断言 `maxLoss=8` 保持登船、`maxLoss=20` 改选 `research:eco` 且不修改输入）；
   全仓 typecheck、66 文件 **1,027 项测试**与 `git diff --check` 全部通过，`AGENTS.md` 已同步新基线。
   相对本 goal 起点独立池（105.91875）累计提升 **+9.98 VP**。
跑批目录：`goal-maxloss4-230101`、`goal-maxloss20-230101`、`goal-maxloss40-230101`、`goal-maxloss20-360101`、`goal-maxloss20-470101`、`goal-maxloss20-fixed-{7001,9001,11001,12001}`。

### `maxLoss=20` 基线上的根候选位点去重与飞船权重复检（均为负结果，维持现配置）

在 `EVAL_OVERRIDES.lookahead.roundRollout.maxLoss=20` 新基线（独立池 `230101–230180` = **115.9000 VP**）上检验三项后续假设：

1. **轮首结算核查**：`projectMyNextRound` 调用的引擎 `applyGain` 先 `gainPowerTokens`（新豆入 I 区）再 `chargePower`（I→II 优先充能），与真实轮首 tokens-first 结算一致，无失真。
2. **根候选按位点去重 `dedupeRoots=true`（负结果，已撤回）**：
   - 假设静态前 4 根常被同一升级位/购片格的不同科技片与升轨载荷克隆占满，按 `(type, hex, to/ship/track)` 去重可让建矿/登船进入前 4 根；
   - 实测：**−2.703 ± 0.994 VP**（113.1969，桌级 33 胜 46 负，科研 −0.278、R3 科技片 −0.134、联邦 −0.084）。
   - 原因：根升级的科技片与升轨载荷绑定在根行动中，保留同一最优升级位的多个载荷恰恰是在比较不同拿板/爬轨路线；按位点去重丢掉了最关键的战略分支。已完整精确撤回该开关。
3. **飞船权重 `shipMult` 复检（无需改代码，不采纳）**：
   - `maxLoss=20` 在四池一致减少登船约 0.10/座；检验是否需调高 `shipMult`（默认 0.4）对冲：
   - `shipMult=0.7`：**−0.866 ± 0.788 VP**（115.0344，桌级 34 胜 35 负；船 +0.225、矿 +0.138，但联邦 −0.041）；
   - `shipMult=1.0`：**−2.431 ± 0.980 VP**（113.4688，桌级 33 胜 47 负；船 +0.444、矿 +0.194，但联邦 −0.097）。
   - 结论：少登 0.10 艘船是 `maxLoss=20` 将前期节奏让给建矿与科研从而提分的组成部分；强行抬高船权重会挤压联邦成形。维持 `shipMult=0.4`。

验证：`@gaia/llm` typecheck、`round-rollout.test.ts`（5 项）与 `git diff --check` 通过；生产基线维持四池 320 桌 **116.55156 VP**（独立池 115.9000 VP）。
跑批目录：`goal-deduperoot-230101`、`goal-m20ship07-230101`、`goal-m20ship10-230101`。

### R4–R6 同局面人机过程 VP 逐桶归因（78 桌真人 R4 轮首，`maxLoss=20` 生产版接管）

用 `goal-r4-vp-sources.ts`（4 分片并行）在 78 桌真人 R4 轮首局面（`bench/out/goal-human-r4-roots.jsonl`）上运行当前生产版，
与真人日志（BGA `notifyScore`/`notifyPass`/`notifyGainResource` 前序通知归类）在 **R4–R6 轮中过程 VP** 上逐桶对账（每座均值，终局排名/科研/资源折分不计）：

| VP 来源桶 | 真人 R4–R6 | AI 接管 R4–R6 | Δ(AI − 真人) |
| --- | ---: | ---: | ---: |
| 联邦标记票面 `federationVp` | 27.038 | 13.567 | **−13.471** |
| Pass 得分（推进片+Pass 高级片） | 18.779 | 16.022 | −2.757 |
| 轮次计分板 `roundScoring` | 17.734 | 10.657 | **−7.077** |
| 飞船 VP 格（火星按片/日蚀按星球） | 8.792 | 8.548 | −0.244 |
| 科技片/高级片即时与触发 `techAdvVp` | 19.067 | 12.157 | **−6.910** |
| 圣器即时 VP | 4.064 | 3.346 | −0.718 |
| 建矿/升站触发（含 proto/盖亚/改造步） | 3.468 | 6.481 | +3.013 |
| 研究一次性 VP | 3.008 | 1.952 | −1.056 |
| 暮光号重结算联邦 `rescoreFedVp`* | 0.000* | 3.599 | +3.599 |
| 登船 VP 费用 | −1.987 | −1.561 | +0.426 |
| 蹭能 VP 支出 | −6.426 | −2.862 | +3.564 |
| **合计轮中过程 VP** | **93.537** | **71.907** | **−21.630** |

*真人的暮光号重结算 VP 在 BGA 日志中带 `Federation token:` 前缀，已计入 `federationVp`。

**关键结论与口径勘误**：
1. **飞船 VP 格、`ac2`、`tech9` 均已与真人持平**：BGA `actionId` 8/9 是行动学院 `ac2`（+1Q / 巴尔塔克 +4钱），20 是四充片 `tech9`，13–29 为个人特殊行动，30–45 才是船格；
   AI 在 R4–R6 使用 `ac2` **1.670 次/座**（真人 1.632）、`tech9` **1.641 次/座**（真人 1.862）、飞船 VP 格得分 **8.55 VP**（真人 8.79），均无明显缺口。
2. **差距高度收敛于 R4–R6 成联与新增建设**：真人在 R4–R6 组 **2.74 个联邦/座**（AI 仅 1.67），新建矿 **4.88 颗/座**（AI 2.95）、升 TS **3.86 座/座**（AI 2.60）、付费科研 **5.30 次/座**（AI 3.70）、公共魔力格 **2.76 次/座**（AI 1.43，其中 `power3` 换矿 0.70 vs 0.30、`power7` 回豆 0.52 vs 0.18）。
   联邦少直接导致绿面门票少 → 高级片/科技片即时分少（−6.91）与 Pass 分少（−2.76）。
3. AI 83.1% 的 R4–R6 建矿/升级落在对手两格内（`upgrade.chargeOfferMult=0` 无送能惩罚），但蹭能支出仅 −2.86 VP（真人 −6.43），仍受限于新建建筑总量与对手 AI 的建设密度。

### R5 收官口径与建设成联链消融（均未采纳，已精确还原）

在 `maxLoss=20` 生产基线（独立池 `230101–230180` = **115.9000 VP**）上检验三项 R5–R6 收官假设：

1. **`leaf.endgameFromRound=6`（R5 停用 `closingValue`，退回 `evaluateState`）**：
   - **−2.334 ± 0.566 VP**（113.5656，桌级 25 胜 54 负）——R5 的 `closingValue` 收官口径相对旧叶估值有约 +2.33 VP 的关键贡献，维持 `5`。
2. **R5「建矿/升级 → 再一手建设 → 成联」三手真实结算链 `closingFedChainMult=1`（已撤回）**：
   - 探针 `goal-r5-fed-chain.ts` 在 15 桌真人 R4 接管局面的 R5（60 座）中测得：`miss2`（两手建设成联严格优于当前所选 >1 VP）共 **26 次、平均 +12.72 VP**；
     `miss1`（一手即成联未选）11 次、平均 +5.27 VP（`pruned=0`、`satShort=0`，主要输在 `0.2 × 静态分` 加成）。
   - 但在独立 80 局自对弈中实测 `closingFedChainMult=1` 仅 **−0.050 ± 0.357 VP**（115.8500，桌级 19 胜 24 负，联邦 −0.044、高级片 −0.031、科研 +0.094，耗时 +4%）。
   - 自对弈 R5 剩余手数与星球/标记争抢不确定，三手链未能转化为净联邦收益；按纪律不以同桌接管替代独立自对弈结论，已完整精确撤回实现与开关（含临时重构，原 `bestClosingResourceBuildFollowUp` 逐字还原）。
3. **`leaf.endgameActionWeight=0.1`（降低收官静态节奏分权重，无需改代码）**：
   - **+0.069 ± 0.529 VP**（115.9688，桌级 39 胜 39 负，联邦 −0.094、矿 +0.100），属噪声且伤联邦，维持 `0.2`。

验证：`@gaia/llm` typecheck、352 项相关测试与 `git diff --check` 通过；生产基线维持四池 320 桌 **116.55156 VP**。
跑批目录：`goal-endgamefrom6-230101`、`goal-closefed1-230101`、`goal-egaw01-230101`。

### R1–R2 矿石收支与 R2 Pass 阻塞审计，及 `maxLoss=20` 下开局计划/边际复检（维持现配置）

1. **`maxLoss=20` 生产版 R4 初版图更新**（`goal-r4-current.ts`，16 局 64 座 vs 真人 312 座）：
   - 地图矿数由 2.42 升至 **2.97**（真人 4.86），VP 由 16.61 升至 **17.30**（真人 19.50），科研级数 6.48（真人 7.51）；
   - R2 手数由 3.80 升至 **4.17**（真人 6.32），但 R2 建矿仍仅 **0.225 颗/座**（真人 1.128），R4 初积压 **14.33 钱 / 7.27 知识**。
2. **R1–R2 矿石逐笔收支与 R2 Pass 硬阻塞**（`goal-r2-ore-audit.ts`，10 局 40 座）：
   - 矿石支出：升 Lab **3.575/座**、升 TS **3.300/座**、升 AC1 **2.000/座**、升 PI 0.375，而**新建矿仅花 1.025/座**；
   - R2 Pass 原因：**22/40 座（55%）矿石为 0**（手握 3–10 钱，最近可及星球仅需 1 矿 0 QIC）；
     11/40 座射程内仅剩 Transdim 星但无可用改造机（`gf=0`，`enumerateBuildMine` 无合法矿点）；3 座缺信用；3 座缺矿与 QIC；1 座缺 QIC。
   - 机制解释：`opening-plan.ts` 中 `academy-engine` 起始优先级 4.5 > `mine-spread` 4.35，多数座位在 R1–R2 锁定 `TS→Lab→学院`，
     过早耗净矿石并削减矿点收入；但 `oreScarcity`、`creditGlutDiscount` 与调高 `mine-spread` 基底均已在历史日志封板（1314/1326/2193 行），不重开。
3. **`maxLoss=20` 基线上的两项零代码复检**（独立 80 局 `230101–230180`，基线 115.9000 VP）：
   - **`lookahead.openingPlan=false`**：**−0.675 ± 1.009 VP**（115.2250，桌级 32 胜 36 负 12 平，联邦 −0.031）——即便放开 `maxLoss`，动态开局计划仍有正贡献，保留开启；
   - **`roundRollout.margin=1`**：**−0.131 ± 0.764 VP**（115.7688，桌级 41 胜 37 负 2 平，联邦 −0.072、科研 +0.156）——降低改选门槛伤联邦，维持 `2`。

生产配置与代码零改动，基线维持四池 320 桌 **116.55156 VP**。
跑批目录：`goal-m20noplan-230101`、`goal-m20margin1-230101`。

### 轮首估值 `ac2` 资产补项消融（三池合计中性，不采纳，已撤回）

1. **历史边界核查**：盖亚改造机启动兑现（日志 2730 行）与 gaia/int 研究权重（2738、5151 行）均已封板，不重开。
2. **推演内部 pending 口径审计**（`goal-rollout-pending-audit.ts`，8 局 R1–R3）：60 个拿板/免费矿 pending 中，静态选与 `roundHorizonValue` H 选在**拿板（`gain-tech-tile`）上 0 分歧**（与 `passTopK=0` 一致），
   仅 `techlf1` 的 `free-mine` 落点有 13 处分歧（平均 H 差 +3.73 VP）。
3. **`roundRollout.ac2Mult`（补入已建行动学院 `ac2` 的每轮 QIC 特殊行动 NPV）**：
   - 发现 `roundHorizonValue` 计入了 `art-pwt`、`tech9`、`advtech` 特殊片与飞船，但漏掉了建筑类每轮资产 `ac2`（`position.ts:325` 旧叶估值有此项）；
   - 补入 `ac2SpecialValue(ctx)`（内部已含 `(roundsLeft + current) × 0.6`，轮首投影点未用 `ac2`，无重复计价）后配对结果（对比 `maxLoss=20` 基线）：

   | 种子池 | 基线 VP | `ac2Mult=1.0` VP | 配对 ΔVP（桌级 SE） | 桌胜负 |
   | --- | ---: | ---: | ---: | --- |
   | 独立 `230101–230180` | 115.9000 | 116.2781 | +0.378 ± 0.230 | 7 胜 5 负 68 平 |
   | 全新 `360101–360180` | 115.8656 | 115.8656 | **0.000 ± 0.197** | 5 胜 6 负 69 平 |
   | 固定 `7001/9001/11001/12001` | 117.0406 | 117.0594 | +0.019 ± 0.394 | 9 胜 7 负 64 平（座位 25 胜 36 负） |
   | **合计（240 桌）** | **116.2688** | **116.4010** | **+0.132 ± 0.141** | **21 胜 18 负 201 平** |

   - 另测 `ac2Mult=0.7`（`230101`）为 +0.359 ± 0.222 VP（6 胜 3 负）。
   - 独立池微正未能在全新池（恰为 0.000）与固定池（+0.019）复现，三池合计与零无差异；按采纳纪律**不启用**，已完整精确撤回该开关。

验证：`@gaia/llm` typecheck、`round-rollout`/`endgame` 68 项测试与 `git diff --check` 通过；生产基线维持四池 320 桌 **116.55156 VP**。
跑批目录：`goal-ac2m07-230101`、`goal-ac2m10-230101`、`goal-ac2m10-360101`、`goal-ac2m10-fixed-{7001,9001,11001,12001}`。

### 推演内免费矿分叉与 R1–R2 开局计划一致性消融（独立池假阳性，扩样后均不采纳，已撤回）

针对 `round-rollout.ts` 内部推演与根策略的两处口径差异，在 `maxLoss=20` 基线上做单变量三池配对（各池 80 桌）：

1. **`freeMineBranch=3`（推演内遇 `techlf1` 免费矿 pending 时，对前 3 落点分叉续演而非仅走静态首选）**：
   - 独立 `230101`：+0.297 ± 0.455 VP（桌级 11 胜 10 负，科研 +0.147）；
   - 全新 `360101`：**−0.063 ± 0.443 VP**（桌级 8 胜 11 负，矿 −0.094）；
   - 固定 `fixed80`：+0.013 ± 0.323 VP（桌级 8 胜 5 负）；
   - **三池 240 桌合计 +0.082 ± 0.240 VP**，耗时 +4%——未复现，不采纳。
2. **`rolloutOpeningPlan=true`（R1–R2 推演内第 2、3 手的 `branch=3` 预筛套用 `adjustOpeningPlan` 重排，与根节点一致）**：
   - 独立 `230101`：+0.338 ± 0.686 VP（桌级 25 胜 17 负，科研 +0.113）；
   - 全新 `360101`：**−0.434 ± 0.661 VP**（桌级 17 胜 22 负）；
   - 固定 `fixed80`：**−0.047 ± 0.702 VP**（桌级 20 胜 20 负，科研 −0.138）；
   - **三池 240 桌合计 −0.048 ± 0.414 VP**，耗时 +19%——未复现且拖慢速度，不采纳。

**方法论记录**：本轮两个候选（连同上轮 `ac2Mult`）在独立 80 局上均出现 +0.30~0.38 VP 的点估计假阳性，扩样到 `360101`/`fixed80` 后全部归零或转负；
再次确认**必须三池一致正向才采纳，禁止凭单池 +0.3 VP 级结果上线**。
两项开关与临时重构均已完整精确撤回（`settleAfterMain`、`rolloutFrom`、`reevaluateWithRoundRollout` 逐字还原）；
`@gaia/llm` typecheck、68 项相关测试与 `git diff --check` 通过，生产基线维持四池 320 桌 **116.55156 VP**。
跑批目录：`goal-fmbranch3-{230101,360101,fixed-*}`、`goal-rollplan-{230101,360101,fixed-*}`。

### 零决策变化的引擎/AI 克隆与坐标解析提速（整体提速 52%，决策完全等价）

在小幅估值修补进入单池噪声区后，用 V8 CPU profiler（`--cpu-prof` 跑 `230101–230104` 共 4 局）定位真实热点并做纯工程提速：

1. **热点定位**：原生 `structuredClone` 占 **39.15%** 总 CPU（每局上万次全图深拷贝），`parseHexKey`（`split(',').map(Number)` 三次分配）占 **4.17%**，联邦路径与距离计算合计约 15%。
2. **优化内容（不改任何决策逻辑与权重）**：
   - 新增 `packages/engine/src/clone.ts`：`cloneState(state)` 按 `GameState` JSON schema 显式深拷贝（含 `config`/`preset`、全部 `PendingDecision` 分支、保留显式 `undefined` 键），
     替换 `apply.ts` 全部 3 处及 `heuristic2`（`values.ts`/`score.ts`/`lookahead.ts`/`position.ts`）全部 23 处 `structuredClone`；包根 `index.ts` 导出 `cloneState`。
   - `hex.ts` `parseHexKey`：改为有界（8192 项）打包整数缓存 + `indexOf/slice` 解析，消除 `split/map` 数组分配，仍返回全新 `{q,r}` 对象供调用方安全修改。
3. **回归与等价性验证**：
   - 新增 `packages/engine/test/clone.test.ts`（3 项：全 pending 分支/显式 undefined/preset 与 `structuredClone` 逐键等价及深层修改隔离、120 步真实对局输入不可变、坐标缓存防污染）；
   - 全仓 typecheck、**67 文件 1,030 项测试**（engine 306 / llm 430 / protocol 7 / server 55 / web 232）与 `git diff --check` 全部通过；
   - `230101–230104` 四局终分 `[[128,136,135,130],[98,123,105,123],[108,130,124,133],[112,113,72,110]]` 与优化前逐座位完全一致；
   - `230101–230120` 共 20 桌 80 座与 `goal-maxloss20-230101` 基线逐桌比对终分与全部画像：**0 差异**。
4. **提速效果**：
   - 同 `--cpu-prof` 条件下 4 局采样时间 **22,517ms → 13,900ms（−38.3%）**；无 profiler 4 局 **12,870ms**；
   - 20 桌跑批单局均时 **5,167ms → 2,482ms（提速 52.0%，2.08×）**，最慢局 6,197ms；20 局 4 进程墙钟时间约 40s → **16.4s**。
   - `AGENTS.md` 已补充 `cloneState` 新增嵌套可变字段须同步的不变量。后续同等时间内可跑双倍样本或检验更深仿真预算。

### 联邦几何常数优化与正式采纳 `roundRollout.depth=3`（四池 320 桌 +1.339 VP）

1. **联邦几何零差异提速**：
   - 剖析显示 `satellitePath`/`connectedComponents` 的 `queue.shift()`、`federationTopologyKey` 全图字符串拼接（且每状态重复算两次）、以及 512 项拓扑缓存冲刷占主要开销；
   - 优化：两处 BFS 改索引指针；拓扑键按 `GameState` 加 `WeakMap` 缓存并仅编码非惰性格（`pv>0 || inFed || placeable`，保留 `pv/inFed/placeable/isEmpty` 精确位段，无哈希碰撞）；`TOPOLOGY_SHAPES_CACHE` 512 → **4096**；
   - `230101–230120` 20 桌 80 座与基线终分/画像 **0 差异**，单局均时 2482ms → **2448ms**（较本 goal 原始基线 5167ms 累计 **−52.6%**）。
2. **利用提速预算复检 `maxLoss=20` 下的推演深度与分支宽度**（独立 80 局 `230101–230180`，基线 115.9000 VP）：
   - `branch=4`：**−0.700 ± 1.055 VP**（115.2000，桌级 39 胜 38 负），维持 `3`；
   - **`depth=3`**：此前在 `maxLoss=8` 下测为 −0.04（铺垫根候选被护栏跳过，多一手无用）；在 `maxLoss=20` 放入铺垫根候选后，第 3 手续演让「资源 → 建矿 → 升站/登船 → 成联」四手链得以兑现，四池全部正向：

   | 种子池 | 桌数 | `depth=2` VP | `depth=3` VP | 配对 ΔVP（桌级 SE） | 桌胜负 | Δ联邦 / Δ船 / Δ科研 / Δ高级片 |
   | --- | ---: | ---: | ---: | ---: | ---: | --- |
   | 独立 `230101–230180` | 80 | 115.9000 | **117.8031** | +1.903 ± 1.061 | 44 胜 35 负 1 平 | −0.003 / +0.109 / +0.272 / +0.031 |
   | 全新 `360101–360180` | 80 | 115.8656 | **116.9781** | +1.113 ± 1.007 | 44 胜 33 负 3 平 | +0.050 / +0.169 / +0.353 / +0.047 |
   | 全新 `470101–470180` | 80 | 117.4000 | **118.4938** | +1.094 ± 1.135 | 38 胜 42 负 | +0.025 / +0.025 / −0.216 / +0.031 |
   | 固定 `7001/9001/11001/12001` | 80 | 117.0406 | **119.0625** | +2.022 ± 1.071 | 42 胜 38 负 | +0.047 / +0.066 / +0.003 / +0.016 |
   | **合计** | **320** | **116.55156** | **118.08437** | **+1.339 ± 0.533** | **168 胜 148 负 4 平** | **+0.030 / +0.092 / +0.103 / +0.031** |

   - 矿数 +0.034、R3 联邦 +0.012、R3 科技片 +0.013 同步上升；单局均时 **4046ms**（仍快于提速前 `depth=2` 的 4923ms；仅已知特殊慢尾种子 `230112` 达 57.0s，其余 79 局均 ≤ 7.6s）。
3. **正式采纳**：`EVAL_OVERRIDES.lookahead.roundRollout = { enabled: true, minRound: 1, depth: 3, mineAssetMult: 0.5, maxLoss: 20 }`；
   `round-rollout.test.ts` 补充 `depth === 3` 生产断言；全仓 typecheck、67 文件 **1,030 项测试**与 `git diff --check` 全部通过，`AGENTS.md` 已同步。
   相对本 goal 起点独立池（105.91875）累计提升 **+11.88 VP**。
跑批目录：`goal-fedopt-smoke-230101`、`goal-m20branch4-230101`、`goal-m20depth3-{230101,360101,470101,fixed-*}`。

补充：生产切换 `depth=3` 后，`round-rollout.test.ts` 的 `maxLoss` 真实重放案例改用 `createEvalPlugin` 固定 `depth=2` 重放前 59 步（与 `depth` 解耦，仍精确复现 R1 Xenos 局面），`depth === 3` 由生产配置断言独立守护；修正后全仓 67 文件 **1,030 项测试**全部通过。

### 慢尾种子 `230112` 剖析与联邦连通常数优化（53.3s → 38.2s，80 座零差异）

1. **病因定位**：`230112`（种族 Tinkeroids/Lantids/Moweyds/Ivits）在 `depth=3` 下耗时 53.3s（其余 79 局 ≤7.6s）。
   剖析显示 **77%（41.2s）** 耗在 `endgameValue → cheapestFederation → computeFederationShapes`：
   AI 伊维茨在 R5/R6 未入邦分量达 9/12 个（加既有联邦组共 10/13 组），触发大分量两两/子集枚举；
   而真人 Ivits 在 R4 平均仅 3 个空间站、1–3 个分量（贴邻既有联邦放站直接并入）。
2. **零输出变化优化**：
   - `minimizeSatellites`：将 `planets ∪ sats` 映射为局部整数下标，用 `Uint32Array` 代际戳 + `Int32Array` 队列替代字符串 `Set/Map` 的逐边 4 次哈希查找（卫星试删序与返回集插入序完全不变）；
   - 新增 `createGroupPairPath`：同一起点组只跑一次 BFS（他组非空格星球仅作终端叶子、不扩展邻边），各组首个命中节点与 `prev` 回溯链与逐组 `satellitePath` 完全一致。
3. **验证与效果**：`230112` 终分 `[129,124,107,141]` 不变，单局 53.3s → **38.2s（−28.3%）**；
   `230101–230120` 共 20 桌 80 座与 `depth=3` 基线终分/画像 **0 差异**；全仓 typecheck、67 文件 **1,030 项测试**与 `git diff --check` 通过。
4. **顺带发现的估值假设（待验证）**：AI 伊维茨乱撒孤立空间站源于 `roundHorizonValue` 用 `ownComponents(excludeFedAdjacent:true)` 的 `pvs[0]/7` 计扩建进度，
   漏掉了引擎规则中**老联邦已有电力 `basePv` 直接计入下一枚 `7×(held+1)` 门槛**（贴邻放站 0 卫星 +1 PV）。
跑批目录：`goal-fedopt2-smoke-230101`。

### 伊维茨 `basePv` 扩建进度估值消融（80 Ivits 定向座位 −1.54 VP，已撤回）与单族定向跑批工具

1. **新工具 `reference/harness/goal-faction-bench.ts`**：支持 `--faction <id> --games N --processes K --seed-base S --out DIR`，
   每局将指定族放在 `seed % 4` 座位、其余 3 座从剩余 17 族按种子抽取，复用正式 `gameRecord` 画像格式并读取 `GAIA_TUNE_EVAL`；
   解决随机 18 族下 80 局仅 ~18 个目标族座位、单族改动被全桌噪声淹没的问题（80 局即得 80 个目标族样本，同时保留全桌配对）。
2. **`roundRollout.ivitsBasePvMult=1.0`（负结果，已撤回）**：
   - 假设：伊维茨扩建下一枚标记需 `7×(held+1)` 总电力，贴邻老联邦放站可 0 卫星 +1 `basePv`，但原 `roundHorizonValue` 只按未入邦 `pvs[0]/7` 计进度；
   - 在全新池 `580101–580180`（80 个 Ivits 座位）配对：Ivits 本人 VP 118.862 → 117.325（**−1.538 ± 1.452 VP**，18 胜 26 负 36 平；联邦 −0.013、矿 −0.050、科研 −0.050）；
   - **证伪原因**：以 `7×(held+1)` 为分母的进度比在**成联当手（`held` 1→2，分母 14→21）从 14/14 跌回 14/21**，反而惩罚成联；未成联时的大额常数项亦扭曲扩张与拿板比较。已完整精确撤回该开关。

验证：`@gaia/llm` typecheck、68 项相关测试与 `git diff --check` 通过；生产基线维持四池 320 桌 **118.08437 VP**。
跑批目录：`goal-ivits-base0-580101`、`goal-ivits-base1-580101`。

### Nevlas 人机行为审计（维持封板边界）与 `depth=3` 下 `margin` / `maxLoss` 复检（维持现配置）

1. **Nevlas 人机行为对照**（`goal-nevlas-audit.ts`：真人 78 桌中 25 席 vs 当前生产 AI 定向 10 席，工具 `goal-faction-bench.ts` 同构抽法）：
   - 建 PI 比例：真人 **84%（均 R4.32）** vs AI **30%**；公共魔力格：真人 **5.44 次/局** vs AI **1.00 次**；船载魔力格：真人 **4.40 次** vs AI **0.30 次**；
   - `nevlas-pw-k`（III 区 1 豆换 1 知识）：真人仅 **0.16 次/局**，AI 高达 **13.60 次/局**！
   - **机制解释**：未建 PI 时 `R.knowledge(2.5) > R.powerToken(2.0) > R.spendPower(1.8)`，静态分 +0.5、叶估值库存差 +0.7，前瞻每换 1 次显示“净赚 +1.34”，导致持闸阶段反复清空 III 区；
   - **边界确认（不重开）**：日志第 1081–1084 行早已实测**禁用 `nevlas-pw-k` 使 Nevlas 合计 VP −178**（未建 PI 时依赖其补科研），并明确“**不惩罚、不限制该能力**”；全局资源单价调整亦已封板。归档该行为特征供后续参考，不做单族限制。
2. **`depth=3` 生产基线（独立池 `230101–230180` = 117.8031 VP）上的两项零代码复检**：
   - **`roundRollout.margin=1`**：117.4469（**−0.356 ± 1.043 VP**，桌级 40 胜 36 负 4 平，联邦 −0.044、科研 −0.097）——维持 `2`；
   - **`roundRollout.maxLoss=30`**：117.2344（**−0.569 ± 0.990 VP**，座位 134 胜 155 负，桌级 37 胜 37 负 6 平，科研 −0.059）——即便 `depth=3` 已消除压船副作用，继续放宽护栏仍伤科研与均分，维持 `20`。

生产代码零改动，`git diff --check` 通过；四池 320 桌基线维持 **118.08437 VP**。
跑批目录：`goal-d3margin1-230101`、`goal-d3maxloss30-230101`。

### `depth=3` 生产版 78 桌真人 R4 接管复测与 R4→R5 轮首口径消融（均不采纳，已撤回）

1. **78 桌真人 R4 接管逐桶复测**（`goal-r4-vp-sources.ts`，4 分片并行 82s；对比 `depth=2` 与真人原局，R4–R6 轮中过程 VP/座）：
   - `depth=3` 接管总过程分由 `depth=2` 的 **71.91 升至 72.86（+0.96 VP）**（真人 93.54）；
   - 其中飞船 VP 格 **8.82 VP**（真人 8.79，`depth=2` 为 8.55）已完全追平真人；联邦票面 14.07（+0.50 vs d2）、科技片 12.56（+0.40）、Pass 16.14（+0.12）均改善；
   - 剩余差距仍集中在联邦票面（−12.97）、轮次计分（−7.22，含 `score1` 改造步在 AI 侧归入 `triggerVp` 的口径差约 3 分）与科技片（−6.51）。
2. **两项收官/边界消融**（独立 80 局 `230101–230180`，对比 `depth=3` 基线 117.8031 VP）：
   - **`roundRollout.closingHorizon=true`（轮首估值在 `round >= endgameFromRound(5)` 即复用 `closingValue`，消除 R4→R5 余料定价断层）**：
     **−0.844 ± 0.656 VP**（116.9594，桌级 34 胜 43 负；联邦 −0.056、科研 −0.119、矿 −0.103）。
     原因：`closingValue` 不奖励 R5 多手发展，提前到 R4 轮末启用会让 R4 过早停止建设与科研；维持仅 R6 复用，已完整撤回该开关。
   - **`leaf.endgameActionWeight=0.3`**：**−0.625 ± 0.413 VP**（117.1781，桌级 34 胜 44 负）；
     结合此前 `0.1`（+0.069 中性），确认 **`0.2` 为 `(0.1, 0.2, 0.3)` 峰值**，维持不变。

验证：`@gaia/llm` typecheck、68 项相关测试与 `git diff --check` 通过；四池 320 桌生产基线维持 **118.08437 VP**。
跑批目录：`goal-closehor-230101`、`goal-egaw03-230101`；接管明细 `bench/out/goal-r4-vp-sources-d3.jsonl`。

### 正式采纳：收官余矿 `o-t` 筹资成联报价 `leaf.endgameOreSatelliteMult=1`（四池 320 桌 +0.312 VP）

1. **盲区审计**（`goal-r5-ot-fed-audit.ts`，15 局自对弈共 749 次 R5 决策）：
   - 88 次版图上已存在合法联邦形状（卫星数 ≤ 库存上限）但当前循环魔豆不足；其中 **75 次（10% 的 R5 决策）在 R6 收入后余矿足以用 `o-t` 补足全部卫星费**；
   - 原 `endgameValue` 仅以 `federationSatelliteBudget`（循环碗豆数）查询报价，将这些可筹资成联的机会直接记为 `fed = 0`（例如 `230102 R5` Nevlas 已有 6 卫星形状、当前 0 豆，R6 收入 +11 矿 +2 豆，仅需 4 次 `o-t` 即可成联）；
   - `payment.ts` 的 `fundFederation` 此前也只在 R6 触发，R5 完全看不到该路径。
2. **实现**：
   - 新增 `leaf.endgameOreSatelliteMult`（`BASE_CFG` 默认 0，生产设为 **1**），作为可选参数贯通 `endgameValue` 与 `closingValue`；
   - 当常规魔豆预算不足时，调用同一 `federationQuoteFor(root)(state, seat, Infinity)`（**完全复用已缓存的拓扑最少卫星数，零额外形状枚举**），
     若 `p.resources.ore >= missing`，按 `票面VP + 当轮成联计分 − 已有豆弃置成本 − missing/3` 计入联邦净收益（自动排除 `sats=11~15` 的亏本路线）。
3. **四池 320 桌严格配对**（对比 `depth=3` 基线 118.08437 VP）：

   | 种子池 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负 | Δ联邦 / Δ高级片 |
   | --- | ---: | ---: | ---: | ---: | --- |
   | 独立 `230101–230180` | 117.8031 | **118.3469** | +0.544 ± 0.353 | 31 胜 32 负 17 平 | +0.019 / +0.031 |
   | 全新 `360101–360180` | 116.9781 | **117.6312** | +0.653 ± 0.370 | 37 胜 19 负 24 平 | +0.047 / +0.034 |
   | 全新 `470101–470180` | 118.4938 | 118.4938 | 0.000 ± 0.379 | 33 胜 33 负 14 平 | +0.006 / +0.003 |
   | 固定 `7001/9001/11001/12001` | 119.0625 | **119.2094** | +0.147 ± 0.438 | 33 胜 34 负 13 平 | +0.034 / +0.019 |
   | **合计** | **118.08437** | **118.42031** | **+0.312 ± 0.193** | **134 胜 118 负 68 平** | **+0.027 / +0.022** |

   - **四池普通联邦与高级片全部非负且总体齐升**；**78 桌真人 R4 接管**过程分 **+0.087 VP**（联邦票面 +0.240）；
   - 单局均时 4046ms → **4027ms（零开销）**。
4. **回归与全仓验证**：`endgame.test.ts` 新增手术构造回归（学院 3PV+实验室 2PV 与贸易站 2PV 两簇间距 2 卫星、0 循环豆：验证关闭时 `fed=0`、2 矿 `o-t` 时净增 `8−2/3`、1 矿不足不计、1 豆+1 矿净增 `8−1/3`、生产默认开启）；
   全仓 typecheck、67 文件 **1,031 项测试**与 `git diff --check` 全部通过，`AGENTS.md` 已同步新基线。
   相对本 goal 起点独立池（105.91875）累计提升 **+12.43 VP**。
跑批目录：`goal-oresat1-{230101,360101,470101,fixed-*}`；接管明细 `bench/out/goal-r4-vp-sources-os1.jsonl`。

### R1–R4 轮首 `o-t` 审计（不引入）与 R6 科研预算充能折分消融（三池中性，已撤回）

1. **R1–R4 轮首估值 `o-t` 筹资审计**（`goal-horizon-ot-audit.ts`，10 局共 802 个 R2–R4 Pass 轮首投影点）：
   - 87 次几何上有联邦形状但循环魔豆不足，81 次余矿（含下轮收入）可 `o-t` 补足；但**其中 73 次需 ≥5 颗卫星**（仅 8 次 ≤4 颗）；
   - 前期矿价 `R.ore=2.5` 下多卫星 `o-t` 成联为负收益，而 R6 矿价仅 1/3 故 `endgameOreSatelliteMult=1` 有效——不在 R1–R4 引入该报价。
2. **`leaf.endgameChargeBudgetMult=1.0`（R6 多级科研预算计入各轨 L3 +4 / `eco L5` +6 一次性充能的终局烧脑折钱价值）**：
   - 审计 `goal-r6-budget-audit.ts`（15 局 864 次 R6 决策）：`nav L5` 合法仅 1 次（不值得补失落星子项），`eco L5` 合法 34 次（3.9%）；
   - 实现复用引擎 `previewActionCharge`（含 Nevlas PI 双倍、Taklons 脑石、II 区成对烧脑与 30 钱上限，按累计充能增量计价），配对结果（对比 `endgameOreSatelliteMult=1` 生产基线）：
     - 独立 `230101`：+0.138 ± 0.160 VP（桌级 15 胜 9 负）；
     - 全新 `360101`：**+0.013 ± 0.091 VP**（桌级 5 胜 8 负）；
     - 固定 `fixed80`：**−0.081 ± 0.085 VP**（桌级 10 胜 10 负）；
     - **三池 240 桌合计 +0.023 ± 0.067 VP**（与零无差异），耗时零变化。
   - 未复现，**不采纳**；已将 `endgameChargeBudgetMult`、`remainingResearchValue`/`endgameValue`/`closingValue` 签名与 4 处调用点完整精确还原。

验证：`@gaia/llm` typecheck、69 项相关测试与 `git diff --check` 通过；四池 320 桌生产基线维持 **118.42031 VP**。
跑批目录：`goal-chgbudget1-{230101,360101,fixed-*}`。

### R5–R6 收官「补 QIC → 新解锁飞船计分/购片/重结算格」两段链（`closingQicShipChainMult=1`，四池中性，已撤回）

1. **假设与审计**：R5–R6 收官分支 `cash-out` 只看单步 `closingValue`，若先走 `ship-2c1q` / `ac2` / `advtech3` 补 1 QIC 解锁此前付不起的
   `ship-vp-per-tech` / `ship-vp-per-planet` / `ship-tech-tile` / `ship-rescore-fed`，单步静态分与终值可能低估这两手链。
   探针审计（15 局 1,627 次 R5–R6 决策）：295 次（18.1%）存在补 QIC 可解锁的船格，其中 90 次（5.5%）两段真实结算优于当前选择（平均差 +3.73 VP）。
2. **实现**：新增 `lookahead.closingQicShipChainMult`（`BASE_CFG` 默认 0，候选设 1），在 `lookahead.ts` 收官分支对 `ship-2c1q`/`ac2`/`advtech3`
   调用 `bestClosingQicShipFollowUp`，只展开「原 QIC 库存付不起、补豆后新解锁」的四个计分/购片船格，结清充能与拿板 pending 后用 `closingValue` 计价。
3. **四池 320 桌严格配对**（对比 `endgameOreSatelliteMult=1` 生产基线 118.42031 VP）：

   | 种子池 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负 | Δ联邦 / Δ高级片 |
   | --- | ---: | ---: | ---: | ---: | --- |
   | 独立 `230101–230180` | 118.3469 | 118.4781 | +0.131 ± 0.224 | 21 胜 15 负 | +0.003 / +0.000 |
   | 全新 `360101–360180` | 117.6312 | 117.6250 | −0.006 ± 0.199 | 22 胜 13 负 | −0.003 / −0.006 |
   | 全新 `470101–470180` | 118.4938 | 118.6156 | +0.122 ± 0.198 | 17 胜 14 负 | −0.006 / +0.016 |
   | 固定 `7001/9001/11001/12001` | 119.2094 | 119.3562 | +0.147 ± 0.242 | 18 胜 17 负 | +0.003 / +0.016 |
   | **合计** | **118.42031** | **118.49469** | **+0.074 ± 0.108** | **78 胜 59 负** | **−0.001 / +0.006** |

   - 单局均时 3990ms，与基线持平；ΔVP 远小于桌级噪声，且 `360101` 微负，不满足多池一致正向门槛。
4. **原因与处置**：原收官分支 `closingValue` 本身已在叶值中纳入暮光号重结算与两处 2 QIC 船格的 QIC 预算分配，
   补 QIC 再点船格的净差在多数场景已被静态分/现有叶值近似覆盖，真实可剥削样本极少（且被对手抢槽抵消）。
   **不采纳**；已精确撤回 `cfg.ts`、`resource-chain.ts`、`lookahead.ts` 三处改动。

跑批目录：`goal-closeqic1-{230101,360101,470101,fixed-*}`。

### 人机 R1–R3 逐轮效果同口径对账与轮末推进 `depth=4` / `trackDiverseRoots` 消融（均负向，已撤回）

1. **审计口径勘误与交叉验证**（脚本 `goal-human-r1r3.py`、`goal-ai-r1r3-effects.ts`、`goal-r2-mine-inspect.ts`、`goal-rollout-h-audit.ts`）：
   - 旧 `goal-r2-ore-audit.ts` 的 `affordable?!` 系把不同星球的 `min(ore)` 与 `min(qic)` 分开取最小值导致的误报；引擎 `enumerateBuildMine` 无漏枚举。
   - BGA 日志中 `notifyAction`（船格/公共格）后的 `notifyBuild/Upgrade/Research` 是同一手的效果，且登船 `notifyGeneric` 不带 `playerId`；
     按**实际效果**去重后，真人 R1–R3 累加科研 6.81 + 起始 ≈ 7.51、eco ≈ 0.89、nav ≈ 2.24、terra ≈ 1.43，与 R4 快照逐格吻合。
   - **R1 关键差异（每座）**：
     - 升 TS（真人 1.369 vs AI 1.250）与升 Lab（0.814 vs 0.775）**基本一致**；
     - 差距全在额外扩张与魔力周转：建矿 **2.186 vs 0.850**、登船 **1.362 vs 0.762**、船格 **1.151 vs 0.500**、公共格 **0.926 vs 0.575**、启动盖亚 **0.330 vs 0.000**；
     - R1 科技片：真人 `tech9` **0.359**、`tech1` **0.237**、`techlf2` **0.109**、`techlf3` **0.106**，AI `tech8` **0.412**、`tech6` **0.300**、`tech9` 仅 **0.013**、`techlf2/3` 为 **0**；
     - R1 推进片：真人 `booster5` **0.135**、`booster4` **0.112**、`boosterlf4` **0.087**，AI `booster5` 仅 **0.013**、`boosterlf4` 为 **0**，而 `booster10`（+4钱）0.125 vs 0.038、`boosterlf3`（+3钱）0.113 vs 0.016；
     - R1 升轨：真人 `nav` **1.074** vs AI **0.112**，AI 将 **1.037** 次投给 `eco`、0.524 次投给 `sci`；
     - R3 Pass 时 AI 积压 **6.53 钱 / 1.14 矿 / 1.98 知**（真人 2.68 / 0.75 / 0.94），R4 初积压 **12.45 钱 / 7.06 知**，版图矿仅 **3.22**（真人 4.86）。
   - 引擎普通族起始 `gaiaformers = 0`，须推 `gaia L1` 才获得首台改造机；而 `position.ts:390` 计 `(total-lost)*R.gaiaformer`，`roundHorizonValue` 的 `stock` 漏算改造机。
   - 历史静态权重封板复核：`tech9ActionMult=2`、`setupSpecialMult=2`、`passSpecialRealMult=1`、`rangePassiveMult=1`、`creditGlutDiscount`、`oreScarcity` 均已在旧版证伪，不重开。
2. **`roundRollout.depth=4`（零代码改动，独立 80 局 `230101`，对比基线 118.346875 VP）**：
   - **−0.369 VP**（117.978125；联邦 +0.022、船 +0.138、R3 高级 +0.028，但**科研级数 −0.284**、R3 科技 −0.016）；
   - 单局均时约 6.0s（`depth=3` 约 4.0s）。**不采纳**。
3. **`roundRollout.trackDiverseRoots=true`（保留原前 4 根，为每条缺席科研轨追加至多 1 个静态最优根，仍受 `maxLoss=20` 约束）**：
   - 探针 `goal-track-root-audit.ts`（15 局 60 座、1,691 次 R1–R4 主决策）：追加根在护栏内翻盘 **55 次**（`gaia` 23 次均差 +7.03、`terra` 7 次、`int` 8 次、`eco` 9 次、`nav` 6 次），约 80% 追加根被 `maxLoss` 前置拦截；
   - 但独立 80 局实测 **−0.591 VP**（117.75625；联邦 +0.034、船 +0.022，**科研级数同样 −0.284**）。**不采纳**，已精确撤回开关与测试。
4. **共同负向机理（重要结论）**：`dedupeRoots`（科研 −0.278）、`depth=4`（−0.284）、`trackDiverseRoots`（−0.284）呈现同一指纹——
   只要扩大 `roundRollout` 推翻单步前瞻的权限，就会让更粗糙的 `roundHorizonValue`（H）覆盖更准的 `evaluateState`：
   H 相比 `position.ts` 漏算了 `gaiaformer` 资产、PI 每轮价值、TS 建筑资产与 `leechPotential`，且把已含全期 NPV 的 `special/trigger/passive` 科技片再乘 `0.5`（`tech9` 在 H 中仅剩名义值 `0.6×0.5=0.3×`，而 `tech8` 收入计 `0.85×`）。
   翻盘样本的单步损失普遍达 14–19.6 VP，属于 H 近似偏差被放大，而非真实多手收益。**后续不再扩大 `roundRollout` 深度/根集合；若改 H，应先补齐与 `position.ts` 的真实资产口径差并单独验证。**

验证：`@gaia/llm` typecheck、`round-rollout.test.ts`（5 项）与 `git diff --check` 通过；四池 320 桌生产基线维持 **118.42031 VP**。
跑批目录：`goal-d4-230101`、`goal-tdiv1-230101`。

### 轮首估值改造机库存口径补齐 `roundRollout.gaiaformerStockMult=1`（独立池微负，已撤回）

- **假设**：`position.ts:390` 将 `(gaiaformers.total - gaiaformers.lost) * R.gaiaformer` 计入库存，而 `roundHorizonValue` 漏算，
  导致 `gaia L1/L3` 拿改造机记 0 分、小行星建矿报废改造机零成本。
- **实现**：新增 `roundRollout.gaiaformerStockMult`（`BASE_CFG` 默认 0，候选设 1），计入 `stock` 并随 `stockMult` 缩放；
  配手术回归（`total=2, lost=1` 时 H 净差恰为 `R.gaiaformer × stockMult = 2.4`）。
- **独立 80 局 `230101` 配对**：118.13125 vs 基线 118.346875，**−0.216 VP**（联邦 +0.019、科研 +0.031、船 +0.013、R3 科技 −0.013）。
- 未达独立池正向门槛，**不采纳**，已精确撤回开关与测试；四池 320 桌生产基线维持 **118.42031 VP**。

跑批目录：`goal-gfstock1-230101`。

### 收官「R6 一手建设成联」报价 `leaf.endgameBuildFederationMult=1`（独立池负向，已撤回）与收官追联邦边界确认

1. **按族差距定位**（AI 四池 320 桌 1,280 座 vs 真人 78 桌 312 座）：
   - AI 内部垫底族为 **Taklons 106.25**（真人 168.44）与 **Nevlas 106.99**（真人 160.70），其次 Darkanians 111.02 / Itars 112.34 / Baltaks 112.80 / Terrans 111.68；
   - 复核日志 2084–2110、5457–5460 行：Taklons/Nevlas 的早 PI、gaia/terra 反事实、脑石库存与 R1–R4 免费兑换桥均已封板，不重开。
2. **盲区审计**（`goal-r6-build-fed-audit.ts`）：
   - `endgameValue` 只对**已建建筑**调用 `quote`，不模拟「R6 再建 1 矿 / 升 1 站补足 7 PV 成联」；
   - 自对弈 15 局 763 个 R5 投影点中，无现成联邦但有「R6 一手可付建设即成联」共 **52 次（9.2%），全部正收益，均差 +10.46 VP**；
   - 真人 R4 接管 15 桌 832 个投影点中共 **44 次（8.4%），均差 +10.13 VP**。
3. **实现**：新增 `leaf.endgameBuildFederationMult`（`BASE_CFG` 默认 0，候选设 1），在 `fed === 0` 时对距己方建筑 ≤2 格的至多 6 个可付
   `build-mine` / `upgrade→ts` 真实 apply 并复用拓扑缓存 `quote`，按 `afterFed + cashOutVp 差值 − 船格 QIC 机会成本` 计入；
   同时在 R5→R6 投影中补结 `gaiaProjectsInProgress` 转化与 `roundAbilityUsed` 刷新。配手术回归（6 PV 连通簇 + 母星 1 矿 2 钱建矿，R6 净增恰 `12 − 1 = 11`）。
4. **独立 80 局 `230101` 配对**：117.971875 vs 基线 118.346875，**−0.375 VP**（联邦 +0.019、科研 −0.081），单局耗时基本持平。
   **不采纳**，已精确撤回全部改动与测试。
5. **元结论（重要边界）**：近期 `depth=4`（−0.369，联邦 +0.022）、`trackDiverseRoots`（−0.591，联邦 +0.034）、`gaiaformerStockMult`（−0.216，联邦 +0.019）、
   `endgameBuildFederationMult`（−0.375，联邦 +0.019）呈现完全一致的方向——**任何让 R5–R6 为假想联邦多留资源/多铺第 6 电的改动，联邦数都微升约 +0.02，
   但总分稳定损失 0.2–0.6 VP**。原因是自对弈中下轮落点与 12 分标记会被争抢，而让渡当轮确定的科研里程碑、高级片与轮次计分是确定性损失。
   当前生产配置在「收官成联 vs 科研/节奏」上已处于局部最优，**不再从 R5–R6 联邦远期报价方向追加乐观项**。

验证：`@gaia/llm` typecheck、69 项相关测试与 `git diff --check` 通过；四池 320 桌生产基线维持 **118.42031 VP**。
跑批目录：`goal-buildfed1-230101`。

### 人机 12 个船格逐项使用与命中率审计，及引擎地图几何/克隆提速（零决策差异）

1. **BGA `actionId` 30–41 船格映射实证**：`30=ship-rescore-fed`、`31=ship-vp-per-planet`、`32=ship-vp-per-tech`、`33=ship-2c1q`、
   `34=ship-tech-tile`、`35=ship-terraform-step`、`36=ship-asteroid-mine`、`37=ship-range3`、`38=ship-instant-gaia`、
   `39=ship-upgrade-ts-lab`、`40=ship-upgrade-mine-ts`、`41=ship-research`。
2. **人机船格使用对照**（真人 78 桌 312 座 vs AI 15 局 60 座，脚本 `goal-ai-ship-usage.ts` / `goal-ship-hit-rate.ts`）：
   - **花钱建矿格已与真人持平甚至更高**：R1–R3 `asteroid-mine` 0.433 vs 0.420、`terraform-step` 0.300 vs 0.333；
   - **缺口集中在需 III 区魔力 / 3 QIC 的高价值格**：R1–R3 `ship-tech-tile` 0.067 vs **0.606**、`ship-upgrade-mine-ts` 0.117 vs **0.519**、
     `ship-upgrade-ts-lab` 0.067 vs **0.490**、`ship-instant-gaia` 0.000 vs **0.375**；
   - **命中率归因**：`ship-upgrade-ts-lab` 合法时单步前瞻 **17/23（74%）首选、15/23 执行**——估价无误，但 60 座整局仅合法 23 次
     （真人仅 R1–R3 就用 0.49 次/座）。根因是 AI R1–R3 仅登 **1.20 艘**（暮光号仅 0.217）、且 Pass 时 III 区魔力仅 0.46（II 区卡 2.95）、QIC 仅 0.13；
     日志 5237 行已证明单纯抬登船权重只增船数不增兑现（VP 不显著），须从魔力充能周转/QIC 供给切入，且静态单价/兑换桥均已封板。
3. **CPU profile 驱动的引擎几何提速**（`node --cpu-prof` + `goal-prof-driver.ts`）：
   - 热点：`cloneState` 6.1%、`enumerateBuildMine` 5.0%、`colonizedHexes` 3.9%、`rangeSources` 3.1%、`exploreTarget` 1.9%、`rangeOf` 1.3%；
   - **优化**：
     - `map.ts` 新增 `mapKeys(map)` 与按 map 对象缓存的 `mapNeighbors(map, hex)`（`WeakMap`，setup 后键集合恒定；`hexesWithinTwo` 因测试原地 `.sort()` 保持不缓存），
       替换引擎 10 个文件中 30+ 处 `Object.keys/entries(state.map)` 分配；
     - `mine.ts` 提取 `computeMineTargetWithContext`（复用预计算 `range`），`enumerateBuildMine` 在**廉价格子属性过滤之后**按 `range + 2*qic` 剪枝
       （含 Lantids 附加矿与己方盖亚机回收豁免；公开 `computeMineTarget` 仍对不可付目标返回完整成本供 `endgamePurchase` 筹资）；
     - `ships.ts` `enumerateExploreShip` 复用预计算 `rangeSources`/`rangeOf`，暮光升 Lab 的 `enumerateTechTileChoices` 移出建筑循环；
     - `gaia.ts` `enumerateGaiaProject` 前置短路（无改造机 / gaia L0 / 循环魔力不足直接返回）；
     - `clone.ts` 全部 `[...arr]` 改为 `.slice()`（验证 `hex.federations` 有原地 `.push`，**不共享空数组**）。
   - **反优化修正**：初版把距离剪枝放在格子属性过滤之前，导致 `minDistanceToAny` 全图调用反升 3.7 倍（172→645ms），经 profile 定位后移至属性过滤之后恢复正常。
   - **零差异验证**：`230101–230104` 与慢尾 `230111–230113` 终分逐字节一致；独立池前 8 种子含镜像共 16 桌 **镜像零差异、与基线逐座位零差异（114.375 = 114.375）**；
     慢尾组耗时 44.6s → 38.6s（约 −14%）；`colonizedHexes`/`rangeSources`/`rangeOf`/`exploreTarget`/`qicBoost` 均跌出 profile 前列。
   - 全仓 typecheck、67 文件 **1,031 项测试**与 `git diff --check` 全部通过；`AGENTS.md` 已同步地图几何缓存与克隆不变量。生产基线维持 **118.42031 VP**。

跑批目录：`goal-geospeed-smoke`。

### 同开局逐手对照（`920124679` Xenos）与塔克隆脑石整块支付计价消融（`brainstoneExactCost`，不采纳，已撤回）

1. **人类 245 VP Xenos 桌 `920124679` 同 setup 复测**：
   - 当前生产版自动驾驶 Xenos 达 **156 VP / 2 联邦**（旧版曾为 76 VP / 0），全桌均值 **125.25 VP**（真人原局 171.75）。
   - **逐手对照**：真人 R1 前两手 `explore:twilight → ship-range3 → explore:rebellion`，随后叛乱号 `2c1q → 升站 → 3Q购片`、建 PI 降 6 PV 门槛、R1 组首联邦；
     AI 第 2 手时单步前瞻其实已将 `explore:twilight` 排第 1（178.5 > 升 TS 177.1），被 `roundRollout` 改选升 TS；但 AI 随后在 R1 内仍自行登暮光+日蚀并用小行星建矿（LA 244.9）。
   - **强制首手登暮光号反事实**：Xenos **156 → 107 VP**、全桌均值 **125.25 → 101.50 VP**——真人的两船链依赖特定地图与起始 QIC 组合，不可机械照搬首手（仅作机制发现）。
2. **塔克隆（Taklons）人机画像对照**（真人 78 桌中的 18 座 168.44 VP vs AI 18 局 110.28 VP，脚本 `goal-taklons-ai-audit.ts`）：
   - 双方均不抢 PI（真人 R3 前仅 4/18 建 PI，AI 0/18）；
   - 真人 R1 推进片 `booster5` 占 7/18、R1–R3 `tech9` 拿 17/18、R1 `nav` 1.22 次/座（`eco` 仅 0.22）；AI `booster5` 仅 1/18、`tech9` 为 0、R1 `eco` 1.44 次/座（`nav` 0.11）；
   - 真人高频用脑石执行 `pw3-o`（52 次）与 `taklons-pw3-3c`（31 次）；AI 则高频将 III 区脑石拼入 `power4`（14 次）/`power5`（9 次），并有 **5 次用 3 魔力脑石执行 `pw1-c`（1 魔力换 1 钱）**。
3. **候选 `charge.brainstoneExactCost=true`**：
   - 引擎 `spendPower`（`state.ts:144`）在 `cost >= 3 || bowl3 < cost` 时优先整块消耗 III 区脑石，实际损失可花魔力为 `max(3, cost.power)`；
     原 `costValue` 一律按 `cost.power * R.spendPower` 计价，低估了 `pw1-c`（0 普通豆时 1 魔力实耗 3 魔力）与 2 魔力船格的零头损耗。
   - 仅在 `costValue` 按 `max(3, cost.power)` 修正（不动 `position.ts` 叶值库存，避免双重扣减），配手术回归验证与引擎 `spendPower` 差值一致；对其余 17 族零影响。
   - **全池三池 240 桌配对**：`230101` **+0.072 VP**、`360101` **−0.022 VP**、`fixed80` **+0.059 VP**，合计 **+0.036 VP**（纯噪声）。
   - **塔克隆专属 80 座高功效配对（`580101–580180`）**：**75/80 座逐项不变**，仅 5 座改变（1 胜 4 负），塔克隆净差 **−0.412 ± 0.234 VP**（全桌均值 −0.100 VP）。
   - **结论**：R1–R4 `pw1-c` 已被剪枝，触发面极窄；R5–R6 `endgamePurchase` 中用脑石补最后 1 钱往往是为了解锁高净值行动（终局余料本就 3:1 折分），禁浪费后改花 `o-c`/`k-c` 反而更贵。**不采纳**，已精确撤回开关与测试。

验证：`@gaia/llm` typecheck、`eval-v3.test.ts`（284 项）与 `git diff --check` 通过；生产基线维持四池 320 桌 **118.42031 VP**。
跑批目录：`goal-bscost1-{230101,360101,fixed-*,tak-on,tak-off}`。

### 人机烧脑/公共格画像、终局板核查与收官 QIC 船格触发分消融（`endgameQicTriggerMult`，不采纳，已撤回）

1. **烧脑与 7 个公共魔力格人机对照**（真人 312 座 vs AI 60 座，脚本 `goal-ai-power-mix.ts`）：
   - **烧脑（`burn`）次数**：真人 R1–R4 每轮 **0.359 / 0.250 / 0.244 / 0.218**（合计 1.07/座），AI 仅 **0.050 / 0.033 / 0.050 / 0.017**（合计 0.15/座，约 1/7）；
   - AI R1/R2 末循环碗总豆数其实高于真人（5.46 / 5.09 vs 4.66 / 4.47），但 II 区滞留 2.95 / 2.73 颗，III 区仅 0.46 / 0.60；
   - **历史边界复核**：`scoreBurn` 只认单烧后落在 `(now, after]` 的公共格（`ship.burnUnlockMult` 才含船格），但单烧接船格（361 行 −1.3 VP）、
     多烧接暮光升 Lab（4795 行 −17.6 VP）、收官多烧接资源格 `closingBurnChain`（5885 行 −0.103）、推演内 `allowBurn`（5582 行 −0.081）均已证伪；
     唯一盈利的 `constructionPowerPurchase`（R2–R4 Pass 前多烧凑 `power3/4` 解锁新建矿/升级位）已在生产中，**不重开烧脑加权**。
2. **终局板核查**：`finalCount` 与 `mineFinalProgressValue` 对 `structure / structure-fed / planet-type / gaia / sector / satellite / asteroid / deep-space` 均完整；
   `pi-academy-distance` 的升级行动分增量 `final.distanceProgressMult=1` 已在日志 989/2972 行证伪（叶值 `finalRankExpectation`/`cashOutVp` 已计真实距离位次），不重开。
3. **候选 `leaf.endgameQicTriggerMult=1`（补齐 `advtechlf5` 在收官未来船格报价中的漏计）**：
   - 引擎 `ships.ts:470` 对一切 `cost.qic > 0` 的船格触发 `onQicAction`（`advtechlf5` +4 VP）；静态 `scoreShipAction` 已含 `ownedTechTriggerVp(ctx, 'qic-action')`，
     但 `endgameValue` 的火星/日蚀 2Q 计分格与暮光 3Q 重结算报价漏计该 +4 VP。
   - 实现 `qicActionTriggerVp`（与引擎 `techTriggerVp(..., 'qic-action')` 同口径）贯通 `endgameValue`/`closingValue` 及 4 处调用点，配手术回归（R6 计分格 +4、暮光重结算 +4、无片 0 差异、R5 投影 +4）。
   - **全池三池 240 桌**：`230101` **+0.053 VP**、`360101` **−0.009 VP**、`fixed80` **−0.266 VP**，合计 **−0.074 VP**（噪声）。
   - **定向高功效探针 `goal-advlf5-delta.ts`**（只跑版图含 `advtechlf5` 的局，`230101–230180` + `360101–360180` 共 47 局）：
     640 座中仅 **12 座（1.9%）**最终持有 `advtechlf5`；持有者配对 5 胜 5 负（净 −1.75 VP/座，SE 约 3.3），合规 47 桌均值仅 **+0.075 VP**（噪声）。
   - **结论**：该片持有率极低，且实际执行 QIC 船格时根静态分已含 +4 VP，未来报价修正几乎不改变决策。**不采纳**，已精确撤回开关与测试。

验证：`@gaia/llm` typecheck、69 项相关测试与 `git diff --check` 通过；生产基线维持四池 320 桌 **118.42031 VP**。
跑批目录：`goal-qictrig1-{230101,360101,fixed-*}`。

### 78 桌真人 R4 接管的分轮×分桶 VP 精确账本与 R6 绿票转化审计（纯诊断，锁定 R5 为核心出血轮）

1. **工具与口径勘误**（`reference/harness/goal-per-round-vp.ts`，4 分片并行约 87s 跑完全量 78 桌 312 座）：
   - BGA `notifyGaiaDone` 的 `players[pid].score` 是滞后快照，不能用于切分轮 VP；且 `"Income: "` 前缀通知在 `notifyGaiaDone` 之前发出，须排除出轮中过程 VP；
   - 真人侧按 `notifyScore`（`Round bonus:` / 负分蹭能）、`notifyGainResource`（`Federation token:` / `Technology:` / 紧随 `notifyGainTech` / 紧随 `notifyDiscard...[ARTIFACT]` / `actionId 31,32`）、`notifyPass` 归类；
   - AI 侧 `upgrade` / `ship-action` 拿科技片或高级片的即时 VP 会落入 `triggerVp`，**人机对比必须合并 `triggerVp + techAdvVp`**（AI 三轮合计 22.46 vs 真人 25.28，不能误读单桶差值为高级片缺口）。
2. **同 R4 局面接管的分轮过程 VP（每座均值，不含终局科研/资源/排名奖励）**：

   | 轮次 | 真人过程 VP | 当前生产 AI 过程 VP | Δ(AI − 真人) | 主要失分桶 |
   | --- | ---: | ---: | ---: | --- |
   | **R4** | 17.920 | **20.266** | **+2.346** | `roundRollout` 覆盖 R4，单轮已优于真人 |
   | **R5** | 31.208 | **23.490** | **−7.718** | 联邦票面 **−4.43**（3.27 vs 7.70）、轮次计分 **−3.84**（2.08 vs 5.93） |
   | **R6** | 45.045 | **27.859** | **−17.186** | 联邦票面 −5.88、轮次计分 −3.64、Pass −2.45、科技片+建造触发合并 −6.88 |
   | **合计** | **94.173** | **71.615** | **−22.558** | 出血点在 **R5**，R6 为 R5 版图/绿票落后的雪球放大 |

3. **R6 单轮结账健康度排除**（`goal-adv-tile-audit.ts` / `goal-r6-green-ticket.ts`）：
   - **飞船 2Q 计分格 R6 已完全持平**：AI 4.18 vs 真人 4.20 VP；
   - **R6 绿票预留冲 L5 是健康策略而非幻影 L5 bug**：R6 持有绿票却跳过高级片的座位中，
     真人接管局 **54/86（63%）** 随后在 R6 达成 L5、18 次后拿高级片、仅 **14 次（16%）** 未用；
     自对弈 40 局中 **26/37（70%）** 达成 L5，仅 5 次未用。
   - `remainingResearchValue` 将「留最后 1 枚绿票冲 `terra L5`（白拿预设标记 ≈ +18 VP）」置于 R6 高级片之上，在多数局面确实兑现。
4. **结构性结论**：结合日志 5369–5370 行（真人 R5/R6 建矿 705/661 次 vs AI 334/321 次，公共魔力格 426/498 次 vs AI 47/63 次）：
   - AI 在 R4 初铺矿基数与簇密度不足（自对弈 R4 初 3.22 矿 vs 真人 4.86），进入 R5 后 `closingValue` 只奖励当轮即可达 7 PV 的成联，
     导致 R5 建设量与成联数断崖下跌，进入 R6 时最大未入联分量仅约 2.18 PV，无法像真人一样在 R6 用公共格/船格补矿凑 7 PV 成联或抢终局位次，只能按 3:1 折现余料。
   - 已封板边界提醒：`maxRound=5/6 + closingMaxLoss + diverseRoots`（5406 行 +0.069 且耗时翻倍；`maxRound=5` 在 5772 行复检 −0.450 VP）、`endgameBuildFederationMult`（−0.375）、`closingFedChainMult`（−0.05）均已证伪；
     下一轮若攻 R5，须聚焦**不改全局权重、不放开冻结对手深搜**的 R5 多手建设/成簇可执行性诊断。

### R5 建设→成联链复跑归因：人机资源分布差导致「真人局面漏算、自对弈无米下锅」

- 在当前生产版（118.42031 VP）上复跑 `goal-r5-fed-chain.ts`（15 桌真人 R4 接管局的 R5，733 个无现成联邦决策点）：
  - `miss1`（一手建设即可 R5 当轮成联但未选）**9 次，均差 +8.04 VP**（3 次被剪枝）；
  - `miss2`（两手建设成联）**32 次，均差 +16.63 VP**；
  - 典型样本均为**资源富余局面**：如 `916919574 R5 Nevlas` 手握 **15 矿 13 钱**、`917119165 R5 Ivits` 手握 **9 矿 16 钱 2Q**、`916704996 R5 Gleens` 手握 **9 矿 8 钱 9 知**——AI 只做一手升级便由 `closingValue` 预结 Pass，剩余矿钱闲置。
- **归因**：`closingValue` 的 R5 单步口径在「富资源+已成簇」的人类局面确实漏算多手建设成联；但在自对弈中，AI 因 R1–R4 铺矿少（R4 初 3.22 vs 真人 4.86）、矿收入低，R5 普遍缺矿少簇，
  导致 `closingFedChainMult=1`（6094 行 −0.050 VP）与 `maxRound=5`（5773 行 −0.450 VP）在自对弈缺乏正 EV 触发面、反而挤占科研与高级片节奏。
- **结论**：R5 单轮补丁无法在自对弈中独立提分；自对弈要突破 118.42 → 137.93 VP，根子仍在 **R1–R4 的版图扩张与成簇结构**（而非 R5/R6 结账）。

验证：生产代码零改动；`git diff --check` 通过，生产基线维持四池 320 桌 **118.42031 VP**。

### R1–R4 成簇与扩张估价代码复核，及 `countUnits` 零分配优化（零决策差异）

1. **R1–R4 成簇与扩张代码复核（均不重开）**：
   - `federationPlacementValue`（`score.ts:567–626`）：`touching.size === 0` 时经 `nearbyGroupPv` 把 2 格内未入联己方分量电力直接相加且不扣卫星费（`bridgeCostRate = 0`）。
     复核日志 1064 行（`bridgeCostRate=1` 扣 1–2 卫星成本：83.375 vs 85.8125 VP，首联邦卫星反升至 4.375）与 1287 行（排除 2 格非直连：79.4375 vs 81.5625 VP）——
     扣卫星成本会抑制总建设量，而 AI 核心缺口是**总建设电力体积**（R4 初总 PV 9.22 vs 真人 13.15），不是卫星单价，**不重开 `bridgeCostRate`**。
   - `roundRollout` 全部 10 个超参（含 `mineAssetMult`）已在日志 5863 行完成峰值验证并明确封板，**不再扫描**。
   - `scoringVp`（本轮全额 + 下轮折算）与 `mineFinalProgressValue`（含深空扇区、小行星、Lost Planet）口径完整。
2. **`packages/engine/src/score.ts` 零分配重写（保留，零策略变化）**：
   - 原 `countUnits(state, idx, 'mine')` 每次调用扫全图两遍（`playerBuildings` 分配对象数组 + `Object.values` 分配 200 格数组）并 `artifacts.filter`；
     `'pi-academy'` 扫全图三遍；`gaia-planet` / `asteroid` / `sector` / `deep-space-sector` / `structure-fed` 每次 `Object.values(state.map)` 分配 200 格数组；`piAcademyDistance` 经 `ownHexes` 分配元组数组。
   - 全部改为基于 `mapKeys(state.map)` 的单次直接循环（`buildingsOfType`、`pi-academy` 单循环、`mine` 单循环合并普通矿与附加矿、`piAcademyDistance` 单遍记录坐标）。
   - **刻意不引入跨调用 `WeakMap<GameState>` 缓存**：测试与消费方存在大量原地改 `state.map[hex]` 的手术操作，跨调用缓存会有陈旧数据风险；本次仅靠消除中间数组分配提速。
   - **验证**：Profile 中 `buildingsOf` 自身耗时 **292 → 0ms**（新 `buildingsOfType` 仅 43ms），`ownHexes` 降为 0；
     `230101–230104` 与慢尾 `230111–230113` 终分逐字节一致；独立池前 8 种子 16 桌 smoke **镜像零差异、与基线逐座位零差异**；
     全仓 typecheck、67 文件 **1,031 项测试**与 `git diff --check` 全部通过。生产基线维持四池 320 桌 **118.42031 VP**。

跑批目录：`goal-countunits-smoke`。

### 信用点上限核实（`MAX_CREDITS = 30`）与 `techOutletReadiness` 零分配/短路优化（零决策差异）

1. **信用点上限规则核实**：
   - 规则书原文（`gaia-base-rules.txt:507`）：*"15 ore, 15 knowledge, and 30 credits (15 per token)"*（钱是唯一双轨资源，15 格轨道放 2 枚 token，上限 **30**）；
   - 引擎 `packages/engine/src/state.ts:12` 本即为 **`MAX_CREDITS = 30`**（`MAX_ORE = 15`、`MAX_KNOWLEDGE = 15`），收入入库与终局资源折分均正确；web 资源轨亦按黄钱×2 双 token 校准。
   - 探针 `goal-credit-overflow-audit.ts`（导入引擎 `MAX_CREDITS = 30`）：15 局自对弈 R1–R5 共 300 次 Pass 中仅 5 次撞 30 钱上限（均损 3.8 钱），15 桌真人 R4 接管局 R4–R5 共 120 次 Pass 中仅 1 次撞顶，且**全部 6 次均无合法花钱主行动可执行**——信用撞顶不是可修复的决策缺口。
2. **`values.ts` 的 `techOutletReadiness` 优化（保留，零策略变化）**：
   - `researchLevelValue` 原先对每条轨的每个候选都无条件调用 `techOutletReadiness(ctx)`（即便 `newLevel !== 4 && advancedApproachMult === 0` 时结果不用），且内部两次 `Object.values(ctx.state.map)` 分配 200 格数组；
   - 现改为：`researchLevelValue` 仅在 `newLevel === 4 || advancedApproachMult !== 0` 时调用；`techOutletReadiness` 内部改用 `mapKeys` 零分配循环；
   - **缓存陷阱记录**：初版为 `techOutletReadiness` 加了 `WeakMap<EvalCtx>` 缓存，导致 `eval-v3.test.ts` 3 项测试失败——因为**无 overrides 时 `evalCtx(state, seat)` 按 `state` 缓存并复用同一个 `ctx`**，单测原地修改 `state.map` / `p.resources` / `shipActionsUsed` 后会读到陈旧值。已移除该缓存，仅保留零分配循环与调用方短路。
   - **验证**：8 种子 16 桌 smoke 镜像零差异、与基线逐座位零差异；全仓 typecheck、67 文件 **1,031 项测试**与 `git diff --check` 全部通过。生产基线维持四池 320 桌 **118.42031 VP**。

跑批目录：`goal-outlet-smoke`。

验证：本轮生产代码零改动；`git diff --check` 通过，生产基线维持四池 320 桌 **118.42031 VP**。

### 整局 VP 分项账本诊断、两项负实验与正式采纳 `roundRollout.researchCommitMult=1`

1. **整局 VP 账本（真人 78 桌 312 座 vs 当前 AI `230101–230140` 40 桌 160 座，同桶口径 `goal-fullgame-vp-ledger.ts`）**：
   - 总差距集中在：联邦片 VP **32.31 vs 14.99（−17.32）**、轮次计分 **29.89 vs 16.03（−13.85）**、科技/高级片触发 **20.61 vs 8.21（−12.40）**、Pass 助推片 **24.19 vs 13.33（−10.86）**、终局科研 **35.47 vs 28.25（−7.22）**；终局排名 AI 反而 +1.10。
   - `goal-roundtile-miss.ts`：AI 在仍有合法计分行动时提前 Pass 的比例 ≤0.033 次/座，轮次计分低**不是打错轮，而是可计分发展行动总量少**（联邦计分轮 7.02 vs 1.98 VP、建矿轮 5.19 vs 2.38、盖亚建矿轮 4.16 vs 1.22）。
   - `goal-human-ships-factions.ts` / `goal-ship-usage.ts`：真人首登船 **39.4% 叛乱号 + 27.7% 暮光号**；R1–R3 叛乱号 3Q 刷片 0.606 次/座 vs AI 0.044，暮光 3魔2矿升 Lab 0.529 vs 0.075，叛乱 3魔1矿升 TS 0.420 vs 0.087。R4 初 AI 总升级建筑 2.27（真人 3.06）、科技片 2.20（真人 3.11）。
2. **未采纳并已精确撤回：`leaf.labMult/highTierMult`**（修补 `evaluatePosition` 只计 mine/ts、Lab/PI/AC 资产为 0 导致 TS→Lab 叶值蒸发 8 分）：
   - `labMult=1.25, highTierMult=1.5`：`230101` −0.694 VP、`360101` +0.075 VP；
   - `labMult=1.0, highTierMult=1.0`：`230101` −0.150 VP；
   - 仅抹平单步叶值悬崖不足以扭转选择，且高溢价会在旧簇过度升级。已完整撤回 `cfg.ts/position.ts` 改动。
3. **后期蹭魔审计（否定假设）**：`goal-late-leech-audit.ts` 在 78 桌真人 R4 接管局的 R5–R6 共 389 次 AI 拒绝蹭魔中，允许任意免费兑换（含 `pw4-q`/烧脑）后按 `closingValue` 复核，净收益 >0.5 VP 的为 **0 次（0.0%）**——后期蹭魔拒绝不是缺口，根源仍在前期建筑体量与邀约数。
4. **正式采纳：`roundRollout.researchCommitMult=1`**：
   - **根因**：`goal-rollout-flips.ts` 显示 `roundRollout` 在 R1–R4 改选了 20% 的主决策，多次把 `res:nav`/`explore-ship`/`up:ts` 改判为 `res:eco`/`res:sci` 或 Pass。审计 `roundHorizonValue`：静态分 `researchLevelValue` 对 L2–L4 每级给 `levelCommit=3` 进度承诺，但 H 仅计 `max(0, lvl-2)*4`（**所有轨道 L2 计 0 分**），且射程仅 4/级、地形折扣仅 5/级；导致扩张四轨 `nav/terra/gaia/int` 的 L1→L2 在 H 中净亏 1–3.6 分，而 `eco` L1→L2 因持续收入净赚约 +11 分，人为锁死 L2 门槛。
   - **改动**：`roundHorizonValue` 增加 `cfg.researchCommitMult !== 0 && lvl >= 2` 时补 `(min(lvl,4)-1) * research.levelCommit * cfg.researchCommitMult`（L5 封顶 3 段）；`BASE_CFG` 默认 0，`EVAL_OVERRIDES` 设 1。
   - **四池 320 桌严格配对**（对照 `goal-oresat1-*` 基线 118.42031 VP）：

   | 种子池 | 桌数 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负平 | 登船 Δ | R3 科技 Δ |
   | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |
   | 独立池 230101–230180 | 80 | 118.34688 | **118.75000** | +0.4031 ± 1.0093 | 44 胜 3 平 33 负 | +0.119 | +0.050 |
   | 全新池 360101–360180 | 80 | 117.63125 | **119.28750** | +1.6563 ± 0.9535 | 45 胜 2 平 33 负 | +0.116 | +0.094 |
   | 固定池 7001/9001/11001/12001 | 80 | 119.20938 | **120.44063** | +1.2312 ± 0.8797 | 41 胜 5 平 34 负 | +0.100 | +0.100 |
   | 全新池 470101–470180 | 80 | 118.49375 | **120.80625** | +2.3125 ± 0.9406 | 48 胜 1 平 31 负 | +0.031 | +0.075 |

   - 四池全部正向，合计 **+1.4008 ± 0.4706 VP/桌（178 胜 11 平 131 负）**；四池总均值 **118.42031 → 119.82109 VP / 1.83984 普通联邦**，独立池较 goal 起点累计 **+12.83 VP**。
   - 回归测试：`round-rollout.test.ts` 新增轨道等级手术用例（L0/L1=0、L2/L3/L4=1/2/3×levelCommit、L5 封顶 3 段、默认关闭与生产开启）。
   - 全仓 typecheck、67 文件 **1,032 项测试**与 `git diff --check` 全部通过。

跑批目录：`goal-labasset{,10}-230101`、`goal-labasset-360101`、`goal-rcommit1-{230101,360101,470101,fixed-7001,fixed-9001,fixed-11001,fixed-12001}`。

### 轮首估值 H 后续五项消融与 `researchCommitMult` 峰值复核（均不采纳，已精确撤回）

在 `researchCommitMult=1` 生产基线（`goal-rcommit1-*`，四池 119.82109 VP / 独立池 118.750 VP）上继续检验 H 的其他候选补项（均用独立池 `230101–230180` 80 桌单变量配对）：

| 候选（独立池 `230101`） | 配对 ΔVP | 联邦 Δ | 登船 Δ | R3 科技 Δ | 结论 |
| --- | ---: | ---: | ---: | ---: | --- |
| `roundScoringMult=1`（按轮首资源/建筑估算当轮计分片可触发次数） | −0.556 | −0.013 | −0.056 | +0.028 | 奖励未花库存、与库存分重复，诱导囤积；撤回 |
| `pvAssetMult=0.5`（超出矿数的建筑电力按 `mine.base×0.5` 计资产） | −1.731 | −0.013 | −0.150 | +0.097 | 过度偏向版图升级，挤占登船；撤回 |
| `pvAssetMult=0.25` | −0.059 | −0.031 | −0.028 | +0.041 | 中性偏负；撤回 |
| `qicOutletMult=0.5`（持有 QIC 对已登船 2Q/3Q 行动格计转化出口） | −0.200 | −0.006 | −0.016 | −0.006 | 中性偏负；撤回 |
| `piAbilityMult=1`（H 补 `piAbilityPotential`，不含 AC2） | −0.097 | +0.003 | +0.003 | +0.003 | Firaks/Geodens 已有专属 PI 后处理器（16 席 Firaks 零变化），中性；撤回 |
| `researchCommitMult=2`（对照 `=1`） | −0.675 | −0.016 | +0.013 | +0.016 | 过冲，确认 **`researchCommitMult=1` 为峰值** |

**元结论**：`researchCommitMult=1` 有效是因为补齐了静态分 `levelCommit` 在 H 中的同源漏项；而单纯向 H 叠加单步前瞻没有的额外期权/库存代理项，会拉大 H 与 `chooseWithLookahead`（`1.2×evaluateState + 1.0×scoreAction`）的口径差，反而诱导囤库存或挤占登船。后续若要引入新能力估值，需**单步前瞻与轮首 H 同口径对齐**，而非只改一侧。

全部候选开关与辅助函数均已精确撤回（`position.ts` 还原原 `factionAbilityPotential`），生产配置保持 `researchCommitMult=1` 不变。
跑批目录：`goal-rscore1-230101`、`goal-pvasset{05,025}-230101`、`goal-qicout05-230101`、`goal-piab1-230101`、`goal-rcommit2-230101`。

### 真人 R5–R6 逐手复盘对照、R6 多手潜力测量与三项收官消融（均不采纳，已撤回）

1. **真人 R6 逐手复盘（`goal-r6-replay-compare.ts`，78 桌 R4 快照接管，对照同座位真人日志）**：
   - 高分真人在 R6 单轮常打出 **15–26 手主行动** 并**连续组 3–4 个联邦**（如 `916919574` Terrans 真人 246 vs AI 127，真人 R6 19 手 4 联邦，AI 仅 7 手 0 联邦；`916704996` Firaks 真人 R6 26 手）；
   - 核心打法是 R6 的**资源循环连招**：`tech9` 充能 → `power3/4/7` 买矿/钱/豆 → 船格 3 魔升 TS/Lab → 建 AC2 产 QIC → 火星/日蚀 2Q 计分格 → 凑簇连续成联；
   - 当前 AI 在 R6 仅打 7–11 手即 Pass，且常花 **9–12 颗卫星** 硬组联邦，因为 `closingValue` 是单手静态兑现模型，看不到「建设凑 7 电 → 多手成联」链条。
2. **R6 多手潜力探针（`goal-r6-solver-potential.ts`，前 8 桌 32 座首决策）**：
   - 注意探针初版曾因免费兑换不扣深度导致组合爆炸（已修正为统一扣步数 `depth=4`、每节点至多 2 个兑换分支），且基准必须对照 `chooseWithLookahead.value` 而非未行动的 `closingValue(root)`；
   - 修正后：以 `closingValue` 排序/选片 + 保留资源格（放宽 3 VP）+ 有限兑换的 4 步搜索，在 **46.9%（15/32）** 的 R6 首决策上找到 >0.5 VP 改进，平均潜力 **+1.20 VP/座**（如 `230101` Space-Giants `pw3-o → up:ac2+tech4+int` 真实 +3.25 VP、`230103` Lantids `pw1-c×3 → up:pi` +6.52 VP）。
3. **三项收官消融（独立池 `230101–230180` 80 桌，对照 `goal-rcommit1-230101` = 118.750 VP，均已精确撤回）**：
   - `leaf.endgameShipTechTile=true`（R5→R6 与 R6 的 `shipActions(qic)` 补叛乱号 3Q 购片+升轨终分出口）：**−0.116 ± 0.233 VP**（19 胜 40 平 21 负，中性）。
   - `leaf.endgameRound6ActionWeight=0`（仅 R6 去掉 `0.2×静态分`，R5 保持 0.2）：**−0.666 VP**（联邦 −0.047、科研 −0.059）——`closingValue` 缺乏未达标簇的电力进度价值，R6 仍需静态分引导铺垫建设。
   - `leaf.endgameRound6CostRefund=true`（R6 静态节奏分返还行动资源成本，避免与终局折分双扣）：**−0.641 VP**（30 胜 4 平 46 负，科研 +0.178）——静态成本项原本对冲了 `endgameValue` 在剩余手数不足时对「多级科研+联邦+船格全兑现」的乐观高估。
4. **下一步方向**：不在 `0.2×tempo` 权重上继续摆动；R6 改进应采用**整段真实结算验证**——候选序列必须实际推演到 `pass` 并以**真实 `cashOutVp`** 与原策略完整轮末终分比较，严格更高才采纳首步，从而彻底规避 `closingValue` 的中间态高估。

跑批目录：`goal-endshiptech-230101`、`goal-r6w0-230101`、`goal-r6refund-230101`。

### 正式采纳：第六轮整段真实终局推演复核（`leaf.endgameRollout.enabled = true`，四池 +2.86 VP）

承接上轮真人 R6 逐手复盘结论（真人在 R6 常打 15–26 手连组多联邦，AI 仅 7–11 手且常用 9–12 卫星硬组；`closingValue` 中间态既缺多手成联视野、又对剩余手数内科研/船格兑现过度乐观，调 `0.2×tempo` 权重两个方向均掉分）：

1. **机制（`packages/llm/src/heuristic2/endgame-rollout.ts`）**：
   - 仅在第六轮前 `maxTurns=3` 个干净主决策点触发（`phase='action'`、无 `pending`/`turnHold`、未 Pass、`legal.length>1`，且**无进行中的多步筹资 `payment` 与 Baltaks 二连研究 `machineResearch`**）；
   - 候选首步（至多 `maxCandidates=5`）：生产最终首选之外，取单步收官前 3、Pass/非 Pass 对照、静态最佳建矿/升级、最佳可成联邦、最佳资源公共格（`power3/4/5/7`）与最佳船格；
   - **整段真实结算**：原选与每个候选首步分别在四家均走**禁用 `endgameRollout` 的基线插件**下真实 `applyAction` 打至终局，以引擎精确终分 `cashOutVp` 比较；严格更高（`>1e-6`）才改选首步，下一手重新验证；
   - 完全确定性、不修改输入局面、无中间态估值偏差（MPC / Rollout Policy Iteration）。
2. **四池 320 桌严格配对**（对照 `researchCommitMult=1` 基线 `goal-rcommit1-*` = 119.82109 VP）：

   | 种子池 | 桌数 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负平 | 普通联邦 |
   | --- | ---: | ---: | ---: | ---: | --- | --- |
   | 独立池 230101–230180 | 80 | 118.75000 | **121.50313** | +2.7531 ± 0.3206 | 70 胜 2 平 8 负 | 1.800 → 1.894 |
   | 全新池 360101–360180 | 80 | 119.28750 | **122.46563** | +3.1781 ± 0.3361 | 68 胜 2 平 10 负 | 1.841 → 1.938 |
   | 固定池 7001/9001/11001/12001 | 80 | 120.44063 | **123.27813** | +2.8375 ± 0.3445 | 68 胜 1 平 11 负 | 1.859 → 1.928 |
   | 全新池 470101–470180 | 80 | 120.80625 | **123.46875** | +2.6625 ± 0.3482 | 63 胜 1 平 16 负 | 1.859 → 1.959 |

   - 四池全部大幅正向，合计 **+2.8578 VP/座（269 胜 6 平 45 负）**；四池总均值 **119.82109 → 122.67891 VP / 1.92969 普通联邦**（普通联邦一致提升约 +0.09）。
   - 独立池较 goal 起点（105.91875）累计提升 **+15.58 VP**。
   - 单局耗时由约 3.8s 升至约 11.5–12s（80 桌 4 worker 约 4 分钟）。
3. **工程与测试**：
   - 新增 `packages/llm/test/endgame-rollout.test.ts`（5 电紧凑簇建 2 矿成联的完整终分翻转、框架默认关闭与生产开启、`maxTurns=0`、候选上限、`turnHold` 不介入、输入不可变、工厂非递归）。
   - **管道教训**：`npm run typecheck | tail` 曾掩盖 TS 报错与退出码；全仓验证一律用 `set -o pipefail` 或重定向日志后检查 `&&` 退出码。修复 `actorOf` 返回 `null`、`extended` 同步类型推断与测试 `factions` 必填后，全仓 typecheck、68 文件 **1,034 项测试**与 `git diff --check` 全部通过。

跑批目录：`goal-r6mpc-{230101,360101,470101,fixed-7001,fixed-9001,fixed-11001,fixed-12001}`。

### 正式采纳：整段终局推演延伸至第五轮（`endgameRollout: { minRound: 5, r5MaxTurns: 1 }`，四池再增 +1.85 VP）

承接 R6 `endgameRollout`（+2.86 VP）：真人 R4 接管数据显示 AI 在 R5 过程分亦大幅落后，且 `closingValue` 的 R5→R6 投影不看 R5 当轮多手发展。将整段真实终局推演延伸至 R5，并将 Pass 对照候选改为单步收官评分最高的 Pass（含最优助推片）。

1. **`r5MaxTurns` 预算对比**（`230101` 对照 R6-only `goal-r6mpc-230101` = 121.503 VP）：
   - `r5MaxTurns=1`（80 桌）：**123.534 VP（+2.031 ± 0.475，54 胜 26 负）**，联邦 1.922、科研 14.65，单局约 24s；
   - `r5MaxTurns=2`（40 桌）：**123.831 VP（+2.063 ± 0.793，28 胜 1 平 11 负）**，联邦 1.931、登船 2.056，单局约 42s；
   - 两者 VP 增益一致，**`r5MaxTurns=1` 以一半 R5 开销获得同等收益**，正式采纳 `minRound: 5, r5MaxTurns: 1`（R6 保持 `maxTurns: 3, maxCandidates: 5`）。
2. **四池 320 桌严格配对**（对照 R6-only 生产基线 `goal-r6mpc-*` = 122.67891 VP）：

   | 种子池 | 桌数 | R6-only VP | R5+R6 VP | 配对 ΔVP（桌级 SE） | 桌胜负平 | 普通联邦 |
   | --- | ---: | ---: | ---: | ---: | --- | --- |
   | 独立池 230101–230180 | 80 | 121.50313 | **123.53438** | +2.0313 ± 0.4745 | 54 胜 0 平 26 负 | 1.894 → 1.922 |
   | 全新池 360101–360180 | 80 | 122.46563 | **123.84063** | +1.3750 ± 0.4820 | 46 胜 1 平 33 负 | 1.938 → 1.931 |
   | 固定池 7001/9001/11001/12001 | 80 | 123.27813 | **125.06875** | +1.7906 ± 0.5143 | 52 胜 3 平 25 负 | 1.928 → 1.934 |
   | 全新池 470101–470180 | 80 | 123.46875 | **125.68750** | +2.2188 ± 0.5925 | 51 胜 2 平 27 负 | 1.959 → 1.981 |

   - 四池全部正向，合计 **+1.8539 VP/座（203 胜 6 平 111 负）**；四池总均值 **122.67891 → 124.53281 VP / 1.94219 普通联邦**。
   - 独立池较 goal 起点（105.91875）累计提升 **+17.62 VP**。
   - 回归测试：`endgame-rollout.test.ts` 新增 R5 跨轮建矿成联推演与 `minRound=6` / `r5MaxTurns=0` 门控用例；全仓 typecheck、68 文件 **1,035 项测试**与 `git diff --check` 全部通过。

跑批目录：`goal-r5mpc1-{230101,360101,470101,fixed-7001,fixed-9001,fixed-11001,fixed-12001}`、`goal-r5mpc2-230101`。

### 收官推演筹资前缀与进行中筹资复核消融（`fundedPrefixes` / `verifyPayments`，未达四池一致正向，不采纳）

在 R5+R6 `endgameRollout` 生产基线（`goal-r5mpc1-*`，四池 124.53281 VP）上，将推演输入升级为前缀序列 `Action[][]`，检验两项候选：

1. **前 16 种子拆解（`230101–230116`）**：
   - `verifyPayments=true`（将 `[selected, ...payment.remaining]` 还原为完整筹资序列参与推演，不再跳过 `payment`）：**+1.875 VP**；
   - 叠加 `fundedPrefixes=true`（追加 `endgamePurchase(ctx, 0, undefined)` 筹资链候选）：+1.781 VP（12 胜 1 平 3 负，耗时 +2.3s/局）——增益来自进行中筹资复核，额外筹资候选无增量，保持 `fundedPrefixes=false`。
2. **`verifyPayments=true` 四池 320 桌严格配对**（对照 `goal-r5mpc1-*`）：

   | 种子池 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负平 |
   | --- | ---: | ---: | ---: | --- |
   | 独立池 230101–230180 | 123.53438 | 124.38750 | +0.8531 ± 0.3501 | 39 胜 18 平 23 负 |
   | 固定池 7001/9001/11001/12001 | 125.06875 | 125.66563 | +0.5969 ± 0.3241 | 37 胜 17 平 26 负 |
   | 全新池 360101–360180 | 123.84063 | 124.46875 | +0.6281 ± 0.4523 | 43 胜 10 平 27 负 |
   | 全新池 470101–470180 | 125.68750 | 125.40000 | **−0.2875 ± 0.4054** | 28 胜 10 平 42 负 |

   - 四池合计 +0.4477 VP，但 **`470101` 未达一致正向门槛**（R5 取消筹资虽省资源，但可能损失决定 R6 行动顺序的 Pass 顺位），按采纳纪律**不启用 `verifyPayments`**（代码开关保留默认 `false`，新增续付手术测试保留）。
   - 撤回后全仓 typecheck、68 文件 **1,036 项测试**与 `git diff --check` 通过，前 8 种子与 `goal-r5mpc1-230101` 逐座位零差异；生产基线维持四池 **124.53281 VP**。

跑批目录：`goal-funded-230101`、`goal-verifypay-230101`、`goal-vpayfull-{230101,360101,470101,fixed-7001,fixed-9001,fixed-11001,fixed-12001}`。

### 仅末轮复核进行中筹资消融（`endgameRollout.verifyPayments='round6'`，中性不采纳）

将 `verifyPayments` 拆为 `'none' | 'round6' | 'all'`（默认 `'none'`），检验仅 R6 复核进行中筹资（规避 R5 Pass 顺位副作用）：
- 独立池 `230101`（80 桌）：123.534 → 123.763 VP（**+0.228 ± 0.233**，30 胜 20 平 30 负）；
- 固定池 `fixed80`（80 桌）：125.069 → 125.475 VP（**+0.406 ± 0.245**，32 胜 28 平 20 负）。
独立池胜负完全持平，增益处于噪声量级，不再扩样，**保持 `'none'` 不采纳**。
跑批目录：`goal-vpayr6-{230101,fixed-7001,fixed-9001,fixed-11001,fixed-12001}`。

### 正式采纳：末轮整段推演覆盖扩展至前 6 手（`endgameRollout.maxTurns = 6`，四池 +0.58 VP）

原型阶段将 R6 推演预算设为 `maxTurns=3`，但 AI 在 R6 常有 7–11 手、真人可达 15+ 手，第 4 手后占末轮一半以上且剩余推演步数更短。检验 `maxTurns=6`（R5 保持 `r5MaxTurns=1`）四池 320 桌配对（对照 `goal-r5mpc1-*` = 124.53281 VP）：

| 种子池 | 基线 VP | 候选 VP | 配对 ΔVP（桌级 SE） | 桌胜负平 | 普通联邦 |
| --- | ---: | ---: | ---: | --- | --- |
| 独立池 230101–230180 | 123.53438 | **124.34688** | +0.8125 ± 0.1936 | 42 胜 19 平 19 负 | 1.922 → 1.941 |
| 固定池 7001/9001/11001/12001 | 125.06875 | **125.84688** | +0.7781 ± 0.2404 | 45 胜 18 平 17 负 | 1.934 → 1.981 |
| 全新池 360101–360180 | 123.84063 | **124.06563** | +0.2250 ± 0.1916 | 37 胜 16 平 27 负 | 1.931 → 1.938 |
| 全新池 470101–470180 | 125.68750 | **126.20000** | +0.5125 ± 0.1620 | 47 胜 17 平 16 负 | 1.981 → 1.997 |

- 四池全部正向，合计 **+0.5820 ± 0.1042 VP/座（171 胜 70 平 79 负）**；四池总均值 **124.53281 → 125.11484 VP / 1.96406 普通联邦**。
- 独立池较 goal 起点（105.91875）累计提升 **+18.43 VP**；单局耗时约 30–34s。
- 全仓 typecheck、68 文件 **1,036 项测试**与 `git diff --check` 全部通过。
跑批目录：`goal-r6t6-{230101,360101,470101,fixed-7001,fixed-9001,fixed-11001,fixed-12001}`。

### 目标升级（对齐人类均分 167.926 VP / 人均联邦 ≥ 3）与联邦缺口、估价函数深度拆解

用户将目标从「人类 −30」升级为「接近人类均分 167.926 VP，且人均普通联邦 ≥ 3（当前约 1.96）」，并要求深入拆解估价函数。本轮完成三项系统诊断与五项消融（均不采纳）：

1. **联邦缺口尸检（`goal-fed-autopsy.ts`，20 桌当前生产 AI 终局 80 座 vs 78 桌真人 R4 轮首 312 座）**：
   - AI 终局**漏组可成联邦 = 0**、**旧联邦邻接死区滞留电力 `lockedPv = 0.00`**、**联邦片耗尽 = 0**；
   - 不足 3 联邦的座位中，**62.3% 为 `A_INSUFFICIENT_TOTAL_PV`**（终局平均总电力仅 **19.46 PV**，不足 3 联邦所需的 21 PV——即便无限卫星也组不出第 3 联邦）；**37.7% 为几何破碎**（未入邦最大连通分量仅 **1.49 PV**，散落孤矿需 4+ 卫星）；
   - 建筑拆解：AI 终局 **矿 5.81/8、TS 1.13/4、Lab 2.24/3、PI/AC 1.93/3**（规则核实：Mine=1 PV、TS=2 PV、**Lab=2 PV**、PI/AC=3 PV）；真人 R4 初就已有 **5.04 矿 / 13.15 PV**，AI R4 初仅 3.78 矿 / 8.48 PV。
2. **R1–R3 资源流水与蹭魔暴露度（`goal-r1r3-resource-flow.ts` / `goal-leech-exposure.ts`）**：
   - 真人在 R1–R3 每座通过蹭魔充入 **39.85 点魔力**（全桌相互喂电的滚雪球引擎），AI 整局仅约 20 点；
   - 但 AI 起始矿 60.7% 贴在对手 2 格内、R4 建筑 65.9% 贴对手（真人 73.1%）——**差距根源不是选址孤立，而是全桌建筑总量少**（R1–R3 真人全桌约 50 次建造/升级，AI 仅约 28 次；R1 单轮真人 4.87 次 vs AI 2.98 次），导致互相蹭魔频次雪崩。
3. **78 桌真人 R4–R6 逐手分歧审计（`goal-human-r4r6-disagreement.ts`，复用 `human-prefix-faction-match` 严格重放 1,322 手）**：
   - 真人组联邦时，AI 有 **86.5%** 与之一致；
   - 分歧最大的真人行动：**`tech9`（AI 100% 不选，低估 −48.2 分）**、**`power3`（95.1% 不选，−32.9）**、**`power4`（87.2% 不选，−24.8）**、**`upgrade-ts`（82.5% 不选，−33.1）**、**`build-mine`（61.4% 不选，−28.9）**；
   - 在这些节点上，AI 普遍改选 **`upgrade-ac1/ac2/lab`** 或 `research`！
4. **估价函数的两处关键结构性失衡（已定位根因，但直接替换已被历史证伪）**：
   - **`scoreUpgrade` 的 +40 整组补贴（`cfg.upgrade.pvGain=40, pvGainDelta=false`，`score.ts:1177–1181`）**：任何升级只要落在两格内 ≥7 电的区域，即白拿全额 `after = +40`（而非增量 `after−before`），导致老簇内升 Lab/学院静态高达 +46~+70，碾压外围建矿/升 TS（+1~+10）；但日志 944 行已证明直接改 `pvGainDelta=true` 会导致 AI 不建 Lab/学院、R3 科技片 −7、总分 −3.7 VP/座（该 +40 实际在补贴「Lab 相比 TS 0 电力增量且损失信用收入」的科技片升级链）。
   - **资源行动的「新解锁」门槛**：`power3`/`power4` 仅靠 `bestResourceUpgradeFollowUp` 给「此前付不起、行动后新合法」的升级计价；当已有 ≥4 矿/≥6 钱时，为后续连续建矿储备资源在静态分里为 0 或负分，AI 因而缺乏扩张蓄力视野。
5. **本轮消融（均不采纳，生产配置未变）**：
   - `leaf.fedGroup2Mult=0.5, fedGroup3Mult=0.25`（MPC 时代重测多簇叶权重，16 桌）：+0.063 VP，联邦 −0.047（`federationPlans` 仅桥接 ≤2 卫星，孤矿太多无触发面）；
   - `research.terraFutureSteps=10`（对齐真人 19.6% 付费研究点 terra，16 桌）：**−2.031 VP**，联邦 −0.172（总资源不足时强行爬轨挤压其他发展）；
   - `lookahead.techResearchActionWeight=0.5`（压低三合一升级双重计价，16 桌）：**−5.484 VP**，科研 −0.875，联邦 −0.016；
   - 中盘 R3/R4 自定义候选整局 MPC（8 桌）：+0.563 VP，联邦 −0.094，耗时 75s/局；
   - 标准 `endgameRollout` 延伸至 R4（`minRound=4, r4MaxTurns=1`，16 桌）：−0.141 VP，联邦 −0.047（已撤回 `r4MaxTurns` 开关）。
   - （附：用户改目标前中止的 `maxTurns=10` 部分样本：`fixed-7001` +0.213 VP、`230101` 前 26 桌 −0.192 VP，无明显增益，未继续。）

**方法论结论**：盖亚经济是高度耦合的多手资源转化系统，单手静态权重此消彼长无法提升联邦数；R5–R6 的 `endgameRollout`（整局真实终分推演）是目前唯一被四池验证能同时提升 VP 与联邦数的路线（累计 +5.29 VP）。后续突破需针对「中盘多手建设成簇的规划/估值对齐」或「资源蓄力→连续建设」的真实多手结算，而非继续摆动单点权重。

跑批目录：`goal-fedgrp-230101`、`goal-terra10-230101`、`goal-trw05-230101`、`goal-r4mpc-230101`。

### 开局计划进度口径与储备惩罚消融（`openingPlanStructureSpread` / `openingPlanShortfallMult`，未采纳）

诊断发现 R1–R2 `opening-plan.ts` 的 `mine-spread` 进度用 `countUnits('mine')/5`，矿升 TS 后矿退回供应导致进度从 2/5 倒退为 1/5，66.7% 的 R1–R2 决策被 `academy-engine` 篡位；而学院/PI 计划在 79.4%（162/204）的 R1–R2 可建矿回合给建矿扣平均 −5.18 VP 的「挪用矿费」惩罚，但实际 R1/R2 建成学院仅 5%/25%（真人首高级片平均 R4.31）。

1. `openingPlanShortfallMult=0.25`（减轻储备挪用惩罚，16 桌）：**−1.547 VP**，普通联邦 −0.063，直接证伪。
2. `openingPlanStructureSpread=true`（`mine-spread` 改按 `mine + ts + lab` 计总建筑进度，升级不倒退）四池 320 桌严格配对（对照 `goal-r6t6-*` = 125.11484 VP / 1.96406 联邦）：
   - 独立池 `230101`（80 桌）：+0.1563 ± 0.3403 VP，联邦 +0.0250；
   - 固定池 `fixed80`（80 桌）：+0.1469 ± 0.4259 VP，联邦 +0.0344；
   - 全新池 `360101`（80 桌）：**−0.3719 VP**，联邦 −0.0125；
   - 全新池 `470101`（80 桌）：+0.7438 VP，联邦 +0.0219。
   - 四池合计仅 **+0.1688 VP / +0.0172 联邦**（噪声量级，且 `360101` 为负），未达四池一致正向门槛，**不采纳**。
3. 已全部撤回 `opening-plan.ts` / `cfg.ts` / `index.ts` 的实验参数；typecheck、llm 17 文件 436 项测试通过，`230101` 前 8 种子（`--factions random`）与 `goal-r6t6-230101` 逐指标零差异。注意：`bench/run.ts` 默认 `--factions default`，与 `run-shards.ts` 对拍 smoke 必须显式传 `--factions random`。

跑批目录：`goal-oshort-230101`、`goal-ostruct-230101`、`goal-ostruct-{fixed-7001,fixed-9001,fixed-11001,fixed-12001,360101,470101}`。

### 分歧现场叶估值拆解、`tech8→tech9` 真实终局反事实与 R3–R4 MPC 耗时实测（阶段收尾）

在目标转向「固化最稳定版本并接入玩家端」前，对近期诊断线索做了最后三项核实，生产配置保持 `goal-r6t6-*`（四池 320 桌 **125.11484 VP / 1.96406 普通联邦**）不变：

1. **真人分歧现场叶估值分项拆解（`goal-leaf-decompose.ts`）**：
   - 复核日志 6079 行勘误：AI 在 R4–R6 的 `tech9` 总使用次数（1.641/座）已与真人（1.862）接近，分歧审计中「真人打 `tech9` 时 AI 不选」主要是**同轮手序差异**（AI 先打学院/组联邦，后续手再充能），并非全局漏用。
   - R4 `upgrade-ac2` 叶估值 +48 分来自计分 +5、轨道里程碑 +6、科技片 +10、AC2 能力 +11、终局位次 +18 与库存净增（盖亚轨改造机/新豆）的叠加，非单一计价 bug。
2. **R1 手序追踪（`230101` 四家）与 `tech8 → tech9` 整局反事实（`goal-r1-tech9-cf.ts`，12 桌 24 座强制替换）**：
   - `230101` R1 四家全部拿 `tech8`（+4 钱收入）、三家推 `eco` L2，且全部把唯一的 TS 立刻升成 Lab/PI/AC1，R1 末全场 0 TS、0 条 `nav` L2，人手积压 9–13 钱。
   - 但在当前 MPC 生产引擎下，强制 R1/R2 首处 `tech8` 改拿同位 `tech9` 后打至终局，24 座平均 **−16.67 VP**（5 胜 19 负）、普通联邦 **−0.375**！
   - 逐手追踪（`230101` Xenos 152→108）显示：AI 拿到 `tech9` 后会主动充能，但因静态价 `power4`（4魔→7钱 = −0.2）优于 `power3`（4魔→2矿 = −2.2），充出的魔力被拿去继续买钱、连升 Lab/TS，仍未转化为外围建矿与成簇。旧版 `tech9ActionMult=2` 的负结论在当前架构下依然成立，**彻底封板单纯抬 `tech9`/压 `tech8` 权重**。
3. **整局 MPC 延伸至 R3–R4 首手耗时与镜像核对（`minRound=3, r5MaxTurns=1`）**：
   - 零代码 `GAIA_TUNE_EVAL` 在 `230101–230102`（含镜像共 4 桌）实测：`230101` 终分 `[123,152,133,113]`（均值 130.25）与生产基线逐座相同，`230102` 为 `[123,99,121,122]`（均值 116.25），镜像逐座一致；
   - 单局耗时由约 30s 升至 **35–55s**（全基线策略含 `roundRollout` 作内部推演策略，R3/R4 剩余 plies 多）。此前 `minRound=4` 仅在 8/16 桌上测得 −0.14~+0.56 VP（噪声 SE 内），尚未有足够样本证明中盘单手整局 MPC 有正收益。

### 待研发清单（下一阶段提分路线）

当前自对弈均分 125.11 VP / 人均普通联邦 1.96，距 BGA 真人（167.93 VP / 3.57 联邦）仍有明显差距，已定位的待攻方向如下（严格遵守不重开已封板静态单价的纪律）：

1. **中盘（R2–R4）低开销、低噪声的真实多手推演仲裁**：
   - 单步前瞻（富叶值 `evaluateState`）与轮末推演（去重轮首值 `H`）约 80% 决策一致、20% 分歧；可仅在两者分歧时触发真实四家推演仲裁，把算力集中在模型不确定处。
   - 需解决整局确定性单轨迹在中盘的混沌噪声（Pass 顺位/抢星球放大单手差异），以及内部推演策略关闭 `endgameRollout` 导致的「R5/R6 成簇兑现能力被低估」问题。
2. **「资源蓄力 → 连续建设 → 成簇」的同口径多手结算**：
   - `resource-chain.ts` 全部后续链只奖励「此前不合法、拿资源后新解锁」的行动；当已有部分建设合法、拿 `power3`/`power4`/`tech9` 是为了同轮多建一两手时计 0 分。
   - `roundRollout` 根候选受 `maxLoss=20` 拦截、内部 `branch=3` 按静态分预筛，资源行动几乎进不了推演分支。后续须在**单步前瞻与轮首 H 同口径**下评估「多转化的未入邦簇电力」，而非单边加权重（单边加项已全部证伪）。
3. **孤矿配对养成新簇（解决 37.7% 几何破碎座位）**：
   - `federationPlans` 仅桥接 ≤2 卫星，`fedGroup2Mult/fedGroup3Mult` 在 MPC 时代重测无触发面；两颗 1 PV 孤矿经改造/船格养成 2→4→7 PV 新簇的路径在 `(pv/7)²` 与 `pairMergeMult=-0.5` 下被系统性低估。需按真实版图连通、改造费与船格可达性做序列验证。
4. **早期射程与 QIC 周转引擎（对齐真人 R1 建矿 2.19 vs AI 0.85、`nav` 1.07 vs 0.11、叛乱号 3Q 刷片）**：
   - 单点强制 `int`/`tech1`/`pw4-q`/`tech9` 均已证伪；需评估「登叛乱/暮光 → 汇聚 QIC/III 区魔力 → 刷片升 TS/保 TS → 贴对手扩矿互喂魔力」的整链条可支付性。

跑批目录：`goal-ostruct-*`、`/tmp/mpc-r34-time`（2 种子含镜像）、`/tmp/cf-tech9-*`（12 桌 24 座反事实）。

### 附：当前生产 AI（`builtin:eval`）分族与专项行为备忘（自 `AGENTS.md` 迁入归档）

为保持 `AGENTS.md` 精简，以下为当前生产版已采纳的分族/专项后处理器与估价口径（代码见 `heuristic2/{payment,lookahead,endgame,endgame-rollout,factions,baltaks,firaks,geodens}.ts`）：

- **Terrans**：研究所盖亚阶段优先进行能增加库存的合法兑换；兑换和结束都会将魔豆送回 II 区，达到库存上限后重新检查剩余选项。
- **Baltaks**：可用及盖亚区改造单元按逐轮可换 1 QIC 估价；原选行动可从同一来源改升盖亚二级、且两条路都仍能付 4 知识时，比较原轨接最优研究与盖亚二级接三级，下一主行动重新检查合法性。
- **Lantids**：前五轮已有七枚附加矿时保留最后一枚用于可升级普通矿；检查直接建矿、推进片、船格载荷、失落星球、免费建矿待决与连续支付，强制免费矿只有附加矿落点时保留合法选择；R6 可用尽矿。
- **Firaks**：前四轮已有实验室时，若当前行动会失去当轮建研究所并立即降级升轨的机会，检查普通/船格升级与逐笔筹款（QIC、III 区魔力、余料）能否付清整条路线，验明可付后只提交第一笔。
- **Geodens**：前四轮首次向异种星球扩张前，检查研究所建成后能否付得起异种矿（含先升盖亚一级再殖民小行星），仅在原行动会失去取知识机会时改选已验证可付的升级。
- **Gleens**：建 Q 学院前的 QIC 收入按矿计算；R6 首建学院不改建行动学院（会改变此后 QIC 结算），非 Gleens 在同格/同片/同轨/同翻面下改建行动学院。
- **Ivits**：原定建矿时比较直接建矿与先放空间站的总 QIC；原定 Pass 时可先用本轮免补程空间站。
- **起始选址与蹭能**：LF 起始矿按穿梭机数量（2 人 2 艘、其余 3 艘）计最近船的平均补程 QIC 费；R6 付分充能按真实资源结算复核，回本才接受；前五轮已 Pass 且下轮收入足以充满所有在外豆与新收入豆时拒绝付分充能。
- **Pass 前与轮末专项**：
  - 前五轮 Pass 时按所选推进片预测收入：矿超 15 且钱库有余量先卖余矿；知识超 15 先做可付普通研究。
  - 已登暮光号且剩余收入能返还 6 实体魔豆时优先领 `art-pwt`（每轮 2 颗 III 区豆）；R6 魔豆不足 6 颗时可用库存矿/QIC 补豆逐件比较圣器。
  - R6 准备 Pass 时：优先卖余矿（QIC 折矿超上限按最少卖矿次数）→ 八枚矿都在图上时比较升 TS 再建一矿 → 合法七分科技片购买（本人结算分严格提高才执行）。
  - 准备 Pass 时若 AC2 或持有科技片上的个人资源行动仍能增库存/移魔力，先用估价最高的一格。
  - R1–R4 组联邦前复核当下可付建矿/升级，若能减少卫星且仍拿同枚标记则先建设。
- **支付与筹资**：
  - 原定组联邦、检视圣器、启动盖亚、登船、用四充片或升研究三级时，可先用 III 区魔力换钱（四魔力区与脑石终态不变且库存多钱才采用）。
  - R1–R4 实验室/学院差 1 矿或 1–2 钱时可为拿板升级报价（升级估值高于原行动且当下补回兑换耗料）。
  - R2–R4 原本 Pass、2 矿和 7 钱公共格都空时检查烧豆支付（整笔可付、支付后仍首选该格、且能解锁新建矿/升级才执行）。
  - 收官估价：R6 尚可使用的学院、四充片、资源高级片计入库存供研究与船格共用；暮光 3Q 重结算、两处 2Q 船格、研究与 Ivits 卫星共用同一 QIC 预算；fed4 矿 / fed5 钱只对领片后才付得起的升级计额外收益。

### 全局人机 VP 账本与版图簇几何对账（当前生产 `52a7bdb`+ 基线）

1. **整局 VP 分项账本（78 桌真人 312 座 vs 当前 AI 40 桌 160 座，`goal-fullgame-vp-ledger.ts`）**：
   - 联邦票面 VP：真人 **32.31** vs AI **16.72**（−15.59）——R1–R3 几乎持平（0.37/1.56/3.34 vs 0.36/1.63/2.42），**R4–R6 断崖拉开**（真人 5.27/7.70/14.07 vs AI 1.93/2.69/7.69）；
   - 轮次计分：真人 **29.88** vs AI **16.13**（−13.76）——R2/R3/R4 每轮少拿 2.2~3.1 VP（前期可计分建设量少）；
   - 科技/高级片即时 VP：真人 20.61 vs AI 9.11；Pass 得分：24.19 vs 14.54；终局科研：35.47 vs 30.05；
   - 蹭魔 VP 支出：真人 **−14.32** vs AI **−4.91**（真人用 3 倍蹭魔 VP 换取充能，驱动 R4–R6 建设成联潮）。
2. **R4 轮首与终局簇几何（`goal-cluster-geometry.ts`，真人 R4 轮首 312 座 vs AI 12 桌 48 座）**：
   - R4 轮首已组联邦数几乎相同（真人 **0.81** vs AI **0.75**），但**未入邦总电力真人 7.23 PV vs AI 仅 3.77 PV**；
   - 建筑结构：真人 **5.04 矿 / 0.72 TS / 1.31 Lab / 1.03 PI·AC**，AI **3.45 矿 / 0.31 TS / 1.36 Lab / 0.79 PI·AC**；
   - 库存：AI 手握与真人相同的矿（**7.04 vs 7.09**）和更多的钱/知（**12.73 钱 / 7.00 知** vs 9.39 / 4.76），却未转化为矿与 TS；
   - AI 终局：普通联邦 2.04，未入邦最大直连分量仅 **1.48 PV**（孤立 1 PV 分量 1.83 个/座，≥3 PV 分量仅 0.10 个/座），R5/R6 缺乏可补足 7 PV 的成簇基础。
3. **`federationPlacementValue`（`score.ts:567–626`）两处几何失真**：
   - **散点高估**：`touching.size===0`（距离 2）经 `nearbyGroupPv` 将 2 格内全部己方电力直接相加（即使互不相连、需 2 颗卫星），得分高于 `touching.size===1`（距离 1 真贴建、0 卫星），诱导撒孤点；
   - **超 7 PV 免费午餐**：`touching.size===1` 返回整组 `fedComponentValue(after)`，贴着已 ≥7 PV 分量建矿仍拿 +36~40 分（而非边际 `−2×pv`）。
   - **口径对齐依据**：`roundHorizonValue`（H）与 `position.ts` 的 `federationPotential` 均只按 `ownComponents`（真实直连分量）计值且 7 PV 封顶；且日志 6511 行已封板「惩罚距离 2 建矿 `bridgeCostRate=1`」（会压低总建设量）。因此下一步检验**正向提高真贴建倍率 + 已达标分量仅给边际分**，使静态分与 H/叶估值同口径对齐。

### 真贴建倍率/超门槛边际消融（不采纳，已撤回）与 R1–R3 矿点枯竭阻塞审计

1. **`mine.directAdjacencyMult=1.5` 与 `oversizeDelta=true`（各 16 桌 `230101–230116`，对照 `goal-r6t6-230101` = 126.109 VP）**：
   - `directAdjacencyMult=1.5`：**−0.0625 VP**（126.047），普通联邦 +0.0156（2.031），船 −0.078、科研 −0.125——噪声量级；
   - 叠加 `oversizeDelta=true`：**全部指标与 `adj15` 逐字节相同**——AI 几乎不存在 ≥7 PV 未入邦分量，该分支零触发；
   - 原因：1→2 PV 贴建凸形分仅 `(2/7)²×40=3.27`，×1.5 仅 +1.63 VP，不足以改变选点。两项开关与临时测试已精确撤回，生产代码恢复 `0dbddbe` 口径。
2. **R1–R3 建矿阻塞审计（`goal-r1r3-mine-blockers.ts`，8 桌 32 座全部前中期主决策）**：
   - **R1（243 次决策）**：`upgrade` 高达 **72 次**（2.25 次/座），`build-mine` 仅 25 次（0.78/座）；其中 **45 次「有合法矿点却选升级」**，**44 次升级的单步前瞻分比最佳建矿高 ≥15 VP**（`升级Lab + tech8 + eco` 在富叶估值中信用收入经科技片折算与收入 NPV 双重计分，`look` 约 +89 vs 建矿约 +34）；
   - **R2（197 次决策）**：**89.3%（176 次）根本无合法矿点**（`ore0` 71 次、`credit<2` 23 次、有矿有钱但射程内星球全需 QIC 或多铲改造 `qicOrTerraformCost` 100 次）；仅 13 次有矿点未选；
   - **R3（227 次决策）**：**81.1%（184 次）无合法矿点**（`ore0` 64 次、`credit<2` 40 次、`qicOrTerraformCost` 99 次）。
3. **关键结论**：AI 的核心出血链是 **R1 矿石被 `Lab/PI/AC + 收入片/经济轨` 提前耗光 → 版图矿基数少（R4 初 3.45 vs 真人 5.04）、矿收入低 → R2/R3 陷入「0 矿」或「有矿有钱但够得着全要 QIC/多铲」的死局（真人 R1 点 `nav` 1.07 次 + 早登船用船格免矿扩张 + `tech9` 驱动 `power2/6/3`）**。后续应针对 R1–R3 的「矿石/信用转化率、射程与免矿扩张手段（船格/盖亚/`power2/6`）」设计多手真实结算实验，而非继续摆动簇形状权重。

跑批目录：`goal-adj15-230101`、`goal-adj15ovd-230101`；诊断产物 `/tmp/ledger-*.json`、`/tmp/geom-*.txt`、`/tmp/mblock1-*.json`。

### 差 1 QIC 建矿困局拆解与「`int` 研究 → 新建矿」两段链消融（80 桌微负，不采纳，已撤回）

1. **差 1 QIC 困局与可用手段核查（8 桌 32 座 R1–R3）**：
   - 共有 **152 次「矿石与信用足够、唯独差 1 QIC 补程即可建矿」**（R1 43 / R2 49 / R3 60）；
   - 其中 **107 次（70.4%）III 区魔力不足且烧脑也凑不出 4 魔**（无法 `pw4-q`）；**86 次（56.6%）手握 ≥4 知识可点 `int` 轨**（L1/L2 各 +1 QIC、L3 +2 QIC）；
   - 通用免费兑换桥 `resourceBridge`（含 `pw4-q`）全部变体已在日志 5459 行封板，不重开。
2. **`lookahead.researchMineMult=1`（`bestResearchMineFollowUp`：仅当前无合法矿且研究使 QIC 增加时，真实结算下一手新矿并与单手取 max）**：
   - 16 桌快筛：+0.016 VP、联邦 +0.031、R3 高级 +0.031、科研 −0.328（疑似正向）；
   - **独立池全量 80 桌（`230101–230180`，对照 `goal-r6t6-230101` = 124.347 VP）**：**−0.309 VP**（124.038）、联邦 −0.006、科研 −0.113——小样本假阳性，未转化为净收益；
   - 已精确撤回 `cfg.ts` / `resource-chain.ts` / `lookahead.ts` / `eval-v3.test.ts` 全部改动，恢复零差异。
3. **元结论强化**：近期所有单边局部估价补丁（`tech9`、`directAdjacencyMult`、`oversizeDelta`、`researchMineMult`）在 80–320 桌上全部归零或微负，再次印证 `scoreAction + 1.2×evaluateState` 已高度耦合；后续优先沿**唯一被四池验证有效的真实四家终局推演（MPC 策略迭代）**扩展有效覆盖（如 R5 多手 `r5MaxTurns`）。

跑批目录：`goal-resmine1-230101`、`goal-resmine1-80-230101`。

### 第五轮推演手数扩展消融（`endgameRollout.r5MaxTurns=3`，80 桌微负，不采纳）

在当前生产基线（`r5MaxTurns=1, maxTurns=6`，独立池 `230101` = 124.347 VP / 1.941 联邦）上，以零代码 `GAIA_TUNE_EVAL` 检验将 R5 整局终局推演从第 1 手扩展至前 3 手（对照历史 40 桌 `r5MaxTurns=2` 噪声结论）：
- 独立池全量 80 桌（`230101–230180`）：**−0.5906 VP**（123.756），普通联邦 +0.0125（1.953），科研 −0.144、登船 −0.028；单局耗时由约 30s 升至约 45–60s。
- 原因：`playoutR6ToEnd` 内部基线策略禁用 `endgameRollout`，R5 第 1 手修正的是基线策略最大的单点盲区，而第 2–3 手针对较弱内部推演策略做优化会引入策略失配与单轨迹混沌噪声，收益被科研/登船让渡抵消。**保持 `r5MaxTurns=1`**。
- 下一项检验：同一 MPC 窗口内 `maxCandidates` 由 5 放宽至 7（当前前 3 + Pass 对照 + 最佳建设常占满 5 席，导致可成联邦 / `power3/4/5/7` / 船格首步被截断）。

跑批目录：`goal-r5t3-80-230101`。

### 收官推演候选上限放宽消融（`endgameRollout.maxCandidates=7`，80 桌中性偏负，不采纳）

在 `r5MaxTurns=1, maxTurns=6` 生产基线（独立池 `230101` = 124.347 VP）上，以零代码 `GAIA_TUNE_EVAL` 检验将每个推演决策点的候选上限由 5 放宽至 7（使排在「前 3 + Pass 对照 + 最佳建设」之后的可成联邦 / `power3/4/5/7` / 船格首步也能进入真实终局推演）：
- 独立池全量 80 桌（`230101–230180`）：**−0.1406 VP**（124.206），普通联邦 +0.0063（1.947），登船 +0.0063，科研 −0.0625；单局耗时增加约 40%。
- 结论：新增尾部位候选在完整终局推演中极少严格优于前 5 候选，偶尔翻盘主要被单轨迹噪声与科研让渡抵消；**保持 `maxCandidates=5`**。
- **阶段综合判断**：R1 矿石被升级耗光（45 次有矿未建、44 次差 ≥15 分）→ R2/R3 81%–89% 无合法矿点（`ore0` + 差 1 QIC / 多铲）→ 全桌建造量少导致互喂蹭魔雪崩（真人 R1–R3 蹭入 39.85 vs AI 约 12，真人 III 区魔力转化为 `power2/6/3/4` 与船格持续扩张），是全局结构差距的主链；但单点权重、两段链、烧脑/通用兑换桥、以及放宽中盘 MPC 手数/候选均已分别证伪，后续需要评估**整条开局序列级规划**或**降噪后的中盘多轨迹推演**（控制单轨迹混沌方差），而非继续逐项摆动既有估价项。

跑批目录：`goal-cand7-80-230101`。

### 轮末推演终点直接替换为富叶估值消融（`roundRollout.useEvaluateState=true`，16 桌 −10.64 VP，明确证伪已撤回）

检验「日志 6356 行所述 H 比 `evaluateState` 粗糙，直接用同源 `evaluateState` 作 R1–R4 轮末推演终点是否更准」（推演内部不加 `scoreAction`，常数偏移在候选相对比较中抵消）：
- 16 桌（`230101–230116`）：**−10.6406 VP**（115.469 vs 126.109），登船 **+0.375**，科研 **−1.3125**，普通联邦 −0.125，R3 科技 −0.25。
- **证伪机理**：`H` 并非 `evaluateState` 的“粗糙近似”，而是专门与多手推演共适应的**去重轮首模型**——`evaluateState` 未去重地全额计入 `shipUnlockValue = 3 × roundsLeft`（而 `H` 乘 `shipMult=0.4`）与收入/科技片双重计价，在多手推演终点会系统性放大登船与收入项、挤占科研与成簇；`H` 的 `shipMult=0.4 / stockMult=0.6 / incomeMult=0.85 / mineAssetMult=0.5` 是多手推演不可或缺的平衡项。**明确封板：不得在 `roundRollout` 终点用 `evaluateState` 替代 `H`。** 开关已精确撤回，代码恢复零差异。

跑批目录：`goal-ues1-230101`。

### R5 改选 margin 消融、执行健康度审计与 18 族人机分族对照

1. **`endgameRollout.r5Margin=1`（叠加 `r5MaxTurns=3`，16 桌）**：**−0.609 VP**（普通联邦 +0.031，但登船 −0.109、科研 −0.234），与无 margin 的 `r5MaxTurns=3`（80 桌 −0.59 VP）指纹一致。证实 R5 多手推演掉分主因是**针对禁用 MPC 的较弱内部推演策略做优化带来的策略失配**，而非 <1 VP 混沌噪声；`r5Margin` 已精确撤回，保持 `r5MaxTurns=1`。
2. **执行健康度审计（`goal-noop-audit.ts`，8 桌 1,844 次主决策，`GAIA_DEBUG_EVAL_ERRORS=1`）**：**评分异常 0 次**；纯空转仅 **1 次空碗 `tech9`**（占 0.05%，15 次 `tech9` 中 1 次），不存在隐藏的执行崩溃或空转漏分。
3. **18 族人机均分对照（BGA 78 桌 312 座 = 167.93 VP vs 当前 AI 四池 320 桌 1,280 座 = 125.11 VP）**：
   - 差距最大三族：**Firaks**（真人 189.3 vs AI 130.2 / 1.69 联邦，**−59.1**）、**Taklons**（168.4 vs 110.8 / 1.68，**−57.7**）、**Nevlas**（160.7 vs 112.0 / 1.56，**−48.7**）；其次 Hadsch-Hallas（−46.3）、Lantids（−46.2）、Ambas（−45.3）。
   - 结构亮点：**Ivits AI 人均普通联邦已达 3.08**（130.6 VP）、**Bescods 2.47**（133.0 VP），证明 3+ 联邦在现有引擎/估价下完全可达。
   - **Firaks 升降机审计（`goal-firaks-elevator-audit.ts`）**：当前 AI Firaks 建成 PI 后（样本 3 席 R2、1 席 R3）**R2–R5 每轮 100% 使用 `firaks-down`（15/15），R4 同轮重升 Lab 3/4**——`firaks.ts` 的电梯机制已充分兑现；差距源于真人 70% 在 R1 即建 PI 的更早启动（但日志 1189/3156 行已封板早 PI 权重/日程）与全局扩张/蹭魔体量差距。
   - **Taklons / Nevlas 边界提醒**：`brainstoneExactCost`（6440 行）、`tech9` 反事实、Nevlas `pw-k` 限制（6242 行）均已封板；后续若攻这两族，需从**人类实盘中的脑石/魔力转化节奏**出发，寻找现有规则/估价之外的机制性缺口。

跑批目录：`goal-r5t3m1-230101`、`goal-ues1-230101`。

### 终局计数单次扫图与扇区位掩码提速（零决策差异，单局提速 15%）

1. **CPU profile 定位**（`230103` 单局 25.7s）：`finalCount` 及其子函数（`colonizedHexes` 数组分配、`colonizedSpaceSectors`/`colonizedDeepSpaceSectors` 每次 `new Set<string>()`、`piAcademyDistance`、`isColonizedBy`）合计占 **~14–18% CPU**——每次 `cashOutVp` / `finalExpectation` / `finalRankExpectation` 都为 2 块终局板 × 4 个玩家重复扫 8 遍图。
2. **优化（零策略变化）**：
   - 新增 `finalCounts(state, conditions)`：**单次扫图**同时算出全部 4 个玩家在所有终局条件下的计数（正确处理兰提达附加矿与建筑原主双方计数、Lost Planet、PI–最远学院距离、圣器小行星）；
   - 扇区计数改用每图缓存的 32 位掩码 + `popcount32`（只缓存 setup 恒定的扇区→位号映射，**绝不缓存可变建筑/殖民状态**，规避单测原地改 `state.map` 的陈旧缓存陷阱）；
   - `cashOutVp`、`finalScoring`、`position.ts finalExpectation`、`round-rollout.ts finalRankExpectation` 全部接入。
3. **验证**：
   - `turn.test.ts` 新增全终局条件逐座逐值等价 + 兰提达附加矿/Lost/PI 距离手术构造 + 原地修改隔离回归；
   - 全仓 typecheck、**1,059 项测试**与 `git diff --check` 通过；
   - 单局 `230103` 耗时 **25,719ms → 21,861ms（−15.0%）**，终分 `[[114,142,130,113]]` 完全一致；
   - 独立池前 8 种子（`230101–230108`）与 `goal-r6t6-230101` 终分及全部画像**逐指标零差异**。

### `stableStringify` 单次递归零中间对象序列化提速（零决策差异，累计提速 18.5%）

- **优化**：原 `stableStringify` 先经 `sortValue` 为每个节点分配新的排序对象/数组，再调用 `JSON.stringify` 二次遍历（占 ~5.2% CPU）；改为单次递归直接拼接字符串（V8 cons-string），严格保持 `JSON.stringify(sortValue(v))` 的全部边界语义（对象 `undefined`/函数/符号键省略、数组空位/`undefined` 转 `null`、`NaN`/`Infinity` 转 `null`、`-0` 转 `0`、`toJSON()`、根 `undefined` 返回 `undefined`、`BigInt` 抛 `TypeError`）。
- **验证**：`clone.test.ts` 新增与原版 `JSON.stringify(sortValue(v))` 的逐字节等价回归；typecheck、engine 310 / llm 436 项测试通过；单局 `230103` 耗时 **25,719ms → 21,861ms（finalCounts）→ 20,969ms（stableStringify）**，较本轮剖析前累计**提速 18.5%**，终分 `[[114,142,130,113]]` 不变；独立池前 8 种子与 `goal-r6t6-230101` 终分及全部画像**零差异**。

### 「升级至 0 矿」护栏负实验与低分座位断矿/科研偏食病例剖析（已精确撤回）

1. **人机版图 0 矿对照**（`goal-zero-mine-audit.ts` + BGA 78 桌快照 `8 - buildings["4"]`）：
   - 真人 Pass 时 0 矿率：R1 **5.1%**（16/312）、R2 **3.2%**（10/312）、R3–R6 **≈0%**；真人 Tinkeroids 0 矿率 **0%**（均 4.42 矿）。
   - 真人并非不在轮中升级至 0 矿——Darkanians/Tinkeroids/Nevlas 常在 R1 轮初把唯一矿升 TS/PI 解锁收入，但**同轮立刻补建 2–3 颗矿**再 Pass。
   - AI 前 8 种子（`230101–230108`）R1–R3 出现 16 次升级至 0 矿、8 次 0 矿 Pass（烧最后 QIC 致无矿为 0 次）；终局 `mines=0` 的 23 个座位均分仅 **101.35 VP / 1.48 联邦**（6–8 矿座位为 124.65–129.91 VP / 1.91–2.08 联邦）。
2. **已证伪：`lookahead.preserveLastMineUntilRound=4`**（在 `pruneCandidates` 中禁止 R1–R4 把最后 1 枚版图矿升级为 TS，不影响 2→1 矿）：
   - `230101–230116` 16 桌配对：**−0.625 VP**（125.484 vs 126.109）、普通联邦 **−0.094**、登船 **−0.125**、科研 **−0.281**。
   - **证伪机理（`230106` Tinkeroids）**：引擎轨道一级奖励是**一次性资源**——`nav` L1 仅 +1 QIC（**L2 才射程 2**）、`terra` L1 仅 +2 矿（**L2 才降为 2 矿/步**）。该局 Tinkeroids 开局 PI 落点 d1 唯一星球 `10,-4` (oxide) 与 d2 `12,-8` (ice) 均为抽中的 3 步星球（需 10 矿），花掉唯一 QIC 建 `11,-4` 后 5 矿/0 QIC/0 III 区魔力已无路可扩；基线走「唯一矿升 TS→Lab 拿 `tech9` → `sci` L3 充能 → `tech9` 充 4 魔 → `power4` 换 7 钱 → R2 登日食号免费建小行星矿」是**绝境下的资源引擎自救**（终局 141 VP / 6 矿）。硬拦升 TS 后 AI 手握 5 矿 13 钱却点 `sci` 后空过 R1，节奏反而崩坏。
3. **真正低分座位共性（`470128` Nevlas 69 VP、`360167` Darkanians 70 VP、`230158` Taklons 77 VP）**：
   - 不是单次升级归零，而是**前中期把魔力与知识过度灌入 `sci`/`eco`/`nav` L3–L4**（如 Nevlas R1 连换 6 次 `nevlas-pw-k` 冲 `sci` L4，前两轮仅建 1 矿），同时把 TS 继续升成 Lab 消耗掉，导致 R4 前版图矿与 TS 双缺、组联邦被迫付 3–7 颗卫星。
   - 后续改进需对齐单步前瞻与轮首 `H` 的口径，让「铺矿 + 保留 TS 形成多簇可连通电力」相对「纯爬收入轨」更有竞争力，而非用硬禁手拦升级。
- 默认配置 8 局 smoke 逐指标零差异；实验代码与手术测试已精确撤回，工作区恢复 `0529deb`。

### 收入科技片叶值去重负实验（`incomeTechTileMult=0`，16 桌 −1.109 VP）与 R1–R3 人机行动结构复核

1. **已证伪并撤回：`leaf.incomeTechTileMult=0`**：
   - **假设**：`totalIncome`（`values.ts:196`）已含标准收入科技片，而 `evaluateState`（`position.ts:407`）又按 `techTileMult=0.5` 计持有分，使收入科技片在单步前瞻合计 `1.0 + 1.2×(0.5+0.5) = 2.2×NPV`，高于建筑/轨道收入的 `1.6×NPV`；仅对 `kind==='income'` 标准片去掉叶值持有分（不动 `once`/`special`/`passive`/`trigger`），与 `H` 剔除收入片持有分的口径对齐。
   - **结果**（`run-shards.ts --processes 4`，`230101–230116` 16 桌）：**−1.109 VP**（125.000 vs 126.109）、普通联邦 −0.0625、R3 科技片 **−0.109**、登船 −0.125、科研 −0.203。
   - **结论**：收入科技片的富叶值重叠实际在驱动科技片获取；强行去重会进一步扩大本就落后的科技片缺口，与日志 2435 行 `techTileMult=0` 负结论一致。默认 `null` 4 桌 smoke 逐指标零差异，全部改动已精确撤回。
2. **飞船行动与登船时点审计复核**（`goal-ship-action-audit.ts`，16 桌；对照 78 桌真人）：
   - 前两轮累计登船：真人 **1.89 艘/座**（R1 1.36 + R2 0.53），AI 仅 **1.16 艘/座**（R1 0.90 + R2 0.27）；整局真人 **2.70 艘/座** vs AI **1.68 艘/座**。
   - `ship-upgrade-ts-lab` / `ship-tech-tile` 在 R1–R4 合法时选用率极高（>80%）；`ship-upgrade-mine-ts` 合法时常被普通 `upgrade mine→ts` 或建设替代。抽样 `230101 R2 Space-Giants`（step 79）证实：船格升 TS 单步前瞻 **184.31 > 普通升级 181.69**，但花 3pw 后剩余 `bowl3=1`，即使烧光 II 区也凑不够 4pw 用 `power3`，故 `roundRollout` 改选花 2o3c 保 4pw **属正确决策**，非估价 bug。
   - 历史封板边界已复核：`shipMult=1.0`、`shipSpecificMult`、`valuePerRoundLeft`、`earlyShipBonus`、`setup.futureMineMult`（全图与两格局部版）、`setupPairFollowUp`、`regionCluster`、`vpCostRate`（R1–R4 蹭魔接受率已达 96%–100%）均不再重开。
3. **R1–R3 人机主行动与科研轨/拿板分布复核**（AI 80 桌 320 座 vs 真人 78 桌 312 座，与日志 6339–6346 行一致）：

   | 指标（次/座） | 真人 R1 / R2 / R3 | AI R1 / R2 / R3 |
   | --- | --- | --- |
   | 建矿 `build-mine` | **2.186 / 1.853 / 2.192**（合计 6.23） | **0.925 / 0.344 / 0.588**（合计 1.86） |
   | 科研总级数 | 2.603 / 1.788 / 2.420 | 1.781 / 1.319 / 1.759 |
   | R1 扩张三轨 `nav+gaia+terra` | **1.920（73.8%）** | **0.466（26.2%）** |
   | R1 收入双轨 `eco+sci` | 0.509（19.6%） | **1.297（72.8%）** |
   | R1 拿 `tech8`+`tech6`（收入片） | 0.202 + 0.112 = **0.314** | 0.419 + 0.259 = **0.678** |
   | R1 拿 `tech9` / `tech1` / `techlf2` | **0.359 / 0.237 / 0.109** | **0.003 / 0.013 / 0.000** |

   - 标准片挂在哪条轨下由 `board.techTilePositions` 决定，拿片即升该轨；AI 在 R1 建 Lab/AC 时集中选 `tech8`/`tech6` 吃双重收入 NPV，连带把免费升轨灌进 `eco/sci`，而真人 R1 首选 `tech9`（充能行动）、`tech1`（1矿1Q）、`techlf2`（永久射程+1）并把 74% 升轨投入扩张三轨。
   - 下一轮优先核查 `opening-plan.ts` 在 R1–R2 对拿板/升轨组合的计划调整，以及为何 `tech8/tech6` 在 `openingPlan` 开启下仍垄断 R1 选板（注意 `tech9ActionMult`、`rangePassiveMult`、`navL1CommitMult`、`research.incomeMult` 等静态单价均已封板，不重开）。

### `opening-plan` 选板口径审计、最新生产版 78 桌真人 R4 接管全量账本与 R5–R6 连续建设探针（零正向触发，已撤回）

1. **`opening-plan.ts` 审计结论**：
   - `openingActionChange` 对同一 Lab/AC 升级的全部 `(techTile, research)` 载荷给相同计划分，R1–R2 选板与免费升轨完全由基础 `scoreTechChoice` 决定；在 R1 前瞻中 `tech8`（+4钱/轮）合计约 **+44 VP**（行动分 20 + 叶值收入 12 + 叶值持有片 12），而 `techlf2`（永久射程+1）仅约 **+7.6 VP**，故 `tech8/tech6` 垄断选板。
   - `openingPlan: false` 在轮末推进时代已两次复验为负（日志 5657 行 −1.134 VP、6114 行 −0.675 VP），保持开启。
   - `position.ts` 中 I/II 区豆按 `powerToken=2.0`、III 区按 `spendPower=1.8` 计价是**有意设计**（花 III 区豆退回 I 区避免叶值二次扣费），而 `H` 用 `Math.max(spendPower, powerToken)` 亦一致，非 bug。
2. **当前生产版（`050a310`，自对弈四池 125.11 VP）78 桌真人 R4 接管全量复测**（`goal-r4-vp-sources.ts`，4 分片，对照 `goal-r4-vp-sources-d3.jsonl` 与真人日志 6478 行）：
   - R4–R6 轮中过程 VP/座：真人 **94.173** | 旧 `d3`（无 R5+R6 MPC、无 `researchCommitMult=1`）**72.862** → 当前生产 **77.314（+4.452 VP）**，**仍落后真人 −16.859 VP/座**。
   - 分项（当前 vs 旧 `d3`）：联邦票面 **15.125**（+1.058，真人约 26，仍差约 11 VP）、轮次计分 **11.189**（+0.673）、`techAdvVp+triggerVp` **19.958**（+0.923，真人 25.28）、Pass **16.747**（+0.606）、圣器 **3.958**（+0.516）、蹭魔支出 −3.115（真人 R5/R6 支出更高）。
   - 机理核实：`closingValue`（`endgame.ts:228–245`）在 R5 **假设当前一手做完立即 Pass**（直接加 `roundPassVp`、结 R6 收入进 `endgameValue`）；`endgameRollout` 在 R5 第 1 手用真实整局推演修正了该近视（+2.03 VP），但 `createBaseAgent`（`index.ts:317–323`）内部推演策略禁用 MPC 后仍用 `closingValue` 打 R5 后续手，导致 `r5MaxTurns>1` 时针对「R5 打一手就 Pass 的弱内部策略」优化而产生策略失配（日志 6852 行）。
3. **已实现并撤回：`lookahead.closingDoubleBuildMult`（R5–R6 `power3/4` → 同轮连续两手建设真实三段结算）**：
   - 严格校验第二手建设确由资源格解锁（不买资源直接建第一手后第二手本已合法则跳过），结清拿板/蹭能 pending，按 `closingValue` 比价。
   - 探针（`230101–230104` 4 桌全部 R5–R6 `power3/4` 合法点）：真实解锁连续第二手建设共 **30 次**，但**严格优于单手建设的次数为 0**——因 `closingValue`/`endgameValue` 对不能当轮成联的 R5/R6 建设几乎不给边际分，收不回 4 魔力成本。无正向触发面，未跑 16 局跑批，代码已精确撤回至 `050a310` 零差异。
4. **下一轮切片**：仅修改 `endgameRollout` 的**内部推演策略**（`createBaseAgent` / `playoutR6ToEnd`）在 R5 的近视口径（如 R5 推演内使用 `roundRollout`/`evaluateState` 而非 `closingValue`，生产决策层不变），再检验 `r5MaxTurns=2/3` 是否能摆脱策略失配、兑现真人 R5 多手建设成联收益。

### R5 内部推演去近视消融（`r5PlayoutPolicy='rollout'`，16 桌 −1.344 VP，已撤回）与真人 R4 接管 Pass 库存审计

1. **已证伪并撤回：`leaf.endgameRollout.r5PlayoutPolicy='rollout'`**（仅让 `createBaseAgent` 在 R5 用 `endgameFromRound=6` + `roundRollout.maxRound=5` 替代一手即 Pass 的 `closingValue`，生产根决策层不变）：
   - 16 桌（`230101–230116`，`r5MaxTurns=1`）：**−1.344 VP**（124.766 vs 126.109）、联邦 −0.047、登船 −0.125、科研 −0.281。
   - **证伪机理**：内部推演在 R5 退回富叶值 `evaluateState + H` 后，重新放大了收入与登船的长期高估、压低当轮成联与科研里程碑兑现（与日志 6089 行 `endgameFromRound=6` −2.33 VP 同源）；继续扩 `r5MaxTurns` 只会放大该偏差，故未测 `r5MaxTurns=3`，开关与测试已精确撤回至 `df7f8ae` 零差异。
2. **真人 R4 接管局 AI Pass 时库存与合法行动审计**（前 8 桌 32 座）：
   - R4 Pass：均剩 `0.59矿 / 1.59钱 / 0.75知 / 0.72Q / 0.47 III区魔力`，合法建矿 **0**；
   - R5 Pass：均剩 `0.50矿 / 2.19钱 / 0.75知 / 0.59Q / 0.34 III区魔力`，合法建矿 0.12，**合法升级载荷 6.0**；
   - R6 Pass：均剩 `0.25矿 / 2.97钱 / 0.66知 / 0.44Q / 0.19 III区魔力`，合法建矿/升级/公共格均为 **0**。
   - **结论**：在真人 R4 版图上，AI 并非囤资源不花，而是同样把资源耗尽；R5 那 6.0 个合法升级全部来自 `917550510` Geodens 单座（9 矿 6 钱、8 矿在图）——逐手追踪显示它在 R5 先用 `pw1-c×2` 筹款后被 `endgameRollout` 改选 **Pass**，换取 R6 先手、`boosterlf3` +6 VP 与完整 7 点 III 区魔力，随后在 R6 打出 20 手连招（学院→导航→TS→Lab(免费矿)→2 联邦→高级片→3 次智能→两处船格），属 **MPC 正确的跨轮取舍**，非漏做升级。
   - 因此「同 R4 版图仍落后真人 −16.86 VP（少 1.22 联邦）」的核心不是花不出去，而是**资源在购买「Lab/AC + 科研」与「铺矿/TS 凑下一簇 7 PV」之间的分配结构**。
3. **同 R4 版图下联邦分组与 R4–R6 行动结构拆解**（`goal-r4-r6-breakdown`，312 座）：
   - R4–R6 新增联邦 `≤1 / =2 / ≥3` 三组：R4 初 VP 分别为 **21.4 / 19.6 / 12.1**，终分分别为 **139.6 / 149.2 / 152.8**，R4–R6 过程分 **67.4 / 73.8 / 84.2**——前期少抢表面 VP、多铺版图矿点与簇密度的座位，后期靠低卫星成联反超。
   - AI 在真人 R4 版图上的 R5 / R6 行动（次/座）：`upgrade` **1.96 / 1.67**、`research` **1.42 / 1.38**，而 `build-mine` 仅 **1.07 / 1.03**（真人 **2.26 / 2.12**）、`power-action` 仅 **0.15 / 0.20**（真人 **1.37 / 1.60**）。
   - 下一轮切片：检验待研发清单第 1 条的降噪方案——仅在 R2–R4 `chooseWithLookahead` 与 `reevaluateWithRoundRollout` **分歧**的干净主决策点，对两个分歧候选做 **公共随机数（CRN）多轨迹整局推演 1v1 仲裁**（控制单轨迹 Pass 顺位/抢格混沌方差，且只比 2 个候选以控制算力）。

### 中盘分歧点 CRN 多轨迹整局推演探针（算力与同步性双重证伪，关闭该路线）

- **探针**（`goal-crn-probe.ts`，`230101`/`230102` 两桌，推演策略关闭 `roundRollout` 与 `endgameRollout`，主行动 Top-2 分差 ≤2.5 时按 CRN 种子流随机）：
  - **分歧频率**：每桌 R2–R4 单步前瞻与轮末推演分歧 **28 / 20 次**（高于早期估计的 20%）。
  - **耗时**：即便关闭推演内 `roundRollout`，单对（A、B 各一局）整局推演仍需 **1,231–2,924ms**；若每分歧点跑 K=5 对 CRN 采样，单桌额外耗时约 **170–240s**（基线 ~25s 的 8 倍），不可行。
  - **CRN 降噪失效**：一旦候选 A/B 落点或 Pass 时点不同，后续 30+ 手立即进入不同状态分支，共享随机数流作用于完全不同的决策点，无法对冲 Pass 顺位与抢格混沌。实测 `detDiffAB` vs 5 条 CRN 样本差：
    - Taklons `power4` vs `power5`：单轨迹 **+35**，CRN `[+2, -9, +23, -8, -16]`（均值 **−1.6**）；
    - Bescods 异格 `bescods-up`：单轨迹 **−21**，CRN `[+43, +1, -16, +2, -17]`（均值 **+2.6**）；另一例单轨迹 +26，CRN `[+4, -25, +29, +16, +52]`（样本标准差 ~28 VP）。
  - **附带验证**：在方向一致的分歧样本中，现有 `roundRollout` 相对单步前瞻真实终分优势显著（Space-Giants 保 4 魔力走普通升 TS：+9 / CRN 均 +19.2；Tinkeroids R2 用 `booster5` 建矿而非 Pass：+29 / CRN 五条全负、均 +14），轮末推演本身健康。
- **结论**：中盘（R2–R4）整局 MPC（无论单轨迹还是 CRN 多轨迹）在算力与方差上均不可行，**正式关闭待研发清单第 1 条的整局推演方向**。按用户「全局精研后转向分种族专项」的指引，下一切片剖析人机差距最大的 **Taklons（AI 110.08 VP vs 真人 168.44 VP，−58.4 VP）**。

### Nevlas 投机换知病灶量化与「按需补知打包支付」消融（同族 −6.4 VP，已撤回）

1. **Nevlas 人机行为极端失衡**（修正 `goal-nevlas-audit.ts` 真人 `raceId` 误写 12 为 **13**，当前生产版 10 个定向 Nevlas 席 vs 真人 78 桌中 20 席）：
   - `nevlas-pw-k`（III 区 1 豆入 Gaia 换 1 知）：真人 **0.10 次/局** vs AI **14.00 次/局**（140 倍）；
   - 公共魔力格：真人 **9.45 次/局** vs AI **1.10 次**；船载魔力格：真人 **3.45 次** vs AI **0.00 次**；
   - PI 建成率：真人 **85%**（均 R3.35）vs AI **30%**；均分 真人 **160.7** vs AI **114.4**。
   - 根因：未建 PI 时 `costValue` 将 `powerTokenFromBowl3` 按 `R.powerToken=2.0` 扣、`knowledge` 按 `2.5` 加（静态 +0.5，叶值再 +0.7），AI 在**每次主行动后的持闸（`turnHold`）阶段**无脑把 III 区豆全换成知识囤货（即便凑不够 4 知），导致 III 区永远空虚、船格与公共魔力格瘫痪。
2. **已撤回：`lookahead.nevlasOnDemandKnowledge=true`**（`pruneCandidates` 跳过孤立 `nevlas-pw-k`，新增 `nevlasKnowledgePurchase` 仅在补足 4 知科研或 2 知船格的整链经完整 `evaluate` 严格更优时支付）：
   - 同 10 席 Nevlas 定向对照：`pwK` **14.0 → 2.7**、公共魔力格 **1.1 → 3.2**、船载魔力格 0 → 0.2、普通联邦 **1.5 → 1.7**、高级片 **0.3 → 0.5**、PI 建成率 30% → 40%；
   - **但 Nevlas 自身均分 114.4 → 108.0（−6.4 VP）**，登船 1.4 → 1.1。
   - **结论**：与日志 1083 行「禁用 `nevlas-pw-k` −178 VP」、`tech9` 反事实（−16.67 VP）、`navL1CommitMult`（−2.00 VP）指纹完全一致——**在现有自对弈均衡中，减少魔力→知识→科研的转化、转向铺矿与魔力格，虽使版图指标更像真人，却稳定降低终分**。已精确撤回全部代码，工作区恢复 `9a3739f`。
3. **待裁决的核心问题**：为何「更像真人的版图行为」在 AI 自对弈中反而掉分？正在用 `goal-r5-human-mine-cf.ts` 在 78 桌真人 R4–R5 轨迹上，对「真人 `build-mine`/`power3/4` vs AI 首选 `upgrade/research`」的分歧点做**四家基线策略真实打完终局**的配对反事实，检验是收官估价失明还是对手分布（互喂蹭魔密度）差异。
4. **78 桌真人 R4 建矿/资源格分歧点的真实终分反事实对拍**（`goal-r5-human-mine-cf.ts`，4 分片，真人轨迹在 R4 中断前共 **188 个分歧点**，四家禁用 MPC 的基线策略打完终局）：
   - 真人 `build-mine` / `power3` / `power4` 相对 AI 首选整体 **+299 VP（88 胜 91 负，均值 +1.59 VP/点）**。
   - **按 AI 首选类型拆分**：
     - AI 选 `build-mine`（16 例，真人选 `power4`）：AI 显著更强（真人改选均 **−8.00 VP**）；
     - AI 选 `form-federation`（58 例）：AI 更强（真人缓一手均 −1.21 VP）；
     - AI 选 `research`（12 例）：基本持平（−0.25 VP）；
     - **AI 选 `upgrade-ac1`（19 例）：真人建矿/买矿均 +7.37 VP（合计 +140 VP）**；
     - **AI 选 `upgrade-lab`（29 例）：真人建矿/买矿均 +3.76 VP（合计 +109 VP）**；
     - AI 选 `upgrade-ts`（5 例）：真人均 +12.80 VP（合计 +64 VP）。
   - **机理**：`scoreUpgrade`（`score.ts:1177–1181`）在 `pvGainDelta=false` 下给 `after = fedGroupValue(nearbyGroupPv(after))`，只要落点 2 格邻域（含自身）未入邦电力已 ≥7 PV，即便升级 **0 电力增量（TS→Lab）或向已满簇继续堆电力（升 AC1）**，仍白拿满额 **+40** 整组补贴，诱导把矿钱砸进老簇第 2/3 座 Lab/AC1 而非外围铺矿。全局 `pvGainDelta=true`（日志 944 行）因在 <7 PV 新簇也砍半拉力而扼杀首座 Lab/PI/AC；故本轮检验 **`upgrade.pvGainDeltaWhenComplete=true`**（仅当升级前邻域电力已 ≥ 门槛时改计 `after - before = 0`，<7 PV 新簇完全保留原整组拉力）。
5. **已证伪并撤回：`upgrade.pvGainDeltaWhenComplete=true`**（仅当升级前 2 格邻域未入邦电力 ≥ 门槛时改计 `after - before`）：
   - 默认 `false` 4 桌 smoke 逐指标零差异；手术回归覆盖 <7 PV 不变、6→7 PV 满额拉力保留、≥7 PV 归零及 Xenos PI 门槛 6。
   - 16 桌（`230101–230116`）配对：**−0.266 VP**（125.844 vs 126.109）、联邦 −0.016、登船 +0.047、科研 +0.031。
   - **触发面诊断**：仅 **5/16 桌**有差异（桌均差 +2/−8/+13/−6/−18 VP），因自对弈中 AI 凑够 7 PV 会当轮立即成联，很少留未入邦 ≥7 PV 簇到下一手再升级；人类 R4 版图上常见的「已满簇继续升 Lab/AC1」在 AI 自对弈中触发面窄，微小次序扰动主要体现为混沌噪声。不采纳，代码与测试已精确撤回至 `9a3739f`。

### CPU profile 驱动三项零决策差异提速（单局再提速 11.4%，累计 27.6%，已提交 `0a8ec74`）与 Ivits/禁入区假桥审计

1. **Profile 定位与优化**（`node --cpu-prof` 驱动 `goal-prof-driver.ts 230103 1`，按自身耗时与调用树反查）：
   - **续付指纹缩小（省 ~6.4% CPU）**：`heuristic2/index.ts` 的 `continuePayment` 与续付校验原对每个中间步做两次**整局 `GameState`（224 格 + 4 玩家 + 公共板，~30KB）`stableStringify`**；经核实全部支付计划中间步仅为 `free-conversion` / `burn`（`applyFreeConversion`/`applyGain`/`burnPower` 均只改行动玩家本人），改为 `{ phase, round, pending, turnHold, currentPlayerIdx, me }` 指纹（~300B），回滚/篡改拦截语义不变（`endgame.test.ts` 现有「状态改变时丢弃旧计划」直接覆盖）。
   - **`finalResourceVp` 纯算术化**：原每次调用 `{ ...p, resources, power, powerStats }` 克隆整个 `PlayerState` 并循环 `burnPower`；改为按 `burnable` 与脑石位置（II 区有普通豆时首烧送脑石入 III、其余 `burnable-1` 次送普通豆）纯算术计算，零克隆零循环。
   - **`cashOutVp` 零分配 + 联邦报价免除形状深拷贝**：`cashOutVp` 以 `finalScoring` 数组引用（含逐元素校验防原地换板）缓存条件列表，新增 `finalTileSeatAward` 只算目标座位（严格保持 `Math.floor(total / ties)`），替代每板 4 家数组映射；`federation.ts` 提取 `federationShapesCached`，`cheapestFederation` 直接读缓存形状长度，不再触发 `enumerateFederationShapes` 的防御性 `.map` 深拷贝（曾试 `createFederationQuote` 加 `byState` 包装，因同 `(state, idx)` 少重复调用反成开销，已弃用）。
   - **回归与验证**：`turn.test.ts` 新增 `cashOutVp` 全 9 条件/2 人中立位/并列/零计数/原地换板逐项等价与 `finalResourceVp` 全分支（脑石 5 位置 × II 区 0–7 豆 × Nevlas PI × Itars × 资源上限）等价回归，`federation.test.ts` 新增 `quote` 多预算与返回值隔离回归；全仓 typecheck、**1,063 项测试**与 `git diff --check` 通过；`230103` 预热后墙钟 **21,030ms → 18,628ms（−11.4%）**、CPU **21,759ms → 19,474ms（−10.5%）**（较本轮优化前 25,719ms 累计 **−27.6%**），独立池前 8 种子终分与全部画像**逐指标零差异**。
2. **Ivits 联邦机制与「旧联邦 2 格禁入区假桥」探针（`goal-fed-deadzone-probe.ts`）**：
   - Ivits 人均 **3.08 联邦**源于种族规则「同一网络累计每满 7 PV（7/14/21）即可再领标记」，普通族须组互不邻接的独立 7 PV 簇，规则不可直接迁移。
   - 假说：普通族距旧联邦 2 格建矿时，`nearbyGroupPv` 会把中间唯一空格紧邻旧联邦（禁放卫星）的不可桥接分量也相加。实测前 8 桌已有联邦后的 **366 次**可建矿决策：选距旧联邦 2 格仅 14 次，**踩中假桥 0 次**——现有禁入惩罚已有效规避，无需改动。
   - 复核历史 `goal-r5mpc2-230101` vs `goal-r5mpc1-230101` 同 40 种子严格配对：**−0.144 VP**（123.831 vs 123.975），证明 `r5MaxTurns=2` 当年不仅因耗时搁置、本身即微负，不借提速重跑。
3. **全量 18 族权威人机对照**（真人以 `infos/<id>.json` 官方结算分为准——**注意日志末尾 `player.score` 是收官前快照，直接读会低估 ~57 VP**；AI 为四池 260 去重桌 1,040 座）：

   | 种族 | 真人 n / VP / 联邦 | AI n / VP / 联邦 | ΔVP (AI−人) | Δ联邦 |
   | --- | --- | --- | ---: | ---: |
   | Firaks | 20 / 189.30 / 3.25 | 57 / 128.67 / 1.65 | −60.63 | −1.60 |
   | Taklons | 18 / 168.44 / 3.11 | 59 / 110.08 / 1.73 | −58.36 | −1.38 |
   | Nevlas | 20 / 160.70 / 3.40 | 60 / 112.00 / 1.57 | −48.70 | −1.83 |
   | Geodens | 27 / 175.63 / 3.74 | 51 / 127.65 / 1.86 | −47.98 | −1.88 |
   | **Ambas** | 25 / 176.48 / 4.60 | 67 / 129.52 / 2.24 | **−46.96** | **−2.36** |
   | **Hadsch-Hallas** | 29 / 170.72 / 3.90 | 59 / 124.12 / 1.92 | **−46.61** | **−1.98** |
   | Lantids | 11 / 170.64 / 3.64 | 60 / 124.58 / 2.10 | −46.05 | −1.54 |
   | Ivits | 18 / 169.89 / 4.39 | 52 / 131.67 / 3.08 | −38.22 | −1.31 |
   | Xenos | 23 / 176.78 / 4.30 | 60 / 139.87 / 2.02 | −36.92 | −2.29 |
   | Moweyds | 11 / 160.00 / 4.64 | 67 / 124.49 / 1.84 | −35.51 | −2.80 |
   | Darkanians | 6 / 125.17 / 3.67 | 51 / 111.80 / 1.67 | −13.36 | −2.00 |

   - 下一轮优先审计尚无专属序列验证器且 VP/联邦双缺口大的 **Ambas（建筑互换）** 与 **Hadsch-Hallas（信用抵矿/买 QIC）**。

### Ambas（建筑互换）与 Hadsch-Hallas 专项审计：PI 漏配死代码与三侧裁决口径断层（实验中性，已撤回）

1. **机制与真人复盘对照**：
   - **Ambas**：起始导航 L1、基础 +2 矿；PI 收入 `{chargePower:4, powerToken:2}`，能力为每轮一次主行动将 **PI（3 PV）与场上任意己方矿（1 PV）互换**且**不改变两格已有联邦归属**（`board-actions.ts:571–583`）。真人 25 席 **100% 在 R3–R5 建 PI**（R3: 3、R4: 15、R5: 7），R4–R6 人均互换 **2.48 次/局**；AI 80 桌中仅 **0.72 次/局**、定向 12 席 **PI 建成率仅 25%**。
   - **真人病例（`918108077` R4）**：Ambas 在 `ore=0, qic=0, bowl2=0, bowl3=0`、已持 3 联邦时，把 PI 从 `(0,0)` 换到 6 格外的 `(-6,6)` 后 Pass——本轮付不起卫星费，先把 3 PV 空投到外围养簇，下轮领收入再成联。
   - **Hadsch-Hallas**：PI 解锁 `4c→1q`（静态 0 分）、`3c→1o`（−0.5）、`4c→1k`（−1.5）；其中买矿/买知在 R1–R4 被负分免费兑换剪枝，但历史 `resourceBridge.factionPiOnly`（日志 335 行）与 `hadsch-cash-funding` 早 PI + 信用筹资（日志 4581 行）均已实测负收益并封板，不重开。
2. **发现的真实代码缺陷（`position.ts`）**：
   - `factionAbilityPotential`（332–348 行）专为 `ambas-swap` 写了每轮已用扣减逻辑（340–344 行），**但 `PI_VALUE_PER_ROUND`（231–235 行）漏配了 `ambas`**，导致 `perRound === undefined` 在 339 行提前 `return academy`——Ambas 分支成为**不可达死代码**，叶估值中 Ambas PI 能力持续价值恒为 0。
3. **两项定向消融（12 席 `590101–590112` 固定 Ambas 种子，`goal-ambas-audit.ts`，均不采纳并已撤回）**：
   - `federation.ambasSwapClusterMult=1`（`ambasSwapValue` 在当手无可付联邦时，补最大未入邦分量 `fedComponentValue` 边际簇价值，替代一律计 0）：联邦 **1.917 → 2.000（+0.083）**、全桌 VP +1.08，但 Ambas 本人 VP **125.083 → 124.917（−0.17）**——因 PI 建成率仅 25%，触发面太小。
   - `leaf.ambasPiValuePerRound=4`（接通 `factionAbilityPotential` 的 Ambas 分支）：12 席**逐字节零差异**！
   - **零差异根因（再次印证日志 6585 行「三侧同源」铁律）**：
     1. R2–R3 大多数决策点 `tsLeft=4`（TS 建成即升 Lab/AC，版图无 TS 可升 PI，`piLegal=false`）；
     2. 仅有的两次 PI 合法点（`590101 R3`、`590103 R2`），单步前瞻仅落后 Lab **3.4 / 5.6 分**，但 R1–R4 由 `roundHorizonValue`（`H`）裁决、R5–R6 由 `closingValue` 裁决，**这两处均不含 Ambas PI 能力分**，只改 `evaluateState` 无法传到最终决策。
   - 所有实验开关已精确撤回，工作区恢复 `9c61947`。

### Ambas PI 能力三侧同源补齐消融（12 席 +0.50 VP，全局噪声量级，已撤回）与 `cloneState` 隔离边界确认

1. **双侧同源实验**（`leaf.ambasPiValuePerRound=4` 同时接入 `position.ts` 叶估值与 `round-rollout.ts` 轮首估值 `H`，叠加 `federation.ambasSwapClusterMult=1`；12 席 `590101–590112` 固定 Ambas 种子）：
   - Ambas 本人 VP **125.083 → 125.583（+0.50 VP）**，普通联邦 **1.917 → 2.000（+0.083）**，全桌 VP 不变（495.584），PI 建成率仍 **25%（3/12）**。
   - 接入早退分支后，原 340–344 行的 `ambas` 三元表达式直接触发 **TS2367（类型无交集）**，从编译器层面证实原代码确为不可达死代码。
   - **结论**：双侧同源后方向虽为正，但 Ambas 占随机池 1/18，折算全局约 **+0.03 VP/座**，属纯噪声；且核心阻塞仍是「TS 建成即升 Lab/AC 导致 R2–R3 版图无 TS 可升 PI」（已封板领域），不扩样，全部开关已精确撤回至 `09bcf13`。
2. **`cloneState` 优化边界确认**：当前 `cloneState` 占 CPU ~8.85%，但每次需深拷 224 格 `HexState` 及 `federations` 数组；日志 6417 行已实测并明确「`hex.federations` 有原地 `.push`，**不共享空数组**」。在未做全引擎写时复制（COW）改造前共享引用有跨分支污染风险，不改动 `cloneState` 隔离语义。
3. **后续方向**：局部估价与分族单点修补在当前高度耦合的 `evaluateState + H + closingValue + MPC` 体系下已全面进入噪声平台；后续若要向 160+ VP / ≥3 联邦突破，需要**整局策略层面的范式升级**（如：利用累计 27.6% 提速后的算力，在 R4–R6 引入**多手协同建设-成联包规划**，或将 `H` 与 `closingValue` 统一替换为可学习/可微调的**局面价值网络**，而非继续逐项叠加手工估价项）。

### R5 多手/跨轮建设成联包的真实四家整局终分探针（19 包仅 1 胜，净 −228 VP，关闭该路线）

- **探针**（`goal-r5-package-probe.ts`，`230101–230108` 共 8 桌、**379 个 R5 干净主决策点**）：
  - **包生成**：① 同轮三手 `[建矿/升TS → 建矿/升TS → 组联邦]`（须比第一手后直接成联更少卫星或新可成联）；② 跨轮 `[建矿/升TS → Pass → 引擎真实结清轮初收入与盖亚阶段后在 R6 组联邦]`（限 R5 当轮无可付联邦时）。
  - **执行口径**：`playoutPackage` 在每步己方主行动之间，由**四家禁用 MPC 的基线策略真实轮转**（自动结清拿板/蹭能 pending、`confirm-turn`、对手真实抢格与轮初收入），**每一步均在当时的真实合法行动集中精确匹配**，被对手阻挡或资源不足即判不可执行；终局取精确 `cashOutVp` 与生产首选的真实整局推演终分对比。
- **结果**：
  - 379 个 R5 决策点仅生成 **19 个**此类包（全部可执行）；
  - **仅 1 个严格胜出**（`230102` Taklons 第 10 手 `[upgrade→ts, build-mine, form-federation]`，**+3 VP**）；
  - **其余 18 个全部掉分，合计 −228 VP（均 −12.0 VP/包）**。
- **结论**：此前 `closingFedChainMult`（−0.050 VP）与 `endgameBuildFederationMult`（−0.375 VP）的负结论**并非 `closingValue` 近视造成的误判**——即便用完全真实的四家轮转与终局结算，在 AI 自对弈均衡下，R5 花 2–3 手铺矿凑联邦也会让渡价值更高的科研里程碑、高级片与船格节奏。**正式关闭「R4–R5 多手/跨轮凑联邦包」方向。**
- 另核实 `upgrade.chargeOfferMult=0`（无额外送能惩罚）、`chargePenalty`（日志 712 / 3084 行封板）。生产代码零改动。

### 收官推演 Top-3 按行动落点去重消融（`endgameRollout.diverseCandidates=true`，16 桌 −0.531 VP，已撤回）

- **假设**：`r6RolloutCandidates` 取单步收官分 `ranked.slice(0, 3)` 时，常被同一建筑升级的 3 个拿板/升轨载荷占满，挤占联邦/公共魔力格/船格的推演名额；保持 `maxCandidates=5` 不变，按行动落点键（`up:hex:to`、`mine:hex`、`res:track`、`fed`、`ship:ship:action`、`board:action`）去重取前 3，或能释放推演槽位。
- **结果**（`230101–230116` 16 桌，4 进程）：
  - 默认 `false` 4 桌 smoke 逐指标零差异；
  - 候选开启后 **−0.531 VP**（125.578 vs 126.109）、普通联邦 −0.047、登船 −0.109、科研 −0.109。
- **证伪机理**：在 R5–R6，`closingValue`/`remainingResearchValue` 对「同一升级配哪张科技片能在末轮多兑现一次船格/科研」的近似并不精确，对**同一落点的多个拿板载荷**跑真实整局推演恰恰提供了高价值的精细套利；而按落点去重后挤进来的低位结构候选在真实终局中本就更差（与日志 6860 行 `maxCandidates=7` −0.141 VP 同源）。不采纳，开关与测试已精确撤回至 `d035979`。

### 累计 27.6% 提速引擎（`0a8ec74`）80 局独立池全量零差异验证与 R5 Pass 助推片终分翻盘发现

1. **80 局独立池全量验证**（`bench/out/full80-speed-230101`，`230101–230180` 80 桌 320 座，对照 `goal-r6t6-230101`）：
   - **终分与全部画像逐指标零差异**：VP `124.346875` vs `124.346875`、普通联邦 `1.940625` vs `1.940625`、R3 科技 / R3 高级 / 登船 / 科研全部 `delta=0`；
   - **全量逐手决策日志（`decisions.jsonl`）比对**：共 **36,619 次决策**，逐字段（`seq/seat/phase/round/legalCount/chosen/degraded`）比对 **0 处不一致**；
   - **耗时**：4 进程墙钟 **13m41s**（user CPU 42m05s，含桌面 Chrome 高负载干扰）；
   - 本地 `8430` 服务已用 `nohup + disown` 重启加载该引擎；`AGENTS.md` 已同步最新基线、耗时与封板边界（保持精简）。
   - 附：真人 R1 日志中的 `payStr:'[BS]' → gainStr:'[ORE1]'` 已核实为 Taklons 用脑石（当 3 魔力）支付 `pw3-o` 买矿并靠 `tech9`/蹭魔循环充回 III 区，引擎 `free.ts:90–96` 早已支持，非规则缺失。
2. **新发现：R5 Pass 助推片在真实终局推演下的高翻盘率**（`goal-r5-booster-playout-probe.ts`，`230101–230104` 4 桌 196 个 R5 决策点）：
   - 根因：`endgame.ts` 的 `projectedBooster` 仅按 `points + resources/3` 固定线性单价估收入，**完全不计助推片特殊行动**（如 `booster4` R6 免费 1 步改造建矿、`boosterlf4` 立即盖亚转化），且 `topK.pass=1` 使 AI 从不比较第 2/3 助推片在 R6 的真实兑现。
   - 探针结果：对前 4 个静态 Pass 候选逐一跑真实整局终分推演，**99/196（50.5%）决策点静态首选助推片非终局最优**（翻盘均差 **+6.29 VP**，最高 +14/+18/+20 VP）；在 AI **实际选择 Pass** 的 16 个座位中，**6 次（37.5%）选错片，合计损失 +40 VP（人均 +2.50 VP/座）**。
   - 本轮实现 `leaf.endgameRollout.r5PassBoosterPlayout`（默认 `false`）：仅在 R5 已决定直接 Pass（无前缀兑换，避免与 `sellOverflowOreBeforeIncome` 按原片收入算好的卖矿数冲突）时，对全部合法助推片逐一做 R6 真实终局推演，严格更高才改选、平局保留原片。正在跑 16 局配对验证。

### R5 Pass 助推片整局终分优选消融（`r5PassBoosterPlayout=true`，16 桌 −0.516 VP，证伪已撤回）

- **工程修正**：初版未在 `createBaseAgent` 覆盖中关闭 `r5PassBoosterPlayout`，内部基线在 R5 Pass 时递归触发嵌套整局推演，导致 `230105` 单局耗时暴涨至 293s；补双重防递归（`createBaseAgent` 强制 `enabled:false, r5PassBoosterPlayout:false` + 根判断 `egRollout.enabled && ...`）后单局恢复 **12.8s**，配防嵌套回归测试（typecheck 与单测通过）。
- **16 桌配对结果**（`bench/out/exp-r5bp1-230101` vs `goal-r6t6-230101`，`230101–230116`）：**−0.516 VP**（125.594 vs 126.109）、普通联邦 −0.031、登船 −0.125、科研 −0.047。
- **证伪机理**：单桌静态反事实中 R5 Pass 选错助推片人均潜在 +2.50 VP 是固定对手轨迹的口径；进入自对弈后，改选助推片改变 R5 Pass 顺位、助推片池分配与 R6 抢格路径，静态局部增益被单轨迹混沌与顺位让渡完全抵消（与 `diverseCandidates` −0.531、`r5MaxTurns=3` −0.591 指纹一致）。不采纳，实验代码与测试已精确撤回至 `0a8ec74`，typecheck 与 `endgame-rollout.test.ts` 全绿。

### 当前引擎（`0a8ec74`）R4 轮首与终局全维度结构复核

- **数据口径**：真人 = 78 桌 312 席 `bench/out/goal-human-r4-roots.jsonl` 精确 R4 轮首快照（含 `infos` 选项核验：78/78 开启 LF，44 桌含种族竞拍，故真人无竞拍等值实力略高于 167.926 VP）；AI = 前 16–20 桌 R4 轮首（`goal-r4-current.ts` / `goal-r4-tracks.ts`）+ 80 桌 320 席终局画像（`full80-speed-230101`）。
- **R4 轮首对照（真人 vs AI）**：
  - **表面节奏相同**：VP `19.50 vs 17.97`、已组联邦 `0.83 vs 0.77`（真人早期大量花 VP 蹭魔与探船，得分集中在 R4–R6 及终局结算）；
  - **版图骨架断崖**：殖民建筑 `8.33 vs 6.06`（−2.27）、矿 `4.86 vs 3.16`（−1.70）、TS `0.72 vs 0.34`（−0.38）、未入邦电力 `7.23 vs 3.73 PV`（−3.50，真人已备好整个第二簇，AI 仅半簇）、星球类型 `4.20 vs 3.73`、扇区 `4.25 vs 3.52`；
  - **引擎组件缺口**：登船 `2.35 vs 1.52`（−0.83，其中叛乱 0.651 / 暮光 0.657 / 日蚀 0.538 / 火星 0.500）、科技片 `3.35 vs 2.50`（−0.85，真人 R4 初 `tech9` 持有率 0.583、`tech1` 0.397、`techlf2/3` 0.199/0.321）、高级片 `0.24 vs 0.11`；
  - **资源滞留**：AI R4 初手握 **12.16 钱 / 6.81 知**（真人 9.39 / 4.76），QIC 仅 0.42（真人 0.83）——并非缺钱缺知，而是缺矿、缺射程导致钱花不出去。
- **终局画像（AI 80 桌）**：普通联邦 `1.941`（耗卫星 `7.287` 颗，即 **3.75 颗/联邦**，远高于真人 R4 初的 1.84）、矿 `6.153`、**TS 仅 `0.863`**、Lab `1.975`、PI/AC `1.919`、高级片 `0.772`、登船 `2.019`、科研 `14.747`。
- **R4 轮首六轨对照（`goal-r4-tracks.ts`，真人 312 席 vs AI 80 席；注：该脚本 diff 列误除以 `hn`，以下按两列均值实算）**：

  | 轨道 | 真人 R4 | AI R4 | 差值 (AI−人) |
  | --- | ---: | ---: | ---: |
  | 扩张四轨 `terra / nav / int / gaia` | 1.43 / 2.24 / 0.79 / 1.45（合计 **5.91**） | 0.70 / 1.24 / 0.33 / 0.57（合计 **2.84**） | **−3.07** |
  | 收入双轨 `eco / sci` | 0.89 / 0.71（合计 **1.60**） | 2.40 / 1.29（合计 **3.69**） | **+2.09** |

- **估价机理定位**：在 `ore=2.5 / credits=1.0 / knowledge=2.5` 单价下，`mine→TS` 收入仅从 1 矿（2.5）变 3–4 钱（3–4），净增 +0.5~1.5/轮，且 `H` 仅给矿 `mineAssetMult=0.5`（+5/座）、TS 资产为 0；而 `TS→Lab + 收入片 + eco/sci` 单手即可叠出 +7~10/轮收入 NPV。同时射程在 `scoreAction` 仅 6/级、`evaluateState` 仅 3/级（`rangePerStep=6×0.5`）、`H` 硬编码 **4/级**（`round-rollout.ts:272` 未读 `cfg.research.rangePerStep`），远低于 `eco` 收入轨在 `H` 中的 +15~25 分，导致 R2/R3 因射程不足无便宜矿可建、继续爬收入轨囤钱。

### 三侧同源射程可达星球估价消融（`research.reachableRangeMult=3`，16 桌 −6.828 VP，明确证伪已撤回）

- **实现**：新增零分配辅助 `reachableRangeGain(state, seat, range)`（单次扫图算 `reachablePlanets(range) - reachablePlanets(1)`），在 `evaluateState`（`developmentPotential`）与 `H`（`roundHorizonValue`）中同时替换固定射程单价，与 `scoreResearch` 的「每颗新可及星球 ×3」同口径；默认 `0` 时 4 种子逐字节零差异，开启后单局耗时 ~20.3s（几乎无额外开销）。
- **16 桌配对结果**（`bench/out/exp-reach3-230101` vs `goal-r6t6-230101`）：**−6.828 VP**（119.281 vs 126.109）、普通联邦 −0.031、科研总级数 **−1.078**、R3 科技片 −0.172、登船 +0.109。
- **证伪机理**：`H` 无 `0.5` 折减，射程 2/3 在 `H` 中一跃变成 +30~45 分的超大项，导致 `roundRollout` 疯狂付知识冲 `nav`，挤占了「升 Lab → 拿科技片 → 免费科研」的核心引擎（R3 科技片与总科研级数反降），同时可达星球数包含大量付不起改造的异色星/小行星，有射程无矿石仍无法变现。再次印证：**在现有自对弈均衡中，单独抬高任一扩张基础设施权重都会挤占科技片-科研引擎而大幅掉分**。全部代码与测试已精确撤回至 `0a8ec74`，typecheck 通过、`git diff -- packages/` 为 0。

### Moweyds 能量环估值倒挂实证与 `moweydsRingFix` 消融（随机 16 桌 −0.375 VP / 定向 12 席本人 −1.25 VP，已撤回）

1. **人机结构缺口与手术实证**：
   - 真人 11 席 Moweyds 均分 160.0 VP / **4.64 联邦**，R4 轮首 **11/11 已建 PI、10/11 已放满 3 环（R1–R3 每轮 1 环）、10/11 已组 2 联邦**；AI 80 桌 16 席均分 127.1 VP / 1.875 联邦，整局仅放 **0.375 环/席**（全在 R3–R6），常不建 PI 直冲 Lab→AC，末轮被迫付 **12–13 颗卫星** 硬组联邦。
   - 手术探针（`goal-moweyds-ring-probe.ts`，R2 已建 PI + 相邻 PI(3)+Lab(2)=5 PV + 外围 1 矿）：放环在 PI 上即解锁 **2 格 0 卫星联邦形状**（Lab 基础 PV 实为 2，PI/AC 为 3），但旧版 `factionAbilityPotential` 将当次最佳环跳分 `bestPowerRingValue=19.59` 乘以全部剩余轮数（×4×0.7），放环后该项暴跌 **−41.14**，导致**叶估值净倒扣 −25.35**、放环前瞻总分比首选建矿低 **66.6 分**。
2. **候选实现（`leaf.moweydsRingFix`，默认 false）**：
   - `powerRingValue` 补入「放环前后 `fewestFederationSatellites` 变化」（无联邦→有联邦 +`federation.base`，减少卫星 ×`satelliteCost=4`）与「+2 PV 对 2 格内未 Pass 对手的蹭魔增益」；
   - `factionAbilityPotential` 中 Moweyds 每轮剩余环价值封顶为 6，消除单次成联尖峰乘全轮数的倒挂；手术下 `evalDelta` 由 −25.35 修复为 **+11.60**，配定向回归测试。
3. **配对结果与不采纳原因**：
   - **随机池 16 桌（`exp-mowfix1-230101`）**：**−0.375 VP**（125.734 vs 126.109）、联邦 +0.016；仅 4 席 Moweyds，3 席因未建 PI 完全零差异，唯变动的 `230114` 本人 +5 VP / +1 联邦但卫星 3→9、同桌 Itars −9 VP。
   - **固定 Moweyds 定向 12 桌（`mow-base-580101` vs `mow-fix1-580101`）**：**10/12 席逐字节零差异**（未建 PI 或未触发环）；仅 `580101`（129→110）与 `580104`（93→97）变动，**Moweyds 本人均分 116.667 → 115.417（−1.250 VP）**，全桌均分仅 +0.229 VP。
   - **结论**：放环估值倒挂虽在数学上真实存在，但 AI Moweyds 的核心阻塞在上游「不建 PI、无紧凑 5 PV 簇」，仅修放环估价触发面极窄且改变轨迹后本人净负；不采纳，代码与测试已精确撤回至 `0a8ec74`。

### 全族 Pass 前漏收扫描与 R5 飞船 VP 计分格真实终分仲裁（`shipVpBeforePass`，四池 320 桌 +0.177 VP，正式采纳）

1. **Pass 漏收扫描（`goal-pass-leak-probe.ts`，12 桌 48 席 R1–R5 共 240 次 Pass）**：
   - **`unusedShipVp` 14 次**：Pass 时火星 `ship-vp-per-tech` / 日蚀 `ship-vp-per-planet` 仍合法可付（费 2Q）；
   - `creditOverflow` 5 次（如 `230103` Hadsch-Hallas R3 `20+13`、R4 `30+11`、R5 `26+15`，已核实该席**未建 PI**，无 `4c→1q` 免费出口，决定 Pass 时不可规避，排除）；
   - `unusedShip2c1q` 7 次（留 3pw 到下轮 vs 换 2c1q 属正常取舍）、`unusedTinkering:tink2` 1 次。
2. **病灶定位**：R5 第 2 手起 `endgameRollout` 已关闭，`closingValue`/`endgameValue` 天真假设「留 2 QIC 到 R6 仍能全额兑现船格/科研」，无视**飞船行动格全场每轮仅 1 次、已登同船对手会抢先占用**（日志 4093 行亦注明未模拟对手抢格），且 `scoreShipAction` 按 `2Q×4=−8` 扣成本导致静态分偏低（+5~8 VP 行动静态仅 −3.5~−0.5）。
   - 追踪实证：`230101` R5 Bescods 留 2Q Pass，`tfmars:ship-vp-per-tech` 在 R6 被 Xenos 抢走；`230104` R4/R5 Ambas 连续留 2Q Pass，R6 被 Moweyds 抢走。
   - 真实四家终分反事实（`goal-shipvp-cf-probe.ts`，12 桌）：**8 个 R5 触发点 7 正 1 微负（−2），净 +58 VP（均 +7.25 VP/触发）**（`230101` +21、`230102` +8、`230103` +6、`230104` +4、`230108` +3、`230109` +8、`230110` +10、`230111` −2）；即便对手全已 Pass 也常因 R6 手数不足留 QIC 不如当轮兑现（+8 VP）。
3. **候选实现与 16 桌结果**：
   - 新增 `leaf.endgameRollout.shipVpBeforePass`（默认 `false`）：仅在 R5、LF、无 pending/turnHold、无进行中筹资前缀且原选直接 Pass 时，若合法行动含飞船 VP 计分格，用 `playoutR6ToEnd`（内部基线强制 `enabled:false`，无递归）比较 `[pass]` 与各计分格首步的真实终分，严格更高才改选；配 `endgame-rollout.test.ts` 手术与防嵌套回归。
   - 默认关闭 2 种子逐字节零差异，单局几乎无额外耗时（每席仅触发 ~0.2 次）。
   - **16 桌配对（`exp-svb1-230101` vs `goal-r6t6-230101`）**：**+0.406 VP**（126.516 vs 126.109），桌级 5 升（+3.75/+0.25/+6.00/+1.25/+0.50）、3 降（−2.25/−1.00/−2.00）、8 平；普通联邦 −0.047、登船 −0.078。已启动独立池 80 桌全量配对（`exp-svb1-80-230101` vs `full80-speed-230101`）。
   - **真人复盘交叉印证**：78 桌真人（`notifyAction` 31/32）在 **R5 使用飞船 VP 格 0.388 次/座**（110/312 个 R5 轮次全部在 Pass 前用掉），AI 仅 **0.219 次/座**（68/320，−0.169/座）；而 R6 双方几乎持平（真人 0.487 vs AI 0.466）——缺口精确集中在 R5 的「留 Q 赌下轮」。已并行启动全新池 `360101–360180` 80 桌（`exp-svb1-360101` vs `goal-r6t6-360101`，前 2 种子已验基线同源）。
   - **独立池 80 桌结果（`exp-svb1-80-230101` vs `full80-speed-230101`，墙钟 14m18s）**：**+0.1656 ± 0.1391 VP/座**（124.5125 vs 124.346875），桌级 **11 胜 7 负 62 平**（80 桌共触发 19 次改选）；普通联邦 −0.0125、登船 −0.0219、科研 −0.0281。幅度较 16 桌快筛回落，属弱正向，需视 `360101` 与 `470101`（已验基线同源并启动）两池方向决定是否采纳。
   - **全新池 `360101–360180` 80 桌（`exp-svb1-360101`，墙钟 23m26s）**：**+0.1156 ± 0.0999 VP/座**（124.18125 vs 124.065625），桌级 **7 胜 3 负 70 平**；普通联邦 +0.00625、登船 +0.0031。
   - **全新池 `470101–470180` 80 桌（`exp-svb1-470101`，墙钟 12m57s）**：**+0.3219 ± 0.1291 VP/座**（126.521875 vs 126.200），桌级 **14 胜 5 负 61 平**；普通联邦 −0.0031、登船 +0.0156。
   - **三池 240 桌合计**：**+0.2010 ± 0.0701 VP/座（32 胜 15 负 193 平，约 2.9σ）**，三池全部同号，联邦与登船净漂移 ≈ 0；`fixed` 四段池（`7001/9001/11001/12001` 各 20 桌，前 2 种子已验基线同源）验证中。
   - **`fixed` 四段池 80 桌**：`7001` **+0.3125**（5胜2负13平）、`9001` −0.1125（1胜2负17平）、`11001` +0.0125（1胜1负18平）、`12001` **+0.2000**（2胜2负16平），**`fixed` 池整体 +0.1031 VP/座（9 胜 7 负 64 平）**。
   - **正式采纳（四池 320 桌全部正向，提交 `3cdf878`）**：四池合计 **125.11484 → 125.29141 VP（+0.1766 ± 0.0619 VP/座，41 胜 22 负 257 平，t≈2.85）**，普通联邦 1.96406 → 1.95625（−0.0078，噪声）；全新种子 `610101–610130` 混坐互换 60 局同座分差 **+0.2500 ± 0.4734 VP**（同向）。已将 `shipVpBeforePass: true` 写入 `EVAL_OVERRIDES.leaf.endgameRollout` 并同步 `AGENTS.md`。

### R5 叛乱号购片（`ship-tech-tile`）真实终分复核（`shipTechTilePlayout`，四池两正两负合计 +0.088 VP，不采纳已撤回）

- **反事实扫描（`goal-r5-qic-ship-cf.ts`，16 桌 R5 全部主决策点）**：暮光 `ship-rescore-fed` 无缺口（12 点净 −4 VP，0 次 Pass 漏用）；叛乱号 `ship-tech-tile` 在 5 桌触发，其中 `230115` Ivits 连续 5 手真实终分高出 **+18~+27 VP**、`230110` Lantids 高出 +6~+11 VP，而 `230114` Space-Giants（资源充沛）为 −5~−13 VP。
- **病灶拆解（`goal-dissect-230115-r5.ts`）**：
  1. `scoreResearch(nav)` 含「新可及星球 ×3」大额奖励（+35.6），而 `ship-tech-tile(..., track:'nav')` 走 `scoreTechChoice` **不含该项**，还倒扣 `3Q×4=12` 与槽位费，导致 AI 宁花 4 知识裸升轨，也不花 3Q「升同轨 + 白拿科技片 + 留知识」；
  2. R5 `roundsLeft=1` 下收入片 NPV 被 `late.incomeMult` 折到极低（`tech3` 每星球类型 1 知在 R6 实际能支撑 1–2 次额外科研里程碑，静态却近乎零价）。
- **实现**：新增 `leaf.endgameRollout.shipTechTilePlayout`（默认 `false`）：R5 干净主决策（无 pending/turnHold/payment/Baltaks 二连研究，且原选非免费动作/已购片）若 `ship-tech-tile` 合法，对剪枝后静态前 3 载荷与原选逐一跑 `playoutR6ToEnd`，严格更高才改选；配 `endgame-rollout.test.ts` 手术与防嵌套回归。
- **16 桌快筛（`exp-stt1-230101` vs `exp-svb1-80-230101` = `3cdf878` 基线）**：**+0.156 VP**（126.672 vs 126.516），联邦 +0.016、科研 +0.109；仅 `230115` 变动（桌均 +2.50 VP：Ivits 118→121、seat3 130→145），其余 15 桌逐字节零差异。因触发面窄（~1/16 桌），已并行启动 `230101` 与 `360101` 全量 80 桌配对。
- **四池 320 桌完整结果（对照 `3cdf878`）**：
  - `230101`（80 桌）：**+0.2062 ± 0.0969 VP**（6 胜 2 负 72 平）；
  - `360101`（80 桌）：**+0.2812 ± 0.1366 VP**（14 胜 5 负 61 平）；
  - `470101`（80 桌）：**−0.1156 ± 0.0975 VP**（5 胜 7 负 68 平，含 `470104` −3.75、`470160` −3.50、`470167` −4.75 三桌大幅回撤）；
  - `fixed`（80 桌）：`7001` −0.1875 / `9001` +0.2875 / `11001` −0.1750 / `12001` 0，**整体 −0.0188 VP**；
  - **四池合计仅 +0.0883 VP/座，两正两负，未达四池一致正向门槛，不采纳。**
- **证伪机理（与已采纳的 `shipVpBeforePass` 的关键区别）**：`shipVpBeforePass` 只在**已决定直接 Pass**时介入，不扰乱中盘手序；而 `shipTechTilePlayout` 在 R5 中盘打断正常 `research/build-mine/upgrade` 序列去花 3Q 购片，改变 R5 Pass 时点、先手顺位与助推片池归属，单轨迹反事实的高收益在四家同步启用后被顺位/抢片混沌放大为 ±15 VP 的单座波动。全部代码与测试已精确撤回至 `3cdf878`。
- **附（纯诊断）**：R1 开局助推片人机分布——真人高频 `booster5`（13.5% vs AI 1.6%）与 `boosterlf4`（8.7% vs AI 0%），AI 过度选给钱片 `booster10/boosterlf3`（合计 22.2% vs 真人 5.4%）；联邦标记 `mineTokenOutletMult / knowledgeTokenOutletMult / powerTokenReserveMult` 均已在日志 1636–1649 行证伪封板，不重开。

### 通用 R5/R6 Pass 点扫描与 R5 Pass 前登船仲裁（`exploreBeforePass` 零门槛 −1.547 VP / 5 VP 门槛两池 +0.045 VP 噪声，彻底关闭已撤回）

1. **通用 Pass 反事实扫描（`goal-pass-cf-scan.ts`，16 桌 R5/R6 每个干净 Pass 点对剪枝前 5 非 Pass 行动逐一跑真实终分）**：
   - **R5 共 18 个 Pass 点存在更优替代**：**`explore-ship` 占 9 席次、合计 +49 VP**（明细含同点多船，16 桌中 **10 桌触发且全部为正**：`230112` Lantids 登暮光 +28、`230111` Lantids 登叛乱 +4、`230102/230104/230107/230109/230113/230115/230101` 均 +1~+3）；其次 `upgrade:ts`（`230111` Bescods +19）、`power7`（2 点 +11）、`research`（3 点 +17）。
   - **R6 仅 7 点（合计 +17 VP）**：集中在 Xenos `research:gaia/terra` 与 `upgrade:ts`（+2~+5），触发面小。
   - 附：`230112` 在 `0a8ec74`（169.6s）与 `3cdf878`（172.6s）下均为 **602 步**天然长局（普通局 ~280 步），终分 `[113,125,156,150]` 完全一致，非新增开关引起的性能退化。
2. **病灶**：R5 `roundsLeft=1` 时 `shipUnlockValue = 3×1 = 3`，扣 5 VP 登船费后静态为负（−2~−10），且 `closingValue`/`endgameValue` 只统计**已登船**的格，完全看不到「R5 登第 3 艘船 → R6 开放 3 个新船格（暮光 3Q 重结算 / 日蚀火星 2Q 计分 / 叛乱 3Q 购片）」。
3. **实现**：新增 `leaf.endgameRollout.exploreBeforePass`（默认 `false`），提取 `betterBeforeR5Pass(state, seat, selectedPass, legal, { shipVp, explore }, factory)` 统一仲裁（`vpPass` 只算一次，同时比较开启的计分格与登船候选，严格更高才改选）；仅在 R5 直接 Pass（无筹资前缀）时触发，不打断中盘手序；配手术与防嵌套回归（6 项全绿）。
4. **单局验证**：`230112` 默认关闭 `[113,125,156,150]` 零差异；开启后 `[123,133,150,150]`，**桌总 +12 VP（Lantids 125→133）**。16 桌配对（`exp-ebp1-230101` vs `exp-svb1-80-230101`）运行中。
5. **零门槛 16 桌结果（`exp-ebp1-230101`）**：**−1.547 VP**（124.969 vs 126.516），登船 +0.125、科研 −0.125；9 个变动桌 **8 负 1 正**（`230101` −8.00、`230102` −6.25、`230107` −4.25、`230109` −3.75，仅 `230112` +3.00）。
   - **机理**：除 `230112`（单点推演优势 +28 VP）外，其余 8 桌的单点推演优势仅 **+1~+3 VP**。登船需先付 5 VP 且**消耗一手主行动推迟 Pass**，让对手先抢走好推进片并改变 R6 先手顺位；这一「推迟 Pass 的期权成本」在冻结对手的基线推演中被低估，导致微弱正差在真实对抗中全数反噬。
6. **改进假设（`exploreBeforePassMargin=5`）**：对「非即时入账、需推迟 Pass」的登船要求真实终分优势 **> 5 VP**（立即入账的飞船 VP 格仍保持 0 门槛）。为避免在 16 桌上调参过拟合，直接扩跑含 64 个未分析种子的 `230101` 全量 80 桌与全新池 `360101` 全量 80 桌（`exp-ebp5-*`）检验样本外效果。
7. **样本外两池 160 桌结果（`exp-ebp5-80-230101` / `exp-ebp5-360101`）**：
   - `230101`（80 桌）：**+0.0625 ± 0.1895 VP**（12 胜 8 负 60 平，仍有 `230144` −5.50、`230173` −5.75、`230121` −4.75 大回撤）；
   - `360101`（80 桌）：**+0.0281 ± 0.2448 VP**（15 胜 13 负 52 平）；
   - **合计 +0.0453 ± 0.1549 VP/座（27 胜 21 负 112 平，t≈0.29）**，纯零均值混沌，**不采纳，全部代码与测试已精确撤回至 `3cdf878`**。
8. **轮末推演仲裁的有效边界（核心方法论）**：
   - **立即入账保底 VP 且抢占共享格（`shipVpBeforePass`，已采纳四池 +0.177 VP）**：花已有 2Q 立刻把 +8~15 VP 落袋，同时剥夺对手 R6 抢格机会；即便推迟 Pass 让出推进片（差 3~4 VP）仍稳赚。
   - **先付 VP 购买不确定的末轮期权（`exploreBeforePass`）或中盘打断手序（`shipTechTilePlayout`）**：收益依赖 R6 后续资源与抢格、且推迟 Pass 损失先手/推进片，冻结对手的单轨迹推演系统性高估其净收益，四家同用后归零或为负。**后续轮末仲裁仅限「立即入账 VP / 无额外主行动消耗的免费收尾」，不做付分买期权或中盘改序。**

### 末轮八矿用尽「免费兑换补款 → 升站收回矿 → 重建矿」（`endgamePassMineSupplyConversion`，独立池 80 桌 −0.044 VP 证伪已撤回）与内部推演策略泄漏发现

1. **漏项定位（`goal-r6-pass-dissect.ts`，拆解通用 Pass 扫描中 R6 的 `upgrade:ts` 正向点）**：
   - `230116` R6 Xenos 八枚矿已全部在图（`buildings.mine === 0`，故 `enumerateBuildMine` 恒为空）；升 1 矿为 TS 后剩 `ore=0, qic=1`，须先 `q-o` 换 1 矿才能在母星 `4,3`（第 9 扇区）重建矿，真实终分 **135 → 138（+3 VP）**。
   - 生产已有 `tradingStationBeforeFinalPass`（`endgamePassMineSupply=true`）用精确 `cashOutVp` 比较「直接 Pass / 只升站 / 升站后重建」，但**只检查升站后当前库存下的 `enumerateBuildMine`，漏掉升站前先用免费兑换（`q-o` 补矿、`o-c/k-c/pw1-c` 补钱）补款的路径**。由于升 TS 只耗矿和钱、不耗 QIC，把 `q-o` 放在升站**之前**（`[q-o, upgrade→ts]`）可直接复用 `continuePayment` 前缀机制，无需介入 `turnHold`。
2. **架构发现：`createBaseAgent` 继承 `overrides` 导致非 rollout 门控的后处理器污染内部推演**：
   - 用 `goal-first-state-diff.ts` 逐行动对比 `stableStringify(state)` 证实：第 432 步状态哈希完全一致，第 433 步 R6 MPC 却改选了不同行动！
   - 原因：`createBaseAgent` 用 `mergeCfg(overrides, { leaf: { endgameRollout: { enabled: false } } })` 构造内部推演策略。`shipVpBeforePass` 因挂在 `endgameRollout.enabled` 下天然在内部推演中关闭；而 `considerPassOrArtifact` 中的后处理器直接读 `ctx.cfg.leaf.*`，开启实验开关会**同步改变内部推演里四家的行为**，从而扰动所有 R6 MPC 节点的模拟未来并引发蝴蝶效应。
   - 对策：在 `createBaseAgent` 中显式冻结实验后处理器（`endgamePassMineSupplyConversion: false`），隔离直接收益与模拟漂移。
3. **实现**：提取 `tradingStationSequenceBeforeFinalPass(state, seat, legal, allowConversion)`（原 `tradingStationBeforeFinalPass` 保持 `allowConversion=false` 薄包装，零差异）；仅当直接路径无正收益且开启 `leaf.endgamePassMineSupplyConversion`（默认 `false`）时，枚举 `enumerateFreeActions` 的 1–2 步免费兑换前缀，再按真实升站费、真实建矿枚举与精确 `cashOutVp` 比价，严格更优才返回 `[...prefix, station]`；配 `q-o` 一步补矿与 `k-c×2` 两步补钱手术回归（typecheck 与 4 项测试全绿）。
4. **16 桌快筛（`exp-msc1-230101` vs `exp-svb1-80-230101`，冻结内部推演）**：**−0.078 VP**（126.438 vs 126.516），14 桌逐字节零差异，仅 `230105`（−0.75）与 `230116`（−0.50）变动；两桌触发者本人均精确 **+3 VP**（`230116` Xenos 135→138、`230105` seat3 131→134），但对手合计 −5~−6 VP（零和终局名次与卡位转移）。已扩跑 `230101` 与 `360101` 全量 80 桌（`exp-msc1-80-230101` / `exp-msc1-360101`）。
5. **全量结果与不采纳结论**：
   - **独立池 `230101` 全量 80 桌**：**−0.0437 ± 0.0251 VP/座（0 胜 4 负 76 平）**——4 个变动桌全负（`230105` −0.75、`230116` −0.50、`230123` −0.50、`230159` −1.75）；
   - 全新池 `360101` 已完成的 48 桌：**−0.0104 VP**（1 胜 1 负 46 平），两池合计 −0.031 VP（1 胜 5 负），提前终止剩余跑批并确认子进程全部退出、清理中断目录。
   - **证伪机理**：末轮八矿用尽时用兑换补款「升站 + 重建」，本人虽在静态 `cashOutVp` 下精确 +1~+3 VP，但新增的 TS/矿主要赚的是**零和的终局排名分（扇区/建筑）与 Pass 计数**，对手被挤掉名次后还会在剩余 R6 手数中改换抢分路径，导致全桌总 VP 稳定微负。**不采纳，全部代码与测试已精确撤回至 `3cdf878`。**

### 最新生产版（`3cdf878`）全量 18 族权威人机对照与 BGA 规则细节勘误（纯诊断）

1. **全量 18 族对照（真人 = 78 桌 `infos` 官方结算分；AI = `exp-svb1-*` 四池 320 桌 1,280 座）**：

   | 种族 | 真人 n / VP | AI n / VP | ΔVP | AI 联邦 / TS / 登船 / 高级片 |
   | --- | ---: | ---: | ---: | --- |
   | Firaks | 20 / 189.3 | 75 / 130.1 | −59.2 | 1.68 / 1.65 / 2.03 / 0.88 |
   | Taklons | 18 / 168.4 | 76 / 110.4 | −58.1 | 1.66 / 0.86 / 1.57 / 0.43 |
   | Nevlas | 20 / 160.7 | 73 / 112.9 | −47.8 | 1.55 / 0.44 / 1.16 / 0.44 |
   | Hadsch-Hallas | 29 / 170.7 | 71 / 124.3 | −46.4 | 1.92 / 1.10 / 1.93 / 0.86 |
   | Lantids | 11 / 170.6 | 75 / 124.3 | −46.3 | 2.09 / 0.76 / 2.25 / 0.96 |
   | Geodens | 27 / 175.6 | 67 / 130.9 | −44.7 | 1.90 / 0.55 / 2.03 / 0.64 |
   | Ambas | 25 / 176.5 | 81 / 132.1 | −44.3 | 2.22 / 0.78 / 2.81 / 0.83 |
   | Gleens | 19 / 174.6 | 69 / 131.6 | −43.0 | 2.00 / 0.59 / 2.80 / 0.86 |
   | Tinkeroids | 4 / 165.0 | 77 / 122.6 | −42.4 | 1.68 / 0.97 / 1.69 / 0.60 |
   | Ivits | 18 / 169.9 | 60 / 130.3 | −39.5 | 3.08 / 0.82 / 1.98 / 1.13 |
   | Xenos | 23 / 176.8 | 78 / 137.7 | −39.1 | 1.99 / 0.79 / 2.28 / 0.82 |
   | Bescods | 25 / 171.6 | 59 / 133.6 | −38.0 | 2.47 / 0.97 / 1.88 / 0.93 |
   | Moweyds | 11 / 160.0 | 79 / 123.6 | −36.4 | 1.82 / 0.72 / 1.92 / 0.78 |
   | Terrans | 17 / 151.5 | 62 / 119.2 | −32.3 | 1.85 / 1.03 / 1.69 / 0.76 |
   | Baltaks | 15 / 150.1 | 66 / 121.0 | −29.1 | 1.83 / 1.48 / 1.36 / 0.50 |
   | Space-Giants | 15 / 159.7 | 75 / 137.6 | −22.2 | 2.19 / 1.11 / 2.52 / 0.77 |
   | Itars | 9 / 139.4 | 76 / 119.2 | −20.3 | 1.80 / 0.84 / 1.58 / 0.75 |
   | Darkanians | 6 / 125.2 | 61 / 112.9 | −12.3 | 1.72 / 0.62 / 2.34 / 0.44 |

   - **结构特征**：Taklons 与 Nevlas 在 AI 中垫底（110.4 / 112.9 VP），且登船（1.57 / 1.16）与高级片（0.43 / 0.44）全场最低；AI Taklons 16 席仅 4 席建 PI（全在 R5–R6，真人 14/18 分布于 R1/R3–R6）。
2. **BGA 日志解析勘误与规则核验**：
   - **建筑 `buildingId` 映射**：BGA `5=TS(2o3c)`、`6=Lab(3o5c)`、`7/8=学院(6o6c)`、**`9=PI(4o6c)`**（此前部分脚本误把 7 当 PI）。
   - **穿梭机部署付款 `[VP5][KNOWLEDGE1]`**：已核实**不是**第三架穿梭机的额外费用，而是「暮光号 `ship-range3`（费 1 知）+ 探索飞船」的合并 `notifyGeneric` 通知；引擎 `exploreCost`（5 VP / Bal T'aks 7 VP / Nevlas·Itars 弃 1 豆 / Taklons 脑石入 Gaia）与 BGA 完全一致。
   - **R1 轮首收入**：BGA 在 setup 后、R1 首手前结算收入（含基础印刷 + 起始矿揭开 + 起始轨 + 起始推进片），引擎 `turn.ts settleRoundStart` 口径一致。
3. **本轮复核确认的历史封板项（勿重开）**：
   - Nevlas「R1–R4 建 PI 当轮解锁双倍魔力公共/船格行动」序列验证器：日志 **4442** 行 160 种子实测 **−1.86 / −1.22 VP**（虽 PI 建成数 10→31、省 102 豆，但挤占科技节奏）；
   - Taklons 脑石计入叶估值库存：日志 **1675** 行负收益；`brainstoneExactCost` 修正 `pw1-c` 整块消耗：日志 **6441** 行 80 座 **−0.412 VP**（导致 `fundBill` 弃用脑石改花更贵的 `o-c/k-c`）；
   - `rolloutFrom` 内部改用单步前瞻预筛（`branchLookaheadWidth=8`）：日志 **5925** 行 **−1.15 VP**；内部纳入 `burn` 分支（`allowBurn`）：日志 **5582** 行 **−0.08 VP**。

### 性能剖析补充（`230103` CPU profile 与拓扑缓存容量消融，零代码变更）

- **热点分布（`node --cpu-prof`，总 CPU 19.77s）**：`playoutR6ToEnd` 占 **78.1%**；`r6RolloutCandidates` 重复算单步前瞻仅占 **0.34%**（内部推演每根候选数百手，摊薄了根节点开销），不值得重构；自身耗时前列为 `cloneState` 9.57%、联邦形状计算 ~7%、`cashOutVp` 4.96%。
- **`TOPOLOGY_SHAPES_CACHE` 4096 vs 65536 交替实测**（`230104–230106` 3 局，预热后 `/usr/bin/time -l`）：4096 为 **42.07s**（峰值 RSS 308 MB），65536 为 **43.00s**（峰值 RSS 307 MB），终分逐字节一致——R6 逐步改变版图导致跨分支拓扑极少重复，扩大缓存无收益，维持 4096。
- **其他核查**：`scoreInspectArtifact` 与引擎 13 种圣器即时效果完全一致（`art-track` 等按当前等级计价属有意避免投机）；`mcts.ts` 为早期原型（推演内拒绝全部蹭魔、跳过免费兑换、对手恒 Pass），确认不启用。

### 前中期扩张与成簇链路综合诊断（阶段收敛判断）

1. **核心出血链（多源数据互证）**：
   - R1 单步前瞻中「升 Lab + 收入片（`tech8/tech6`）+ `eco/sci`」≈ +89 分，远高于建矿（≈ +34 分），导致 R1 矿石被升级耗尽（R1–R3 建矿 **1.86 次/座** vs 真人 **6.23**）；
   - R2/R3 有 **81%–89%** 的主决策无合法矿可建（`ore0` 135 次、`credit<2` 63 次、射程内需 QIC/多铲 199 次）；
   - R4 轮首未入邦电力仅 **3.73 PV**（真人 7.23 PV），终局 TS 仅 **0.86 座**（真人 2.61），普通联邦 **1.96 个**却耗 **7.29 颗卫星**（3.75/联邦 vs 真人 2.54）；
   - 魔力侧：AI 循环总豆数不低于真人，但 II 区滞留 ~2.95 颗、III 区仅 ~0.46 颗，导致船上 3 魔升 TS/Lab 与公共魔力格使用不足。
2. **为什么局部修补均无法突破（本轮 + 历史全量证据）**：
   - **静态估价耦合均衡**：在 `ore=2.5 / credits=1 / knowledge=2.5 / qic=4 / spendPower=1.8` 的统一单价下，收入片与收入轨在 `scoreAction + 1.2×evaluateState` 和轮首 `H` 中均享有高额 NPV；任何单边抬升扩张/射程/烧脑/早 PI 的改动都会挤占「Lab → 科技片 → 免费科研」引擎，虽使版图指标更像真人，但自对弈终分稳定下降（`reachableRangeMult=3` −6.83 VP、Nevlas PI 序列 −1.86 VP、`tech8→tech9` −16.67 VP 等）。
   - **冻结对手的推演盲区**：`roundRollout` 不模拟对手抢格与互喂蹭魔，对「提前付成本蓄力（烧脑/登船/中盘购片）」的期权价值估计失真；而一旦在真实四家对局中强行介入中盘手序或付分买期权，又会因 Pass 顺位与推进片分配产生 ±15 VP 的混沌波动（`shipTechTilePlayout` 四池两正两负、`exploreBeforePass` 两池 +0.045 VP 噪声）。
   - **轮初 `H` 的超参已全面扫平**：`rootCap(3/4/5)`、`branch(3/4)`、`depth`、`diverseRoots`、`shipMult`、`mineAssetMult`、`researchCommitMult(0/1/2)`、`closingHorizon`、`useEvaluateState` 均已完成配对消融，唯一正向峰值为当前生产配置。
3. **已被验证有效的增量来源**：
   - **零决策差异的引擎提速**（累计 27.6%+，为更大样本验证提供算力）；
   - **真实 `cashOutVp` 整局终分推演**（R5 首手 + R6 前 6 手 MPC 累计 +5.29 VP）；
   - **轮末立即入账保底 VP 的窄口径仲裁**（`shipVpBeforePass` 四池 +0.177 VP）；
   - **确定性的支付/溢出/收尾补全**（`sellOverflowOreBeforeIncome`、`researchBeforeOverflow`、`collectBeforePass`、`cashRecoverablePower`、`fundReimbursedUpgrade`、`buildBeforeFederation` 等）。
4. **后续突破方向**：在保持现有手工估价体系不退化的前提下，向 160+ VP / ≥3 联邦迈进需要引入**跨轮协同的策略层升级**（例如：以真实自对弈终分/真人高分局为监督信号训练紧凑的局面价值网络替代手工 `H` 与 `evaluateState`，或采用种群化自对弈探索脱离低收入轨均衡的整局开局策略），而非继续叠加局部启发式权重。

### `free-mine` / `gain-tech-tile` 待决响应的真实终分反事实扫描（低频，不接入）

- **背景**：`roundRollout` 与 `endgameRollout` 均在 `state.pending !== null` 时跳过，`free-mine`（`techlf1`/`fedlf3`/`fedlf4`）与 `gain-tech-tile`（`fedlf2`/Space-Giants PI）仅靠单步前瞻选择。
- **扫描结果（`goal-pending-cf-probe.ts`，16 桌 64 座 R4–R6）**：共仅 **10 次**多候选待决（`free-mine` 7 次、`gain-tech-tile` 3 次——绝大多数升级/船格已在原子行动载荷中预选完毕）：
  - `free-mine`：`230104` R4 Ambas 反事实 +20 VP 属「R4 富叶值选扩张点 vs 内部 R5/R6 收官近视策略」的推演策略失配；**R5 仅 `230113` 1 次（+3 VP）**；
  - `gain-tech-tile`：仅 `230114` R4 Space-Giants 1 次同高级片改免费升轨（`terra→sci`，+7 VP）。
- **结论**：触发面不足桌数 10%、R5–R6 尤少，且 R4 受推演策略失配影响，预期全局增益远低于噪声阈值，不引入待决整局推演仲裁。生产代码零改动。

## 2026-12-04　轮首估值 TS 资产补项消融与 R1–R5 全来源建设/魔力周转对账

### 历史边界复核与两项不采纳实验（均已精确撤回，生产维持 `3cdf878`）

1. **已封板项复核（不重开）**：Tinkeroids 选片固定权重/`charge.tinkeringPhaseMult`/后三轮计分时机（日志 1087、1942–1947、4395–4405、5716 行）；开局助推片 `setupSpecialMult`/`setupIncomeMult`/`passSpecialRealMult`（1733–1754 行）均已彻底封板。
2. **轮末推演根按单步前瞻值重排探针（`goal-root-rank-probe.ts`，零生产改动）**：
   - 在 `230101–230104` 共 **444 个 R1–R4 干净主决策**上，将传入 `reevaluateWithRoundRollout` 的候选按 `chooseWithLookahead` 的 `normal` 值（而非裸 `scoreAction`）排序取 `rootCap=4`：
   - 根集合变化率 56.1%（249/444），但最终改选仅 **33 次（7.4%）**；改选流向主要是 `power-action`（12 次，因 `normal` 含 `resourceUpgradeMult=1` 不对称两段链加成）与船/登船（8 次），流向建矿仅 **3 次**。不对称二段链使 `normal` 不适合直接用作推演根排序依据，不引入该改动。
3. **`roundRollout.tsAssetMult=0.5`（补齐 `H` 相对 `position.ts` 漏算的 TS 结构资产，16 桌 −0.9375 VP，已撤回）**：
   - **背景**：日志 6357–6358 行曾指出「`H` 漏算 TS 建筑资产，若改 H 应单独验证」，但一直未单独实测。原 `H` 给每座矿 `mineAssetMult=0.5 × 10 = +5` 结构资产，而 TS 为 0（`position.ts:208` 给 `ts × tsBonus(8) × tsMult(1) = +8`），导致 R1–R4 轮末推演中「矿升 TS」在剩余轮数少时净亏资产。
   - **实现与回归**：新增默认关闭的 `roundRollout.tsAssetMult`（`ts × upgrade.tsBonus × mult × min(1, roundsLeft/3)`），配 R3 全额、R5 1/3 衰减与默认零增量手术回归（typecheck 与 7 项测试通过后跑批）。
   - **16 桌配对（`exp-tsa05-230101` vs `exp-svb1-230101`，`230101–230116`）**：**−0.9375 VP**（125.578 vs 126.516），普通联邦持平（1.969），终局 TS 仅 **1.281 → 1.297（+0.016）**，Lab **2.234 → 2.062（−0.172）**，卫星 7.953 → 8.375；13/16 桌变动但均值 −1.154 VP/变动桌。
   - **证伪机理**：AI 并不缺升 TS 的短期意愿（见下方全来源审计：R1 AI 升 TS 已达 1.24 座/座），真正瓶颈是 **R2 起矿石断供与魔力循环停摆**；给 TS 加资产分触发面窄且挤占 Lab 科技片节奏。全部代码与测试已精确撤回，`git status` 为零。

### 人机 R1–R5 全来源建设统计口径勘误与「R2 断矿 → 蹭魔崩塌」正反馈链（关键诊断）

1. **统计口径勘误（重要）**：此前日志 6932 行「真人 R1–R3 建矿 6.23 vs AI 1.86」将 BGA `notifyBuild`（**含船格、助推片、特殊行动、免费矿、盖亚转化全部来源**）与 AI 的 `action.type === 'build-mine'`（**仅普通建矿**）直接对比，口径不对等！
   - 按**实际产出建筑**（AI `decisions.jsonl` 的 `chosen` 含全部来源 vs 真人 `human-turn-events-v1` 的 `notifyBuild`/`notifyUpgrade`，注：该提取目录仅含 R1–R5，缺 R6）对齐重算：

   | 轮次 | 建矿（全部来源）真人 / AI | 升 TS 真人 / AI | 升 Lab 真人 / AI | 蹭入魔力 真人 / AI | `power3`+`power4`（R1–R5 累计/座） |
   | --- | --- | --- | --- | --- | --- |
   | R1 | 1.85 / **1.87** | 0.79 / **1.24** | 0.54 / **0.78** | 8.51 / 5.82 | 真人 **1.81** vs AI **0.13** |
   | R2 | **2.16** / 1.27 | **0.88** / 0.41 | 0.62 / 0.42 | **9.71** / 2.41 | （`power3` 0.85+`power4` 0.96 vs 0.07+0.06） |
   | R3 | **2.18** / 1.59 | **1.27** / 0.42 | 0.68 / 0.40 | **11.59** / 2.37 | `power7` 真人 0.62 vs AI 0.14 |
   | R4 | **2.15** / 1.76 | **1.44** / 0.59 | 0.73 / 0.41 | **11.70** / 2.96 | 船格行动真人 1.4→2.2/轮 vs AI 0.5→1.0/轮 |
   | R5 | **2.09** / 1.50 | **1.66** / 0.93 | 0.87 / 0.47 | **11.14** / 2.19 | `tech9` 真人 ~0.6/轮 vs AI ~0.03/轮 |

2. **真人高联邦组（≥4 城，141/312 座）的建设指纹**：
   - 三联邦（139 座）与 ≥4 联邦（141 座）玩家的 **Lab 升级频率与 ≤2 城组几乎相同**（每轮 0.53–0.94 次）；
   - 差距全在 **TS 升级吞吐量**：≥4 城玩家在 R2/R3/R4/R5 每轮升 **1.02 / 1.55 / 1.69 / 1.87 座 TS**（≤2 城组仅 0.59 / 1.06 / 0.88 / 0.69），且每轮稳定建 2.1–2.4 颗矿（回收矿点循环扩张 + 2 PV 低卫星成簇）。
3. **排除开局选址孤立假设（`goal-setup-proximity.ts` vs 78 桌 `notifyPlaceStartingBldg`）**：
   - AI 80 桌 setup 结束时与最近对手距离均值 **2.00**（≤2 格占 80.0%），真人 78 桌均值 **1.72**（≤2 格占 87.5%）；放置瞬间可见对手距离均值 AI 3.24 vs 真人 3.41——AI 起始选址并不孤立。
4. **核心正反馈崩塌链（向 3+ 联邦突破的主攻靶点）**：
   - **R1 透支**：AI R1 建矿数已与真人持平，但多升了 0.24 座 Lab（0.78 vs 0.54）且把 1.24 座 TS 大半继续升走，耗尽起始矿石；
   - **R2 断矿**：55% 座位 R2 Pass 时 0 矿、手握 3–10 钱，建设量从 R1 的 ~3.9 座跌至 ~2.1 座（真人升至 ~3.9 座）；
   - **魔力循环停摆**：全桌建设密度低 → R2–R5 蹭魔仅 2.2–3.0/轮（真人 9.7–11.7）→ **I 区豆每轮清不空，II 区豆无法推入 III 区**（滞留 II 区 ~2.95 颗，III 区仅 ~0.46 颗）；
   - **资源格瘫痪**：III 区缺豆导致 `power3`（4 魔换 2 矿）与 `power4`（4 魔换 7 钱）合计仅 0.13 次/座（真人 1.81 次/座），进一步加剧 R3–R5 的矿荒与 TS 缺口。
   - **已有对策的边界**：`oreMineUnlockMult=0.5`（R1–R3 无合法矿时给 `power3` 新矿静态净差）与 `burnForConstruction=true`（准备 Pass 且 `power3`/`power4` 双格均空时烧豆购买）均已开启；但后者要求双格均空且仅限公共格，不覆盖「未 Pass、III 区有 3 魔时 `pw3-o` 换 1 矿续建矿/升 TS」的主动筹款（`pw3-o` 静态 −2.9 被 `free < -0.05` 剪枝，`reimbursedTechUpgrade` 仅限 Lab/AC 拿板升级）。
   - **封板提醒**：`pw3-o`/`q-o` 等「免费兑换 → 新建设行动」的一切窄化兑换桥已在日志 316–339、5459 行明确封板（「桥接路线停止，不再缩窄范围」「不再靠缩窄同类兑换桥调参」），**不得**以「仅限 Pass 前 `pw3-o` 建矿/升 TS」重开兑换桥。
   - 下一步切口：在不改全局资源单价、不重开兑换桥的前提下，针对 **R1 末–R3 的矿石留存节奏**（例如 `opening-plan` 在 R1 末花光矿石升第 2 座 Lab 时的跨轮矿石预留，或打破四家同步低建设均衡的种群/混编探索），设计可验证的实验。

### 升轨三路径同源对齐消融（`research.sharedStepValue=true`，16 桌 −0.984 VP，已撤回）与全船格/送魔几何对账

1. **资源流与蹭魔统计口径再勘误（`goal-r1r3-resource-flow.ts` 修正 + BGA 原始流拆解）**：
   - 修正了该脚本两处旧 bug：① AI 侧因 `state.round <= 3` 漏算 R3→R4 轮首收入（真人 `notifyGaiaDone` 口径含 R2/R3/R4 三次收入）；② 原用 `bowl1+bowl2+bowl3` 总数差测蹭魔（充能只移动区间、总数不变，恒为 0），改为 `bowl2+bowl3` 增量。
   - BGA `notifyChargePower` 同时记录被动蹭魔（含 0 VP 的 1 魔免费蹭能）、`tech9`（actionId 20）与轮首收入。20 桌原始流拆解 R1–R3 真人每座充能约 **39**（付费蹭魔 10.93 + 免费 1–3 魔蹭能约 11.9 + `tech9` 约 4.8–9 + 轮首收入）；AI 每座实际蹭魔移动仅 **5.29**（此前解析 `接受充能Xpw` 读到的是邀约原文 `pv` 10.60，非实际可移动步数）。
   - 修正后 R1–R3 每座资源流入：信用 AI **24.86** vs 真人 **27.83**（其中收入项 AI **18.56** > 真人 **15.17**！）；矿石 AI **16.24** vs 真人 **21.02**（收入项 14.57 vs 15.38 接近，缺口在 `power3` 0.65 vs 1.22、免费兑换 0.06 vs 1.29、科技片/其他 0.41 vs 2.13）。
2. **送魔几何审计（`goal-leech-origin-audit.ts`，12 桌真人 vs 12 桌 AI，R1–R3）**：
   - 每点施工电力落入对手 2 格内的平均对手数（`avgOppPerPv`）：真人 **1.209 / 1.000 / 1.036** vs AI **0.986 / 1.071 / 0.990**；施工贴对手比例双方均为 64%–75%。
   - **蹭魔差距 100% 来自施工体积而非选址远近**：R1–R3 真人施工 **18.75 PV / 11.9 次建造升级**（约 8.4 主行动/轮），AI 仅 **13.81 PV / 8.4 次**（约 5.4 主行动/轮）。
3. **全船格人机使用率对照（R1–R5，真人 312 座 vs AI 320 座，修正 `ship-research` 键名截断误报）**：

   | 船格 | 费用 | 真人/座 | AI/座 | 比值 |
   | --- | --- | ---: | ---: | ---: |
   | `ship-terraform-step` / `ship-asteroid-mine` / `ship-range3` | 3c / 6c / 1k | 0.529 / 0.644 / 0.603 | 0.500 / 0.613 / 0.634 | **0.95–1.05（持平）** |
   | `ship-research` | 3pw + 2k | 0.788 | 0.400 | 0.51 |
   | `ship-upgrade-mine-ts` / `ship-upgrade-ts-lab` | 3pw+1o / 3pw+2o | 1.080 / 1.032 | 0.219 / 0.281 | 0.20 / 0.27 |
   | `ship-tech-tile` / `ship-rescore-fed` | 3 QIC | 1.048 / 0.753 | 0.194 / 0.075 | 0.18 / 0.10 |
   | `ship-instant-gaia` | 2pw | 0.641 | 0.019 | 0.03 |

   - 花钱/花知的建矿船格完全持平；**花 III 区魔力或需攒 3 QIC 的船格全面落后**，与 II 区豆滞留、QIC 被补程耗尽互为因果。
   - 边界复核：`ship-instant-gaia` 静态 apply+`scoreBuildMine`（日志 1180 行）、`ship.freeUpgradeFederationMult=1`（390 行）、`shipMult=0.7/1.0`（5236/5807 行）、`ore=3`/`oreScarcity`/`creditGlutDiscount`（1312–1325/2925 行）、联邦标记供应（基础 18 + 船载 4 = 22 枚，每桌仅用约 7.8 枚）均已封板或排除，不重开。
4. **AI 内部 3 联邦座位画像（`exp-svb1-80-230101` 中 40/320 座，12.5%）**：
   - 相比 2 联邦座位（211 座，均 128.6 VP）：3 联邦座位均分 **136.9 VP**，首联邦卫星更少（**2.45** vs 3.35）、终局 PI/学院更多（**2.48** vs 1.94）、TS 更多（**1.20** vs 0.82）、高级片更多（1.05 vs 0.82），而**科研总级数反而更低（13.85 vs 14.89）**——与真人「高电力密度建筑驱动多城、而非狂爬收入轨」的结论完全一致。
5. **已证伪并撤回：`research.sharedStepValue=true`**：
   - **假设**：直接付费 `scoreResearch` 含「L2+ 集中爬轨 +1.5」与「`nav` 射程增量新可及星球 ×3」，而 `scoreTechChoice`（拿板免费升轨）与 `scoreShipAction`（`ship-research`）均漏算这两项，导致挂在 `nav` 下的扩张科技片静态分被人为压低 20–35 分、进不了 `rootCap=4` / `maxLoss=20`。
   - **实现与验证**：提取 `researchMomentumValue` 三路径共用，默认 `false` 2 种子逐分零差异，配 `nav` L1→L2 新可及星球 +3、L2→L3（`navNonRangeMult=0`）+1.5 手术回归（285 项测试通过）。
   - **16 桌配对（`exp-ssv1-230101` vs `exp-svb1-230101`）**：**−0.984 VP**（125.531 vs 126.516），普通联邦 +0.031（2.000）、R3 高级 +0.031、科研 −0.141；R1 导航升轨仅从 0.047 → 0.062、`tech8` 从 0.391 → 0.375，几乎未改变选板结构（`techlf2/tech1/tech9` 片价本身仍远低于 `tech8`，且 `H` 中 `eco` 收入仍占优）。
   - 此外每个 `nav` 载荷未缓存调用 `reachablePlanets` 全图扫描，使长局 `230112`（基线 602 步 / 172s）耗时翻倍至 ~360s。不采纳，全部代码与测试已精确撤回，`git diff packages/` 为零。

跑批与诊断：`exp-ssv1-230101`、`goal-leech-origin-audit.ts`、`goal-r1-tech-mix.py`、`goal-setup-proximity.ts`。

### 轮首建设出口容量滞留折价消融（`roundRollout.outletStockDiscount=0.5`，16 桌 −2.844 VP，已撤回）与中盘 Pass 漏收审计

1. **已证伪并撤回：`roundRollout.outletStockDiscount=0.5`**：
   - **假设**：`H` 对轮首库存矿/钱一律按 `stockMult=0.6` 线性计价，无视「射程锁死或仅剩 1 个可建格时，多余信用点当轮花不出去」。按 `最贵合法升级费用 + 2×min(2, 射程内可殖民格)` 计算下一轮建设容量（常规约 8–10 矿 / 12 钱，保护学院/PI + 2 矿储蓄；哈格纳人已建 PI 豁免），对超帽滞留矿钱折价 50%，以引导 R1 留矿进 R2、R2/R3 射程锁死时优先解锁射程而非囤钱。
   - **验证**：默认 `0` 2 种子逐分零差异；手术回归覆盖 1/2 空格容量帽、超额矿折价与哈格纳豁免（7 项测试通过）。
   - **16 桌配对（`exp-osd05-230101` vs `exp-svb1-230101`）**：**−2.84375 VP**（123.672 vs 126.516），普通联邦 −0.031（1.938）、R3 科技片 −0.094、登船 −0.078；终局矿 5.703 → 6.031 但 TS **1.281 → 1.109**、Lab 2.234 → 2.125。
   - **证伪机理**：与 `creditGlutDiscount`（日志 1322 行）、`oreScarcity`（1312 行）完全一致——在 `H` 中折价未来收入/库存会削弱「Lab → `tech8` → `eco`」蓄力引擎，使 AI 提前抛售资源或回避高收入片，终局 TS/Lab/科技片同步受损。**封板：不再在 `H` 中对库存或收入做出口/稀缺折价。** 全部代码与测试已精确撤回，`git diff packages/` 为零。
2. **起始选址距飞船对照（`goal-setup-proximity.ts` vs BGA `tileNum` 140–143）**：
   - 真人 setup 起始建筑距最近飞船均值 **1.86**（≤2 格占 82.5%），AI 80 桌均值 **2.12**（≤2 格占 66.9%）——AI 略偏远，但差距仅 0.26 格，非登船缺口主因。
3. **R2–R4 Pass 漏收审计（`goal-r2r4-pass-audit.ts`，`230101–230108` 共 96 次 Pass）**：
   - **R2（32 次 Pass）**：合法科研未买 **0**、飞船 VP 格未兑 **0**、合法升 TS 未做 **0**（均剩 0.38 矿 / 5.47 钱 / 1.69 知）；
   - **R3（32 次）**：合法科研仅 3 次、合法升 TS 4 次、船格 VP 0 次（均剩 0.94 矿 / 6.97 钱 / 1.94 知）；
   - **R4（32 次）**：合法科研 7 次、合法升 TS 3 次、船格 VP 仅 2 次（`230104` Ambas、`230105` Geodens，各持 2 QIC；R4 留 QIC 到 R5/R6 可能用于科研/购片，非 R5 式保底漏收）。
   - **结论**：R1–R4 不存在类似 R5 `shipVpBeforePass` 的「立即入账保底 VP 漏收」；AI 确实是耗尽可付资源后干净 Pass。瓶颈在于**四家同步选择低收入轨/早 Pass 的自对弈均衡**与 `roundRollout` **冻结对手版面（不模拟对手建设与互喂蹭魔）** 的结构性近视，而非单点执行遗漏。

### R5/R6「对手全 Pass 后单人残局」多手搜索探针（零增益且高耗时失配，正式关闭该路线）

1. **背景与历史边界**：
   - `roundRollout.opponentInterleave=true`（轮末推演中对手贪心交错）已在日志 5698–5705 行证伪（40 桌 −0.48 VP、耗时 3 倍）；`maxTurns=10` 部分样本（6726 行）亦无增益；LF 4 人地图（10 标准扇区 + 10 Interspace + 8 深空三角）已与 BGA 逐格快照一致。
   - 假设：当 R5/R6 三家对手全部 Pass 后，剩余单人收官不存在对手抢格/顺位混沌，可用多手精确 `cashOutVp` 搜索替代近视 `closingValue`（尤其 R5 仅 `r5MaxTurns=1`）。
2. **探针（`goal-solo-r6-probe.ts`，零生产改动；对照组与实验组首步之后均由完整生产 `evalPlugin` 续走至终局，严格单变量）**：
   - **R6 单人窗口（`230101–230108` 共 8 个窗口，深度 4 × 宽度 6）**：
     - 6/8 窗口在三家 Pass 后**仅剩 1 手左右**（搜索节点 5–31，耗时 <10ms），生产选择已最优；
     - 其余 2 窗口生产 R6 MPC 反而高出 +2 / +1 VP（`230104` Moweyds 146 vs 144、`230102` Tinkeroids 130 vs 129）；合计 −3 VP（0 正 2 负 6 平）。
   - **R5 单人窗口（`230101–230106` 共 6 个窗口，深度 2 × 宽度 5，单窗口硬上限 250 节点）**：
     - 3/6 窗口仅剩 1 手（节点 2–3）；
     - 其余 3 窗口单点搜索耗时 **795–3,965ms**，结果 **1 正 2 负、合计 −33 VP**（`230106` Tinkeroids +4，`230102` Taklons −7，`230103` Itars **−26**）；
     - 失分原因：搜索叶节点用禁用 MPC 的基线策略续演 R6，与生产 MPC 估值口径失配，叠加 `pruneCandidates` 宽度截断关键拿板载荷，选出的首步在真实生产续走中大幅掉分。
   - **工程教训**：初版 R5 深度 4 × 宽度 6 探针每个叶子跑整局推演（>1,000 叶），同步阻塞单线程数分钟；`TaskStop` 仅终止 shell 包装进程，卡在同步循环的 Node 孙进程不响应 SIGTERM，须 `ps` 核查后 `kill -9` 清理（已确认全部退出）。后续任何多手探针必须预设硬节点/时间上限。
3. **结论**：对手全 Pass 时己方通常也只剩 1 手；偶发的多手单人残局既耗时（秒级/窗口）又因内部推演策略失配而负收益。**正式关闭 R5/R6 单人残局多手搜索方向**，生产代码零改动。

### 混编异质策略池均衡检验（56 桌两批复验：Builder 四家自弈 −5.75 VP，混编优势未复现，正式证伪）

1. **实验设计（`goal-mixed-equilibrium.ts` + `goal-mixed-eq-report.py`，零生产代码改动）**：
   - 检验「四家同质 `eval` 陷入低收入轨/早 Pass 均衡，若同桌有高密度建设者互喂蹭魔，全桌与 `Prod` 水位均可抬升」的假说。
   - 三个策略：`prod`（生产 `3cdf878`）、`builder`（`mine.base=13, upgrade.tsBonus=12, roundRollout.mineAssetMult=1.0` 三侧同源偏向矿/TS）、`power`（`tech9ActionMult=2, rangePerStep=10, valuePerRoundLeft=4, shipMult=0.8`）。
   - 每种子跑 `prod4`（纯基线）、`mix1=[prod,builder,prod,power]`、`mix2=[builder,prod,power,prod]`（严格换族换位），并按 `(seed, seat)` 与 `prod4` 逐座配对；第二批追加 `builder4`（四家 Builder 自对弈）。
2. **结果（按种子聚类标准误）**：

   | 批次 | 配置 | 全桌均分 VP | 策略相对同座 `prod4` ΔVP（种子 SE） | 胜负（座位/桌） |
   | --- | --- | ---: | --- | --- |
   | 批 1（`230201–230208`，24 桌） | `prod4` | 121.156 | — | — |
   | | 混编（`mix1+mix2`） | 123.891 | `prod` −2.16 ± 3.07；**`builder` +17.44 ± 8.29**；`power` −2.19 ± 7.32 | builder 12 胜 4 负 |
   | 批 2（`230301–230308`，32 桌） | `prod4` | 126.750 | — | — |
   | | **`builder4`（四家自弈）** | **121.000** | **−5.75 ± 3.67**（联邦 +0.000、矿 −0.406） | **2 胜 6 负（桌级）** |
   | | 混编（`mix1+mix2`） | 122.688 | `prod` −5.28 ± 4.62；**`builder` −10.25 ± 6.61**；`power` +4.56 ± 6.40 | builder 8 胜 8 负 |

3. **结论与方法论沉淀**：
   - **假阳性警示**：批 1 中 `builder` 的 +17.44 VP（12/16 胜）看似显著，但在 8 个全新种子的混编局中完全反转（−10.25 VP），两批 16 种子合并仅 +3.59 VP（±10 VP 级单批波动）；且在最关键的**四家同质自对弈**中，`builder4` 稳定落后 `prod4` **−5.75 VP**。
   - **机理再确认**：`builder` 并未牺牲高级片（批 1 Δadv=0），但四家同用后过度投资矿/TS 挤占科技-科研引擎，全桌水位反降。**「异质对手互喂即可抬升全桌均分」的假说不成立**，当前 `Prod` 的早推进片 + 收入轨节奏确实是我们引擎自对弈下的强均衡。
   - **纪律强化**：任何混编/接管/单手反事实（即便同座配对 >2σ）都**不得**替代四家自对弈独立种子复验；批间反转即关闭，不追扫权重。生产维持 `3cdf878` 不变。

### 48 桌自对弈轮首价值诊断（768 样本、按桌 5 折留出岭回归）：`H` 已近相对胜负线性预测极限，关闭线性 `V_round` 替代方向

1. **数据采集（`goal-vround-collect.ts`，`620101–620148` 共 48 桌 / 768 条 R1–R4 样本，零生产改动）**：
   - 在每座每轮首个干净主决策点（收入与轮首待决已结清，与 `projectMyNextRound` 同口径）记录 32 维结构特征、当前 `H`、富叶估值 `leaf` 及最终 `finalVp` / 同桌相对分 `relVp`。
   - 注：初版采集器误用 `countUnits('pi')` 致 `piAc` 列为空，已改为 `'pi-academy'`；本轮拟合剔除该列，其余 31 维完整。
2. **留出集预测力（`goal-vround-fit.py`，按 `seed` 分 5 折，同桌绝不跨训练/验证；岭回归 `lam=50`）**：

   | 轮次 | 目标 | 仅当前 VP RMSE | 仅 `leaf` RMSE | 仅 `H` RMSE | `H` + 31 维特征 RMSE |
   | --- | --- | ---: | ---: | ---: | ---: |
   | R1 | `finalVp` / `relVp` | 24.45 / 22.12 | 24.37 / 22.01 | **23.97 / 21.88** | 24.13 / 21.90 |
   | R2 | `finalVp` / `relVp` | 24.44 / 21.93 | 23.37 / 21.14 | 23.45 / 21.14 | **22.74 / 21.41** |
   | R3 | `finalVp` / `relVp` | 24.42 / 21.87 | 22.32 / 20.31 | 22.14 / 20.01 | **21.08 / 19.90** |
   | R4 | `finalVp` / `relVp` | 24.14 / 21.63 | 21.17 / 19.73 | **20.19 / 18.56** | 20.09 / 18.61 |

   - **核心结论**：`H` 在 R1/R4 显著优于富叶估值 `leaf`；加入 31 维结构特征仅在 R2/R3 带来约 0.1–1.0 VP 的 RMSE 微降，在 R1/R4 的同桌相对分 `relVp` 上**零提升甚至微降**。这说明 **`H` 已接近当前自对弈分布下线性模型对同桌相对胜负的预测上限**——正式关闭「用线性回归 `V_round` 替换手工 `H`」的方向。
3. **5/5 折同号的残差信号解读（仅作机制印证，注意共线性，不直接当因果系数调参）**：
   - **AI 不拿 `tech9`/`tech1` 是自对弈下的理性选择**：固定 `H` 后，R2/R3 持有 `tech9` 残差为 **−15.8 / −10.0 VP**，R3/R4 持有 `tech1` 残差为 **−6.0 / −6.6 VP**（5/5 折全负）——从数据上解释了为何强制 `tech8→tech9` 掉 16.67 VP，**勿再因真人偏好 `tech9` 而重开该片权重**。
   - **R1 收入轨与多 Lab 的负残差**：R1 `eco`/`sci` 残差 −6.5/−7.1 VP，R2/R3 `labs` 残差 −5.9/−3.1 VP；而 `ships`（R1 +11.8）、`int`（R3 +5.1）、`gaia`（+2.5~3.6）、`techCount`（R2 +4.8）、最大簇电力 `pv0`（+1.4~2.3）为正。
   - 但上述各单项对应的开关均已在历史中逐一证伪封板：`shipMult`/`shipSpecificMult`（5236/5807/2191 行）、`gaiaformerStockMult=1`（6363 行）、`tsAssetMult`（本轮前文）、`researchCommitMult`（已采纳）、`incomeMult`/`stockMult`（5718 行）。残差反映的是**当前均衡下各发展路径的耦合相关性**，单边搬动任一系数都会破坏节奏。
4. **综合判断**：当前 `Prod`（125.29 VP / 1.96 联邦）与真人（167.93 VP / 3.72 联邦）的差距并非 `H` 拟合精度不足，而是自对弈收敛到了「早推进片 + 收入轨 + 互不抢地 → 空间不稀缺 → 魔力循环弱」的局部最优均衡；该均衡下 `H` 已高度自洽。后续提分需依赖**非线性策略/多手建设序列的真实规划**、**分种族专属规则机制的深度兑现**，或**零决策差异的引擎提速**以支撑更深精确推演。

### 暮光号 13 种圣器人机领取时机与收益对照（纯诊断，规则核验无误）

1. **规则书核验（`lost-fleet-rules.txt` 附录 VII，1027–1034 行）**：
   - `art-sci`/`art-gaia`（对应轨每级 3 VP）与 `art-track`（每条 ≥L3 轨 3 VP）均为**「领取时立即且仅一次计分」**，非终局计分；引擎 `ships.ts` 与 `scoreInspectArtifact` 按当前等级计价完全符合规则，无规则漏洞。
2. **78 桌真人（312 座）vs 当前生产 AI 80 桌（320 座）圣器领取对照**（BGA `notifyDiscard.artifactTokenId` + 紧随的 `notifyGainResource`）：

   | 圣器 | 真人/座 | 真人均轮 | 真人实得 VP | AI/座 | AI 均轮 |
   | --- | ---: | ---: | ---: | ---: | ---: |
   | `art-asteroid` / `art-proto` | 0.071 / 0.045 | **4.77 / 4.29** | 7.00 | 0.078 / 0.053 | **2.48 / 2.47** |
   | `art-gaia` / `art-sci` | 0.051 / 0.061 | 5.12 / 5.74 | **12.00 / 12.00** | 0.053 / 0.037 | 5.41 / 5.17 |
   | `art-track` / `art-deep` / `art-planet` | 0.083 / 0.080 / 0.067 | 5.19 / 5.48 / 5.38 | **10.15 / 8.12 / 9.62** | 0.050 / 0.031 / 0.056 | 5.38 / 5.70 / 4.61 |
   | `art-fed` | 0.083 | **2.88** | 6.53（另含重触发资源/金框片） | 0.056 | **4.61** |
   | `art-pwt` / `art-1k1o` | 0.077 / **0.048** | 1.08 / 1.47 | 收入类 | 0.056 / **0.106** | 1.22 / 1.26 |

3. **机理归因（非独立估价 bug，不重开单点权重）**：
   - **AI 早领 `art-asteroid/proto`（R2.5 vs 真人 R4.5+）**：AI 在 R2 常陷入「0 矿 + 豆滞留 I/II 区、III 区空无法用 `power3/4/6`」，弃 6 魔换 +7 VP 与终局小行星/新类型进程成为唯一能变现滞留魔力的出口；真人前期把魔力用于建设，留到 R4–R5 凑终局计分/星球类型时再领。
   - **真人早领 `art-fed`（R2.88 vs AI R4.61）**：真人在 R2–R3 已组首联邦，用 `art-fed` 重触发 `fedlf2/3/4`（免费科技片/免费矿）或 `fed2/3`（QIC/新豆）放大中盘节奏；引擎自日志 1158 行起已完整支持 `art-fed` 的真实 pending，AI 晚领源于首联邦本身偏晚。
   - **AI 过度偏好 `art-1k1o`（0.106 vs 真人 0.048）**：R1–R2 按全期 NPV 给收入圣器高分（≈25 VP），与 `tech8`/`eco` 同源；而 `art-track/deep/sci` 实得 VP 低于真人（10–12 VP），根源仍是版图扇区数与 ≥L3 轨数较少。
4. **引擎性能顺带核查**：`federationTopologyKey` 与 `federationShapesCached` 已具备 `(state, seat)` WeakMap + 4096 拓扑键 LRU 双层缓存，且在查拓扑键前先命中同状态缓存，无重复全图序列化开销。生产代码零改动。

### 官方参考实现 LF AI（`reference/gaia-project` AI-7）交叉验证与 R4–R5 分族 PI 收官估价盲区定位

1. **外部基准水平（只读核查 `reference/gaia-project/docs/lost-fleet/AI_CURRENT.md`，未改动参考仓库）**：
   - 官方 LF Bot（贪心 / 启发式 / 宏观回合 PUCT·Gumbel / `StrategyPlanMacroBot`）原始终分仅 **43–84 VP**，引入 R1–R2 开局计划 + R3–R6 科研延续层 + 经济预算层后最佳诊断线为 **110 VP**——**我们当前生产版（125.29 VP）已领先官方 LF Bot 约 15 VP 以上**。
   - 关键差异：官方 `StrategyPlanMacroBot` 本质是 **1-ply** 宏观打分，无法表达「本轮耗掉信用收入升 Lab/学院、下轮靠收入/联邦/魔力格恢复」；我们的 **`roundRollout`（R1–R4 轮末 3 手推演）+ `endgameRollout`（R5/R6 整局精确终分推演）** 已部分兑现这一跨手视野。
2. **双方独立证伪的相同清单（强互证，勿重开）**：
   - 收入归一化/运营收入下限（官方 45–72 / 95 VP；我们 `creditGlutDiscount`/`incomeMult` 负收益）；
   - 末期反囤积折价（官方 103 VP；我们 `outletStockDiscount` −2.84 VP）；
   - 「保留最后一座 TS 不升 Lab」硬护栏（官方 102 VP；我们 `preserveLastMineUntilRound` −0.625 VP）；
   - 低预算 MCTS/PUCT（官方 43–84 VP；我们 `mcts.ts`/`selfsearch` 关闭）；
   - R3–R6 持续锁轨记忆（官方 `research-plan.ts`；我们日志 1372–1377、2028–2030 行封板）；
   - 早联邦固定奖励（我们 `federation.earlyBonus`/`firstBonus`，日志 1820–1828 行封板）；Xenos 第三矿/PI 6 电/开局反事实（966–973、1218–1231、2464–2568 行封板）。
3. **新定位的具体切口（下一轮验证）**：
   - 对照官方缺口表与本项目分族审计发现：**`closingValue` / `endgameValue`（`endgame.ts:100–246`，驱动 R5 第 2 手起全部决策及 R6 内部推演）完全不含普通种族的 PI 专属能力价值**（仅处理 Ivits 卫星、Gleens/Baltaks AC2）。
   - 典型如 **Ambas**：真人 25 席 **100% 建 PI，其中 22 席在 R4（15 席）与 R5（7 席）建成**（R4–R6 人均互换 2.48 次，将 3 PV 的 PI 空投外围养下一簇）；AI PI 建成率仅 25%、互换 0.72 次。日志 7058 行的 `ambasPiValuePerRound=4` 仅接入了 `position.ts` 与 `H`（R1–R4），**从未接入 R4 收官/R5 的 `closingValue` 与 `endgameValue`**，导致 AI 在真人最常建 PI 的窗口期内对「建 PI → 空投 3 PV 养簇」完全失明。

### 人机 R4 接管硬账、`noMPC` 联合寻优代理证伪与联邦形状枚举零差异提速（约 −20% 整局耗时）

1. **真人 R4 轮首接管对照（24 桌 96 席，`fea9e7b`，4 家 AI 从真人 R4 局面打完 R4–R6）**：
   - 同起点（R4 轮首均 21.10 VP）：真人终局 **169.86 VP**，AI **152.22 VP（−17.65 VP，21 胜 75 负）**。
   - R4–R6 分项差：轮次计分 −8.00、Pass 计分 −6.47、联邦片分 −7.53（R4–R6 新组联邦真人 2.74 vs AI 1.91）、终局科研 −2.42。
   - 逐轮结构曲线（78 桌真人 vs 自对弈）：AI 在 R4 轮首钱/知反而更多（12.16c/6.81k vs 真人 9.39c/4.76k），但图上建筑仅 5.96 座/9.41 PV（真人 8.16 座/13.15 PV）、登船 1.52 vs 2.35、III 区豆 2.09 vs 3.04；自对弈终局 **6.19 裸矿 / 0.85 TS**（直升 Lab/AC，缺「矿→TS→回收矿再造」循环）。
   - 休眠开关盘点：`cfg.ts` 全部 **131 个默认关闭开关**均已在此前实验或源码注释中关闭，无单开关空间。
2. **8 维有界 CMA-ES 联合寻优（`noMPC` 代理证伪，已停止并清理进程）**：
   - 常驻 worker 池（`goal-cmaes.py` / `goal-cmaes-worker.ts`），训练池 `810001–810024`。
   - 第 1 代均值在训练池 `noMPC` +0.87 VP，但在 `230101–230108` 上 **`noMPC` +0.34 VP、完整 `endgameRollout` −4.16 VP**（R1–R4 轨迹变化改变 R5/R6 推演收益约 4.5 VP）。证实 `noMPC` 是有偏代理，不能用于整局权重寻优。
3. **零决策差异提速（`packages/engine/src/actions/federation.ts`）**：
   - Profile 显示 >35% 整局 CPU 在 `closingValue → cheapestFederation → computeFederationShapes`（候选动作改变己方建筑导致拓扑缓存必不命中，逐子集重跑 Steiner BFS）。
   - 优化：① 按 `state.map` 缓存整数邻接图（定长 6 `Int32Array`）；② `satelliteConnector` 用时间戳 `Uint32Array` + 严格保序 `treeList` 替代每次调用 3 个 `Set`；③ `pathFor` 掩码缓存改定长数组 + 低位 DP 算电力；④ `cheapestFederation` 命中 `(state, idx)` 时直读预存 `minSatellites`，跳过 2,000 字符拓扑键生成与形状遍历。
   - **验证**：4,002 行黄金形状/报价基准 **0 差异**；`230101–230108` 完整生产 32 座 VP/画像/步数 **逐字节 0 差异**；`810001` 单局 **23.34s → 17.68s（−24.3%）**，4 种子均值 **20.32s → 16.36s（−19.5%）**。新增多分量 Steiner + >12 分量回退直读/跨克隆/资源无关回归测试，全仓 typecheck 与测试全绿。
4. **追加零差异守卫（本轮后续）**：① `cheapestFederation` 在可用卫星预算 `cap <= 0` 时（R5/R6 候选中占 27.6%，`810001` 913 次中 786 次原本白跑多分量 Steiner），非 Ivits 扩建直接按「是否存在单分量独立达标」判定 0 卫星或返回 `null`；② `computeFederationShapes` 在全部候选分量总电力 `< threshold` 时提前返回。另核实 R5 Pass 选片（日志 4692 行）、`cloneState` 全字段隔离（`clone.test.ts`）与 0/1 卫星快路径低覆盖率（6.2%）均不重开。新增零预算 0/1 卫星手术回归，3,608 次 AI 轨迹报价不变量校验、8 种子 32 座逐字节零差异、全仓 1,067 项测试全绿。
5. **零分配热路径清理（零决策差异）**：`charge.ts` 的 `buildingPowerValue` 去掉每次查建筑电力都新建 `Set(advTechTiles.map(covers))` 的分配（改为仅 `pv===3` 且持 `tech3` 时线性查覆盖）；`federation.ts` 的 `availableTokenIds` 用 `for...in` 与普通循环替代 `Object.entries` 与 `.some` 闭包；`hasZeroSatelliteComponent` 改用整数图 + `Uint8Array`。配 `tech3` 覆盖/未覆盖电力回归，4,002 行黄金基准与 `230101–230104` 16 座逐字节零差异，全仓 1,068 项测试通过。
6. **`federation-distance.ts` 零差异优化**：Dreyfus–Wagner Steiner DP 的 0/1 最短路将每次调用分配多子数组的 `buckets: number[][]` 改为「计数排序初始化 + 共享扁平 `Int32Array` 双端队列（0-1 BFS）」（返回距离数组与节点出队顺序无关，逐值一致），子集缓存键改用整数位掩码（>30 组回退字符串）。现有 `fiveGroups` 缩短路线与并列禁穿未选建筑群测试直接覆盖；4,002 行黄金基准、`230101–230104` 16 座逐字节零差异，全仓 1,068 项测试通过。
7. **`satelliteConnector` 直接相邻前置扫描（零决策差异）**：TM Steiner 迭代中若存在与当前树直接相邻的待接星球，原 BFS 按 (树插入序, 邻格序) 且先判 `isRemaining` 再判 `placeable`，必然命中字典序首对且回溯仅新增该格；增加零队列/零 `visited` 写入的前置相邻扫描，未命中再走原 BFS。4,002 行黄金基准与 `230101–230104` 16 座逐字节零差异，全仓 1,068 项测试通过。
8. **联邦枚举杂项零分配清理**：`existingFederationHexes` 用 `mapKeys` 替代 `Object.entries`；`computeFederationShapes` 对非 Ivits 单遍直建 `forbidden`（省中间 `fedHexes` 集合）；`connectedComponents` 合并冗余的 `queue`/`comp` 双数组。4,002 行黄金基准与 `230101–230104` 16 座逐字节零差异，全仓 1,068 项测试通过。
9. **行动枚举零分配与去重排序**：`enumerateFormFederation` 直读只读形状缓存并按形状只排序一次（各标记行动 `.slice()` 隔离）；`enumerateFreeActions` 与 `terransGaiaConversions` 将 `Object.values(FREE_CONVERSIONS)` 提升为模块常量。4,002 行黄金基准与 `230101–230104` 16 座逐字节零差异，全仓 1,068 项测试通过。
10. **零预算快路径暂存数组复用与测速口径勘误**：`run.ts --concurrency K` 是单线程交错（不等于多核并行），多核计时须用 `run-shards.ts --processes K`；空闲 Profile 确认 `satelliteConnector` 内层 BFS 占比已从 18.4% 降至 1.5%。`hasZeroSatelliteComponent`（非递归）改用按容量增长的模块级时间戳 `Uint32Array` 暂存数组，消除每次调用的 3 次 TypedArray 分配与清零。4,002 行黄金基准、3,608 次 AI 轨迹零预算不变量、`run-shards` 4 进程 16 座逐字节零差异，全仓 1,068 项测试通过。
11. **`federationTopologyKey` 16 位打包压缩（零决策差异）**：`FederationMapGraph` 预存 `(q+15)|((r+15)<<5)`；正常地图（坐标 ∈[-15,16] 且 pv≤7）下每个非惰性格编码为单个 `Uint16`（5bit q + 5bit r + 6bit 原 bits），键长从 ~1,500 字符降至 ~150 字符且循环内零字符串拼接；越界坐标或 pv>7 的手术地图完整回退原字符串键。新增同格数异坐标防串缓存与越界回退同构回归；4,002 行黄金基准、`run-shards` 4 进程 16 座逐字节零差异，全仓 1,069 项测试通过。
12. **修正压缩拓扑键引入的克隆地图重复建图回退**：`dd839c0` 让 `federationTopologyKey` 调用按 `map` 对象缓存的 `federationMapGraph`，而 `applyAction` 每次克隆新 `map`，导致每候选重建 224 格邻接表与坐标数组（采样 13.6s→19.8s）。现改为 `hex.ts` 新增零分配 `packHexKey`（复用全局字符串坐标缓存）直接打包拓扑键，`FederationMapGraph` 仅在 `satelliteConnector` 真正需要整数邻接表时构建；`hasZeroSatelliteComponent` 与 `computeFederationShapes` 禁区构建改为只遍历己方建筑/联邦格 + `mapNeighbors`。修正后 `federationMapGraph` 与 `hasZeroSatelliteComponent` 均跌出热点前 12；4,002 行黄金基准、3,608 次零预算不变量、`run-shards` 4 进程 16 座逐字节零差异，全仓 1,069 项测试通过。
13. **拓扑键构造与零预算判定再提速（`810105` 采样 16.07s → 13.82s，−14%）**：微基准证实 V8 对 TypedArray 展开 `String.fromCharCode(...buf)` 很慢（420ms/20万次），逐字符 `s += String.fromCharCode(buf[i])` 快 5 倍（82ms）；`hasZeroSatelliteComponent`（非递归）改用模块级 `.clear()` 暂存集合与数组（`fedList` 严格只扩 1 环邻域）；`federationTopologyKey` 对「非己方建筑+非附加矿+非空格+非己方 Lost+无联邦」的惰性星球格纯属性直跳。4,002 行黄金基准、3,608 次零预算不变量、`run-shards` 4 进程 16 座逐字节零差异，全仓 1,069 项测试通过。
14. **主枚举器与飞船行动枚举零闭包优化**：`enumerateActions` 用首个子数组作缓冲 + `appendActions` 循环拼接替代 12 路数组展开；`enumerateShipActions` 去掉内层逐格 `push` 闭包与逐船 `.some` 闭包（提升为模块级 `pushShipAction` 与普通循环），`rescore` 标记去重保持原顺序。4,002 行黄金基准、`run-shards` 4 进程 16 座逐字节零差异，全仓 1,069 项测试通过。
15. **AI 层 `ownComponents` 懒算与零分配 BFS**：原实现每次缓存未命中都同时计算 `full` 与 `excluded`，而全部 12 个调用点只读 `excludeFedAdjacent: true`；改为按需懒算（省一半分量计算），并用 `mapKeys` 替代 `Object.entries(state.map)`、去掉只删不增 `Set` 遍历的 `[...ownSet]` 拷贝、`queue.shift()` 改下标指针；`bestPowerRingValue` 同步改用 `mapKeys`。`run-shards` 4 进程 16 座逐字节零差异，全仓 1,069 项测试通过。
16. **AI 估价层全图遍历零分配清理**：`values.ts`（`developmentBundleCoverage`/`rangeSources`/`reachablePlanets`/`tech3FederationValue`）与 `federation-connectivity.ts`（`satelliteForbiddenHexes`）的 `Object.entries(state.map)` 改为 `mapKeys` 遍历；`tech3FederationValue` 去掉临时覆盖 `Set` 与 `.some` 闭包。`run-shards` 4 进程 16 座逐字节零差异，全仓 1,069 项测试通过。
17. **AI 层全图 `Object.entries` 清零**：`firaks.ts`（`instituteBills`）与 `opening-plan.ts`（`cheapestUpgradeCost`）改用 `mapKeys` 遍历，至此 `packages/llm/src/heuristic2/` 中全图 `Object.entries(state.map)` 全部消除。`run-shards` 4 进程 16 座逐字节零差异，全仓 1,069 项测试通过。
18. **`closingValue` 调用内计数备忘录**：已核实 `applyGain`/`withPrivateResourceActions` 只改玩家资源与魔力、不写 `state.map`，故在单次 `closingValue`/`endgameValue` 内用调用级局部 `Map<CountUnit, number>` 复用 `projectedBooster`（多张推进片计数）与船格/科研计数（`standard-tech-tile`/`planet-type`/`gaia-planet`），无跨局面缓存陈旧风险。`run-shards` 4 进程 16 座逐字节零差异，全仓 1,069 项测试通过。
19. **`finishRound` 直用 `enumeratePass`（收敛收尾）**：`@gaia/engine` 包根导出 `enumeratePass`；`round-rollout.ts` 的 `finishRound` 在与 `enumerateActions` 完全相同的门控条件下直接调用 `enumeratePass`，省去每个 R1–R4 推演叶子为取 Pass 子集而做的全量行动枚举（含建矿/升级/联邦形状/船格）。新增干净/持闸/待决/已跳过/R6 五种局面门控等价回归；`run-shards` 4 进程 16 座逐字节零差异，全仓 1,070 项测试通过。至此连续 19 个零决策差异提速提交（`b798dad` 起），AI 策略决策与 `3cdf878` 生产基线完全一致。

### 本地试玩规则勘误与 18 族分族均分基准（360 局 / 1,440 座位）

1. **规则勘误（试玩发现 + BGA 日志实证）**：
   - **小行星不可通过免费地改步殖民**：BGA 6,590 桌日志中，`power6`/`power2` 共使用 31,473 次、0 次落在小行星；全部 1,409 次小行星建矿均为普通建矿耗盖亚形成器（797）、日蚀号 6 元格（517）或联邦金面免费矿等特殊路径。引擎与 AI 估价新增 `excludeAsteroid`，覆盖 `power2`/`power6`/`booster4`/`space-giants-mine`/`tink1`/`tink4`/`techlf1`。
   - **Tinkeroids/Moweyds 三步星球生成修正**（`setup.ts`）：原为纯随机抽 3 色，现按规则书 p.7–8 先取场上其他基础族母星，不足 3 个按顺位从洗好的 7 色卫星块行头部补齐。
   - 交互修复：带目标主行动仅剩 1 个合法候选时不再静默直发（改为地图高亮 + 确认/取消）；Tinkering tile 覆盖族板橙色八边形槽并可点击。
2. **360 局 4 人 LF 随机种族自对弈（`builtin:eval`，种子 `261201–261560`，6 进程，无镜像，输出 `bench/out/faction-4plf-261201`）**：
   - 全体 1,440 座位：均分 **124.069 VP**、普通联邦 **1.916**（与封板基线独立池 124.513 / 1.928 统计等价，小行星与新族修正影响在噪声内）。
   - 分族样本量均在 **69–94 席**之间。按 AI 均分降序（对照为同口径 BGA 78 桌普通 4 人 LF / 312 席，总均分 167.926 VP）：

| 种族 | AI 局数 | AI 均分 ±SE | AI 胜率 | AI 联邦 | AI 高级片 | AI 登船 | 人类均分 (局数) | AI−人类 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 疯狂机器 (`bescods`) | 75 | 134.1 ±2.4 | 41.3% | 2.41 | 1.01 | 2.08 | 171.6 (25) | -37.5 |
| 太空巨人 (`space-giants`) | 87 | 133.9 ±2.3 | 36.8% | 2.07 | 0.77 | 2.26 | 159.7 (15) | -25.8 |
| 大使星人 (`ambas`) | 83 | 133.5 ±2.6 | 38.6% | 2.08 | 0.67 | 2.72 | 176.5 (25) | -43.0 |
| 章鱼人 (`firaks`) | 86 | 133.3 ±2.3 | 38.4% | 1.77 | 0.77 | 1.93 | 189.3 (20) | -56.0 |
| 异空族 (`xenos`) | 73 | 132.3 ±2.4 | 43.8% | 2.05 | 0.73 | 2.07 | 176.8 (23) | -44.5 |
| 格伦星人 (`gleens`) | 86 | 127.4 ±2.4 | 32.6% | 1.86 | 0.86 | 2.77 | 174.6 (19) | -47.2 |
| 焊修智械 (`tinkeroids`) | 73 | 127.0 ±2.2 | 31.5% | 1.82 | 0.63 | 1.62 | 165.0 (4) | -38.0 |
| 蜂人 (`ivits`) | 72 | 126.4 ±3.1 | 29.2% | 2.97 | 0.89 | 1.88 | 169.9 (18) | -43.5 |
| 晶矿星人 (`geodens`) | 82 | 124.6 ±2.6 | 30.5% | 1.72 | 0.63 | 1.82 | 175.6 (27) | -51.0 |
| 莫维兹星人 (`moweyds`) | 74 | 123.9 ±2.1 | 20.3% | 1.91 | 0.88 | 1.97 | 160.0 (11) | -36.1 |
| 圣禽族 (`hadsch-hallas`) | 82 | 121.2 ±2.3 | 22.0% | 1.74 | 0.85 | 1.87 | 170.7 (29) | -49.6 |
| 亚特兰斯星人 (`lantids`) | 84 | 120.2 ±2.5 | 17.9% | 1.99 | 1.01 | 2.04 | 170.6 (11) | -50.5 |
| 炽炎族 (`baltaks`) | 75 | 120.0 ±2.1 | 18.7% | 1.69 | 0.65 | 1.33 | 150.1 (15) | -30.1 |
| 人类 (`terrans`) | 76 | 119.4 ±2.4 | 21.1% | 1.78 | 0.79 | 1.71 | 151.5 (17) | -32.1 |
| 伊塔星人 (`itars`) | 94 | 118.0 ±2.3 | 13.8% | 1.78 | 0.71 | 1.59 | 139.4 (9) | -21.4 |
| 暗黑星人 (`darkanians`) | 69 | 113.4 ±2.7 | 11.6% | 1.61 | 0.42 | 2.26 | 125.2 (6) | -11.8 |
| 利爪族 (`taklons`) | 92 | 113.0 ±2.0 | 9.8% | 1.83 | 0.75 | 1.29 | 168.4 (18) | -55.4 |
| 超星人 (`nevlas`) | 77 | 112.0 ±2.0 | 10.4% | 1.51 | 0.44 | 1.08 | 160.7 (20) | -48.7 |

   - 结构诊断：AI 尾部族（`nevlas`/`taklons`/`darkanians`/`itars`）胜率仅 10–14%，其中 `nevlas` R3 前联邦仅 0.29、登船 1.08，`taklons` 登船 1.29；而 `firaks`/`geodens`/`taklons` 与人类差距最大（−51～−56 VP），主要差在人类能高效转化 PI 专属能力（降级升轨、首殖民各类星取知、脑石循环）与更高的图上电力（TS 循环 vs AI 裸矿直升 Lab）。

### 轮初魔力收入按来源逐项拆分（试玩体验修正）

- 原实现将全部来源的魔力豆与充能合并为 `(tokens, charge)`，仅提供整批「先拿豆 / 先充能」两序，无法执行规则允许的交错领取（如「要塞 +1 豆 → 充能 8 → 助推器 +2 豆」）。
- 现 `turn.ts settleIncome` 将各来源的魔力豆与充能拆为独立 `IncomePowerStep[]`；`analyzeIncomeSteps` 按相同效果分组穷举全部领取序列，**仅当不同序列终态分布数 > 1 时才置 `pending income-order`**，玩家可逐项点选 `stepIndex` 或一键整批结清；旧日志无 `steps` 的整批记录保持重放兼容。
- AI（`builtin:eval`）改用 `analyzeIncomeSteps.bestFirstStep` 逐步选择最优首项（实充步数最多 → 当下可花魔力最多）。
- 验证：新增「3 豆开局 +3 豆/转 8 下」交错领取严格优于整批两序的回归测试；全仓 1,081 项测试通过；`261601–261612` 12 局冒烟零异常，均分 125.8 VP / 1.98 联邦（样本小，与基线 124.1 相当略偏正）。
