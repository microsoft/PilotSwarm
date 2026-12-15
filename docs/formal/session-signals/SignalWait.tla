---- MODULE SignalWait ----
(* Bounded TLA+ model of PilotSwarm orchestration 1.0.89 durable signals:
 * - O(1) bounded FIFO signal buffer with drop_oldest overflow and signalId dedupe
 * - wait_for_signal (timed or indefinite, user interrupt + exact-deadline re-arm)
 * - wait_for_any (explicit first-winner race: Stop/cancel > user > signal > timer)
 * - Budget/workspace gate safety (wake=TRUE signals NEVER bypass active gates)
 *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    SignalIds,
    BufCap,
    FaultBypassGate

VARIABLES
    buf,
    seenIds,
    waitMode,
    waitInterrupted,
    waitDeadline,
    now,
    gateActive,
    stopQueued,
    userQueued,
    lastWinner,
    gateViolated

vars == <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, now, gateActive, stopQueued, userQueued, lastWinner, gateViolated>>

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
    /\ now = 0
    /\ gateActive = FALSE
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
          /\ UNCHANGED <<waitMode, waitInterrupted, waitDeadline, now, gateActive, stopQueued, userQueued, lastWinner, gateViolated>>

QueueUser ==
    /\ ~userQueued
    /\ userQueued' = TRUE
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, now, gateActive, stopQueued, lastWinner, gateViolated>>

QueueStop ==
    /\ waitMode # "none"
    /\ ~stopQueued
    /\ stopQueued' = TRUE
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, now, gateActive, userQueued, lastWinner, gateViolated>>

ToggleGate(on) ==
    /\ gateActive # on
    /\ gateActive' = on
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, now, stopQueued, userQueued, lastWinner, gateViolated>>

ArmWait(mode, dl) ==
    /\ waitMode = "none"
    /\ ~gateActive
    /\ mode \in {"signal", "any"}
    /\ dl \in {0, 1, 2}
    /\ (dl = 0 \/ dl > now)
    /\ waitMode' = mode
    /\ waitInterrupted' = FALSE
    /\ waitDeadline' = dl
    /\ UNCHANGED <<buf, seenIds, now, gateActive, stopQueued, userQueued, lastWinner, gateViolated>>

CancelWait ==
    /\ waitMode # "none"
    /\ stopQueued
    /\ stopQueued' = FALSE
    /\ waitMode' = "none"
    /\ waitInterrupted' = FALSE
    /\ waitDeadline' = 0
    /\ lastWinner' = "stop"
    /\ UNCHANGED <<buf, seenIds, now, gateActive, userQueued, gateViolated>>

UserWinsRace ==
    /\ ~stopQueued
    /\ userQueued
    /\ waitMode = "any"
    /\ userQueued' = FALSE
    /\ waitMode' = "none"
    /\ waitInterrupted' = FALSE
    /\ waitDeadline' = 0
    /\ lastWinner' = "user"
    /\ UNCHANGED <<buf, seenIds, now, gateActive, stopQueued, gateViolated>>

InterruptWait ==
    /\ ~stopQueued
    /\ userQueued
    /\ waitMode = "signal"
    /\ ~waitInterrupted
    /\ userQueued' = FALSE
    /\ waitInterrupted' = TRUE
    /\ UNCHANGED <<buf, seenIds, waitMode, waitDeadline, now, gateActive, stopQueued, lastWinner, gateViolated>>

RearmWait ==
    /\ waitMode = "signal"
    /\ waitInterrupted
    /\ ~gateActive
    /\ waitInterrupted' = FALSE
    /\ UNCHANGED <<buf, seenIds, waitMode, waitDeadline, now, gateActive, stopQueued, userQueued, lastWinner, gateViolated>>

ConsumeSignal ==
    /\ ~stopQueued
    /\ ~userQueued
    /\ (FaultBypassGate \/ ~gateActive)
    /\ IF waitMode # "none" /\ ~waitInterrupted /\ HasMatchingSignal THEN
          LET idx == FirstIdx(LAMBDA x : x.name = "match") IN
          /\ buf' = RemoveAt(buf, idx)
          /\ waitMode' = "none"
          /\ waitInterrupted' = FALSE
          /\ waitDeadline' = 0
          /\ lastWinner' = "signal"
          /\ gateViolated' = (gateViolated \/ gateActive)
          /\ UNCHANGED <<seenIds, now, gateActive, stopQueued, userQueued>>
       ELSE IF waitMode = "none" /\ HasWakeSignal THEN
          LET idx == FirstIdx(LAMBDA x : x.wake = TRUE) IN
          /\ buf' = RemoveAt(buf, idx)
          /\ gateViolated' = (gateViolated \/ gateActive)
          /\ UNCHANGED <<seenIds, waitMode, waitInterrupted, waitDeadline, now, gateActive, stopQueued, userQueued, lastWinner>>
       ELSE FALSE

TimeoutWait ==
    /\ ~stopQueued
    /\ ~userQueued
    /\ ~gateActive
    /\ waitMode # "none"
    /\ ~waitInterrupted
    /\ waitDeadline > 0
    /\ now >= waitDeadline
    /\ ~HasMatchingSignal
    /\ waitMode' = "none"
    /\ waitDeadline' = 0
    /\ lastWinner' = "timeout"
    /\ UNCHANGED <<buf, seenIds, waitInterrupted, now, gateActive, stopQueued, userQueued, gateViolated>>

Tick ==
    /\ now < 3
    /\ now' = now + 1
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, gateActive, stopQueued, userQueued, lastWinner, gateViolated>>

IdleStutter == UNCHANGED vars

Next ==
    \/ \E sid \in SignalIds, nm \in {"match", "other"}, wk \in {FALSE, TRUE} : ReceiveSignal(sid, nm, wk)
    \/ QueueUser
    \/ QueueStop
    \/ \E on \in {FALSE, TRUE} : ToggleGate(on)
    \/ \E m \in {"signal", "any"}, dl \in {0, 1, 2} : ArmWait(m, dl)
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

W_SignalWinsRace == ~(lastWinner = "signal")

====
