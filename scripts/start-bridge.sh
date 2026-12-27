#!/usr/bin/env bash
# Start the inbound bridge (WeChat long-poll -> signed webhook POST) in the background.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BRIDGE_DIR="${WECHAT_BRIDGE_DIR:-$SCRIPT_DIR}"
cd "$SCRIPT_DIR"
mkdir -p "$BRIDGE_DIR/state"
PID_FILE="$BRIDGE_DIR/state/bridge.pid"
if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "bridge already running pid $(cat "$PID_FILE")"; exit 0
fi
if pgrep -f "openclaw.*gateway" >/dev/null 2>&1; then
  echo "WARNING: an OpenClaw gateway appears to be running. Do not run it alongside bridge.mjs (they compete for getUpdates)." >&2
fi
nohup node "$SCRIPT_DIR/bridge.mjs" >> "$BRIDGE_DIR/bridge.log" 2>&1 &
sleep 2
if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "bridge started pid $(cat "$PID_FILE")"
else
  echo "bridge failed to start"; tail -5 "$BRIDGE_DIR/bridge.log"; exit 1
fi
