---------------------------- MODULE QueuedSessionMessage ----------------------------
(***************************************************************************)
(* A session or Workflow message queued for another session, rechecked    *)
(* before its text is used (session orchestration 1.0.89; identity model  *)
(* step A, Security finding 2, rounds 4 and 5).                           *)
(*                                                                         *)
(* Code (bound to this change):                                           *)
(*   Send     session-messages.ts sendInternalSessionMessage /            *)
(*            replyInternalSessionMessage: checked at send, the admission *)
(*            (operation, fingerprint, sender) rides in a client message  *)
(*            id; refused for a recipient below 1.0.89.                   *)
(*   WfSend   workflow/runtime.ts deliverSend / deliverRequest: checked   *)
(*            at enqueue (deliveryReleaseRefusal); the outbox row is its  *)
(*            authority.                                                  *)
(*   OldSend  a writer before this version: no admission.                 *)
(*   Redeliver the same message (same id) arrives again.                  *)
(*   Arrive   orchestration/queue.ts drain and the pre-dispatch sweep:    *)
(*            recheckSessionMessage at arrival, BEFORE duplicate          *)
(*            suppression; a refusal leaves nothing (no window entry).    *)
(*   Take     orchestration/queue.ts decide: the FIFO dispatch and every  *)
(*            owed retry, a fresh recheck (session-message-gate.ts        *)
(*            releaseQueuedMessage).                                      *)
(*   Dispatch orchestration/turn.ts processPrompt: the final release      *)
(*            after the last wait of the preparation; then the turn runs  *)
(*            or the budget or workspace gate holds it (Stash).           *)
(*   ReleaseStash processPrompt's final release of each held prompt.      *)
(*   Carry / ReleasePending a taken message carried as the pending prompt *)
(*            with a follow-up wake queued behind it (lifecycle.ts        *)
(*            queueFollowup keeps the wake apart: KeepWake).              *)
(*   Hostile  between any two steps the pair rule, the identity           *)
(*            configuration or a party's liveness changes.                *)
(*   Quarantine: a carried item with no trusted origin (no sender, a      *)
(*            merged older retry) is never released.                      *)
(*                                                                         *)
(* Faults: each must violate the invariant its case names.                *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS CheckArrival, CheckRelease, ReuseAllow, RecheckRetry, TrustFreshLegacy, LegacyCarried,
          FinalCheck, RecheckStash, CheckWorkflow, TrustNoOrigin, NoOriginCarried, KeepWake, DedupFirst, WindowOnRefusal,
          MaxMsgs, MaxChanges

VARIABLES policy, config, live,
          queue,    \* the recipient's event queue (not yet drained)
          fifo,     \* drained, waiting for a turn
          taken,    \* taken for a turn, its preparation running: <<>> or <<m>>
          pending,  \* carried as the pending prompt: <<>> or <<m>>
          wake,     \* a follow-up wake queued behind the pending prompt
          stash,    \* held by the budget or workspace gate: <<>> or <<m>>
          retry,    \* an owed retry: <<>> or <<m>>
          last,     \* the last released message, whose turn may fail
          window,   \* ids in the recipient's duplicate window
          log,      \* every message sent (for a redelivery)
          exposures, stashExposures, wfExposures, retriesReleased, legacyExposures, wakesDelivered, \* witnesses
          bad, freshLegacy, trace, wakeLost,
          sent, changes, dropped, redelivered

vars == <<policy, config, live, queue, fifo, taken, pending, wake, stash, retry, last, window, log,
          exposures, stashExposures, wfExposures, retriesReleased, legacyExposures, wakesDelivered,
          bad, freshLegacy, trace, wakeLost, sent, changes, dropped, redelivered>>

witnesses == <<exposures, stashExposures, wfExposures, retriesReleased, legacyExposures, wakesDelivered>>
flags == <<bad, freshLegacy, trace, wakeLost>>

Msg == [id : 0..MaxMsgs, adm : BOOLEAN, wf : BOOLEAN, cfg : {1, 2}, older : BOOLEAN, origin : BOOLEAN, ok : BOOLEAN, failed : BOOLEAN]

\* What holds when the text is used: the guarantee the invariants state.
Authorized(m) == m.origin /\ policy = "allow" /\ live /\ ((m.adm \/ m.wf) => m.cfg = config)

\* The recheck as the activity decides it, now (recheckQueuedSessionMessage / recheckQueuedWorkflowMessage).
Allowed(m, provenOlder) ==
    /\ m.origin /\ policy = "allow" /\ live
    /\ IF m.adm \/ m.wf THEN m.cfg = config ELSE provenOlder

ProvenOlder(m) == ~m.adm /\ ~m.wf /\ (m.older \/ TrustFreshLegacy)

\* One check: a Workflow message unchecked under the CheckWorkflow fault, carryover with no origin taken as ordinary
\* input under the TrustNoOrigin fault.
Check(enabled, m, provenOlder) ==
    \/ ~enabled
    \/ (m.wf /\ ~CheckWorkflow)
    \/ (~m.origin /\ TrustNoOrigin)
    \/ Allowed(m, provenOlder)

NewMsg(i, a, w) == [id |-> i, adm |-> a, wf |-> w, cfg |-> config, older |-> FALSE, origin |-> TRUE, ok |-> FALSE, failed |-> FALSE]

Init ==
    /\ policy = "allow" /\ config = 1 /\ live = TRUE
    /\ queue = <<>> /\ taken = <<>> /\ pending = <<>> /\ wake = FALSE /\ stash = <<>> /\ retry = <<>> /\ last = <<>>
    /\ window = {} /\ log = <<>>
    /\ fifo = (IF LegacyCarried THEN << [id |-> 0, adm |-> FALSE, wf |-> FALSE, cfg |-> 1, older |-> TRUE, origin |-> TRUE, ok |-> FALSE, failed |-> FALSE] >> ELSE <<>>)
              \o (IF NoOriginCarried THEN << [id |-> 0, adm |-> FALSE, wf |-> FALSE, cfg |-> 1, older |-> TRUE, origin |-> FALSE, ok |-> FALSE, failed |-> FALSE] >> ELSE <<>>)
    /\ exposures = 0 /\ stashExposures = 0 /\ wfExposures = 0 /\ retriesReleased = 0 /\ legacyExposures = 0 /\ wakesDelivered = 0
    /\ bad = FALSE /\ freshLegacy = FALSE /\ trace = FALSE /\ wakeLost = FALSE
    /\ sent = 0 /\ changes = 0 /\ dropped = 0 /\ redelivered = 0

Unsent == <<policy, config, live, fifo, taken, pending, wake, stash, retry, last, window, witnesses, flags, changes, dropped>>

\* TLA+ (code): session-messages.ts sendInternalSessionMessage / replyInternalSessionMessage (a = TRUE), an older
\* writer (a = FALSE), workflow/runtime.ts deliverSend / deliverRequest (w = TRUE): each checked when it is queued.
SendKind(a, w) ==
    /\ sent < MaxMsgs /\ policy = "allow" /\ live
    /\ LET m == NewMsg(sent + 1, a, w) IN /\ queue' = Append(queue, m) /\ log' = Append(log, m)
    /\ sent' = sent + 1
    /\ UNCHANGED <<policy, config, live, fifo, taken, pending, wake, stash, retry, last, window, witnesses, flags, changes, dropped, redelivered>>
Send == SendKind(TRUE, FALSE)
WfSend == SendKind(FALSE, TRUE)
OldSend == SendKind(FALSE, FALSE)

Redeliver ==
    /\ redelivered < 1 /\ log /= <<>>
    /\ \E i \in 1..Len(log) : queue' = Append(queue, log[i])
    /\ redelivered' = 1
    /\ UNCHANGED <<policy, config, live, fifo, taken, pending, wake, stash, retry, last, window, log, witnesses, flags, sent, changes, dropped>>

Hostile ==
    /\ changes < MaxChanges
    /\ \/ /\ policy' = (IF policy = "allow" THEN "deny" ELSE "allow") /\ UNCHANGED <<config, live>>
       \/ /\ config' = 3 - config /\ UNCHANGED <<policy, live>>
       \/ /\ live' = FALSE /\ UNCHANGED <<policy, config>>
    /\ changes' = changes + 1
    /\ UNCHANGED <<queue, fifo, taken, pending, wake, stash, retry, last, window, log, witnesses, flags, sent, dropped, redelivered>>

\* TLA+ (code): orchestration/queue.ts drain, "rechecked on arrival ... and before duplicate suppression"
Arrive ==
    /\ queue /= <<>>
    /\ LET m == Head(queue)
           pass == Check(CheckArrival, m, ~m.adm /\ ~m.wf /\ TrustFreshLegacy)
           dup == m.id \in window
       IN /\ queue' = Tail(queue)
          /\ IF DedupFirst /\ dup
             \* the fault: suppressed (and recorded with its ids) before the recheck
             THEN /\ trace' = (trace \/ ~Authorized(m)) /\ dropped' = dropped + 1
                  /\ UNCHANGED <<fifo, window>>
             ELSE IF ~pass
                  THEN /\ dropped' = dropped + 1 /\ UNCHANGED fifo
                       /\ IF WindowOnRefusal THEN /\ window' = window \cup {m.id} /\ trace' = TRUE
                                             ELSE UNCHANGED <<window, trace>>
                  ELSE IF dup THEN /\ dropped' = dropped + 1 /\ UNCHANGED <<fifo, window, trace>>
                  ELSE /\ fifo' = Append(fifo, [m EXCEPT !.ok = TRUE]) /\ window' = window \cup {m.id}
                       /\ UNCHANGED <<trace, dropped>>
    /\ UNCHANGED <<policy, config, live, taken, pending, wake, stash, retry, last, log, witnesses, bad, freshLegacy, wakeLost, sent, changes, redelivered>>

\* The text of m enters the recipient's prompt now (a turn, or a held prompt's record).
Expose(m, kind) ==
    /\ exposures' = exposures + 1
    /\ stashExposures' = stashExposures + (IF kind = "stash" THEN 1 ELSE 0)
    /\ retriesReleased' = retriesReleased + (IF kind = "retry" THEN 1 ELSE 0)
    /\ wfExposures' = wfExposures + (IF m.wf THEN 1 ELSE 0)
    /\ legacyExposures' = legacyExposures + (IF ~m.adm /\ ~m.wf THEN 1 ELSE 0)
    /\ bad' = (bad \/ ~Authorized(m))
    /\ freshLegacy' = (freshLegacy \/ (~m.adm /\ ~m.wf /\ ~m.older))

NoExpose == UNCHANGED <<exposures, stashExposures, retriesReleased, wfExposures, legacyExposures, bad, freshLegacy>>

\* TLA+ (code): orchestration/queue.ts decide, the FIFO dispatch (session-message-gate.ts releaseQueuedMessage)
Take ==
    /\ fifo /= <<>> /\ taken = <<>> /\ pending = <<>> /\ retry = <<>>
    /\ LET m == Head(fifo)
           pass == IF ReuseAllow THEN m.ok ELSE Check(CheckRelease, m, ProvenOlder(m))
       IN /\ fifo' = Tail(fifo)
          /\ IF pass THEN /\ taken' = << m >> /\ UNCHANGED dropped
                     ELSE /\ dropped' = dropped + 1 /\ UNCHANGED taken
    /\ NoExpose
    /\ UNCHANGED <<policy, config, live, queue, pending, wake, stash, retry, last, window, log, wakesDelivered, trace, wakeLost, sent, changes, redelivered>>

\* TLA+ (code): orchestration/turn.ts processPrompt, the final release after the last wait of the preparation. The turn
\* runs, or the budget or workspace gate holds the prompt (its record is made now, under this check).
Dispatch ==
    /\ taken /= <<>>
    /\ LET m == taken[1]
           pass == IF ReuseAllow THEN m.ok ELSE Check(FinalCheck, m, ProvenOlder(m))
       IN /\ taken' = <<>>
          /\ IF pass
             THEN /\ Expose(m, "turn")
                  /\ \/ /\ last' = << m >> /\ UNCHANGED stash
                     \/ /\ stash = <<>> /\ stash' = << m >> /\ UNCHANGED last
                  /\ UNCHANGED dropped
             ELSE /\ dropped' = dropped + 1 /\ NoExpose /\ UNCHANGED <<last, stash>>
    /\ UNCHANGED <<policy, config, live, queue, fifo, pending, wake, retry, window, log, wakesDelivered, trace, wakeLost, sent, changes, redelivered>>

\* TLA+ (code): orchestration/turn.ts processPrompt, each held prompt rechecked before the dispatch that folds it in.
ReleaseStash ==
    /\ stash /= <<>> /\ taken = <<>>
    /\ LET m == stash[1]
           pass == Check(RecheckStash, m, ProvenOlder(m))
       IN /\ stash' = <<>>
          /\ IF pass THEN /\ Expose(m, "stash") /\ UNCHANGED dropped
                     ELSE /\ dropped' = dropped + 1 /\ NoExpose
    /\ UNCHANGED <<policy, config, live, queue, fifo, taken, pending, wake, retry, last, window, log, wakesDelivered, trace, wakeLost, sent, changes, redelivered>>

\* A taken message carried as the pending prompt (a continue-as-new before its turn), with a follow-up wake behind it.
Carry ==
    /\ taken /= <<>> /\ pending = <<>>
    /\ pending' = taken /\ taken' = <<>> /\ wake' = TRUE
    /\ UNCHANGED <<policy, config, live, queue, fifo, stash, retry, last, window, log, witnesses, flags, sent, changes, dropped, redelivered>>

\* TLA+ (code): orchestration/turn.ts processPrompt's final release of the pending prompt; lifecycle.ts queueFollowup
\* kept the wake apart (KeepWake), so a refusal drops only the message's text and the wake's turn still runs.
ReleasePending ==
    /\ pending /= <<>> /\ taken = <<>>
    /\ LET m == pending[1]
           pass == Check(FinalCheck, m, ProvenOlder(m))
       IN /\ pending' = <<>> /\ wake' = FALSE
          /\ IF pass THEN /\ Expose(m, "turn") /\ wakesDelivered' = wakesDelivered + 1 /\ UNCHANGED <<dropped, wakeLost>>
             ELSE /\ dropped' = dropped + 1 /\ NoExpose
                  /\ IF KeepWake THEN /\ wakesDelivered' = wakesDelivered + 1 /\ UNCHANGED wakeLost
                                 ELSE /\ wakeLost' = wake /\ UNCHANGED wakesDelivered
    /\ UNCHANGED <<policy, config, live, queue, fifo, taken, stash, retry, last, window, log, trace, sent, changes, redelivered>>

\* The turn of the last released message failed (once per message): its retry is owed.
Fail ==
    /\ last /= <<>> /\ retry = <<>> /\ ~last[1].failed
    /\ retry' = << [last[1] EXCEPT !.failed = TRUE] >> /\ last' = <<>>
    /\ UNCHANGED <<policy, config, live, queue, fifo, taken, pending, wake, stash, window, log, witnesses, flags, sent, changes, dropped, redelivered>>

\* TLA+ (code): orchestration/queue.ts decide's owed retry (releaseQueuedMessage), then the final release (Dispatch).
Retry ==
    /\ retry /= <<>> /\ taken = <<>>
    /\ LET m == retry[1]
           pass == Check(RecheckRetry, m, ProvenOlder(m))
       IN /\ retry' = <<>>
          /\ IF pass THEN /\ Expose(m, "retry") /\ UNCHANGED dropped
                     ELSE /\ dropped' = dropped + 1 /\ NoExpose
    /\ UNCHANGED <<policy, config, live, queue, fifo, taken, pending, wake, stash, last, window, log, wakesDelivered, trace, wakeLost, sent, changes, redelivered>>

Next == Send \/ WfSend \/ OldSend \/ Redeliver \/ Hostile \/ Arrive \/ Take \/ Dispatch \/ ReleaseStash \/ Carry \/ ReleasePending \/ Fail \/ Retry

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ policy \in {"allow", "deny"} /\ config \in {1, 2} /\ live \in BOOLEAN
    /\ \A i \in 1..Len(fifo) : fifo[i] \in Msg

\* Safety: no text is used unless its origin is trusted and the pair rule, the admitting configuration and both parties
\* allow it then.
NoUnauthorizedExposure == ~bad
\* Safety: a message without an admission is used only when an older execution carried it.
NoFreshLegacy == ~freshLegacy
\* Safety: a refused message leaves nothing on the recipient (no duplicate-window entry, no suppression record).
NoRecipientTrace == ~trace
\* Safety: a follow-up wake queued behind a carried message is not lost when that message is refused.
NoLostWake == ~wakeLost

\* Non-vacuity witnesses: each must be VIOLATED (the state is reachable).
NoExposure == exposures = 0
NoDropAfterChange == ~(dropped > 0 /\ changes > 0)
NoLegacyReleased == legacyExposures = 0
NoRetryReleased == retriesReleased = 0
NoStashReleased == stashExposures = 0
NoWorkflowReleased == wfExposures = 0
NoWakeDelivered == wakesDelivered = 0
=====================================================================================
