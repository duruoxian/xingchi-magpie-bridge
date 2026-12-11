// 从浏览器里取星驰面板令牌（签到要用网页 JWT，sk- key 不行）。
//
// 面板登录被 Cloudflare Turnstile 守着，程序化提交过不去，所以起一个干净的
// 临时 Chrome/Edge 窗口，你手动登录一次，脚本用 CDP 读 localStorage 里的
// auth_token / refresh_token / auth_user，存进 xingchi-panel.json。
//
// 用法：
//   node login.mjs                         起浏览器，登录后自动保存
//   node login.mjs --token <jwt> [--refresh <rt>]   直接贴令牌（DevTools 里复制）
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { loadPanel, savePanel } from "./checkin.mjs";

const LOGIN_URL = "https://xingchiapi.com/";
const TARGET_PREFIX = "https://xingchiapi.com";

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function findBrowser() {
  if (process.env.XINGCHI_BROWSER && fs.existsSync(process.env.XINGCHI_BROWSER)) return process.env.XINGCHI_BROWSER;
  const pf = process.env.PROGRAMFILES || "C:\\Program Files";
  const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const list = [
    path.join(pf, "Google/Chrome/Application/chrome.exe"),
    path.join(pf86, "Google/Chrome/Application/chrome.exe"),
    path.join(local, "Google/Chrome/Application/chrome.exe"),
    path.join(pf, "Microsoft/Edge/Application/msedge.exe"),
    path.join(pf86, "Microsoft/Edge/Application/msedge.exe"),
  ];
  return list.find((p) => fs.existsSync(p)) || "";
}

async function cdpTarget(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    const list = await r.json();
    return list.find((t) => t?.type === "page" && String(t.url || "").startsWith(TARGET_PREFIX) && t.webSocketDebuggerUrl) || null;
  } catch {
    return null;
  }
}

function evaluate(wsUrl, expression, timeout = 4000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") {
      reject(new Error(`当前 Node ${process.version} 没有内置 WebSocket，请用 Node 22+`));
      return;
    }
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      reject(e);
      return;
    }
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("CDP 超时"));
    }, timeout);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    ws.onerror = () => { clearTimeout(timer); reject(new Error("CDP 连接失败")); };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.id !== 1) return;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (m.error) return reject(new Error(m.error.message || "CDP 求值失败"));
      if (m.result?.exceptionDetails) return reject(Object.assign(new Error(String(m.result.exceptionDetails.text || "CDP 求值异常")), { fatal: true }));
      resolve(m.result?.result?.value);
    };
  });
}

async function browserLogin() {
  const browser = findBrowser();
  if (!browser) throw new Error("没找到 Chrome/Edge，可用 --token 手动贴令牌");

  const port = await freePort();
  const root = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "magpie", "xingchi-browser");
  fs.mkdirSync(root, { recursive: true });
  const profile = fs.mkdtempSync(path.join(root, "login-"));

  const child = spawn(browser, [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-background-mode",
    "--new-window",
    LOGIN_URL,
  ], { stdio: "ignore" });

  const kill = () => {
    try {
      if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else child.kill("SIGKILL");
    } catch {}
  };
  process.once("exit", kill);

  console.log("已打开浏览器窗口，请在里面登录 xingchiapi.com（有 Turnstile 人机验证，手动点一下）。");
  console.log("登录成功后不用关窗口，脚本会自己读到令牌并关掉它。");
  console.log("最多等 15 分钟，每 30 秒提示一次进度。");

  const started = Date.now();
  const deadline = started + 15 * 60 * 1000;
  let found = null;
  let lastTick = started;
  while (Date.now() < deadline) {
    const t = await cdpTarget(port);
    if (t) {
      try {
        const v = await evaluate(
          t.webSocketDebuggerUrl,
          '({a:localStorage.getItem("auth_token"),r:localStorage.getItem("refresh_token"),u:localStorage.getItem("auth_user"),e:localStorage.getItem("token_expires_at")})'
        );
        if (v?.a) {
          found = v;
          break;
        }
      } catch {}
    }
    if (Date.now() - lastTick >= 30_000) {
      console.log(`等待登录… 已等 ${Math.round((Date.now() - started) / 1000)} 秒（页面: ${t ? t.url.slice(0, 60) : "未连接"}）`);
      lastTick = Date.now();
    }
    await new Promise((r) => setTimeout(r, 800));
  }

  kill();
  await new Promise((r) => setTimeout(r, 1200));
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}

  if (!found) throw new Error("15 分钟内没读到登录态，重跑一次 node login.mjs");

  let email = "";
  try { email = JSON.parse(found.u || "{}")?.email || ""; } catch {}
  return {
    base: "https://xingchiapi.com",
    accessToken: String(found.a).trim(),
    refreshToken: String(found.r || "").trim(),
    email,
    expiresAt: Number(found.e) || 0,
    savedAt: new Date().toISOString(),
  };
}

const argv = process.argv.slice(2);
const ti = argv.indexOf("--token");
if (ti >= 0) {
  const token = argv[ti + 1];
  const ri = argv.indexOf("--refresh");
  if (!token) {
    console.error("--token 后面要跟令牌");
    process.exit(2);
  }
  const prev = loadPanel() || {};
  savePanel({
    ...prev,
    base: "https://xingchiapi.com",
    accessToken: String(token).trim(),
    refreshToken: ri >= 0 ? String(argv[ri + 1] || "").trim() : prev.refreshToken || "",
    savedAt: new Date().toISOString(),
  });
  console.log("已保存到", path.join(process.env.APPDATA || "", "magpie", "xingchi-panel.json"));
} else {
  browserLogin()
    .then((p) => {
      savePanel(p);
      console.log(`已保存令牌${p.email ? `（${p.email}）` : ""}，现在可以跑 node checkin.mjs --status`);
    })
    .catch((e) => {
      console.error("登录失败:", e?.message || e);
      process.exit(1);
    });
}
