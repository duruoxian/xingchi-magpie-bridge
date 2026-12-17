// xingchi-magpie-bridge
// 星驰API公益站只接受真流式请求且只放行编程客户端 UA。
// 这个桥做四件事：
//   1) 把 Magpie 的非流式调用改写成 stream:true 再收齐（星驰非流式一律 400）
//   2) 协议转换：chat/completions <-> Responses
//   3) 百轮守护：会话快撞到 100 轮上限前折叠老历史（见 turn-guard.mjs）
//   4) 可选：洗掉输出里的零宽水印
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compactResponses, DEFAULTS as TG_DEFAULTS } from "./turn-guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let conf = {};
try {
  conf = JSON.parse(fs.readFileSync(path.join(HERE, "config.json"), "utf-8"));
} catch {}

const PORT = numberSetting(process.env.XINGCHI_BRIDGE_PORT || conf.port, 18445, { min: 0 });
const UPSTREAM = String(process.env.XINGCHI_UPSTREAM || conf.upstream || "https://api.xingchiapi.com").replace(/\/+$/, "");
const UA = process.env.XINGCHI_UA || conf.ua || "ZCode/1.0";
const FALLBACK_UA =
  conf.fallbackUa ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const API_KEY = process.env.XINGCHI_API_KEY || conf.apiKey || "";
const STRIP_WM = process.env.XINGCHI_STRIP_WM === "1" || conf.stripWatermark === true;
const TG = { ...TG_DEFAULTS, ...(conf.turnGuard || {}) };
if (process.env.XINGCHI_TG_OFF === "1") TG.enabled = false;
if (process.env.XINGCHI_TG_MAX) TG.maxTurns = Number(process.env.XINGCHI_TG_MAX) || TG.maxTurns;

// 星驰会不定期换模型/改模型列表：桥启动后和定时从上游 /v1/models 刷新当前可用模型，
// 也在每次代理 GET /v1/models 时同步；Magpie 勾选的新模型名会原样放行。
// config 里的 modelAlias / allowedModels 只在还没拿到上游列表时兜底。
const MODEL_ALIAS = process.env.XINGCHI_MODEL || conf.modelAlias || "gpt-6.3-astra";
function staticAllowedModels() {
  const env = process.env.XINGCHI_ALLOWED_MODELS;
  const list = env
    ? env.split(",").map((s) => s.trim()).filter(Boolean)
    : Array.isArray(conf.allowedModels)
      ? conf.allowedModels
      : [];
  return new Set(list.length ? list : [MODEL_ALIAS]);
}
const STATIC_ALLOWED_MODELS = staticAllowedModels();
let upstreamModels = new Set();

function currentAllowedModels() {
  return upstreamModels.size ? upstreamModels : STATIC_ALLOWED_MODELS;
}

function fallbackModel() {
  const allowed = currentAllowedModels();
  if (allowed.has(MODEL_ALIAS)) return MODEL_ALIAS;
  return allowed.values().next().value || MODEL_ALIAS;
}

function updateUpstreamModels(text) {
  try {
    const parsed = JSON.parse(text);
    const data = Array.isArray(parsed) ? parsed : parsed?.data;
    if (!Array.isArray(data)) return false;
    const ids = data.map((m) => m?.id).filter((id) => typeof id === "string" && id);
    if (!ids.length) return false;
    const changed = ids.length !== upstreamModels.size || ids.some((id) => !upstreamModels.has(id));
    upstreamModels = new Set(ids);
    if (changed) log(`[models] 上游可用模型（${ids.length}）：${ids.join(", ")}`);
    return true;
  } catch {
    return false;
  }
}

const MODELS_REFRESH_MS = numberSetting(process.env.XINGCHI_MODELS_REFRESH_MS || conf.modelsRefreshMs, 5 * 60 * 1000, { min: 1000 });

async function refreshUpstreamModels() {
  try {
    const r = await fetch(`${UPSTREAM}/v1/models`, {
      headers: { Authorization: `Bearer ${API_KEY}`, "User-Agent": UA },
      signal: AbortSignal.timeout(20000),
    });
    if (r.ok) updateUpstreamModels(await r.text());
  } catch {}
}

function numberSetting(value, fallback, { min = 0 } = {}) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function retryBackoffSetting(value, fallback) {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : [];
  const out = values.map((item) => Number(item)).filter((item) => Number.isFinite(item) && item >= 0);
  return out.length ? out : fallback;
}

