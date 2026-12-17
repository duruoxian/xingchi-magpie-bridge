// 把 Magpie 的 xingchi 供应商从「直连」切到「本地桥」，带自检和自动回滚。
// 必须在独立进程里跑：切换过程中网关可能短暂不可用，跑在网关上的会话会断。
//
// 用法：
//   node switch-to-bridge.mjs          切到桥（失败自动切回直连）
//   node switch-to-bridge.mjs --direct 切回直连
//   node switch-to-bridge.mjs --status 只看看现在指向哪
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAGPIE = process.env.MAGPIE_EXE ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "magpie", "magpie.exe");
const PLUGIN = HERE;
const configPath = path.join(HERE, "config.json");
const conf = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, "utf-8")) : {};
const PORT = process.env.XINGCHI_BRIDGE_PORT || conf.port || 18445;
const BRIDGE = `http://127.0.0.1:${PORT}`;
const DIRECT_BASE = (process.env.XINGCHI_UPSTREAM || conf.upstream || "https://api.xingchiapi.com").replace(/\/+$/, "");
const DIRECT = (process.env.XINGCHI_DIRECT || `${DIRECT_BASE}/v1`).replace(/\/+$/, "");
const GATEWAY = process.env.XINGCHI_GATEWAY || "http://127.0.0.1:3425";
const MODEL_ALIAS = process.env.XINGCHI_MODEL || conf.modelAlias || "gpt-6.3-astra";
const UA = process.env.XINGCHI_UA || conf.ua || "ZCode/1.0";
const LOG = path.join(HERE, "switch.log");

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG, line + "\n", "utf-8");
  } catch {}
}

function magpie(args, timeout = 60000) {
  return execFileSync(MAGPIE, args, { encoding: "utf-8", timeout, windowsHide: true });
}

async function up(url, ms = 2000) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return r.ok;
  } catch {
    return false;
  }
}

async function ensureBridge() {
  if (await up(`${BRIDGE}/`)) {
    log("桥已在运行");
    return true;
  }
  log("桥没在跑，尝试打开插件");
  try {
    magpie(["plugin", "on", PLUGIN]);
  } catch (e) {
    log(`plugin on 失败：${String(e.message || e).slice(0, 200)}`);
  }
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await up(`${BRIDGE}/`)) {
      log("桥已就绪");
      return true;
    }
  }
  // 插件起不来就直接拉一个脱离进程的桥
  log("插件没拉起桥，直接后台启动");
  let out = "ignore";
  try {
    out = fs.openSync(path.join(HERE, "bridge.log"), "a");
  } catch {}
  const child = spawn(process.execPath, [path.join(HERE, "bridge.mjs")], {
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true,
  });
  if (typeof out === "number") {
    try { fs.closeSync(out); } catch {}
  }
  child.unref();
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await up(`${BRIDGE}/`)) {
      log("桥已就绪（独立进程）");
      return true;
    }
  }
  return false;
}

async function gatewayWorks() {
  try {
    const r = await fetch(`${GATEWAY}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: `xingchi/${MODEL_ALIAS}`,
        messages: [{ role: "user", content: "只回答两个字：通了" }],
        max_tokens: 20,
      }),
      signal: AbortSignal.timeout(120000),
    });
    const text = await r.text();
    if (!r.ok) {
      log(`网关测试失败 HTTP ${r.status}: ${text.slice(0, 200)}`);
      return false;
    }
    log(`网关测试通过: ${text.slice(0, 120)}`);
    return true;
  } catch (e) {
    log(`网关测试异常: ${String(e.message || e).slice(0, 200)}`);
    return false;
  }
}

function setProvider(url) {
  // provider set 会清掉 headers，每次都把 UA 补回去（走桥时无害，回滚到直连时必需）
  magpie(["provider", "set", "xingchi", `url=${url}`, `responses=${url}`, `header.User-Agent=${UA}`]);
  magpie(["model", "api", `xingchi/${MODEL_ALIAS}`, "responses"]);
  log(`provider set -> ${url}（UA 已补，优先 Responses）`);
}

const mode = process.argv[2] || "";

if (mode === "--status") {
  try {
    const out = magpie(["provider", "show", "xingchi"]);
    console.log(out);
  } catch (e) {
    console.log("读取失败:", String(e.message || e).slice(0, 300));
  }
  process.exit(0);
}

if (mode === "--direct") {
  setProvider(DIRECT);
  log("已切回直连");
  process.exit(0);
}

const ok = await ensureBridge();
if (!ok) {
  log("桥起不来，保持直连，什么都没改");
  process.exit(1);
}

setProvider(`${BRIDGE}/v1`);
const works = await gatewayWorks();
if (works) {
  log("切换完成：xingchi 现在走本地桥");
  process.exit(0);
}

log("桥不通，回滚到直连");
setProvider(DIRECT);
const back = await gatewayWorks();
log(back ? "已回滚，直连正常" : "回滚后直连也不通，需要人工检查");
process.exit(back ? 2 : 3);
