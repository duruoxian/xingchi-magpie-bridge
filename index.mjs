// Magpie 插件：随宿主启停桥 + 每天自动签到
// 供应商 xingchi 仍是 Magpie 原生自定义供应商，指向本桥（或直连）。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkin, loadPanel, savePanel, beijingDay } from "./checkin.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.join(HERE, "config.json");
let conf = {};
try {
  conf = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf-8")) : {};
} catch {}
const PORT = process.env.XINGCHI_BRIDGE_PORT || String(conf.port || "18445");
const API_KEY = process.env.XINGCHI_API_KEY || conf.apiKey;
const CHECKIN = { enabled: true, windowStart: 8, windowEnd: 23, ...(conf.checkin || {}) };

let child = null;
let bridgeTimer = null;
let checkinTimer = null;
let checking = false;

async function probe() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

function launch() {
  if (child && child.exitCode === null) return;
  // 把桥的 stdout/stderr 接进 bridge.log，别再用 "ignore" 把日志丢掉
  let out = "ignore";
  try {
    out = fs.openSync(path.join(HERE, "bridge.log"), "a");
  } catch {}
  const spawned = spawn(process.execPath, [path.join(HERE, "bridge.mjs")], {
    env: { ...process.env, XINGCHI_BRIDGE_PORT: PORT, XINGCHI_API_KEY: API_KEY },
    stdio: ["ignore", out, out],
    windowsHide: true,
  });
  child = spawned;
  if (typeof out === "number") {
    try {
      fs.closeSync(out);
    } catch {}
  }
  spawned.on("error", (err) => {
    console.log(`[bridge] 启动失败: ${err?.message || err}`);
    if (child === spawned) child = null;
  });
  spawned.on("exit", () => {
    if (child === spawned) child = null;
  });
  spawned.unref();
}

async function watchBridge() {
  if (!(await probe())) launch();
}

function beijingHour() {
  const h = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hour: "2-digit", hour12: false }).format(new Date());
  return Number(h);
}

// 一天只跑一次；不在窗口内就等下一轮。服务端 claimed_today 是最终闸门，
// 所以即使重复调用也不会重复领取。
async function maybeCheckin() {
  if (!CHECKIN.enabled || checking) return;
  const p = loadPanel();
  if (!p?.accessToken) return; // 没登录就静默跳过，不刷日志

  const day = beijingDay();
  if (p.lastRun?.day === day && (p.lastRun.outcome === "claimed" || p.lastRun.outcome === "done")) return;

  const hour = beijingHour();
  if (hour < CHECKIN.windowStart || hour >= CHECKIN.windowEnd) return;

  checking = true;
  try {
    const r = await checkin(p);
    const cur = loadPanel() || p;
    cur.lastRun = { at: new Date().toISOString(), day, outcome: r.outcome, message: r.message };
    savePanel(cur);
    console.log(`[checkin] ${day} ${r.outcome}: ${r.message || ""}`);
  } catch (e) {
    console.log(`[checkin] 失败: ${e?.message || e}`);
  } finally {
    checking = false;
  }
}

export default async function xingchiBridge() {
  if (!(await probe())) launch();
  if (!bridgeTimer) {
    bridgeTimer = setInterval(watchBridge, 5000);
    bridgeTimer.unref?.();
  }
  if (!checkinTimer) {
    // 启动后 20~80 秒先试一次（加抖动），之后每 30 分钟看一次
    const first = 20_000 + Math.floor(Math.random() * 60_000);
    setTimeout(maybeCheckin, first).unref?.();
    checkinTimer = setInterval(maybeCheckin, 30 * 60 * 1000);
    checkinTimer.unref?.();
  }
  return {};
}

process.on("exit", () => {
  if (child && child.exitCode === null) {
    try {
      child.kill();
    } catch {}
  }
});
