// xingchi-magpie-bridge
// 星驰API公益站只接受真流式请求且只放行编程客户端 UA。
// 这个桥做四件事：
//   1) 把 Magpie 的非流式调用改写成 stream:true 再收齐（星驰非流式一律 400）
//   2) 协议转换：chat/completions <-> Responses
//   3) 百轮守护：会话快撞到 100 轮上限前折叠老历史（见 turn-guard.mjs）
//   4) 可选：洗掉输出里的零宽水印
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compactResponses, countTurns, DEFAULTS as TG_DEFAULTS } from "./turn-guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let conf = {};
try {
  conf = JSON.parse(fs.readFileSync(path.join(HERE, "config.json"), "utf-8"));
} catch {}

const PORT = Number(process.env.XINGCHI_BRIDGE_PORT || conf.port || 18445);
const UPSTREAM = process.env.XINGCHI_UPSTREAM || conf.upstream || "https://api.xingchiapi.com";
const UA = process.env.XINGCHI_UA || conf.ua || "ZCode/1.0";
const FALLBACK_UA =
  conf.fallbackUa ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const API_KEY = process.env.XINGCHI_API_KEY || conf.apiKey || "";
const STRIP_WM = process.env.XINGCHI_STRIP_WM === "1" || conf.stripWatermark === true;
const TG = { ...TG_DEFAULTS, ...(conf.turnGuard || {}) };
if (process.env.XINGCHI_TG_OFF === "1") TG.enabled = false;
if (process.env.XINGCHI_TG_MAX) TG.maxTurns = Number(process.env.XINGCHI_TG_MAX) || TG.maxTurns;

const ZW = /[\u200b\u200c\u200d\u2060\u2063\ufeff\u00ad]/g;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf-8");
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length });
  res.end(body);
}

// ---- 百轮守护 ----------------------------------------------------------
function applyTurnGuard(responsesBody, force = false) {
  // 平时按开关走；撞到 100 轮上限时（force）不管开关都要救一次
  if (!TG.enabled && !force) return { body: responsesBody, note: null };
  const opts = force ? { ...TG, enabled: true, maxTurns: Math.max(10, TG.keepRecentTurns + 5) } : TG;
  const out = compactResponses(responsesBody, opts);
  if (!out) return { body: responsesBody, note: null };
  console.log(
    `[turn-guard] ${out.totalTurns} -> ${out.keptTurns} 轮（第 ${out.epoch} 段，折叠 ${out.cutTurns} 轮${force ? "，超限后强制" : ""}）`
  );
  return { body: out.body, note: out };
}

// 把 Responses API 的 SSE 事件流收成一次性 JSON
async function collectResponses(upstreamRes) {
  const decoder = new TextDecoder();
  let buf = "";
  let final = null;
  let text = "";
  const toolCalls = [];
  const byIndex = new Map();

  for await (const chunk of upstreamRes.body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let ev;
      try {
        ev = JSON.parse(payload);
      } catch {
        continue;
      }
      const t = ev.type || "";
      if (t === "response.output_text.delta") {
        text += ev.delta || "";
      } else if (t === "response.output_item.added" && ev.item?.type === "function_call") {
        const slot = { id: ev.item.call_id || ev.item.id, name: ev.item.name, arguments: "" };
        byIndex.set(ev.output_index ?? toolCalls.length, slot);
        toolCalls.push(slot);
      } else if (t === "response.function_call_arguments.delta") {
        const slot = byIndex.get(ev.output_index ?? 0);
        if (slot) slot.arguments += ev.delta || "";
      } else if (t === "response.completed" || t === "response.done" || t === "response.incomplete") {
        final = ev.response || ev;
      } else if (t === "response.failed") {
        throw new Error(JSON.stringify(ev.response?.error || ev.error || ev));
      } else if (t === "error") {
        throw new Error(JSON.stringify(ev));
      }
    }
  }
  if (STRIP_WM) text = text.replace(ZW, "");
  return { final, text, toolCalls };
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
  if (Array.isArray(content)) return content.filter((part) => typeof part.text === "string").map((part) => part.text).join("\n");
  return "";
}

