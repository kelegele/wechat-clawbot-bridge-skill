#!/usr/bin/env bash
# Show login status, bridge status, logged-in accounts and recent bridge log lines.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BRIDGE_DIR="${WECHAT_BRIDGE_DIR:-$SCRIPT_DIR}"
cd "$BRIDGE_DIR"
echo "bridge dir: $BRIDGE_DIR"
echo "login status:"
node -e 'try{const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));delete d.url;console.log(JSON.stringify(d))}catch{console.log("(none)")}' "$BRIDGE_DIR/state/login-status.json"
if [ -f state/login.pid ] && kill -0 "$(cat state/login.pid)" 2>/dev/null; then echo "login process: running"; else echo "login process: not running"; fi
if [ -f state/bridge.pid ] && kill -0 "$(cat state/bridge.pid)" 2>/dev/null; then echo "bridge: running pid $(cat state/bridge.pid)"; else echo "bridge: not running"; fi
echo "accounts:"; ls ~/.openclaw/openclaw-weixin/accounts 2>/dev/null | sed 's/\.json$//' || echo "(none)"
if [ -f state/undelivered.jsonl ]; then echo "undelivered webhook payloads: $(wc -l < state/undelivered.jsonl)"; else echo "undelivered webhook payloads: 0"; fi
echo "recent bridge log:"; tail -5 bridge.log 2>/dev/null || true
