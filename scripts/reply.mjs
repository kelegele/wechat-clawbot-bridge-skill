#!/usr/bin/env node
// Send a reply back to WeChat.
//   node reply.mjs --to <from> --stdin <<'EOF' ... EOF     (preferred for multiline Markdown)
//   node reply.mjs --to <from> --text-file /path/reply.md
//   node reply.mjs --to <from> --text "short reply"
//   node reply.mjs --to <from> --media /path/pic.png [--media /path/doc.pdf ...]
//   node reply.mjs --typing            show the typing indicator
//   node reply.mjs --cancel-typing     hide the typing indicator
// Options: --account <id>, --raw (skip Tencent's Markdown filter)
// --to defaults to the last WeChat user who messaged the bridge.
// Applies newline normalization and Tencent's official StreamingMarkdownFilter, records
// outbound messages in the quote cache, and cancels the typing indicator after sending.
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, plugin, readJson, writeJson, log, ensureDirs, recordQuoteCache } from "./lib.mjs";

const TYPING = 1;  // TypingStatus.TYPING
const CANCEL = 2;  // TypingStatus.CANCEL

const args = process.argv.slice(2);
const opt = { media: [], stdin: false, raw: false, typing: false, cancelTyping: false };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--text" || a === "-m") opt.text = args[++i];
  else if (a === "--text-file") opt.text = fs.readFileSync(args[++i], "utf8");
  else if (a === "--stdin") opt.stdin = true;
  else if (a === "--raw") opt.raw = true;
  else if (a === "--to" || a === "-t") opt.to = args[++i];
  else if (a === "--media") opt.media.push(args[++i]);
  else if (a === "--account") opt.account = args[++i];
  else if (a === "--typing") opt.typing = true;
  else if (a === "--cancel-typing") opt.cancelTyping = true;
  else if (a === "--help" || a === "-h") {
    console.log("Usage: node reply.mjs [--to <from>] (--stdin | --text-file <file> | --text <text>) [--media <file> ...] [--raw] [--account <id>]\n       node reply.mjs [--to <from>] --typing | --cancel-typing");
    process.exit(0);
  } else if (!opt.text) opt.text = a;
}
ensureDirs();
const typingOnly = (opt.typing || opt.cancelTyping) && !opt.text && !opt.stdin && opt.media.length === 0;
if (!typingOnly && (opt.stdin || (!opt.text && opt.media.length === 0 && !process.stdin.isTTY))) {
  opt.text = fs.readFileSync(0, "utf8");
}
if (!typingOnly && !opt.text && opt.media.length === 0) {
  console.error("nothing to send: pass --stdin, --text-file, --text and/or --media");
  process.exit(1);
}

const accounts = await plugin("auth/accounts.js");
const inbound = await plugin("messaging/inbound.js");
const { getConfig, sendTyping } = await plugin("api/api.js");
const { sendMessageWeixin, StreamingMarkdownFilter } = await plugin("messaging/send.js");
const { sendWeixinMediaFile } = await plugin("messaging/send-media.js");

const last = readJson(path.join(STATE_DIR, "last-peer.json"), {});
const to = opt.to || last.from;
if (!to) { console.error("no recipient: pass --to"); process.exit(1); }
const ids = accounts.listIndexedWeixinAccountIds();
const accountId = opt.account || (last.from === to && last.accountId) || ids[ids.length - 1];
if (!accountId) { console.error("no logged-in WeChat account"); process.exit(1); }
const acct = accounts.loadWeixinAccount(accountId);
if (!acct?.token) { console.error("account not logged in"); process.exit(1); }
const baseUrl = acct.baseUrl?.trim() || accounts.DEFAULT_BASE_URL;
inbound.restoreContextTokens(accountId);
const contextToken = inbound.getContextToken(accountId, to);
if (!contextToken) log("warning: no context token for", to, "- sending without context");
const opts = { baseUrl, token: acct.token, contextToken, accountId };