// 只对明确的临时故障重试；一次请求的总预算包含响应头前和 SSE 中途恢复。
const RETRY = {
  maxAttempts: Math.max(
    1,
    numberSetting(process.env.XINGCHI_RETRY_MAX_ATTEMPTS || conf.retry?.maxAttempts, 4, { min: 1 })
  ),
  backoffMs: retryBackoffSetting(
    process.env.XINGCHI_RETRY_BACKOFF_MS || conf.retry?.backoffMs,
    [5000, 15000, 30000]
  ),
  jitterMs: numberSetting(process.env.XINGCHI_RETRY_JITTER_MS || conf.retry?.jitterMs, 1000),
  heartbeatMs: numberSetting(process.env.XINGCHI_SSE_HEARTBEAT_MS || conf.retry?.heartbeatMs, 15000, { min: 1000 }),
  maxBufferBytes: numberSetting(
    process.env.XINGCHI_SSE_MAX_BUFFER_BYTES || conf.retry?.maxBufferBytes,
    128 * 1024 * 1024,
    { min: 1024 * 1024 }
  ),
};

// 折叠原文的转存目录：被折掉的历史落在这里，摘要里给出路径供回读
const DUMP_DIR = process.env.XINGCHI_TG_DUMP || conf.turnGuardDumpDir || path.join(HERE, "folded");
// 插件把 stdout 接到日志文件，单独启动时也支持直接追加到日志。
const LOG_PATH = process.env.XINGCHI_LOG || path.join(HERE, "bridge.log");
const LOG_MAX_BYTES = 5 * 1024 * 1024;
// 插件入口会把 stdout 直接接到 bridge.log；仅当 stdout 确实是同一份日志文件时才跳过重复写入
let STDOUT_IS_LOG = false;
try {
  const out = fs.fstatSync(1);
  const logStat = fs.statSync(LOG_PATH);
  STDOUT_IS_LOG = out.isFile() && out.dev === logStat.dev && out.ino === logStat.ino;
} catch {}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try {
    if (fs.statSync(LOG_PATH).size > LOG_MAX_BYTES) fs.truncateSync(LOG_PATH, 0);
  } catch {}
  if (!STDOUT_IS_LOG) {
    try {
      fs.appendFileSync(LOG_PATH, line + "\n", "utf-8");
    } catch {}
  }
  try {
    console.log(line);
  } catch {}
}

const ZW = /[\u200b\u200c\u200d\u2060\u2063\ufeff\u00ad]/g;

const MAX_BODY_BYTES = numberSetting(process.env.XINGCHI_MAX_BODY_BYTES || conf.maxRequestBodyBytes, 256 * 1024 * 1024, { min: 1024 * 1024 });

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (c) => {
      if (settled) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.pause();
        fail(Object.assign(new Error("request body too large"), { code: "BODY_TOO_LARGE" }));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", fail);
    req.on("aborted", () => fail(new DOMException("The operation was aborted", "AbortError")));
    req.on("close", () => fail(new DOMException("The operation was aborted", "AbortError")));
  });
}

function sendJson(res, code, obj) {
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(obj), "utf-8");
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
  res.end(body);
}

function isRoute(url, route) {
  if (typeof url !== "string") return false;
  const q = url.indexOf("?");
  return (q >= 0 ? url.slice(0, q) : url) === route;
}

// ---- 百轮守护 ----------------------------------------------------------
function applyTurnGuard(responsesBody, force = false) {
  // 平时按开关走；撞到 100 轮上限时（force）不管开关都要救一次
  if (!TG.enabled && !force) return { body: responsesBody, note: null };
  const base = { ...TG, dumpDir: DUMP_DIR };
  const opts = force ? { ...base, enabled: true, maxTurns: Math.max(10, base.keepRecentTurns + 5) } : base;
  const out = compactResponses(responsesBody, opts);
  if (!out) return { body: responsesBody, note: null };
  log(
    `[turn-guard] ${out.totalTurns} -> ${out.keptTurns} 轮（第 ${out.epoch} 段，折叠 ${out.cutTurns} 轮` +
      `${force ? "，超限后强制" : ""}）${out.dump ? ` 原文=${out.dump.file}` : ""}`
  );
  return { body: out.body, note: out };
}

