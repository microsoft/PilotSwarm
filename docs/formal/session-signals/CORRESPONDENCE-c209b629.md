# Action correspondence at c209b629

Code head: `c209b62973dbc7435f26c16b5098ee8045933826`, after merging upstream
`e3952ee1` and re-reading the integrated signal/queue/turn/carry paths.
Paths below are relative to `packages/sdk/src/`. This is a bounded model
correspondence, not an executable refinement proof.

| Model action / definition | Code anchor | Classification and mapping |
|---|---|---|
| `SignalWait.Init`, `AbsoluteDeadline` | `orchestration/signals.ts:225–264` | **Code behavior:** deterministic wait ID and absolute optional deadline. **Model simplification:** one finite deadline; indefinite waits are runtime-tested, not covered by liveness. |
| `Arrival`, `Tick` | `orchestration/signals.ts:69–111,182–223`; `orchestration/queue.ts:282` | **Model simplification:** bounded at-most-once arrivals at decision gates; no SQL/activity transaction-result crash split. |
| `Priority`, `Finish`, `GatePriority` | `orchestration/queue.ts:829–1368,1670–1889`; `orchestration/signals.ts:128–163,266–339` | **Rule to evaluate:** Stop/cancel, accepted input, matching signal, timeout precedence; one typed race winner after bounded drain. The model does not implement the whole FIFO. |
| `Interrupt`, `ReturnNormal` | `orchestration/signals.ts:113–126,182–223`; `orchestration/state.ts:757–760`; `orchestration/turn.ts:830–835` | **Code behavior:** ordinary waits suspend and resume without extending deadlines. **Model simplification:** a complete turn is one return action. |
| `ReturnStopped`, `StopIsFinal` | `orchestration/turn.ts:1353–1356`; `orchestration/signals.ts:165–180` | **Code behavior:** terminal turn results retire suspended waits. |
| `ContinueAsNew`, `WaitNotLost` | `orchestration/lifecycle.ts:596–710,744–815` | **Code behavior:** carry wait/dedupe/race state and absolute deadline. **Model simplification:** one hand-off, no snapshot-store model. |
| `WaitScopes.Observe`, `ReplaceWait`, `ReplaceTurn` | `management-client.ts:3965–3994,4079–4110`; `orchestration/signals.ts:225–264` | **Code behavior:** waiting status is captured before version/storage awaits and passed to the fallback. **Model simplification:** one observation/replacement represents the race, not CMS transactions. |
| `WaitScopes.OldTimer` | `orchestration/signals.ts:323–339`; `orchestration/queue.ts:282` | **Code behavior:** only a timer's own `waitId` can expire a wait. |
| `WaitScopes.Stop`, `ScopedCancellation` | `management-client.ts:3983–3993,4089–4147`; `orchestration/lifecycle.ts:1074–1101` | **Code behavior:** observed identity reaches the command; a replacement wait/turn is not stopped. **Implementation-shaped comparison:** `scope.code-retarget` models the pre-fix retarget across the added version-check await; `scope.correct` is the preserved-identity design. The existing unit regression failed before the fix and passed after it. |
| `SignalHandoff.Deploy`, `Replay`, `ReplayPinned` | `orchestration-registry.ts:11–26`; `orchestration_1_0_86/runtime.ts:23`; `orchestration_1_0_86/proxy-contract.ts:1` | **Code behavior:** released 86 stays separate and frozen; 87 is live. All 13 frozen files equal upstream, except pinning the runtime version literal; unit hashes guard the closure. **Model simplification:** Boolean registry identity. |
| `SignalHandoff.ContinueAsNew`, `CarryPreserved` | frozen/live `orchestration*/lifecycle.ts:596–815`; `orchestration/state.ts:757–760` | **Rule to evaluate:** preserve retry/intake/rehydration/config and existing durable state. Nineteen presence tokens include two unread inputs, existing tool bindings and unchanged CMS title lock; this is not value-level preservation. |
| `HistoricalContract` | `session-proxy.ts:1186–1279,1352–1367,6548–6551`; frozen/live proxy contracts | **Code behavior:** only explicit `signals-v1` selects signal activities, which inherit V6's handler; caller configuration cannot change historical V4/V5/V6 descriptors. **Implementation-shaped comparison:** `FaultContract` reproduces the previously rejected configuration switch. |
| `SignalsOnlyOnNew` | `session-signals.ts:3`; `orchestration/runtime.ts:185–188`; `session-proxy.ts:6548–6551`; `worker.ts:1042` | **Code behavior:** 87 enables signals with composition/intake/control capabilities. **Model simplification:** capability registration is abstract, not execution. |
| `RollingDeploy.Register`, `Flip`, `Recreate` | `orchestration-registry.ts:11–26`; `worker.ts:1042` | **Rule to evaluate:** register everywhere before admitting the new version or recreate workers. Generic symbols 82/83 denote actual 86/87. |
| `RollingDeploy.Fetch`, `RunTurn`, `LockLapse` | `activity-routing.ts`; `worker.ts:1042`; reused `RollingDeploy.tla` | **Model simplification:** version-blind fetch, capability filtering, affinity lock expiry; two workers, attempt cap two. One-phase poisoning remains an engine deployment hazard, not a workaround. |

2026-12-07: all 18 cases matched expectations, 6 PASS and 12 expected safety
violations; no unexpected, PARTIAL or VOID results. All four modules passed
SANY with Java 17 / TLC 2.19, two workers. Fairness and exact bounds are in the
README and case tables. These models do not validate webhook SQL/authentication,
real models, arbitrary queues, upstream Workflow-controller behavior, the full
runtime-loss/snapshot transaction closure, or a deployment.
