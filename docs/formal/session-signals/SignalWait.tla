---- MODULE SignalWait ----
(* Bounded TLA+ model of PilotSwarm orchestration 1.0.89 durable signals:
 * - O(1) bounded FIFO signal buffer with drop_oldest overflow and signalId dedupe
 * - Single activeTimer slot ("none" | "signal-timeout" | "idle" | "gate")
 * - Non-interrupting child digest / non-person turns during timed waits (P1-1 fix vs fault)
 * - wait_for_signal (timed or indefinite, user interrupt + exact-deadline re-arm)
 * - wait_for_any (explicit first-winner race: Stop/cancel > user > signal > timer)
 * - Budget/workspace gate safety (wake=TRUE signals NEVER bypass active gates)
 *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    SignalIds,
    BufCap,
    FaultBypassGate,
    FaultDropTimeoutOnDigest

VARIABLES
    buf,
    seenIds,
    waitMode,
    waitInterrupted,
    waitDeadline,
    activeTimer,
    now,
    stopQueued,
    userQueued,
    lastWinner,
    gateViolated

vars == <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, activeTimer, now, stopQueued, userQueued, lastWinner, gateViolated>>

GateActive == activeTimer = "gate"

HasMatchingSignal ==
    \E i \in 1..Len(buf) : buf[i].name = "match"

HasWakeSignal ==
    \E i \in 1..Len(buf) : buf[i].wake = TRUE

FirstIdx(P(_)) ==
    CHOOSE i \in 1..Len(buf) : P(buf[i]) /\ \A j \in 1..(i-1) : ~P(buf[j])

RemoveAt(seq, idx) ==
    SubSeq(seq, 1, idx - 1) \o SubSeq(seq, idx + 1, Len(seq))

Init ==
    /\ buf = <<>>
    /\ seenIds = {}
    /\ waitMode = "none"
    /\ waitInterrupted = FALSE
    /\ waitDeadline = 0
    /\ activeTimer = "none"
    /\ now = 0
    /\ stopQueued = FALSE
    /\ userQueued = FALSE
    /\ lastWinner = "none"
    /\ gateViolated = FALSE

ReceiveSignal(sid, nm, wk) ==
    /\ sid \in SignalIds
    /\ IF sid \in seenIds THEN
          UNCHANGED vars
       ELSE
          /\ seenIds' = seenIds \cup {sid}
          /\ buf' = IF Len(buf) >= BufCap
                    THEN Append(Tail(buf), [id |-> sid, name |-> nm, wake |-> wk])
                    ELSE Append(buf, [id |-> sid, name |-> nm, wake |-> wk])
          /\ UNCHANGED <<waitMode, waitInterrupted, waitDeadline, activeTimer, now, stopQueued, userQueued, lastWinner, gateViolated>>

QueueUser ==
    /\ ~userQueued
    /\ userQueued' = TRUE
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, activeTimer, now, stopQueued, lastWinner, gateViolated>>

QueueStop ==
    /\ waitMode # "none"
    /\ ~stopQueued
    /\ stopQueued' = TRUE
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, activeTimer, now, userQueued, lastWinner, gateViolated>>

ArmGate ==
    /\ waitMode = "none"
    /\ activeTimer # "gate"
    /\ activeTimer' = "gate"
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, now, stopQueued, userQueued, lastWinner, gateViolated>>

ClearGate ==
    /\ activeTimer = "gate"
    /\ activeTimer' = "none"
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, now, stopQueued, userQueued, lastWinner, gateViolated>>

ArmWait(mode, dl) ==
    /\ waitMode = "none"
    /\ ~GateActive
    /\ mode \in {"signal", "any"}
    /\ dl \in {0, 1, 2}
    /\ (dl = 0 \/ dl > now)
    /\ waitMode' = mode
    /\ waitInterrupted' = FALSE
    /\ waitDeadline' = dl
    /\ activeTimer' = IF dl > 0 THEN "signal-timeout" ELSE "none"
    /\ UNCHANGED <<buf, seenIds, now, stopQueued, userQueued, lastWinner, gateViolated>>

\* Non-interrupting child digest or system turn running during an active wait (Opus P1-1):
\* With FaultDropTimeoutOnDigest=FALSE (fixed code), rearmSignalWaitAfterTurn restores signal-timeout.
\* With FaultDropTimeoutOnDigest=TRUE (old bug), idle timer overwrote signal-timeout and fired to "none"!
DigestTurnDuringWait ==
    /\ waitMode # "none"
    /\ ~waitInterrupted
    /\ ~GateActive
    /\ activeTimer' = IF FaultDropTimeoutOnDigest
                      THEN "none"
                      ELSE (IF waitDeadline > 0 THEN "signal-timeout" ELSE "none")
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, now, stopQueued, userQueued, lastWinner, gateViolated>>

CancelWait ==
    /\ waitMode # "none"
    /\ stopQueued
    /\ stopQueued' = FALSE
    /\ waitMode' = "none"
    /\ waitInterrupted' = FALSE
    /\ waitDeadline' = 0
    /\ activeTimer' = "none"
    /\ lastWinner' = "stop"
    /\ UNCHANGED <<buf, seenIds, now, userQueued, gateViolated>>

UserWinsRace ==
    /\ ~stopQueued
    /\ userQueued
    /\ waitMode = "any"
    /\ userQueued' = FALSE
    /\ waitMode' = "none"
    /\ waitInterrupted' = FALSE
    /\ waitDeadline' = 0
    /\ activeTimer' = "none"
    /\ lastWinner' = "user"
    /\ UNCHANGED <<buf, seenIds, now, stopQueued, gateViolated>>

InterruptWait ==
    /\ ~stopQueued
    /\ userQueued
    /\ waitMode = "signal"
    /\ ~waitInterrupted
    /\ userQueued' = FALSE
    /\ waitInterrupted' = TRUE
    /\ activeTimer' = "none"
    /\ UNCHANGED <<buf, seenIds, waitMode, waitDeadline, now, stopQueued, lastWinner, gateViolated>>

RearmWait ==
    /\ waitMode = "signal"
    /\ waitInterrupted
    /\ ~GateActive
    /\ waitInterrupted' = FALSE
    /\ activeTimer' = IF waitDeadline > 0 THEN "signal-timeout" ELSE "none"
    /\ UNCHANGED <<buf, seenIds, waitMode, waitDeadline, now, stopQueued, userQueued, lastWinner, gateViolated>>

ConsumeSignal ==
    /\ ~stopQueued
    /\ ~userQueued
    /\ (FaultBypassGate \/ ~GateActive)
    /\ IF waitMode # "none" /\ ~waitInterrupted /\ HasMatchingSignal THEN
          LET idx == FirstIdx(LAMBDA x : x.name = "match") IN
          /\ buf' = RemoveAt(buf, idx)
          /\ waitMode' = "none"
          /\ waitInterrupted' = FALSE
          /\ waitDeadline' = 0
          /\ activeTimer' = IF GateActive THEN "gate" ELSE "none"
          /\ lastWinner' = "signal"
          /\ gateViolated' = (gateViolated \/ GateActive)
          /\ UNCHANGED <<seenIds, now, stopQueued, userQueued>>
       ELSE IF waitMode = "none" /\ HasWakeSignal THEN
          LET idx == FirstIdx(LAMBDA x : x.wake = TRUE) IN
          /\ buf' = RemoveAt(buf, idx)
          /\ gateViolated' = (gateViolated \/ GateActive)
          /\ UNCHANGED <<seenIds, waitMode, waitInterrupted, waitDeadline, activeTimer, now, stopQueued, userQueued, lastWinner>>
       ELSE FALSE

TimeoutWait ==
    /\ ~stopQueued
    /\ ~userQueued
    /\ activeTimer = "signal-timeout"
    /\ waitMode # "none"
    /\ ~waitInterrupted
    /\ waitDeadline > 0
    /\ now >= waitDeadline
    /\ ~HasMatchingSignal
    /\ waitMode' = "none"
    /\ waitDeadline' = 0
    /\ activeTimer' = "none"
    /\ lastWinner' = "timeout"
    /\ UNCHANGED <<buf, seenIds, waitInterrupted, now, stopQueued, userQueued, gateViolated>>

Tick ==
    /\ now < 3
    /\ now' = now + 1
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, activeTimer, stopQueued, userQueued, lastWinner, gateViolated>>

IdleStutter == UNCHANGED vars

Next ==
    \/ \E sid \in SignalIds, nm \in {"match", "other"}, wk \in {FALSE, TRUE} : ReceiveSignal(sid, nm, wk)
    \/ QueueUser
    \/ QueueStop
    \/ ArmGate
    \/ ClearGate
    \/ \E m \in {"signal", "any"}, dl \in {0, 1, 2} : ArmWait(m, dl)
    \/ DigestTurnDuringWait
    \/ CancelWait
    \/ UserWinsRace
    \/ InterruptWait
    \/ RearmWait
    \/ ConsumeSignal
    \/ TimeoutWait
    \/ Tick
    \/ IdleStutter

Spec == Init /\ [][Next]_vars

Inv_BufferBounded == Len(buf) <= BufCap

Inv_NoDuplicateBufferedIds ==
    \A i, j \in 1..Len(buf) : i # j => buf[i].id # buf[j].id

Inv_InterruptedOnlyForSignalWait ==
    waitInterrupted => waitMode = "signal"

Inv_GateNotBypassedBySignal ==
    ~gateViolated

\* Opus P1-1 safety promise: a timed wait/race that is NOT interrupted ALWAYS keeps its signal-timeout timer armed!
Inv_TimedWaitKeepsTimeout ==
    (waitMode # "none" /\ ~waitInterrupted /\ waitDeadline > 0) => (activeTimer = "signal-timeout")

W_SignalWinsRace == ~(lastWinner = "signal")

====
