#!/usr/bin/env bash
# 停止文件浏览服务器
set -euo pipefail
pidfile="$HOME/.local/state/file-browser/file-browser.pid"
if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
  kill "$(cat "$pidfile")"; rm -f "$pidfile"; echo "✓ 已停止"
else
  rm -f "$pidfile"; echo "没有在运行"
fi
