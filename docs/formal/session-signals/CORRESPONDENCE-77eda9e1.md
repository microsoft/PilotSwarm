# Concurrent coalescing acknowledgement

Bound code: `77eda9e1b8ab52fcc338457f7e91e36480c1f3b4`.
Baseline: `9fc91c5e31475a54dae835efe758914b8dba1658`.
Checked 2026-12-15 with Java 17, TLC 2.19 / tla2tools 1.7.4,
two workers, 2 GiB heap and the repository runner.
This is a bounded model check plus concrete PostgreSQL regressions, not a proof.

The previous model made the follower decision atomic and therefore missed
READ COMMITTED statement snapshots straddling a creator acknowledgement.
This was a model coverage finding and a reproduced reliability defect,
not a newly established exploitable vulnerability.

## Code and rule correspondence

Paths below are relative to `packages/sdk/src/migrations/`.
Unchanged mappings for the other five modules and retention/finish actions
remain in [the integration correspondence](CORRESPONDENCE-dfeee989.md).
Only `webhooks-0111.ts` changed production behavior in this follow-up;
the unmerged migration remains editable, and its exact SQL companion was regenerated.

| Model action/rule | Code at bound head | Classification |
|---|---|---|
| `ReadFollower` / `snapshot.ready` | `webhooks-0111.ts:614-615`, plain coalescing read after the per-key advisory lock | Code behavior: one statement snapshot |
| `CheckCreator` / `snapshot.pending` | `webhooks-0111.ts:620-624`, separate receipt/outbox lookup and pending error | Code behavior: a later statement snapshot |
| `ExhaustCreator` | `webhooks-0111.ts:622`, `attempts<8 OR leased_until>now()` | Model simplification: one Boolean represents an exhausted, expired creator; no lease clock or attempt enumeration |
| `RetryPendingFollower` | `WEBHOOK_TARGET_PENDING` rolls back the routing transaction; later claims retry | Model simplification: reset one abstract follower, without retry counters/backoff |
| `DeleteOutbox` acknowledgement | `webhooks-0111.ts:664-691`, queued finish updates readiness before deleting the creator outbox in the same transaction | Code behavior: readiness and outbox removal become visible together |
| `ConsumePrompt` acknowledgement | `webhooks-0111.ts:693-712`, correlated disposition updates readiness before deleting outbox work | Code behavior: consumption may acknowledge independently of the routing lease |
| `ResolveFollower`, correct branch | `webhooks-0111.ts:625-641`, conditional conflict update, then fresh identity read if no row was updated | Code behavior: the latest locked conflicting row wins over stale local readiness |
| `ResolveFollower`, `stale-ready` fault | Baseline `webhooks-0111.ts:629-633`, unconditional replacement | Implementation-shaped pre-fix comparison |
| `RouteFollower` | Existing acknowledged creator path and guarded-update recovery set `v_coalesced` | Code behavior, abstracting actual IDs to original versus replacement |
| `NoConsumedReplacement` | A consumed or queued-acknowledged creator must not be replaced *at the replacement decision* | Rule to evaluate: record acknowledgement at that decision, not after a legitimate earlier recovery |
| `W_StaleReadRecovered` | Exhausted-creator regression gates immediately before the insert, after both earlier reads | Reachability rule: acknowledgement after the outbox check can still preserve the original identity |
| `W_ExhaustedRecovery` | Existing exhausted/crashed creator replacement | Reachability rule: the guard must not disable genuine unacknowledged recovery |

`snapshot.ackAtCheck` is witness-only history: no routing action reads it.
The historical `NoConsumedReplacement` name is retained; the expanded model
also rejects replacement after a queued acknowledgement, while permitting
replacement before any acknowledgement. Previously its only replacement
action was already restricted to consumed receipts.

## Concrete PostgreSQL schedules

`packages/sdk/test/local/webhooks-store.test.js:212-279` declares three
concurrent tests with independent schemas and real stored procedures:

1. Hold the sessions table after the follower's coalescing read. Commit
   creator queued finish, verify readiness is true and creator outbox absent,
   then release the follower.
2. The same schedule with a correlated consumed disposition.
3. Give the creator eight attempts and an expired lease. A test-only
   `BEFORE INSERT` advisory barrier stops the follower after its outbox
   check but before conflict resolution. Commit consumed acknowledgement,
   then let the conflict update inspect the newly committed row.

Each barrier is observed with `pg_blocking_pids`, not an arbitrary sleep.
The tests assert original session/creator identity, `coalesced=true`,
and persisted readiness. All three fail with wrong-session replacement
against the exact baseline migration and pass with the fix. The complete
four-file PostgreSQL/native validation passes 138 tests, including existing
terminal/deleted/orphan recovery.

## Lock argument

Routing still locks its own outbox and receipt, then takes the existing
per-key advisory lock. The conflict-row lock remains at the existing
`INSERT ... ON CONFLICT` point. Finish/disposition lock their creator's
outbox/receipt before updating the map. No earlier map lock or acquisition
of creator receipt/outbox locks was added to the follower.

PostgreSQL evaluates the conflict predicate against the latest conflicting
row under its row lock, including an acknowledgement committed after the
statement snapshot. A suppressed update retains that lock until transaction
end, so the subsequent plain read preserves the same mapping. This adds
no reversed lock acquisition relative to the old replacement path; it is
not a proof of deadlock freedom for all unrelated store operations.
The guard applies only to unready-creator recovery, not terminal/orphan recovery.

## Results and bounds

All **42/42 cases** match: **8 PASS, 34 expected named safety violations**,
six SANY passes, zero unexpected/PARTIAL/VOID/missing outcomes.
`routing.correct` explores **1,088 distinct states**; unchanged
`review.correct` explores 288. Routing has one creator, one follower,
one exhaustion transition per attempt lifetime, one replay, four finish
phases, consumption and shutdown. It has five implementation-shaped
comparisons and seven reachability witnesses. The stale-read comparison
violates `NoConsumedReplacement`; the additional witness reaches
read-false, check-expired, acknowledge, preserve-original in that order.
The existing correct case is the fixed half of the same-bound comparison;
there is no duplicate fixed configuration. Fairness assumptions are unchanged.

Root build, 3,484 SDK unit passes (one pre-existing skip), 67 API passes,
and 138 PostgreSQL/native passes succeeded. No test concurrency was reduced.
The unchanged 193-case consistency packet was not rerun here; its previous
binding and results remain historical, not newly claimed.

Excluded: arbitrary lease clocks, distributed side effects, arbitrary
creator/follower/replay counts, and acknowledgement only *after* a valid
replacement. An already-started creator whose exhausted lease has expired
can still perform a late external effect; this change does not fence or
cancel it. The model does not execute SQL or prove isolation/lock behavior,
which the controlled PostgreSQL schedules check separately. No new UI,
model-provider, live cloud or deployment validation is claimed.
