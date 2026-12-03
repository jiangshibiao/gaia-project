# BGA 盖亚计划对局拉取（工具与经验记录）

`bga-pull.ts`：从 Board Game Arena 批量拉取盖亚计划（game_id=**1495**）历史对局，
断点续拉、限流友好。蒸馏产物提交在 `data/bga/`；原始响应缓存（大）在 gitignored 的
`reference/bga-cache/`。

```bash
npx vite-node tools/bga/bga-pull.ts --players 500 --delay 6000 --phase all
npx vite-node tools/bga/bga-pull.ts --phase status   # 缓存统计
npx vite-node tools/bga/bga-pull.ts --phase export   # 只重新导出 data/bga/tables.jsonl
```

## 凭据纪律（不可破坏）

- 需要登录态 cookie：文件 `~/Projects/credentials/bga-cookies.txt`（一行 cookie 串，
  从浏览器 F12 复制 `Cookie:` 头里 `PHPSESSID` + `TournoiEnLigne*` 等即可）。
- **cookie 绝不进对话/记忆/git 仓库**——脚本只按路径读，日志永不打印；cookie 会过期，
  失效后换新一行即可（建议拉完大批次后改密码让旧 cookie 失效）。
- `requestToken`：XHR 必须的 `X-Request-Token`，与 cookie `TournoiEnLigneidt` 同值，
  也可从任一已登录页面 HTML 的 `requestToken: '...'` 抓到（每次页面加载轮换，脚本每次
  运行自动重抓）。

## 端点与结构体（2026-09 实测 + 社区项目佐证）

所有 XHR 都要带 cookie + `X-Request-Token` + `X-Requested-With: XMLHttpRequest`；
不带会话返回 `{"status":"0","error":"Invalid session information...","code":806}`。

### 1) 排行榜 → 种子玩家

```
GET /gamepanel/gamepanel/getRanking.html?game=1495&mode=elo&start=0,10,20,…
→ {"status":1,"data":{"ranks":[{"id","name","country","rank_no",…}, …10 人/页]}}
```
翻页到空为止。盖亚头部玩家绝大多数打 2 人局（实测 top4 玩家 1458×2p vs 20×4p），
4 人局要靠中后段排名玩家覆盖。

### 2) 玩家历史 → 桌号（桌号枚举的唯一已证实路径）

```
GET /gamestats/gamestats/getGames.html?player=<pid>&game_id=1495&finished=1&updateStats=0&page=N
→ {"status":1,"data":{"tables":[{"table_id","players"(逗号id),"player_names","scores",
   "start","end","normalend","arena_win","arena_after",…}]}}
```
- **`player` 是必填**（不带 player 按游戏枚举：实测 400 `Failed to get mandatory
  argument: player`）。全站枚举只能 排行榜→逐个玩家历史。
- 翻页：`page` 递增直到空或不足一页（10/页）。顶部玩家每人 300-600 桌。
- `normalend`："1"=正常结束（否则弃局/超时）。
- **`arena_win`/`arena_after` 非空 = Arena（竞技赛季）桌**——锦标赛/竞技标签免费
  附带，无需 tableinfos；锦标赛（th_name）只在 tableinfos 的 player 里。
  日志拉取优先级：锦标赛 > Arena > LF > 4p > 2p > 3p（用户口径：锦标赛数据最好）。

### 3) 桌元数据（人数/选项/ELO/结束原因）

```
GET /table/table/tableinfos.html?id=<table_id>
→ {"status":1,"data":{"result":{"player":[{"player_id","name","score","gamerank",
   "rank_after_game","point_win",…}], "endgame_reason","time_duration",…},
   "options":{<opt_id>:{"name","value","values"},…}, "game_name",…}}
```
- **LF（Lost Fleet）判定在 `options`**：`name` 含扩展名、`value` 为开关/选面。
- `rank_after_game` = 赛后 ELO（蒸馏记录的第 3 列）。

### 4) 全量行动日志（复盘数据）

两步（预热必须，否则 logs 可能不返回）：

```
GET /gamereview/gamereview/requestTableArchive.html?table=<id>   # 触发 archive 生成
GET /archive/archive/logs.html?table=<id>&translated=true
→ {"status":1,"data":{"logs":[packet…],"players":{…}}}
```

packet 结构：

```json
{ "channel", "table_id", "packet_id", "packet_type", "move_id", "time",
  "data": [ { "uid", "type": "<游戏事件名>",
              "log": "人读模板串（含 ${var} 占位，部分字段内嵌 HTML 图标）",
              "args": { "player_id", 坐标/花费等结构化字段 }, "h"? } ] }
```

已知错误串（`{"status":"0","error":…}`）：
- `"reached a limit"` / `"你已经达到上限（replay）"` — **每日复盘配额**（官方论坛 Tisaac
  确认；2021 年有用户 ~80 局/日 触发）。**中英文文案都可能返回**——脚本按
  `isReplayLimit`（双语匹配）检测，触发即停当日日志段（state.logLimitDate），次日自动
  恢复；只匹配英文会把整批限流桌误标死档（已有 1370 桌教训，清理后续拉成功）。
