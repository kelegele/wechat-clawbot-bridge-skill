# WeChat ClawBot Bridge

Connect a personal WeChat account to an AI agent with Tencent's official WeChat ClawBot plugin (`@tencent-weixin/openclaw-weixin`, iLink protocol) and a small standalone bridge. Inbound WeChat messages are forwarded to your agent as HMAC-signed webhook calls; the agent replies with a command-line sender.

This repository is also a ready-to-import agent Skill: see [`SKILL.md`](SKILL.md). [中文说明](README.zh-CN.md)

> **Warning:** do not run the OpenClaw gateway alongside `bridge.mjs`. Both poll `getUpdates` for the same account, and the gateway's own agent would auto-reply.

## Architecture

```mermaid
flowchart LR
  WX[WeChat user] -- iLink getUpdates --> BR[bridge.mjs]
  BR -- decrypt and save media --> IN[(inbound/)]
  BR -- "POST JSON, X-WeChat-Signature" --> WH[Agent webhook routine]
  WH --> AG[Agent]
  AG -- "reply.mjs --stdin / --media" --> PL[openclaw-weixin plugin API]
  PL --> WX
  KA[Hourly keepalive routine] -- status.sh / start-bridge.sh --> BR
```

## Features

| Message type | Agent -> WeChat (send) | WeChat -> Agent (receive) | Notes |
| --- | --- | --- | --- |
| Text / Markdown | Yes | Yes | Native WeChat Markdown: H1–H4, bold, lists, quotes, code, tables, `---` |
| Image | Yes (`--media`) | Yes | Inbound images are decrypted to `inbound/` |
| Video | Yes (`--media`) | Yes | |
| File | Yes (`--media`) | Yes | PDF, Office documents, archives, etc. |
| Voice | As a file attachment only | Yes | Inbound voice includes WeChat's transcription; sending a voice bubble is not supported by the plugin |
| Quoted reply | No | Yes | Delivered in the `quote` field, with a local cache for ID-only quotes |
| Typing indicator | Yes | n/a | Shown while the agent prepares a reply, cleared after sending |

Stickers, locations, contact cards, mini-program cards, official-account article cards and red packets/transfers are not defined by the iLink protocol and are not supported.

Other features: owner-only filtering, retries with backoff, undelivered payloads saved to disk, automatic splitting of long replies, and no hardcoded paths or credentials.

## Quick start

Requirements: Node.js >= 20 (Node 22+ recommended, as the plugin declares >= 22.13), npm.

```bash
# 1. Install OpenClaw and the official plugin (do not start the gateway)
npm install -g openclaw
openclaw plugins install "npm:@tencent-weixin/openclaw-weixin"

# 2. Deploy the scripts
mkdir -p /workspace/wechat-bridge
cp -R scripts/. /workspace/wechat-bridge/
cd /workspace/wechat-bridge
cp config.example.json config.json
npm install qrcode
openssl rand -hex 32 > .webhook_secret && chmod 600 .webhook_secret

# 3. Create a webhook routine that verifies X-WeChat-Signature, put its URL in config.json,
#    and create an hourly keepalive routine that restarts the bridge if it stopped.

# 4. Log in by QR code, then start the bridge
bash start-login.sh        # send state/login-qr.png to the user to scan
bash status.sh             # wait for "connected"
bash start-bridge.sh
```

Reply to a message:

```bash
node reply.mjs --to '<from>' --stdin <<'EOF'
**Hello** from the agent
EOF
node reply.mjs --to '<from>' --media ./chart.png
```

### Webhook signature

Each POST carries `X-WeChat-Signature: t=<unix seconds>,v1=<hex>`, where `v1 = HMAC-SHA256(secret, "<t>.<raw request body>")`. This is the same scheme Stripe uses.

### Configuration

| Field | Default | Meaning |
| --- | --- | --- |
| `webhookUrl` | placeholder | Webhook endpoint that receives inbound messages |
| `signatureHeader` | `X-WeChat-Signature` | Signature header name |
| `secretFile` | `.webhook_secret` | HMAC secret file |
| `ownerOnly` | `true` | Forward only messages from the user who scanned the QR |
| `typingIndicator` | `true` | Show the typing status while a reply is prepared |

Environment variables: `WECHAT_BRIDGE_DIR`, `WECHAT_PLUGIN_DIR`, `WECHAT_WEBHOOK_SECRET_FILE`.

## Security

- `.webhook_secret`, `config.json`, `state/`, `inbound/` and `*.log` are git-ignored. Keep the secret file at mode 600.
- Login credentials are stored by the official plugin under `~/.openclaw/openclaw-weixin/`; never publish that directory.
- The official plugin is installed from npm and is not vendored in this repository.
- Verify the webhook signature on the receiving side and reject stale timestamps.

## License

[MIT](LICENSE)