function responseEventFromLine(line) {
  if (!line.startsWith("data:")) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

function responseEventError(ev) {
  if (ev?.type === "response.failed") return ev.response?.error || ev.error || ev.response || ev;
  if (ev?.type === "error") return ev.error || ev;
  return null;
}

function responseError(failure) {
  const err = new Error(JSON.stringify(failure));
  err.responseFailure = true;
  return err;
}

function isTerminalResponseType(type) {
  return type === "response.completed" || type === "response.done" || type === "response.incomplete";
}

function isTransientFailure(status, text) {
  if ([502, 503, 504].includes(Number(status))) return true;
  return /upstream(?:_|\s+)(?:error|service)|upstream request failed|billing_service_error|temporarily unavailable|premature close|socket hang up|ECONNRESET|EPIPE|fetch failed/i.test(
    String(text || "")
  );
}

function isRetryableStreamError(err) {
  const text = String(err?.message || err || "");
  return /response stream ended before completion|upstream response stream interrupted|aborted|premature close|socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|EPIPE|fetch failed|upstream idle timeout|upstream(?:_|\s+)(?:error|service)|upstream request failed|billing_service_error|temporarily unavailable/i.test(
    text
  );
}

function retryDelayMs(attempt) {
  const base = RETRY.backoffMs[Math.min(Math.max(0, attempt - 1), RETRY.backoffMs.length - 1)] || 0;
  return base + (RETRY.jitterMs ? Math.floor(Math.random() * (RETRY.jitterMs + 1)) : 0);
}

async function waitForRetry(attempt, reason, signal) {
  const delay = retryDelayMs(attempt);
  log(`[retry] 上游临时失败，第 ${attempt} 次后 ${delay}ms 重试：${String(reason).slice(0, 180)}`);
  if (!delay) {
    signal?.throwIfAborted();
    return;
  }
  await new Promise((resolve, reject) => {
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new DOMException("The operation was aborted", "AbortError"));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delay);
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function scanResponsesSse(upstreamRes, onEvent, onChunk) {
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  let complete = false;

  for await (const chunk of upstreamRes.body) {
    const data = Buffer.from(chunk);
    bytes += data.length;
    if (bytes > RETRY.maxBufferBytes) {
      throw new Error(`upstream response exceeded buffer limit of ${RETRY.maxBufferBytes} bytes`);
    }
    onChunk?.(data);
    buffer += decoder.decode(data, { stream: true });
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      const event = responseEventFromLine(line);
      if (!event) continue;
      const failure = responseEventError(event);
      if (failure) throw responseError(failure);
      onEvent(event);
      if (isTerminalResponseType(event.type || "")) {
        complete = true;
        break;
      }
    }
    if (complete) break;
  }
  return complete;
}

// 把 Responses API 的 SSE 事件流收成一次性 JSON。没有终止事件时必须失败，
// 否则半截回复会被误当成成功并进入下一轮工具调用。
async function collectResponses(upstreamRes) {
  let final = null;
  let text = "";
  const toolCalls = [];
  const byIndex = new Map();

  const complete = await scanResponsesSse(upstreamRes, (event) => {
    const type = event.type || "";
    if (type === "response.output_text.delta") {
      text += event.delta || "";
    } else if (type === "response.output_item.added" && event.item?.type === "function_call") {
      const slot = { id: event.item.call_id || event.item.id, name: event.item.name, arguments: "" };
      byIndex.set(event.output_index ?? toolCalls.length, slot);
      toolCalls.push(slot);
    } else if (type === "response.function_call_arguments.delta") {
      const slot = byIndex.get(event.output_index ?? 0);
      if (slot) slot.arguments += event.delta || "";
    } else if (isTerminalResponseType(type)) {
      final = event.response || event;
    }
  });
  if (!complete || !final) throw new Error("upstream response stream ended before completion");
  if (STRIP_WM) text = text.replace(ZW, "");
  return { final, text, toolCalls };
}

// 流式响应先完整收齐。只有看到终止事件才把原始 SSE 交给客户端。
async function readCompleteSse(upstreamRes) {
  const chunks = [];
  const complete = await scanResponsesSse(upstreamRes, () => {}, (data) => chunks.push(data));
  if (!complete) throw new Error("upstream response stream ended before completion");
  return Buffer.concat(chunks);
}

function toChatCompletion(model, { final, text, toolCalls }) {
  const usage = final?.usage || {};
  const message = { role: "assistant", content: text || null };
  if (toolCalls.length) {
    message.tool_calls = toolCalls.map((t) => ({
      id: t.id || `call_${Math.random().toString(36).slice(2)}`,
      type: "function",
      function: { name: t.name, arguments: t.arguments || "{}" },
    }));
    if (!text) message.content = null;
  }
  return {
    id: final?.id || `resp_${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: final?.model || model,
    choices: [{ index: 0, message, finish_reason: final?.incomplete_details?.reason === "max_output_tokens" ? "length" : toolCalls.length ? "tool_calls" : "stop" }],
    usage: {
      prompt_tokens: usage.input_tokens || 0,
      completion_tokens: usage.output_tokens || 0,
      total_tokens: usage.total_tokens || 0,
    },
  };
}

function toResponsesContent(content, role) {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (typeof part.text === "string") {
      parts.push({ type: role === "assistant" ? "output_text" : "input_text", text: part.text });
    } else if (part.type === "image_url") {
      const image = typeof part.image_url === "string" ? { url: part.image_url } : part.image_url;
      if (image?.url) parts.push({ type: "input_image", image_url: image.url, ...(image.detail ? { detail: image.detail } : {}) });
    }
  }
  return parts;
}

function toolOutputText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((part) => part && typeof part.text === "string").map((part) => part.text).join("\n");
  return "";
}

// chat/completions 体 -> Responses 体
function toResponsesBody(body) {
  const items = [];
  const tools = [];
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "system" || m.role === "developer" || m.role === "user") {
      items.push({ role: m.role, content: toResponsesContent(m.content, m.role) });
    } else if (m.role === "assistant") {
      if (m.content) items.push({ role: "assistant", content: toResponsesContent(m.content, m.role) });
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        if (!tc || typeof tc !== "object") continue;
        items.push({ type: "function_call", call_id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments || "{}" });
      }
    } else if (m.role === "tool") {
      items.push({ type: "function_call_output", call_id: m.tool_call_id, output: toolOutputText(m.content) });
    }
  }
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (t && typeof t === "object" && t.type === "function" && t.function) {
      tools.push({ type: "function", name: t.function.name, description: t.function.description, parameters: t.function.parameters });
    }
  }
  const out = { model: body.model, input: items, stream: true };
  const max = body.max_completion_tokens ?? body.max_tokens;
  if (max) out.max_output_tokens = max;
  if (tools.length) {
    out.tools = tools;
    out.tool_choice = body.tool_choice?.type === "function"
      ? { type: "function", name: body.tool_choice.function?.name || body.tool_choice.name }
      : body.tool_choice || "auto";
  }
  if (body.temperature != null) out.temperature = body.temperature;
  return out;
}

// 从 Magpie 发来的请求里取密钥：优先用 Magpie 传的（这样多密钥/多账号能生效），
// 没传才回退到 config.json 里的。
function keyFrom(req) {
  const h = req.headers || {};
  const auth = h["authorization"] || "";
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m) return m[1].trim();
  const xk = h["x-api-key"] || h["x-goog-api-key"] || "";
  if (xk) return String(xk).trim();
  return API_KEY;
}

// 生成请求用 node:http(s)，避免 fetch 的响应头等待限制。默认套接字空闲超时 30 分钟。
const UPSTREAM_IDLE_TIMEOUT_MS = numberSetting(
  process.env.XINGCHI_UPSTREAM_TIMEOUT || conf.upstreamIdleTimeoutMs,
  30 * 60 * 1000
);
const MAX_ERROR_BODY_BYTES = 4 * 1024 * 1024;

function requestUpstream(urlStr, { headers = {}, body = "", signal } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === "https:" ? https : http;
    const payload = Buffer.from(body, "utf-8");
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method: "POST",
        signal,
        headers: { ...headers, "Content-Length": payload.length },
      },
      (upstreamRes) => {
        if (signal) {
          const abortResponse = () => {
            upstreamRes.destroy();
            upstreamRes.socket?.destroy();
          };
          if (signal.aborted) abortResponse();
          else {
            signal.addEventListener("abort", abortResponse, { once: true });
            upstreamRes.once("close", () => signal.removeEventListener("abort", abortResponse));
          }
        }
        resolve(upstreamRes);
      }
    );
    if (UPSTREAM_IDLE_TIMEOUT_MS > 0) {
      req.setTimeout(UPSTREAM_IDLE_TIMEOUT_MS, () => {
        req.destroy(new Error(`upstream idle timeout after ${UPSTREAM_IDLE_TIMEOUT_MS}ms`));
      });
    }
    req.on("error", reject);
    req.end(payload);
  });
}

// 把 IncomingMessage 包成 fetch Response 的样子（ok/status/headers/text()/body）
function adaptResponse(res) {
  const status = res.statusCode || 0;
  let textPromise = null;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: res.headers,
    body: res, // IncomingMessage 本身可 async 迭代，逐块吐 Buffer
    abort() {
      try { res.destroy(); } catch {}
    },
    text() {
      if (!textPromise) {
        textPromise = new Promise((resolve, reject) => {
          const chunks = [];
          let size = 0;
          let settled = false;
          const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            fn(value);
          };
          res.on("data", (c) => {
            if (settled) return;
            size += c.length;
            if (size > MAX_ERROR_BODY_BYTES) {
              try { res.destroy(); } catch {}
              finish(reject, new Error("upstream error body too large"));
              return;
            }
            chunks.push(c);
          });
          res.on("end", () => finish(resolve, Buffer.concat(chunks).toString("utf-8")));
          res.on("error", (err) => finish(reject, err));
          res.on("aborted", () => finish(reject, new Error("aborted")));
          res.on("close", () => {
            if (!res.complete) finish(reject, new Error("premature close"));
          });
        });
      }
      return textPromise;
    },
  };
}

async function callUpstream(pathAndQuery, bodyObj, key, ua, signal) {
  const res = await requestUpstream(`${UPSTREAM}${pathAndQuery}`, {
    signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key || API_KEY}`,
      "User-Agent": ua,
    },
    body: JSON.stringify(bodyObj),
  });
  return adaptResponse(res);
}

