---
name: WeChat ClawBot Bridge
description: Connect a personal WeChat account via Tencent's official @tencent-weixin/openclaw-weixin plugin using a standalone HMAC-signed webhook bridge. Use when the user wants to connect WeChat, send/receive WeChat messages, or set up WeChat ClawBot integration.
---

# WeChat ClawBot Bridge

Connects a personal WeChat account to an agent through Tencent's official WeChat ClawBot plugin (`@tencent-weixin/openclaw-weixin`, iLink protocol) and a small standalone bridge:

- **Inbound:** `bridge.mjs` long-polls WeChat, downloads media, and POSTs each message as HMAC-signed JSON to a webhook routine. The routine wakes the agent, which replies with `reply.mjs`.
- **Outbound:** `reply.mjs` sends text/Markdown, images, videos and files back to WeChat.

The scripts live in `scripts/` next to this file. Nothing is tied to a specific user or machine: paths are resolved from the script directory, and the webhook URL and secret are created at setup time.

> **Warning:** NEVER start the OpenClaw gateway while `bridge.mjs` is running. Both call `getUpdates` on the same account, so they steal each other's messages, and the gateway's own agent would auto-reply. Only the plugin's library code is used here; the gateway is not needed.

## 1. Prerequisites

- Node.js >= 20 (the official plugin declares Node >= 22.13, so prefer Node 22+).
- npm, and network access to the npm registry and WeChat's iLink API.
- An agent platform that can run a routine when a webhook is called, and that can verify an HMAC signature.

