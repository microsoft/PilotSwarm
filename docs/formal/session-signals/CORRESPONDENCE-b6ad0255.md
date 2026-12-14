# Action correspondence at b6ad0255

Code head: `b6ad025513df28a75463b5434c7522982f6a5ebb`, the merge of
`498c7bf06d42a8119f0bb29878b5bf04380f0918` into the durable-signals draft.
Paths below are relative to `packages/sdk/src/`. This is a bounded model
correspondence, not an executable refinement proof.

| Model action / definition | Code anchor | Classification and mapping |
|---|---|---|
| `SignalWait.Init`, `AbsoluteDeadline` | `orchestration/signals.ts:225–264` | **Code behavior:** deterministic wait identity and absolute optional deadline. **Model simplification:** one finite deadline; indefinite waits have runtime tests, not a liveness proof. |
| `Arrival`, `Tick`, `Priority`, `Finish` | `orchestration/signals.ts:69–111,128–163,182–223,266–339`; `orchestration/queue.ts` | **Rule to evaluate:** Stop, accepted input, matching signal, timeout precedence. **Model simplification:** bounded arrivals at a decision gate, not the entire FIFO or SQL transaction/result crash boundary. |
| `Interrupt`, `ReturnNormal`, `ReturnStopped` | `orchestration/signals.ts:113–126,165–223`; `orchestration/turn.ts` | **Code behavior:** ordinary waits interrupt/resume without extending deadlines; terminal turn results retire suspended waits. **Model simplification:** a complete turn is one return action. |
| `ContinueAsNew`, `WaitNotLost` | `orchestration/lifecycle.ts:596–815`; `orchestration/runtime.ts:38–55` | **Code behavior:** carry wait/dedupe/race state and restore the absolute deadline. **Model simplification:** one hand-off, not snapshot-store transaction recovery. |
| `WaitScopes.Observe`, `Stop`, `ScopedCancellation` | `management-client.ts:4052–4061,4153–4200`; `orchestration/lifecycle.ts:1079–1111` | **Code behavior:** capture the observed waiting status before the version-check await and send its wait identity to the parked-only fallback; never retarget a replacement wait or model turn. The preserved-identity regression remains in `test/unit/session-signals.test.mjs`. |
| `WaitScopes.OldTimer` | `orchestration/signals.ts:323–339`; `orchestration/queue.ts` | **Code behavior:** only a timer's own wait identity can expire a wait. |
| `SignalHandoff.Replay`, `ReplayPinned` | `orchestration-registry.ts:11–36`; `orchestration_1_0_88/{runtime,proxy-contract}.ts` | **Code behavior:** released 1.0.82–1.0.87 closures match main unchanged. The new 1.0.88 freeze matches main's live closure, except its historical runtime version literal. Unit hash and module-identity guards pin the closure. **Model simplification:** Boolean registry identity; one 88-to-89 hand-off. |
| `SignalHandoff.ContinueAsNew`, `CarryPreserved` | frozen/live `orchestration*/lifecycle.ts:596–815`; `orchestration/state.ts:304–432,758` | **Rule to evaluate:** preserve retry, intake, workspace, hydration, timer and queue state. Twenty-one presence tokens include two unread inputs, title lock, tool bindings, and main's opening-prompt `bootstrap`/`promptRecorded` contract. These are presence tokens, not value-level serialization checks. |
| `HistoricalContract` | `session-proxy.ts:1256–1333`; frozen/live proxy contracts | **Code behavior:** only the explicit `signals-v1` contract selects signal activities; the signal handler composes the existing V6 handler. Configuration cannot switch historical V4/V5/V6 names or payloads. **Implementation-shaped comparison:** `FaultContract` reproduces the rejected configuration-based switch. |
| `SignalsOnlyOnNew` | `session-signals.ts:3`; `orchestration/runtime.ts:187–195`; `session-proxy.ts` signal activity registrations | **Code behavior:** only 1.0.89+ admits signals and approved webhook prompt consumption. Native tests exercise 82/86/87/88 histories upgrading to 89; sender attribution remains in `source`, not caller `data`. |
| `RollingDeploy.Register`, `Flip`, `Recreate`, `Fetch`, `RunTurn`, `LockLapse` | `orchestration-registry.ts`; `activity-routing.ts`; `worker.ts` | **Rule to evaluate:** register everywhere before admission or recreate workers. Generic symbols 82/83 represent actual 88/89. **Model simplification:** two version-blind workers, attempt cap two and an affinity lock. The one-phase poison remains an engine deployment hazard, not a workaround. |

The four modules and all 18 cases were checked with Java 17, TLC 2.19
(`tla2tools` 1.7.4), two workers: **6 PASS, 12 expected safety violations,
0 unexpected results, 0 PARTIAL, 0 VOID**. All four SANY checks passed.
The wait bound is one wait, time 0–3, deadline 2; scope identities are 1/2
or turn 7; hand-off is one transition with 21 presence tokens. Fairness is
unchanged and named in the folder README and case tables.

This packet does not validate webhook SQL/authentication, model-provider
credentials, arbitrary queues, the upstream Workflow controller, the full
runtime-loss/snapshot transaction closure, or an actual deployment.
