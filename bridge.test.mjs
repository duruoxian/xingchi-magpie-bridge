import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, copyFileSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEXT = "星驰连接正常";
const USAGE = { input_tokens: 42, output_tokens: 7, total_tokens: 49 };

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function fixture(body) {
  const scenario = JSON.stringify(body.input);
  const tools = scenario.includes("CALL_TOOLS");
  const output = tools
    ? [
        { type: "function_call", id: "fc_first", call_id: "call_first", name: "get_weather", arguments: '{"city":"成都"}' },
        { type: "function_call", id: "fc_second", call_id: "call_second", name: "get_time", arguments: '{"zone":"Asia/Shanghai"}' },
      ]
    : [{ type: "message", id: "msg_text", role: "assistant", content: [{ type: "output_text", text: TEXT }] }];
  const final = { id: "resp_test", object: "response", model: body.model, status: "completed", output, usage: USAGE };
  const events = [{ type: "response.created", response: { ...final, output: [] } }];
  for (const [index, item] of output.entries()) {
    events.push({ type: "response.output_item.added", output_index: index, item: { ...item, arguments: "" } });
    if (tools) {
      events.push({ type: "response.function_call_arguments.delta", output_index: index, delta: item.arguments });
    } else {
      for (const delta of ["星驰", "连接正常"]) events.push({ type: "response.output_text.delta", output_index: index, delta });
    }
    events.push({ type: "response.output_item.done", output_index: index, item });
  }
  if (scenario.includes("FAIL_RESPONSE")) {
    final.status = "failed";
    final.error = { code: "server_error", message: "fixture upstream failure" };
  } else if (scenario.includes("INCOMPLETE_RESPONSE")) {
    final.status = "incomplete";
    final.incomplete_details = { reason: "max_output_tokens" };
  }
  events.push({ type: `response.${final.status}`, response: final });
  return events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
}

async function readStream(response) {
  assert.equal(response.status, 200);
  const data = (await response.text()).split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim());
  return { events: data.filter((value) => value !== "[DONE]").map((value) => JSON.parse(value)), done: data.filter((value) => value === "[DONE]").length };
}

test("redirected bridge log is bounded and startup is logged once", { timeout: 8000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xingchi-log-"));
  for (const name of ["bridge.mjs", "turn-guard.mjs"]) copyFileSync(path.join(HERE, name), path.join(dir, name));
  const log = path.join(dir, "bridge.log");
  const limit = 5 * 1024 * 1024;
  writeFileSync(log, Buffer.alloc(limit + 1, 32));
  const fd = openSync(log, "a");
  const child = spawn(process.execPath, [path.join(dir, "bridge.mjs")], {
    cwd: dir,
    env: { ...process.env, XINGCHI_BRIDGE_PORT: "0", XINGCHI_UPSTREAM: "http://127.0.0.1:1", XINGCHI_LOG: log },
    stdio: ["ignore", fd, fd], windowsHide: true,
  });
  closeSync(fd);
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
  });
  for (let i = 0; i < 100; i++) {
    const size = statSync(log).size;
    if (size > 0 && size !== limit + 1) break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(statSync(log).size < limit, "redirected log exceeded limit");
  assert.equal(readFileSync(log, "utf8").split("xingchi bridge on").length, 2);
});

