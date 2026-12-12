---- MODULE TurnControlAttemptFence ----
\* Formal model of CMS Migration 0108: attempt-scoped fence on
\* cms_complete_turn_writeback (microsoft/PilotSwarm issue #386).
\*
\* Each DB stored procedure (cms_turn_start, cms_turn_control_add,
\* cms_complete_turn_writeback) is modeled as one atomic FOR UPDATE
\* transaction on the session row. Superseded attempts remain in flight
\* (queued on the network or row lock) after a lock loss and retry.

EXTENDS Integers, FiniteSets

CONSTANTS
    Attempts,       \* Finite set of attempt IDs, e.g. {"a1", "a2", "a3"}
    MaxTurn,        \* Highest turn index (0..MaxTurn), e.g. 1
    MaxControls,    \* Bound on tracked open controls per turn, e.g. 2
    FenceEnabled    \* TRUE = migration 0108 guard; FALSE = migration 0082 guard (fault mode)

ASSUME MaxTurn \in Nat /\ MaxTurn >= 1
ASSUME MaxControls \in Nat /\ MaxControls >= 1
ASSUME FenceEnabled \in BOOLEAN

Turns == 0..MaxTurn
NullableTurn == {-1} \cup Turns
NullableAttempt == {"NONE"} \cup Attempts

VARIABLES
    \* ── CMS sessions row state ────────────────────────────────────
    activeTurn,               \* sessions.active_turn_index (-1 = NULL)
    turnHigh,                 \* sessions.turn_high (starts at -1)
    activeAttempt,            \* sessions.active_turn_attempt ("NONE" = NULL)
    sessionState,             \* sessions.state ("pending" | "running" | "idle")
    openControls,             \* open user.steer / user.stop count per turn

    \* ── Worker attempt execution state ────────────────────────────
    attPhase,                 \* [Attempts -> {"unused", "running", "queued_wb", "done"}]
    attTurn,                  \* [Attempts -> NullableTurn]
    attHasControls,           \* [Attempts -> BOOLEAN] return value of writeback
    attFenced,                \* [Attempts -> BOOLEAN] TRUE iff writeback skipped sessions UPDATE

    \* ── External orchestration truth & witness flags ──────────────
    currentTurn,              \* Turn index currently scheduled by orchestration
    ownerAttempt,             \* Latest attempt running currentTurn ("NONE" if finished)
    badNoTurn,                \* TRUE iff ControlAdd returned no_turn while ownerAttempt active
    raceExercised,            \* Witness: same-turn stale writeback arrived and was fenced
    controlAcceptedAfterRace, \* Witness: Steer/Stop accepted after stale writeback
    ownerClearedCleanly       \* Witness: active retry's own writeback cleared activeTurn

vars == <<
    activeTurn, turnHigh, activeAttempt, sessionState, openControls,
    attPhase, attTurn, attHasControls, attFenced,
    currentTurn, ownerAttempt, badNoTurn,
    raceExercised, controlAcceptedAfterRace, ownerClearedCleanly
>>

TypeOK ==
    /\ activeTurn \in NullableTurn
    /\ turnHigh \in NullableTurn
    /\ activeAttempt \in NullableAttempt
    /\ sessionState \in {"pending", "running", "idle"}
    /\ openControls \in [Turns -> 0..MaxControls]
    /\ attPhase \in [Attempts -> {"unused", "running", "queued_wb", "done"}]
    /\ attTurn \in [Attempts -> NullableTurn]
    /\ attHasControls \in [Attempts -> BOOLEAN]
    /\ attFenced \in [Attempts -> BOOLEAN]
    /\ currentTurn \in Turns
    /\ ownerAttempt \in NullableAttempt
    /\ badNoTurn \in BOOLEAN
    /\ raceExercised \in BOOLEAN
    /\ controlAcceptedAfterRace \in BOOLEAN
    /\ ownerClearedCleanly \in BOOLEAN

Init ==
    /\ activeTurn = -1
    /\ turnHigh = -1
    /\ activeAttempt = "NONE"
    /\ sessionState = "pending"
    /\ openControls = [t \in Turns |-> 0]
    /\ attPhase = [a \in Attempts |-> "unused"]
    /\ attTurn = [a \in Attempts |-> -1]
    /\ attHasControls = [a \in Attempts |-> FALSE]
    /\ attFenced = [a \in Attempts |-> FALSE]
    /\ currentTurn = 0
    /\ ownerAttempt = "NONE"
    /\ badNoTurn = FALSE
    /\ raceExercised = FALSE
    /\ controlAcceptedAfterRace = FALSE
    /\ ownerClearedCleanly = FALSE

\* ── Atomic DB action 1: cms_turn_start(session, t, records, worker, a) ──
\* May fire initially (ownerAttempt = "NONE") or after the current owner lost
\* its lock and Duroxide redelivered the SAME turn index to retry attempt a.
TurnStart(a) ==
    /\ attPhase[a] = "unused"
    /\ currentTurn >= turnHigh
    /\ activeTurn' = currentTurn
    /\ turnHigh' = currentTurn
    /\ activeAttempt' = a
    /\ sessionState' = "running"
    /\ attPhase' = [attPhase EXCEPT ![a] = "running"]
    /\ attTurn' = [attTurn EXCEPT ![a] = currentTurn]
    /\ ownerAttempt' = a
    /\ UNCHANGED <<openControls, attHasControls, attFenced, currentTurn,
                   badNoTurn, raceExercised, controlAcceptedAfterRace, ownerClearedCleanly>>

\* ── Worker action: attempt finishes model call, passes lockCut(), queues RPC ──
QueueWriteback(a) ==
    /\ attPhase[a] = "running"
    /\ attPhase' = [attPhase EXCEPT ![a] = "queued_wb"]
    /\ UNCHANGED <<activeTurn, turnHigh, activeAttempt, sessionState, openControls,
                   attTurn, attHasControls, attFenced, currentTurn, ownerAttempt,
                   badNoTurn, raceExercised, controlAcceptedAfterRace, ownerClearedCleanly>>

\* ── Atomic DB action 2: cms_complete_turn_writeback(..., p_attempt_id) ──
\* A stale attempt may send either its own attempt id (24-arg new worker) or
\* NULL/"NONE" (23-arg pre-0108 worker during rolling upgrade). The winning
\* attempt sends its own attempt id.
ExecWriteback(a, asLegacy23Arg) ==
    /\ attPhase[a] = "queued_wb"
    /\ (a = ownerAttempt => ~asLegacy23Arg)
    /\ LET pTurn == attTurn[a]
           vAttempt == IF asLegacy23Arg THEN "NONE" ELSE a
           willUpdate ==
               IF FenceEnabled THEN
                   /\ turnHigh <= pTurn
                   /\ \/ turnHigh < pTurn
                      \/ activeAttempt = "NONE"
                      \/ activeAttempt = vAttempt
               ELSE
                   turnHigh <= pTurn
       IN
       /\ IF willUpdate THEN
              /\ activeTurn' = -1
              /\ sessionState' = "idle"
              /\ attHasControls' = [attHasControls EXCEPT ![a] = (openControls[pTurn] > 0)]
              /\ attFenced' = [attFenced EXCEPT ![a] = FALSE]
              /\ ownerAttempt' = IF a = ownerAttempt THEN "NONE" ELSE ownerAttempt
              /\ ownerClearedCleanly' =
                    IF a = ownerAttempt /\ raceExercised THEN TRUE ELSE ownerClearedCleanly
              /\ UNCHANGED <<raceExercised>>
          ELSE
              /\ UNCHANGED <<activeTurn, sessionState, ownerAttempt, ownerClearedCleanly>>
              /\ attHasControls' = [attHasControls EXCEPT ![a] = FALSE]
              /\ attFenced' = [attFenced EXCEPT ![a] = TRUE]
              /\ raceExercised' =
                    IF ownerAttempt /= "NONE" /\ pTurn = currentTurn THEN TRUE ELSE raceExercised
       /\ attPhase' = [attPhase EXCEPT ![a] = "done"]
       /\ UNCHANGED <<turnHigh, activeAttempt, openControls, attTurn, currentTurn,
                      badNoTurn, controlAcceptedAfterRace>>

\* ── Atomic DB action 3: cms_turn_control_add (Steer or Stop) ──
ControlAdd ==
    /\ ownerAttempt /= "NONE"
    /\ IF activeTurn /= -1 /\ turnHigh = activeTurn THEN
           /\ openControls' = [openControls EXCEPT ![activeTurn] =
                  IF @ < MaxControls THEN @ + 1 ELSE MaxControls]
           /\ controlAcceptedAfterRace' = IF raceExercised THEN TRUE ELSE controlAcceptedAfterRace
           /\ UNCHANGED <<badNoTurn>>
       ELSE
           /\ badNoTurn' = TRUE
           /\ UNCHANGED <<openControls, controlAcceptedAfterRace>>
    /\ UNCHANGED <<activeTurn, turnHigh, activeAttempt, sessionState,
                   attPhase, attTurn, attHasControls, attFenced,
                   currentTurn, ownerAttempt, raceExercised, ownerClearedCleanly>>

