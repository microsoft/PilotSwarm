# Design Spec: Issue #193 — Report Session Delete Failures Accurately

> **Status:** Implemented (Round 2 review approved)  
> **Upstream main:** `microsoft/PilotSwarm@e5785173a`  
> **Stacked base:** `waldemort/issue-466-exhausting-max-retries-in-handlegenericr@36cdc94aa`  
> **Branch:** `waldemort/issue-193-session-delete-reports-session-deleted-e`  
> **Orchestration version:** Reuses `1.0.88` opened by the stacked issue #466 base (`1.0.87` stays frozen)

## (a) Summary

When a caller deletes a live session through its orchestration, the session reports `"Session deleted"` and finishes as deleted even when the database delete step fails. A transient PostgreSQL error can leave the catalog row active while the orchestration has exited and the caller believes the session is gone. This fix retries transient delete errors, preserves live success replies, and reports a failed command response and failed state when deletion still fails.

## (b) Background

A live PilotSwarm session handles graceful deletion inside its own durable orchestration. Callers such as `PilotSwarmManagementClient`, the portal, MCP tools, and parent sessions enqueue a `delete` command and inspect the catalog row or command response.

| Name | Meaning |
|---|---|
| `cancelSession` | Orchestration generator that runs cancel or delete shutdown for a session. |
| `deleteSession` | Worker activity that soft-deletes the session catalog row and cancels its orchestration. |
| `cmsRetryCritical` | Activity retry helper with 4 retries (1 s, 5 s, 15 s, 90 s) for transient PostgreSQL errors. |
| `writeCommandResponse` | Orchestration helper that stores the command reply in KV and emits `session.command_completed`. |
| `orchestrationResult` | Final outcome string returned by the session orchestration (`"deleted"`, `"cancelled"`, or `"failed"`). |

## (c) Repro

A caller sends `{ type: "cmd", cmd: "delete", id: "del-1", args: { reason: "Clean up" } }` to live session `s1`. PostgreSQL fails every catalog call with code `08006` (`"connection reset"`).

| Step | What happens | State after step |
|---|---|---|
| 1 | `cancelSession` destroys the in-memory session and skips CMS cancellation because `deleteAfterCancel` is true. | `cms.state = "idle"`, row still active |
| 2 | `cancelSession` calls `writeCommandResponse` before deleting the session. | KV `"cmd:del-1"` = `{ ok: true, message: "Session deleted" }` |
| 3 | `cancelSession` yields `deleteSession("s1", "Clean up")`. The activity runs once with no retry and throws `08006`. | `cms.deleted_at = null` (row still listed) |
| 4 | `cancelSession` catches the error, writes only a trace line, and sets `orchestrationResult = "deleted"`. | `orchestrationResult = "deleted"` (wrong) |

**Observed result:** The caller reads `{ ok: true, message: "Session deleted" }`, and the orchestration exits as `"deleted"`. The catalog row for `s1` stays active (`deleted_at = null`) and still appears in session listings.

## (d) Why it happens

Three gaps interact across the delete flow. First, the `deleteSession` activity calls `sdkClient.deleteSession` once with no `cmsRetryCritical` wrapper, unlike `updateCmsState` and `getDescendantSessionIds`. Second, `cancelSession` writes `"Session deleted"` before calling `deleteSession`, then swallows self-delete errors and sets `orchestrationResult = "deleted"`. Third, `PilotSwarmClient._deleteOneSession` calls `duroxideClient.cancelInstance` on the session's own orchestration, which would abort the orchestration before a post-delete `"Session deleted"` reply could commit.

