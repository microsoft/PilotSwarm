# Implementation Report: Fail Closed on Pre-Send Status Read Errors (Issue #435)

**Status:** Implemented and Approved  
**Issue:** `microsoft/PilotSwarm#435`  
**Branch:** `waldemort/issue-435-sendandwait-can-return-an-earlier-reply`  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

`PilotSwarmClient._syncTurnCursors` now retries `getStatus` briefly (`50 ms`, `150 ms`) with `AbortSignal` support and rethrows before enqueueing on persistent failure. A new unit suite verifies 6 regression cases that fail on `origin/main` plus the `NotFound` control case. Round 1 adversarial review approved the change with zero blockers.

## Summary of Changes

| File | Change | Why |
|---|---|---|
| `packages/sdk/src/client.ts` | Added `SYNC_TURN_CURSORS_RETRY_DELAYS_MS`, `sleepWithAbort`, strict retry-then-throw in `_syncTurnCursors`, signal forwarding in `_startAndWait`, and accurate comments in `resumeSession` and `_syncTurnCursors`. | `duroxide` `getStatus` returns `{ status: "NotFound", customStatusVersion: 0 }` without throwing. Swallowing errors hid real read failures and let stale cursors return an earlier reply. |
| `packages/sdk/test/unit/client-sync-turn-cursors.test.mjs` | Added 7 unit tests (6 regression tests and 1 `NotFound` control test). | Proves transient recovery, persistent fail-before-enqueue on `sendAndWait` and `send`, `resumeSession` safety, abort handling, corrupt JSON handling, and `NotFound` zero cursors. |
| `docs/botdocs/issue-435/{design-spec,impl-spec,test-spec,implementation-report}.md` | Added the four issue documents. | Documents design, ordered implementation steps, targeted test plan, compatibility evidence, and review outcomes. |

## Deviations from Specifications

1. Added one `throwIfAborted(signal, abortMessage)` check after the retry loop in `_syncTurnCursors` so a signal that aborts while `getStatus` is in flight still stops before enqueue.
2. Updated `design-spec.md` and `impl-spec.md` after Round 1 review to align the Step 3 code snippet and refine the `lastOrchestrationId` wording. Corrected the reason for deferring `WebPilotSwarmSession._seedTurnCursors` to a follow-up.

## Verification and Test Results

### TDD Red Phase (Before Fix on `f7e250c36`)

Running `node --test --test-reporter=tap packages/sdk/test/unit/client-sync-turn-cursors.test.mjs` before editing `client.ts` produced `1 passed, 6 failed`:

- Cases 1 and 4 returned `"earlier reply"` instead of `"fresh reply"`.
- Cases 2, 3, 5, and 6 resolved or enqueued instead of rejecting.
- Case 7 (`NotFound` control) passed.

### Final Merged-Head Runs (`origin/main` `f7e250c36`)

All commands ran in `/workspace/tasks/pilotswarm-issue-435` with Node `24.22.1` and `PG*` / `AZURE_*` variables unset:

