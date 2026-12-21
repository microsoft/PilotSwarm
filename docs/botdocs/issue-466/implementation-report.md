# Implementation Report: Issue #466 and Part of #402

> **Status:** Ready to publish (Round 1 review approved; merged with `origin/main@7c962f50b`)  
> **Branch:** `waldemort/issue-466-exhausting-max-retries-in-handlegenericr`  
> **Orchestration version:** Froze `1.0.87` → opened `1.0.88` (per `CONTRIBUTING.md` and `docs/architecture/orchestration/design.md` §12)

## What changed and why

When `handleGenericRetry` exhausted `MAX_RETRIES` (3 attempts), the session lost its error state and left parent coordinators unnotified. `dequeueMessages` parked the session in `idle` because `state.blockedError` was unset, and `PilotSwarmClient._getSessionInfo` overwrote the CMS row to `running` or `idle` with `lastError: null`. No durable `session.error` event or parent `[CHILD_UPDATE]` was written.

| Area | Change | Reason |
|---|---|---|
| Freeze `1.0.87`, open `1.0.88` | Copied `orchestration/` at `bb54dcfc2` to `orchestration_1_0_87/`; bumped `DURABLE_SESSION_LATEST_VERSION` to `"1.0.88"`; registered both in `orchestration-registry.ts`; added `orchestration-freeze-1-0-87.test.mjs`; updated `docs/developer/legacy-orchestration-build.md`. | `CONTRIBUTING.md` and `docs/architecture/orchestration/design.md` §12 require freezing the latest version whenever `yield` calls or `setCustomStatus` change; neither states an exception for unshipped versions. |
| `orchestration/turn.ts` (`handleGenericRetry` & `processPrompt`) | On exhaustion, set `state.blockedError`, yield `writeLatestResponse`, and update CMS to `"error"`. Record one durable `session.error` carrying `clientMessageIds`, `retriesExhausted`, `attempts`, and `phase`. Send `[CHILD_UPDATE ... type=failed ... verdict=failed state=failed]` to `parentSessionId`. Clear `state.blockedError` on subsequent non-error turns (except workspace-gate waits). | Preserves parked `error` status across park and continue-as-new. Exposes the error in chat and activity history (#402) and wakes parent coordinators (#466). Ensures pre-queued FIFO prompts return to `idle` on success. |
| `client.ts` (`_getSessionInfo`) | Replaced the inline stale-row recovery block with `resolveStaleRunningRowRecovery` (matching `management-client.ts`) and fell back to `customStatus?.error ?? cmsRow?.lastError`. | Stops `_getSessionInfo` from overwriting active `"error"` CMS rows to `"running"` with `lastError: null`. |
| Formal model (`docs/formal/session-orchestration/`) | Extended `OwnedRetry.tla` (batch `ex1`) with `ExhaustMode`, `HasParent`, `Park`, `StatusRead`, and 8 targeted fault modes. Added 14 cases to `cases.json` and `cases.tsv`, wrote `CORRESPONDENCE-latest-1088.md`, updated `README.md`, and regenerated `SHA256SUMS`. | Formally verifies safety, liveness, non-vacuity, and every new invariant conjunct with TLC 2.19. |
| Regression tests | Added `retry-exhaustion-state.test.js` (6 cases), `orchestration-freeze-1-0-87.test.mjs` (20 cases), and 2 appended UI tests in `session-warning-stability.test.mjs`. | Pins thrown and returned empty-response exhaustion, parent notices, FIFO recovery, client fallback, frozen replay, and UI reload + quiet-system-turn controls. |

## Deviations from the specs

1. Added `resolveStaleRunningRowRecovery` and `customStatus?.error` fallback in `client.ts` (discovered during code inspection: `client.ts` would otherwise overwrite live `"error"` CMS rows to `"running"` even with `state.blockedError` set).
2. Sent the failed `[CHILD_UPDATE]` whenever `runtime.options.parentSessionId` is set (not gated on `!reportedFirstCompletionToParent`) so follow-up `message_agent` exhaustions also notify the parent.
3. Expanded `OwnedRetry.tla` from 11 to 14 new `ex1` cases (35 total). Added a `lastError: null` fallback test in `retry-exhaustion-state.test.js` for Round 1 review follow-ups.
4. Executed the 3 real-worker PG16 upgrade/compat suites on a disposable local PostgreSQL 16 cluster (`/workspace/pg/pilotswarm-issue-466`) in addition to the suites in `test-spec.md`.

## Verification commands and results

All commands ran on builder pod `pse-devws7` (`/workspace/tasks/pilotswarm-issue-466`, Node `v24.22.1`, `PG*` and `AZURE_*` unset via `source /workspace/env.sh`) after merging `origin/main@7c962f50b`.

| Suite | Exact command | Result |
|---|---|---|
| Build & privacy | `source /workspace/env.sh && npm run build && node scripts/check-repository-privacy.mjs` | PASS (sdk, horizon-store, app built; 3,336 indexed files, 0 privacy findings) |
| SDK freeze & pin unit suite | `source /workspace/env.sh && node --test packages/sdk/test/unit/orchestration-freeze-1-0-82.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-84.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-85.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-86.test.mjs packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs packages/sdk/test/unit/orchestration-intake-1-0-83.test.mjs packages/sdk/test/unit/orchestration-registry-modules.test.mjs packages/sdk/test/unit/orchestration-retired-versions.test.mjs packages/sdk/test/unit/workflow-intake-activities.test.mjs packages/sdk/test/unit/workflow-milestone-worker.test.mjs` | PASS (128 / 128) |
| SDK targeted Vitest suites | `source /workspace/env.sh && npm exec --workspace=pilotswarm-sdk -- vitest run test/local/retry-exhaustion-state.test.js test/local/orchestration-retry-exhaustion.test.js test/local/workflow-agent-turn-failure-orchestration.test.js test/local/failed-runtime-status.test.js test/local/child-lifecycle-parent-view.test.js test/local/child-cleanup.test.js test/local/orchestration-workspace-compat.test.js` | PASS (7 files, 127 / 127) |
| Real-worker PG16 compat suites | `source /workspace/env.sh && DATABASE_URL=postgresql://postgres@127.0.0.1:55666/pilotswarm_test npm exec --workspace=pilotswarm-sdk -- vitest run test/local/orchestration-older-versions-compat.test.js test/local/orchestration-retired-versions.test.js test/local/workflow-full-engine-sessions.test.js` | PASS (3 files, 6 / 6; replays `1.0.82`–`1.0.87` and upgrades cleanly to `1.0.88`) |
| UI core warning tests | `source /workspace/env.sh && node --test packages/app/ui/core/test/session-warning-stability.test.mjs` | PASS (19 / 19) |
| Formal packet check | `cd docs/formal/session-orchestration && ./check-packet.sh` | PASS (`OK: 250 cases; SHA256SUMS OK`) |
| SANY & TLC on `OwnedRetry` | `cd docs/formal/session-orchestration && /workspace/toolchains/jdk/bin/java -Xmx2g -cp /workspace/toolchains/tla-tools/tla2tools.jar tla2sany.SANY OwnedRetry.tla` and `tlc2.TLC -workers 2` on all 35 `OwnedRetry` rows in `cases.tsv` | PASS (35 / 35 matched expected verdicts; 0 timeouts). 21 existing `so3`/`tf1` + 14 `ex1` cases. New `ex1`: 3 PASS (316, 524, 126 states), 1 comparison (115), 8 faults (2–176), 2 witnesses (113, 166). |
| Spec style linter | `node /tmp/check-spec-style.mjs docs/botdocs/issue-466/*.md` | PASS (0 findings across all 4 docs) |

## Review rounds

### Round 1 — Approved (`07beb1f3f`, 0 blockers, 2 important follow-ups, 4 minor notes)

| Severity | Finding | Resolution |
|---|---|---|
| Important | Edited real-worker upgrade/compat suites (`orchestration-older-versions-compat.test.js`, `orchestration-retired-versions.test.js`, `workflow-full-engine-sessions.test.js`) were not run. | Resolved before publish: started disposable PG16 on port 55666 and ran all 3 suites (6/6 passed). |
| Important | `Inv_ExhaustedNotifiesParent`, `durableEvent`, and `latestResp` conjuncts had no fault case that could trip them; `parentCount <= 1` relies on the 1-exhaustion model bound. | Resolved before publish. Added `omit-parent-notice`, `omit-durable-event`, and `omit-latest-response` fault cases to `OwnedRetry.tla` and ran TLC on all 35 cases (all 3 tripped exit 12). Documented the 1-exhaustion limit in `CORRESPONDENCE-latest-1088.md`. |
| Minor | `design-spec.md` banner still read `Proposal`; missing known limit for Portal outbox ack on pre-`ManagedSession` throw and Workflow agent-step `CHILD_UPDATE` to controller queue. | Resolved before publish: updated banner to `Implemented` and documented both limits (plus `projectNonRetryableTurnFailure` gating) in `design-spec.md` §(f). |
| Minor | `effectiveError` fallback to `customStatus.error` was not tested independently with `cmsRow.lastError: null`. | Resolved before publish: added dedicated `lastError: null` assertion in `retry-exhaustion-state.test.js`. |
| Minor | New UI tests pass without the SDK fix because `ui/core` already renders non-activity-only `session.error` events. | Accepted as requested owner guards; documented in `test-spec.md`. |
| Minor | Parent notice in `handleGenericRetry` is not gated on `!reportedFirstCompletionToParent`. | Accepted by reviewer to cover follow-up `message_agent` failures; side effect documented in `design-spec.md` §(f). |

## Compatibility

No existing public SDK export, Web API route, MCP tool, CLI flag, event type, or SQL schema was removed, renamed, or broken. No SQL migration was added, and `CHANGELOG.md` was not edited. All commits were verified with `git diff --stat origin/main...HEAD` and `git diff origin/main...HEAD -- packages/sdk/test packages/app/ui/core/test`.

### Rules relaxed for this change

| Relaxed rule | Why required | Exact files and items touched | Owner approval |
|---|---|---|---|
| `orchestration-version` | Adding `writeLatestResponse`, `recordSessionEvent`, and `sendToSession` yields in `handleGenericRetry` changes replay history and requires freezing `1.0.87` and opening `1.0.88`. | New frozen folder `packages/sdk/src/orchestration_1_0_87/`, new freeze test `packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs`, updated `orchestration-version.ts`, `orchestration-registry.ts`, `orchestration.ts`, `orchestration/index.ts`, `docs/developer/legacy-orchestration-build.md`. | Affan Dar relaxed `orchestration-version` on 2026-12-11 (PST) and approved running after PR #477 merged (`bb54dcfc2`). |
| `existing-test-edit` | Existing version-pin and registry-list tests hardcode `"1.0.87"`, `durableSessionOrchestration_1_0_87`, `"1.0.82..1.0.87"`, or next unregistered version `"1.0.88"`. | Version pins only in the 14 files listed below. No existing assertion was weakened or deleted, and no idle-on-exhaustion assertion existed. | Affan Dar relaxed `existing-test-edit` for version pin files only on 2026-12-11 (PST). |

### Every edited line in existing test files

| File | Old value | New value | Reason |
|---|---|---|---|
| `packages/sdk/test/helpers/workflow-intake-native-fixture.js` | `durableSessionOrchestration_1_0_87` (lines 74, 383) | `durableSessionOrchestration_1_0_88` | Live tree export pin. |
| `packages/sdk/test/local/orchestration-older-versions-compat.test.js` | Retained list `1.0.82..1.0.86`, upgrade target `1.0.87` (lines 3–5, 13, 31, 72–73, 199, 229) | Retained list `1.0.82..1.0.87`, upgrade target `1.0.88` | Replay frozen `1.0.87` and upgrade to `1.0.88`. |
| `packages/sdk/test/local/orchestration-retired-versions.test.js` | Registry list ending `"1.0.87"` (line 415) | Appended `"1.0.88"` | Registered version list pin. |
| `packages/sdk/test/local/orchestration-workspace-compat.test.js` | Retained versions ending `"1.0.86"` (lines 205, 209) | Added `"1.0.87"` | Include frozen `1.0.87`. |
| `packages/sdk/test/local/workflow-full-engine-sessions.test.js` | Latest version `"1.0.87"` (lines 4–5, 67–68) | Latest version `"1.0.88"` | Latest version pin. |
| `packages/sdk/test/unit/orchestration-freeze-1-0-82.test.mjs` | Latest `"1.0.87"` and `durableSessionOrchestration_1_0_87` (lines 55–56, 60, 67–69) | Latest `"1.0.88"` and `durableSessionOrchestration_1_0_88` | Latest registry pin. |
| `packages/sdk/test/unit/orchestration-freeze-1-0-84.test.mjs` | Latest `"1.0.87"` and `durableSessionOrchestration_1_0_87` (lines 43–44, 49, 54) | Latest `"1.0.88"` and `durableSessionOrchestration_1_0_88` | Latest registry pin. |
| `packages/sdk/test/unit/orchestration-freeze-1-0-85.test.mjs` | Latest `"1.0.87"` and `durableSessionOrchestration_1_0_87` (lines 53–54, 59, 63, 65) | Latest `"1.0.88"` and `durableSessionOrchestration_1_0_88` | Latest registry pin. |
| `packages/sdk/test/unit/orchestration-freeze-1-0-86.test.mjs` | Latest `"1.0.87"` and `durableSessionOrchestration_1_0_87` (lines 70–71, 76, 80, 82) | Latest `"1.0.88"` and `durableSessionOrchestration_1_0_88` | Latest registry pin. |
| `packages/sdk/test/unit/orchestration-intake-1-0-83.test.mjs` | Latest `"1.0.87"` and `durableSessionOrchestration_1_0_87` (lines 130, 132) | Latest `"1.0.88"` and `durableSessionOrchestration_1_0_88` | Latest registry pin. |
| `packages/sdk/test/unit/orchestration-registry-modules.test.mjs` | Latest `"1.0.87"`, list ending `"1.0.87"`, handler `1_0_87` (lines 33–34, 37, 49) | Latest `"1.0.88"`, list ending `"1.0.88"`, handler `1_0_88` | Registry module pin. |
| `packages/sdk/test/unit/orchestration-retired-versions.test.mjs` | Active range `1.0.82..1.0.87` and list ending `"1.0.87"` (lines 34, 70, 78, 89, 95, 97, 102, 141) | Active range `1.0.82..1.0.88` and list ending `"1.0.88"` | Supported range and active list pin. |
| `packages/sdk/test/unit/workflow-intake-activities.test.mjs` | Allowed frozen folders through `orchestration_1_0_86/` (line 144) | Added `!path.startsWith("orchestration_1_0_87/")` | Allow frozen `1.0.87` tree. |
| `packages/sdk/test/unit/workflow-milestone-worker.test.mjs` | Latest `"1.0.87"` (line 43); unregistered probe `"1.0.88"` (line 49) | Latest `"1.0.88"`; unregistered probe `"1.0.89"` | Latest and next-unregistered version pin. |
| `packages/app/ui/core/test/session-warning-stability.test.mjs` | None (append-only: lines 230–303 added) | Two new `#402` test cases | Additive UI coverage only. |

## Changelog entry

- **SDK / Orchestration 1.0.88 (#466, part of #402):** Froze orchestration `1.0.87` and opened `1.0.88`. Exhausting `MAX_RETRIES` in `handleGenericRetry` now sets `state.blockedError`, writes an error `latestResponse`, records one durable `session.error` event carrying `clientMessageIds`, and notifies `parentSessionId` with a failed `[CHILD_UPDATE]`. Fixed `PilotSwarmClient._getSessionInfo` to use `resolveStaleRunningRowRecovery` so active `error` CMS rows are not overwritten, and cleared `state.blockedError` on subsequent non-error turns.

## Follow-ups

1. **Provider diagnostics for issue #402 (remains open):** Capture provider request ID, finish/filter status, and assistant/tool event counts in worker logs. Also record CLI stream/exit status for empty-response triage.
2. **Pre-`ManagedSession` outbox acknowledgement:** If a human prompt throws before `ManagedSession` writes `user.message`, the Portal outbox does not match `clientMessageIds` on `session.error`.
3. **Skip parent `CHILD_UPDATE` for Workflow agent-step sessions:** Workflow agent sessions report terminal failures via `oweWorkflowTurnFailure`; skipping `sendToSession` to `workflowSessionId` would avoid unread `[CHILD_UPDATE]` entries in the controller queue.
4. **Follow-up `projectNonRetryableTurnFailure` parent notice:** Remove the `!reportedFirstCompletionToParent` gate in `projectNonRetryableTurnFailure` if follow-up non-retryable child errors should also re-notify parents.
