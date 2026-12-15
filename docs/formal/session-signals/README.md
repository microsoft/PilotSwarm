# Durable signals: waits, cancellation and version hand-off

The refreshed model checks the integrated orchestration 1.0.89 and the
88-to-89 hand-off, retaining upstream's immutable 1.0.82–1.0.88 handlers.
The previous 86-to-87 check was bound to code commit
`c209b62973dbc7435f26c16b5098ee8045933826`; see its historical
[action correspondence](CORRESPONDENCE-c209b629.md).
The current packet/routing code binding is
[`77eda9e1b8ab52fcc338457f7e91e36480c1f3b4`](CORRESPONDENCE-77eda9e1.md).
The [previous integration binding](CORRESPONDENCE-dfeee989.md) retains
the unchanged action mappings and historical results.
The [previous follow-up binding](CORRESPONDENCE-cd33c013.md) is historical.
The [earlier review binding](CORRESPONDENCE-27079f62.md) is historical.
The integration binding at [`b6ad0255`](CORRESPONDENCE-b6ad0255.md) is retained
as historical correspondence.
The [85-to-86 correspondence](CORRESPONDENCE-32662381.md) is historical.
The earlier [1.0.84 correspondence](CORRESPONDENCE-9b44e791.md) is historical;
upstream has since released its own 1.0.84, 1.0.85 and 1.0.86.

This is a bounded model check, not a proof of the TypeScript implementation.

| Module | Boundary and bounds | Cases |
|---|---|---|
| `SignalWait` | One parked wait; one arrival each of Stop, accepted input, matching signal and timeout; time 0..3, deadline 2; one continue-as-new. Ordinary waits interrupt/resume; explicit races choose one winner. | 2 PASS, 4 deliberate violations |
| `WaitScopes` | One observed wait, one replacement (wait IDs 1/2 or turn 7), one stale timer and one Stop request. A stale request cannot cancel the replacement. The duplicate historical retarget case is retired. | 1 PASS, 3 deliberate violations |
| `SignalHandoff` | One 88-to-89 hand-off; historical replay, 21 abstract durable-state tokens including two unread inputs, title lock and tool bindings, and activation of signals only on the new handler. | 1 PASS, 2 deliberate violations, 1 implementation-shaped comparison |
| `RollingDeploy` | Existing generic model reused unchanged: two workers, abandonment cap 2, one tagged turn and one affinity lock. Here its symbols 82/83 denote actual versions 88/89. | 2 PASS, 1 expected deployment hazard |
| `ReviewBoundaries` | TypeOK; one error plus ready signal, one turn-close/mint lookup, two wait IDs with/without replacement across a version-check await, one outbox acknowledgement/copy purge. | 1 PASS, 5 fault/comparison violations, 6 reachability witnesses |
| `WebhookRouting` | TypeOK; one creator/follower, separate readiness and outbox snapshots, guarded conflict resolution, one creator exhaustion, four finish phases with status/delete/retention triggers, queued/failure outcome, one payload/replay, consumption before/after finish and one shutdown. | 1 PASS, 5 implementation-shaped violations, 7 reachability witnesses |

The waiting liveness cases assume weak fairness of `Tick`, `Decide` and
`Return`; they do not force free Stop/input/signal arrivals. The hand-off
liveness case assumes weak fairness of `Deploy`, `Replay` and `ContinueAsNew`.
The passing deployment cases assume weak fairness of deployment actions
(`UpgradeOne`, `Register`, `Flip`, `Recreate`), `FetchAny`, tagged `RunTurn`
and `LockLapse`, and check eventual turn execution. The one-phase hazard
case checks safety with `Spec`, without fairness.

## Refreshed results

