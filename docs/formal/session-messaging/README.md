# Queued session messages (session orchestration 1.0.89)

`QueuedSessionMessage.tla` models one recipient session's queue of session
messages (`send_session_message`, `reply_session_message`) and Workflow messages
(a send state's message, a request state's request) while the pair rule, the
identity configuration or a party's liveness changes between any two steps
(identity model step A, Security finding 2, rounds 4 and 5).

| Action | Code |
|---|---|
| `Send` | `session-messages.ts` `sendInternalSessionMessage`, `replyInternalSessionMessage`: checked at send; the admission rides in a client message id (`session-message-admission.ts`); a recipient below 1.0.89 is refused |
| `WfSend` | `workflow/runtime.ts` send and request delivery: checked when queued (`store.deliveryReleaseRefusal`); the outbox row is the admission |
| `OldSend` | a writer before this version: no admission |
| `Redeliver` | the same message (same id) arrives again |
| `Arrive` | `orchestration/queue.ts` `drain` and the pre-dispatch sweep: the recheck at arrival, before duplicate suppression |
| `Take` | `orchestration/queue.ts` `decide`: the FIFO dispatch (`session-message-gate.ts` `releaseQueuedMessage`) |
| `Dispatch` | `orchestration/turn.ts` `processPrompt`: the final release after the last wait of the preparation; the turn runs, or the budget or workspace gate holds the prompt |
| `ReleaseStash` | `processPrompt`: each held prompt rechecked before the dispatch that folds it in |
| `Carry`, `ReleasePending` | a message carried as the pending prompt with a follow-up wake behind it; `lifecycle.ts` `queueFollowup` keeps the wake apart |
| `Fail`, `Retry` | a released message's turn fails; `decide`'s owed retry rechecks it again |
| check | `session-proxy.ts` activity `recheckSessionMessage`; `session-messages.ts` `recheckQueuedSessionMessage`, `recheckQueuedWorkflowMessage`; the class from `queuedMessageClassOf` |

Safety:

- `NoUnauthorizedExposure`: no text reaches the recipient's prompt unless its
  origin is trusted and the pair rule, the admitting configuration and both
  parties allow it then.
- `NoFreshLegacy`: a message without an admission is used only when an older
  execution carried it.
- `NoRecipientTrace`: a refused message leaves nothing on the recipient (no
  duplicate-window entry, no suppression record).
- `NoLostWake`: a follow-up wake queued behind a carried message survives that
  message's refusal.

Run `./run-tlc.sh` with `TLA2TOOLS` naming `tla2tools.jar`; it writes the cfg
files (git-ignored) and prints each case.

| Case | Expected | Meaning |
|---|---|---|
| `main`, `main_legacy` | PASS | the 1.0.89 code; `main_legacy` with an item a 1.0.88 execution left in the FIFO and a carried item with no trusted origin |
| `arrival_only` | VIOLATED | checked only on arrival: a change while it waits is not seen |
| `v1088_nocheck` | VIOLATED | 1.0.88: no recheck at all |
| `reuse_allow` | VIOLATED | a release trusts the arrival's answer |
| `retry_unchecked` | VIOLATED | a retry runs without a fresh check |
| `trust_fresh_legacy` | VIOLATED | a fresh message without an admission is taken as older |
| `final_unchecked` | VIOLATED | no recheck after the preparation's last wait |
| `stash_unchecked` | VIOLATED | a held prompt is folded in without a recheck |
| `workflow_enqueue_only` | VIOLATED | a Workflow message is checked only when it is queued |
| `trust_no_origin` | VIOLATED | carryover with no trusted origin is taken as ordinary input |
| `drop_wake` | VIOLATED | a refusal drops the follow-up merged into the message |
| `dedup_first` | VIOLATED | duplicate suppression runs before the recheck |
| `window_on_refusal` | VIOLATED | a refused id enters the duplicate window |
| `witness_*` | VIOLATED | non-vacuity: an exposure, a drop after a change, a released legacy item, a released retry, a released held prompt, a released Workflow message and a delivered wake are reachable |

## Last run

2026-12-16 (TLC 1.8.0 `tla2tools.jar` sha256 `23fd7a13...d091d`, OpenJDK 21, `MaxMsgs = 2`, `MaxChanges = 2`), bound
to this change: 21 of 21 as expected. `main` PASS (39,076 distinct states), `main_legacy` PASS (42,804); the twelve
faults violate their rule (67 to 5,622 distinct states); the seven witnesses are reached. The covered code carries
`// TLA+:` comments naming `QueuedSessionMessage.tla` and its action.