const TICKETS_PATH = path.join(STATE_DIR, "typing-tickets.json");
const ACTIVE_PATH = path.join(STATE_DIR, "typing-active.json");

async function typingTicket() {
  const tickets = readJson(TICKETS_PATH, {});
  let ticket = tickets[to]?.ticket;
  if (!ticket) {
    try {
      const resp = await getConfig({ baseUrl, token: acct.token, ilinkUserId: to, contextToken });
      if (resp?.typing_ticket) {
        ticket = resp.typing_ticket;
        tickets[to] = { ticket, fetchedAt: Date.now(), accountId };
        writeJson(TICKETS_PATH, tickets);
      }
    } catch (e) { log("getConfig typing_ticket failed:", String(e)); }
  }
  return ticket;
}

async function setTyping(status) {
  const ticket = await typingTicket();
  if (!ticket) return false;
  await sendTyping({ baseUrl, token: acct.token, body: { ilink_user_id: to, typing_ticket: ticket, status } });
  return true;
}

if (typingOnly) {
  try {
    const ok = await setTyping(opt.cancelTyping ? CANCEL : TYPING);
    if (opt.cancelTyping) {
      const active = readJson(ACTIVE_PATH, {});
      if (active[to]) { delete active[to]; writeJson(ACTIVE_PATH, active); }
    }
    console.log(JSON.stringify({ ok, to, typing: opt.cancelTyping ? "cancel" : "typing" }));
    process.exit(ok ? 0 : 1);
  } catch (e) {
    console.error("typing error:", String(e));
    process.exit(1);
  }
}

function normalizeText(input) {
  let s = String(input).replace(/\r\n/g, "\n");
  // A single-line --text argument may contain literal backslash-n sequences; turn them into real newlines.
  if (!opt.stdin && !s.includes("\n") && s.includes("\\n")) {
    s = s.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
  }
  if (!opt.raw && StreamingMarkdownFilter) {
    const filter = new StreamingMarkdownFilter();
    s = filter.feed(s) + filter.flush();
  }
  return s.trim();
}

const results = [];
if (opt.text) {
  const formatted = normalizeText(opt.text);
  const chunks = [];
  let s = formatted;
  while (s.length > 1800) {
    let cut = s.lastIndexOf("\n", 1800);
    if (cut < 600) cut = 1800;
    chunks.push(s.slice(0, cut));
    s = s.slice(cut).replace(/^\n/, "");
  }
  if (s.length) chunks.push(s);
  for (const c of chunks) {
    const r = await sendMessageWeixin({ to, text: c, opts });
    results.push(r);
    if (r?.serverMessageId) recordQuoteCache(r.serverMessageId, { direction: "outbound", to, text: c, media: [] });
  }
}
for (const f of opt.media) {
  const p = path.resolve(f);
  if (!fs.existsSync(p)) throw new Error("media not found: " + p);
  const r = await sendWeixinMediaFile({ filePath: p, to, text: "", opts, cdnBaseUrl: accounts.CDN_BASE_URL });
  results.push(r);
  if (r?.serverMessageId) recordQuoteCache(r.serverMessageId, { direction: "outbound", to, text: "", media: [{ path: p, fileName: path.basename(p) }] });
}

// Stop the typing indicator now that the reply has been sent.
try {
  const active = readJson(ACTIVE_PATH, {});
  if (active[to]) { delete active[to]; writeJson(ACTIVE_PATH, active); }
  const ticket = readJson(TICKETS_PATH, {})[to]?.ticket;
  if (ticket) {
    await sendTyping({ baseUrl, token: acct.token, body: { ilink_user_id: to, typing_ticket: ticket, status: CANCEL } });
  }
} catch (e) {
  log("cancel typing error:", String(e));
}

console.log(JSON.stringify({ ok: true, to, accountId, sent: results.length }));
