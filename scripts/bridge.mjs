#!/usr/bin/env node
// Long-polls WeChat (iLink getUpdates) with the credentials saved by login.mjs and
// forwards each inbound message to an agent webhook, HMAC-signed.
// Features: native WeChat "typing" indicator, inbound media download (image/voice/file/video),
// inbound quoted replies (ref_msg + local quote cache).
// Does NOT run the OpenClaw gateway/agent, so OpenClaw never answers on its own.
import fs from "node:fs";
import path from "node:path";
import {
  BRIDGE_DIR, STATE_DIR, INBOUND_DIR, plugin, ensureDirs, log, loadConfig, secretPath,
  writeJson, readJson, sign, recordQuoteCache,
} from "./lib.mjs";

ensureDirs();
const PID = path.join(STATE_DIR, "bridge.pid");
if (fs.existsSync(PID)) {
  const old = Number(fs.readFileSync(PID, "utf8").trim());
  try { process.kill(old, 0); log("bridge already running pid", old); process.exit(0); } catch {}
}
fs.writeFileSync(PID, String(process.pid));
const cleanup = () => { try { if (fs.readFileSync(PID, "utf8").trim() === String(process.pid)) fs.unlinkSync(PID); } catch {} };
process.on("exit", cleanup);
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

const cfg = loadConfig();
const SECRET_PATH = secretPath(cfg);
const accounts = await plugin("auth/accounts.js");
const { getUpdates, getConfig, sendTyping } = await plugin("api/api.js");
const sync = await plugin("storage/sync-buf.js");
const inbound = await plugin("messaging/inbound.js");
const { downloadMediaFromItem } = await plugin("media/media-download.js");

const TYPING = 1; // TypingStatus.TYPING
const ITEM = { 1: "text", 2: "image", 3: "voice", 4: "file", 5: "video" };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const TICKETS_PATH = path.join(STATE_DIR, "typing-tickets.json");
const TYPING_ACTIVE_PATH = path.join(STATE_DIR, "typing-active.json");
const QUOTE_CACHE_PATH = path.join(STATE_DIR, "quote-cache.json");
const REPLY_SCRIPT = path.join(BRIDGE_DIR, "reply.mjs");
const typingTimers = new Map();

function pickAccount() {
  const ids = accounts.listIndexedWeixinAccountIds();
  return ids.length ? ids[ids.length - 1] : null;
}

async function startTypingIndicator(accountId, acct, from, contextToken) {
  if (cfg.typingIndicator === false) return;
  if (!from || !acct?.token) return;
  const baseUrl = acct.baseUrl?.trim() || accounts.DEFAULT_BASE_URL;
  const tickets = readJson(TICKETS_PATH, {});
  let ticket = tickets[from]?.ticket || "";
  const ageMs = Date.now() - (tickets[from]?.fetchedAt || 0);
  if (!ticket || ageMs > 12 * 3600 * 1000) {
    try {
      const resp = await getConfig({ baseUrl, token: acct.token, ilinkUserId: from, contextToken });
      if (resp?.typing_ticket) {
        ticket = resp.typing_ticket;
        tickets[from] = { ticket, fetchedAt: Date.now(), accountId };
        writeJson(TICKETS_PATH, tickets);
      }
    } catch (e) {
      log("getConfig typing_ticket failed:", String(e));
    }
  }
  if (!ticket) return;

  const tokenId = String(Date.now());
  const active = readJson(TYPING_ACTIVE_PATH, {});
  active[from] = { tokenId, startedAt: Date.now() };
  writeJson(TYPING_ACTIVE_PATH, active);

  const pulse = async () => {
    try {
      await sendTyping({
        baseUrl,
        token: acct.token,
        body: { ilink_user_id: from, typing_ticket: ticket, status: TYPING },
      });
    } catch (e) {
      log("sendTyping error:", String(e));
    }
  };

  if (typingTimers.has(from)) clearInterval(typingTimers.get(from));
  await pulse();
  const startedAt = Date.now();
  const timer = setInterval(async () => {
    const cur = readJson(TYPING_ACTIVE_PATH, {});
    if (!cur[from] || cur[from].tokenId !== tokenId || Date.now() - startedAt > 90_000) {
      clearInterval(timer);
      if (typingTimers.get(from) === timer) typingTimers.delete(from);
      return;
    }
    await pulse();
  }, 5000);
  timer.unref?.();
  typingTimers.set(from, timer);
}

