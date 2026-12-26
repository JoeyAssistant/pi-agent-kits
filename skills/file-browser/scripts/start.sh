#!/usr/bin/env bash
# 启动局域网文件浏览服务器（幂等：已在跑则提示，不重复起）
# 用法: start.sh <共享目录> [端口=8000]
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; cd "$SCRIPT_DIR"
dir=$(cd "${1:?用法: start.sh <目录> [端口]}" && pwd)
port="${2:-8000}"
state="$HOME/.local/state/file-browser"; mkdir -p "$state"; pidfile="$state/file-browser.pid"
if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
  echo "已在运行 (pid $(cat "$pidfile"))。重启请先: stop.sh"; exit 0
fi
lan=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo 127.0.0.1)
nohup python3 browse-server.py "$dir" "$port" >"$state/file-browser.log" 2>&1 &
echo $! > "$pidfile"; sleep 1
if kill -0 "$(cat "$pidfile")" 2>/dev/null; then
  echo "✓ 已共享: $dir"
  echo "  浏览器访问: http://$lan:$port"
  echo "  停止: $SCRIPT_DIR/stop.sh"
else
  echo "✗ 启动失败:"; tail -5 "$state/file-browser.log"; rm -f "$pidfile"; exit 1
fi