<svg viewBox="0 0 760 226" xmlns="http://www.w3.org/2000/svg">
  <rect width="760" height="226" rx="8" fill="#0d1117"/>
  <rect x="16" y="18" width="164" height="64" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="98" y="42" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">1.0.87 cancelSession</text>
  <text x="98" y="60" fill="#ffa657" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">writes "Session deleted"</text>
  <line x1="180" y1="50" x2="214" y2="50" stroke="#ffa657" stroke-width="1.5"/>
  <rect x="214" y="18" width="168" height="64" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="298" y="42" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">deleteSession(s1)</text>
  <text x="298" y="60" fill="#ffa657" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">no retry -> throws 08006</text>
  <line x1="382" y1="50" x2="416" y2="50" stroke="#ffa657" stroke-width="1.5"/>
  <rect x="416" y="18" width="152" height="64" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="492" y="42" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">catch logs trace</text>
  <text x="492" y="60" fill="#ffa657" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">swallows error</text>
  <line x1="568" y1="50" x2="600" y2="50" stroke="#ffa657" stroke-width="1.5"/>
  <rect x="600" y="18" width="144" height="64" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="672" y="42" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">Result: "deleted"</text>
  <text x="672" y="60" fill="#ffa657" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">CMS row still live</text>

  <rect x="16" y="128" width="164" height="76" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="98" y="152" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">1.0.88 cancelSession</text>
  <text x="98" y="169" fill="#79c0ff" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">deleteSession(s1,</text>
  <text x="98" y="186" fill="#79c0ff" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">skipOrchCancel: true)</text>
  <line x1="180" y1="166" x2="214" y2="166" stroke="#79c0ff" stroke-width="1.5"/>
  <rect x="214" y="128" width="168" height="76" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="298" y="152" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">cmsRetryCritical</text>
  <text x="298" y="169" fill="#56d364" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">ok -> "Session deleted"</text>
  <text x="298" y="186" fill="#ffa657" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">fail -> throws error</text>
  <line x1="382" y1="166" x2="416" y2="166" stroke="#56d364" stroke-width="1.5"/>
  <rect x="416" y="128" width="152" height="76" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="492" y="152" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">Error branch</text>
  <text x="492" y="169" fill="#56d364" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">cmd error + failed</text>
  <text x="492" y="186" fill="#56d364" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">updateCmsState(fail)</text>
  <line x1="568" y1="166" x2="600" y2="166" stroke="#56d364" stroke-width="1.5"/>
  <rect x="600" y="128" width="144" height="76" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="672" y="152" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">Result: "failed"</text>
  <text x="672" y="169" fill="#56d364" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">never reports</text>
  <text x="672" y="186" fill="#56d364" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">"Session deleted"</text>
</svg>

## (e) The fix

Wrap the `deleteSession` activity in `cmsRetryCritical` and add an optional `skipOrchestrationCancel` input field that `1.0.88` passes only on self-delete. In `cancelSession`, defer the `"Session deleted"` command response until self-delete succeeds; if it still fails, write an error command response, publish `"failed"`, attempt `updateCmsState("failed")`, and return `"failed"`.

### Path 1: Persistent failure on the same repro

| Step | What happens | State after step |
|---|---|---|
| 1 | `cancelSession` destroys the in-memory session and skips `"Session deleted"`. | KV `"cmd:del-1"` not written yet |
| 2 | **Changed:** `deleteSession("s1", "Clean up", { skipOrchestrationCancel: true })` retries 4 times under `cmsRetryCritical`, then throws `08006`. | `cms.deleted_at = null`, 5 attempts made |
| 3 | **Changed:** `cancelSession` catches the error and writes `{ id: "del-1", cmd: "delete", error: "Failed to delete session: connection reset" }`. | KV `"cmd:del-1"` holds `error`, no `result.ok` |
| 4 | **Changed:** `cancelSession` publishes `customStatus.status = "failed"`, attempts `updateCmsState("s1", "failed", error, null)`, and sets `orchestrationResult = "failed"`. | `orchestrationResult = "failed"`, `customStatus.status = "failed"` (right) |

### Path 2: Transient blip that recovers on retry

