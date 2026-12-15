# Durable signals and webhook boundaries

The packet checks orchestration 1.0.89, its 88-to-89 hand-off and webhook
routing/retention. Released 1.0.82–1.0.88 handlers stay registered and frozen.
The [current correspondence](CORRESPONDENCE.md) binds code
`2a6d1546e80d9ad3c45ff2af27e52c2cc9781c06`, including assumptions, concrete regressions and exclusions.
Unreleased intermediate bindings are consolidated here; Git preserves them.

**A bounded model check is not a proof of the TypeScript or SQL implementation.**

| Module | Boundary and bounds | Cases |
|---|---|---|
| `SignalWait` | One parked wait, one arrival each of Stop/accepted input/matching signal/timeout; time 0..3, deadline 2; one continue-as-new. | 2 PASS, 4 deliberate violations |
| `WaitScopes` | One observation, one replacement (wait IDs 1/2 or turn 7), one stale timer and one Stop. | 1 PASS, 3 deliberate violations |
| `SignalHandoff` | One 88-to-89 hand-off; historical replay and 21 presence tokens, including two unread inputs, title lock, tool bindings and opening-prompt state. | 1 PASS, 2 deliberate violations, 1 implementation-shaped comparison |
| `RollingDeploy` | Two workers, abandonment cap 2, one tagged turn and one affinity lock. Generic symbols 82/83 mean actual versions 88/89. | 2 PASS, 1 deployment hazard |
| `ReviewBoundaries` | TypeOK; one error plus ready signal, one turn-close/mint lookup, two wait IDs with/without replacement across a version-check await, one outbox/copy. | 1 PASS, 5 fault/comparison violations, 6 reachability witnesses |
| `WebhookRouting` | TypeOK; one creator/follower, separate readiness/outbox snapshots, guarded conflict resolution, one creator exhaustion, four atomic-finish phases, one payload/replay, consumed/dropped disposition and one shutdown. | 1 PASS, 6 implementation-shaped violations, 8 reachability witnesses |

Wait liveness assumes weak fairness of `Tick`, `Decide` and `Return`, not
free Stop/input/signal arrivals. Hand-off liveness assumes weak fairness of
`Deploy`, `Replay` and `ContinueAsNew`. Passing deployment cases assume
fairness of `UpgradeOne`, `Register`, `Flip`, `Recreate`, `FetchAny`, tagged
`RunTurn` and `LockLapse`. The one-phase hazard is a safety case without
fairness. Review/routing cases add no liveness assumptions.

## Results

2026-12-15, Java 17 / TLC 2.19 (`tla2tools` 1.7.4), two workers, 2 GiB:
**44/44 expected: 8 PASS, 36 expected named safety violations; six SANY
passes; zero unexpected, PARTIAL, VOID or missing outcomes.**
`routing.correct` explores **1,396 distinct states**; `review.correct` 288.
Every counterexample is classified by its configured invariant name.

Operational fault switches alter actions, not invariant definitions.
Positive witnesses establish that error-plus-signal, mint, legitimate and
stale cancellation, acknowledgement, replay and cleanup are reachable.
The late-payload comparison keeps an already-settled failure's payload
deadline after consumption/drop and violates `SettledPayloadDue`. Its fixed
half is the existing correct case at identical bounds. A separate witness
reaches captured replay, late disposition and payload deletion.

Concrete PostgreSQL regressions cover finish/sweep/replay, late consumption
and drop without extending captured deadlines, consumed-before-finish
acknowledgement, and three controlled READ COMMITTED coalescing schedules.
The source contains `TLA(WebhookRouting...)` anchors at the covered SQL
snapshot, conflict-resolution, acknowledgement and payload-clamp boundaries.
Annotations describe correspondence; they do not prove it.

The one-phase deployment counterexample is an existing Duroxide
version-blind-fetch hazard. Register everywhere before admission or use
stop-all/recreate deployment; this packet neither fixes the engine nor
authorizes deployment.

## Exclusions and running

Arrivals form a bounded decision set, not a complete FIFO. Carry fields are
presence tokens, not serialized values. The models do not execute SQL, prove
isolation/deadlock freedom, model arbitrary queue/retry/lease/expiry/crash
schedules, or validate cryptography, browser UI, live model providers,
Workflow controllers or full snapshot recovery. Creator acknowledgement
only after a valid replacement cannot recall an already-started effect.
Pending followers retain the existing finite retry budget.

Run `./check-packet.sh`, then `TLA_TOOLS=<tools> ./run-tlc.sh <output>`.
Runners are shared byte-identically with other formal folders. Cases live
in `cases.tsv`/`cases.json`; generated `.cfg` files are never committed.
Regenerate `SHA256SUMS` last.