async function saveMedia(buf, contentType, subdir, maxBytes, fileName) {
  if (maxBytes && buf.length > maxBytes) throw new Error("media too large");
  const ext = fileName ? path.extname(fileName) : ({ "image/jpeg": ".jpg", "image/png": ".png", "audio/wav": ".wav", "audio/silk": ".silk", "video/mp4": ".mp4" }[contentType] || "");
  const base = fileName ? path.basename(fileName).replace(/[^\w.\-\u4e00-\u9fff]/g, "_") : Date.now() + "-" + Math.random().toString(36).slice(2, 8) + ext;
  const p = path.join(INBOUND_DIR, (fileName ? Date.now() + "-" : "") + base);
  fs.writeFileSync(p, buf, { mode: 0o600 });
  return { path: p };
}

async function downloadItemMedia(item, label) {
  const kind = ITEM[item.type] || ("type" + item.type);
  try {
    const r = await downloadMediaFromItem(item, {
      cdnBaseUrl: accounts.CDN_BASE_URL,
      saveMedia,
      mediaSubdir: "inbound",
      log: (m) => log(m),
      errLog: (m) => log(m),
      label,
    });
    const p = r.decryptedPicPath || r.decryptedVoicePath || r.decryptedFilePath || r.decryptedVideoPath;
    return { kind, path: p || null, fileName: item.file_item?.file_name || null };
  } catch (e) {
    return { kind, path: null, fileName: item.file_item?.file_name || null, error: String(e) };
  }
}

async function extractQuote(msg) {
  const refItem = (msg.item_list || []).find((it) => it.ref_msg);
  if (!refItem?.ref_msg) return null;
  const ref = refItem.ref_msg;
  const refId = ref.svr_id?.trim() || ref.message_item?.msg_id?.trim() || null;
  const parts = [];
  if (ref.title?.trim()) parts.push(ref.title.trim());

  let quotedMedia = null;
  const mi = ref.message_item;
  if (mi) {
    if (mi.type === 1 && mi.text_item?.text) parts.push(mi.text_item.text);
    else if (mi.type === 3 && mi.voice_item?.text) parts.push(mi.voice_item.text);
    if ([2, 3, 4, 5].includes(mi.type)) quotedMedia = await downloadItemMedia(mi, "bridge-quote");
  }

  let body = parts.join(" | ").trim();
  if (!body && refId) {
    const cache = readJson(QUOTE_CACHE_PATH, {});
    const cached = cache[String(refId)];
    if (cached) {
      body = cached.text || "";
      if (!quotedMedia && cached.media?.length) quotedMedia = cached.media[0];
    }
  }

  return {
    id: refId,
    title: ref.title?.trim() || null,
    text: body || null,
    media: quotedMedia,
    partialText: ref.partial_text || null,
  };
}

async function postWebhook(payload) {
  const secret = fs.readFileSync(SECRET_PATH, "utf8").trim();
  const raw = JSON.stringify(payload);
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const t = Math.floor(Date.now() / 1000);
      const res = await fetch(cfg.webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [cfg.signatureHeader || "X-WeChat-Signature"]: "t=" + t + ",v1=" + sign(secret, t, raw),
        },
        body: raw,
      });
      const txt = (await res.text()).slice(0, 300);
      log("webhook POST status", res.status, "attempt", attempt, txt);
      if (res.ok) return true;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return false;
    } catch (e) {
      log("webhook POST error attempt", attempt, String(e));
    }
    await sleep(1500 * attempt);
  }
  return false;
}

