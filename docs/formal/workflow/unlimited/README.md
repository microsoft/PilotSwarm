# Unlimited Workflow retention

Pruning must preserve the behavior of a serial Workflow.
`WorkflowRetentionReads` compares the retained rows with an independent complete history at every step.
`WorkflowUnlimitedRetention` checks crashes and races between helper deletion and the catalog commit.

## Observable behavior

The comparison uses seven visits. State A runs at visits 1 and 5. State B runs at every other visit.
The first output of A must survive until its replacement. A missing successor must not pin that old output forever.

| User promise | Model check |
|---|---|
| Same latest business outputs, next route and first receive deadline | `SameOutputs`, `SameRoutes`, `SameDeadlines` |
| A retried input receives its original answer within the dedupe window | `SameReceipts`, `Wit_Retry` |
| The same holds after the window while the sending Workflow does not know that its message arrived | `SameReceipts`, `Wit_LateRetry` |
| Other messages go after the window, also when no visit goes | `ExpiredReclaimed` |
| A consumed input still counts against its sender's limit | `SameRateLimit` |
| Replaying an old admission does not insert it again | `SameAdmissions` |
| Each retained visit has its pinned KV revision and events | `NoMissingRead`, `SameTimeline` |
| Superseded outputs do not accumulate | `RareOutputReclaimed`, `BoundedRows`, `Wit_Rare` |

The sender is one input below the limit before acceptance.
The model probes ages 599, 600, 86,399, 86,400 and 86,401 seconds.
The rate window excludes age 600. The receipt guarantee applies below age 86,400, and later while `Heard` did not happen.
`Kept` is the one condition for the message and for the visit that took it (`inboxKeptSql` in `store.ts`).

## Admission order

`history.wall-clock` moves the database clock backward before visit 3. This failed visit has no business output pin.
Timestamp order deletes it at rollover, leaving the next admission without its predecessor.
`Admit` assigns a monotonic number under the run lock. Both pruning phases use `AdmissionWindow`, not the reader's timestamp order.
`history.rollback` reaches the same race with visit 3 intact.

## Admission retries

`Prune` advances each root state's floor to the highest ordinal ever deleted for that state.
The same transaction saves the original predecessor ID before unlinking a retained visit.
`Lookup` checks the row and floor together under the run lock.

| Retry | Answer |
|---|---|
| Retained row, even below the floor | Compare against `COALESCE(predecessor_id, original_predecessor_id)` and return the receipt on a match. |
| Missing row at or below the floor | Report stale. Do not insert. |
| Missing row above the floor | Follow normal admission checks. |

`history.unlink` replays a retained visit after unlink. `history.below` replays a retained receive below its floor.
`history.zombie` removes the fence and allows a duplicate. `history.regress` deletes an older pin after a newer visit.

## Boundaries

Safety explores four visits, two admissions per execution, the newest two visits and one-item pages.
Production retains 500 visits. The terminal stops the run and stays in its final window.
Only script, wait, decision, send and receive can leave the window. The witness cases share their serial admission abstraction.
Parallel, agent, spawn, approval and request represent one unsupported class.

Controller 1.3.0 still compares numeric limits. `workflow.plan` maps unlimited to `Number.MAX_SAFE_INTEGER` for live runs and 10,000 for tests.
The model scales the live ceiling above every explored step. It makes no claim beyond the representable counter range.

| Action | Store or controller boundary |
|---|---|
| `ControllerAdmit`, `EffectComplete`, `Collect`, `HelperEnds` | Admission, result commit and collection are separate. The helper can finish later. |
| `ControllerCan`, `Plan` | Reset the execution count, not the run total. Run retention in the new execution's plan activity. |
| `PruneReadCandidates` | Read candidate IDs without holding the session or run lock. |
| `PruneDuroxideHelpers` | Remove only terminal helpers. Retry accepts an already absent helper. |
| `Sweep`, `PruneExecutions` | A competing sweep may win. A separate call retains at most two old controller executions. |
| `PruneCommitCms` | Lock session then run. Intersect eligible IDs with cleared IDs, unlink predecessor references, delete and count together. |
| `ChangePin`, `Control` | A new reference can block deletion. A committed end freezes the source for re-run. |
| `ReaderKeysetPage` | Return the greatest retained key below the cursor at this read. No snapshot across calls. |
| `RerunAttempt` | Refuse a step-level copy after any pruning. Fresh starts are outside this model. |
| `Crash` | Lose local progress before or after either commit. Retry from discovery. |

`pinned` represents one reference changing between scan and commit. The separate read model computes the retained set from stored rows.
Neither model verifies SQL syntax, provider APIs or physical row sizes.
`WfPaging` covers agent cleanup, not these reader pages. `WfIdleWake` covers command-less waits, not productive admissions.

## Progress after recovery

`LiveSpec` checks a serial loop with one permanent pin and two recent visits.
Weak fairness advances the controller and helpers. The store accepts writes, helpers finish by cleanup and no new pins or commands arrive.
The model renumbers survivors after rollover only if both the helper and catalog sets match and no link dangles.
It does not reset real run counters. The `no-prune` control reaches the exploration bound without restoring the retained set.
The progress result does not cover growing audit history or indefinite prune failures.

## Reproduce

This packet contains 57 cases: 26 in `WorkflowUnlimitedRetention` and 31 in `WorkflowRetentionReads`. Code bindings live in [CORRESPONDENCE-8431ca80.md](./CORRESPONDENCE-8431ca80.md).

Use the pinned toolchain from the other Workflow packets. Generate configurations from the committed tables.

```bash
python3 gen-cases.py
./check-packet.sh
TLA_TOOLS=/path/to/tools ./run-tlc.sh /path/to/results
```

Compare each log with `expected` in `cases.json`. Witnesses deliberately violate negated reachability checks.
The crash witness loses a helper reply, retries, commits, then crashes before the plan reply.
It reads a page after replay and refuses a step-level re-run.
