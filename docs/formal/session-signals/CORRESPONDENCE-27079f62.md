# Review-boundary correspondence at 27079f62

Code head: `27079f62b2c08eeccad3b634f2f32172e3419c38`.
The existing four signal/version models retain their historical bindings and
bounds. `ReviewBoundaries` adds the previously unmodelled asynchronous turn
close, blocked-error gate, version-check observation, and receipt-copy boundary.
This is a bounded model check, not an executable refinement proof.

Paths below are relative to `packages/sdk/src/`.

| Model action / invariant | Code anchor at the bound head | Classification |
|---|---|---|
| `GateFailure`, `ReceiveSignal`, `ResumeWait`, `ErrorPreserved` | `orchestration/turn.ts:289–318`; `orchestration/signals.ts:182–211`; `orchestration/queue.ts:1896–1899` | **Code behavior:** a carried error stops automatic wait rearm/status overwrite. **Model simplification:** one failure and one signal; authentication and budget resolution are external. |
| `DispatchSignal`, `NoBlockedDispatch` | `orchestration/signals.ts:54–58`; `orchestration/queue.ts:1758–1768`; `orchestration/turn.ts:1841–1847` | **Code behavior:** ready signals and timeout cannot open a model turn across the error gate. **Model simplification:** complete turn dispatch is one action. |
| `BeginMint`, `CloseTurn`, `Mint`, `MintFence` | `session-proxy.ts:3657–3672` | **Code behavior:** a turn fence is checked after owner/role lookup, immediately before endpoint mint. **Model simplification:** two ownership awaits are one asynchronous interval; an already-started operation is not recalled. |
| `ObserveStop`, `ReplaceDuringVersionAwait`, `AfterVersionAwait`, `ApplyStop`, `StopIdentity` | `management-client.ts:4055–4064,4156–4201`; `orchestration/lifecycle.ts:1079–1111` | **Code behavior:** capture waiting status before version-check I/O and apply only its wait ID. **Model simplification:** wait IDs 1/2; the observed old ID becomes stale while version lookup is pending. Unlike the historical `scope.code-retarget`, this case explicitly models the await boundary. |
| `Acknowledge`, `PurgeCopy`, `PayloadPreserved` | `migrations/webhook-retention-0112.ts:60–96` and `cms_webhook_retention_sweep` | **Code behavior:** age the webhook copy only after outbox acknowledgement; durable messages/signals and identities are not deleted. **Model simplification:** one outbox, one durable input, one receipt copy; no SQL locks, crashes, timestamps, or batch size. Real PostgreSQL tests check those separately. |
| Preserved error on explicit wait cancellation | `orchestration/lifecycle.ts:1084–1099` | **Code behavior:** Stop retires the wait without clearing the unrelated error. Covered by generator regressions; the model does not distinguish the returned Stop command payload. |
| Bootstrap race priority / ordinary kickoff preservation | `orchestration/queue.ts:230–239,1758–1768` | **Code behavior:** only explicit signal races exclude bootstrap prompts from human-input priority; ordinary kickoff ordering is unchanged. Generator and FIFO regressions cover this; not represented by a new model variable. |

The five modules and all 28 cases were checked with Java 17 / TLC 2.19
(`tla2tools` 1.7.4), two workers: **7 PASS, 21 expected safety violations,
0 unexpected, 0 PARTIAL, 0 VOID; five SANY checks passed.**
`review.correct` completed with **180 distinct states**. Its bounds are one
gate failure/signal, one endpoint attempt/closure, two wait IDs and one
observe/await/apply sequence, one outbox acknowledgement and one copy purge.
No liveness fairness is claimed for this safety-only addition.

Five fault/comparison cases remove an implementation protection and violate its
named invariant. Four separate witnesses use the **correct** configuration to
reach blocked error, closure during mint lookup, the complete asynchronous Stop
sequence, and copy deletion after acknowledgement. These establish
non-vacuity of these bounded paths, not general state-space completeness.
No invariant depends on the fault constant; faults change actions only.

Regression evidence at the bound code: 317 Linux native/generator/SQL/tool and
inventory cases; 3,482 SDK unit cases passed (one pre-existing skipped case);
67 API cases; complete app tests, including Chromium offline DOM coverage;
16 additional WebKit webhook cases. The new error-gate tests check signal,
elapsed timeout and Stop; deadline and delta-tail tests exercise both wait
tools and the four ambiguous ordinary streaming prefixes.
Counterfactual validation in an isolated Linux checkout replaced only the five
affected orchestration/managed-session modules with `7ea47cb2` bytes: seven of
eight selected error/race/delta regressions failed. Restoring the bound code
made all eight pass, without changing assertions or production source.
An additional deferred owner-role lookup regression fails against the earlier
`session-proxy.ts` and passes against the bound code: no endpoint is minted
after the activity attempt closes.

The packet does not cover provider credentials/delivery, a real model,
unbounded queues, network cancellation, arbitrary SQL interleavings, the
upstream Workflow controller, snapshot transaction recovery, or deployment.
The retained historical correspondence files are evidence, not current
version declarations.
