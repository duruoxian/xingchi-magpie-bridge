// 星驰面板每日签到（独立于 Magpie，可被插件调用，也可被计划任务直接跑）
//
// 面板接口（https://xingchiapi.com/api/v1）：
//   GET  /user/checkin   -> { enabled, claimed_today, amount, total_count, total_amount, next_claim_at }
//   POST /user/checkin   -> { status: {...}, amount }   重复领：reason=CHECKIN_ALREADY_CLAIMED
//   POST /auth/refresh   { refresh_token } -> { access_token, refresh_token, expires_in }
//
// 鉴权用网页登录的 JWT，不是 sk- key（用 key 会回 INVALID_TOKEN）。
// 面板登录有 Cloudflare Turnstile，程序化登录走不通，令牌由 login.mjs 从浏览器里取。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PANEL_BASE = process.env.XINGCHI_PANEL || "https://xingchiapi.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function panelPath() {
  if (process.env.XINGCHI_PANEL_FILE) return process.env.XINGCHI_PANEL_FILE;
  const dir = process.platform === "win32"
    ? path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "magpie")
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "magpie");
  return path.join(dir, "xingchi-panel.json");
}

export function loadPanel() {
  try {
    return JSON.parse(fs.readFileSync(panelPath(), "utf-8"));
  } catch {
    return null;
  }
}

export function savePanel(p) {
  const file = panelPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 唯一临时文件名，避免插件和计划任务并发 savePanel 时互相覆盖/改名失败
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2), "utf-8");
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

async function panelRequest(p, pth, { method = "GET", token, body, timeout = 15000 } = {}) {
  const headers = { accept: "application/json", "user-agent": UA };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${(p.base || PANEL_BASE).replace(/\/+$/, "")}/api/v1${pth}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const data = parsed && typeof parsed === "object" && "data" in parsed ? parsed.data : parsed;
  return {
    status: res.status,
    ok: res.ok && (parsed?.code === undefined || parsed?.code === 0),
    code: parsed?.code,
    reason: parsed?.reason,
    message: parsed?.message,
    data,
  };
}

async function refreshSession(p) {
  if (!p?.refreshToken) return false;
  const r = await panelRequest(p, "/auth/refresh", {
    method: "POST",
    body: { refresh_token: p.refreshToken },
  });
  const d = r.data || {};
  if (!r.ok || !d.access_token) return false;
  p.accessToken = d.access_token;
  p.refreshToken = d.refresh_token || p.refreshToken;
  p.expiresAt = d.expires_in ? Date.now() + d.expires_in * 1000 : 0;
  p.refreshedAt = new Date().toISOString();
  savePanel(p);
  return true;
}

async function requestWithRefresh(p, pth, options = {}) {
  let result = await panelRequest(p, pth, { ...options, token: p.accessToken });
  if (result.status === 401 && (await refreshSession(p))) {
    result = await panelRequest(p, pth, { ...options, token: p.accessToken });
  }
  return result;
}

/** 读签到状态；令牌过期会自动刷新一次。 */
export async function status(p = loadPanel()) {
  if (!p?.accessToken) return { outcome: "no-token", message: "没有面板令牌，先跑 node login.mjs" };
  const r = await requestWithRefresh(p, "/user/checkin");
  if (r.status === 401) return { outcome: "no-token", message: "面板会话已过期，刷新失败，需要重新登录" };
  if (!r.ok) return { outcome: "error", message: r.message || `HTTP ${r.status}` };
  return { outcome: "ok", state: r.data || {} };
}

/** 签到一次。已签过就只回报状态，不会重复 POST。 */
export async function checkin(p = loadPanel()) {
  const s = await status(p);
  if (s.outcome !== "ok") return s;

  const st = s.state;
  if (st.enabled === false) return { outcome: "inactive", message: "站点当前没开签到活动", state: st };
  if (st.claimed_today === true) {
    return { outcome: "done", message: `今天已签到（累计 ${st.total_count ?? "?"} 次）`, state: st };
  }

  const r = await requestWithRefresh(p, "/user/checkin", { method: "POST" });
  if (r.ok) {
    const amount = r.data?.amount ?? st.amount;
    return { outcome: "claimed", message: `签到成功，获得 ${amount ?? 0} 额度`, amount, state: r.data?.status ?? st };
  }
  if (r.reason === "CHECKIN_ALREADY_CLAIMED") {
    return { outcome: "done", message: "今天已经签过到了", state: st };
  }
  return { outcome: "error", message: r.message || `HTTP ${r.status}`, state: st };
}

/** 北京时间今天（YYYY-MM-DD），用于日志和节流。 */
export function beijingDay(d = new Date()) {
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
}

let isMain = false;
try {
  if (process.argv[1]) isMain = import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
} catch {}
if (isMain || process.argv[1]?.endsWith("checkin.mjs")) {
  const arg = process.argv[2] || "--once";
  // --jitter [秒]：计划任务用，随机等 0~N 秒再打，别每天同一秒请求
  const ji = process.argv.indexOf("--jitter");
  const jitter = ji >= 0 ? Number(process.argv[ji + 1]) || 1800 : 0;

  const p = loadPanel();
  if (!p) {
    console.log("没有面板令牌。先运行：node login.mjs");
    process.exitCode = 2;
  } else {
    const delay = jitter ? Math.floor(Math.random() * jitter * 1000) : 0;
    if (delay) {
      console.log(`抖动等待 ${Math.round(delay / 1000)} 秒…`);
      await new Promise((r) => setTimeout(r, delay));
    }
    const run = arg === "--status" ? status(p) : checkin(p);
    try {
      const r = await run;
      const line = `[${new Date().toISOString()}] ${beijingDay()} ${r.outcome}: ${r.message || ""}`;
      console.log(line);
      if (r.state) console.log(JSON.stringify(r.state, null, 2));
      if (arg !== "--status") {
        p.lastRun = { at: new Date().toISOString(), day: beijingDay(), outcome: r.outcome, message: r.message };
        savePanel(p);
      }
      process.exitCode = r.outcome === "error" || r.outcome === "no-token" ? 1 : 0;
    } catch (e) {
      console.error("签到异常:", e?.message || e);
      process.exitCode = 1;
    }
  }
}
