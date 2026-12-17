# Defensive Code Slimming Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce repeated defensive-programming code across the Xingchi bridge without changing existing functionality, interfaces, defaults, or safety boundaries.

**Architecture:** Keep the existing modules and runtime flow. Share only the duplicated SSE event scanner and the two response-completion retry loops, and unify the check-in refresh-once request flow; leave configuration loading unchanged because malformed-config behavior differs today. Keep HTTP/network error categories distinct and preserve all existing cancellation and completion semantics.

**Tech Stack:** Node.js >=22, ESM, built-in `node:test`, built-in HTTP(S)/fetch; zero runtime dependencies.

**Spec:** `docs/superpowers/specs/2026-12-17-defensive-code-slimming-design.md`

## Global Constraints

- Preserve the current dirty working tree; do not reset, overwrite, or discard pre-existing changes.
- Preserve all routes, response shapes, configuration keys/defaults, CLI commands, and documented functionality.
- Keep loopback binding and Host/Origin checks, JSON/body limits, upstream/output limits, cancellation, retry budget, and complete-SSE-before-forwarding behavior.
- Preserve turn-guard instructions/tool pairs, dump persistence and retention safeguards, check-in semantics, login, plugin supervision, and switch rollback.
- Do not edit personal `config.json`, credentials, logs, folded history, or external Magpie state; do not contact live Xingchi services.
- Keep Node >=22 and zero runtime dependencies; preserve package allowlist and third-party notices.

## Review Focus

- SSE parser must process CRLF, multi-line chunks, `[DONE]`, malformed/non-data lines, and terminal events without losing terminal JSON; test both parsed Chat collection and complete raw SSE collection in Task 1.
- Retry consolidation must not retry permanent response failures, must preserve retry-state/UA/compaction mutations, and must return the same status/error mapping; test transient, permanent, and aborted outcomes in Task 2.
- Check-in refresh must refresh at most once per request and retry the same operation with rotated credentials; test 401 success/failure for both GET and POST using a mocked fetch in Task 3.
- Missing/malformed config behavior must remain unchanged in this refactor because the bridge/plugin and switch utility intentionally differ today; verify no config-loading code or fixtures are changed during Task 5 diff review.
- Turn-guard compaction must still preserve instructions, tool call/output pairs, and dump retention while the bridge internals change; run the existing `turn-guard.test.mjs` suite in Task 5.

---

### Task 1: Share Responses SSE scanning mechanics

**Files:**
- Modify: `bridge.mjs:212-221, 283-363`
- Modify: `bridge.test.mjs`

**Interfaces:**
- Produces: a private `scanResponsesSse(upstreamRes, onEvent, maxBytes)` helper that awaits the upstream async iterable, incrementally decodes UTF-8, extracts `data:` events, ignores blank/`[DONE]`/malformed payloads as today, checks response errors before invoking the callback, enforces the existing byte limit, and reports whether a terminal event was observed.
- Existing `collectResponses` continues returning `{ final, text, toolCalls }`.
- Existing `readCompleteSse` continues returning the exact buffered SSE `Buffer`.

- [ ] **Step 1: Add focused tests for split event boundaries and CRLF**

Add tests to the mock upstream in `bridge.test.mjs` that split one JSON event across chunks and use CRLF framing; assert parsed Chat text/tool output remains correct and Responses streaming preserves all original bytes/events after terminal completion.

- [ ] **Step 2: Run the focused bridge test and verify the regression is exposed**

Run: `node --test --test-timeout=60000 bridge.test.mjs`
Expected: the new edge-case test fails against the current duplicated scanners or demonstrates the shared helper contract once the refactor is staged; do not change production code before recording the failing assertion.

- [ ] **Step 3: Implement `scanResponsesSse(upstreamRes, onEvent)` in `bridge.mjs`**

Move line buffering, UTF-8 decoding, error-event detection, and terminal-event detection into one helper. Leave consumer-specific accumulation in the callbacks. Preserve the existing maximum-buffer checks in each consumer or pass an explicit byte-limit callback/value so no response path loses its limit.

- [ ] **Step 4: Run bridge tests and verify both consumers**

Run: `node --test --test-timeout=60000 bridge.test.mjs`
Expected: all existing and new bridge tests pass, including split chunks, CRLF, response failure, incomplete stream, and raw SSE preservation.

---

### Task 2: Consolidate completed-response retry loops

