import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkin, loadPanel, status } from "./checkin.mjs";

function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function panelFile(t, panel) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "xingchi-checkin-"));
  const file = path.join(dir, "panel.json");
  const previous = process.env.XINGCHI_PANEL_FILE;
  process.env.XINGCHI_PANEL_FILE = file;
  writeFileSync(file, JSON.stringify(panel), "utf8");
  t.after(() => {
    if (previous === undefined) delete process.env.XINGCHI_PANEL_FILE;
    else process.env.XINGCHI_PANEL_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  return file;
}

function requestInfo(url, init = {}) {
  return {
    url: String(url),
    method: init.method || "GET",
    authorization: init.headers?.authorization || "",
  };
}

test("status refreshes an expired session once and retries the GET", async (t) => {
  const file = panelFile(t, { base: "https://panel.test", accessToken: "old", refreshToken: "refresh-1" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(requestInfo(url, init));
    if (calls.length === 1) return response({ code: 1, message: "expired" }, 401);
    if (calls.length === 2) return response({ code: 0, data: { access_token: "new", refresh_token: "refresh-2", expires_in: 120 } });
    return response({ code: 0, data: { enabled: true, claimed_today: true, total_count: 4 } });
  });

  const result = await status(loadPanel());

  assert.equal(result.outcome, "ok");
  assert.equal(result.state.total_count, 4);
  assert.deepEqual(calls.map(({ method, authorization }) => [method, authorization]), [
    ["GET", "Bearer old"],
    ["POST", ""],
    ["GET", "Bearer new"],
  ]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).refreshToken, "refresh-2");
});

test("check-in refreshes a POST once and retries it with the rotated token", async (t) => {
  panelFile(t, { base: "https://panel.test", accessToken: "old", refreshToken: "refresh-1" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(requestInfo(url, init));
    if (calls.length === 1) return response({ code: 0, data: { enabled: true, claimed_today: false, amount: 2 } });
    if (calls.length === 2) return response({ code: 1, message: "expired" }, 401);
    if (calls.length === 3) return response({ code: 0, data: { access_token: "new", refresh_token: "refresh-2", expires_in: 120 } });
    return response({ code: 0, data: { amount: 2, status: { claimed_today: true, total_count: 5 } } });
  });

  const result = await checkin(loadPanel());

  assert.equal(result.outcome, "claimed");
  assert.equal(result.amount, 2);
  assert.deepEqual(calls.map(({ method, authorization }) => [method, authorization]), [
    ["GET", "Bearer old"],
    ["POST", "Bearer old"],
    ["POST", ""],
    ["POST", "Bearer new"],
  ]);
});

test("refresh failure returns no-token without retrying the original request", async (t) => {
  panelFile(t, { base: "https://panel.test", accessToken: "old", refreshToken: "refresh-1" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(requestInfo(url, init));
    return response({ code: 1, message: "refresh expired" }, 401);
  });

  const result = await status(loadPanel());

  assert.equal(result.outcome, "no-token");
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/auth\/refresh$/);
});

test("already-claimed state never sends a check-in POST", async (t) => {
  panelFile(t, { base: "https://panel.test", accessToken: "old", refreshToken: "refresh-1" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(requestInfo(url, init));
    return response({ code: 0, data: { enabled: true, claimed_today: true, total_count: 9 } });
  });

  const result = await checkin(loadPanel());

  assert.equal(result.outcome, "done");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
});
