# Test Spec: Issue #193 — Report Session Delete Failures Accurately

> **Status:** Draft  
> **Branch:** `waldemort/issue-193-session-delete-reports-session-deleted-e`

## Overview

Every new regression test in `packages/sdk/test/local/session-delete-failure.test.js` must fail before the fix (RED) and pass after the fix (GREEN). Existing tests covering `cancelSession`, `1.0.88`, and frozen `1.0.87` run unmodified to prove backward compatibility.

## New Regression Tests

File: `packages/sdk/test/local/session-delete-failure.test.js`

| # | Case | Setup | Expected before fix (RED) | Expected after fix (GREEN) |
|---|---|---|---|---|
| 1 | Self delete fails every time | Enqueue `cmd: "delete"` (`id: "del-fail-1"`). Mock `deleteSession(self)` to throw `"PG connection refused"`. | Returns `"deleted"` with `"Session deleted"`. | Returns `"failed"`, KV `"cmd:del-fail-1"` has `error` containing `"Failed to delete session: PG connection refused"` and no `result`, `customStatus.status = "failed"`, `updateCmsState` called with `"failed"`. |
| 2 | Self delete and fallback CMS update both fail | Mock both `deleteSession(self)` and `updateCmsState(self, "failed")` to throw. | Returns `"deleted"` with `"Session deleted"`. | Does not crash uncaught; returns `"failed"`, KV command response has `error`, `customStatus.status = "failed"`. |
| 3 | Self delete fails without `commandId` | Enqueue `{ type: "cmd", cmd: "delete", args: { reason: "Cleanup" } }` with no `id`. Mock `deleteSession(self)` to throw. | Returns `"deleted"`. | Returns `"failed"`, writes no command response, publishes `customStatus.status = "failed"`, calls `updateCmsState` with `"failed"`. |
| 4 | Delete reply waits for self delete | Record yielded effect order when `cmd: "delete"` succeeds. | `commandResponseKey` written before `deleteSession(self)`. | `deleteSession(self)` runs before `commandResponseKey` is written; result is `"deleted"` with `"Session deleted"`. |
| 5 | Descendant delete fails, self succeeds | Descendant `deleteSession` throws; self `deleteSession` succeeds. | Passes (control check). | Non-fatal descendant error logged; command response is `{ ok: true, message: "Session deleted" }`; returns `"deleted"`. |
| 6 | Non-delete cancel unchanged | Enqueue `cmd: "cancel"` (`id: "cancel-1"`). | Passes (control check). | Calls `updateCmsState("cancelled")`, writes `{ ok: true, message: "Session cancelled" }`, returns `"cancelled"`. |
| 7 | `deleteSession` activity retries transient error and succeeds | Invoke registered `"deleteSession"` activity; `PilotSwarmClient.prototype.deleteSession` throws `code: "08006"` twice, then resolves. | Rejects on attempt 1 (no retry). | Retries under `cmsRetryCritical` and succeeds on attempt 3. |
| 8 | `deleteSession` activity exhausts retries on persistent transient error | Invoke registered `"deleteSession"` activity; `PilotSwarmClient.prototype.deleteSession` throws `code: "ECONNRESET"` every time (fake timers). | Rejects after 1 attempt. | Attempts 5 times (initial + 4 retries at 1 s, 5 s, 15 s, 90 s) and rejects with original error. |
| 9 | `deleteSession` activity does not retry non-transient error | Invoke registered `"deleteSession"` activity; throws `SYSTEM_SESSION_PROTECTED`. | Passes (1 attempt). | Rejects immediately after 1 attempt with no retry delay. |

## Targeted Verification Commands

Run inside `/workspace/tasks/pilotswarm-issue-193` on `pse-devws7` after `source /workspace/env.sh` (which sets Node `24.22.1` and unsets `PG*` and `AZURE_*`):

```bash
# Build SDK
npm run build --workspace=pilotswarm-sdk

# New regression suite
npx --workspace=pilotswarm-sdk vitest run test/local/session-delete-failure.test.js

# Existing orchestration delete/cancel and 1.0.88 tests
npx --workspace=pilotswarm-sdk vitest run test/local/child-update-batching.test.js test/local/retry-exhaustion-state.test.js

# Frozen 1.0.87 and registry pin unit tests
node --test packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs packages/sdk/test/unit/orchestration-registry-modules.test.mjs
```