| Step | What happens | State after step |
|---|---|---|
| 1 | **Changed:** `deleteSession("s1", "Clean up", { skipOrchestrationCancel: true })` hits `08006` on attempt 1, waits 1 s, and succeeds on attempt 2. | `cms.deleted_at` set, self orchestration stays active |
| 2 | **Changed:** `cancelSession` writes `{ id: "del-1", cmd: "delete", result: { ok: true, message: "Session deleted" } }` and sets `orchestrationResult = "deleted"`. | KV `"cmd:del-1"` holds `ok: true`, `orchestrationResult = "deleted"` (right) |

If a transient fault clears only on the 15 s or 90 s retry, `PilotSwarmManagementClient.deleteSession` still times out at 65 s before the delete completes.

## (f) What the fix does not cover

| Case | Example and behavior |
|---|---|
| Descendant delete failures | Deleting a protected system descendant still logs `(non-fatal)` and continues deleting siblings and the parent. |
| Parent notice on delete failure | `notifyParentOfTerminalState` sends `cancelled` before the delete step runs. If self-delete fails, no second `failed` notice goes to the parent; `check_agents` still reads the live `failed` CMS row. |
| Management-client 65 s settle timeout | `PilotSwarmManagementClient.deleteSession` waits 65 s (`SESSION_COMMAND_SETTLE_TIMEOUT_MS`), while `cmsRetryCritical` retries up to 111 s. A fault clearing on the 15 s or 90 s retry times out the management call before delete finishes. |
| Non-transient delete errors | Errors without a transient SQLSTATE or network code (such as `SYSTEM_SESSION_PROTECTED`) fail on attempt 1 with no retry delay. |
| Direct terminal-session deletes | `PilotSwarmManagementClient.deleteSession` on an already-terminal session deletes CMS directly outside `cancelSession`. |
| Open turn controls on delete | Closing open turn controls during delete stays scoped to issue #175. |
| Fork cleanup failures | Fork-specific cleanup propagation stays owned by the issue #24 fork path. |

## (g) Rejected alternatives

| Alternative | Reason rejected |
|---|---|
| Cancel own orchestration inside self-delete | Calling `cancelInstance` on `session-<own id>` causes Duroxide to cancel the turn before post-delete `writeCommandResponse` runs, removing the live `"Session deleted"` reply. |
| Retry `deleteSession` in orchestration timers | Adds multi-turn timer yields to orchestration history when `cmsRetryCritical` already handles transient PG retries inside activities. |
| Keep `"Session deleted"` before `deleteSession` and overwrite on error | Callers polling KV during the 111 s retry window would observe false `"Session deleted"` before failure. |
| Let `updateCmsState("failed")` throw uncaught | If PostgreSQL stays unreachable after `deleteSession` fails, an uncaught throw would crash instead of ending cleanly as `"failed"`. |
| Open orchestration version `1.0.89` | The stacked issue #466 base branch already froze `1.0.87` and opened `1.0.88`; the owner brief directs reusing `1.0.88`. |

## (h) Compatibility and risks

| Area | Behavior and risk control |
|---|---|
| Stacked base | Branch starts from `waldemort/issue-466-exhausting-max-retries-in-handlegenericr` (`36cdc94aa`) and reuses orchestration `1.0.88`. Frozen `1.0.87` stays untouched. |
| No SQL migration | No database schema or stored procedure changes. |
| No TLA+ model | No TLA+ model in `docs/formal/` covers the `cancelSession` or `deleteSession` delete path. |
| Shared activity retry | Wrapping `"deleteSession"` in `cmsRetryCritical` adds transient retries for all versions (`1.0.82`–`1.0.88`) and `delete_agent`. Retry stays inside the activity, so replay determinism holds. |
| Frozen payload compatibility | `skipOrchestrationCancel: true` is added only when `1.0.88` runs self-delete. Frozen versions, descendant deletes, and `delete_agent` keep exact `{ sessionId, reason }` payloads and still call `cancelInstance`. |
| Live success reply preserved | `1.0.88` self-delete skips `cancelInstance` on its own orchestration while cancelling descendants. Duroxide lets `cancelSession` commit `"Session deleted"` and return `"deleted"`. |
| Duroxide terminal status | A live delete now ends `Completed("deleted")` instead of `Failed(Cancelled)`. Sweeper, workflow runtime, management client, and live delete tests treat both as terminal. |
| Non-delete cancel | `cancelSession` with `deleteAfterCancel = false` keeps its exact yield order, `"Session cancelled"` reply, and `"cancelled"` result. |
| Secondary CMS failure | If PostgreSQL stays down during `updateCmsState("failed")`, `cancelSession` logs the error and returns `"failed"`. The KV error response and `customStatus.status = "failed"` stay intact. |