/**
 * 发上游，带有限的总重试预算：
 *  - 403 client_not_allowed -> 换 UA 重试一次
 *  - 400 百轮超限          -> 强制折叠历史重试一次
 *  - 502/503/504 及明确的临时上游错误 -> 退避重试
 * 返回 { ok, res, body, ua, status, errorText, retryState }
 */
async function postUpstream(
  pathAndQuery,
  bodyObj,
  key,
  { allowCompactRetry = true, signal, retryState = { attempts: 0 }, isClientClosed } = {}
) {
  let ua = retryState.ua || UA;
  let body = bodyObj;
  let fallbackTried = retryState.fallbackTried === true || ua === FALLBACK_UA;
  let compactTried = retryState.compactTried === true;
  let lastStatus = 502;
  let lastError = "upstream request failed";

  for (;;) {
    if (isClientClosed?.()) throw new DOMException("The operation was aborted", "AbortError");
    signal?.throwIfAborted();
    if (retryState.attempts >= RETRY.maxAttempts) {
      return { ok: false, status: lastStatus, errorText: lastError, retryState };
    }
    retryState.attempts += 1;
    let res;
    try {
      res = await callUpstream(pathAndQuery, body, key, ua, signal);
    } catch (err) {
      if (signal?.aborted || isClientClosed?.()) throw err;
      lastError = String(err?.message || err);
      if (!isClientClosed?.() && retryState.attempts < RETRY.maxAttempts && isRetryableStreamError(err)) {
        await waitForRetry(retryState.attempts, lastError, signal);
        continue;
      }
      return { ok: false, status: lastStatus, errorText: lastError, retryState };
    }

    if (res.ok) {
      retryState.ua = ua;
      return { ok: true, res, body, ua, retryState };
    }

    lastStatus = res.status;
    try {
      lastError = await res.text();
    } catch (err) {
      if (signal?.aborted || isClientClosed?.()) throw err;
      lastError = String(err?.message || err);
      if (!isClientClosed?.() && retryState.attempts < RETRY.maxAttempts && isRetryableStreamError(err)) {
        await waitForRetry(retryState.attempts, lastError, signal);
        continue;
      }
      return { ok: false, status: lastStatus, errorText: lastError, retryState };
    }
    if (isClientClosed?.()) throw new DOMException("The operation was aborted", "AbortError");

    if (
      res.status === 403 &&
      /client_not_allowed/i.test(lastError) &&
      !fallbackTried &&
      ua !== FALLBACK_UA &&
      retryState.attempts < RETRY.maxAttempts
    ) {
      fallbackTried = true;
      retryState.fallbackTried = true;
      ua = FALLBACK_UA;
      retryState.ua = ua;
      continue;
    }

    if (
      allowCompactRetry &&
      !compactTried &&
      res.status === 400 &&
      /100\s*轮|turn_limit/i.test(lastError) &&
      retryState.attempts < RETRY.maxAttempts
    ) {
      const forced = applyTurnGuard(body, true);
      compactTried = true;
      retryState.compactTried = true;
      if (forced.note) {
        body = forced.body;
        continue;
      }
    }

    if (!isClientClosed?.() && retryState.attempts < RETRY.maxAttempts && isTransientFailure(res.status, lastError)) {
      await waitForRetry(retryState.attempts, `HTTP ${res.status}: ${lastError}`, signal);
      continue;
    }

    return { ok: false, status: lastStatus, errorText: lastError, retryState };
  }
}