// chat/completions 体 -> Responses 体
function toResponsesBody(body) {
  const items = [];
  const tools = [];
  for (const m of body.messages || []) {
    if (m.role === "system" || m.role === "developer" || m.role === "user") {
      items.push({ role: m.role, content: toResponsesContent(m.content, m.role) });
    } else if (m.role === "assistant") {
      if (m.content) items.push({ role: "assistant", content: toResponsesContent(m.content, m.role) });
      for (const tc of m.tool_calls || []) {
        items.push({ type: "function_call", call_id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments || "{}" });
      }
    } else if (m.role === "tool") {
      items.push({ type: "function_call_output", call_id: m.tool_call_id, output: toolOutputText(m.content) });
    }
  }
  for (const t of body.tools || []) {
    if (t.type === "function" && t.function) {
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

async function callUpstream(pathAndQuery, bodyObj, key, ua = UA) {
  return fetch(`${UPSTREAM}${pathAndQuery}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key || API_KEY}`, "User-Agent": ua },
    body: JSON.stringify(bodyObj),
  });
}

/**
 * 发上游，带两类各一次的重试：
 *  - 403 client_not_allowed -> 换 UA 重试一次
 *  - 400 百轮超限          -> 强制折叠历史重试一次
 * 返回 { ok, res, body, ua, status, errorText }
 */
async function postUpstream(pathAndQuery, bodyObj, key, { allowCompactRetry = true } = {}) {
  let ua = UA;
  let body = bodyObj;
  let res = await callUpstream(pathAndQuery, body, key, ua);
  if (res.ok) return { ok: true, res, body, ua };

  let errorText = await res.text();

  if (res.status === 403 && /client_not_allowed/i.test(errorText) && ua !== FALLBACK_UA) {
    ua = FALLBACK_UA;
    res = await callUpstream(pathAndQuery, body, key, ua);
    if (res.ok) return { ok: true, res, body, ua };
    errorText = await res.text();
  }

  if (allowCompactRetry && res.status === 400 && /100\s*轮|turn_limit/i.test(errorText)) {
    const forced = applyTurnGuard(body, true);
    if (forced.note) {
      res = await callUpstream(pathAndQuery, forced.body, key, ua);
      if (res.ok) return { ok: true, res, body: forced.body, ua };
      errorText = await res.text();
    }
  }

  return { ok: false, status: res.status, errorText };
}

// 流式透传时按行洗水印（只动 output_text.delta，其他事件原样转发）
function makeStripper() {
  let buf = "";
  // undici 的 chunk 是 Uint8Array，直接 toString("utf-8") 会吐逗号分隔的字节值
  const decoder = new TextDecoder();
  return {
    push(chunk) {
      buf += decoder.decode(chunk, { stream: true });
      let out = "";
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl + 1);
        buf = buf.slice(nl + 1);
        out += STRIP_WM ? stripLine(line) : line;
      }
      return out;
    },
    flush() {
      buf += decoder.decode();
      const rest = buf;
      buf = "";
      return STRIP_WM ? stripLine(rest) : rest;
    },
  };
}

function stripLine(line) {
  if (!line.includes("output_text.delta")) return line;
  const m = /^data:\s*(\{.*\})\s*$/.exec(line.trim());
  if (!m) return line;
  try {
    const ev = JSON.parse(m[1]);
    if (typeof ev.delta === "string") ev.delta = ev.delta.replace(ZW, "");
    return `data: ${JSON.stringify(ev)}\n\n`;
  } catch {
    return line;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/") {
      return sendJson(res, 200, {
        ok: true,
        upstream: UPSTREAM,
        port: PORT,
        turnGuard: TG.enabled ? { maxTurns: TG.maxTurns, keepRecentTurns: TG.keepRecentTurns } : false,
        stripWatermark: STRIP_WM,
      });
    }
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      const r = await fetch(`${UPSTREAM}/v1/models`, {
        headers: { Authorization: `Bearer ${keyFrom(req)}`, "User-Agent": UA },
      });
      const txt = await r.text();
      res.writeHead(r.status, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(txt);
    }

    // 额度：Magpie 的 balanceURL 指向这里，由桥带正确的认证头去问上游
    if (req.method === "GET" && req.url?.startsWith("/v1/usage")) {
      const r = await fetch(`${UPSTREAM}/v1/usage`, {
        headers: { Authorization: `Bearer ${keyFrom(req)}`, "User-Agent": UA },
      });
      const txt = await r.text();
      res.writeHead(r.status, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(txt);
    }

    if (req.method !== "POST") return sendJson(res, 404, { error: { message: "not found" } });

    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw.toString("utf-8"));
    } catch {
      return sendJson(res, 400, { error: { message: "invalid JSON body" } });
    }
    const model = body.model || "gpt-6.1-sol";
    const reqKey = keyFrom(req);

    if (req.url?.startsWith("/v1/chat/completions")) {
      const guarded = applyTurnGuard(toResponsesBody(body));
      const up = await postUpstream("/v1/responses", guarded.body, reqKey);
      if (!up.ok) {
        res.writeHead(up.status, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(up.errorText);
      }
      const collected = await collectResponses(up.res);
      const out = toChatCompletion(model, collected);

      if (body.stream) {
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

    if (req.url?.startsWith("/v1/responses")) {
      const guarded = applyTurnGuard({ ...body, stream: true });
      const up = await postUpstream("/v1/responses", guarded.body, reqKey);
      if (!up.ok) {
        res.writeHead(up.status, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(up.errorText);
      }

      if (body.stream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        const stripper = makeStripper();
        for await (const chunk of up.res.body) {
          const out = stripper.push(chunk);
          if (out) res.write(out);
        }
        const tail = stripper.flush();
        if (tail) res.write(tail);
        return res.end();
      }

      const collected = await collectResponses(up.res);
      const resp = collected.final || {};
      resp.output_text = collected.text;
      return sendJson(res, 200, resp);
    }

    return sendJson(res, 404, { error: { message: `no route ${req.url}` } });
  } catch (err) {
    sendJson(res, 500, { error: { message: String(err?.message || err) } });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(
    `xingchi bridge on http://127.0.0.1:${PORT} -> ${UPSTREAM} ` +
      `(turn-guard ${TG.enabled ? `on @${TG.maxTurns}` : "off"}, watermark ${STRIP_WM ? "strip" : "keep"})`
  );
});