2026-12-15, at code head `77eda9e1b8ab52fcc338457f7e91e36480c1f3b4`,
Java 17 / TLC 2.19 (`tla2tools` 1.7.4), two workers:
**42/42 expected: 8 PASS, 34 expected named safety violations,
0 unexpected, 0 PARTIAL, 0 VOID; six SANY checks passed.**
`routing.correct` explores 1,088 distinct states; unchanged `review.correct`
explores 288. A reproduced READ COMMITTED race required splitting the
previous atomic follower decision into map-read, outbox-check and conflict
resolution. The faulty comparison overwrites an acknowledged creator.
Two new witnesses establish late-acknowledgement recovery after both earlier
reads and legitimate replacement of an exhausted unacknowledged creator.
The existing correct case is the fixed comparison at identical bounds,
not a second duplicate configuration.

Three controlled PostgreSQL schedules fail against the exact previous
migration and pass after the conditional conflict-update guard.
Acknowledgement wins only if committed before replacement resolves;
the model records that decision, not a claim that already-started work can
never consume later. See [the correspondence](CORRESPONDENCE-77eda9e1.md)
for SQL anchors, lock ordering, regression evidence and exclusions.
All routing comparisons/witnesses were run with the full packet; fairness
and other module bounds are unchanged.

### Prior integration results

2026-12-15, at code head `dfeee989a3104f4164b7d3095cfbbc3336fa07ab`,
Java 17 / TLC 2.19 (`tla2tools` 1.7.4), two workers:
**39/39 expected: 8 PASS, 31 expected named safety violations,
0 unexpected, 0 PARTIAL, 0 VOID; six SANY checks passed.**
`review.correct` explores 288 distinct states; `routing.correct` explores 180.
The new routing model explicitly orders final status, outbox deletion and
retention stamping; sweep cannot interleave inside the finish transaction.
Its historical-stamp branch evaluates first replay-window capture after an
earlier nonreplayable settlement. The faulty comparison reproduces the old
ordering plus old unsettled-only capture, not an independently faulty current
trigger. Additional comparisons require creator kickoff acknowledgement and
distinguish shutdown from actual deadline expiry.
The new consumption comparison exposes the queue-consumption/event-disposition
boundary before router finish: consumption must persist creator readiness
before deleting its outbox, or a follower can allocate a duplicate session.

The six review witnesses include successful mint, legitimate cancellation and
an error with a ready signal. Five routing witnesses reach failed finish,
replay, cleanup, a queued finish after Stop and a follower after consumption.
These are reachability checks,
not liveness proofs; existing fairness is unchanged.
`scope.code-retarget` was byte-for-byte the same configuration as
`scope.fault-stop` and is now retained in `cases-retired.json` with that reason.
The distinct asynchronous replacement case remains active. See the current
correspondence for exact code anchors, regression evidence and exclusions.

### Prior review results

At code head `cd33c013948d8bd000f14902c33aaf0f746a1741`, the earlier
37-case packet matched all expectations: 8 PASS, 29 expected named
violations, six SANY passes, no unexpected/PARTIAL/VOID. Its routing model
had 88 states and did not model consumption racing with router finish.

Review validation, at code head `27079f62b2c08eeccad3b634f2f32172e3419c38`,
Java 17 / TLC 2.19 (`tla2tools` 1.7.4), two workers:
**28/28 expected: 7 PASS, 21 expected safety violations, 0 unexpected,
0 PARTIAL, 0 VOID; five SANY checks passed.**
The new correct case reaches 180 distinct states; its four witnesses establish
that the guarded asynchronous boundaries are reachable. See the exact-head
correspondence for action mappings, regression evidence and exclusions.
This safety-only addition does not strengthen the historical liveness bounds.

