# Test Specification: Fail Closed on Pre-Send Status Read Errors (Issue #435)

**Status:** Planned  
**Issue:** `microsoft/PilotSwarm#435`  
**Base Commit:** `f7e250c36` (`origin/main`)

This plan specifies the new regression tests in `packages/sdk/test/unit/client-sync-turn-cursors.test.mjs` and the existing targeted test suites covering `PilotSwarmClient`. All tests run without a database server or live model provider. No existing test file is modified.

## New Test Cases (`packages/sdk/test/unit/client-sync-turn-cursors.test.mjs`)

| # | Case | Fails Before Fix? | What It Proves |
|---|---|---|---|
| 1 | Transient `getStatus` throw once during pre-send sync with ahead durable `responseVersion` | Yes | On `main`, `sendAndWait` swallows the error and returns the earlier reply. After the fix, retry succeeds, syncs cursors, enqueues once, and returns the new reply. |
| 2 | Persistent `getStatus` failure on `sendAndWait`, then caller retry after recovery | Yes | On `main`, `sendAndWait` enqueues and returns the earlier reply. After the fix, `sendAndWait` rejects after 3 attempts with zero enqueues; caller retry succeeds after recovery. |
| 3 | Persistent `getStatus` failure on `session.send()` (`_startTurn`) | Yes | On `main`, `send()` swallows the error and enqueues. After the fix, `send()` rejects after 3 attempts, does not enqueue, and leaves `lastOrchestrationId` unset. |
| 4 | Failed `resumeSession` status read followed by `sendAndWait` (and direct `wait()` refusal) | Yes | On `main`, a single pre-send error after failed `resumeSession` returns the earlier reply. After the fix, `wait()` before `send()` throws and `sendAndWait` syncs strictly and returns the new reply. |
| 5 | Aborted `AbortSignal` during `_syncTurnCursors` retry | Yes | On `main`, the error is swallowed and enqueue still runs. After the fix, `sendAndWait` rejects with `AbortError` before enqueueing. |
| 6 | Corrupt non-JSON `customStatus` string | Yes | On `main`, `SyntaxError` is swallowed and stale cursors remain. After the fix, `sendAndWait` fails immediately on attempt 1 without mutating cursors or enqueueing. |
| 7 | New session (`NotFound`) starts with zero counters and returns first reply | No (control) | Required by issue #435. Confirms real `duroxide` `NotFound` shape (`{ status: "NotFound", customStatusVersion: 0 }`) sets `(0, -1, 0)` in 1 call and returns the first reply. |

## Concrete Test Harness Behavior

Each test constructs a real `PilotSwarmClient` and `PilotSwarmSession` backed by an in-memory catalog stub and a scripted `duroxideClient` stub:

1. Durable state starts at `customStatusVersion: 9`, `iteration: 4`, `responseVersion: 4`, `status: "idle"`, and KV latest response `"earlier reply"` (version 4).
2. When `enqueueEvent` runs for the new prompt, the stub advances durable state to `customStatusVersion: 10`, `iteration: 5`, `responseVersion: 5`, and KV latest response `"fresh reply"` (version 5).
3. `waitForStatusChange(orchestrationId, afterVersion)` returns the current durable status immediately whenever `durable.customStatusVersion > afterVersion`.
4. If the client's `lastSeenStatusVersion` remained `0` (stale), `waitForStatusChange` returns version 9 (`responseVersion: 4`) before version 10, reproducing the exact bug from issue #435.

## Exact Verification Commands

Run all commands in `/workspace/tasks/pilotswarm-issue-435` with Node `24.22.1` and `PG*` / `AZURE_*` unset:

```bash
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"

# 1. Build and type-check SDK
npm run build --workspace=pilotswarm-sdk
npm run lint --workspace=pilotswarm-sdk

# 2. New regression + control unit test file
node --test packages/sdk/test/unit/client-sync-turn-cursors.test.mjs

# 3. Existing unit tests covering PilotSwarmClient send/resume and minimal duroxideClient doubles
node --test packages/sdk/test/unit/client-lineage-restoration.test.mjs
node --test packages/sdk/test/unit/session-agent-binding-lifecycle.test.mjs

# 4. Existing local (no-DB) Vitest files covering client wait status and session send
node node_modules/vitest/vitest.mjs run \
  packages/sdk/test/local/client-wait-status.test.js \
  packages/sdk/test/local/session-proxy-config.test.js \
  packages/sdk/test/local/cancel-pending-message.test.js

# 5. Repository privacy check
node scripts/check-repository-privacy.mjs
```

## Existing Coverage Map

| Existing Test File | Why Included |
|---|---|
| `packages/sdk/test/local/client-wait-status.test.js` | Covers `_startTurn` sync order, `_startAndWait` cursor refresh, durable error response, and cursor reset recovery. |
| `packages/sdk/test/unit/client-lineage-restoration.test.mjs` | Covers `resumeSession` + `send` on pending sessions using a `duroxideClient` double without `getStatus`. |
| `packages/sdk/test/unit/session-agent-binding-lifecycle.test.mjs` | Covers `resumeSession` + `send` on pending named sessions without `getStatus`. |
| `packages/sdk/test/local/session-proxy-config.test.js` | Covers `createSession` + `send` using a `duroxideClient` double without `getStatus`. |
| `packages/sdk/test/local/cancel-pending-message.test.js` | Covers `PilotSwarmSession` and `PilotSwarmClient` turn control helpers. |

## Source References

| Item | Location | Commit |
|---|---|---|
| Existing client wait status tests | `packages/sdk/test/local/client-wait-status.test.js:1-190` | `f7e250c36` |
| Existing client lineage unit tests | `packages/sdk/test/unit/client-lineage-restoration.test.mjs:1-280` | `f7e250c36` |
| Existing binding lifecycle unit tests | `packages/sdk/test/unit/session-agent-binding-lifecycle.test.mjs:517-554` | `f7e250c36` |
| Existing session proxy config local test | `packages/sdk/test/local/session-proxy-config.test.js:110-144` | `f7e250c36` |
