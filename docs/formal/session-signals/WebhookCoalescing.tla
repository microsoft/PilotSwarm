---- MODULE WebhookCoalescing ----
(* Bounded TLA+ model of PilotSwarm Migration 0112 atomic webhook coalescing:
 * - Pre-assigned session_id stored under row lock
 * - Creator retry after markCoalescingReady returns 'creator_done' (never self-follows; Opus P1-3)
 * - Dead-creator takeover reuses live session row (zero orphans)
 * - Follower while creator active defers without burning retry attempts
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
    Receipts,
    FaultNewSessionOnTakeover,
    FaultCreatorSelfFollow

VARIABLES
    outbox,
    rowStatus,
    rowCreator,
    rowSession,
    nextSessId,
    sessions,
    routed,
    selfFollowed

vars == <<outbox, rowStatus, rowCreator, rowSession, nextSessId, sessions, routed, selfFollowed>>

Init ==
    /\ outbox = Receipts
    /\ rowStatus = "absent"
    /\ rowCreator = "none"
    /\ rowSession = 0
    /\ nextSessId = 1
    /\ sessions = {}
    /\ routed = [r \in Receipts |-> "pending"]
    /\ selfFollowed = FALSE

ClaimCoalescing(r) ==
    /\ r \in outbox
    /\ IF rowStatus = "absent" THEN
          /\ rowStatus' = "creating"
          /\ rowCreator' = r
          /\ rowSession' = nextSessId
          /\ nextSessId' = nextSessId + 1
          /\ UNCHANGED <<outbox, sessions, routed, selfFollowed>>
       ELSE IF rowCreator = r /\ rowStatus = "creating" THEN
          UNCHANGED vars
       ELSE IF rowCreator = r /\ rowStatus = "ready" THEN
          \* Creator retried after markCoalescingReady committed but before outbox row deleted!
          /\ outbox' = outbox \ {r}
          /\ routed' = [routed EXCEPT ![r] = "created"]
          /\ selfFollowed' = (selfFollowed \/ FaultCreatorSelfFollow)
          /\ UNCHANGED <<rowStatus, rowCreator, rowSession, nextSessId, sessions>>
       ELSE IF rowStatus = "ready" /\ rowSession \in sessions THEN
          /\ outbox' = outbox \ {r}
          /\ routed' = [routed EXCEPT ![r] = "coalesced"]
          /\ UNCHANGED <<rowStatus, rowCreator, rowSession, nextSessId, sessions, selfFollowed>>
       ELSE IF rowStatus = "creating" /\ rowCreator \in outbox THEN
          UNCHANGED vars
       ELSE
          IF rowSession \in sessions /\ ~FaultNewSessionOnTakeover THEN
             /\ rowCreator' = r
             /\ rowStatus' = "creating"
             /\ UNCHANGED <<outbox, rowSession, nextSessId, sessions, routed, selfFollowed>>
          ELSE
             /\ rowCreator' = r
             /\ rowStatus' = "creating"
             /\ rowSession' = nextSessId
             /\ nextSessId' = nextSessId + 1
             /\ UNCHANGED <<outbox, sessions, routed, selfFollowed>>

CreatorCreateSession(r) ==
    /\ r \in outbox
    /\ rowStatus = "creating"
    /\ rowCreator = r
    /\ rowSession \notin sessions
    /\ sessions' = sessions \cup {rowSession}
    /\ UNCHANGED <<outbox, rowStatus, rowCreator, rowSession, nextSessId, routed, selfFollowed>>

\* Split-phase: markCoalescingReady commits; outbox delete may succeed OR fail (leaving r in outbox to retry!)
MarkCoalescingReady(r, deleteSucceeded) ==
    /\ r \in outbox
    /\ rowStatus = "creating"
    /\ rowCreator = r
    /\ rowSession \in sessions
    /\ rowStatus' = "ready"
    /\ outbox' = IF deleteSucceeded THEN outbox \ {r} ELSE outbox
    /\ routed' = IF deleteSucceeded THEN [routed EXCEPT ![r] = "created"] ELSE routed
    /\ UNCHANGED <<rowCreator, rowSession, nextSessId, sessions, selfFollowed>>

CreatorDeadLetter(r) ==
    /\ r \in outbox
    /\ rowStatus = "creating"
    /\ rowCreator = r
    /\ outbox' = outbox \ {r}
    /\ routed' = [routed EXCEPT ![r] = "dead"]
    /\ UNCHANGED <<rowStatus, rowCreator, rowSession, nextSessId, sessions, selfFollowed>>

IdleStutter == UNCHANGED vars

Next ==
    \/ \E r \in Receipts : ClaimCoalescing(r)
    \/ \E r \in Receipts : CreatorCreateSession(r)
    \/ \E r \in Receipts, del \in {FALSE, TRUE} : MarkCoalescingReady(r, del)
    \/ \E r \in Receipts : CreatorDeadLetter(r)
    \/ IdleStutter

Spec == Init /\ [][Next]_vars

Inv_AtMostOneLiveSession == Cardinality(sessions) <= 1

Inv_CreatorNeverSelfFollows == ~selfFollowed

Inv_ReadySessionExists == (rowStatus = "ready") => (rowSession \in sessions)

W_FollowerCoalesced == ~(\E r \in Receipts : routed[r] = "coalesced")

====
