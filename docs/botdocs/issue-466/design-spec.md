# Design Spec: Issue #466 and Part of #402 — Preserve Error State on Retry Exhaustion

> **Status:** Implemented (Round 1 review approved)  
> **Base:** `microsoft/PilotSwarm@bb54dcfc2` (`origin/main`)  
> **Branch:** `waldemort/issue-466-exhausting-max-retries-in-handlegenericr`  
> **Orchestration version:** Freeze `1.0.87` → open `1.0.88` (per `CONTRIBUTING.md` and `docs/architecture/orchestration/design.md` §12)

## (a) Summary

When a session turn fails all three retries, the session returns to idle and wipes its stored error on the first status read. Spawned sub-agents also skip notifying their parent, leaving the parent waiting indefinitely with no durable error event in chat or activity logs. This fix preserves error status, records a durable error event with the prompt IDs, stops the client from clearing active errors, and notifies the parent.

## (b) Background

Every PilotSwarm session runs a durable orchestration loop that retries failed turns up to three times before stopping for new input. Clients, the portal UI, and parent sessions inspect a child through status reads, durable events, and parent queue updates.

| Name | Meaning |
|---|---|
| `handleGenericRetry` | Orchestration handler that schedules retries up to `MAX_RETRIES` (3) and runs the exhaustion branch on attempt 3. |
| `state.blockedError` | In-memory and continue-as-new orchestration field that keeps the parked status at `error` until a later prompt or successful turn clears it. |
| `session.error` | Durable event row in `session_events` rendered by `read_agent_events` and as a Warning card in portal chat. |
| `_getSessionInfo` | SDK client status reader that merges Duroxide `customStatus` with the PostgreSQL CMS session row. |
| `[CHILD_UPDATE]` | Queue message a child session sends to `parentSessionId` to report completion, wait, or failure (`type=failed verdict=failed state=failed`). |

## (c) Repro

A parent spawns child session `c1` (`spawn_agent`) with prompt `"analyze logs"` (`clientMessageIds: ["cm-1"]`). Each attempt of `runTurn` throws `"WorkflowToolAuthorityError"` before entering `ManagedSession`.

| Step | What happens | State after step |
|---|---|---|
| 1 | Attempt 1 throws. Orchestration schedules a 15 s retry and continues as new. | `retryCount = 1`, `customStatus = "error"` |
| 2 | Attempt 2 throws. Orchestration schedules a 30 s retry and continues as new. | `retryCount = 2`, `customStatus = "error"` |
| 3 | Attempt 3 hits `MAX_RETRIES`. `handleGenericRetry` updates CMS to `error`. It omits `state.blockedError`, `latestResponse`, `session.error`, and parent notice. | `cms.state = "error"`, `state.blockedError = undefined`, 0 `session.error` rows |
| 4 | Control returns to `dequeueMessages`. Because `state.blockedError` is undefined, it parks the session as `idle`. | `customStatus.status = "idle"` |
| 5 | Caller or parent runs `_getSessionInfo("c1")`. It sees a `Running` orchestration with `customStatus = "idle"` and overwrites the CMS row. | `cms.state = "idle"`, `cms.lastError = null`, returns `status = "idle"` (wrong) |

