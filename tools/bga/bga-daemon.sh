#!/bin/bash
# BGA 拉取守护入口（launchd 调用；也可手动跑）。
# 单实例（PID 文件防重）、日志截断、崩溃由 launchd KeepAlive 拉起。
set -u
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
REPO=/Users/moonshot/Projects/gaia-project
cd "$REPO"
CACHE=reference/bga-cache
mkdir -p "$CACHE"
LOG="$CACHE/daemon.log"
PIDFILE="$CACHE/daemon.pid"

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then
  echo "$(date '+%F %T') 已有守护进程（pid $(cat "$PIDFILE")），退出" >> "$LOG"
  exit 0
fi
echo $$ > "$PIDFILE"
trap 'rm -f "$PIDFILE"' EXIT

# 日志截断（>5MB 留尾部 1MB）
if [ -f "$LOG" ] && [ "$(stat -f%z "$LOG")" -gt 5242880 ]; then
  tail -c 1048576 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
fi
echo "$(date '+%F %T') daemon 启动 (pid $$)" >> "$LOG"

exec npx vite-node tools/bga/bga-pull.ts --phase daemon \
  --delay "${BGA_DELAY:-4000}" --logs-max "${BGA_LOGS_MAX:-100000}" >> "$LOG" 2>&1
