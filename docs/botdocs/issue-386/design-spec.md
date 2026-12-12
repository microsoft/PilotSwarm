# Design Spec — Issue 386: Attempt-Scoped Fence on CMS Turn-Control Writeback

**Status:** Proposed
**Repository:** `microsoft/PilotSwarm`
**Stacked base:** `waldemort/issue-343-decision-performance-inference-ledger-in` (`65664e9e5`, migration `0107`)
**Upstream main:** `03c00d0d3`
**Issue:** [microsoft/PilotSwarm#386](https://github.com/microsoft/PilotSwarm/issues/386)

---

## Summary

When a running turn loses its lock, the runtime cancels the first attempt and starts a retry at the same turn index. If the first attempt finishes its database writeback after the retry starts, it clears the active turn marker and breaks Stop and Steer. This change stores an attempt identifier on the session row so a stale writeback skips the session update.

---

## Background

The session catalog tracks which turn is currently running on a session row so client Stop and Steer requests can bind to it. Each turn activity marks the turn active at start and clears the active marker in its end-of-turn writeback.

| Name | Meaning |
|---|---|
| `cms_turn_start` | Stored procedure that marks a turn active and records the highest started turn index. |
| `cms_complete_turn_writeback` | Stored procedure that writes turn metrics and clears the session active turn marker. |
| `active_turn_index` | Session column holding the running turn number, or `NULL` when no turn is active. |
| `turn_high` | Session column holding the highest turn index started on the turn-control path. |
| `active_turn_attempt` | New nullable session column holding the attempt identifier of the latest `cms_turn_start`. |

---

## Repro

Session `s-386` runs turn `5` on worker attempt `A`. Attempt `A` loses its lock before its end-of-turn writeback reaches PostgreSQL, and worker attempt `B` starts turn `5`.

| Step | What happens | Session state after step |
|---|---|---|
| 1 | Attempt `A` calls `cms_turn_start` for session `s-386`, turn `5`. | `state = 'running'`, `active_turn_index = 5`, `turn_high = 5`. |
| 2 | Attempt `A` finishes the model call and prepares `cms_complete_turn_writeback` for turn `5` (`state = 'idle'`), delayed on the network, pool wait, or worker pause. | Writeback RPC has not yet acquired the session row lock. |
| 3 | Attempt `A` loses its lock; Duroxide delivers turn `5` to attempt `B`. | Both attempts target turn `5`. |
| 4 | Attempt `B` calls `cms_turn_start` for session `s-386`, turn `5` and enters the model call. | `state = 'running'`, `active_turn_index = 5`, `turn_high = 5`. |
| 5 | Attempt `A`'s delayed `cms_complete_turn_writeback` reaches PostgreSQL, acquires the row lock, and checks `turn_high <= 5` (`5 <= 5` is true). | `state = 'idle'`, `active_turn_index = NULL`, `turn_high = 5` (wrong). |
| 6 | User sends a Steer or Stop request for session `s-386` while attempt `B` is still running. | `cms_turn_control_add` sees `active_turn_index IS NULL` and returns `{ refused: "no_turn" }` (wrong). |

**Observed result:** Attempt `B` is still executing turn `5`, but the session row shows `state = 'idle'` and `active_turn_index = NULL`. Every Stop and Steer request fails with `no_turn`.

---

## Why it happens

Migration `0082` fenced `cms_complete_turn_writeback` using only `turn_high <= p_turn_index`. That guard blocks an older turn index such as turn `5` arriving after turn `6` started. It cannot tell two attempts at the same turn index apart because both have `p_turn_index = 5` and `turn_high = 5`.

A JavaScript cancellation check before the RPC cannot close this race. Once the writeback query leaves the worker, a lock loss cannot cancel the in-flight query.

```text
Evidence on stacked base 65664e9e5 (same on origin/main 03c00d0d3):
- packages/sdk/src/migrations/turn-control-0082.ts:356-366
    cms_complete_turn_writeback locks sessions FOR UPDATE, then updates state
    and sets active_turn_index = NULL where (p_turn_index IS NULL OR turn_high <= p_turn_index).
- packages/sdk/src/migrations/turn-control-0082.ts:428
    cms_complete_turn_writeback returns EXISTS(cms_turn_open_controls(p_session_id, p_turn_index))
    even when the session update matched zero rows.
- packages/sdk/src/migrations/turn-control-0083.ts:68-95
    cms_turn_start writes active_turn_index and turn_high, with no attempt identifier.
- packages/sdk/src/migrations/turn-control-0083.ts:171-173
    cms_turn_control_add refuses with {"refused":"no_turn"} when active_turn_index IS NULL.
- packages/sdk/src/session-proxy.ts:5304,5982-5984,6028-6066
    runTurn calls turnStart (through cmsRetryCritical), checks lockCut() before writeback, and invokes completeTurnWriteback.
```

---

## The fix

Each turn-control attempt generates one UUID (`attemptId`) and passes it to both `cms_turn_start` and `cms_complete_turn_writeback`. Migration `0108` stores that identifier in `sessions.active_turn_attempt`, and `runTurn` checks `lockCut()` before every `turnStart` retry so a cancelled attempt never re-sends `turnStart`. When `turn_high = p_turn_index` and the stored non-null attempt differs, `cms_complete_turn_writeback` skips the session update and returns `false`.

### Same repro with the fix

| Step | What happens | Session state after step |
|---|---|---|
| 1 | Attempt `A` generates `attemptId = 'att-a'` and calls `cms_turn_start` for turn `5`. | `state = 'running'`, `active_turn_index = 5`, `turn_high = 5`, `active_turn_attempt = 'att-a'`. |
| 2 | Attempt `A` sends `cms_complete_turn_writeback` for turn `5` with `p_attempt_id = 'att-a'`, delayed on the network, pool wait, or worker pause. | Writeback RPC has not yet acquired the session row lock. |
| 3 | Attempt `A` loses its lock; Duroxide delivers turn `5` to attempt `B`. | Attempt `B` generates `attemptId = 'att-b'`. |
| 4 | Attempt `B` calls `cms_turn_start` for turn `5` with `p_attempt = 'att-b'`. | `state = 'running'`, `active_turn_index = 5`, `turn_high = 5`, `active_turn_attempt = 'att-b'`. |
| 5 | **Differs:** Attempt `A`'s writeback acquires the lock, sees `turn_high = 5` and `'att-b' <> 'att-a'`, skips the `sessions` update, records metrics, and returns `false`. | `state = 'running'`, `active_turn_index = 5`, `turn_high = 5`, `active_turn_attempt = 'att-b'` (right). |
| 6 | **Differs:** User sends Steer and Stop for session `s-386`. | `cms_turn_control_add` accepts both on turn `5` (right). |
| 7 | Attempt `B` finishes and calls `cms_complete_turn_writeback` with `p_attempt_id = 'att-b'`. | `active_turn_attempt` matches `'att-b'`; `active_turn_index` clears to `NULL`, `active_turn_attempt` stays `'att-b'`, and writeback returns `true` for open controls (right). |

### Legacy and 23-argument writeback path

Keeping `p_attempt` and `p_attempt_id` defaulted to `NULL` preserves existing callers.

| Step | What happens | Session state after step |
|---|---|---|
| 1 | Legacy caller or existing test calls 4-argument `cms_turn_start` (or `cms_set_active_turn_index`). | `active_turn_attempt = NULL`. |
| 2 | Caller invokes 23-argument `cms_complete_turn_writeback` (`p_attempt_id` defaults to `NULL`). | Guard sees `active_turn_attempt IS NULL`; session update runs as before (right). |
| 3 | If a newer attempt `B` started with `'att-b'` before an old worker's 23-argument writeback arrives (`p_attempt_id = NULL`). | Guard sees `active_turn_attempt = 'att-b'` and `NULL <> 'att-b'`; old writeback is skipped (right). |

---

## What the fix does not cover

Three narrow edge cases remain outside this migration:

| Case | Example | Why not covered here |
|---|---|---|
| Late in-flight `cms_turn_start` from attempt `A` | Attempt `A` calls `cms_turn_start(5, 'att-a')`, pauses after sending the RPC, and loses its lock. Attempt `B` starts turn `5` with `'att-b'`. `A`'s already-in-flight `cms_turn_start` then commits, setting `active_turn_attempt = 'att-a'`. When `B` finishes, `B`'s writeback is skipped and returns `false`, leaving `state = 'running'` and `active_turn_index = 5` until the next turn starts. | `runTurn` now checks `lockCut()` before every `turnStart` call and retry inside `cmsRetryCritical`, closing the 111 s retry-loop path. Only a single RPC already on the wire before lock loss remains. Ordering attempts across workers without an orchestration-supplied attempt counter requires a versioned orchestration change outside this migration. |
| Late `cms_turn_end` from attempt `A` | Attempt `A` sends `cms_turn_end` for turn `5` (for example after `earlyStop` or carried steers), then loses its lock. Attempt `B` starts turn `5` before `A`'s RPC locks the row. `A`'s `cms_turn_end` closes turn `5` controls and sets `active_turn_index = NULL`. | Unlike writeback, `cms_turn_end` also runs on `already-committed` recovery without calling `turnStart`, so fencing it requires persisting `attemptId` in the commit file. Passing `attemptId` through `catalog.turnEnd` also changes 19 exact-argument assertions in existing test files outside the migration-pin relaxation. Note: fencing `cms_complete_turn_writeback` to return `false` already eliminates the common path where `B`'s open controls caused `A` to call `turnEnd`. |
| Mixed-version retry by an older worker | New worker `A` starts turn `5` with `'att-a'` and loses its lock. Pre-0108 worker `B` retries turn `5` with 4-argument `cms_turn_start`, setting `active_turn_attempt = NULL`. If `A`'s writeback arrives later, `active_turn_attempt IS NULL` allows it. | Existing live orchestration test wraps `turnStart` with a 2-argument shim while letting `completeTurnWriteback` pass `attemptId`. Allowing `active_turn_attempt IS NULL` preserves that contract and avoids editing non-pin tests. |

---

## Rejected alternatives

| Alternative | Reason rejected |
|---|---|
| Re-check `activityCtx.isCancelled()` right before the SQL call | Cannot revoke a writeback RPC already sent to PostgreSQL. |
| Require a non-null 24th argument on `cms_complete_turn_writeback` | Breaks existing 23-argument SQL callers in `turn-control-cms.test.js` and rolling pre-0108 workers. |
| Clear `active_turn_attempt = NULL` inside `cms_complete_turn_writeback` | Allows an older worker's late 23-argument writeback to clobber the winning attempt's finished `state`, `last_error`, and `wait_reason` after the turn ends. Keeping `active_turn_attempt` pinned to `turn_high` prevents that and matches `turn_high` lifetime semantics. |
| Add a separate `cms_complete_turn_writeback_v2` function | Leaves `completeTurnWriteback` callers split across two procedures; dropping the 23-argument signature and recreating with `DEFAULT NULL` matches migration `0083` (`cms_turn_control_add`) and keeps `to_regproc` unambiguous. |

---

## Compatibility and risks

| Area | Guarantee and risk note |
|---|---|
| SQL schema | `sessions.active_turn_attempt` is a nullable `TEXT` column with no non-null default. Adding it is metadata-only in PostgreSQL 16 and HorizonDB. |
| SQL signatures | Both `cms_turn_start` and `cms_complete_turn_writeback` keep all existing arguments and return types (`JSONB` and `BOOLEAN`). Each adds one trailing `DEFAULT NULL` parameter. |
| TypeScript API | `SessionCatalog.turnStart` adds optional `attemptId?: string`. `CompleteTurnWritebackInput` adds optional `attemptId?: string \| null`. Omitting `attemptId` sends the 4-arg and 23-arg queries. |
| Metrics and events | A fenced writeback skips the `sessions` update but still updates `session_metrics`, inserts `session_turn_metrics`, and emits `session.turn_completed` with `turnIndex`. This matches migration `0082` behavior and keeps the event payload schema unchanged. |
| Lifetime resets | `cms_turn_lifetime_reset` and `cms_archive_system_session_for_restart` reset `active_turn_attempt = NULL` with `turn_high = -1`. Revived sessions start clean. |
| Lock ordering | Both updated procedures lock `sessions ... FOR UPDATE` before any `session_events` insert. This preserves the migration `0105` lock-order invariant. |
| Rolling deploy | Dropping and recreating both procedures with a trailing `DEFAULT NULL` inside one transaction avoids overload ambiguity. No `RETURNS TABLE` shape changes. |
| Formal verification | `docs/formal/TurnControlAttemptFence.tla` separates Duroxide `lockHolder` from DB `activeAttempt`. Safety holds under `AllowLateStart = FALSE` (retry loop closed by `lockCut()`). A dedicated `AllowLateStart = TRUE` fault config confirms the residual in-flight `cms_turn_start` limit is genuinely captured. |

---

## Rules relaxed for this change

| Rule | Why required | Exact changes touched | Approval |
|---|---|---|---|
| `sql-migration` | Fencing concurrent writebacks at the same turn index requires a new column on `sessions` and updated `cms_turn_start`, `cms_complete_turn_writeback`, `cms_turn_lifetime_reset`, and `cms_archive_system_session_for_restart` procedures. | New migration `0108` (`turn_control_attempt_fence`): adds `sessions.active_turn_attempt TEXT`; updates `cms_turn_start`, `cms_complete_turn_writeback`, `cms_turn_lifetime_reset`, `cms_archive_system_session_for_restart`; adds `0108_diff.md`; registers `0108` in `cms-migrations.ts`. Stacked on `waldemort/issue-343-decision-performance-inference-ledger-in` (`0107`). | Approved by Affan Dar on 2026-12-11 (PST) in the Blackfinger session that started this run. |
| `existing-test-edit` | `tool-composition-historical.test.js` pins the exact migration file list and git-blob SHA-1 hashes in `composition-migrations.json`. | Only `packages/sdk/test/fixtures/composition-migrations.json` has edited existing lines (updated `src/cms-migrations.ts` hash and added `0108` entries). `packages/sdk/test/local/turn-control-cms.test.js` receives an appended-only block (`0` deleted or modified lines, allowed by the batch rule). All other new tests live in new files. | Approved by Affan Dar on 2026-12-11 (PST) for migration pin files only. |

---

## Source References

| Topic | Repository & File | Commit |
|---|---|---|
| Existing `turn_high <= p_turn_index` writeback fence and lifetime resets | `microsoft/PilotSwarm` `packages/sdk/src/migrations/turn-control-0082.ts:132-147,320-430,482-537` | `65664e9e5` |
| Existing `cms_turn_start`, `cms_turn_control_add`, and `cms_turn_end` | `microsoft/PilotSwarm` `packages/sdk/src/migrations/turn-control-0083.ts:62-95,171-176,196-259` | `65664e9e5` |
| `SessionCatalog` and `PgSessionCatalog` turn-control methods | `microsoft/PilotSwarm` `packages/sdk/src/cms.ts:74-81,1279,1453,2257-2266,3367-3398` | `65664e9e5` |
| `runTurn` turn-control lifecycle, `lockCut`, and `already-committed` recovery | `microsoft/PilotSwarm` `packages/sdk/src/session-proxy.ts:2243-2250,2339-2442,2566-2589,5301-5311,5982-5984,6026-6068` | `65664e9e5` |
| Existing 23-argument writeback SQL calls | `microsoft/PilotSwarm` `packages/sdk/test/local/turn-control-cms.test.js:192-210,400-404,534-537` | `65664e9e5` |
| Exact `turnEnd` argument assertions in existing tests | `microsoft/PilotSwarm` `packages/sdk/test/local/turn-control-run-turn.test.js:109,123,145,982` and `packages/sdk/test/local/workflow-simplified-turn-fence.test.js:369-410` | `65664e9e5` |
| Existing 2-argument `turnStart` wrapper in live test | `microsoft/PilotSwarm` `packages/sdk/test/local/turn-control-orchestration-live.test.js:162-170` | `65664e9e5` |
| Migration inventory pin fixture | `microsoft/PilotSwarm` `packages/sdk/test/fixtures/composition-migrations.json` | `65664e9e5` |
