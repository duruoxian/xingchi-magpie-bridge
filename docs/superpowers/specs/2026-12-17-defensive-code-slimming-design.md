# Defensive Code Slimming Design

**Date:** 2026-12-17
**Project:** `xingchi-magpie-bridge`
**Decision:** Conservative deduplication across the current working tree

## Goal

Reduce unnecessary defensive-programming bulk and repeated control flow without changing any existing user-facing capability, API contract, configuration surface, or operational command. The current uncommitted working tree is the baseline; existing changes must be preserved rather than reset or replaced.

## Current baseline

- `npm test` passes: 38 tests, 0 failures.
- `bridge.mjs` contains the main bridge, protocol conversion, retry logic, full-response buffering, route checks, and error handling.
- `turn-guard.mjs` contains turn compaction and folded-history persistence.
- `checkin.mjs`, `index.mjs`, `login.mjs`, and `switch-to-bridge.mjs` implement check-in, plugin supervision, browser login, and Magpie provider switching.
- `config.json`, logs, folded history, credentials, external Magpie state, and live check-in state are user data or external state and are out of scope for tests and edits.

## Design

### 1. Bridge stream and retry flow

Consolidate repeated mechanics while keeping domain decisions explicit:

- Share the SSE line/event scanning mechanics used by `collectResponses` and `readCompleteSse`; retain separate collection outputs (parsed Chat-compatible result versus original complete SSE bytes).
- Consolidate the nearly identical retry loops in `completeResponsesWithRetry` and `completeSseWithRetry` behind a small collector callback or equivalent focused helper. Keep retry eligibility, error status mapping, attempt accounting, heartbeat/headers callbacks, and client-abort behavior unchanged.
- Keep HTTP-status transient errors and network/stream failures distinguishable. If matching logic is shared, use explicit categories rather than a broad regex that accidentally retries permanent errors.

### 2. Configuration and small repeated flows

- Leave optional-config parsing unchanged in this refactor: the bridge/plugin silently fall back on malformed or missing JSON while the switch utility fails fast, so unifying those paths would alter operational behavior. Focus on same-contract duplication instead.
- In `checkin.mjs`, consolidate the 401 → refresh once → retry same request flow for status and check-in. Preserve refresh-token rotation, atomic save, final error outcomes, and the rule that the check-in POST is not repeated when already claimed.
- Only introduce helpers when they remove actual duplication and keep the runtime path easier to follow. Do not build a generic defensive framework.

### 3. Invariants that must not change

- Routes and response contracts for `/`, `/v1/models`, `/v1/usage`, `/v1/responses`, and `/v1/chat/completions`.
- Chat/Responses conversion, forced upstream streaming, tool/image handling, model discovery and fallback, UA retry, bounded retry, turn-limit rescue, optional watermark stripping, and non-stream response compatibility.
- Loopback bind and Host/Origin checks; request content-type/JSON/body-size checks; upstream and output buffer limits.
- Client-disconnect cancellation; do not expose partial upstream SSE before a terminal event; do not write a second HTTP header after streaming headers have been sent.
- Turn-guard digest limits, system/developer instruction preservation, complete recent tool pairs, prompt-cache epoch behavior, and folded-history persistence/retention safeguards.
- Check-in schedule semantics, JWT refresh-once behavior, login workflow, plugin supervision, and provider switch rollback.
- Node >=22, zero runtime dependencies, package allowlist, and third-party notices.

## Scope and exclusions

Included: runtime source modules and only the tests/docs needed to preserve behavior. The primary cleanup targets are repeated bridge SSE/retry mechanics and the duplicated check-in refresh flow. Other modules are changed only when a clear, low-risk duplication is found. Config loading is not changed because normalizing malformed-config behavior would change the current operating contract.

Excluded: feature changes, new dependencies, route/config/CLI renames, deleting safeguards, changing retry/backoff/buffer defaults, external API calls, live Magpie operations, editing the user's personal config or credential files, and modifying logs or folded history.

## Verification

1. Run the existing Node test suite before changes (baseline: 38/38 passing) and after each cohesive refactor.
2. Add or update focused regression tests for shared SSE parsing/retry behavior and check-in refresh behavior using mocks/local fixtures only.
3. Run `npm test`, `git diff --check`, package metadata/clean-install checks already in the suite, and inspect the final diff for behavioral or scope creep.
4. Do not run login, check-in against the live site, provider switching, or any operation that mutates external Magpie state.

## Acceptance criteria

- All existing behavior listed above remains available with the same interfaces and defaults.
- The existing test suite and added regression tests pass.
- Repeated control flow is measurably reduced without introducing a generalized abstraction layer.
- No personal configuration, credentials, logs, folded conversations, or external Magpie settings are changed.
- The resulting diff preserves all pre-existing uncommitted work and only adds the focused refactor/tests/docs required by this design.