async function completeWithRetry(
  pathAndQuery,
  bodyObj,
  key,
  { allowCompactRetry = true, signal, onHeaders, isClientClosed } = {},
  collect
) {
  const retryState = { attempts: 0 };
  let lastError = "upstream response stream ended before completion";
  let body = bodyObj;
  for (;;) {
    const up = await postUpstream(pathAndQuery, body, key, { allowCompactRetry, signal, retryState, isClientClosed });
    if (!up.ok) return { ...up, errorText: up.errorText || lastError };
    body = up.body;
    onHeaders?.(up);
    try {
      return { ok: true, ...up, ...(await collect(up.res)), retryState };
    } catch (err) {
      if (signal?.aborted || isClientClosed?.()) throw err;
      lastError = String(err?.message || err);
      const retryableResponseFailure = err.responseFailure && isTransientFailure(0, lastError);
      if (
        retryState.attempts >= RETRY.maxAttempts ||
        (!retryableResponseFailure && (err.responseFailure || !isRetryableStreamError(err)))
      ) {
        return { ok: false, status: retryableResponseFailure ? 502 : err.responseFailure ? 500 : 502, errorText: lastError, retryState };
      }
      await waitForRetry(retryState.attempts, lastError, signal);
    }
  }
}

async function completeResponsesWithRetry(pathAndQuery, bodyObj, key, options = {}) {
  return completeWithRetry(pathAndQuery, bodyObj, key, options, async (res) => ({ collected: await collectResponses(res) }));
}

