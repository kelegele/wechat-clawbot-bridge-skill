#!/usr/bin/env node
// Generate a WeChat ClawBot login QR, render it to a PNG, and wait for the user to scan it.
// Usage: node login.mjs            (runs in foreground; start-login.sh runs it in the background)
// Outputs: <bridge dir>/state/login-qr.png, state/login-url.txt, state/login-status.json
// The saved account credentials are written by the official plugin under ~/.openclaw/openclaw-weixin/.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { BRIDGE_DIR, STATE_DIR, plugin, ensureDirs, log, writeJson, loadNormalizeAccountId } from "./lib.mjs";

ensureDirs();
const STATUS = path.join(STATE_DIR, "login-status.json");
const PNG = path.join(STATE_DIR, "login-qr.png");
const URLTXT = path.join(STATE_DIR, "login-url.txt");
const setStatus = (s) => writeJson(STATUS, { ...s, updatedAt: new Date().toISOString() });

async function loadQrCode() {
  try { return (await import("qrcode")).default; } catch {}
  for (const base of [BRIDGE_DIR, path.dirname(BRIDGE_DIR), process.cwd()]) {
    try {
      const req = createRequire(path.join(base, "package.json"));
      return req("qrcode");
    } catch {}
  }
  throw new Error("The 'qrcode' package is missing. Run: npm install qrcode (in " + BRIDGE_DIR + ")");
}

try {
  const QRCode = await loadQrCode();
  const { startWeixinLoginWithQr, waitForWeixinLogin, DEFAULT_ILINK_BOT_TYPE } = await plugin("auth/login-qr.js");
  const accounts = await plugin("auth/accounts.js");
  const { clearContextTokensForAccount } = await plugin("messaging/inbound.js");
  const normalizeAccountId = await loadNormalizeAccountId();

  const start = await startWeixinLoginWithQr({
    apiBaseUrl: accounts.DEFAULT_BASE_URL,
    botType: DEFAULT_ILINK_BOT_TYPE,
    force: true,
  });
  if (!start.qrcodeUrl) {
    setStatus({ state: "error", message: start.message });
    log("QR fetch failed:", start.message);
    process.exit(1);
  }
  await QRCode.toFile(PNG, start.qrcodeUrl, { width: 512, margin: 2 });
  fs.writeFileSync(URLTXT, start.qrcodeUrl + "\n", { mode: 0o600 });
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  setStatus({ state: "waiting_scan", png: PNG, url: start.qrcodeUrl, expiresAt });
  log("QR ready:", PNG, "expires", expiresAt);

  const result = await waitForWeixinLogin({
    sessionKey: start.sessionKey,
    apiBaseUrl: accounts.DEFAULT_BASE_URL,
    timeoutMs: 5 * 60_000,
    botType: DEFAULT_ILINK_BOT_TYPE,
  });

  if (result.connected && result.botToken && result.accountId) {
    const id = normalizeAccountId(result.accountId);
    accounts.saveWeixinAccount(id, { token: result.botToken, baseUrl: result.baseUrl, userId: result.userId });
    accounts.registerWeixinAccountId(id);
    if (result.userId) accounts.clearStaleAccountsForUserId(id, result.userId, clearContextTokensForAccount);
    setStatus({ state: "connected", accountId: id, ownerUserId: result.userId ?? null });
    log("Login confirmed. accountId=", id);
    process.exit(0);
  } else if (result.alreadyConnected) {
    setStatus({ state: "already_connected", message: result.message });
    log("Already connected:", result.message);
    process.exit(0);
  } else {
    setStatus({ state: "failed", message: result.message });
    log("Login not completed:", result.message);
    process.exit(2);
  }
} catch (e) {
  setStatus({ state: "error", message: String(e?.message || e) });
  log("login error:", String(e?.stack || e));
  process.exit(1);
}
