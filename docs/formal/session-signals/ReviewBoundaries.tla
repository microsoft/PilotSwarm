--------------------------- MODULE ReviewBoundaries ---------------------------
EXTENDS Naturals
CONSTANT Fault
ASSUME Fault \in {"none", "error-status", "error-dispatch", "mint-fence",
                  "async-retarget", "pending-purge"}
VARIABLES blocked, errorState, ready, turns,
          closed, mintPending, minted,
          waitId, observed, stopPhase, cancelled,
          outbox, acknowledged, durableData, receiptCopy
vars == <<blocked, errorState, ready, turns, closed, mintPending, minted,
          waitId, observed, stopPhase, cancelled, outbox, acknowledged,
          durableData, receiptCopy>>
Init ==
    /\ blocked = FALSE /\ errorState = FALSE /\ ready = FALSE /\ turns = 0
    /\ closed = FALSE /\ mintPending = FALSE /\ minted = FALSE
    /\ waitId = 1 /\ observed = 0 /\ stopPhase = 0 /\ cancelled = 0
    /\ outbox = TRUE /\ acknowledged = FALSE /\ durableData = TRUE /\ receiptCopy = TRUE
GateFailure ==
    /\ ~blocked /\ turns = 0 /\ blocked' = TRUE /\ errorState' = TRUE
    /\ UNCHANGED <<ready, turns, closed, mintPending, minted, waitId, observed,
                   stopPhase, cancelled, outbox, acknowledged, durableData, receiptCopy>>
ReceiveSignal ==
    /\ blocked /\ ~ready /\ ready' = TRUE
    /\ UNCHANGED <<blocked, errorState, turns, closed, mintPending, minted,
                   waitId, observed, stopPhase, cancelled, outbox, acknowledged, durableData, receiptCopy>>
ResumeWait ==
    /\ blocked /\ ready /\ errorState
    /\ errorState' = IF Fault = "error-status" THEN FALSE ELSE errorState
    /\ UNCHANGED <<blocked, ready, turns, closed, mintPending, minted, waitId,
                   observed, stopPhase, cancelled, outbox, acknowledged, durableData, receiptCopy>>
DispatchSignal ==
    /\ ready /\ turns = 0 /\ (~blocked \/ Fault = "error-dispatch")
    /\ turns' = 1
    /\ UNCHANGED <<blocked, errorState, ready, closed, mintPending, minted,
                   waitId, observed, stopPhase, cancelled, outbox, acknowledged, durableData, receiptCopy>>
BeginMint ==
    /\ ~closed /\ ~mintPending /\ ~minted /\ mintPending' = TRUE
    /\ UNCHANGED <<blocked, errorState, ready, turns, closed, minted,
                   waitId, observed, stopPhase, cancelled, outbox, acknowledged, durableData, receiptCopy>>
CloseTurn ==
    /\ mintPending /\ ~closed /\ ~minted /\ closed' = TRUE
    /\ UNCHANGED <<blocked, errorState, ready, turns, mintPending, minted,
                   waitId, observed, stopPhase, cancelled, outbox, acknowledged, durableData, receiptCopy>>
Mint ==
    /\ mintPending /\ ~minted /\ (~closed \/ Fault = "mint-fence")
    /\ minted' = TRUE /\ mintPending' = FALSE
    /\ UNCHANGED <<blocked, errorState, ready, turns, closed, waitId, observed,
                   stopPhase, cancelled, outbox, acknowledged, durableData, receiptCopy>>
ObserveStop ==
    /\ stopPhase = 0 /\ observed' = waitId /\ stopPhase' = 1
    /\ UNCHANGED <<blocked, errorState, ready, turns, closed, mintPending, minted,
                   waitId, cancelled, outbox, acknowledged, durableData, receiptCopy>>
ReplaceDuringVersionAwait ==
    /\ stopPhase = 1 /\ waitId = 1 /\ waitId' = 2 /\ stopPhase' = 2
    /\ UNCHANGED <<blocked, errorState, ready, turns, closed, mintPending, minted,
                   observed, cancelled, outbox, acknowledged, durableData, receiptCopy>>
AfterVersionAwait ==
    /\ stopPhase = 2 /\ stopPhase' = 3
    /\ observed' = IF Fault = "async-retarget" THEN waitId ELSE observed
    /\ UNCHANGED <<blocked, errorState, ready, turns, closed, mintPending, minted,
                   waitId, cancelled, outbox, acknowledged, durableData, receiptCopy>>
NoReplacementDuringVersionAwait ==
    /\ stopPhase = 1 /\ stopPhase' = 2
    /\ UNCHANGED <<blocked, errorState, ready, turns, closed, mintPending, minted,
                   waitId, observed, cancelled, outbox, acknowledged, durableData, receiptCopy>>
ApplyStop ==
    /\ stopPhase = 3 /\ stopPhase' = 4
    /\ cancelled' = IF observed = waitId THEN waitId ELSE 0
    /\ UNCHANGED <<blocked, errorState, ready, turns, closed, mintPending, minted,
                   waitId, observed, outbox, acknowledged, durableData, receiptCopy>>
Acknowledge ==
    /\ outbox /\ outbox' = FALSE /\ acknowledged' = TRUE
    /\ UNCHANGED <<blocked, errorState, ready, turns, closed, mintPending, minted,
                   waitId, observed, stopPhase, cancelled, durableData, receiptCopy>>
PurgeCopy ==
    /\ receiptCopy /\ (~outbox \/ Fault = "pending-purge")
    /\ receiptCopy' = FALSE
    /\ UNCHANGED durableData
    /\ UNCHANGED <<blocked, errorState, ready, turns, closed, mintPending, minted,
                   waitId, observed, stopPhase, cancelled, outbox, acknowledged>>
Next == GateFailure \/ ReceiveSignal \/ ResumeWait \/ DispatchSignal \/ BeginMint
        \/ CloseTurn \/ Mint \/ ObserveStop \/ ReplaceDuringVersionAwait
        \/ NoReplacementDuringVersionAwait
        \/ AfterVersionAwait \/ ApplyStop \/ Acknowledge \/ PurgeCopy \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ <<blocked, errorState, ready, closed, mintPending, minted, outbox,
          acknowledged, durableData, receiptCopy>> \in BOOLEAN \X BOOLEAN \X BOOLEAN \X BOOLEAN \X BOOLEAN \X BOOLEAN \X BOOLEAN \X BOOLEAN \X BOOLEAN \X BOOLEAN
    /\ turns \in 0..1 /\ waitId \in 1..2 /\ observed \in 0..2
    /\ stopPhase \in 0..4 /\ cancelled \in 0..2
ErrorPreserved == blocked => errorState
NoBlockedDispatch == blocked => turns = 0
MintFence == ~(closed /\ minted)
StopIdentity == cancelled # 2
PayloadPreserved == durableData /\ (outbox => receiptCopy)
W_ErrorReachable == ~(blocked /\ ready)
W_MintReachable == ~minted
W_StopReachable == cancelled # 1
W_ClosedAwaitReachable == ~(closed /\ mintPending)
W_AsyncReplacementReachable == ~(stopPhase = 4 /\ waitId = 2)
W_QueuedCopyPurged == receiptCopy
=============================================================================
