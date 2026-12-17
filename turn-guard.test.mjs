import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { compactResponses, countTurns, DEFAULTS } from "./turn-guard.mjs";

const FOOTER = "## 续跑要求\n" +
  "请直接基于上述摘要与紧随其后的最近完整上下文无缝继续当前任务；已完成的部分不要重做，" +
  "不要向用户提及本次网关自动压缩。\n</turn-guard>";

function history(turns, text = "progress") {
  return {
    instructions: "Keep the top-level task instructions.",
    prompt_cache_key: "guard-test",
    input: [
      { role: "system", content: "Initial system instructions" },
      { type: "message", role: "developer", content: [{ type: "input_text", text: "Initial developer instructions" }] },
      { role: "user", content: "Original task" },
      ...Array.from({ length: turns }, (_, i) => [
        { role: "assistant", content: `Step ${i}: ${text}` },
        { role: "user", content: `Continue ${i}: ${text}` },
      ]).flat(),
    ],
  };
}

function digestText(result) {
  return result.body.input.find((item) => item.role === "user" && Array.isArray(item.content)).content[0].text;
}

test("truncated digests retain the continuation requirements within the character budget", () => {
  const body = history(86, "Long history detail. ".repeat(100));
  for (const maxDigestChars of [256, 512, DEFAULTS.maxDigestChars]) {
    const result = compactResponses(body, { maxDigestChars });
    const digest = digestText(result);
    assert.ok(digest.length <= maxDigestChars, `digest exceeds ${maxDigestChars} characters`);
    assert.match(digest, /^<turn-guard epoch="1" folded_turns="1\.\.55" kept_turns="31">\n/);
    assert.ok(digest.endsWith(FOOTER), `continuation requirements missing at ${maxDigestChars} characters`);
  }
});

test("folded JSONL retention keeps the newest file across epochs", (t) => {
  const dumpDir = mkdtempSync(path.join(tmpdir(), "xingchi-folded-"));
  t.after(() => rmSync(dumpDir, { recursive: true, force: true }));
  for (let day = 1; day <= 20; day++) {
    const date = String(day).padStart(2, "0");
    writeFileSync(path.join(dumpDir, `folded-e9-2020-01-${date}T00-00-00-000Z.jsonl`), "{}\n");
  }
  const result = compactResponses(history(86), { dumpDir });
  assert.ok(existsSync(result.dump.file));
  assert.equal(readdirSync(dumpDir).length, 20);
  assert.ok(!existsSync(path.join(dumpDir, "folded-e9-2020-01-01T00-00-00-000Z.jsonl")));
});

test("two folds at the same time never overwrite each other", (t) => {
  const dumpDir = mkdtempSync(path.join(tmpdir(), "xingchi-collision-"));
  t.after(() => rmSync(dumpDir, { recursive: true, force: true }));
  t.mock.method(Date.prototype, "toISOString", () => "2026-12-14T01:02:03.004Z");
  const first = compactResponses(history(86, "one"), { dumpDir });
  const second = compactResponses(history(86, "two"), { dumpDir });
  assert.notEqual(first.dump.file, second.dump.file);
  assert.equal(readdirSync(dumpDir).length, 2);
});

test("a long digest keeps the complete path and the continuation footer", (t) => {
  const dumpDir = mkdtempSync(path.join(tmpdir(), "xingchi-path-"));
  t.after(() => rmSync(dumpDir, { recursive: true, force: true }));
  const result = compactResponses(history(86, "detail ".repeat(100)), { dumpDir, maxDigestChars: 512 });
  const digest = digestText(result);
  assert.ok(digest.includes(result.dump.file));
  assert.ok(digest.length <= 512);
  assert.ok(digest.endsWith(FOOTER));
});

test("budgets too small for complete digest markup and requirements skip compaction", () => {
  const body = history(86);
  const original = structuredClone(body);
  for (const maxDigestChars of [0, 64]) {
    assert.equal(compactResponses(body, { maxDigestChars }), null);
  }
  assert.deepEqual(body, original);
});

