# Queued session messages (session orchestration 1.0.91)

`QueuedSessionMessage.tla` models one recipient session's queue of session
messages (`send_session_message`, `reply_session_message`) and Workflow messages
(a send state's message, a request state's request) while the pair rule, the
identity configuration or a party's liveness changes between any two steps
(identity model step A, Security finding 2, rounds 4 and 5).

| Action | Code |
|---|---|
| `Send` | `session-messages.ts` `sendInternalSessionMessage`, `replyInternalSessionMessage`: checked at send; the admission rides in a client message id (`session-message-admission.ts`); a recipient below 1.0.91 is refused |
| `WfSend` | `workflow/runtime.ts` send and request delivery: checked when queued (`store.deliveryReleaseRefusal`); the outbox row is the admission |
| `OldSend` | a writer before this version: no admission |
| `Redeliver` | the same message (same id) arrives again |
| `Arrive` | `orchestration/queue.ts` `drain` and the pre-dispatch sweep: the recheck at arrival, before duplicate suppression |
| `Take` | `orchestration/queue.ts` `decide`: the FIFO dispatch (`session-message-gate.ts` `releaseQueuedMessage`) |
| `Dispatch` | `orchestration/turn.ts` `processPrompt`: the final release after the last wait of the preparation; the turn runs, or the budget or workspace gate holds the prompt |
| `ReleaseStash` | `processPrompt`: each held prompt rechecked before the dispatch that folds it in |
| `Carry`, `ReleasePending` | a message carried as the pending prompt with a follow-up wake behind it; `lifecycle.ts` `queueFollowup` keeps the wake apart |
| `Fail`, `Retry` | a released message's turn fails; `decide`'s owed retry rechecks it again |
| `PreDecideStash` | only under the `SplitDecision` fault: a held prompt decided on its own, before the release that uses it |
| `ReportRefusal` | `session-proxy.ts` `releaseQueued`: a release that refuses another item reports that refusal (a read and a write of the sending session) before it returns; the items it still allows are decided again afterwards (the next `Dispatch` step). Only under the `HoldAllowAcrossReport` fault is the allow from before the report used |
| (constants) `OldRecipient`, `FenceWorkflow` | a recipient without the release recheck; `workflow/runtime.ts` `releaseCheckedVersion` queues nothing for it |
| (constants) `OlderComposite`, `OlderWake` | an older execution's pending prompt with a follow-up merged into it: quarantined in `decide`, one fixed wake (`OLDER_CARRY_WAKE_PROMPT`) runs in its place |
| check | `session-proxy.ts` activities `recheckSessionMessage` and `releaseSessionMessages`; `session-messages.ts` `decideQueuedRelease` (every item of a dispatch at one boundary), `recheckQueuedSessionMessage`, `recheckQueuedWorkflowMessage`; the class from `queuedMessageClassOf` |

Safety:

- `NoUnauthorizedExposure`: no text reaches the recipient's prompt unless its
  origin is trusted and the pair rule, the admitting configuration and both
  parties allow it then.
- `NoFreshLegacy`: a message without an admission is used only when an older
  execution carried it, or between two sessions of the ambient default identity
  (`DefaultPair`; `session-messages.ts` `bothAmbientDefault`).
- `NoRecipientTrace`: a refused message leaves nothing on the recipient (no
  duplicate-window entry, no suppression record).
- `NoLostWake`: a follow-up wake queued behind a carried message survives that
  message's refusal (for an older composite: one fixed wake in its place).
- `NoOlderCompositeRelease`: an older execution's composite pending prompt is
  released only between two such sessions.
- `NoDefaultLoss`: an upgrade loses no message in flight between two such
  sessions that may still talk.

Run `./run-tlc.sh` with `TLA2TOOLS` naming `tla2tools.jar`; it writes the cfg
files (git-ignored) and prints each case.

| Case | Expected | Meaning |
|---|---|---|
| `main`, `main_legacy` | PASS | the 1.0.91 code; `main_legacy` with an item a 1.0.88 execution left in the FIFO, a carried item with no trusted origin and an older composite pending prompt |
| `main_default` | PASS | the same between two sessions of the ambient default identity: a message of the older release is released |
| `quarantine_default` | VIOLATED | the older release's messages are dropped between those sessions too |
| `main_old_recipient` | PASS | a recipient without the release recheck: nothing is queued for it |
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
| `workflow_no_fence` | VIOLATED | a Workflow message is queued for a recipient without the release recheck |
| `keep_derived_note` | VIOLATED | a note derived from a refused item reaches the model |
| `split_decision` | VIOLATED | a held prompt's allow is taken before, and apart from, the dispatch's release |
| `hold_allow_across_report` | VIOLATED | the release keeps an allow while it reports another item's refusal, and a change during the report is not seen |
| `trust_older_composite` | VIOLATED | an older composite pending prompt is released |
| `no_older_wake` | VIOLATED | the quarantined older composite's wake is lost |
| `witness_*` | VIOLATED | non-vacuity: an exposure, a drop after a change, a released legacy item, a released retry, a released held prompt, a released Workflow message, a delivered wake, a refusal report during a release and, between two default sessions, a released older composite and a released message of an older sender are reachable |

## Last run

2026-12-16 (TLC2 Version 2026.12.16.022133 rev 7c00e6c, the v1.8.0 release asset, `tla2tools.jar` sha256
`b6cd3c35...6da6f7`; OpenJDK 21; `MaxMsgs = 2`, `MaxChanges = 2`), bound to this change: 29 of 29 as expected. `main`
PASS (59,340 distinct states), `main_legacy` PASS (420,630), `main_old_recipient` PASS (9: nothing is queued); the
eighteen faults violate their rule; the eight witnesses are reached. The script reports the final state count of each
case (before round 6 it took TLC's first progress line). The covered code carries `// TLA+:` comments naming
`QueuedSessionMessage.tla` and its action.
