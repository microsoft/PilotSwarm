---------------------------- MODULE WebhookRouting ----------------------------
EXTENDS Naturals
CONSTANT Fault
ASSUME Fault \in {"none", "finish-order", "row-ready", "shutdown-timeout", "consume-ack"}
VARIABLES phase, receiptStatus, outcome, outbox, settled, replayCaptured,
          payloadDue, payload, replayCount, creatorRow, kickoff, follower,
          stopping, timedOut, promptQueued, replacement
vars == <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
          payloadDue, payload, replayCount, creatorRow, kickoff, follower,
          stopping, timedOut, promptQueued, replacement>>
Init ==
    /\ phase = 0 /\ receiptStatus = "routed" /\ outcome = "none"
    /\ outbox = TRUE /\ settled = FALSE /\ replayCaptured = FALSE
    /\ payloadDue = FALSE /\ payload = TRUE /\ replayCount = 0
    /\ creatorRow = FALSE /\ kickoff = FALSE /\ follower = FALSE
    /\ stopping = FALSE /\ timedOut = FALSE
    /\ promptQueued = FALSE /\ replacement = FALSE
BeginFinish ==
    /\ phase = 0 /\ outbox /\ outcome' \in {"queued", "failed"} /\ phase' = 1
    /\ UNCHANGED <<receiptStatus, outbox, settled, replayCaptured, payloadDue,
        payload, replayCount, creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement>>
Transition ==
    /\ (phase = (IF Fault = "finish-order" THEN 2 ELSE 1) \/ (phase = 2 /\ ~outbox))
    /\ phase' = phase + 1 /\ receiptStatus' = outcome
    /\ settled' = IF outbox THEN FALSE ELSE TRUE
    /\ replayCaptured' = (replayCaptured \/ (~outbox /\ outcome = "failed"
        /\ (Fault # "finish-order" \/ ~settled)))
    /\ payloadDue' = IF outbox \/ (outcome = "failed" /\ Fault # "finish-order") THEN FALSE ELSE payloadDue
    /\ UNCHANGED <<outcome, outbox, payload, replayCount,
        creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement>>
DeleteOutbox ==
    /\ phase = (IF Fault = "finish-order" THEN 1 ELSE 2)
    /\ outbox
    /\ phase' = phase + 1 /\ outbox' = FALSE /\ settled' = TRUE
    /\ replayCaptured' = (replayCaptured \/ receiptStatus = "failed")
    /\ payloadDue' = (receiptStatus # "failed")
    /\ kickoff' = (kickoff \/ receiptStatus = "queued")
    /\ UNCHANGED <<receiptStatus, outcome, payload, replayCount,
        creatorRow, follower, stopping, timedOut, promptQueued, replacement>>
HistoricalStamp ==
    /\ phase = 1 /\ outbox /\ outcome = "failed"
    /\ phase' = 2 /\ outbox' = FALSE /\ settled' = TRUE /\ payloadDue' = TRUE
    /\ UNCHANGED <<receiptStatus, outcome, replayCaptured, payload, replayCount,
        creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement>>
Sweep ==
    /\ phase = 3 /\ ~outbox /\ payloadDue /\ payload /\ payload' = FALSE
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, replayCount, creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement>>
Replay ==
    /\ phase = 3 /\ receiptStatus = "failed" /\ payload /\ replayCount = 0
    /\ phase' = 0 /\ receiptStatus' = "routed" /\ outcome' = "none"
    /\ outbox' = TRUE /\ settled' = FALSE /\ payloadDue' = FALSE /\ replayCount' = 1
    /\ promptQueued' = FALSE
    /\ UNCHANGED <<replayCaptured, payload, creatorRow, kickoff, follower, stopping, timedOut, replacement>>
CreateRow ==
    /\ ~creatorRow /\ creatorRow' = TRUE
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, kickoff, follower, stopping, timedOut, promptQueued, replacement>>
QueuePrompt ==
    /\ phase = 0 /\ outbox /\ creatorRow /\ ~promptQueued /\ promptQueued' = TRUE
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, follower, stopping, timedOut, replacement>>
ConsumePrompt ==
    /\ phase \in {0, 3} /\ promptQueued /\ receiptStatus # "consumed"
    /\ phase' = 3 /\ receiptStatus' = "consumed" /\ outbox' = FALSE
    /\ settled' = TRUE /\ payloadDue' = TRUE
    /\ kickoff' = (kickoff \/ Fault # "consume-ack")
    /\ UNCHANGED <<outcome, replayCaptured, payload, replayCount,
        creatorRow, follower, stopping, timedOut, promptQueued, replacement>>
ReplaceUnacknowledgedCreator ==
    /\ receiptStatus = "consumed" /\ ~outbox /\ creatorRow /\ ~kickoff /\ ~replacement
    /\ replacement' = TRUE
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, follower, stopping, timedOut, promptQueued>>
RouteFollower ==
    /\ ~follower /\ (kickoff \/ (Fault = "row-ready" /\ creatorRow))
    /\ follower' = TRUE
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, stopping, timedOut, promptQueued, replacement>>
Stop ==
    /\ ~stopping /\ stopping' = TRUE
    /\ timedOut' = (Fault = "shutdown-timeout" /\ outbox /\ phase < 3)
    /\ UNCHANGED <<phase, receiptStatus, outcome, outbox, settled, replayCaptured,
        payloadDue, payload, replayCount, creatorRow, kickoff, follower, promptQueued, replacement>>
Next == BeginFinish \/ Transition \/ DeleteOutbox \/ HistoricalStamp \/ Sweep \/ Replay
        \/ CreateRow \/ QueuePrompt \/ ConsumePrompt \/ ReplaceUnacknowledgedCreator
        \/ RouteFollower \/ Stop \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ phase \in 0..3 /\ receiptStatus \in {"routed", "queued", "failed", "consumed"}
    /\ outcome \in {"none", "queued", "failed"} /\ replayCount \in 0..1
    /\ \A b \in {outbox, settled, replayCaptured, payloadDue, payload,
        creatorRow, kickoff, follower, stopping, timedOut, promptQueued, replacement}: b \in BOOLEAN
ReplayBytes == (phase = 3 /\ receiptStatus = "failed") => (payload /\ replayCaptured /\ ~payloadDue)
PendingBytes == outbox => payload
FollowerReady == follower => kickoff
ShutdownDrains == ~timedOut
NoConsumedReplacement == ~replacement
W_FailedFinish == ~(phase = 3 /\ receiptStatus = "failed" /\ replayCaptured)
W_Replayed == replayCount = 0
W_SuccessCleanup == payload
W_DrainedAfterStop == ~(stopping /\ phase = 3 /\ receiptStatus = "queued")
W_ConsumedFollower == ~(receiptStatus = "consumed" /\ follower)
=============================================================================
