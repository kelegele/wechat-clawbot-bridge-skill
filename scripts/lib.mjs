// Shared helpers for the WeChat ClawBot (iLink) <-> agent webhook bridge.
// No paths are hardcoded: everything is resolved from this file's location,
// the current working directory, or environment variables.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

// Working directory that holds config.json, .webhook_secret, state/ and inbound/.
// Override with WECHAT_BRIDGE_DIR; defaults to the directory containing these scripts.
export const BRIDGE_DIR = path.resolve(process.env.WECHAT_BRIDGE_DIR || SCRIPT_DIR);
export const STATE_DIR = path.join(BRIDGE_DIR, "state");
export const INBOUND_DIR = path.join(BRIDGE_DIR, "inbound");
export const CONFIG_PATH = path.join(BRIDGE_DIR, "config.json");

const PLUGIN_PKG = path.join("@tencent-weixin", "openclaw-weixin");

function isPluginDist(dir) {
  return fs.existsSync(path.join(dir, "auth", "accounts.js")) && fs.existsSync(path.join(dir, "api", "api.js"));
}

// Accept the package root, its dist/ folder, or dist/src/.
function toDistSrc(p) {
  if (!p) return null;
  const abs = path.resolve(p);
  for (const c of [abs, path.join(abs, "src"), path.join(abs, "dist", "src"), path.join(abs, "dist")]) {
    if (isPluginDist(c)) return c;
  }
  return null;
}

function candidatePluginDirs() {
  const out = [];
  // 1. OpenClaw-managed npm plugin projects: ~/.openclaw/npm/projects/*/node_modules/@tencent-weixin/openclaw-weixin
  const projects = path.join(os.homedir(), ".openclaw", "npm", "projects");
  try {
    for (const name of fs.readdirSync(projects).sort()) {
      out.push(path.join(projects, name, "node_modules", PLUGIN_PKG));
    }
  } catch {}
  // 2. OpenClaw extensions directory (some installs)
  out.push(path.join(os.homedir(), ".openclaw", "extensions", "openclaw-weixin"));
  // 3. Local node_modules next to the scripts, in the working dir, or in the cwd
  for (const base of [SCRIPT_DIR, path.dirname(SCRIPT_DIR), BRIDGE_DIR, process.cwd()]) {
    out.push(path.join(base, "node_modules", PLUGIN_PKG));
  }
  return out;
}

let pluginDist = null;
export function resolvePluginDist() {
  if (pluginDist) return pluginDist;
  if (process.env.WECHAT_PLUGIN_DIR) {
    const hit = toDistSrc(process.env.WECHAT_PLUGIN_DIR);
    if (!hit) {
      throw new Error("WECHAT_PLUGIN_DIR does not point at @tencent-weixin/openclaw-weixin (looked for dist/src/auth/accounts.js): " + process.env.WECHAT_PLUGIN_DIR);
    }
    pluginDist = hit;
    return hit;
  }
  for (const c of candidatePluginDirs()) {
    const hit = toDistSrc(c);
    if (hit) { pluginDist = hit; return hit; }
  }
  throw new Error(
    "Could not find @tencent-weixin/openclaw-weixin. Install it (see SKILL.md) or set WECHAT_PLUGIN_DIR to the plugin package directory."
  );
}

export function pluginPackageRoot() {
  // dist/src -> package root
  return path.resolve(resolvePluginDist(), "..", "..");
}

export function plugin(mod) {
  return import(pathToFileURL(path.join(resolvePluginDist(), mod)).href);
}

// normalizeAccountId lives in the OpenClaw plugin SDK, which the plugin depends on.
// Resolve it from the plugin's own node_modules first, then fall back to a global install.
export async function loadNormalizeAccountId() {
  const rel = path.join("dist", "plugin-sdk", "account-id.js");
  const candidates = [
    path.join(pluginPackageRoot(), "node_modules", "openclaw", rel),
    path.join(pluginPackageRoot(), "..", "..", "..", "node_modules", "openclaw", rel),
    path.join(os.homedir(), ".local", "lib", "node_modules", "openclaw", rel),
    path.join("/usr/local/lib/node_modules", "openclaw", rel),
    path.join("/usr/lib/node_modules", "openclaw", rel),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      const m = await import(pathToFileURL(c).href);
      if (typeof m.normalizeAccountId === "function") return m.normalizeAccountId;
    }
  }
  // Fallback matching OpenClaw's rule for WeChat account ids: "xxxx@im.bot" -> "xxxx-im-bot".
  return (raw) => {
    const t = String(raw ?? "").trim();
    if (!t) return "default";
    return t.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
  };
}

export function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error("Missing " + CONFIG_PATH + ". Copy config.example.json to config.json and set webhookUrl.");
  }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  if (!cfg.webhookUrl || /your-agent-webhook-endpoint/.test(cfg.webhookUrl)) {
    throw new Error("config.json: set webhookUrl to your agent's webhook endpoint.");
  }
  return cfg;
}

export function secretPath(cfg = {}) {
  if (process.env.WECHAT_WEBHOOK_SECRET_FILE) return path.resolve(process.env.WECHAT_WEBHOOK_SECRET_FILE);
  if (cfg.secretFile) return path.isAbsolute(cfg.secretFile) ? cfg.secretFile : path.join(BRIDGE_DIR, cfg.secretFile);
  return path.join(BRIDGE_DIR, ".webhook_secret");
}

export function ensureDirs() {
  for (const d of [STATE_DIR, INBOUND_DIR]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
}

export function log(...args) {
  const line = new Date().toISOString() + " " + args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ");
  console.log(line);
}

export function writeJson(file, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode });
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

// Stripe-style signature: hex HMAC-SHA256 of "<t>.<rawBody>".
export function sign(secret, t, rawBody) {
  return crypto.createHmac("sha256", secret).update(t + "." + rawBody).digest("hex");
}

// Keep the most recent 200 inbound/outbound messages so ID-only quoted replies can be resolved.
export function recordQuoteCache(msgId, entry) {
  if (!msgId) return;
  const cachePath = path.join(STATE_DIR, "quote-cache.json");
  const cache = readJson(cachePath, {});
  cache[String(msgId)] = { ...entry, savedAt: Date.now() };
  const keys = Object.keys(cache);
  if (keys.length > 200) {
    keys.sort((a, b) => (cache[a].savedAt || 0) - (cache[b].savedAt || 0));
    for (const k of keys.slice(0, keys.length - 200)) delete cache[k];
  }
  writeJson(cachePath, cache);
}
