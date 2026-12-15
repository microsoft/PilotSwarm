# Integration correspondence at dfeee989

Code head: `dfeee989a3104f4164b7d3095cfbbc3336fa07ab`, integrating main
`a8a2e2fc3dfc4404cd2ee306a457f7f59d07f4ce`.
Checked on 2026-12-15 with Java 17, TLC 2.19 (`tla2tools` 1.7.4),
two workers: **39/39 expected: 8 PASS, 31 expected named safety violations;
six SANY checks passed; 0 unexpected, 0 PARTIAL, 0 VOID.**

This is bounded model checking, not an executable refinement or a proof of
the implementation. The existing wait, scope, hand-off, deployment and
review cases were rerun with unchanged bounds and fairness. Their code
targets in [the previous table](CORRESPONDENCE-cd33c013.md) are unchanged
at this head, except the moved `session-proxy.ts` anchors replaced below.
The new routing actions expose an asynchronous boundary that the previous
model omitted: consumption can acknowledge the kickoff before router finish.

Paths in the table are relative to `packages/sdk/src/`.

| Model action / definition | Code anchor at this head | Classification |
|---|---|---|
| `SignalHandoff.HistoricalContract`, `SignalsOnlyOnNew` | `session-proxy.ts:1266–1358`; `orchestration-registry.ts:11–36` | **Code behavior:** explicit `signals-v1` routing, not caller configuration, selects the new contract. Released 82–88 handlers remain unchanged. **Model simplification:** one 88-to-89 hand-off, 21 presence tokens. |
| `ReviewBoundaries.BeginMint`, `CloseTurn`, `Mint` | `session-proxy.ts:3682–3697` | **Code behavior:** owner/role awaits precede the final activity-lifetime check in `bridgeStep`, immediately before endpoint creation. **Model simplification:** one lookup/close race, not all tool side effects. |
| `WebhookRouting.BeginFinish`, `Transition`, `DeleteOutbox` | `migrations/webhooks-0111.ts:656–683`; `migrations/webhook-retention-0112.ts:61–100` | **Code behavior:** final status precedes outbox deletion and retention stamping. **Model simplification:** four phases of one atomic transaction; consumption and sweep do not interleave inside it. |
| `HistoricalStamp`, `ReplayBytes`, `Sweep`, `Replay` | `migrations/webhook-retention-0112.ts:66–155,172–221` | **Code behavior:** first replay-window capture is allowed after an earlier nonreplayable stamp; later replay cannot extend captured deadlines. **Model simplification:** timestamp booleans, one payload/replay, no SQL isolation proof. |
| `CreateRow`, `QueuePrompt`, `RouteFollower`, `FollowerReady` | `client.ts:246–407`; `webhook-runtime.ts:163–187`; `migrations/webhooks-0111.ts:614–638,677–679` | **Code behavior:** a session row alone does not acknowledge the creator's kickoff. **Model simplification:** one creator receipt and one abstract follower, Boolean queue/readiness state rather than identities, leases or attempt counts. |
| `ConsumePrompt` | `migrations/webhooks-0111.ts:686–723` | **Code behavior:** the correlated `session.webhook_prompt_consumed` event acknowledges the creator before removing its outbox, including when finish has not committed. A dropped receipt is not an acknowledgement. **Model simplification:** queue consumption/event insertion/receipt disposition are collapsed into one committed action, ordered before or after atomic finish. |
| `ReplaceUnacknowledgedCreator`, `NoConsumedReplacement` | `migrations/webhooks-0111.ts:620–632,695–701` | **Rule to evaluate:** consumed kickoff must not permit replacement of the coalesced identity. **Code behavior:** persisted acknowledgement prevents the absent creator outbox from selecting a fresh identity. **Model simplification:** one replacement Boolean, not deterministic UUID computation or repeated failed creators. |
| `Stop`, `ShutdownDrains` | `webhook-runtime.ts:205–235,259–269` | **Code behavior:** stop new claims and await bounded routing without classifying shutdown as deadline expiry. **Model simplification:** one shutdown/in-flight route; no eventual-drain liveness claim. |

`review.correct` still explores **288 distinct states**, with six positive
reachability witnesses. `routing.correct` now explores **180 distinct states**.
Its four implementation-shaped comparisons violate `ReplayBytes`,
`FollowerReady`, `ShutdownDrains` and `NoConsumedReplacement`, respectively.
Five routing witnesses reach failed finish, replay, cleanup, queued finish
after Stop, and a follower after consumed kickoff.

`routing.code-consume-ack` reproduces the omitted acknowledgement. The
`NoConsumedReplacement` counterexample reaches a queued prompt, committed
consumption, removal of the creator outbox, then replacement. The correct
case forbids that replacement; `routing.witness-consumed-follower` establishes
that consumption followed by routing the existing identity is reachable.
Faults alter transitions, never the rule predicates.

The real PostgreSQL regression, “keeps the coalesced creator when kickoff
consumption commits before routing finishes”, failed without the fix by
allocating another session. With the fix, finish returns false because
consumption already removed its outbox, while the follower retains the
original session with exactly one native start and one kickoff. The affected
twelve-file native gate passed **569 cases**, with **three upstream
expected-fail cases**. Valid forwarded endpoint syntax separately failed
before its parser fix and passes unchanged assertions afterwards; the parser
is not modeled by TLA+.

Not covered: SQL execution/isolation/refinement, cryptography, arbitrary queue
sizes or expiry timestamps, creator retry/lease schedules, full crash/result
record recovery, live model providers, hydration, Workflow controllers, or
deployed/manual UX. Pending creator readiness still shares the existing
eight-attempt budget: a follower can exhaust it before a backed-off creator
resumes. That documented limit is not converted into unbounded waiting here.
The separate session-consistency packet covers the integrated refused-resume
guard at its own stated scope.
