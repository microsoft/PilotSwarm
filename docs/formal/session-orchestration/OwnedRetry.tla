------------------------------ MODULE OwnedRetry ------------------------------
(***************************************************************************)
(* 1.0.83 ordinary retry ownership (orchestration_1_0_83/ at e76a6133):    *)
(* a failed turn's retry is owed apart from the pending prompt (state.ts   *)
(* 255-410, `ownedRetry`); a connection-closed, lossy hand-off or generic  *)
(* retry continues as new with it owned (turn.ts 159, 194, 364; the lossy  *)
(* hand-off's retry is fresh: count 0, no key); `decide` dispatches it     *)
(* before every other turn (queue.ts 1495-1517); only that dispatch reuses *)
(* the thrown attempt's key (turn.ts 549-553; `thrownTurnKey` null at      *)
(* start, state.ts 759-761); while it is owed, drain releases an armed     *)
(* wait for it but keeps an agent wait and queues its poll after it        *)
(* (`releaseTimerForOwnedRetry`, queue.ts 620-629, 749-760); every         *)
(* continue-as-new carries it (lifecycle.ts 733-740). In 1.0.82 the retry  *)
(* was the continue-as-new's pending prompt and the thrown key stayed in   *)
(* state for the next turn (1.0.82 turn.ts 218-247, 541).                  *)
(* tf1 (2026-11-10, 1.0.83 changed in place): the retry may fail too, its  *)
(* retries spent (AllowExhaust): the turn is terminal and the session goes *)
(* idle with an error. With Report = "fix", a turn that carries a Workflow *)
(* visit owes the store a failure report (a durable activity): it is owed *)
(* only once the failure is terminal, carried across continue-as-new, and *)
(* sent once. Report = "none" is the code before the fix. AllowLaterSuccess: *)
(* a later turn succeeds while the report is still owed (its activity     *)
(* failed so far): the report is dropped (d3230de4 handleTurnResult: no   *)
(* report after a success).                                               *)
(* ex1 (2026-12-12, 1.0.88, issues #466 and #402): on retry exhaustion in  *)
(* `handleGenericRetry`, `ExhaustMode = "fix"` sets `state.blockedError`,  *)
(* writes an error `latestResponse`, records one durable `session.error`   *)
(* event, and notifies `parentSessionId` (`HasParent = TRUE`) with a       *)
(* failed `[CHILD_UPDATE]`. `Park` (`drain`) keeps `customStatus`          *)
(* at `"error"` while `blockedError` is set, `StatusRead` (`_getSessionInfo`*)
(* via `resolveStaleRunningRowRecovery`) leaves `cmsState = "error"` alone *)
(* while `customStatus = "error"`, and a later succeeding turn clears      *)
(* `blockedError` while keeping the durable `session.error` event.         *)
(* `ExhaustMode = "legacy"` models 1.0.87 before the fix.                  *)
(* gr1 (2026-12-22, 1.0.89 changed in place, issue #584): a gate refuses a *)
(* turn before its start. In a Workflow agent state's session the turn is  *)
(* owed in the same slot (`ownedRetry.refused`, turn.ts keepRefusedTurn),  *)
(* and the gate's timer holds it (`gateHoldsTurn`): drain does not release *)
(* that timer for it, and decide starts nothing else meanwhile. Gate =     *)
(* "drop" is the code before the fix. Gate = "none": no gate refuses.      *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    TimerKind,      \* "none", "wait", "agent": the timer armed when the retry is owed
    AllowHandoff,   \* the failure may be a lossy hand-off (a fresh retry)
    AllowShutdown,  \* a graceful shutdown may be pending
    Mode,           \* "1.0.83" or "1.0.82" (comparison: the retry is the pending prompt; the key stays)
    Fault,          \* "none", "other-first", "drop-at-can", "agent-released", "fresh-with-key", "report-early",
                    \* "drop-report-at-can", "omit-blocked-error", "client-wipes-error",
                    \* "stale-blocked-after-success", "drop-blocked-at-can", "notify-parent-early",
                    \* "omit-parent-notice", "omit-durable-event", "omit-latest-response", "gate-other-first"
    AllowExhaust,   \* tf1/ex1: the retry may fail with its retries spent (a terminal failure)
    Report,         \* tf1: "none" (no report) or "fix" (a terminal failure of a Workflow visit's turn is reported)
    AllowLaterSuccess, \* tf1/ex1: a later turn succeeds after exhaustion
    ExhaustMode,    \* ex1: "legacy" (1.0.87) or "fix" (1.0.88)
    HasParent,      \* ex1: session is a spawned child with parentSessionId
    Gate            \* gr1: "none", "keep" (1.0.89) or "drop" (before it): what becomes of a turn that a gate refuses

ASSUME TimerKind \in {"none", "wait", "agent"} /\ AllowHandoff \in BOOLEAN /\ AllowShutdown \in BOOLEAN
ASSUME Mode \in {"1.0.83", "1.0.82"}
ASSUME Fault \in {"none", "other-first", "drop-at-can", "agent-released", "fresh-with-key", "report-early",
                  "drop-report-at-can", "omit-blocked-error", "client-wipes-error",
                  "stale-blocked-after-success", "drop-blocked-at-can", "notify-parent-early",
                  "omit-parent-notice", "omit-durable-event", "omit-latest-response", "gate-other-first"}
ASSUME AllowExhaust \in BOOLEAN /\ Report \in {"none", "fix"} /\ AllowLaterSuccess \in BOOLEAN
ASSUME ExhaustMode \in {"legacy", "fix"} /\ HasParent \in BOOLEAN
ASSUME Gate \in {"none", "keep", "drop"}

VARIABLES
    owed,       \* the owned retry: "none", "fail" (with the thrown key), "fresh" (lossy hand-off), "refused" (gr1)
    key,        \* the thrown attempt's key is in state
    prompt,     \* another prompt is queued
    turn,       \* the running turn: "none", "first", "retry", "other"
    timer,      \* "none", "armed", "released", "pollAfter", "fired", "lost"
    failed,     \* the first turn has failed (once)
    cans, shutdown,
    owedCount, dispatched,
    terminal,   \* tf1/ex1: the turn failed with its retries spent
    rep,        \* tf1: the failure report: "none", "owed", "sent", "dropped"
    repCount,   \* tf1: reports sent
    blockedError, \* ex1: state.blockedError is set
    customStatus, \* ex1: Duroxide customStatus.status ("running", "error", "idle")
    cmsState,     \* ex1: CMS sessions.state ("running", "error", "idle")
    durableEvent, \* ex1: durable session.error event recorded in session_events
    latestResp,   \* ex1: RESPONSE_LATEST_KEY ("none", "error", "completed")
    parentNotified, \* ex1: [CHILD_UPDATE type=failed state=failed] sent to parent
    parentCount,  \* ex1: count of failed child updates sent to parent
    parked,       \* ex1: session reached the park in drain (queue.ts)
    recovered,    \* ex1: a later turn succeeded after terminal exhaustion
    gated,        \* gr1: a gate's timer holds the refused turn
    refusals,     \* gr1: turns refused so far
    gh
vars == <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, rep, repCount,
          blockedError, customStatus, cmsState, durableEvent, latestResp, parentNotified, parentCount, parked, recovered, gated, refusals, gh>>

grVars == <<gated, refusals>>
exVars == <<blockedError, customStatus, cmsState, durableEvent, latestResp, parentNotified, parentCount, parked, recovered>>

Init ==
    /\ owed = "none" /\ key = FALSE /\ prompt = FALSE /\ turn = "first"
    /\ timer = IF TimerKind = "none" THEN "none" ELSE "armed"
    /\ failed = FALSE /\ cans = 0 /\ shutdown = FALSE /\ owedCount = 0 /\ dispatched = 0 /\ gh = {}
    /\ terminal = FALSE /\ rep = "none" /\ repCount = 0
    /\ blockedError = FALSE /\ customStatus = "running" /\ cmsState = "running"
    /\ durableEvent = FALSE /\ latestResp = "none"
    /\ parentNotified = FALSE /\ parentCount = 0 /\ parked = FALSE /\ recovered = FALSE
    /\ gated = FALSE /\ refusals = 0

(* The first turn fails: its retry is owed (a lossy hand-off: fresh).      *)
TurnFails ==
    /\ turn = "first" /\ ~failed
    /\ \E fresh \in (IF AllowHandoff THEN BOOLEAN ELSE {FALSE}) :
         /\ owed' = IF fresh THEN "fresh" ELSE "fail"
         /\ key' = (~fresh \/ Fault = "fresh-with-key")
    /\ turn' = "none" /\ failed' = TRUE /\ owedCount' = owedCount + 1
    /\ rep' = IF Report = "fix" /\ Fault = "report-early" THEN "owed" ELSE rep
    /\ customStatus' = "error" /\ parked' = FALSE
    /\ parentNotified' = IF HasParent /\ Fault = "notify-parent-early" THEN TRUE ELSE parentNotified
    /\ parentCount' = IF HasParent /\ Fault = "notify-parent-early" THEN parentCount + 1 ELSE parentCount
    /\ gh' = gh \cup (IF HasParent /\ Fault = "notify-parent-early" THEN {"earlyParentFail"} ELSE {})
    /\ UNCHANGED <<grVars, prompt, timer, cans, shutdown, dispatched, terminal, repCount,
                   blockedError, cmsState, durableEvent, latestResp, recovered>>

FirstSucceeds ==
    /\ turn = "first" /\ turn' = "none"
    /\ customStatus' = "running" /\ cmsState' = "idle" /\ latestResp' = "completed"
    /\ blockedError' = FALSE /\ parked' = FALSE
    /\ UNCHANGED <<grVars, owed, key, prompt, timer, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount,
                   durableEvent, parentNotified, parentCount, recovered>>

PromptArrives ==
    /\ ~prompt /\ prompt' = TRUE
    /\ UNCHANGED <<grVars, owed, key, turn, timer, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount, exVars>>

(* Continue-as-new between turns carries the owned retry, owed report,     *)
(* and blockedError (lifecycle.ts 626).                                    *)
ContinueAsNew ==
    /\ turn = "none" /\ cans < 1 /\ (owed # "none" \/ rep = "owed" \/ (ExhaustMode = "fix" /\ blockedError))
    /\ cans' = cans + 1
    /\ owed' = IF Fault = "drop-at-can" THEN "none" ELSE owed
    /\ rep' = IF Fault = "drop-report-at-can" /\ rep = "owed" THEN "none" ELSE rep
    /\ blockedError' = IF Fault = "drop-blocked-at-can" THEN FALSE ELSE blockedError
    /\ parked' = FALSE
    /\ UNCHANGED <<grVars, key, prompt, turn, timer, failed, shutdown, owedCount, dispatched, gh, terminal, repCount,
                   customStatus, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered>>

BeginShutdown ==
    /\ AllowShutdown /\ ~shutdown /\ shutdown' = TRUE
    /\ UNCHANGED <<grVars, owed, key, prompt, turn, timer, failed, cans, owedCount, dispatched, gh, terminal, rep, repCount, exVars>>

(* drain while a retry is owed: an armed wait is released for it; an agent *)
(* wait is kept and its poll queued after the retry.                      *)
DrainForRetry ==
    /\ Mode = "1.0.83" /\ owed # "none" /\ turn = "none" /\ timer = "armed" /\ ~gated
    /\ timer' = IF TimerKind = "agent" /\ Fault # "agent-released" THEN "pollAfter" ELSE "released"
    /\ UNCHANGED <<grVars, owed, key, prompt, turn, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount, exVars>>

(* decide: the owed retry first (not during a graceful shutdown).         *)
DispatchRetry ==
    /\ Mode = "1.0.83" /\ owed # "none" /\ turn = "none" /\ ~shutdown /\ ~gated
    /\ turn' = "retry" /\ owed' = "none" /\ dispatched' = dispatched + 1
    /\ customStatus' = "running" /\ parked' = FALSE
    /\ gh' = gh \cup (IF owed = "fresh" /\ key THEN {"freshKey"} ELSE {})
    /\ UNCHANGED <<grVars, key, prompt, timer, failed, cans, shutdown, owedCount, terminal, rep, repCount,
                   blockedError, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered>>

(* 1.0.82: the retry is the pending prompt, taken with any queued prompt;  *)
(* the thrown key stays in state for whichever turn runs next.            *)
DispatchRetry82 ==
    /\ Mode = "1.0.82" /\ owed # "none" /\ turn = "none" /\ ~shutdown
    /\ turn' = "retry" /\ owed' = "none" /\ dispatched' = dispatched + 1
    /\ customStatus' = "running" /\ parked' = FALSE
    /\ UNCHANGED <<grVars, key, prompt, timer, failed, cans, shutdown, owedCount, gh, terminal, rep, repCount,
                   blockedError, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered>>

(* Another prompt runs (either arriving after park or pre-queued in FIFO). *)
DispatchOther ==
    /\ prompt /\ turn = "none"
    /\ (owed = "none" \/ shutdown \/ Fault = "other-first" \/ Mode = "1.0.82" \/ (Fault = "gate-other-first" /\ gated))
    /\ turn' = "other" /\ prompt' = FALSE
    /\ customStatus' = "running" /\ parked' = FALSE
    /\ gh' = gh \cup (IF owed # "none" /\ ~shutdown /\ Mode = "1.0.83" THEN {"otherFirst"} ELSE {})
                \cup (IF key /\ Mode = "1.0.82" THEN {"keyMisused"} ELSE {})
    /\ UNCHANGED <<grVars, owed, key, timer, failed, cans, shutdown, owedCount, dispatched, terminal, rep, repCount,
                   blockedError, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered>>

(* A turn ends; the retry's key is spent; a released wait is armed again   *)
(* (settleQueuedWorkAfterDecide) and a kept agent wait's poll runs.       *)
(* In 1.0.88 (turn.ts 763-767), a non-error turn clears blockedError even  *)
(* when the prompt was already queued in the FIFO before exhaustion.       *)
FinishTurn ==
    /\ turn \in {"retry", "other"}
    /\ turn' = "none"
    /\ key' = IF turn = "retry" /\ Mode = "1.0.83" THEN FALSE ELSE key
    /\ timer' = CASE timer = "released" /\ TimerKind = "wait" -> "armed"
                  [] timer = "released" /\ TimerKind = "agent" -> "lost"
                  [] timer = "pollAfter" /\ turn = "retry" -> "armed"
                  [] OTHER -> timer
    /\ blockedError' = IF Fault = "stale-blocked-after-success" THEN blockedError ELSE FALSE
    /\ cmsState' = "idle" /\ latestResp' = "completed" /\ parked' = FALSE
    /\ recovered' = IF terminal THEN TRUE ELSE recovered
    /\ UNCHANGED <<grVars, owed, prompt, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount,
                   customStatus, durableEvent, parentNotified, parentCount>>

(* tf1/ex1: the retry fails with its retries spent: the turn is terminal.  *)
(* In 1.0.88 (ExhaustMode = "fix"), handleGenericRetry sets blockedError,  *)
(* writes latestResponse, updates CMS to error, records one durable        *)
(* session.error event, and notifies parentSessionId if HasParent.         *)
RetryExhausted ==
    /\ AllowExhaust /\ turn = "retry"
    /\ turn' = "none" /\ terminal' = TRUE
    /\ key' = IF Mode = "1.0.83" THEN FALSE ELSE key
    /\ timer' = CASE timer = "released" /\ TimerKind = "wait" -> "armed"
                  [] timer = "released" /\ TimerKind = "agent" -> "lost"
                  [] timer = "pollAfter" -> "armed"
                  [] OTHER -> timer
    /\ rep' = IF Report = "fix" /\ rep = "none" THEN "owed" ELSE rep
    /\ cmsState' = "error" /\ customStatus' = "error" /\ parked' = FALSE
    /\ blockedError' = IF ExhaustMode = "fix" /\ Fault # "omit-blocked-error" THEN TRUE ELSE FALSE
    /\ durableEvent' = IF ExhaustMode = "fix" /\ Fault # "omit-durable-event" THEN TRUE ELSE durableEvent
    /\ latestResp' = IF ExhaustMode = "fix" /\ Fault # "omit-latest-response" THEN "error" ELSE latestResp
    /\ parentNotified' = IF ExhaustMode = "fix" /\ HasParent /\ Fault # "omit-parent-notice" THEN TRUE ELSE parentNotified
    /\ parentCount' = IF ExhaustMode = "fix" /\ HasParent /\ Fault # "omit-parent-notice" THEN parentCount + 1 ELSE parentCount
    /\ UNCHANGED <<grVars, owed, prompt, failed, cans, shutdown, owedCount, dispatched, repCount, recovered, gh>>

(* drain parks when no turn or queued prompt is ready (queue.ts            *)
(* 988-998): publishes "error" iff blockedError is set, otherwise "idle".  *)
Park ==
    /\ turn = "none" /\ owed = "none" /\ ~prompt /\ ~parked
    /\ customStatus' = IF blockedError THEN "error" ELSE "idle"
    /\ parked' = TRUE
    /\ UNCHANGED <<grVars, owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, rep, repCount,
                   blockedError, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered, gh>>

(* _getSessionInfo in client.ts reads CMS + customStatus. With the fix     *)
(* (resolveStaleRunningRowRecovery), cmsState = "error" is left untouched  *)
(* while customStatus = "error". In legacy or Fault = "client-wipes-error",*)
(* client.ts overwrites cmsState even when customStatus = "error".         *)
StatusRead ==
    /\ cmsState = "error" /\ (terminal \/ parked)
    /\ LET nextCms ==
             IF ExhaustMode = "fix" /\ Fault # "client-wipes-error"
             THEN IF customStatus = "error" THEN "error" ELSE customStatus
             ELSE IF customStatus = "error" THEN "running" ELSE customStatus
       IN /\ nextCms # cmsState
          /\ cmsState' = nextCms
    /\ UNCHANGED <<grVars, owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, rep, repCount,
                   blockedError, customStatus, durableEvent, latestResp, parentNotified, parentCount, parked, recovered, gh>>

(* tf1: the report activity reaches the store (its own retries are         *)
(* transparent: one report per terminal failure).                          *)
ReportSend ==
    /\ rep = "owed"
    /\ rep' = "sent" /\ repCount' = repCount + 1
    /\ gh' = gh \cup (IF ~terminal THEN {"earlyReport"} ELSE {})
    /\ UNCHANGED <<grVars, owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, exVars>>

(* tf1/ex1: a later turn succeeds after exhaustion: drops an owed report   *)
(* (d3230de4) and clears blockedError + CMS error while keeping the        *)
(* durable session.error event.                                            *)
LaterSuccess ==
    /\ AllowLaterSuccess /\ terminal /\ turn = "none"
    /\ (rep = "owed" \/ (ExhaustMode = "fix" /\ ~recovered))
    /\ rep' = IF rep = "owed" THEN "dropped" ELSE rep
    /\ recovered' = TRUE
    /\ blockedError' = IF Fault = "stale-blocked-after-success" THEN blockedError ELSE FALSE
    /\ cmsState' = "idle" /\ latestResp' = "completed" /\ parked' = FALSE
    /\ UNCHANGED <<grVars, owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, repCount,
                   customStatus, durableEvent, parentNotified, parentCount, gh>>

TimerFires ==
    /\ timer = "armed" /\ turn = "none" /\ owed = "none"
    /\ timer' = "fired"
    /\ UNCHANGED <<grVars, owed, key, prompt, turn, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount, exVars>>

(* gr1: a gate refuses the turn before its start: no key, no result. Kept, *)
(* it is owed again and the gate's timer is armed for it; a timer that     *)
(* drain had released stays released until a turn runs.                    *)
GateRefuses ==
    /\ Gate # "none" /\ turn # "none" /\ refusals < 2 /\ ~shutdown
    /\ refusals' = refusals + 1 /\ turn' = "none" /\ key' = FALSE
    /\ owed' = IF Gate = "keep" THEN "refused" ELSE owed
    /\ gated' = (Gate = "keep") /\ owedCount' = owedCount + 1
    /\ UNCHANGED <<prompt, timer, failed, cans, shutdown, dispatched, gh, terminal, rep, repCount, exVars>>

(* gr1: the gate's timer, a wake or an arrival ends the refused turn's wait.*)
GateWaitEnds ==
    /\ gated /\ gated' = FALSE
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount, refusals, exVars>>

Done == turn = "none" /\ rep # "owed" /\ (shutdown \/ (owed = "none" /\ ~prompt /\ parked)) /\ UNCHANGED vars

Next == TurnFails \/ FirstSucceeds \/ PromptArrives \/ ContinueAsNew \/ BeginShutdown \/ DrainForRetry
        \/ DispatchRetry \/ DispatchRetry82 \/ DispatchOther \/ FinishTurn \/ TimerFires \/ Done
        \/ RetryExhausted \/ Park \/ StatusRead \/ ReportSend \/ LaterSuccess \/ GateRefuses \/ GateWaitEnds
Spec == Init /\ [][Next]_vars
Fairness == WF_vars(TurnFails \/ FirstSucceeds) /\ WF_vars(DrainForRetry) /\ WF_vars(DispatchRetry) /\ WF_vars(DispatchRetry82)
            /\ WF_vars(DispatchOther) /\ WF_vars(FinishTurn \/ RetryExhausted) /\ WF_vars(Park) /\ WF_vars(TimerFires) /\ WF_vars(ReportSend)
            /\ WF_vars(GateWaitEnds)
LiveSpec == Spec /\ Fairness

-----------------------------------------------------------------------------
TypeOK == /\ owed \in {"none", "fail", "fresh", "refused"} /\ gated \in BOOLEAN /\ refusals \in 0..2
          /\ turn \in {"none", "first", "retry", "other"}
          /\ timer \in {"none", "armed", "released", "pollAfter", "fired", "lost"}
          /\ {key, prompt, failed, shutdown, terminal, blockedError, durableEvent, parentNotified, parked, recovered} \subseteq BOOLEAN
          /\ cans \in 0..1
          /\ rep \in {"none", "owed", "sent", "dropped"} /\ repCount \in 0..2
          /\ customStatus \in {"running", "error", "idle"} /\ cmsState \in {"running", "error", "idle"}
          /\ latestResp \in {"none", "error", "completed"} /\ parentCount \in 0..2
(* The owed retry runs before any other turn (outside a graceful shutdown). *)
Inv_RetryFirst == "otherFirst" \notin gh
(* Only the retry's own dispatch reuses the thrown attempt's key.          *)
Inv_KeyOnlyForRetry == "keyMisused" \notin gh
(* A lossy hand-off's retry is fresh: it carries no key and adopts nothing. *)
Inv_FreshNoKey == "freshKey" \notin gh
(* An owed retry is never lost: it is still owed or was dispatched.        *)
Inv_RetryNotLost == owedCount = dispatched + (IF owed = "none" THEN 0 ELSE 1)
(* An agent wait is kept for the retry, never lost.                        *)
Inv_AgentWaitKept == timer # "lost"

(* tf1: a report is owed only after a terminal failure, is never lost      *)
(* (across continue-as-new too), and is sent once; a terminal failure is   *)
(* reported.                                                               *)
Inv_NoReportBeforeTerminal == "earlyReport" \notin gh
Inv_ReportNotLost == (terminal /\ Report = "fix") => rep # "none"
Inv_ReportOnce == repCount <= 1
Prop_TerminalReported == terminal ~> (rep = "sent")
(* With a later success: the report is sent or dropped by that success.    *)
Prop_TerminalSettled == terminal ~> (rep \in {"sent", "dropped"})
Prop_RetryDispatched == (owed # "none") ~> (owed = "none" /\ dispatched = owedCount)
Prop_WaitResumes == (timer = "released") ~> (timer \in {"armed", "fired"})

(* ex1 (1.0.88, #466/#402): exhaustion keeps error status and CMS row      *)
(* intact across park and status reads, records durable session.error and  *)
(* latestResponse, notifies parent once, and clears blockedError on a      *)
(* later success while retaining the durable session.error event.          *)
Inv_ExhaustedKeepsError ==
    (terminal /\ parked /\ ~recovered)
        => (blockedError /\ customStatus = "error" /\ cmsState = "error" /\ durableEvent /\ latestResp = "error")
Inv_ExhaustedNotifiesParent == (terminal /\ HasParent) => (parentNotified /\ parentCount <= 1)
Inv_NoParentFailBeforeTerminal == "earlyParentFail" \notin gh /\ (~terminal => parentCount = 0)
Inv_RecoveredClearsBlocked ==
    (recovered /\ parked)
        => (~blockedError /\ customStatus = "idle" /\ cmsState = "idle" /\ durableEvent)
Prop_ExhaustedPersisted ==
    (terminal /\ ~recovered) ~> ((parked /\ customStatus = "error" /\ cmsState = "error" /\ durableEvent) \/ recovered)

W_NoRetry == dispatched = 0
(* gr1: a refused retry, with another prompt behind it, across a continue-as-new. *)
W_NoGatedCan == ~(gated /\ prompt /\ cans = 1 /\ failed /\ refusals = 2)
W_NoPollAfter == timer # "pollAfter"
W_NoTerminalReport == rep # "sent"
W_NoDroppedReport == rep # "dropped"
W_NoExhaustedPark == ~(terminal /\ parked /\ ~recovered /\ customStatus = "error" /\ cmsState = "error" /\ durableEvent /\ latestResp = "error")
W_NoRecoveredAfterExhaust == ~(terminal /\ recovered /\ parked /\ customStatus = "idle" /\ cmsState = "idle" /\ durableEvent)
=============================================================================