\* ── Orchestration advances to next turn index after current turn ends ──
AdvanceTurn ==
    /\ ownerAttempt = "NONE"
    /\ turnHigh = currentTurn
    /\ currentTurn < MaxTurn
    /\ currentTurn' = currentTurn + 1
    /\ UNCHANGED <<activeTurn, turnHigh, activeAttempt, sessionState, openControls,
                   attPhase, attTurn, attHasControls, attFenced,
                   ownerAttempt, badNoTurn, raceExercised, controlAcceptedAfterRace,
                   ownerClearedCleanly>>

Next ==
    \/ \E a \in Attempts : TurnStart(a)
    \/ \E a \in Attempts : QueueWriteback(a)
    \/ \E a \in Attempts, legacy \in BOOLEAN : ExecWriteback(a, legacy)
    \/ ControlAdd
    \/ AdvanceTurn

Spec == Init /\ [][Next]_vars

\* ── Safety invariants (stated independently of the SQL WHERE guard) ──

\* Core safety invariant: a late writeback of an older attempt (same turn or
\* earlier turn) never clears the active turn or clobbers state of a running attempt.
Inv_ActiveAttemptNeverClearedByOlderAttempt ==
    ownerAttempt /= "NONE" =>
        /\ activeTurn = currentTurn
        /\ activeAttempt = ownerAttempt
        /\ sessionState = "running"

\* Client-facing safety invariant: Steer and Stop never return no_turn while
\* the winning attempt is still running.
Inv_ControlNeverRefusedWhileRunning ==
    ~badNoTurn

\* Return-value invariant: a fenced-out writeback always returns FALSE so a
\* stale attempt never inspects or acts on the active retry's open controls.
Inv_FencedWritebackReturnsFalse ==
    \A a \in Attempts : attFenced[a] => ~attHasControls[a]

\* Converse direction (anti-over-blocking): when the winning attempt completes
\* its own writeback on currentTurn, activeTurn is cleared to NULL (-1).
Inv_CompletedOwnerClearedTurn ==
    (ownerAttempt = "NONE" /\ turnHigh = currentTurn) => activeTurn = -1

\* Non-vacuity witness canary (negated in _witness.cfg; TLC must find a trace):
Canary_RaceAndRecoveryReachable ==
    ~(raceExercised /\ controlAcceptedAfterRace /\ ownerClearedCleanly)

====