**Files:**
- Modify: `bridge.mjs:664-726`
- Modify: `bridge.test.mjs`

**Interfaces:**
- Produces: a private `completeWithRetry(pathAndQuery, bodyObj, key, options, collect)` helper.
- `collect` is an async function receiving `up.res` and returning either `{ collected }` or `{ sse }`-style consumer data. Keep exported surface unchanged (all affected functions remain private).
- `completeResponsesWithRetry` and `completeSseWithRetry` remain thin wrappers preserving their current return shapes.

- [ ] **Step 1: Add regression assertions for retry outcome classes**

Extend bridge integration tests to assert: transient HTTP error retries within the configured budget; permanent `response.failed` returns HTTP 500 without retry; an aborted client does not retry; the final attempt count and returned event/JSON shape remain unchanged.

- [ ] **Step 2: Run focused bridge tests before implementation**

Run: `node --test --test-timeout=60000 bridge.test.mjs`
Expected: all old behavior passes; new tests pin the existing behavior and will catch any incorrect unified retry policy.

- [ ] **Step 3: Implement the shared `completeWithRetry` loop**

Move the common attempt loop, `postUpstream` call, on-headers callback, collection call, retryability decision, delay, and return/error state into the helper. Keep HTTP status classification (`isTransientFailure`) distinct from transport/stream classification (`isRetryableStreamError`). Do not change retry defaults, status mapping, or `retryState` mutation.

- [ ] **Step 4: Run bridge tests and verify retry and cancellation behavior**

Run: `node --test --test-timeout=60000 bridge.test.mjs`
Expected: all bridge tests pass, including UA fallback, turn-limit rescue, buffered stream retry, transient status retry, permanent failures, and disconnect cancellation.

---

### Task 3: Consolidate check-in refresh-once request flow

**Files:**
- Modify: `checkin.mjs:52-133`
- Create: `checkin.test.mjs`
- Modify: `package.json` only if test script must explicitly include the new test (prefer default `node --test` discovery).

**Interfaces:**
- Produces: private `requestWithRefresh(p, pth, options)` that calls `panelRequest`, refreshes only after HTTP 401, and retries the exact same request at most once.
- `status` and `checkin` keep their current public signatures and outcome objects.

- [ ] **Step 1: Create mocked-fetch tests for GET and POST refresh behavior**

Add `node:test` cases using temporary `XINGCHI_PANEL_FILE`, mocked `globalThis.fetch`, and dynamically imported `checkin.mjs`: (a) status 401 → refresh success → GET retry success; (b) check-in POST 401 → refresh success → POST retried once with rotated access token; (c) refresh failure returns current no-token/error outcome and does not retry original request again; (d) already-claimed state never sends POST.

- [ ] **Step 2: Run check-in tests and verify expected failing behavior**

Run: `node --test checkin.test.mjs`
Expected: initial tests expose the duplicated flow/current lack of isolation helpers, not a live-network dependency; ensure fetch is restored and temp files removed in `t.after`.

- [ ] **Step 3: Implement `requestWithRefresh(p, pth, options)` in `checkin.mjs`**

Use the helper in both `status` and `checkin`. Preserve one refresh and one retry maximum, the existing refresh persistence/rotation behavior, the `CHECKIN_ALREADY_CLAIMED` outcome, and the current messages/status values.

- [ ] **Step 4: Run check-in tests**

Run: `node --test checkin.test.mjs`
Expected: all four mocked cases pass and no network request escapes the mock.

---

### Task 4: Full-suite and scope verification

**Files:**
- Review: all modified source and test files

**Interfaces:**
- No runtime interface changes.

- [ ] **Step 1: Run the full suite**

Run: `npm test`
Expected: all existing plus new tests pass; zero failures, skipped tests, or live network calls.

- [ ] **Step 2: Check patch formatting and changed-file scope**

Run: `git diff --check` and `git status --short`.
Expected: no whitespace errors; only intended runtime/test/docs changes are added to the pre-existing dirty worktree; user config, logs, and folded history remain untouched.

- [ ] **Step 3: Review final behavior diff**

Inspect `git diff` and confirm: no route/config/CLI/default changes; no removed safety boundaries; no secrets in logs; and helpers reduce duplicate branches without introducing a generic framework.

- [ ] **Step 4: Report verification and limitations**

List changed source/tests, full test count, any tests not run, and confirm that login/check-in against the live service and Magpie provider switching were intentionally not executed.
