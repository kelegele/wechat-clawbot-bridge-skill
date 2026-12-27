# WeChat ClawBot Bridge

通过腾讯官方的微信 ClawBot 插件（`@tencent-weixin/openclaw-weixin`，iLink 协议）和一个轻量的独立桥接程序，把个人微信接入 AI Agent。微信收到的消息会以带 HMAC 签名的 Webhook 请求转发给 Agent；Agent 再用命令行发送脚本回复。

本仓库同时也是一个可直接导入的 Agent Skill，见 [`SKILL.md`](SKILL.md)。[English](README.md)

> **注意：** 不要在运行 `bridge.mjs` 的同时启动 OpenClaw gateway。两者会争抢同一账号的 `getUpdates`，而且 gateway 自带的 Agent 会自动回复。

## 架构

```mermaid
flowchart LR
  WX[微信用户] -- iLink getUpdates --> BR[bridge.mjs]
  BR -- 解密并保存媒体 --> IN[(inbound/)]
  BR -- "POST JSON, X-WeChat-Signature" --> WH[Agent Webhook Routine]
  WH --> AG[Agent]
  AG -- "reply.mjs --stdin / --media" --> PL[openclaw-weixin 插件 API]
  PL --> WX
  KA[每小时保活 Routine] -- status.sh / start-bridge.sh --> BR
```

## 功能

| 消息类型 | Agent 发给微信（发送） | 微信发给 Agent（接收） | 说明 |
| --- | --- | --- | --- |
| 文本 / Markdown | 支持 | 支持 | 微信原生 Markdown：H1–H4、粗体、列表、引用、代码、表格、`---` |
| 图片 | 支持（`--media`） | 支持 | 收到的图片会解密保存到 `inbound/` |
| 视频 | 支持（`--media`） | 支持 | |
| 文件 | 支持（`--media`） | 支持 | PDF、Office 文档、压缩包等 |
| 语音 | 只能作为文件附件发送 | 支持 | 收到的语音附带微信转写的文字；插件不支持发送语音条 |
| 引用回复 | 不支持 | 支持 | 放在 `quote` 字段中；只传引用 ID 时会查本地缓存 |
| 正在输入状态 | 支持 | 不适用 | Agent 准备回复期间显示，发送后自动取消 |

表情包、位置、名片、小程序卡片、公众号文章卡片、红包/转账不在 iLink 协议定义范围内，不支持。

其他特性：只转发扫码用户本人的消息、失败重试与退避、投递失败的消息落盘保存、长回复自动分段、不含任何硬编码路径或凭证。

## 快速开始

要求：Node.js >= 20（推荐 Node 22+，因为插件声明要求 >= 22.13）、npm。

```bash
# 1. 安装 OpenClaw 和官方插件（不要启动 gateway）
npm install -g openclaw
openclaw plugins install "npm:@tencent-weixin/openclaw-weixin"

# 2. 部署脚本
mkdir -p /workspace/wechat-bridge
cp -R scripts/. /workspace/wechat-bridge/
cd /workspace/wechat-bridge
cp config.example.json config.json
npm install qrcode
openssl rand -hex 32 > .webhook_secret && chmod 600 .webhook_secret

# 3. 创建会校验 X-WeChat-Signature 的 Webhook Routine，把它的地址写入 config.json；
#    再创建一个每小时运行的保活 Routine，在桥接程序停止时重新启动它。

# 4. 扫码登录，然后启动桥接程序
bash start-login.sh        # 把 state/login-qr.png 发给用户扫码
bash status.sh             # 等到状态变为 "connected"
bash start-bridge.sh
```

回复消息：

```bash
node reply.mjs --to '<from>' --stdin <<'EOF'
**你好**，这是来自 Agent 的回复
EOF
node reply.mjs --to '<from>' --media ./chart.png
```

### Webhook 签名

每个 POST 请求都带有 `X-WeChat-Signature: t=<unix 秒>,v1=<hex>`，其中 `v1 = HMAC-SHA256(secret, "<t>.<原始请求体>")`，与 Stripe 的签名方式相同。

### 配置

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `webhookUrl` | 占位符 | 接收入站消息的 Webhook 地址 |
| `signatureHeader` | `X-WeChat-Signature` | 签名请求头名称 |
| `secretFile` | `.webhook_secret` | HMAC 密钥文件 |
| `ownerOnly` | `true` | 只转发扫码用户本人的消息 |
| `typingIndicator` | `true` | 准备回复期间显示正在输入状态 |

环境变量：`WECHAT_BRIDGE_DIR`、`WECHAT_PLUGIN_DIR`、`WECHAT_WEBHOOK_SECRET_FILE`。

## 安全

- `.webhook_secret`、`config.json`、`state/`、`inbound/` 和 `*.log` 已加入 git 忽略列表。密钥文件权限请保持为 600。
- 登录凭证由官方插件保存在 `~/.openclaw/openclaw-weixin/` 下，切勿公开该目录。
- 官方插件通过 npm 安装，本仓库不包含其代码。
- 接收端应校验 Webhook 签名，并拒绝时间戳过旧的请求。

## 许可证

[MIT](LICENSE)
