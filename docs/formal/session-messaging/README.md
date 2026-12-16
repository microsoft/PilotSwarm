# Queued session messages (session orchestration 1.0.89)

`QueuedSessionMessage.tla` models one recipient session's queue of session
messages (`send_session_message`, `reply_session_message`) while the pair rule,
the identity configuration or a party's liveness changes between any two steps
(identity model step A, Security finding 2).

| Action | Code |
|---|---|
| `Send` | `session-messages.ts` `sendInternalSessionMessage`, `replyInternalSessionMessage`: checked at send; the admission rides in a client message id (`session-message-admission.ts`); a recipient below 1.0.89 is refused |
| `OldSend` | a writer before this version: no admission |
| `Arrive` | `orchestration/queue.ts` `drain` and the pre-dispatch sweep, `recheckQueuedSessionMessageItem(..., "arrival", false)` |
| `Release` | `orchestration/queue.ts` `decide`: the FIFO dispatch and the carried pending prompt, `(..., "release", <no admission>)` |
| `Fail`, `Retry` | a released message's turn fails; `decide`'s owed retry rechecks it again |
| check | `session-proxy.ts` activity `recheckSessionMessage`, `session-messages.ts` `recheckQueuedSessionMessage` |

Safety: `NoUnauthorizedExposure` (no text reaches the recipient's prompt unless
the pair rule, the admitting configuration and both parties allow it then) and
`NoFreshLegacy` (a message without an admission is used only when an older
execution carried it). Run `./run-tlc.sh` with `TLA2TOOLS` naming
`tla2tools.jar`; it writes the cfg files (git-ignored) and prints each case.

| Case | Expected | Meaning |
|---|---|---|
| `main`, `main_legacy` | PASS | the 1.0.89 code, with and without an item a 1.0.88 execution left in the FIFO |
| `arrival_only` | VIOLATED | checked only on arrival: a change while it waits is not seen |
| `v1088_nocheck` | VIOLATED | 1.0.88: no recheck at all |
| `reuse_allow` | VIOLATED | the release trusts the arrival's answer |
| `retry_unchecked` | VIOLATED | a retry runs without a fresh check |
| `trust_fresh_legacy` | VIOLATED | a fresh message without an admission is taken as older |
| `witness_*` | VIOLATED | non-vacuity: an exposure, a drop after a change, a released legacy item and a released retry are reachable |

## Last run

2026-12-16 (TLC 1.8.0 `tla2tools.jar` sha256 `23fd7a13...d091d`, OpenJDK 21, `MaxMsgs = 2`, `MaxChanges = 2`), bound
to this change: 11 of 11 as expected. `main` PASS (635 distinct states), `main_legacy` PASS (2,075); the five faults
violate their rule (55 to 343 distinct states); the four witnesses are reached. The covered code carries
`// TLA+:` comments naming `QueuedSessionMessage.tla` and its action.