| Command | Result | Counts |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk` | Passed | 0 errors |
| `npm run lint --workspace=pilotswarm-sdk` | Passed | 0 errors |
| `node --test packages/sdk/test/unit/client-sync-turn-cursors.test.mjs` | Passed | 7 passed, 0 failed |
| `node --test packages/sdk/test/unit/client-lineage-restoration.test.mjs` | Passed | 35 passed, 0 failed |
| `node --test packages/sdk/test/unit/session-agent-binding-lifecycle.test.mjs` | Passed | 40 passed, 0 failed |
| `node node_modules/vitest/vitest.mjs run packages/sdk/test/local/client-wait-status.test.js packages/sdk/test/local/session-proxy-config.test.js packages/sdk/test/local/cancel-pending-message.test.js` | Passed | 3 files, 24 passed, 0 failed |
| `node scripts/check-repository-privacy.mjs` | Passed | 3,221 indexed files, 0 findings |

## Review Rounds

### Round 1 — Approved (`cae1c484c`)

Verdict: `approved` (0 blockers, 1 important follow-up, 6 minor notes). Product and test code stayed byte-identical to the reviewed commit; documentation accuracy notes were updated in `design-spec.md` and `impl-spec.md`, and code cleanups were recorded as follow-ups.

| # | Severity | Finding | Action Taken |
|---|---|---|---|
| 1 | Important | `WebPilotSwarmSession._seedTurnCursors` carries the same stale-reply defect, and `design-spec.md` gave an inaccurate reason for leaving it out. | Corrected the rationale in `design-spec.md` and recorded the web-client fix as a follow-up. |
| 2 | Minor | Comment in untouched `web-client.ts` now misdescribes the direct client and `NotFound` behavior. | Recorded in the `WebPilotSwarmSession` follow-up so both land together. |
| 3 | Minor | `leaves lastOrchestrationId unset` is true only on a fresh handle; reused handles keep their previous value. | Updated wording in `design-spec.md` to `leaves lastOrchestrationId unchanged (unset on a fresh handle)`. |
| 4 | Minor | An already-aborted signal now throws before enqueue rather than inside `_waitForTurnResult`. | Documented in the PR description for reviewer visibility. |
| 5 | Minor | The `typeof getStatus !== "function"` guard exists only for partial test doubles. | Recorded as a minor follow-up to add an inline comment or tighten partial test doubles in a separate cleanup. |
| 6 | Minor | `NotFound` control test asserts `statusCalls.length === 2`, coupling to `_ensureOrchestrationAndSend`'s terminal-state read. | Recorded as a minor follow-up to count pre-start sync reads directly. |
| 7 | Minor | `impl-spec.md` Step 3 snippet omitted the post-loop `throwIfAborted`. | Updated `impl-spec.md` Step 3 snippet to match `client.ts`. |

## Compatibility

No existing test was edited or deleted, and no existing public surface, SDK export, method signature, option, event type, stored schema, or orchestration version changed.

Verification commands run against `origin/main` (`f7e250c36`):

```bash
git diff --stat origin/main...HEAD
git diff --stat origin/main...HEAD -- packages/sdk/test
git diff origin/main...HEAD -- packages/sdk/test
```

Observed results:

- `git diff --stat origin/main...HEAD` lists only `packages/sdk/src/client.ts`, the new test file `packages/sdk/test/unit/client-sync-turn-cursors.test.mjs`, and the four Markdown files under `docs/botdocs/issue-435/`.
- `git diff --stat origin/main...HEAD -- packages/sdk/test` shows only the newly added file `packages/sdk/test/unit/client-sync-turn-cursors.test.mjs` (`1 file changed, 312 insertions(+)`, `0` deletions, `0` modified existing test files).

## Changelog entry

- **SDK (`pilotswarm-sdk`)**: Fixed `PilotSwarmClient._syncTurnCursors` to retry `getStatus` briefly and fail closed before enqueueing on persistent status-read errors instead of silently keeping stale turn cursors (`#435`).

## Follow-ups

1. Apply the same strict retry-then-throw pre-send cursor sync to `WebPilotSwarmSession._seedTurnCursors` and update its outdated comment in `packages/sdk/src/web/web-client.ts`.
2. Add an inline comment explaining the `typeof this.duroxideClient.getStatus !== "function"` guard in `packages/sdk/src/client.ts` (or migrate the three partial test doubles in a dedicated test-only cleanup).
3. Scope the `NotFound` call-count assertion in `packages/sdk/test/unit/client-sync-turn-cursors.test.mjs` to calls before `startOrchestrationVersioned` so it does not depend on unrelated reads in `_ensureOrchestrationAndSend`.

## Source References

| Item | Location | Commit |
|---|---|---|
| Pre-send cursor sync implementation | `packages/sdk/src/client.ts:620-665` | `cae1c484c` |
| `resumeSession` comment update | `packages/sdk/src/client.ts:584-609` | `cae1c484c` |
| Signal forwarding in `_startAndWait` | `packages/sdk/src/client.ts:1221` | `cae1c484c` |
| New regression and control test file | `packages/sdk/test/unit/client-sync-turn-cursors.test.mjs:1-312` | `cae1c484c` |
| Deferred web client cursor sync | `packages/sdk/src/web/web-client.ts:185-208` | `f7e250c36` |