async function completeSseWithRetry(pathAndQuery, bodyObj, key, options = {}) {
  return completeWithRetry(pathAndQuery, bodyObj, key, options, async (res) => ({ sse: await readCompleteSse(res) }));
}

function startSseHeartbeat(res) {
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return clearInterval(timer);
    try {
      res.write(`: xingchi-bridge waiting\n\n`);
    } catch {
      clearInterval(timer);
    }
  }, RETRY.heartbeatMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function errorMessage(errorText) {
  try {
    const parsed = JSON.parse(String(errorText));
    return parsed?.error?.message || parsed?.message || String(errorText);
  } catch {
    return String(errorText || "upstream request failed");
  }
}

function sendSseError(res, status, errorText) {
  if (res.destroyed || res.writableEnded) return;
  if (!res.headersSent) {
    res.writeHead(status || 502, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
  }
  const message = errorMessage(errorText);
  res.write(`event: error\ndata: ${JSON.stringify({ type: "error", error: { message } })}\n\n`);
  res.end();
}

function stripLine(line) {
  if (!line.includes("output_text.delta")) return line;
  const m = /^data:\s*(\{.*\})\s*$/.exec(line.trim());
  if (!m) return line;
  try {
    const ev = JSON.parse(m[1]);
    if (typeof ev.delta === "string") ev.delta = ev.delta.replace(ZW, "");
    return `data: ${JSON.stringify(ev)}\n`;
  } catch {
    return line;
  }
}

function isAllowedHost(hostHeader, actualPort) {
  if (!hostHeader) return false;
  const host = String(hostHeader).toLowerCase();
  return host === `127.0.0.1:${actualPort}` || host === `localhost:${actualPort}` || host === `[::1]:${actualPort}`;
}

function isAllowedOrigin(originHeader, actualPort) {
  if (!originHeader) return true;
  const origin = String(originHeader).toLowerCase();
  return origin === `http://127.0.0.1:${actualPort}` || origin === `http://localhost:${actualPort}` || origin === `http://[::1]:${actualPort}`;
}

async function getUpstreamText(pathName, req, res) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  timer.unref?.();
  const onClose = () => { if (!res.writableEnded) controller.abort(); };
  res.once("close", onClose);
  try {
    const r = await fetch(`${UPSTREAM}${pathName}`, {
      headers: { Authorization: `Bearer ${keyFrom(req)}`, "User-Agent": UA },
      signal: controller.signal,
    });
    const txt = await r.text();
    return { status: r.status, txt };
  } finally {
    clearTimeout(timer);
    res.removeListener("close", onClose);
  }
}

