---- MODULE SignalWait ----
(* Bounded TLA+ model of PilotSwarm orchestration 1.0.89/1.0.90 durable signals:
 * - O(1) bounded FIFO signal buffer with drop_oldest overflow (32-entry cap AND 65,536-byte KV limit) and signalId dedupe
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
    FaultDropTimeoutOnDigest,
    AllowByteOverflow,
    FaultClearAllOnByteOverflow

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
    gateViolated,
    emptyAfterReceive,
    byteEvicted

vars == <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, activeTimer, now, stopQueued, userQueued, lastWinner, gateViolated, emptyAfterReceive, byteEvicted>>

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
    /\ emptyAfterReceive = FALSE
    /\ byteEvicted = FALSE

ReceiveSignal(sid, nm, wk) ==
    /\ sid \in SignalIds
    /\ IF sid \in seenIds THEN
          UNCHANGED vars
       ELSE
          LET appended ==
              IF Len(buf) >= BufCap
              THEN Append(Tail(buf), [id |-> sid, name |-> nm, wake |-> wk])
              ELSE Append(buf, [id |-> sid, name |-> nm, wake |-> wk])
          IN
          /\ seenIds' = seenIds \cup {sid}
          /\ \/ /\ buf' = appended
                /\ emptyAfterReceive' = (Len(appended) = 0)
                /\ UNCHANGED byteEvicted
             \/ /\ AllowByteOverflow
                /\ Len(appended) > 1
                /\ \E dropCount \in 1..(Len(appended) - 1) :
                   LET nextBuf == IF FaultClearAllOnByteOverflow
                                  THEN <<>>
                                  ELSE SubSeq(appended, dropCount + 1, Len(appended))
                   IN
                      /\ buf' = nextBuf
                      /\ emptyAfterReceive' = (Len(nextBuf) = 0)
                      /\ byteEvicted' = (byteEvicted \/ (Len(nextBuf) < Len(appended)))
          /\ UNCHANGED <<waitMode, waitInterrupted, waitDeadline, activeTimer, now, stopQueued, userQueued, lastWinner, gateViolated>>

QueueUser ==
    /\ ~userQueued
    /\ userQueued' = TRUE
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, activeTimer, now, stopQueued, lastWinner, gateViolated, emptyAfterReceive, byteEvicted>>

QueueStop ==
    /\ waitMode # "none"
    /\ ~stopQueued
    /\ stopQueued' = TRUE
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, activeTimer, now, userQueued, lastWinner, gateViolated, emptyAfterReceive, byteEvicted>>

ArmGate ==
    /\ waitMode = "none"
    /\ activeTimer # "gate"
    /\ activeTimer' = "gate"
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, now, stopQueued, userQueued, lastWinner, gateViolated, emptyAfterReceive, byteEvicted>>

ClearGate ==
    /\ activeTimer = "gate"
    /\ activeTimer' = "none"
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, now, stopQueued, userQueued, lastWinner, gateViolated, emptyAfterReceive, byteEvicted>>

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
    /\ UNCHANGED <<buf, seenIds, now, stopQueued, userQueued, lastWinner, gateViolated, emptyAfterReceive, byteEvicted>>

DigestTurnDuringWait ==
    /\ waitMode # "none"
    /\ ~waitInterrupted
    /\ ~GateActive
    /\ activeTimer' = IF FaultDropTimeoutOnDigest
                      THEN "none"
                      ELSE (IF waitDeadline > 0 THEN "signal-timeout" ELSE "none")
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, now, stopQueued, userQueued, lastWinner, gateViolated, emptyAfterReceive, byteEvicted>>

CancelWait ==
    /\ waitMode # "none"
    /\ stopQueued
    /\ stopQueued' = FALSE
    /\ waitMode' = "none"
    /\ waitInterrupted' = FALSE
    /\ waitDeadline' = 0
    /\ activeTimer' = "none"
    /\ lastWinner' = "stop"
    /\ UNCHANGED <<buf, seenIds, now, userQueued, gateViolated, emptyAfterReceive, byteEvicted>>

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
    /\ UNCHANGED <<buf, seenIds, now, stopQueued, gateViolated, emptyAfterReceive, byteEvicted>>

InterruptWait ==
    /\ ~stopQueued
    /\ userQueued
    /\ waitMode = "signal"
    /\ ~waitInterrupted
    /\ userQueued' = FALSE
    /\ waitInterrupted' = TRUE
    /\ activeTimer' = "none"
    /\ UNCHANGED <<buf, seenIds, waitMode, waitDeadline, now, stopQueued, lastWinner, gateViolated, emptyAfterReceive, byteEvicted>>

RearmWait ==
    /\ waitMode = "signal"
    /\ waitInterrupted
    /\ ~GateActive
    /\ waitInterrupted' = FALSE
    /\ activeTimer' = IF waitDeadline > 0 THEN "signal-timeout" ELSE "none"
    /\ UNCHANGED <<buf, seenIds, waitMode, waitDeadline, now, stopQueued, userQueued, lastWinner, gateViolated, emptyAfterReceive, byteEvicted>>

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
          /\ UNCHANGED <<seenIds, now, stopQueued, userQueued, emptyAfterReceive, byteEvicted>>
       ELSE IF waitMode = "none" /\ HasWakeSignal THEN
          LET idx == FirstIdx(LAMBDA x : x.wake = TRUE) IN
          /\ buf' = RemoveAt(buf, idx)
          /\ gateViolated' = (gateViolated \/ GateActive)
          /\ UNCHANGED <<seenIds, waitMode, waitInterrupted, waitDeadline, activeTimer, now, stopQueued, userQueued, lastWinner, emptyAfterReceive, byteEvicted>>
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
    /\ UNCHANGED <<buf, seenIds, waitInterrupted, now, stopQueued, userQueued, gateViolated, emptyAfterReceive, byteEvicted>>

Tick ==
    /\ now < 3
    /\ now' = now + 1
    /\ UNCHANGED <<buf, seenIds, waitMode, waitInterrupted, waitDeadline, activeTimer, stopQueued, userQueued, lastWinner, gateViolated, emptyAfterReceive, byteEvicted>>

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

Inv_TimedWaitKeepsTimeout ==
    (waitMode # "none" /\ ~waitInterrupted /\ waitDeadline > 0) => (activeTimer = "signal-timeout")

Inv_AcceptedSignalNotErased ==
    ~emptyAfterReceive

W_SignalWinsRace == ~(lastWinner = "signal")

W_ByteOverflowEvictsOldest == ~byteEvicted

====