- `"当前行动无效。请尝试重新加载该界面或者重新登陆。"`（feException / code 806）—
  **会话级错误**：`X-Request-Token` 在运行中途轮换失效。脚本强制重抓 token 重试一次；
  连续 3 次仍失败则停段（不标死、可续拉），绝非桌级死档（已有 805 桌误标教训）。
- `"empty archive file"` / `"doesn't exist"` / `"Cannot find gamenots"` — 复盘已删，
  写死标记不重试。
- `"Sorry, you need to be registered"` — 新账号限制。

如需**初始局面**（gamedatas），走完整复盘 HTML 路径：
`gamereview?table=<id>` → 从 HTML 提取版本号 `/archive/replay/(\d{6}-\d{4})/` →
`GET /archive/replay/<version>/?table=<id>&player=<pid>`，内嵌 `g_gamelogs` +
`gameui.completesetup`（日志接口没有初始状态）。

## 限流纪律（用户明确要求"别拉得太快"）

- 单线程顺序请求；默认间隔 6s（±20% 抖动），日志段 ≥8s；429/5xx 退避 30s→60s→放弃该条。
- 社区参考值：getGames 1s（"safe endpoint"）、其他 5s——我们全面取更慢档。
- 日志每日自设上限 `--logs-max 90`（对齐 BGA 每日复盘配额量级），硬限额错误即停。
- 已知社区项目（限流/结构佐证）：liamdj/bga-replay-parser、HStrand/bga-tm-scraper、
  kamaradclimber/bga_to_bgg、oliverosz/bga-export-stats。

## 无人值守（daemon + launchd，多天连续拉取）

```bash
# 手动单次校验/状态：
npx vite-node tools/bga/bga-pull.ts --phase verify    # 数据有效性校验（坏档移 quarantine/）
npx vite-node tools/bga/bga-pull.ts --phase status    # 缓存统计一行
# 装守护（登录即起、崩溃 60s 内自动拉起、重启后自动恢复）：
cp tools/bga/com.gaia.bga-pull.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.gaia.bga-pull.plist
# 卸载：
launchctl unload ~/Library/LaunchAgents/com.gaia.bga-pull.plist
rm ~/Library/LaunchAgents/com.gaia.bga-pull.plist
```

- `--phase daemon` 日循环：**logs 相位优先**（每日复盘配额稀缺先用掉，触限额即停当日段）
  → ranking → games → export → verify → 睡觉（触限额睡到 UTC 次日 00:15 起抖，否则 30min 一轮）。
  每相位独立 try/catch，单相位失败不影响后续；cookie 每轮重读（远程换 cookie 文件即生效）。
- 进度与状态：`reference/bga-cache/progress.jsonl`（事件流）、`STATUS.md`（状态页，每轮重写）、
  `daemon.log`（守护进程输出，>5MB 自动截尾）、`launchctl list | grep gaia`（在跑验证）。
- 电脑息屏/睡眠：进程暂停，唤醒后自动继续；机器重启后登录即由 launchd 拉起
  （注意：**需自动登录或至少登录一次**，LaunchAgent 在登录前不运行）。
- 防重：PID 文件单实例；launchd KeepAlive + ThrottleInterval=60 兜底崩溃重启。
- 环境变量可调：`BGA_DELAY`（默认 4000ms）、`BGA_LOGS_MAX`（默认 100000）。

## 与本项目的数据衔接

- 蒸馏 `data/bga/tables.jsonl`：`{"id","d","pc","p":[[名字,分数,ELO]…],"lf"?,"ne"?}`。
- `bga-analyze.ts`：日志统计（联邦/建造/研究/上船分布，校准 AI 估价）。
  汇总中的每局探索次数只使用已确认开启 LF 的桌。LF 探索次数按 `notifyGeneric` 的 `to explore [SHIP${shipType}]` 与目标船号统计。15–18 分别对应 Eclipse、T F Mars、Rebellion 和 Twilight。检视圣器使用带 `artifactTokenId` 的 `notifyDiscard`。日志的 `notifyAction` 编号 11、12 对应公共魔力地改行动。
- `human-state.ts` 还原快照中的地图与单个玩家面板，`component-ids.ts` 提供组件编号映射。轮首反事实从完整局面开始，把同一玩家的支付、主行动及目标与合法候选匹配，保留能唯一确定的序列。完整 BGA 对局回放仍需处理其余 UI 通知。
- 最近一张全图之后若有安巴斯的 `notifyRace6Swap`，使用 `applyBgaAmbasSwap` 按 `playerId` 和两组坐标更新建筑。联邦归属留在原格，同格的兰提达附加矿保留。两端的所有者或建筑无法核对时，该通知返回 `false`，可据此剔除无法还原的局面。
- 研究板公共格用 `bgaPowerActionId` 解码。`notifyAction.actionId` 的 2、3、4 号分别对应引擎 `power3`（2 矿）、`power4`（7 钱）、`power5`（2 知识）。每轮的 `board.usedActions[原编号]` 记录占用者。比较支付选择时，可用行动前玩家面板和同人同编号的 `notifyGainResource` 核对实际入库量，覆盖库存封顶的情形。