2026-12-14, at code head `b6ad025513df28a75463b5434c7522982f6a5ebb`,
Java 17 / TLC 2.19 (`tla2tools` 1.7.4), two workers:
**18/18 expected: 6 PASS, 12 expected safety violations, 0 unexpected,
0 PARTIAL, 0 VOID; four SANY checks passed.**
The hand-off now represents 88-to-89 and includes 21 presence tokens,
adding main's `bootstrap` and opening-prompt `promptRecorded` state.
Bounds and fairness remain as tabled above. Released 82–87 files match main
byte-for-byte; the new 88 freeze changes only its runtime version literal.
The explicit signal contract remains separate from historical V4/V5/V6
descriptors, including SDK v2 turns. Native regressions cover 82/86/87/88
handoffs, and the SDK unit gates preserve opening-prompt retry, snapshot
and child-budget behavior. This is not model-provider or deployment evidence.

## Historical recorded results

2026-12-07, TLC 2.19 (`tla2tools` 1.7.4), Java 17, two TLC workers:
**18 of 18 cases matched their expectations: 6 PASS, 12 expected safety
violations, 0 unexpected results, 0 PARTIAL, 0 VOID.** All four modules passed
SANY. Cases and expected invariant names are in `cases.json`; generated
settings are not committed.

The deliberate violations remove priority, absolute-deadline preservation,
terminal Stop handling, wait carry, wait/turn identity or historical
registration. They demonstrate non-vacuous rules, not newly discovered
product defects. Regression coverage includes the corresponding signal-wait,
priority, timeout-identity, version hand-off and parked Stop tests in
`packages/sdk/test/unit/session-signals.test.mjs` and
`packages/sdk/test/local/durable-signals-runtime.test.js`.

The refreshed hand-off also covers a conflict-resolution finding: selecting
signal activities from caller-supplied `config.durableSignals` changed
historical V5/V6 descriptors. `handoff.fault-contract` reproduces that
behavior; `handoff.correct` preserves the explicit routing contract. The
regression in `packages/sdk/test/unit/agent-handoff-routing.test.mjs` verifies
both historical contracts and both epoch variants. The new frozen 1.0.85
tree was replaced by upstream's released freeze; the new frozen 1.0.86
tree is byte-pinned by `orchestration-registry-modules.test.mjs`.

The merge's Stop regression was recorded as `scope.code-retarget`
(now retired as a duplicate of `scope.fault-stop`):
upstream added a version-check await before the fallback observed a signal wait.
That await could replace the wait and make Stop target the replacement. Capture
the original status before the await and carry it into the parked-only fallback.
`scope.correct` checks the preserved identity; the existing “Stop never retargets
a replacement wait” regression failed before this fix and passed after it.
The other 17 cases retain their prior bounds and expected results.

`deploy.one-phase` reproduces the existing version-blind worker-fetch
hazard: an old worker can exhaust attempts on a new-version orchestration
item. Recreate and register-everywhere-before-flipping comparisons pass.
This packet neither fixes Duroxide nor authorizes a deployment.

## Scope and exclusions

Queue contenders are an unordered bounded set at a decision gate, not a
complete FIFO/queue-drain implementation. Durable fields are presence tokens,
not serialized values; title lock represents unchanged CMS state, not a new
continue-as-new field. Tool bindings ride the existing session config.
The models do not execute SQL, prove SQL isolation or activity
transaction/result crash recovery, model arbitrary queue sizes or retention
timestamps, validate webhook authentication or delivery, or exercise real
LLM/model providers. `WebhookRouting` abstracts one atomic finish and one
replay, not arbitrary creator attempts/leases, expiry clocks or network
cancellation; PostgreSQL regressions check the concrete procedures separately.
It now distinguishes the follower's READ COMMITTED statement snapshots and
the conflict-update decision, but does not model an arbitrary SQL engine
or guarantee against external effects acknowledged only after replacement.
Existing Workflow and hydration/snapshot models remain separate; this
packet checks only the new wait carry and version boundary.

Run `./check-packet.sh`, then `TLA_TOOLS=<tools> ./run-tlc.sh <output>`.
The runners are byte-identical to the other formal folders. Regenerate
`SHA256SUMS` after changing inputs; never commit generated `.cfg` files.
