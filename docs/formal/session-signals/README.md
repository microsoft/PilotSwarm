# Formal Validation — Durable Signals & Webhook Coalescing

Bounded TLA+ / TLC models for PilotSwarm orchestration `1.0.89` durable signals (`SignalWait.tla`) and Migration `0111` atomic webhook coalescing (`WebhookCoalescing.tla`).

## Scope & Bounds

- **`SignalWait.tla`**: bounded KV FIFO signal buffer (`BufCap = 2`, 3 distinct signal IDs), idempotency dedupe, `wait_for_signal` interrupt + exact-deadline re-arm, `wait_for_any` deterministic precedence (`Stop/cancel > user > signal > timeout`), and budget/workspace gate safety (`Inv_GateNotBypassedBySignal`).
- **`WebhookCoalescing.tla`**: 2 concurrent webhook receipts on the same `(binding_id, coalesce_key)`, atomic pre-assigned `session_id` row lock, zero-burn follower deferral (`wait_creator`), and crash/dead-letter takeover without orphaned duplicate sessions (`Inv_AtMostOneLiveSession`).
- **Not proved**: cryptographic primitives, arbitrary PostgreSQL isolation anomalies beyond the modeled `FOR UPDATE` row lock (tested directly in `packages/sdk/test/local/webhooks-pg-integration.test.js`), unbounded queues, or external provider retry behavior.

## Case Taxonomy

| Case | Module | Expected | Purpose |
|---|---|---|---|
| `signal-wait.safety` | `SignalWait` | PASS | Buffer cap, no duplicate buffered IDs, interrupt mode guard, timed-wait preservation, gate safety |
| `signal-wait.fault-gate` | `SignalWait` | violation of `Inv_GateNotBypassedBySignal` | Deliberate fault (`FaultBypassGate = TRUE`) |
| `signal-wait.fault-digest-timeout` | `SignalWait` | violation of `Inv_TimedWaitDeadlinePreserved` | Deliberate fault (`FaultDropTimeoutOnChildDigest = TRUE`) |
| `signal-wait.witness-race` | `SignalWait` | violation of `W_SignalWinsRace` | Non-vacuity witness |
| `webhook-coalescing.safety` | `WebhookCoalescing` | PASS | At most one live session, zero follower burn, ready session exists, no creator self-follow |
| `webhook-coalescing.fault-orphan` | `WebhookCoalescing` | violation of `Inv_AtMostOneLiveSession` | Deliberate fault (`FaultNewSessionOnTakeover = TRUE`) |
| `webhook-coalescing.fault-self-follow` | `WebhookCoalescing` | violation of `Inv_CreatorNeverSelfFollows` | Deliberate fault (`FaultCreatorSelfFollows = TRUE`) |
| `webhook-coalescing.witness-coalesce` | `WebhookCoalescing` | violation of `W_FollowerCoalesced` | Non-vacuity witness |