**Observed result:** The child shows `status: "idle"`, `iterations: 0`, `lastError: null`, and a blank chat transcript (`No messages yet`). The parent receives no failure notice and remains stranded waiting on `c1`. The same chain affects a direct human prompt that gets three empty model answers (issue #402). Individual attempt diagnostics stay Activity-only, so exhaustion leaves no lasting Warning card in chat.

## (d) Why it happens

Four gaps erase the exhausted failure state. First, `handleGenericRetry` never sets `state.blockedError`, so the next queue park flips `customStatus` from `error` to `idle`. Second, `handleGenericRetry` omits `writeLatestResponse`, a durable `session.error` event, and a failed `[CHILD_UPDATE]` to `parentSessionId`. Third, `_getSessionInfo` in `client.ts` skips `resolveStaleRunningRowRecovery`. Even with `customStatus.status === "error"`, it rewrites `cmsRow.state` to `"running"` and sets `lastError` to `null`. Fourth, if another prompt is already queued in the FIFO, `state.blockedError` would persist after that prompt succeeds unless `processPrompt` clears it.

<svg viewBox="0 0 760 220" xmlns="http://www.w3.org/2000/svg">
  <rect width="760" height="220" rx="8" fill="#0d1117"/>
  <rect x="16" y="18" width="160" height="62" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="96" y="42" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">Attempt 3 exhausts</text>
  <text x="96" y="60" fill="#ffa657" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">cms = error, no blockedError</text>
  <line x1="176" y1="49" x2="210" y2="49" stroke="#ffa657" stroke-width="1.5"/>
  <rect x="210" y="18" width="160" height="62" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="290" y="42" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">dequeueMessages parks</text>
  <text x="290" y="60" fill="#ffa657" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">customStatus = idle</text>
  <line x1="370" y1="49" x2="404" y2="49" stroke="#ffa657" stroke-width="1.5"/>
  <rect x="404" y="18" width="164" height="62" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="486" y="42" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">_getSessionInfo reads</text>
  <text x="486" y="60" fill="#ffa657" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">wipes cms.lastError = null</text>
  <line x1="568" y1="49" x2="600" y2="49" stroke="#ffa657" stroke-width="1.5"/>
  <rect x="600" y="18" width="144" height="62" rx="6" fill="#161b22" stroke="#ffa657"/>
  <text x="672" y="42" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">1.0.87 Bug</text>
  <text x="672" y="60" fill="#ffa657" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">idle + blank + silent</text>

  <rect x="16" y="128" width="160" height="70" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="96" y="150" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">1.0.88 Exhaustion</text>
  <text x="96" y="166" fill="#56d364" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">blockedError + latestResp</text>
  <text x="96" y="182" fill="#56d364" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">session.error + child notice</text>
  <line x1="176" y1="163" x2="210" y2="163" stroke="#56d364" stroke-width="1.5"/>
  <rect x="210" y="128" width="160" height="70" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="290" y="154" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">dequeueMessages parks</text>
  <text x="290" y="172" fill="#56d364" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">customStatus = error</text>
  <line x1="370" y1="163" x2="404" y2="163" stroke="#56d364" stroke-width="1.5"/>
  <rect x="404" y="128" width="164" height="70" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="486" y="150" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">_getSessionInfo reads</text>
  <text x="486" y="166" fill="#56d364" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">resolveStaleRunningRow</text>
  <text x="486" y="182" fill="#56d364" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">returns null (no wipe)</text>
  <line x1="568" y1="163" x2="600" y2="163" stroke="#56d364" stroke-width="1.5"/>
  <rect x="600" y="128" width="144" height="70" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="672" y="150" fill="#e6edf3" font-family="ui-monospace,monospace" font-size="11" text-anchor="middle">1.0.88 Fixed</text>
  <text x="672" y="166" fill="#79c0ff" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">error + Warning card</text>
  <text x="672" y="182" fill="#79c0ff" font-family="ui-monospace,monospace" font-size="10" text-anchor="middle">+ parent notified</text>
</svg>

| Evidence item | Component | Finding |
|---|---|---|
| Missing exhaustion projections | `handleGenericRetry` in `orchestration/turn.ts` | Calls only `publishStatus`, `updateCmsState`, and `oweWorkflowTurnFailure`. |
| Reference non-retryable projection | `projectNonRetryableTurnFailure` in `orchestration/turn.ts` | Sets `blockedError`, writes latest response, updates CMS, and sends `[CHILD_UPDATE ... state=failed]`. |
| Queue park depends on `state.blockedError` | `dequeueMessages` in `orchestration/queue.ts` | Parks in `error` only when `state.blockedError` is truthy; otherwise publishes `idle`. |
| Client overwrites live `error` CMS row | `_getSessionInfo` in `client.ts` | Inline branch omits `resolveStaleRunningRowRecovery` and rewrites `cmsRow.state === "error"` to `"running"` with `lastError: null`. |
| UI Warning card renders exhausted text | `isActivityOnlySessionError` in `ui/core/src/session-errors.js` | Hides bare empty-answer retries and renders `"Failed after 3 attempts: ..."` as a Warning card. |

Exact file and line anchors are listed in the Source References table at the bottom.

## (e) The fix

On retry exhaustion in orchestration `1.0.88`, `handleGenericRetry` sets `state.blockedError`, writes an error `latestResponse`, records one durable `session.error` with `clientMessageIds`, and notifies `parentSessionId`. In `client.ts`, `_getSessionInfo` calls `resolveStaleRunningRowRecovery` and falls back to `customStatus.error`. Any later non-error turn clears `state.blockedError`.

### Primary trace (same repro with the fix)

| Step | What happens | State after step |
|---|---|---|
| 1 | Attempt 1 throws. Orchestration schedules a 15 s retry and continues as new. | `retryCount = 1`, `customStatus = "error"` |
| 2 | Attempt 2 throws. Orchestration schedules a 30 s retry and continues as new. | `retryCount = 2`, `customStatus = "error"` |
| 3 | **Changed:** Attempt 3 hits `MAX_RETRIES`. `handleGenericRetry` sets `state.blockedError`, writes error `latestResponse`, updates CMS, records one `session.error` with `clientMessageIds: ["cm-1"]`, and sends `[CHILD_UPDATE from=c1 type=failed iter=0 verdict=failed state=failed]`. | `cms.state = "error"`, `state.blockedError` set, 1 `session.error` event, parent notified |
| 4 | **Changed:** `dequeueMessages` sees `state.blockedError` and parks the session in `error` with `retriesExhausted: true`. | `customStatus.status = "error"` |
| 5 | **Changed:** `_getSessionInfo("c1")` calls `resolveStaleRunningRowRecovery`, which returns `null` while `customStatus.status === "error"`. | `cms.state = "error"`, `cms.lastError` intact, returns `status = "error"` (right) |

### Recovery trace (later successful turn after exhaustion)

| Step | What happens | State after step |
|---|---|---|
| 1 | Session is parked in `error` with one durable `session.error` Warning card in chat. | `customStatus = "error"`, `cms.state = "error"` |
| 2 | User sends a new message `"try again"`. `dequeueMessages` clears `state.blockedError` (and `processPrompt` clears it on non-error results for already-queued turns). | `state.blockedError = undefined` |
| 3 | Turn succeeds with `"Here is your answer."`. CMS row and `customStatus` return to `idle`. | `customStatus = "idle"`, `cms.state = "idle"`, `cms.lastError = null` |
| 4 | User reloads chat. `buildHistoryModel` loads both the durable `session.error` event and the later answer. | Warning card remains visible before `"try again"` and `"Here is your answer."` (right) |

## (f) What the fix does not cover

| Out-of-scope item | Concrete example |
|---|---|
| Provider diagnostics from issue #402 | Worker logs still omit provider request ID, finish/filter reason, and CLI exit status. The PR body will state `Part of #402` and list this remainder. |
| Connection-closed give-up without blob storage | `handleConnectionClosedRetry` when `blobEnabled` is false still exits without `blockedError` or a durable `session.error`. |
| Hydration retry exhaustion | `hydrateAttempts >= MAX_RETRIES` in `processPrompt` is a separate failure path outside `handleGenericRetry`. |
| Deterministic error classification | Errors like `WorkflowToolAuthorityError` still run 3 retry attempts before exhausting rather than failing on attempt 1. |
| New UI cards or Retry buttons | Portal chat reuses the existing yellow Warning card for the durable `session.error` event; no Retry button or new card component is added. |
| Workflow agent-step parent notice | Workflow agent-step sessions set `parentSessionId` to `workflowSessionId`. Exhaustion enqueues one `[CHILD_UPDATE]` on the controller `messages` queue, which no controller reads; `oweWorkflowTurnFailure` remains their failure channel. |
| Portal outbox ack when `runTurn` throws before `ManagedSession` | When `runTurn` throws before recording `user.message`, chat shows only the Warning card. The Portal outbox reads `clientMessageIds` only from `user.message` and `system.message`, not `session.error`. |
| Follow-up non-retryable failure notice | `projectNonRetryableTurnFailure` still gates parent notification on `!reportedFirstCompletionToParent`, so a follow-up non-retryable failure does not re-notify the parent. |

## (g) Rejected alternatives

| Alternative | Reason rejected |
|---|---|
| Edit `1.0.87` in place without freezing | `CONTRIBUTING.md` and `docs/architecture/orchestration/design.md` §12 require a new orchestration version whenever yields or `setCustomStatus` calls change. Neither states an exception for unshipped versions. |
| Gate parent exhaustion notice on `!state.reportedFirstCompletionToParent` | A follow-up `message_agent` turn that exhausts retries on a child that already completed turn 1 would leave the parent unnotified. Sending whenever `parentSessionId` is set notifies both initial and follow-up failures once per exhausted turn. |
| Map `status: "error"` to `"failed"` in `applyChildStatusRead` and `refreshTrackedSubAgents` | A child waiting between retry 1/3 and retry 2/3 also publishes `status: "error"`. Mapping it early would settle `wait_for_agents` before retries finish. |
| Add a new UI card or Retry button for #402 | Owner brief explicitly instructs reusing the existing Warning card and adding no new card or Retry button. |

## (h) Compatibility and risks

- **Orchestration versioning rule applied:** `CONTRIBUTING.md` ("Pull Request Conventions") and `docs/architecture/orchestration/design.md` §12 ("Replay Invariants"). Because `handleGenericRetry` adds yields (`writeLatestResponse`, `recordSessionEvent`, and `sendToSession`) and changes `setCustomStatus` on park, `1.0.87` is frozen in `packages/sdk/src/orchestration_1_0_87/` and `1.0.88` opens in `packages/sdk/src/orchestration/`.
- **Backward compatibility:** In-flight `1.0.87` orchestrations replay cleanly on `orchestration_1_0_87/` and upgrade to `1.0.88` at their next continue-as-new. No SQL migration, no new flags, and no breaking API or event-type changes are introduced.
- **Event payload compatibility:** The durable `session.error` event uses the existing `session.error` type and `message` field, adding additive metadata (`retriesExhausted`, `attempts`, `phase`, and `clientMessageIds` when present).
- **Client recovery risk:** Switching `client.ts` to `resolveStaleRunningRowRecovery` matches `management-client.ts`. Stale `error` or `failed` rows with `customStatus.status` equal to `idle`, `running`, `waiting`, or `undefined` still self-heal as before.

## (i) Rules relaxed for this change

| Relaxed rule | Why required | Exact files and items touched | Owner approval |
|---|---|---|---|
| `orchestration-version` | Adding `writeLatestResponse`, `recordSessionEvent`, and `sendToSession` yields in `handleGenericRetry` changes replay history and requires freezing `1.0.87` and opening `1.0.88`. | New frozen folder `packages/sdk/src/orchestration_1_0_87/`, new freeze test `packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs`, updated `orchestration-version.ts`, `orchestration-registry.ts`, `orchestration.ts`, `orchestration/index.ts`, `docs/developer/legacy-orchestration-build.md`. | Affan Dar relaxed `orchestration-version` on 2026-12-11 (PST) and approved running after PR #477 merged (`bb54dcfc2`). |
| `existing-test-edit` | Existing version-pin and registry-list tests hardcode `"1.0.87"`, `durableSessionOrchestration_1_0_87`, `"1.0.82..1.0.87"`, or next unregistered version `"1.0.88"`. | Version pins only in `workflow-intake-native-fixture.js`, `orchestration-older-versions-compat.test.js`, `orchestration-retired-versions.test.js`, `orchestration-workspace-compat.test.js`, `workflow-full-engine-sessions.test.js`, `orchestration-freeze-1-0-82.test.mjs`, `orchestration-freeze-1-0-84.test.mjs`, `orchestration-freeze-1-0-85.test.mjs`, `orchestration-freeze-1-0-86.test.mjs`, `orchestration-intake-1-0-83.test.mjs`, `orchestration-registry-modules.test.mjs`, `orchestration-retired-versions.test.mjs`, `workflow-intake-activities.test.mjs`, `workflow-milestone-worker.test.mjs`. | Affan Dar relaxed `existing-test-edit` for version pin files only (and any existing idle-on-exhaustion assertion if encountered) on 2026-12-11 (PST). |

## Source References

| Claim | Repo | File and lines | Pinned SHA |
|---|---|---|---|
| Orchestration version bump rule | `pilotswarm` | `CONTRIBUTING.md:56-65` | `bb54dcfc2` |
| Replay invariants rule | `pilotswarm` | `docs/architecture/orchestration/design.md:290-335` | `bb54dcfc2` |
| `projectNonRetryableTurnFailure` and `handleGenericRetry` | `pilotswarm` | `packages/sdk/src/orchestration/turn.ts:288-356` | `bb54dcfc2` |
| Non-error turn reset | `pilotswarm` | `packages/sdk/src/orchestration/turn.ts:735-738` | `bb54dcfc2` |
| Queue park `blockedError` check and clear | `pilotswarm` | `packages/sdk/src/orchestration/queue.ts:988-998,1180` | `bb54dcfc2` |
| Client `_getSessionInfo` stale-row recovery bug | `pilotswarm` | `packages/sdk/src/client.ts:1451-1476` | `bb54dcfc2` |
| Management client `resolveStaleRunningRowRecovery` call | `pilotswarm` | `packages/sdk/src/management-client.ts:1693-1712` | `bb54dcfc2` |
| Shared `resolveStaleRunningRowRecovery` helper | `pilotswarm` | `packages/sdk/src/session-status.ts:124-136` | `bb54dcfc2` |
| UI Warning card and activity-only filter | `pilotswarm` | `packages/app/ui/core/src/session-errors.js:6-8,40-53` | `bb54dcfc2` |
| Formal model for retry exhaustion | `pilotswarm` | `docs/formal/session-orchestration/OwnedRetry.tla:138-165` | `bb54dcfc2` |
