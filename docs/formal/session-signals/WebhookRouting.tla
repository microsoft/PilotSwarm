---------------------------- MODULE WebhookRouting ----------------------------
EXTENDS Naturals
CONSTANT Fault
ASSUME Fault \in {"none", "finish-order", "row-ready", "shutdown-timeout", "consume-ack", "stale-ready", "late-payload"}
VARIABLES phase, receiptStatus, outcome, outbox, settled, replayCaptured,
          payloadDue, payload, replayCount, creatorRow, kickoff, follower,
          stopping, timedOut, promptQueued, replacement, snapshot, exhausted
vars == <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
          payloadDue, payload, replayCount, creatorRow, kickoff, follower,
          stopping, timedOut, promptQueued, replacement, snapshot, exhausted>>
Init ==
    /\ phase = 0 /\ receiptStatus = "routed" /\ outcome = "none"
    /\ outbox = TRUE /\ settled = FALSE /\ replayCaptured = FALSE
    /\ payloadDue = FALSE /\ payload = TRUE /\ replayCount = 0
    /\ creatorRow = FALSE /\ kickoff = FALSE /\ follower = FALSE
    /\ stopping = FALSE /\ timedOut = FALSE
    /\ promptQueued = FALSE /\ replacement = "none" /\ exhausted = FALSE
    /\ snapshot = [stage |-> 0, ready |-> FALSE, pending |-> FALSE, ackAtCheck |-> FALSE]
BeginFinish ==
    /\ phase = 0 /\ outbox /\ outcome' \in {"queued", "failed"} /\ phase' = 1
    /\ UNCHANGED <<receiptStatus, outbox, settled, replayCaptured, payloadDue,
        payload, replayCount, creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement, snapshot, exhausted>>
