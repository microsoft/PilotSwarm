# Design Spec — Issue 175: Close Open Turn Controls on Session Soft Delete

**Status:** Proposed
**Repository:** `microsoft/PilotSwarm` (base commit `03c00d0d3` on `origin/main`)
**Issue:** [microsoft/PilotSwarm#175](https://github.com/microsoft/PilotSwarm/issues/175)

---

## Summary

Soft-deleting a live session leaves its open turn controls and carried steers unclosed in the database, and leaves its active turn marker set. Every other terminal state write closes open controls in SQL, so soft delete breaks that invariant. This change adds one CMS migration that locks the session row, closes open controls with reason `terminal`, clears the active turn marker, and sets `deleted_at`.

---

## Background

Session turn control records user steers and stops as events on a running turn. Outcome events close them when the turn or session ends. Multiple SDK callers soft-delete sessions through one stored procedure without first writing a terminal session state.

| Name | Meaning |
|---|---|
| `cms_soft_delete_session` | Stored procedure that marks a session row deleted and cleans its summary rows. |
| `cms_turn_close_all` | Stored procedure that writes closing events for open controls and unclosed carried steers. |
| `active_turn_index` | Session column holding the running turn number, or `NULL` when no turn is active. |
| `session.control_outcome` | Event closing one open `user.steer` (`not_delivered`) or `user.stop` (`stopped`). |
| `session.carried_steers_closed` | Event closing carried steers that never ran, recording `seqs`, `turnIndex`, and `reason`. |

---

## Repro

Session `tc-42` finishes turn 1 with one carried steer, starts turn 2, receives one steer and one stop, and is soft-deleted mid-turn.

| Step | What happens | State after step |
|---|---|---|
| 1 | Turn 1 starts on session `tc-42`. | `active_turn_index = 1`, `deleted_at = NULL`. |
| 2 | User adds steer `seq = 10` on turn 1; turn 1 ends without running it. | `seq = 10` gets outcome `carried`; no closing event exists. |
| 3 | Turn 2 starts on session `tc-42`. | `active_turn_index = 2`, `deleted_at = NULL`. |
| 4 | User adds steer `seq = 21` and stop `seq = 22` on turn 2. | Both controls are open; neither has `session.control_outcome`. |
| 5 | Caller invokes `cms_soft_delete_session('tc-42')` (for example via client delete or orchestration `deleteAfterCancel`). | `deleted_at` is set; `active_turn_index` stays `2`; `seq = 21` and `seq = 22` remain open; `seq = 10` has no `session.carried_steers_closed` event (wrong). |

**Observed result:** The soft-deleted row still reports `active_turn_index = 2`. Event history leaves `seq = 21` and `seq = 22` without outcomes and leaves carried steer `seq = 10` unclosed.

---

## Why it happens

When any caller writes a terminal state (`completed`, `failed`, or `cancelled`) through `cms_update_session`, SQL clears `active_turn_index` and calls `cms_turn_close_all(p_session_id, 'terminal')`. In contrast, `cms_soft_delete_session` only reads `is_system` without a row lock and updates `deleted_at` and `updated_at`. Six delete callers reach `cms_soft_delete_session` without writing a terminal state first. Those callers are orchestration delete (`deleteAfterCancel = true`), `PilotSwarmClient.deleteSession`, the workflow delete hook, the Sweeper, the Resource Manager, and workflow store cleanup.

```text
Evidence on origin/main (03c00d0d3):
- packages/sdk/src/migrations/turn-control-0082.ts:460,473-475
    cms_update_session clears active_turn_index and calls cms_turn_close_all(..., 'terminal').
- packages/sdk/src/migrations/workflow-outcome-retention-0096.ts:212-237
    cms_soft_delete_session reads is_system (no FOR UPDATE) and updates deleted_at only.
- packages/sdk/src/migrations/catalog-and-event-wake-0105.ts:15-20,178-194
    trg_session_events_seq_order requires taking sessions FOR UPDATE before INSERT INTO session_events.
- packages/sdk/src/orchestration/agents.ts:577,600-615
    cancelSession skips updateCmsState('cancelled') when deleteAfterCancel = true.
- packages/sdk/src/client.ts:736
    PilotSwarmClient._deleteOneSession calls softDeleteSession directly.
```

---

## The fix

Add CMS migration `0106` (`turn_control_soft_delete`) replacing `cms_soft_delete_session`. The procedure locks the `sessions` row `FOR UPDATE` first (matching migration `0105`), rejects system sessions, calls `cms_turn_close_all(p_session_id, 'terminal')`, clears `active_turn_index = NULL`, and sets `deleted_at = now()`.

### Main scenario with the fix

| Step | What happens | State after step |
|---|---|---|
| 1–4 | Same setup on session `tc-42` through turn 2 with open `seq = 21`, `seq = 22`, and carried `seq = 10`. | `active_turn_index = 2`; `seq = 21` and `seq = 22` open; `seq = 10` unclosed. |
| 5 | **Caller invokes `cms_soft_delete_session('tc-42')`: locks the row `FOR UPDATE`, calls `cms_turn_close_all('tc-42', 'terminal')`, clears `active_turn_index`, sets `deleted_at`.** | `deleted_at` is set; `active_turn_index = NULL`; `seq = 21` gets `not_delivered`; `seq = 22` gets `stopped`; `seq = 10` gets one `session.carried_steers_closed` event with `reason = 'terminal'` (right). |

### Second path: nothing open or repeat delete

| Step | What happens | State after step |
|---|---|---|
| 1 | Caller invokes `cms_soft_delete_session('tc-42')` again (or on a session with no open controls). | Row is locked `FOR UPDATE`. |
| 2 | `cms_turn_close_all('tc-42', 'terminal')` finds zero open controls and zero unclosed carried steers. | Zero new `session_events` rows are inserted; `active_turn_index = NULL`; `deleted_at` is set. |

---

## What the fix does not cover

- **24-hour event purge:** The Resource Manager `purge_old_events` path removes `session_events` rows older than 24 hours, including live sessions. Example: a turn running longer than 24 hours loses its open control events before delete or turn end.
- **Trigger-cascaded workflow sessions:** Deleting an owner session fires `workflow_on_owner_session_ended`, which sets `deleted_at` on child workflow sessions directly. Example: if a workflow controller row ever held turn controls, that trigger does not call `cms_turn_close_all` (workflow controllers do not run chat turns today).
- **Historical rows deleted before `0106`:** Rows soft-deleted under migration `0096` keep their old state until revived or deleted again. Example: a row deleted yesterday still waits for `cms_turn_lifetime_reset` on revive to close any leftover controls.

---

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Close controls in `PilotSwarmClient.deleteSession` or `cancelSession` | Not atomic across two round trips and misses five other direct callers of `cms_soft_delete_session`. |
| Call `cms_update_session(..., { state: 'cancelled' })` before soft delete | Overwrites `sessions.state` on deleted rows and still forces every caller to coordinate two writes. |
| Edit migration `0082` or `0096` in place | Breaks append-only migration history; databases already past `0096` would never apply the fix. |

---

## Compatibility and risks

- **Signature and callers:** `cms_soft_delete_session(p_session_id TEXT) RETURNS VOID` keeps its exact signature and system-session guard (`Cannot delete system session`). Missing rows skip `cms_turn_close_all` and keep existing cleanup on `session_child_outcomes` and `session_metric_summaries`.
- **Lock order (`0105`):** Taking `SELECT is_system ... FROM sessions WHERE session_id = p_session_id FOR UPDATE` before `cms_turn_close_all` matches migration `0105` and every procedure in `0082`/`0083`, preventing `40P01` lock-order deadlocks with concurrent writers.
- **Revive idempotency:** When a deleted session is revived, `cms_turn_lifetime_reset` calls `cms_turn_close_all(p_session, 'terminal')`. That helper skips controls that already have outcomes and skips carried steers already in `session.carried_steers_closed`. Revive writes no duplicate events, so the existing revive test passes unchanged.
- **Migration safety:** Migration `0106` uses `SET LOCAL lock_timeout = '5s'`, quote-escapes the schema identifier, and modifies only one function, keeping the branch self-contained for stacked follow-up changes.

---

## Rules relaxed for this change

| Rule | Why the fix needs it | Exact scope touched | Approval |
|---|---|---|---|
| `sql-migration` | Closing turn controls atomically for all six delete callers requires replacing `cms_soft_delete_session` in SQL. | One new migration `0106` (`packages/sdk/src/migrations/turn-control-soft-delete-0106.ts`, `0106_diff.md`, registered in `packages/sdk/src/cms-migrations.ts`). Replaces only `cms_soft_delete_session(TEXT)`. | Owner Affan Dar relaxed `sql-migration` on 2026-12-11 (PST) in the Blackfinger session that started this run. |
| `existing-test-edit` | `tool-composition-historical.test.js` pins the exact file list and git blob hashes of `src/cms-migrations.ts` and `src/migrations/*`. | Only `packages/sdk/test/fixtures/composition-migrations.json`: update `src/cms-migrations.ts` blob hash and add entries for `src/migrations/0106_diff.md` and `src/migrations/turn-control-soft-delete-0106.ts`. Zero assertions in any test file are edited. | Owner Affan Dar relaxed `existing-test-edit` for migration pin files only on 2026-12-11 (PST) in the Blackfinger session that started this run. |

---

## Source References

| Claim | Repo | Location | Commit |
|---|---|---|---|
| Terminal state close in `cms_update_session` | `pilotswarm` | `packages/sdk/src/migrations/turn-control-0082.ts:438-477` | `03c00d0d3` |
| `cms_turn_close_all` and `cms_turn_lifetime_reset` | `pilotswarm` | `packages/sdk/src/migrations/turn-control-0082.ts:97-147` | `03c00d0d3` |
| Current `cms_soft_delete_session` without close or lock | `pilotswarm` | `packages/sdk/src/migrations/workflow-outcome-retention-0096.ts:212-237` | `03c00d0d3` |
| Lock-order invariant (`sessions FOR UPDATE` before `session_events`) | `pilotswarm` | `packages/sdk/src/migrations/catalog-and-event-wake-0105.ts:15-20,178-194` | `03c00d0d3` |
| Orchestration delete skips `updateCmsState('cancelled')` | `pilotswarm` | `packages/sdk/src/orchestration/agents.ts:563-615` | `03c00d0d3` |
| Client direct soft delete | `pilotswarm` | `packages/sdk/src/client.ts:727-739` | `03c00d0d3` |
| Other direct callers (`worker`, `sweeper`, `resourcemgr`, `workflow/store`, `session-definition-store`) | `pilotswarm` | `packages/sdk/src/worker.ts:1226`, `packages/sdk/src/sweeper-tools.ts:163-167`, `packages/sdk/src/resourcemgr-tools.ts:716`, `packages/sdk/src/workflow/store.ts:4044,4626,4629,4660`, `packages/sdk/src/workflow/session-definition-store.ts:521` | `03c00d0d3` |
| Existing revive test kept unchanged | `pilotswarm` | `packages/sdk/test/local/turn-control-cms.test.js:489-517` | `03c00d0d3` |
| Migration pin fixture and check | `pilotswarm` | `packages/sdk/test/fixtures/composition-migrations.json`, `packages/sdk/test/local/tool-composition-historical.test.js:38-50` | `03c00d0d3` |
