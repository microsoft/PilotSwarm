# Model-to-Code Correspondence (`session-signals`)

| Module & Action / Invariant | Code Location | Classification |
|---|---|---|
| `SignalWait.ReceiveSignal` | `packages/sdk/src/orchestration/signals.ts` (`receiveSignalMessage`, including `drop_oldest` eviction above 65,536 bytes while retaining the newest accepted signal) | Code behavior |
| `SignalWait.ConsumeSignal` & `Inv_GateNotBypassedBySignal` | `packages/sdk/src/orchestration/signals.ts` (`readySignalBufferIndex`, `takeReadySignal`) & `queue.ts` (`shouldRunQueuedWorkNow`, `decide`) | Code behavior |
| `SignalWait.UserWinsRace` | `packages/sdk/src/orchestration/signals.ts` (`resolveSignalRaceForUser`) & `queue.ts` (`decide`) | Code behavior |
| `SignalWait.InterruptWait` / `RearmWait` | `packages/sdk/src/orchestration/signals.ts` (`interruptSignalWait`, `rearmSignalWaitAfterTurn`) & `turn.ts` (`schedulePostTurnContinuation`) | Code behavior |
| `SignalWait.TimeoutWait` | `packages/sdk/src/orchestration/signals.ts` (`resolveSignalWaitTimeout`) & `queue.ts` (`drain` non-blocking sweep before signal-timeout) | Code behavior |
| `SignalWait.CancelWait` | `packages/sdk/src/orchestration/signals.ts` (`cancelSignalWait`) & `lifecycle.ts` (`handleCommand` `cancel_signal_wait`) | Code behavior |
| `WebhookCoalescing.ClaimCoalescing` | `packages/sdk/src/migrations/webhooks-0112.ts` (`cms_webhook_claim_coalescing`) & `webhook-runtime.ts` (`deferOutboxNoBurn`) | Code behavior |
| `WebhookCoalescing.MarkCoalescingReady` | `packages/sdk/src/migrations/webhooks-0112.ts` (`cms_webhook_mark_coalescing_ready`) | Code behavior |
