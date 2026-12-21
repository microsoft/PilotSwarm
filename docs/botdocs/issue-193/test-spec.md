# Test Spec: Issue #193 — Report Session Delete Failures Accurately

> **Status:** Implemented (Round 2 review fixes applied)  
> **Branch:** `waldemort/issue-193-session-delete-reports-session-deleted-e`

## Overview

Every regression test in `packages/sdk/test/local/session-delete-failure.test.js` fails before the fix (RED) and passes after the fix (GREEN). Control cases confirm descendant non-fatal deletes, non-delete cancels, non-transient fast failure, and frozen `1.0.87` behavior stay unchanged.

## New Regression Tests

File: `packages/sdk/test/local/session-delete-failure.test.js` (13 tests)

| # | Case | Setup | Expected before fix (RED) | Expected after fix (GREEN) |
|---|---|---|---|---|
| 1 | Self delete fails every time | Enqueue `cmd: "delete"` (`id: "del-fail-1"`). Mock `deleteSession(self)` to throw `"PG connection refused"`. | Returns `"deleted"` with `"Session deleted"`. | Returns `"failed"`, KV `"cmd:del-fail-1"` has `error` and no `result`, `customStatus.status = "failed"`, `updateCmsState` called with `"failed"`. |
| 2 | Self delete and fallback CMS update both fail | Mock both `deleteSession(self)` and `updateCmsState(self, "failed")` to throw. | Returns `"deleted"` with `"Session deleted"`. | Does not crash uncaught; returns `"failed"`, KV reply has `error`, `customStatus.status = "failed"`. |
| 3 | Self delete fails without `commandId` | Enqueue `{ type: "cmd", cmd: "delete" }` with no `id`. Mock `deleteSession(self)` to throw. | Returns `"deleted"`. | Returns `"failed"`, writes no command response, publishes `customStatus.status = "failed"`, calls `updateCmsState("failed")`. |
| 4 | Self delete skips self-cancel and writes reply after delete | Harness cancels orchestration if self-delete omits `skipOrchestrationCancel: true`. Run `cmd: "delete"` with child `"child-1"`. | Reply written before delete, or live orchestration cancelled before reply. | Descendant omits option, self passes `{ skipOrchestrationCancel: true }`, KV reply commits after self-delete, returns `"deleted"`. |
| 5 | Descendant delete fails, self succeeds | Descendant `deleteSession` throws; self `deleteSession` succeeds. | Passes (control check). | Non-fatal descendant error logged; command response is `{ ok: true, message: "Session deleted" }`; returns `"deleted"`. |
| 6 | Non-delete cancel unchanged | Enqueue `cmd: "cancel"` (`id: "cancel-ok-1"`). | Passes (control check). | Calls `updateCmsState("cancelled")`, writes `{ ok: true, message: "Session cancelled" }`, returns `"cancelled"`. |
| 7 | Proxy omits `skipOrchestrationCancel` by default | Call `createSessionManagerProxy.deleteSession` with 2 args and with `{ skipOrchestrationCancel: true }`. | 3rd argument ignored. | 2-arg call emits `{ sessionId, reason }` with no extra key; 3-arg call adds `skipOrchestrationCancel: true`. |
| 8 | Activity with `skipOrchestrationCancel: true` skips self `cancelInstance` | Run `"deleteSession"` activity with `skipOrchestrationCancel: true` on `"self-1"` with descendant `"desc-1"`. | Calls `cancelInstance("session-self-1")`. | Soft-deletes `"desc-1"` and `"self-1"`, cancels `"session-desc-1"`, and does not cancel `"session-self-1"`. |
| 9 | Activity without `skipOrchestrationCancel` cancels target orchestration | Run `"deleteSession"` activity on `"target-1"` with no `skipOrchestrationCancel`. | Passes (control check). | Soft-deletes `"target-1"` and calls `cancelInstance("session-target-1", "Session deleted")`. |
| 10 | Activity retries transient error and succeeds | Invoke `"deleteSession"` with `skipOrchestrationCancel: true`; `_deleteSession` throws `code: "08006"` twice, then resolves. | Rejects on attempt 1. | Retries under `cmsRetryCritical` and succeeds on attempt 3 with `{ skipSelfOrchestrationCancel: true }`. |
| 11 | Activity exhausts all 5 attempts on persistent transient error | Invoke `"deleteSession"`; `deleteSession` throws `code: "ECONNRESET"` every time (fake timers). | Rejects after 1 attempt. | Attempts 5 times (1 s, 5 s, 15 s, 90 s delays) and rejects with original error. |
| 12 | Activity does not retry non-transient error | Invoke `"deleteSession"`; throws `SYSTEM_SESSION_PROTECTED`. | Passes (control check). | Rejects immediately after 1 attempt with no retry delay. |
| 13 | Activity retries transient client startup error | `_startOnShared` throws `code: "57P03"` on attempt 1, succeeds on attempt 2. | Rejects on attempt 1. | Retries startup under `cmsRetryCritical`, cleans up with `stop()` each attempt, and succeeds on attempt 2. |

## Targeted Verification Commands

Run inside `/workspace/tasks/pilotswarm-issue-193` on `pse-devws7` after `source /workspace/env.sh` (which sets Node `24.22.1` and unsets `PG*` and `AZURE_*`):

```bash
# Build SDK
npm run build --workspace=pilotswarm-sdk

# Privacy and formal-packet checksum check
node scripts/check-repository-privacy.mjs
bash docs/formal/session-orchestration/check-packet.sh

# New regression suite
npx --workspace=pilotswarm-sdk vitest run test/local/session-delete-failure.test.js

# Existing orchestration delete/cancel, child-cleanup, and 1.0.88 tests
npx --workspace=pilotswarm-sdk vitest run test/local/child-update-batching.test.js test/local/retry-exhaustion-state.test.js test/local/child-cleanup.test.js

# Live worker and PG16 delete-path suites (against disposable local PG16)
npx --workspace=pilotswarm-sdk vitest run test/local/delete-cascade.test.js test/local/deleted-session-turn.test.js

# Frozen 1.0.87 and registry pin unit tests
node --test packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs packages/sdk/test/unit/orchestration-registry-modules.test.mjs
```
