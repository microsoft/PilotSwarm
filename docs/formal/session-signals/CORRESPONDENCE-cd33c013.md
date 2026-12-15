# Follow-up correspondence at cd33c013

Code head: `cd33c013948d8bd000f14902c33aaf0f746a1741`.
Checked on 2026-12-15 with Java 17, TLC 2.19 (`tla2tools` 1.7.4), two workers:
**37/37 expected: 8 PASS, 29 expected named safety violations; six SANY
checks passed; 0 unexpected, 0 PARTIAL, 0 VOID.**

This is a bounded model check, not an executable refinement or a proof of
the implementation. Paths below are relative to `packages/sdk/src/`.
The orchestration, registry, activity-routing, worker and session-proxy files
referenced by the earlier review binding are unchanged from `27079f62`.
The four original models were rerun, not replaced; their historical detailed
correspondence remains in `CORRESPONDENCE-b6ad0255.md`.

| Model action / definition | Code anchor at this head | Classification |
|---|---|---|
| `SignalWait.Init`, `Arrival`, `Tick`, `Priority`, `Finish` | `orchestration/signals.ts:69–111,128–163,182–264,266–339` | **Code behavior:** preserve wait identity/deadline and winner accounting. **Rule to evaluate:** Stop > accepted input > matching signal > timeout. **Model simplification:** one arrival of each kind at a decision gate, time 0..3, deadline 2. |
| `Interrupt`, `ReturnNormal`, `ReturnStopped`, `ContinueAsNew` | `orchestration/signals.ts:113–126,165–223`; `orchestration/lifecycle.ts:596–815`; `orchestration/runtime.ts:38–55` | **Code behavior:** interrupt/resume and carry the absolute deadline across one hand-off. **Model simplification:** a complete turn is one return action; this is not snapshot transaction recovery. |
| `WaitScopes.Observe`, `Stop`, `OldTimer` | `management-client.ts:4054–4066,4156–4201`; `orchestration/lifecycle.ts:1079–1111`; `orchestration/signals.ts:323–339` | **Code behavior:** cancellation/timeout addresses the observed wait, not a replacement or model turn. **Model simplification:** IDs 1/2 or turn 7. The duplicate historical `scope.code-retarget` case is retired; the separate asynchronous review comparison remains active. |
| `SignalHandoff.Replay`, `ContinueAsNew`, `HistoricalContract`, `SignalsOnlyOnNew` | `orchestration-registry.ts:11–36`; frozen/live `orchestration*/lifecycle.ts:596–815`; `orchestration/state.ts:304–432,758`; `session-proxy.ts:1256–1333`; `session-signals.ts:3` | **Code behavior:** historical handlers/contracts remain registered and unchanged; only the explicit signal contract activates signals. **Rule to evaluate:** preserve carry state. **Model simplification:** one 88-to-89 hand-off and 21 presence tokens, not serialized values. |
| `RollingDeploy.Register`, `Flip`, `Recreate`, `Fetch`, `RunTurn`, `LockLapse` | `orchestration-registry.ts:11–36`; `activity-routing.ts:47`; `worker.ts:1043,1170–1184` | **Rule to evaluate:** register everywhere before admission, or recreate workers. **Model simplification:** two version-blind workers and attempt cap 2; model symbols 82/83 mean actual 88/89. The one-phase engine hazard remains expected, not a higher-layer workaround or an actual deployment. |
| `ReviewBoundaries.GateFailure`, `ReceiveSignal`, `ResumeWait`, `DispatchSignal` | `orchestration/turn.ts:289–318,1841–1847`; `orchestration/signals.ts:54–58,182–211`; `orchestration/queue.ts:1758–1768,1896–1899` | **Code behavior:** blocked errors survive wait rearm/status publication and prevent automatic dispatch. **Model simplification:** one error and one ready signal. The witness now requires both, not merely an isolated error. |
| `BeginMint`, `CloseTurn`, `Mint` | `session-proxy.ts:3657–3672` | **Code behavior:** check the activity lifetime after owner/role awaits and immediately before mint. **Model simplification:** one lookup interval and its competing close; a successful mint terminates this race abstraction, rather than forbidding a later real turn close. |
| `ObserveStop`, `ReplaceDuringVersionAwait`, `NoReplacementDuringVersionAwait`, `AfterVersionAwait`, `ApplyStop` | `management-client.ts:4054–4066,4156–4201`; `orchestration/lifecycle.ts:1079–1111` | **Code behavior:** capture waiting status before version I/O and preserve that ID. **Model simplification:** one await with/without replacement. Positive witnesses separately reach cancellation of wait 1 and a stale observation after replacement by wait 2. |
| `Acknowledge`, `PurgeCopy`, `PayloadPreserved` | `migrations/webhook-retention-0112.ts:61–155` | **Code behavior:** purge only the redundant webhook copy after acknowledgement; preserve pending work and durable queue data. **Model simplification:** one copy/outbox; the fault now actually removes the copy while pending instead of artificially changing unrelated durable data. |
| `WebhookRouting.BeginFinish`, `Transition`, `DeleteOutbox` | `migrations/webhooks-0111.ts:656–683`; `migrations/webhook-retention-0112.ts:61–100` | **Code behavior:** final status precedes outbox deletion and its retention trigger. **Model simplification:** routed/queued/failed quotient states and explicit phases within one atomic transaction; sweep is disabled inside those phases. The comparison reproduces both old delete ordering and old unsettled-only replay capture, not an independently failing current trigger. |
| `HistoricalStamp`, `ReplayBytes` | `migrations/webhook-retention-0112.ts:66–84` | **Rule to evaluate:** capture the first replay window even after an earlier nonreplayable stamp. **Model simplification:** compatibility with an already-stamped row; captured/not-captured and due/not-due stand for timestamps. Actual immutable receipt/replay deadlines are checked by PostgreSQL regressions, not proved by these booleans. |
| `Sweep`, `Replay`, `PendingBytes` | `migrations/webhook-retention-0112.ts:102–155,172–221` | **Code behavior:** retain replay bytes and pending outbox work; replay reauthorizes before admission. **Model simplification:** one payload and one replay, no arbitrary expiry clock, SQL lock schedule or batch size. |
| `CreateRow`, `RouteFollower`, `FollowerReady` | `client.ts:246–407`; `migrations/webhooks-0111.ts:614–638,677–679`; `webhook-runtime.ts:163–187` | **Code behavior:** a creator row is not a kickoff acknowledgement; followers require the persisted acknowledgement. **Model simplification:** Boolean row/acknowledgement state, not creator identities, attempt counts, leases or deterministic UUIDs. Real PG tests cover those separately, including a healthy final claim and exhausted expired claim. |
| `Stop`, `ShutdownDrains` | `webhook-runtime.ts:205–235,259–269` | **Code behavior:** shutdown stops claims but does not classify the in-flight route as expired. **Model simplification:** shutdown and an in-flight outbox are booleans; real deadline expiry and uncancellable network work are outside the model. The faulty comparison marks timeout only while work is in flight. |

