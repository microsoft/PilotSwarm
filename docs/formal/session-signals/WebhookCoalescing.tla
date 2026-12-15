---- MODULE WebhookCoalescing ----
(* Bounded TLA+ model of PilotSwarm Migration 0111 atomic webhook coalescing *)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Receipts,
    FaultNewSessionOnTakeover

VARIABLES
    outbox,
    rowStatus,
    rowCreator,
    rowSession,
    nextSessId,
    sessions,
    routed,
    followerBurns

vars == <<outbox, rowStatus, rowCreator, rowSession, nextSessId, sessions, routed, followerBurns>>

Init ==
    /\ outbox = Receipts
    /\ rowStatus = "absent"
    /\ rowCreator = "none"
    /\ rowSession = 0
    /\ nextSessId = 1
    /\ sessions = {}
    /\ routed = [r \in Receipts |-> "pending"]
    /\ followerBurns = 0

ClaimCoalescing(r) ==
    /\ r \in outbox
    /\ IF rowStatus = "absent" THEN
          /\ rowStatus' = "creating"
          /\ rowCreator' = r
          /\ rowSession' = nextSessId
          /\ nextSessId' = nextSessId + 1
          /\ UNCHANGED <<outbox, sessions, routed, followerBurns>>
       ELSE IF rowCreator = r /\ rowStatus = "creating" THEN
          UNCHANGED vars
       ELSE IF rowStatus = "ready" /\ rowSession \in sessions THEN
          /\ outbox' = outbox \ {r}
          /\ routed' = [routed EXCEPT ![r] = "coalesced"]
          /\ UNCHANGED <<rowStatus, rowCreator, rowSession, nextSessId, sessions, followerBurns>>
       ELSE IF rowStatus = "creating" /\ rowCreator \in outbox THEN
          UNCHANGED vars
       ELSE
          IF rowSession \in sessions /\ ~FaultNewSessionOnTakeover THEN
             /\ rowCreator' = r
             /\ rowStatus' = "creating"
             /\ UNCHANGED <<outbox, rowSession, nextSessId, sessions, routed, followerBurns>>
          ELSE
             /\ rowCreator' = r
             /\ rowStatus' = "creating"
             /\ rowSession' = nextSessId
             /\ nextSessId' = nextSessId + 1
             /\ UNCHANGED <<outbox, sessions, routed, followerBurns>>

CreatorCreateSession(r) ==
    /\ r \in outbox
    /\ rowStatus = "creating"
    /\ rowCreator = r
    /\ rowSession \notin sessions
    /\ sessions' = sessions \cup {rowSession}
    /\ UNCHANGED <<outbox, rowStatus, rowCreator, rowSession, nextSessId, routed, followerBurns>>

MarkCoalescingReady(r) ==
    /\ r \in outbox
    /\ rowStatus = "creating"
    /\ rowCreator = r
    /\ rowSession \in sessions
    /\ rowStatus' = "ready"
    /\ outbox' = outbox \ {r}
    /\ routed' = [routed EXCEPT ![r] = "created"]
    /\ UNCHANGED <<rowCreator, rowSession, nextSessId, sessions, followerBurns>>

CreatorDeadLetter(r) ==
    /\ r \in outbox
    /\ rowStatus = "creating"
    /\ rowCreator = r
    /\ outbox' = outbox \ {r}
    /\ routed' = [routed EXCEPT ![r] = "dead"]
    /\ UNCHANGED <<rowStatus, rowCreator, rowSession, nextSessId, sessions, followerBurns>>

IdleStutter == UNCHANGED vars

Next ==
    \/ \E r \in Receipts : ClaimCoalescing(r)
    \/ \E r \in Receipts : CreatorCreateSession(r)
    \/ \E r \in Receipts : MarkCoalescingReady(r)
    \/ \E r \in Receipts : CreatorDeadLetter(r)
    \/ IdleStutter

Spec == Init /\ [][Next]_vars

Inv_AtMostOneLiveSession == Cardinality(sessions) <= 1

Inv_ZeroFollowerRetryBurn == followerBurns = 0

Inv_ReadySessionExists == (rowStatus = "ready") => (rowSession \in sessions)

W_FollowerCoalesced == ~(\E r \in Receipts : routed[r] = "coalesced")

====
