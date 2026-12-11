import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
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

test("bridge stream compatibility", async (t) => {
  const requests = [];
  let finishDelayed;
  const upstream = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ url: req.url, body });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const payload = fixture(body);
    if (body.input === "DELAY_COMPLETION") {
      const split = payload.indexOf("event: response.completed");
      finishDelayed = () => res.end(payload.slice(split));
      res.write(payload.slice(0, split));
    } else {
      res.end(payload);
    }
  });
  const upstreamPort = await listen(upstream);
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const reservation = http.createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, [path.join(HERE, "bridge.mjs")], {
    cwd: HERE,
    env: { ...process.env, XINGCHI_BRIDGE_PORT: String(port), XINGCHI_UPSTREAM: `http://127.0.0.1:${upstreamPort}`, XINGCHI_API_KEY: "test-key", XINGCHI_TG_OFF: "1" },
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
  });

  await t.test("chat streaming exposes text through delta", async () => {
    const { events, done } = await readStream(await post("/v1/chat/completions", { stream: true, messages: [{ role: "user", content: "hello" }] }));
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

  await t.test("Responses streaming delivers text before upstream completion", { timeout: 5000 }, async () => {
    try {
      const response = await post("/v1/responses", { stream: true, input: "DELAY_COMPLETION" });
      assert.equal(response.status, 200);
      const reader = response.body.getReader();
      const first = await reader.read();
      const text = new TextDecoder().decode(first.value);
      assert.match(text, /response.output_text.delta/);
      assert.ok(!text.includes("response.completed"));
      finishDelayed();
      let rest = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        rest += new TextDecoder().decode(value);
      }
      assert.match(rest, /response.completed/);
    } finally {
      finishDelayed?.();
    }
  });

  await t.test("Responses streaming preserves upstream text events", async () => {
    const { events } = await readStream(await post("/v1/responses", { stream: true, input: "hello" }));
    assert.equal(events.filter((ev) => ev.type === "response.output_text.delta").map((ev) => ev.delta).join(""), TEXT);
    assert.equal(events.at(-1).type, "response.completed");
  });
  assert.ok(requests.every((request) => request.url === "/v1/responses" && request.body.stream === true));
});