test("bridge stream compatibility", async (t) => {
  const requests = [];
  const testLogDir = mkdtempSync(path.join(os.tmpdir(), "xingchi-bridge-log-"));
  const testLog = path.join(testLogDir, "bridge.log");
  const delayedWaiters = [];
  const stalledResolvers = [];
  const waitForStalled = () => new Promise((resolve) => stalledResolvers.push(resolve));
  const waitForDelayed = () => new Promise((resolve) => delayedWaiters.push(resolve));
  let abruptAttempts = 0;
  let retryHttpAttempts = 0;
  let upstreamModels = ["gpt-6.3-astra"];
  const upstream = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: upstreamModels.map((id) => ({ id })) }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ url: req.url, body, ua: req.headers["user-agent"] });
    if (body.input === "UA_FALLBACK" && req.headers["user-agent"] === "ZCode/1.0") {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "client_not_allowed", type: "forbidden" } }));
      return;
    }
    if (JSON.stringify(body.input).includes("WAIT_FOR_CANCEL")) {
      const resolve = stalledResolvers.shift();
      if (!resolve) throw new Error("missing stalled waiter");
      resolve(res);
      return;
    }
    if (body.input === "RETRY_HTTP") {
      retryHttpAttempts += 1;
      if (retryHttpAttempts === 1) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Billing service temporarily unavailable.", type: "billing_service_error" } }));
        return;
      }
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const payload = fixture(body);
    if (JSON.stringify(body.input).includes("SPLIT_CRLF")) {
      const framed = payload.replaceAll("\n", "\r\n");
      const split = framed.indexOf("data:") + 24;
      res.write(framed.slice(0, split));
      setTimeout(() => res.end(framed.slice(split)), 10);
    } else if (body.input === "ABRUPT_END") {
      // 第一次只发半截事件；桥必须丢弃它并重发，客户端不能看到半截 SSE。
      abruptAttempts += 1;
      if (abruptAttempts === 1) {
        const split = payload.indexOf("event: response.output_item.added");
        res.write(payload.slice(0, split));
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      res.end(payload);
    } else if (body.input === "DELAY_COMPLETION") {
      const split = payload.indexOf("event: response.completed");
      const ready = delayedWaiters.shift();
      if (!ready) throw new Error("missing delayed completion");
      const finish = () => {
        if (!res.writableEnded) res.end(payload.slice(split));
      };
      ready(finish);
      res.write(payload.slice(0, split));
    } else {
      res.end(payload);
    }
  });
  const upstreamPort = await listen(upstream);
  t.after(() => { upstream.closeAllConnections(); upstream.close(); rmSync(testLogDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 }); });
  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, [path.join(HERE, "bridge.mjs")], {
    cwd: HERE,
    env: {
      ...process.env,
      XINGCHI_BRIDGE_PORT: String(port),
      XINGCHI_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
      XINGCHI_API_KEY: "test-key",
      XINGCHI_TG_OFF: "1",
      XINGCHI_LOG: testLog,
      XINGCHI_RETRY_BACKOFF_MS: "0",
      XINGCHI_RETRY_JITTER_MS: "0",
      XINGCHI_MAX_BODY_BYTES: String(1024 * 1024),
      XINGCHI_MODEL: "gpt-6.3-astra",
      XINGCHI_ALLOWED_MODELS: "gpt-6.3-astra",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("bridge startup timed out")), 5000);
    child.once("error", reject);
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`bridge exited: ${code}`)); });
    child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
  });
  const post = (route, body) => fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", ...body }),
    signal: AbortSignal.timeout(60000),
  });

  await t.test("chat streaming exposes text through delta", async () => {
    const response = await post("/v1/chat/completions", { stream: true, messages: [{ role: "user", content: "hello" }] });
    const { events, done } = await readStream(response);
    assert.match(response.headers.get("content-type") || "", /^text\/event-stream/);
    const choices = events.flatMap((ev) => ev.choices || []);
    assert.equal(choices.map((choice) => choice.delta?.content || "").join(""), TEXT);
    assert.equal(choices[0].delta.role, "assistant");
    assert.ok(choices.every((choice) => !Object.hasOwn(choice, "message")));
    assert.equal(choices.at(-1).finish_reason, "stop");
    assert.equal(done, 1);
    assert.deepEqual(events.at(-1).usage, { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 });
  });

  await t.test("chat streaming exposes indexed tool deltas", async () => {
    const { events } = await readStream(await post("/v1/chat/completions", { stream: true, messages: [{ role: "user", content: "CALL_TOOLS" }] }));
    const choices = events.flatMap((ev) => ev.choices || []);
    const calls = choices.flatMap((choice) => choice.delta?.tool_calls || []);
    assert.deepEqual(calls.map((call) => call.index), [0, 1]);
    assert.deepEqual(calls.map((call) => call.function.name), ["get_weather", "get_time"]);
    assert.deepEqual(calls.map((call) => JSON.parse(call.function.arguments)), [{ city: "成都" }, { zone: "Asia/Shanghai" }]);
    assert.deepEqual(calls.map((call) => call.id), ["call_first", "call_second"]);
    assert.equal(choices.at(-1).finish_reason, "tool_calls");
  });

  await t.test("nonstream chat keeps its message shape", async () => {
    const response = await post("/v1/chat/completions", { stream: false, messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.object, "chat.completion");
    assert.equal(out.choices[0].message.content, TEXT);
    assert.equal(out.choices[0].finish_reason, "stop");
  });

  await t.test("chat conversion preserves compact text blocks and screenshots", async () => {
    const imageUrl = "data:image/png;base64,aGVsbG8=";
    const instruction = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools. Create a summary in <summary> tags.";
    await readStream(await post("/v1/chat/completions", {
      stream: true,
      messages: [
        { role: "system", content: [{ type: "text", text: "System instructions" }] },
        { role: "developer", content: [{ type: "text", text: "Keep the current task" }] },
        { role: "user", content: [{ type: "text", text: "请看截图" }, { type: "image_url", image_url: { url: imageUrl, detail: "low" } }] },
        { role: "assistant", content: [{ type: "text", text: "Previous answer" }] },
        { role: "user", content: [{ type: "text", text: instruction }] },
      ],
    }));
    const input = requests.at(-1).body.input;
    assert.deepEqual(input, [
      { role: "system", content: [{ type: "input_text", text: "System instructions" }] },
      { role: "developer", content: [{ type: "input_text", text: "Keep the current task" }] },
      { role: "user", content: [{ type: "input_text", text: "请看截图" }, { type: "input_image", image_url: imageUrl, detail: "low" }] },
      { role: "assistant", content: [{ type: "output_text", text: "Previous answer" }] },
      { role: "user", content: [{ type: "input_text", text: instruction }] },
    ]);
    assert.ok(!JSON.stringify(input).includes("[object Object]"));
  });

  await t.test("chat conversion preserves text tool results", async () => {
    await readStream(await post("/v1/chat/completions", {
      stream: true,
      messages: [
        { role: "assistant", tool_calls: [{ id: "call_test", type: "function", function: { name: "probe", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_test", content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] },
      ],
    }));
    assert.equal(requests.at(-1).body.input[1].output, "first\nsecond");
  });

  await t.test("chat conversion flattens a named tool choice", async () => {
    const response = await post("/v1/chat/completions", {
      messages: [{ role: "user", content: "CALL_TOOLS" }],
      tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object", properties: {} } } }],
      tool_choice: { type: "function", function: { name: "get_weather" } },
    });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.deepEqual(requests.at(-1).body.tool_choice, { type: "function", name: "get_weather" });
    assert.deepEqual(out.choices[0].message.tool_calls.map((call) => call.id), ["call_first", "call_second"]);
  });

  await t.test("collected failures return an error instead of success", async () => {
    for (const stream of [false, true]) {
      const response = await post("/v1/chat/completions", { stream, messages: [{ role: "user", content: "FAIL_RESPONSE" }] });
      assert.equal(response.status, 500);
      assert.match((await response.json()).error.message, /fixture upstream failure/);
    }
    const response = await post("/v1/responses", { stream: false, input: "FAIL_RESPONSE" });
    assert.equal(response.status, 500);
    assert.match((await response.json()).error.message, /fixture upstream failure/);
  });

  await t.test("streaming response.failed becomes an SSE error event", async () => {
    const response = await post("/v1/responses", { stream: true, input: "FAIL_RESPONSE" });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /^event: error$/m);
    assert.match(text, /fixture upstream failure/);
    assert.ok(!text.includes("response.output_text.delta"));
  });

  await t.test("routes only match exact paths", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/modelsXYZ`);
    assert.equal(response.status, 404);
  });

  await t.test("oversized request body is rejected with 413", async () => {
    const response = await post("/v1/responses", { stream: false, input: "x".repeat(1024 * 1024 + 100) });
    assert.equal(response.status, 413);
    assert.match((await response.json()).error.message, /too large/);
  });

  await t.test("missing model defaults to the model alias in the forwarded body", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(requests.at(-1).body.model, "gpt-6.3-astra");
  });

  await t.test("dynamic model list: /v1/models refresh updates allowed models", async () => {
    const first = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(first.status, 200);
    const firstData = await first.json();
    assert.deepEqual(firstData.data.map((m) => m.id), ["gpt-6.3-astra"]);
    const unknown = await post("/v1/responses", { stream: false, input: "hello", model: "gpt-5.6-luna" });
    assert.equal(unknown.status, 200);
    assert.equal(requests.at(-1).body.model, "gpt-6.3-astra");
    upstreamModels = ["gpt-6.3-astra", "gpt-6.1-sol"];
    const second = await fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(second.status, 200);
    await second.text();
    const fresh = await post("/v1/responses", { stream: false, input: "hello", model: "gpt-6.1-sol" });
    assert.equal(fresh.status, 200);
    assert.equal(requests.at(-1).body.model, "gpt-6.1-sol");
    upstreamModels = ["gpt-6.3-astra"];
  });

  await t.test("403 client_not_allowed retries once with the fallback UA", async () => {
    const response = await post("/v1/responses", { stream: false, input: "UA_FALLBACK" });
    assert.equal(response.status, 200);
    const uas = requests.filter((r) => r.body.input === "UA_FALLBACK").map((r) => r.ua);
    assert.equal(uas.length, 2);
    assert.equal(uas[0], "ZCode/1.0");
    assert.match(uas[1], /^Mozilla\/5\.0 /);
  });

  await t.test("rejects cross-origin requests and non-JSON content types", async () => {
    const crossOrigin = await fetch(`http://127.0.0.1:${port}/`, { headers: { Origin: "http://evil.example" } });
    assert.equal(crossOrigin.status, 403);
    const plain = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ messages: [] }),
    });
    assert.equal(plain.status, 415);
  });

  await t.test("rejects non-loopback Host header and null JSON bodies", async () => {
    const status = await new Promise((resolve, reject) => {
      const r = http.request(`http://127.0.0.1:${port}/`, { method: "GET", headers: { Host: "evil.example" } }, (resp) => {
        resp.resume();
        resp.on("end", () => resolve(resp.statusCode));
      });
      r.on("error", reject);
      r.end();
    });
    assert.equal(status, 403);
    const nullBody = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "null",
    });
    assert.equal(nullBody.status, 400);
  });

  await t.test("output limits preserve partial text and report length", async () => {
    const response = await post("/v1/chat/completions", { messages: [{ role: "user", content: "INCOMPLETE_RESPONSE" }] });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.choices[0].message.content, TEXT);
    assert.equal(out.choices[0].finish_reason, "length");
    const { events } = await readStream(await post("/v1/chat/completions", { stream: true, messages: [{ role: "user", content: "INCOMPLETE_RESPONSE" }] }));
    assert.equal(events.at(-1).choices[0].finish_reason, "length");
    const partial = await (await post("/v1/responses", { stream: false, input: "INCOMPLETE_RESPONSE" })).json();
    assert.equal(partial.status, "incomplete");
    assert.equal(partial.incomplete_details.reason, "max_output_tokens");
    assert.equal(partial.output_text, TEXT);
  });

  for (const [route, stream] of [["responses", true], ["responses", false], ["chat/completions", true]]) {
    await t.test(`client disconnect cancels ${route} before headers (stream=${stream})`, { timeout: 4000 }, async () => {
      const waiting = waitForStalled();
      const body = route === "responses" ? { input: "WAIT_FOR_CANCEL" } : { messages: [{ role: "user", content: "WAIT_FOR_CANCEL" }] };
      const request = http.request(`http://127.0.0.1:${port}/v1/${route}`, { method: "POST", agent: false, headers: { "Content-Type": "application/json" } });
      request.on("error", () => {}); // A deliberately cancelled request may report ECONNRESET.
      request.end(JSON.stringify({ ...body, stream }));
      const pending = await waiting;
      try {
        const closed = once(pending, "close", { signal: AbortSignal.timeout(1500) });
        request.destroy();
        await closed;
        assert.equal(pending.headersSent, false);
        assert.equal(child.exitCode, null);
      } finally {
        pending.destroy();
      }
    });
  }

  await t.test("client disconnect cancels a buffered active stream and leaves the next request intact", { timeout: 4500 }, async () => {
    const waiting = waitForStalled();
    const request = http.request(`http://127.0.0.1:${port}/v1/responses`, { method: "POST", headers: { "Content-Type": "application/json" } });
    const response = once(request, "response");
    request.end(JSON.stringify({ input: "WAIT_FOR_CANCEL", stream: true }));
    const pending = await waiting;
    try {
      pending.writeHead(200, { "Content-Type": "text/event-stream" });
      pending.write('data: {"type":"response.created"}\n\n');
      const [client] = await response;
      const closed = once(pending, "close", { signal: AbortSignal.timeout(1500) });
      client.destroy();
      await closed;
      const next = await post("/v1/responses", { stream: true, input: "hello" });
      assert.equal((await readStream(next)).events.at(-1).type, "response.completed");
    } finally {
      pending.destroy();
    }
  });

  await t.test("concurrent cancellation leaves an independent stream intact", { timeout: 5000 }, async () => {
    const waiting = waitForStalled();
    const delayed = waitForDelayed();
    const request = http.request(`http://127.0.0.1:${port}/v1/responses`, { method: "POST", headers: { "Content-Type": "application/json" } });
    request.on("error", () => {});
    request.end(JSON.stringify({ input: "WAIT_FOR_CANCEL", stream: true }));
    const pending = await waiting;
    let finishDelayed;
    try {
      const active = await post("/v1/responses", { stream: true, input: "DELAY_COMPLETION" });
      finishDelayed = await delayed;
      const closed = once(pending, "close", { signal: AbortSignal.timeout(1500) });
      request.destroy();
      await closed;
      finishDelayed();
      assert.equal((await readStream(active)).events.at(-1).type, "response.completed");
    } finally {
      pending.destroy();
      finishDelayed?.();
    }
  });

  await t.test("mid-stream upstream cut is retried before any SSE reaches the client", async () => {
    const response = await post("/v1/responses", { stream: true, input: "ABRUPT_END" });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /response.output_text.delta/);
    assert.match(text, /response.completed/);
    assert.equal((text.match(/^event: response\.output_item\.added/gm) || []).length, 1);
    assert.equal(abruptAttempts, 2);
    assert.ok(child.exitCode === null, "bridge process must stay alive after a mid-stream cut");
  });

  await t.test("temporary upstream HTTP errors are retried", async () => {
    const response = await post("/v1/responses", { stream: false, input: "RETRY_HTTP" });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.status, "completed");
    assert.equal(retryHttpAttempts, 2);
  });

  await t.test("Responses streaming buffers text until upstream completion", { timeout: 5000 }, async () => {
    const delayed = waitForDelayed();
    const responsePromise = post("/v1/responses", { stream: true, input: "DELAY_COMPLETION" });
    const finishDelayed = await delayed;
    finishDelayed();
    const response = await responsePromise;
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /response.output_text.delta/);
    assert.match(text, /response.completed/);
  });

  await t.test("Responses streaming preserves upstream text events", async () => {
    const { events } = await readStream(await post("/v1/responses", { stream: true, input: "hello" }));
    assert.equal(events.filter((ev) => ev.type === "response.output_text.delta").map((ev) => ev.delta).join(""), TEXT);
    assert.equal(events.at(-1).type, "response.completed");
  });

  await t.test("split CRLF SSE events remain compatible", async () => {
    const chat = await readStream(await post("/v1/chat/completions", { stream: true, messages: [{ role: "user", content: "SPLIT_CRLF" }] }));
    assert.equal(chat.events.flatMap((ev) => ev.choices || []).map((choice) => choice.delta?.content || "").join(""), TEXT);
    const responses = await readStream(await post("/v1/responses", { stream: true, input: "SPLIT_CRLF" }));
    assert.equal(responses.events.at(-1).type, "response.completed");
    assert.equal(responses.events.filter((ev) => ev.type === "response.output_text.delta").map((ev) => ev.delta).join(""), TEXT);
  });
  assert.ok(requests.every((request) => request.url === "/v1/responses" && request.body.stream === true));
});