const server = http.createServer(async (req, res) => {
  let clientClosed = false;
  try {
    const addr = server.address();
    const actualPort = addr && typeof addr === "object" ? addr.port : PORT;
    // 防 CSRF / DNS rebinding：只接受本机回环 Host，跨源 Origin 一律拒绝
    if (!isAllowedHost(req.headers.host, actualPort) || !isAllowedOrigin(req.headers.origin, actualPort)) {
      return sendJson(res, 403, { error: { message: "forbidden host or origin" } });
    }
    if (req.method === "GET" && isRoute(req.url, "/")) {
      return sendJson(res, 200, {
        ok: true,
        upstream: UPSTREAM,
        port: actualPort,
        turnGuard: TG.enabled ? { maxTurns: TG.maxTurns, keepRecentTurns: TG.keepRecentTurns } : false,
        stripWatermark: STRIP_WM,
      });
    }
    if (req.method === "GET" && isRoute(req.url, "/v1/models")) {
      const { status, txt } = await getUpstreamText("/v1/models", req, res);
      if (status >= 200 && status < 300) updateUpstreamModels(txt);
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(txt);
    }

    // 额度：Magpie 的 balanceURL 指向这里，由桥带正确的认证头去问上游
    if (req.method === "GET" && isRoute(req.url, "/v1/usage")) {
      const { status, txt } = await getUpstreamText("/v1/usage", req, res);
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(txt);
    }

    if (req.method !== "POST") return sendJson(res, 404, { error: { message: "not found" } });
    if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
      return sendJson(res, 415, { error: { message: "content-type must be application/json" } });
    }

    // 读完请求体只代表上传完成。客户端提前关闭响应时才取消本次生成及后续重试。
    const controller = new AbortController();
    const abortOnClientClose = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        controller.abort();
      }
    };
    req.once("aborted", abortOnClientClose);
    res.once("close", abortOnClientClose);
    res.on("error", abortOnClientClose);
    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      if (err?.code === "BODY_TOO_LARGE") {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(413, { "Content-Type": "application/json; charset=utf-8", Connection: "close" });
          res.end(JSON.stringify({ error: { message: "request body too large" } }));
          res.once("finish", () => { try { req.destroy(); } catch {} });
        }
        return;
      }
      if (clientClosed || err?.name === "AbortError") return;
      throw err;
    }
    if (controller.signal.aborted) return;
    let body;
    try {
      body = JSON.parse(raw.toString("utf-8"));
    } catch {
      return sendJson(res, 400, { error: { message: "invalid JSON body" } });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendJson(res, 400, { error: { message: "invalid JSON body" } });
    }
    const allowed = currentAllowedModels();
    if (body.model && !allowed.has(body.model)) {
      const fallback = fallbackModel();
      log(`[model] 请求的 ${body.model} 不在上游当前模型列表，自动改写成 ${fallback}`);
      body.model = fallback;
    }
    if (!body.model) body.model = fallbackModel();
    const model = body.model;
    const reqKey = keyFrom(req);
    const isClientClosed = () => clientClosed || req.aborted || res.destroyed;

    if (isRoute(req.url, "/v1/chat/completions")) {
      const guarded = applyTurnGuard(toResponsesBody(body));
      const completed = await completeResponsesWithRetry("/v1/responses", guarded.body, reqKey, {
        signal: controller.signal,
        isClientClosed,
      });
      if (!completed.ok) {
        if (res.headersSent) {
          sendSseError(res, completed.status, completed.errorText);
          return;
        }
        if (clientClosed || res.destroyed || res.writableEnded) return;
        res.writeHead(completed.status, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: { message: errorMessage(completed.errorText) } }));
      }
      const out = toChatCompletion(model, completed.collected);

      if (body.stream) {
        if (clientClosed || res.destroyed || res.writableEnded) return;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const { usage, ...chunk } = { ...out, object: "chat.completion.chunk" };
        const delta = { ...out.choices[0].message };
        if (delta.tool_calls) delta.tool_calls = delta.tool_calls.map((call, index) => ({ ...call, index }));
        res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: out.choices[0].finish_reason }], usage })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      return sendJson(res, 200, out);
    }

    if (isRoute(req.url, "/v1/responses")) {
      const t0 = Date.now();
      const guarded = applyTurnGuard({ ...body, stream: true });
      const turns = guarded.note ? `${guarded.note.totalTurns}->${guarded.note.keptTurns}` : "-";
      const items = Array.isArray(guarded.body.input)
        ? guarded.body.input.length
        : typeof guarded.body.input === "string"
          ? 1
          : 0;
      let headMs = 0;
      let headersStarted = false;
      let stopHeartbeat = null;
      const onHeaders = () => {
        if (headersStarted) return;
        headersStarted = true;
        headMs = Date.now() - t0;
        if (!body.stream || res.headersSent) return;
        if (clientClosed || res.destroyed || res.writableEnded) return;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.flushHeaders?.();
        stopHeartbeat = startSseHeartbeat(res);
      };
      let completed;
      try {
        if (body.stream) {
          completed = await completeSseWithRetry("/v1/responses", guarded.body, reqKey, {
            signal: controller.signal,
            onHeaders,
            isClientClosed,
          });
        } else {
          completed = await completeResponsesWithRetry("/v1/responses", guarded.body, reqKey, {
            signal: controller.signal,
            isClientClosed,
          });
          headMs = Date.now() - t0;
        }
      } finally {
        stopHeartbeat?.();
      }
      if (!completed.ok) {
        log(
          `[req] responses status=${completed.status} model=${body.model} effort=${body.reasoning?.effort || "-"} ` +
            `items=${items} turns=${turns} 首字节=${headMs}ms attempts=${completed.retryState?.attempts || 1} ` +
            `失败=${String(completed.errorText).slice(0, 120)}`
        );
        if (body.stream && res.headersSent) {
          sendSseError(res, completed.status, completed.errorText);
          return;
        }
        if (clientClosed || res.destroyed || res.writableEnded) return;
        res.writeHead(completed.status, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ error: { message: errorMessage(completed.errorText) } }));
      }

      if (body.stream) {
        if (clientClosed || res.destroyed || res.writableEnded) return;
        const sse = STRIP_WM
          ? Buffer.from(completed.sse.toString("utf8").split(/(?<=\n)/).map(stripLine).join(""), "utf8")
          : completed.sse;
        res.write(sse);
        log(
          `[req] responses status=200 model=${body.model} effort=${body.reasoning?.effort || "-"} ` +
            `items=${items} turns=${turns} 首字节=${headMs}ms 总计=${Date.now() - t0}ms attempts=${completed.retryState.attempts}`
        );
        return res.end();
      }

      const resp = completed.collected.final || {};
      resp.output_text = completed.collected.text;
      return sendJson(res, 200, resp);
    }

    return sendJson(res, 404, { error: { message: `no route ${req.url}` } });
  } catch (err) {
    if (clientClosed || (res.destroyed && err?.name === "AbortError")) {
      log("[cancel] 客户端已断开，已取消上游请求");
      return;
    }
    log(`[err] 请求处理失败: ${String(err?.message || err)}`);
    // SSE 头已经发出去了就绝不能再 writeHead（会抛 ERR_HTTP_HEADERS_SENT 把整个进程带崩）。
    // 流中途的错误（上游断流、客户端断开）只能就地收尾，桥必须活着服务后续请求。
    if (res.headersSent || res.writableEnded || res.destroyed) {
      try { res.end(); } catch {}
      return;
    }
    sendJson(res, 500, { error: { message: String(err?.message || err) } });
  }
});

server.on("error", (err) => {
  log(`[err] 桥监听失败: ${String(err?.message || err)}`);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === "object" ? addr.port : PORT;
  log(
    `xingchi bridge on http://127.0.0.1:${actualPort} -> ${UPSTREAM} ` +
      `(turn-guard ${TG.enabled ? `on @${TG.maxTurns}/keep${TG.keepRecentTurns}` : "off"}, ` +
      `watermark ${STRIP_WM ? "strip" : "keep"}, dump ${DUMP_DIR}, pid ${process.pid})`
  );
  refreshUpstreamModels();
  setInterval(refreshUpstreamModels, MODELS_REFRESH_MS).unref?.();
});
