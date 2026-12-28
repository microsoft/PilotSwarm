---------------------------- MODULE QueuedSessionMessage ----------------------------
(***************************************************************************)
(* A session or Workflow message queued for another session, rechecked    *)
(* before its text is used (session orchestration 1.0.90; identity model  *)
(* step A, Security finding 2, rounds 4 and 5).                           *)
(*                                                                         *)
(* Code (bound to this change):                                           *)
(*   Send     session-messages.ts sendInternalSessionMessage /            *)
(*            replyInternalSessionMessage: checked at send, the admission *)
(*            (operation, fingerprint, sender) rides in a client message  *)
(*            id; refused for a recipient below 1.0.90.                   *)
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
(*   Round 6: WfSend only to a recipient that rechecks at release         *)
(*            (workflow/runtime.ts releaseCheckedVersion; OldRecipient);  *)
(*            a refusal drops every note derived from the item            *)
(*            (KeepDerivedNote); every item of a dispatch is decided at   *)
(*            one boundary (session-messages.ts decideQueuedRelease;      *)
(*            SplitDecision); an older execution's composite pending      *)
(*            prompt is quarantined and one fixed wake runs in its place  *)
(*            (OlderComposite, OLDER_CARRY_WAKE_PROMPT).                  *)
(*   Round 7: a release that refuses one item reports that refusal (it   *)
(*            reads and writes the sending session) before it returns;   *)
(*            the items it still allows are decided again after the      *)
(*            report (session-proxy.ts releaseQueued; ReportRefusal). The *)
(*            HoldAllowAcrossReport fault keeps the allow decided before *)
(*            the report.                                                 *)
(*                                                                         *)
(* Faults: each must violate the invariant its case names.                *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS CheckArrival, CheckRelease, ReuseAllow, RecheckRetry, TrustFreshLegacy, LegacyCarried,
          FinalCheck, RecheckStash, CheckWorkflow, TrustNoOrigin, NoOriginCarried, KeepWake, DedupFirst, WindowOnRefusal,
          OldRecipient, FenceWorkflow, KeepDerivedNote, SplitDecision, OlderComposite, TrustOlderComposite, OlderWake,
          HoldAllowAcrossReport,
          DefaultPair,         \* both sessions run as the ambient default identity, all an older release knew
          ReleaseDefaultOlder, \* the code: between them a message of the older release is released, not lost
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
          stashOk,  \* SplitDecision: the held prompt's decision, taken before its release
          olderLost, \* an older release's message was dropped although it was authorized then
          pendingOlder, olderReleased, \* the pending prompt is an older execution's composite; it was released
          sent, changes, dropped, redelivered,
          reporting, \* the release is reporting another item's refusal before it returns
          heldAllow, \* HoldAllowAcrossReport: the taken message's decision from before the report
          reports    \* refusal reports during this release (bounded)

vars == <<policy, config, live, queue, fifo, taken, pending, wake, stash, retry, last, window, log,
          exposures, stashExposures, wfExposures, retriesReleased, legacyExposures, wakesDelivered,
          bad, freshLegacy, trace, wakeLost, stashOk, olderLost, pendingOlder, olderReleased, sent, changes, dropped, redelivered,
          reporting, heldAllow, reports>>

rep == <<reporting, heldAllow, reports>>

witnesses == <<exposures, stashExposures, wfExposures, retriesReleased, legacyExposures, wakesDelivered>>
flags == <<bad, freshLegacy, trace, wakeLost, stashOk, olderLost, pendingOlder, olderReleased>>

Msg == [id : 0..MaxMsgs, adm : BOOLEAN, wf : BOOLEAN, cfg : {1, 2}, older : BOOLEAN, origin : BOOLEAN, ok : BOOLEAN, failed : BOOLEAN]

\* What holds when the text is used: the guarantee the invariants state.
Authorized(m) == m.origin /\ policy = "allow" /\ live /\ ((m.adm \/ m.wf) => m.cfg = config)

\* The recheck as the activity decides it, now (recheckQueuedSessionMessage / recheckQueuedWorkflowMessage).
Allowed(m, provenOlder) ==
    /\ m.origin /\ policy = "allow" /\ live
    /\ IF m.adm \/ m.wf THEN m.cfg = config ELSE provenOlder \/ (DefaultPair /\ ReleaseDefaultOlder)

\* An older release's message (no admission) dropped although it may be used now.
Lost(m) == ~m.adm /\ ~m.wf /\ Authorized(m)

ProvenOlder(m) == ~m.adm /\ ~m.wf /\ (m.older \/ TrustFreshLegacy)

\* One check: a Workflow message unchecked under the CheckWorkflow fault, carryover with no origin taken as ordinary
\* input under the TrustNoOrigin fault.
Check(enabled, m, provenOlder) ==
    \/ OldRecipient
    \/ ~enabled
    \/ (m.wf /\ ~CheckWorkflow)
    \/ (~m.origin /\ TrustNoOrigin)
    \/ Allowed(m, provenOlder)

NewMsg(i, a, w) == [id |-> i, adm |-> a, wf |-> w, cfg |-> config, older |-> FALSE, origin |-> TRUE, ok |-> FALSE, failed |-> FALSE]

Init ==
    /\ policy = "allow" /\ config = 1 /\ live = TRUE
    /\ queue = <<>> /\ taken = <<>> /\ stash = <<>> /\ retry = <<>> /\ last = <<>>
    \* An older execution's pending prompt: a legacy message merged with a follow-up wake.
    /\ pending = (IF OlderComposite THEN << [id |-> 0, adm |-> FALSE, wf |-> FALSE, cfg |-> 1, older |-> TRUE, origin |-> TRUE, ok |-> FALSE, failed |-> FALSE] >> ELSE <<>>)
    /\ wake = OlderComposite /\ pendingOlder = OlderComposite /\ olderReleased = FALSE /\ stashOk = FALSE /\ olderLost = FALSE
    /\ window = {} /\ log = <<>>
    /\ fifo = (IF LegacyCarried THEN << [id |-> 0, adm |-> FALSE, wf |-> FALSE, cfg |-> 1, older |-> TRUE, origin |-> TRUE, ok |-> FALSE, failed |-> FALSE] >> ELSE <<>>)
              \o (IF NoOriginCarried THEN << [id |-> 0, adm |-> FALSE, wf |-> FALSE, cfg |-> 1, older |-> TRUE, origin |-> FALSE, ok |-> FALSE, failed |-> FALSE] >> ELSE <<>>)
    /\ exposures = 0 /\ stashExposures = 0 /\ wfExposures = 0 /\ retriesReleased = 0 /\ legacyExposures = 0 /\ wakesDelivered = 0
    /\ bad = FALSE /\ freshLegacy = FALSE /\ trace = FALSE /\ wakeLost = FALSE
    /\ sent = 0 /\ changes = 0 /\ dropped = 0 /\ redelivered = 0
    /\ reporting = FALSE /\ heldAllow = FALSE /\ reports = 0

Unsent == <<policy, config, live, fifo, taken, pending, wake, stash, retry, last, window, witnesses, flags, changes, dropped>>

\* TLA+ (code): session-messages.ts sendInternalSessionMessage / replyInternalSessionMessage (a = TRUE), an older
\* writer (a = FALSE), workflow/runtime.ts deliverSend / deliverRequest (w = TRUE): each checked when it is queued.
SendKind(a, w) ==
    /\ sent < MaxMsgs /\ policy = "allow" /\ live
    \* An old recipient (no recheck at release) gets nothing from a current writer: session messages are refused for it
    \* (session-messages.ts), Workflow messages unless the FenceWorkflow fault removes their fence; no older writer is modelled.
    /\ (OldRecipient => (w /\ ~FenceWorkflow))
    /\ LET m == NewMsg(sent + 1, a, w) IN /\ queue' = Append(queue, m) /\ log' = Append(log, m)
    /\ sent' = sent + 1
    /\ UNCHANGED <<policy, config, live, fifo, taken, pending, wake, stash, retry, last, window, witnesses, flags, changes, dropped, redelivered>>
    /\ UNCHANGED rep
Send == SendKind(TRUE, FALSE)
WfSend == SendKind(FALSE, TRUE)
OldSend == SendKind(FALSE, FALSE)

Redeliver ==
    /\ redelivered < 1 /\ log /= <<>>
    /\ \E i \in 1..Len(log) : queue' = Append(queue, log[i])
    /\ redelivered' = 1
    /\ UNCHANGED <<policy, config, live, fifo, taken, pending, wake, stash, retry, last, window, log, witnesses, flags, sent, changes, dropped>>
    /\ UNCHANGED rep

Hostile ==
    /\ changes < MaxChanges
    /\ \/ /\ policy' = (IF policy = "allow" THEN "deny" ELSE "allow") /\ UNCHANGED <<config, live>>
       \/ /\ config' = 3 - config /\ UNCHANGED <<policy, live>>
       \/ /\ live' = FALSE /\ UNCHANGED <<policy, config>>
    /\ changes' = changes + 1
    /\ UNCHANGED <<queue, fifo, taken, pending, wake, stash, retry, last, window, log, witnesses, flags, sent, dropped, redelivered>>
    /\ UNCHANGED rep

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
                  /\ UNCHANGED <<fifo, window, olderLost>>
             ELSE IF ~pass
                  THEN /\ dropped' = dropped + 1 /\ UNCHANGED fifo /\ olderLost' = (olderLost \/ Lost(m))
                       /\ IF WindowOnRefusal THEN /\ window' = window \cup {m.id} /\ trace' = TRUE
                                             ELSE UNCHANGED <<window, trace>>
                  ELSE IF dup THEN /\ dropped' = dropped + 1 /\ UNCHANGED <<fifo, window, trace, olderLost>>
                  ELSE /\ fifo' = Append(fifo, [m EXCEPT !.ok = TRUE]) /\ window' = window \cup {m.id}
                       /\ UNCHANGED <<trace, dropped, olderLost>>
    /\ UNCHANGED <<policy, config, live, taken, pending, wake, stash, retry, last, log, witnesses, bad, freshLegacy, wakeLost, stashOk, pendingOlder, olderReleased, sent, changes, redelivered>>
    /\ UNCHANGED rep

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
    /\ UNCHANGED <<policy, config, live, queue, pending, wake, stash, retry, last, window, log, wakesDelivered, trace, wakeLost, stashOk, olderLost, pendingOlder, olderReleased, sent, changes, redelivered>>
    /\ UNCHANGED rep

\* TLA+ (code): orchestration/turn.ts processPrompt, the final release after the last wait of the preparation. The turn
\* runs, or the budget or workspace gate holds the prompt (its record is made now, under this check).
DispatchOutcome(m, pass) ==
    /\ taken' = <<>>
    /\ IF pass
       THEN /\ Expose(m, "turn")
            /\ \/ /\ last' = << m >> /\ UNCHANGED stash
               \/ /\ stash = <<>> /\ stash' = << m >> /\ UNCHANGED last
            /\ UNCHANGED dropped
       ELSE /\ dropped' = dropped + 1 /\ UNCHANGED <<last, stash>>
            \* the fault: a note derived from the refused item reaches the model with the turn's independent work
            /\ IF KeepDerivedNote
               THEN /\ bad' = (bad \/ ~Authorized(m))
                    /\ UNCHANGED <<exposures, stashExposures, retriesReleased, wfExposures, legacyExposures, freshLegacy>>
               ELSE NoExpose
    /\ reporting' = FALSE /\ heldAllow' = FALSE /\ reports' = 0

Dispatch ==
    /\ taken /= <<>> /\ ~reporting
    /\ LET m == taken[1]
           pass == IF ReuseAllow THEN m.ok ELSE Check(FinalCheck, m, ProvenOlder(m))
       IN \/ DispatchOutcome(m, pass)
          \* Round 7: another item of the same release is refused; its report runs before the release returns, and any
          \* change may happen meanwhile (Hostile).
          \/ /\ reports < 1
             /\ reporting' = TRUE /\ heldAllow' = pass /\ reports' = reports + 1
             /\ UNCHANGED <<taken, last, stash, dropped>> /\ NoExpose
    /\ UNCHANGED <<policy, config, live, queue, fifo, pending, wake, retry, window, log, wakesDelivered, trace, wakeLost, stashOk, olderLost, pendingOlder, olderReleased, sent, changes, redelivered>>

\* TLA+ (code): session-proxy.ts releaseQueued, the report of a refusal ends: the items the release still allows are
\* decided again (the next Dispatch step decides afresh). The HoldAllowAcrossReport fault releases on the decision
\* taken before the report.
ReportRefusal ==
    /\ reporting
    /\ IF HoldAllowAcrossReport
       THEN DispatchOutcome(taken[1], heldAllow)
       ELSE /\ reporting' = FALSE /\ heldAllow' = FALSE
            /\ UNCHANGED <<taken, last, stash, dropped, reports>> /\ NoExpose
    /\ UNCHANGED <<policy, config, live, queue, fifo, pending, wake, retry, window, log, wakesDelivered, trace, wakeLost, stashOk, olderLost, pendingOlder, olderReleased, sent, changes, redelivered>>

\* TLA+ (code): orchestration/turn.ts processPrompt, each held prompt rechecked before the dispatch that folds it in.
\* The SplitDecision fault: a held prompt's decision is taken on its own, before the release that uses it (as when each
\* item of a dispatch is checked in turn and an earlier allow waits for a later item's check).
PreDecideStash ==
    /\ SplitDecision /\ stash /= <<>> /\ ~stashOk
    /\ stashOk' = Check(RecheckStash, stash[1], ProvenOlder(stash[1]))
    /\ UNCHANGED <<policy, config, live, queue, fifo, taken, pending, wake, stash, retry, last, window, log, witnesses,
                   bad, freshLegacy, trace, wakeLost, olderLost, pendingOlder, olderReleased, sent, changes, dropped, redelivered>>
    /\ UNCHANGED rep

ReleaseStash ==
    /\ stash /= <<>> /\ taken = <<>>
    /\ LET m == stash[1]
           pass == IF SplitDecision THEN stashOk ELSE Check(RecheckStash, m, ProvenOlder(m))
       IN /\ stash' = <<>>
          /\ IF pass THEN /\ Expose(m, "stash") /\ UNCHANGED dropped
                     ELSE /\ dropped' = dropped + 1 /\ NoExpose
          /\ stashOk' = FALSE
    /\ UNCHANGED <<policy, config, live, queue, fifo, taken, pending, wake, retry, last, window, log, wakesDelivered, trace, wakeLost, olderLost, pendingOlder, olderReleased, sent, changes, redelivered>>
    /\ UNCHANGED rep

\* A taken message carried as the pending prompt (a continue-as-new before its turn), with a follow-up wake behind it.
Carry ==
    /\ taken /= <<>> /\ pending = <<>> /\ ~reporting
    /\ pending' = taken /\ taken' = <<>> /\ wake' = TRUE
    /\ UNCHANGED <<policy, config, live, queue, fifo, stash, retry, last, window, log, witnesses, flags, sent, changes, dropped, redelivered>>
    /\ UNCHANGED rep

\* TLA+ (code): orchestration/turn.ts processPrompt's final release of the pending prompt; lifecycle.ts queueFollowup
\* kept the wake apart (KeepWake), so a refusal drops only the message's text and the wake's turn still runs.
ReleasePending ==
    /\ pending /= <<>> /\ taken = <<>>
    /\ LET m == pending[1]
           pass == Check(FinalCheck, m, ProvenOlder(m))
       IN /\ pending' = <<>> /\ wake' = FALSE /\ pendingOlder' = FALSE
          /\ olderLost' = (olderLost \/ (pendingOlder /\ Lost(m) /\ ~TrustOlderComposite /\ ~(DefaultPair /\ ReleaseDefaultOlder)))
          /\ IF pendingOlder /\ ~TrustOlderComposite /\ ~(DefaultPair /\ ReleaseDefaultOlder /\ pass)
             \* TLA+ (code): orchestration/queue.ts decide, an older execution's carried queued message: quarantined, never
             \* released; one fixed wake (OLDER_CARRY_WAKE_PROMPT, from trusted state) runs in its place.
             THEN /\ dropped' = dropped + 1 /\ NoExpose /\ UNCHANGED olderReleased
                  /\ IF OlderWake THEN /\ wakesDelivered' = wakesDelivered + 1 /\ UNCHANGED wakeLost
                                  ELSE /\ wakeLost' = wake /\ UNCHANGED wakesDelivered
             ELSE IF pass THEN /\ Expose(m, "turn") /\ wakesDelivered' = wakesDelivered + 1 /\ UNCHANGED <<dropped, wakeLost>>
                               /\ olderReleased' = (olderReleased \/ pendingOlder)
             ELSE /\ dropped' = dropped + 1 /\ NoExpose /\ UNCHANGED olderReleased
                  /\ IF KeepWake /\ ~pendingOlder THEN /\ wakesDelivered' = wakesDelivered + 1 /\ UNCHANGED wakeLost
                                                 ELSE /\ wakeLost' = wake /\ UNCHANGED wakesDelivered
    /\ UNCHANGED <<policy, config, live, queue, fifo, taken, stash, retry, last, window, log, trace, stashOk, sent, changes, redelivered>>
    /\ UNCHANGED rep

\* The turn of the last released message failed (once per message): its retry is owed.
Fail ==
    /\ last /= <<>> /\ retry = <<>> /\ ~last[1].failed
    /\ retry' = << [last[1] EXCEPT !.failed = TRUE] >> /\ last' = <<>>
    /\ UNCHANGED <<policy, config, live, queue, fifo, taken, pending, wake, stash, window, log, witnesses, flags, sent, changes, dropped, redelivered>>
    /\ UNCHANGED rep

\* TLA+ (code): orchestration/queue.ts decide's owed retry (releaseQueuedMessage), then the final release (Dispatch).
Retry ==
    /\ retry /= <<>> /\ taken = <<>>
    /\ LET m == retry[1]
           pass == Check(RecheckRetry, m, ProvenOlder(m))
       IN /\ retry' = <<>>
          /\ IF pass THEN /\ Expose(m, "retry") /\ UNCHANGED dropped
                     ELSE /\ dropped' = dropped + 1 /\ NoExpose
    /\ UNCHANGED <<policy, config, live, queue, fifo, taken, pending, wake, stash, last, window, log, wakesDelivered, trace, wakeLost, stashOk, olderLost, pendingOlder, olderReleased, sent, changes, redelivered>>
    /\ UNCHANGED rep

Next == Send \/ WfSend \/ OldSend \/ Redeliver \/ Hostile \/ Arrive \/ Take \/ Dispatch \/ ReportRefusal \/ PreDecideStash \/ ReleaseStash \/ Carry \/ ReleasePending \/ Fail \/ Retry

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ policy \in {"allow", "deny"} /\ config \in {1, 2} /\ live \in BOOLEAN
    /\ \A i \in 1..Len(fifo) : fifo[i] \in Msg

\* Safety: no text is used unless its origin is trusted and the pair rule, the admitting configuration and both parties
\* allow it then.
NoUnauthorizedExposure == ~bad
\* Safety: a message without an admission is used only when an older execution carried it, or between two default sessions.
NoFreshLegacy == DefaultPair \/ ~freshLegacy
\* Safety: a refused message leaves nothing on the recipient (no duplicate-window entry, no suppression record).
NoRecipientTrace == ~trace
\* Safety: a follow-up wake queued behind a carried message is not lost when that message is refused.
NoLostWake == ~wakeLost
\* Safety: an older execution's composite pending prompt (a message merged with a follow-up) is released only between two
\* default sessions.
NoOlderCompositeRelease == DefaultPair \/ ~olderReleased
\* The user's promise: an upgrade loses no message in flight between two default sessions that may still talk.
NoDefaultLoss == DefaultPair => ~olderLost

\* Non-vacuity witnesses: each must be VIOLATED (the state is reachable).
NoExposure == exposures = 0
NoDropAfterChange == ~(dropped > 0 /\ changes > 0)
NoLegacyReleased == legacyExposures = 0
NoRetryReleased == retriesReleased = 0
NoStashReleased == stashExposures = 0
NoWorkflowReleased == wfExposures = 0
NoWakeDelivered == wakesDelivered = 0
NoReportRound == ~reporting
NoOlderReleased == ~olderReleased
NoFreshLegacyReleased == ~freshLegacy
=====================================================================================