`review.correct` explores **288 distinct states**: one blocked error/signal,
one lookup/close race, two wait IDs, one observe/await/apply sequence, and one
outbox/copy lifecycle. It checks TypeOK and all review safety rules; six
correct-configuration witnesses establish the reachable positive boundaries.

`routing.correct` explores **88 distinct states**: one receipt, a queued/failure
outcome, four finish phases, one payload, at most one replay, one creator row
and acknowledgement, and one shutdown. Its three implementation-shaped
comparisons violate `ReplayBytes`, `FollowerReady` and `ShutdownDrains`.
Four witnesses reach retained failure bytes, replay, successful cleanup and a
queued finish after Stop. The last is reachability, not eventual-drain liveness.
Faults alter transitions, never the rule predicates.

Existing wait/handoff/deployment bounds and fairness are unchanged, as named
in the folder README. The new review/routing cases check safety without adding
fairness. Every observed violation was matched to the expected invariant name,
not classified from exit code alone. An initial SANY parenthesis error was a
model setup error and was corrected before this full result.

Regression evidence: 3,483 SDK unit passes (one pre-existing skip), 67 API
passes, 471 native/generator/PG/control/FIFO passes, the complete app gate
including Chromium, and 16 additional WebKit webhook cases. Isolated
`d837b790` source substitution makes 15 of 16 selected native cases fail
(the ordinary absent-data notification is an existing compatibility control),
plus the strict external packed consumer, three core UI cases, the
dark-launch authorization case and five responsive browser cases.
The unchanged assertions pass with the restored implementation. No model or
test result establishes the historical acceptance-anomaly's cause.

Not covered: authentication/cryptography, live provider/model delivery,
arbitrary queue sizes or retention timestamps, creator attempt/lease schedules,
SQL isolation/refinement, complete crash/result-record recovery, hydration,
the upstream Workflow controller, or a deployed/manual UX walkthrough.
Already-started uncancellable effects cannot be recalled by this model or code.