Transition ==
    /\ (phase = (IF Fault = "finish-order" THEN 2 ELSE 1) \/ (phase = 2 /\ ~outbox))
    /\ phase' = phase + 1 /\ receiptStatus' = outcome
    /\ settled' = IF outbox THEN FALSE ELSE TRUE
    /\ replayCaptured' = (replayCaptured \/ (~outbox /\ outcome = "failed"
        /\ (Fault # "finish-order" \/ ~settled)))
    /\ payloadDue' = IF outbox \/ (outcome = "failed" /\ Fault # "finish-order") THEN FALSE ELSE payloadDue
    /\ UNCHANGED <<outcome, outbox, payload, replayCount,
        creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement, snapshot, exhausted>>
DeleteOutbox ==
    /\ phase = (IF Fault = "finish-order" THEN 1 ELSE 2)
    /\ outbox
    /\ phase' = phase + 1 /\ outbox' = FALSE /\ settled' = TRUE
    /\ replayCaptured' = (replayCaptured \/ receiptStatus = "failed")
    /\ payloadDue' = (receiptStatus # "failed")
    /\ kickoff' = (kickoff \/ receiptStatus = "queued")
    /\ UNCHANGED <<receiptStatus, outcome, payload, replayCount,
        creatorRow, follower, stopping, timedOut, promptQueued, replacement, snapshot, exhausted>>
HistoricalStamp ==
    /\ phase = 1 /\ outbox /\ outcome = "failed"
    /\ phase' = 2 /\ outbox' = FALSE /\ settled' = TRUE /\ payloadDue' = TRUE
    /\ UNCHANGED <<receiptStatus, outcome, replayCaptured, payload, replayCount,
        creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement, snapshot, exhausted>>
Sweep ==
    /\ phase = 3 /\ ~outbox /\ payloadDue /\ payload /\ payload' = FALSE
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, replayCount, creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement, snapshot, exhausted>>
Replay ==
    /\ phase = 3 /\ receiptStatus = "failed" /\ payload /\ replayCount = 0
    /\ phase' = 0 /\ receiptStatus' = "routed" /\ outcome' = "none"
    /\ outbox' = TRUE /\ settled' = FALSE /\ payloadDue' = FALSE /\ replayCount' = 1
    /\ promptQueued' = FALSE /\ exhausted' = FALSE
    /\ UNCHANGED <<replayCaptured, payload, creatorRow, kickoff, follower, stopping, timedOut, replacement, snapshot>>
CreateRow ==
    /\ ~creatorRow /\ creatorRow' = TRUE
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, kickoff, follower, stopping, timedOut, promptQueued, replacement, snapshot, exhausted>>
QueuePrompt ==
    /\ phase = 0 /\ outbox /\ creatorRow /\ ~promptQueued /\ promptQueued' = TRUE
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, follower, stopping, timedOut, replacement, snapshot, exhausted>>
ConsumePrompt ==
    /\ phase \in {0, 3} /\ promptQueued /\ receiptStatus \notin {"consumed", "dropped"}
    /\ phase' = 3 /\ receiptStatus' \in {"consumed", "dropped"} /\ outbox' = FALSE
    /\ settled' = TRUE /\ payloadDue' = IF Fault = "late-payload" /\ settled THEN payloadDue ELSE TRUE
    /\ kickoff' = (kickoff \/ (receiptStatus' = "consumed" /\ Fault # "consume-ack"))
    /\ UNCHANGED <<outcome, replayCaptured, payload, replayCount,
        creatorRow, follower, stopping, timedOut, promptQueued, replacement, snapshot, exhausted>>
ExhaustCreator ==
    /\ phase = 0 /\ outbox /\ promptQueued /\ ~exhausted /\ exhausted' = TRUE
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement, snapshot>>
ReadFollower ==
    /\ creatorRow /\ ~follower /\ snapshot.stage = 0
    /\ snapshot' = [stage |-> 1, ready |-> kickoff, pending |-> FALSE, ackAtCheck |-> FALSE]
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement, exhausted>>
CheckCreator ==
    /\ snapshot.stage = 1 /\ ~snapshot.ready
    \* ackAtCheck is witness-only history, never consulted by routing actions.
    /\ snapshot' = [snapshot EXCEPT !.stage = 2, !.pending = (outbox /\ ~exhausted), !.ackAtCheck = kickoff]
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement, exhausted>>
RetryPendingFollower ==
    /\ snapshot.stage = 2 /\ snapshot.pending
    /\ snapshot' = [stage |-> 0, ready |-> FALSE, pending |-> FALSE, ackAtCheck |-> FALSE]
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement, exhausted>>
ResolveFollower ==
    /\ snapshot.stage = 2 /\ ~snapshot.pending
    /\ snapshot' = [snapshot EXCEPT !.stage = 3]
    /\ IF kickoff /\ Fault # "stale-ready"
       THEN /\ follower' = TRUE /\ UNCHANGED replacement
       ELSE /\ replacement' = IF kickoff \/ receiptStatus = "consumed" THEN "acknowledged" ELSE "unacknowledged"
            /\ UNCHANGED follower
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, stopping, timedOut, promptQueued, exhausted>>
RouteFollower ==
    /\ ~follower /\ ((snapshot.stage = 1 /\ snapshot.ready) \/ (Fault = "row-ready" /\ creatorRow))
    /\ follower' = TRUE /\ snapshot' = [snapshot EXCEPT !.stage = 3]
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, stopping, timedOut, promptQueued, replacement, exhausted>>
Stop ==
    /\ ~stopping /\ stopping' = TRUE
    /\ timedOut' = (Fault = "shutdown-timeout" /\ outbox /\ phase < 3)
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, follower, promptQueued, replacement, snapshot, exhausted>>
Next == BeginFinish \/ Transition \/ DeleteOutbox \/ HistoricalStamp \/ Sweep \/ Replay
        \/ CreateRow \/ QueuePrompt \/ ConsumePrompt \/ ExhaustCreator
        \/ ReadFollower \/ CheckCreator \/ RetryPendingFollower \/ ResolveFollower
        \/ RouteFollower \/ Stop \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ phase \in 0..3 /\ receiptStatus \in {"routed", "queued", "failed", "consumed", "dropped"}
    /\ outcome \in {"none", "queued", "failed"} /\ replayCount \in 0..1
    /\ \A b \in {outbox, settled, replayCaptured, payloadDue, payload,
        creatorRow, kickoff, follower, stopping, timedOut, promptQueued, exhausted}: b \in BOOLEAN
    /\ replacement \in {"none", "unacknowledged", "acknowledged"}
    /\ snapshot \in [stage : 0..3, ready : BOOLEAN, pending : BOOLEAN, ackAtCheck : BOOLEAN]
ReplayBytes == (phase = 3 /\ receiptStatus = "failed") => (payload /\ replayCaptured /\ ~payloadDue)
PendingBytes == outbox => payload
FollowerReady == follower => kickoff
ShutdownDrains == ~timedOut
NoConsumedReplacement == replacement # "acknowledged"
SettledPayloadDue == (receiptStatus \in {"consumed", "dropped"} /\ ~outbox) => payloadDue
W_FailedFinish == ~(phase = 3 /\ receiptStatus = "failed" /\ replayCaptured)
W_Replayed == replayCount = 0
W_SuccessCleanup == payload
W_DrainedAfterStop == ~(stopping /\ phase = 3 /\ receiptStatus = "queued")
W_ConsumedFollower == ~(receiptStatus = "consumed" /\ follower)
W_StaleReadRecovered == ~(snapshot.stage = 3 /\ ~snapshot.ready /\ ~snapshot.ackAtCheck /\ kickoff /\ follower)
W_ExhaustedRecovery == ~(exhausted /\ replacement = "unacknowledged")
W_LatePayloadCleanup == ~(receiptStatus \in {"consumed", "dropped"} /\ replayCaptured /\ ~payload)
=============================================================================