## (i) Rules relaxed for this change

| Rule | Why needed | Exact files touched | Owner approval |
|---|---|---|---|
| `orchestration-version` | Passing `skipOrchestrationCancel: true` on self-delete, moving `writeCommandResponse` after `deleteSession`, and adding the failure branch (`writeCommandResponse` + `updateCmsState`) changes the yield sequence of `cancelSession`. | Reuses `1.0.88` opened by stacked base `waldemort/issue-466-exhausting-max-retries-in-handlegenericr` (`1.0.87` already frozen). This issue edits `packages/sdk/src/orchestration/agents.ts`, `packages/sdk/src/orchestration/index.ts`, `packages/sdk/src/session-proxy.ts`, and `packages/sdk/src/client.ts`. | Affan Dar relaxed `orchestration-version` on 2026-12-11 (PST) and chose on 2026-12-11 15:46 PST to run after PR #477 merged (merged 2026-12-12); brief directs stacking on the issue #466 branch and using its orchestration version. |
| `existing-test-edit` | Version bump requires updating existing test files that pin `DURABLE_SESSION_LATEST_VERSION` or the orchestration registry list. | Zero additional existing test files edited by this issue; the stacked issue #466 base already updated the `1.0.88` version pin tests. | Affan Dar relaxed `existing-test-edit` for version pin files only on 2026-12-11 (PST). |

## Source References

| Claim | Repo | File and lines | Commit SHA |
|---|---|---|---|
| `cancelSession` writes `"Session deleted"` before delete and swallows self-delete errors | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration/agents.ts:581-645` | `36cdc94aa` |
| `failPendingShutdown` error response and failed CMS state pattern | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration/agents.ts:647-674` | `36cdc94aa` |
| `deleteSession` proxy schedules `"deleteSession"` activity | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:1633-1635` | `36cdc94aa` |
| `deleteSession` activity lacks `cmsRetryCritical` | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:7671-7689` | `36cdc94aa` |
| `updateCmsState` and `getDescendantSessionIds` use `cmsRetryCritical` | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:7616-7722` | `36cdc94aa` |
| `cmsRetryCritical` retry schedule (1 s, 5 s, 15 s, 90 s) | `microsoft/PilotSwarm` | `packages/sdk/src/cms-retry.ts:23-133` | `36cdc94aa` |
| `PilotSwarmClient.deleteSession` soft-delete and `cancelInstance` | `microsoft/PilotSwarm` | `packages/sdk/src/client.ts:691-771` | `36cdc94aa` |
| `PilotSwarmManagementClient.deleteSession` 65 s settle wait | `microsoft/PilotSwarm` | `packages/sdk/src/management-client.ts:2041-2052` | `36cdc94aa` |
| `writeCommandResponse` KV write and `session.command_completed` event | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration/lifecycle.ts:132-152` | `36cdc94aa` |
| Frozen `1.0.87` copy and `1.0.88` latest version pin | `microsoft/PilotSwarm` | `packages/sdk/src/orchestration-version.ts:15-16` | `36cdc94aa` |
