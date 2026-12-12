---- MODULE TurnControlAttemptFence ----
\* Formal model of CMS Migration 0108: attempt-scoped fence on
\* cms_complete_turn_writeback (microsoft/PilotSwarm issue #386).
\*
\* Each DB stored procedure (cms_turn_start, cms_turn_control_add,
\* cms_complete_turn_writeback) is modeled as one atomic FOR UPDATE
\* transaction on the session row.
\*
\* Ownership separation: `lockHolder` tracks the attempt that currently holds
\* the Duroxide activity lock (ground truth), strictly separate from
\* `activeAttempt` (sessions.active_turn_attempt, written by whichever
\* cms_turn_start committed last). When AllowLateStart = TRUE, a cut non-owner
\* attempt may still land an already-in-flight cms_turn_start after the new
\* lock holder started, exposing the documented residual late-start inversion.

EXTENDS Integers, FiniteSets

CONSTANTS
    Attempts,       \* Finite set of attempt IDs, e.g. {"a1", "a2", "a3"}
    MaxTurn,        \* Highest turn index (0..MaxTurn), e.g. 1
    MaxControls,    \* Bound on tracked open controls per turn, e.g. 2
    FenceEnabled,   \* TRUE = migration 0108 guard; FALSE = migration 0082 guard (fault mode)
    AllowLateStart  \* FALSE = no cut in-flight turnStart after new owner starts; TRUE = fault mode

ASSUME MaxTurn \in Nat /\ MaxTurn >= 1
ASSUME MaxControls \in Nat /\ MaxControls >= 1
ASSUME FenceEnabled \in BOOLEAN
ASSUME AllowLateStart \in BOOLEAN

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
    attPhase,                 \* [Attempts -> {"unused", "has_lock", "running", "queued_wb", "done"}]
    attTurn,                  \* [Attempts -> NullableTurn]
    attHasControls,           \* [Attempts -> BOOLEAN] return value of writeback
    attFenced,                \* [Attempts -> BOOLEAN] TRUE iff writeback skipped sessions UPDATE

    \* ── External Duroxide lock truth & witness flags ──────────────
    currentTurn,              \* Turn index currently scheduled by orchestration
    lockHolder,               \* Attempt currently holding the Duroxide lock ("NONE" if idle)
    badNoTurn,                \* TRUE iff ControlAdd returned no_turn while live lockHolder active
    raceExercised,            \* Witness: same-turn stale writeback arrived and was fenced
    controlAcceptedAfterRace, \* Witness: Steer/Stop accepted after stale writeback
    ownerClearedCleanly       \* Witness: active lock holder's own writeback cleared activeTurn

vars == <<
    activeTurn, turnHigh, activeAttempt, sessionState, openControls,
    attPhase, attTurn, attHasControls, attFenced,
    currentTurn, lockHolder, badNoTurn,
    raceExercised, controlAcceptedAfterRace, ownerClearedCleanly
>>

TypeOK ==
    /\ activeTurn \in NullableTurn
    /\ turnHigh \in NullableTurn
    /\ activeAttempt \in NullableAttempt
    /\ sessionState \in {"pending", "running", "idle"}
    /\ openControls \in [Turns -> 0..MaxControls]
    /\ attPhase \in [Attempts -> {"unused", "has_lock", "running", "queued_wb", "done"}]
    /\ attTurn \in [Attempts -> NullableTurn]
    /\ attHasControls \in [Attempts -> BOOLEAN]
    /\ attFenced \in [Attempts -> BOOLEAN]
    /\ currentTurn \in Turns
    /\ lockHolder \in NullableAttempt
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
    /\ lockHolder = "NONE"
    /\ badNoTurn = FALSE
    /\ raceExercised = FALSE
    /\ controlAcceptedAfterRace = FALSE
    /\ ownerClearedCleanly = FALSE

\* ── Duroxide scheduling: deliver currentTurn to attempt a (initial or lock-loss retry) ──
\* If another attempt previously held the lock, it loses the lock while staying in flight.
AcquireLock(a) ==
    /\ attPhase[a] = "unused"
    /\ attPhase' = [attPhase EXCEPT ![a] = "has_lock"]
    /\ attTurn' = [attTurn EXCEPT ![a] = currentTurn]
    /\ lockHolder' = a
    /\ UNCHANGED <<activeTurn, turnHigh, activeAttempt, sessionState, openControls,
                   attHasControls, attFenced, currentTurn,
                   badNoTurn, raceExercised, controlAcceptedAfterRace, ownerClearedCleanly>>

\* ── Atomic DB action 1: cms_turn_start(session, t, records, worker, a) ──
\* Live lock holder always runs TurnStart. A cut non-owner attempt may run a
\* late in-flight TurnStart only when AllowLateStart = TRUE.
\* Note: TurnStart NEVER changes lockHolder (DB write != Duroxide lock ownership).
TurnStart(a) ==
    /\ attPhase[a] = "has_lock"
    /\ (a = lockHolder \/ AllowLateStart)
    /\ LET pTurn == attTurn[a]
       IN IF pTurn < turnHigh THEN
              \* Stale older turn: cms_turn_start returns {"stale":true}, writes nothing.
              /\ attPhase' = [attPhase EXCEPT ![a] = "done"]
              /\ UNCHANGED <<activeTurn, turnHigh, activeAttempt, sessionState>>
          ELSE
              /\ activeTurn' = pTurn
              /\ turnHigh' = pTurn
              /\ activeAttempt' = a
              /\ sessionState' = "running"
              /\ attPhase' = [attPhase EXCEPT ![a] = "running"]
    /\ UNCHANGED <<openControls, attTurn, attHasControls, attFenced,
                   currentTurn, lockHolder,
                   badNoTurn, raceExercised, controlAcceptedAfterRace, ownerClearedCleanly>>

\* ── Worker action: attempt finishes model call, passes lockCut(), sends writeback ──
QueueWriteback(a) ==
    /\ attPhase[a] = "running"
    /\ attPhase' = [attPhase EXCEPT ![a] = "queued_wb"]
    /\ UNCHANGED <<activeTurn, turnHigh, activeAttempt, sessionState, openControls,
                   attTurn, attHasControls, attFenced, currentTurn, lockHolder,
                   badNoTurn, raceExercised, controlAcceptedAfterRace, ownerClearedCleanly>>

\* ── Atomic DB action 2: cms_complete_turn_writeback(..., p_attempt_id) ──
\* A stale attempt may send either its own attempt id (24-arg new worker) or
\* NULL/"NONE" (23-arg pre-0108 worker). The live lock holder sends its own id.
ExecWriteback(a, asLegacy23Arg) ==
    /\ attPhase[a] = "queued_wb"
    /\ (a = lockHolder => ~asLegacy23Arg)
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
              /\ ownerClearedCleanly' =
                    IF a = lockHolder /\ raceExercised THEN TRUE ELSE ownerClearedCleanly
              /\ UNCHANGED <<raceExercised>>
          ELSE
              /\ UNCHANGED <<activeTurn, sessionState, ownerClearedCleanly>>
              /\ attHasControls' = [attHasControls EXCEPT ![a] = FALSE]
              /\ attFenced' = [attFenced EXCEPT ![a] = TRUE]
              /\ raceExercised' =
                    IF lockHolder /= "NONE" /\ attPhase[lockHolder] \in {"running", "queued_wb"}
                       /\ pTurn = currentTurn
                    THEN TRUE ELSE raceExercised
       /\ lockHolder' = IF a = lockHolder THEN "NONE" ELSE lockHolder
       /\ attPhase' = [attPhase EXCEPT ![a] = "done"]
       /\ UNCHANGED <<turnHigh, activeAttempt, openControls, attTurn, currentTurn,
                      badNoTurn, controlAcceptedAfterRace>>

\* ── Atomic DB action 3: cms_turn_control_add (Steer or Stop) ──
\* Fired while the live lock holder has started its turn and has not yet finished.
ControlAdd ==
    /\ lockHolder /= "NONE"
    /\ attPhase[lockHolder] \in {"running", "queued_wb"}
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
                   currentTurn, lockHolder, raceExercised, ownerClearedCleanly>>

\* ── Orchestration advances to next turn index after current turn ends ──
AdvanceTurn ==
    /\ lockHolder = "NONE"
    /\ turnHigh = currentTurn
    /\ currentTurn < MaxTurn
    /\ currentTurn' = currentTurn + 1
    /\ UNCHANGED <<activeTurn, turnHigh, activeAttempt, sessionState, openControls,
                   attPhase, attTurn, attHasControls, attFenced,
                   lockHolder, badNoTurn, raceExercised, controlAcceptedAfterRace,
                   ownerClearedCleanly>>

Next ==
    \/ \E a \in Attempts : AcquireLock(a)
    \/ \E a \in Attempts : TurnStart(a)
    \/ \E a \in Attempts : QueueWriteback(a)
    \/ \E a \in Attempts, legacy \in BOOLEAN : ExecWriteback(a, legacy)
    \/ ControlAdd
    \/ AdvanceTurn

Spec == Init /\ [][Next]_vars

\* ── Safety invariants (grounded on lockHolder, independent of SQL WHERE guard) ──

\* Core safety invariant: once the live lock holder has run cms_turn_start and
\* until it finishes its own writeback, activeTurn, activeAttempt, and state stay
\* owned by lockHolder.
Inv_ActiveAttemptNeverClearedByOlderAttempt ==
    (lockHolder /= "NONE" /\ attPhase[lockHolder] \in {"running", "queued_wb"}) =>
        /\ activeTurn = currentTurn
        /\ activeAttempt = lockHolder
        /\ sessionState = "running"

\* Client-facing safety invariant: Steer and Stop never return no_turn while
\* the live lock holder is running.
Inv_ControlNeverRefusedWhileRunning ==
    ~badNoTurn

\* Return-value invariant: a fenced-out writeback always returns FALSE so a
\* stale attempt never inspects or triggers turnEnd on the retry's open controls.
Inv_FencedWritebackReturnsFalse ==
    \A a \in Attempts : attFenced[a] => ~attHasControls[a]

\* Converse direction (anti-over-blocking): once the live lock holder finishes
\* its turn on currentTurn, activeTurn is cleared to NULL (-1).
Inv_CompletedOwnerClearedTurn ==
    (lockHolder = "NONE" /\ turnHigh = currentTurn) => activeTurn = -1

\* Non-vacuity witness canary (negated in _witness.cfg; TLC must find a trace):
Canary_RaceAndRecoveryReachable ==
    ~(raceExercised /\ controlAcceptedAfterRace /\ ownerClearedCleanly)

====