test("folded system and developer messages retain their original roles and content outside the digest", () => {
  const body = history(86);
  const foldedSystem = {
    type: "message",
    role: "system",
    content: [{ type: "input_text", text: "<system-reminder>Keep this instruction intact.</system-reminder>" }],
  };
  const foldedDeveloper = { role: "developer", content: "Keep this developer instruction intact. ".repeat(100) };
  const tailSystem = { role: "system", content: "Recent system instruction" };
  body.input.splice(6, 0, foldedSystem);
  body.input.splice(12, 0, foldedDeveloper);
  body.input.splice(body.input.length - 1, 0, tailSystem);
  const original = structuredClone(body);

  const result = compactResponses(body, { maxDigestChars: 512 });
  const directives = body.input.filter((item) => item.role === "system" || item.role === "developer");
  assert.deepEqual(result.body.input.filter((item) => item.role === "system" || item.role === "developer"), directives);
  for (const item of directives) assert.ok(result.body.input.includes(item));
  assert.deepEqual(result.body.input.slice(0, 3), body.input.slice(0, 3));
  assert.equal(result.body.instructions, body.instructions);
  assert.equal(result.body.prompt_cache_key, "guard-test-tg1");
  assert.ok(result.body.input.indexOf(foldedSystem) < result.body.input.indexOf(tailSystem));
  assert.ok(!digestText(result).includes(foldedSystem.content[0].text));
  assert.ok(!digestText(result).includes(foldedDeveloper.content));
  assert.deepEqual(body, original);
});

test("default turn budget and fixed compaction epochs remain intact", () => {
  const atLimit = history(DEFAULTS.maxTurns);
  assert.equal(compactResponses(atLimit), null);
  assert.equal(compactResponses(history(86), { enabled: false }), null);
  for (const [turns, epoch] of [[86, 1], [140, 1], [141, 2]]) {
    const body = history(turns);
    const result = compactResponses(body);
    assert.equal(result.totalTurns, turns);
    assert.equal(result.epoch, epoch);
    assert.equal(result.cutTurns, epoch * (DEFAULTS.maxTurns - DEFAULTS.keepRecentTurns));
    assert.equal(result.keptTurns, turns - result.cutTurns);
    assert.equal(countTurns(result.body.input), result.keptTurns);
    assert.ok(result.keptTurns <= DEFAULTS.maxTurns);
    assert.deepEqual(result.body.input.slice(0, 3), body.input.slice(0, 3));
    assert.equal(result.body.instructions, body.instructions);
    assert.ok(digestText(result).endsWith(FOOTER));
  }
});

for (const [callType, outputType] of [
  ["function_call", "function_call_output"],
  ["custom_tool_call", "custom_tool_call_output"],
]) {
  test(`${callType} boundaries retain complete recent pairs and fold delayed old outputs`, () => {
    const body = history(0);
    for (let i = 0; i < 8; i++) {
      body.input.push(
        { type: "reasoning", summary: [{ type: "summary_text", text: `Reason ${i}` }] },
        { role: "assistant", content: `Step ${i}` },
        { type: callType, call_id: `call_${i}`, name: "test_tool", arguments: "{}", input: "{}" },
      );
      if (i !== 4) body.input.push({ type: outputType, call_id: `call_${i}`, output: `Result ${i}` });
      if (i === 5) body.input.push({ type: outputType, call_id: "call_4", output: "Delayed old result" });
      body.input.push({ role: "user", content: `Continue ${i}` });
    }
    const result = compactResponses(body, { maxTurns: 6, keepRecentTurns: 2 });
    assert.equal(result.totalTurns, 8);
    assert.equal(result.cutTurns, 5);
    assert.equal(result.keptTurns, 3);
    assert.equal(countTurns(result.body.input), 3);
    assert.deepEqual(result.body.input.filter((item) => item.type === callType).map((item) => item.call_id), ["call_5", "call_6", "call_7"]);
    assert.deepEqual(result.body.input.filter((item) => item.type === outputType).map((item) => item.call_id), ["call_5", "call_6", "call_7"]);
    const expectedTail = body.input.slice(body.input.findIndex((item) => item.type === "reasoning" && item.summary[0].text === "Reason 5") - 1)
      .filter((item) => item.call_id !== "call_4");
    assert.deepEqual(result.body.input.slice(4), expectedTail);
  });
}
