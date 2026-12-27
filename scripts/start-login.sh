#!/usr/bin/env bash
# Start a fresh WeChat login QR in the background. The QR is valid for about 5 minutes.
# Result: <bridge dir>/state/login-qr.png and state/login-url.txt; status in state/login-status.json
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BRIDGE_DIR="${WECHAT_BRIDGE_DIR:-$SCRIPT_DIR}"
cd "$SCRIPT_DIR"
mkdir -p "$BRIDGE_DIR/state"
if [ -f "$BRIDGE_DIR/state/login.pid" ] && kill -0 "$(cat "$BRIDGE_DIR/state/login.pid")" 2>/dev/null; then
  kill "$(cat "$BRIDGE_DIR/state/login.pid")" || true
  sleep 1
fi
rm -f "$BRIDGE_DIR/state/login-qr.png" "$BRIDGE_DIR/state/login-url.txt"
nohup node "$SCRIPT_DIR/login.mjs" > "$BRIDGE_DIR/login.log" 2>&1 &
echo $! > "$BRIDGE_DIR/state/login.pid"
for i in $(seq 1 30); do
  [ -s "$BRIDGE_DIR/state/login-qr.png" ] && break
  sleep 0.5
done
if [ -s "$BRIDGE_DIR/state/login-qr.png" ]; then
  echo "QR ready: $BRIDGE_DIR/state/login-qr.png"
  echo "URL: $(cat "$BRIDGE_DIR/state/login-url.txt")"
  node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log("expiresAt(UTC):", s.expiresAt)' "$BRIDGE_DIR/state/login-status.json"
else
  echo "QR not generated; see $BRIDGE_DIR/login.log"; tail -5 "$BRIDGE_DIR/login.log"; exit 1
fi
