# Durable signals and webhook code correspondence

Bound code: `2a6d1546e80d9ad3c45ff2af27e52c2cc9781c06`. Checked 2026-12-15 using Java 17, TLC 2.19 /
tla2tools 1.7.4, two workers and 2 GiB heap with the repository runner.
**44/44 expected: 8 PASS, 36 named safety counterexamples, six SANY passes;
zero unexpected, PARTIAL, VOID or missing outcomes.**
This is bounded checking plus concrete regressions, not executable refinement.
The folder README and case tables state all bounds and fairness assumptions.

Paths below are relative to `packages/sdk/src/`. Line ranges identify the
covered boundary, not the complete transitive implementation.

| Model action / definition | Code anchor | Classification and mapping |
|---|---|---|
| `SignalWait.Init`, `AbsoluteDeadline` | `orchestration/signals.ts:225–264` | **Code behavior:** deterministic identity and absolute optional deadline. **Model simplification:** one finite deadline; indefinite waits have runtime tests, not a liveness proof. |
| `Arrival`, `Tick`, `Priority`, `Finish` | `orchestration/signals.ts:69–111,128–163,182–223,266–339`; `orchestration/queue.ts` | **Rule to evaluate:** Stop > accepted input > matching signal > timeout. **Model simplification:** bounded arrivals at decision gates, not the complete FIFO or transaction/result crash boundary. |
| `Interrupt`, `ReturnNormal`, `ReturnStopped` | `orchestration/signals.ts:113–126,165–223`; `orchestration/turn.ts` | **Code behavior:** interrupt/resume preserves deadlines; terminal results retire suspended waits. **Model simplification:** a complete turn is one return action. |
| `ContinueAsNew`, `WaitNotLost` | `orchestration/lifecycle.ts:596–815`; `orchestration/runtime.ts:38–55` | **Code behavior:** carry wait/dedupe/race state. **Model simplification:** one hand-off, not snapshot-store recovery. |
| `WaitScopes.Observe`, `Stop`, `OldTimer`, `ScopedCancellation` | `management-client.ts:4054–4066,4156–4201`; `orchestration/lifecycle.ts:1079–1111`; `orchestration/signals.ts:323–339` | **Code behavior:** capture waiting status before version I/O; cancellation and stale timers address the observed identity, not its replacement. **Model simplification:** wait IDs 1/2 or turn 7. |
| `SignalHandoff.Replay`, `ReplayPinned`, `HistoricalContract`, `SignalsOnlyOnNew` | `orchestration-registry.ts:11–36`; frozen/live proxy contracts; `session-proxy.ts:1266–1358,6829–6830`; `session-signals.ts:3` | **Code behavior:** preserve released 82–88 registrations; only explicit `signals-v1`, never caller configuration, selects signal activities and composes the existing V6 handler. **Model simplification:** Boolean registry identity and one 88-to-89 hand-off. |
| `SignalHandoff.ContinueAsNew`, `CarryPreserved` | frozen/live `orchestration*/lifecycle.ts:596–815`; `orchestration/state.ts:304–432,758` | **Rule to evaluate:** preserve retry/intake/workspace/hydration/timer/queue state. **Model simplification:** 21 presence tokens, including two unread inputs, title lock, tool bindings and `bootstrap`/`promptRecorded`, not value-level serialization. |
| `RollingDeploy.Register`, `Flip`, `Recreate`, `Fetch`, `RunTurn`, `LockLapse` | `orchestration-registry.ts`; `activity-routing.ts`; `worker.ts` | **Rule to evaluate:** register everywhere before admission or recreate workers. **Model simplification:** two version-blind workers and attempt cap 2; symbols 82/83 mean actual 88/89. The one-phase engine hazard remains expected. |
| `ReviewBoundaries.GateFailure`, `ReceiveSignal`, `ResumeWait`, `DispatchSignal` | `orchestration/turn.ts:289–318,1841–1847`; `orchestration/signals.ts:54–58,182–211`; `orchestration/queue.ts:1758–1768,1896–1899` | **Code behavior:** blocked errors survive rearm/status publication and prevent automatic dispatch. **Model simplification:** one error and ready signal. |
| `BeginMint`, `CloseTurn`, `Mint` | `session-proxy.ts:3682–3697` | **Code behavior:** the final `bridgeStep` lifetime check follows owner/role awaits and immediately precedes minting. **Model simplification:** one lookup/close race; successful mint ends this abstraction, not the real turn. |
| `ObserveStop`, `ReplaceDuringVersionAwait`, `AfterVersionAwait`, `ApplyStop` | `management-client.ts:4054–4066,4156–4201`; `orchestration/lifecycle.ts:1079–1111` | **Code behavior:** preserve the pre-await wait identity. **Model simplification:** one await with/without replacement; separate witnesses reach legitimate cancellation and a stale observation. |
| `Acknowledge`, `PurgeCopy`, `PayloadPreserved` | `migrations/webhook-retention-0112.ts:61–158` | **Code behavior:** purge only redundant receipt bytes after acknowledgement. **Model simplification:** one copy/outbox; the constant `durableData` preservation token does not independently check durable-queue corruption. The exercised rule is `outbox => receiptCopy`. |
| `WebhookRouting.BeginFinish`, `Transition`, `DeleteOutbox` | `migrations/webhooks-0111.ts:670–700`; `migrations/webhook-retention-0112.ts:61–103` | **Code behavior:** final status precedes outbox deletion and retention stamping. **Model simplification:** four phases of one atomic transaction; sweep/consumption cannot interleave inside it. |
| `HistoricalStamp`, `ReplayBytes`, `Sweep`, `Replay` | `migrations/webhook-retention-0112.ts:61–224` | **Code behavior:** first replay-window capture may follow a nonreplayable stamp; later replay cannot extend captured deadlines. **Model simplification:** timestamp booleans, one payload/replay, no SQL isolation proof. |
| `ReadFollower`, `CheckCreator`, `ExhaustCreator`, `RetryPendingFollower` | `migrations/webhooks-0111.ts:617–633` | **Code behavior:** separate READ COMMITTED map and receipt/outbox snapshots. **Model simplification:** one Boolean exhaustion, one retry; no lease clock or backoff enumeration. |
| `ResolveFollower`, `RouteFollower`, `NoConsumedReplacement` | `migrations/webhooks-0111.ts:634–654` | **Code behavior:** conditional conflict update evaluates latest readiness under the existing conflict-row lock; a suppressed update is followed by a fresh identity read. **Rule to evaluate:** no replacement acknowledged at the replacement decision, not a ban on legitimate earlier recovery. |
| `QueuePrompt`, `ConsumePrompt` | `client.ts:246–407`; `webhook-runtime.ts:163–187`; `migrations/webhooks-0111.ts:685–731` | **Code behavior:** a session row alone is not kickoff readiness; queued finish or correlated consumption acknowledges before deleting outbox. Drop does not acknowledge. **Model simplification:** queue consumption/event/disposition collapse into one committed action before/after atomic finish. |
| `ConsumePrompt`, `SettledPayloadDue`, `W_LatePayloadCleanup` | `migrations/webhook-retention-0112.ts:69–90` | **Code behavior:** consumed/dropped receipts without outbox clamp payload expiry using `LEAST(existing,now())`, including previously replayable failures. Receipt/replay deadlines stay captured. **Model simplification:** due/not-due, not timestamp arithmetic. |
| `Stop`, `ShutdownDrains` | `webhook-runtime.ts:205–235,259–269` | **Code behavior:** stop claims and await bounded routing without treating shutdown as deadline expiry. **Model simplification:** one in-flight route, no eventual-drain proof. |