Install OpenClaw (needed as the plugin's runtime library) and the official plugin, without starting the gateway:

```bash
export PATH="$HOME/.local/bin:$PATH"
npm install -g openclaw
openclaw plugins install "npm:@tencent-weixin/openclaw-weixin"
# If the plugin catalog is unreachable, install from npm into a local folder instead:
#   mkdir -p ./wechat-plugin && cd ./wechat-plugin && npm install openclaw @tencent-weixin/openclaw-weixin
#   export WECHAT_PLUGIN_DIR="$PWD/node_modules/@tencent-weixin/openclaw-weixin"
```

Do not run `openclaw gateway` afterwards.

The scripts find the plugin automatically: `WECHAT_PLUGIN_DIR` if set, then `~/.openclaw/npm/projects/*/node_modules/@tencent-weixin/openclaw-weixin/dist`, then `./node_modules/@tencent-weixin/openclaw-weixin/dist` (also checked next to the scripts).

## 2. Deploy the scripts

```bash
WORKDIR=/workspace/wechat-bridge          # any directory
mkdir -p "$WORKDIR"
cp -R <skill folder>/scripts/. "$WORKDIR"/
cd "$WORKDIR"
cp config.example.json config.json        # then set webhookUrl (step 3)
npm install qrcode                        # used by login.mjs to render the QR PNG
chmod +x *.sh *.mjs
openssl rand -hex 32 > .webhook_secret    # 32 random bytes, hex
chmod 600 .webhook_secret
```

`config.json` fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `webhookUrl` | placeholder | The webhook routine URL that receives inbound messages |
| `signatureHeader` | `X-WeChat-Signature` | Header carrying the signature |
| `secretFile` | `.webhook_secret` | HMAC secret file, relative to the working directory |
| `ownerOnly` | `true` | Only forward messages from the WeChat user who scanned the QR |
| `typingIndicator` | `true` | Show WeChat's typing status while a reply is being prepared |

Optional environment variables: `WECHAT_BRIDGE_DIR` (working directory, default: the scripts' directory), `WECHAT_PLUGIN_DIR`, `WECHAT_WEBHOOK_SECRET_FILE`.

## 3. Create the webhook routine and keepalive routine

1. Create a **webhook-triggered routine** on the agent platform. Its prompt should tell the agent to read the JSON payload (`from`, `types`, `text`, `media`, optional `quote`, `replyHint`) and reply to that WeChat user with `reply.mjs` (see step 5).
2. Give the routine the sender secret: configure signature verification (`set_sender_secret` or the platform's equivalent) with the contents of `.webhook_secret`, header `X-WeChat-Signature`, Stripe-style format `t=<unix>,v1=<hex>`, where `v1` is the hex HMAC-SHA256 of `"{t}.{raw_body}"`. Reject requests with a bad signature or a timestamp older than a few minutes.
3. Put the routine's webhook URL into `config.json` as `webhookUrl`.
4. Create an **hourly keepalive routine** that runs `bash "$WORKDIR/status.sh"` and, if the bridge is not running, runs `bash "$WORKDIR/start-bridge.sh"`. It should stay quiet when everything is healthy, and tell the user if login is stale (log shows `session stale; re-login needed`).

## 4. QR login and start the bridge

```bash
cd "$WORKDIR"
bash start-login.sh
```

- Send `state/login-qr.png` to the user (or give them the URL printed by the script) and ask them to scan it with WeChat and confirm. The QR expires after about 5 minutes; rerun `start-login.sh` to get a new one.
- Poll `bash status.sh` until login status is `connected` (or `already_connected`).
- Then start the bridge:

```bash
bash start-bridge.sh
bash status.sh
```

Ask the user to send a test message from WeChat and confirm the reply arrives.

## 5. Replying

Always pass multiline text through stdin or a file, so real newlines are preserved:

```bash
node reply.mjs --to '<from>' --stdin <<'EOF'
## Title

- item one
- item two
EOF

node reply.mjs --to '<from>' --text-file /path/to/reply.md
node reply.mjs --to '<from>' --media /path/to/image.png --media /path/to/report.pdf
```

- `--to` defaults to the last WeChat user who messaged the bridge. Use the `from` value in the payload.
- `--text "..."` works for short one-line replies. If a single-line `--text` contains literal `\n`, they are converted to newlines.
- `--raw` skips Tencent's Markdown filter.

**Markdown that WeChat renders natively:** headings H1–H4 (`#`–`####`), **bold**, ordered and unordered lists, `>` quotes, inline code and fenced code blocks, tables, and `---` horizontal rules. Long replies are split into chunks of about 1800 characters at line breaks.

**Avoid:** italics or bold-italics around Chinese text, H5/H6 headings, and inline image syntax `![alt](url)` (send images with `--media` instead).

**Media:** `--media` sends images as images, videos as videos, and anything else (PDF, Office files, archives, audio) as a file attachment. Audio is delivered as a file, not as a WeChat voice bubble.

**Typing indicator:** `bridge.mjs` turns on WeChat's typing status as soon as a message arrives and refreshes it for up to 90 seconds. `reply.mjs` turns it off after sending. To control it manually: `node reply.mjs --to '<from>' --typing` or `node reply.mjs --to '<from>' --cancel-typing`.

**Quoted replies:** when the user quotes an earlier message, the payload contains a `quote` object: `{ id, title, text, media, partialText }`. If WeChat only sends the quoted message ID, the bridge looks it up in `state/quote-cache.json` (the last 200 inbound and outbound messages).

## 6. Inbound payload

```json
{
  "source": "wechat",
  "channel": "openclaw-weixin",
  "accountId": "...",
  "from": "...",
  "to": "...",
  "messageId": "...",
  "timestamp": 0,
  "types": ["text"],
  "text": "...",
  "media": [{ "kind": "image", "path": "/abs/path/inbound/...", "fileName": null }],
  "quote": { "id": "...", "title": null, "text": "...", "media": null, "partialText": null },
  "replyHint": "Reply with a heredoc: node <bridge dir>/reply.mjs --to '...' --stdin <<'EOF' ..."
}
```

Images, voice, files and videos are decrypted and saved under `inbound/`; open image paths to view them. Voice messages include WeChat's transcription in `text`. If the webhook cannot be reached after retries, the payload is appended to `state/undelivered.jsonl`.

## 7. Operations and troubleshooting

- Status: `bash status.sh`. Logs: `bridge.log`, `login.log`.
- Stop the bridge: `kill "$(cat state/bridge.pid)"`.
- `session stale; re-login needed` in the log: run `start-login.sh` again and have the user rescan.
- Literal `\n` visible in WeChat: the reply was passed as a one-line string; use `--stdin` or `--text-file`.
- Never commit or share `.webhook_secret`, `config.json`, `state/`, `inbound/` or logs. The WeChat login credentials are stored by the plugin under `~/.openclaw/openclaw-weixin/`.