async function handleMessage(accountId, acct, msg) {
  if (msg.message_type === 2) return; // bot's own messages
  const from = msg.from_user_id || "";
  if (cfg.ownerOnly !== false) {
    const owner = acct?.userId;
    if (owner && from && from !== owner) { log("ignoring message from non-owner", from); return; }
  }
  if (msg.context_token && from) inbound.setContextToken(accountId, from, msg.context_token);

  // Immediately show the "typing" indicator in WeChat while the agent prepares a reply.
  startTypingIndicator(accountId, acct, from, msg.context_token).catch((e) => log("typing init err", String(e)));

  const texts = [];
  const media = [];
  const types = [];
  for (const item of msg.item_list || []) {
    const kind = ITEM[item.type] || ("type" + item.type);
    types.push(kind);
    if (item.type === 1 && item.text_item?.text) texts.push(item.text_item.text);
    else if (item.type === 3 && item.voice_item?.text) texts.push(item.voice_item.text);
    if ([2, 3, 4, 5].includes(item.type)) media.push(await downloadItemMedia(item, "bridge"));
  }

  const quote = await extractQuote(msg);
  const fullText = texts.join("\n");
  recordQuoteCache(msg.message_id, { direction: "inbound", from, text: fullText, media });

  const peers = readJson(path.join(STATE_DIR, "peers.json"), {});
  peers[from] = { accountId, lastMessageId: msg.message_id ?? null, lastInboundAt: new Date().toISOString() };
  writeJson(path.join(STATE_DIR, "peers.json"), peers);
  writeJson(path.join(STATE_DIR, "last-peer.json"), { from, accountId });

  const payload = {
    source: "wechat",
    channel: "openclaw-weixin",
    accountId,
    from,
    to: msg.to_user_id || null,
    messageId: msg.message_id ?? null,
    timestamp: msg.create_time_ms ?? Date.now(),
    types,
    text: fullText,
    media,
    ...(quote ? { quote } : {}),
    replyHint: "Reply with a heredoc: node " + REPLY_SCRIPT + " --to '" + from + "' --stdin <<'EOF'\n...\nEOF (add --media /path for an image, video or file)",
  };
  const ok = await postWebhook(payload);
  if (!ok) {
    fs.appendFileSync(path.join(STATE_DIR, "undelivered.jsonl"), JSON.stringify(payload) + "\n", { mode: 0o600 });
    log("webhook delivery failed; saved to undelivered.jsonl");
  }
}

log("bridge starting; dir =", BRIDGE_DIR);
let backoff = 2000;
while (true) {
  const accountId = pickAccount();
  if (!accountId) { log("no logged-in WeChat account yet; waiting"); await sleep(10000); continue; }
  const acct = accounts.loadWeixinAccount(accountId);
  if (!acct?.token) { log("account has no token; waiting"); await sleep(10000); continue; }
  const baseUrl = acct.baseUrl?.trim() || accounts.DEFAULT_BASE_URL;
  const bufPath = sync.getSyncBufFilePath(accountId);
  const buf = sync.loadGetUpdatesBuf(bufPath) ?? "";
  let resp;
  try {
    resp = await getUpdates({ baseUrl, token: acct.token, get_updates_buf: buf, timeoutMs: 40000 });
  } catch (e) {
    log("getUpdates error", String(e));
    await sleep(backoff); backoff = Math.min(backoff * 2, 60000); continue;
  }
  const bad = (resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0);
  if (bad) {
    log("getUpdates failed ret=", resp.ret, "errcode=", resp.errcode, "errmsg=", resp.errmsg ?? "");
    if (resp.ret === -14 || resp.errcode === -14) { log("session stale; re-login needed (node login.mjs)"); await sleep(10 * 60_000); }
    else { await sleep(backoff); backoff = Math.min(backoff * 2, 60000); }
    continue;
  }
  backoff = 2000;
  for (const m of resp.msgs || []) {
    try { await handleMessage(accountId, acct, m); } catch (e) { log("handle error", String(e)); }
  }
  if (typeof resp.get_updates_buf === "string" && resp.get_updates_buf !== buf) sync.saveGetUpdatesBuf(bufPath, resp.get_updates_buf);
}