## Concrete evidence and lock argument

`webhooks-store.test.js` runs real PostgreSQL procedures. Three controlled
coalescing schedules use observed blocking, not arbitrary sleeps: acknowledge
queued finish or consumption after the follower's map snapshot; then an
exhausted-creator case acknowledges after both earlier reads but before
conflict resolution. Wrong-session replacement fails against the old
unconditional upsert; current routing preserves identity. Consumption before
finish separately leaves one native start/kickoff even when finish loses its lease.

Routing locks its own outbox/receipt and takes the existing per-key advisory
lock. Conflict-row locking stays at the existing `INSERT ... ON CONFLICT`.
Finish/disposition lock their creator outbox/receipt before map update.
The guard adds no earlier map lock or reversed acquisition. PostgreSQL's
locked conflicting row, not stale local readiness, controls replacement.
This argument and concrete schedules are not global deadlock/isolation proofs.
Already-started work acknowledged only after legitimate recovery is not fenced.

Late consumed/drop PostgreSQL regressions fail on code `79a7466545ed50edf1fe06567ba52d945253f1ee`
and pass after the clamp, retaining another failed receipt's replay and pending
work. The old model always set payload due at consumption and missed this
code divergence. The operational `late-payload` comparison now reproduces it;
the invariant itself never branches on `Fault`. Routing's fixed case explores
1,396 states; the late-cleanup witness proves reachability, not liveness.
Review faults likewise change dispatch, mint, observation or purge actions;
their rules are fault-independent, with six positive witnesses.

Native tests also cover wait priority/identity, parked Stop, historical V4/V5/V6
contracts and 82/86/87/88 hand-offs. Hash/module guards retain released closures.
Browser, redaction and authentication regressions are concrete tests, not TLA claims.

## Unchanged snapshot-recovery integration

The separate `session-consistency/` packet retains its actual completed run
at `dfeee989a3104f4164b7d3095cfbbc3336fa07ab`: **193/193 matched, 59 PASS,
134 expected violations**, including all 22 guard-directed cases. Its README
discloses initial timeouts, explicit continuations, runtime bounds and open
findings. It was not rerun for these SQL/UI changes. Upstream's historical
full action table remains [in its original packet](../session-consistency/CORRESPONDENCE-6951613a.md).

The integrated guard mapping, unchanged at the bound code above:

| Action | Code anchor | Classification |
|---|---|---|
| `Open`, `Recov` | `session-proxy.ts:3270–3331`; `session-lifecycle.ts:401–409` | **Code behavior:** recover stored snapshot before fresh replay; only an absent probe returns null. **Model simplification:** probe/restore/reopen share one outcome step. |
| `F520`, `GuardThrowFlags`, `Thrown` | `session-proxy.ts:1018–1025,3291–3321` | **Code behavior:** failed probe/download/reopen preserves cause and throws a fixed classifier-neutral guard; typed package-binding/unavailable/lock-timeout errors remain typed. **Model simplification:** Boolean flags, not SDK classifier strings or typed-error branches. |
| `Lossy`, `LossyFail`, `FailedAttempt`, `TurnOver` | `session-proxy.ts:3327–3374`; `orchestration/turn.ts:344–416,748–771` | **Rule to evaluate:** failed recovery cannot fall through to lossy reset. **Code behavior:** ordinary unparked turns retain bounded generic retries. **Model simplification:** no parked-signal rearm or arbitrary store-reset schedule. |

Neither packet proves arbitrary SQL/network/crash schedules, serialized
carry values, cryptography, complete SDK correctness, live provider behavior
or a deployed UX. Signal claims do not replace Workflow/hydration models.
