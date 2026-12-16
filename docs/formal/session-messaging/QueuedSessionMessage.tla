---------------------------- MODULE QueuedSessionMessage ----------------------------
(***************************************************************************)
(* A session message queued for another session, rechecked before its     *)
(* text is used (session orchestration 1.0.89; identity model step A,     *)
(* Security finding 2).                                                   *)
(*                                                                         *)
(* Code (bound to this change):                                           *)
(*   Send     session-messages.ts sendInternalSessionMessage /            *)
(*            replyInternalSessionMessage: checked at send, the admission *)
(*            (operation, fingerprint, sender) rides in a client message  *)
(*            id; refused for a recipient below 1.0.89.                   *)
(*   OldSend  a writer before this version: no admission, no fingerprint. *)
(*   Arrive   orchestration/queue.ts drain and the pre-dispatch sweep:    *)
(*            recheckSessionMessage at arrival (provenOlder = FALSE).     *)
(*   Release  orchestration/queue.ts decide: the FIFO dispatch, the       *)
(*            carried pending prompt and every owed retry; a fresh        *)
(*            recheck each time (provenOlder = no admission).             *)
(*   Fail     the turn of a released message fails; it is owed a retry.   *)
(*   Hostile  between any two steps the pair rule, the identity           *)
(*            configuration or a party's liveness changes.                *)
(*                                                                         *)
(* Faults (each must violate NoUnauthorizedExposure or NoFreshLegacy):    *)
(*   CheckArrival / CheckRelease FALSE  (1.0.88: no recheck),             *)
(*   ReuseAllow TRUE   (release trusts the arrival's answer),             *)
(*   RecheckRetry FALSE (a retry runs without a fresh check),             *)
(*   TrustFreshLegacy TRUE (a fresh message without an admission is       *)
(*   taken as proven older).                                              *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS CheckArrival, CheckRelease, ReuseAllow, RecheckRetry, TrustFreshLegacy, LegacyCarried, MaxMsgs, MaxChanges

VARIABLES policy,   \* the pair rule now: "allow" or "deny"
          config,   \* the identity configuration (fingerprint) now
          live,     \* both parties live
          queue,    \* the recipient's event queue (not yet drained)
          fifo,     \* drained, waiting for a turn
          retry,    \* an owed retry: <<>> or <<m>>
          last,     \* the last released message, whose turn may fail: <<>> or <<m>>
          exposures, legacyExposures, retriesReleased, \* counters for the witnesses
          bad,      \* some text reached the prompt when the pair rule, configuration or a party did not allow it
          freshLegacy, \* some message without an admission that no older execution carried reached the prompt
          sent, changes, dropped

vars == <<policy, config, live, queue, fifo, retry, last, exposures, legacyExposures, retriesReleased, bad, freshLegacy, sent, changes, dropped>>

Msg == [adm : BOOLEAN, cfg : {1, 2}, older : BOOLEAN, ok : BOOLEAN, failed : BOOLEAN]

\* The recheck as recheckQueuedSessionMessage decides it, now.
Allowed(m, provenOlder) ==
    /\ policy = "allow" /\ live
    /\ IF m.adm THEN m.cfg = config ELSE provenOlder

\* Release-time proof that a message without an admission was carried by an older execution.
ProvenOlder(m) == ~m.adm /\ (m.older \/ TrustFreshLegacy)

\* What holds when the text is used: the guarantee the invariants state.
Authorized(m) == policy = "allow" /\ live /\ (m.adm => m.cfg = config)

Init ==
    /\ policy = "allow" /\ config = 1 /\ live = TRUE
    /\ queue = <<>> /\ retry = <<>> /\ last = <<>>
    /\ fifo = IF LegacyCarried THEN << [adm |-> FALSE, cfg |-> 1, older |-> TRUE, ok |-> FALSE, failed |-> FALSE] >> ELSE <<>>
    /\ exposures = 0 /\ legacyExposures = 0 /\ retriesReleased = 0 /\ bad = FALSE /\ freshLegacy = FALSE
    /\ sent = 0 /\ changes = 0 /\ dropped = 0

\* TLA+ (code): session-messages.ts sendInternalSessionMessage / replyInternalSessionMessage
Send ==
    /\ sent < MaxMsgs /\ policy = "allow" /\ live
    /\ queue' = Append(queue, [adm |-> TRUE, cfg |-> config, older |-> FALSE, ok |-> FALSE, failed |-> FALSE])
    /\ sent' = sent + 1
    /\ UNCHANGED <<policy, config, live, fifo, retry, last, exposures, legacyExposures, retriesReleased, bad, freshLegacy, changes, dropped>>

\* A writer before this version: no admission.
OldSend ==
    /\ sent < MaxMsgs /\ policy = "allow" /\ live
    /\ queue' = Append(queue, [adm |-> FALSE, cfg |-> config, older |-> FALSE, ok |-> FALSE, failed |-> FALSE])
    /\ sent' = sent + 1
    /\ UNCHANGED <<policy, config, live, fifo, retry, last, exposures, legacyExposures, retriesReleased, bad, freshLegacy, changes, dropped>>

Hostile ==
    /\ changes < MaxChanges
    /\ \/ /\ policy' = (IF policy = "allow" THEN "deny" ELSE "allow")
          /\ UNCHANGED <<config, live>>
       \/ /\ config' = 3 - config
          /\ UNCHANGED <<policy, live>>
       \/ /\ live' = FALSE
          /\ UNCHANGED <<policy, config>>
    /\ changes' = changes + 1
    /\ UNCHANGED <<queue, fifo, retry, last, exposures, legacyExposures, retriesReleased, bad, freshLegacy, sent, dropped>>

\* TLA+ (code): orchestration/queue.ts drain, "1.0.89: a session message is rechecked on arrival"
Arrive ==
    /\ queue /= <<>>
    /\ LET m == Head(queue)
           pass == ~CheckArrival \/ Allowed(m, ~m.adm /\ TrustFreshLegacy)
       IN /\ queue' = Tail(queue)
          /\ IF pass THEN /\ fifo' = Append(fifo, [m EXCEPT !.ok = pass])
                          /\ UNCHANGED dropped
                     ELSE /\ dropped' = dropped + 1 /\ UNCHANGED fifo
    /\ UNCHANGED <<policy, config, live, retry, last, exposures, legacyExposures, retriesReleased, bad, freshLegacy, sent, changes>>

\* The text of m enters the recipient's prompt now.
Expose(m, isRetry) ==
    /\ exposures' = exposures + 1
    /\ legacyExposures' = legacyExposures + (IF m.adm THEN 0 ELSE 1)
    /\ retriesReleased' = retriesReleased + (IF isRetry THEN 1 ELSE 0)
    /\ bad' = (bad \/ ~Authorized(m))
    /\ freshLegacy' = (freshLegacy \/ (~m.adm /\ ~m.older))
    /\ last' = << m >>

\* TLA+ (code): orchestration/queue.ts decide, the FIFO dispatch's "rechecked again at its release"
Release ==
    /\ fifo /= <<>> /\ retry = <<>>
    /\ LET m == Head(fifo)
           pass == IF ReuseAllow THEN m.ok ELSE (~CheckRelease \/ Allowed(m, ProvenOlder(m)))
       IN /\ fifo' = Tail(fifo)
          /\ IF pass THEN /\ Expose(m, FALSE) /\ UNCHANGED dropped
                     ELSE /\ dropped' = dropped + 1
                          /\ UNCHANGED <<last, exposures, legacyExposures, retriesReleased, bad, freshLegacy>>
    /\ UNCHANGED <<policy, config, live, queue, retry, sent, changes>>

\* The turn of the last released message failed (once per message): its retry is owed.
Fail ==
    /\ last /= <<>> /\ retry = <<>> /\ ~last[1].failed
    /\ retry' = << [last[1] EXCEPT !.failed = TRUE] >>
    /\ last' = <<>>
    /\ UNCHANGED <<policy, config, live, queue, fifo, exposures, legacyExposures, retriesReleased, bad, freshLegacy, sent, changes, dropped>>

\* TLA+ (code): orchestration/queue.ts decide, "every attempt of a session message is rechecked"
Retry ==
    /\ retry /= <<>>
    /\ LET m == retry[1]
           pass == ~RecheckRetry \/ Allowed(m, ProvenOlder(m))
       IN /\ retry' = <<>>
          /\ IF pass THEN /\ Expose(m, TRUE) /\ UNCHANGED dropped
                     ELSE /\ dropped' = dropped + 1
                          /\ UNCHANGED <<last, exposures, legacyExposures, retriesReleased, bad, freshLegacy>>
    /\ UNCHANGED <<policy, config, live, queue, fifo, sent, changes>>

Next == Send \/ OldSend \/ Hostile \/ Arrive \/ Release \/ Fail \/ Retry

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ policy \in {"allow", "deny"} /\ config \in {1, 2} /\ live \in BOOLEAN
    /\ \A i \in 1..Len(fifo) : fifo[i] \in Msg

\* Safety: no text is used unless the pair rule, the admitting configuration and both parties allow it then.
NoUnauthorizedExposure == ~bad

\* Safety: a message without an admission is used only when an older execution carried it.
NoFreshLegacy == ~freshLegacy

\* Non-vacuity witnesses: each must be VIOLATED (the state is reachable).
NoExposure == exposures = 0
NoDropAfterChange == ~(dropped > 0 /\ changes > 0)
NoLegacyReleased == legacyExposures = 0
NoRetryReleased == retriesReleased = 0
=====================================================================================
