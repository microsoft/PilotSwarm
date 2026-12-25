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
(* es1 (2026-12-24, 1.0.89 changed in place, issue #594): a session that    *)
(* was told to end (done, cancel, delete) and waits for its children.       *)
(* ShutdownRule = "end" is the fix: no turn starts, a message is dropped    *)
(* and reported, the poll also runs when no timer is armed for it, and the  *)
(* session ends as asked when its children ended or at the deadline.        *)
(* ShutdownRule = "before" is the code before: a message ends the agent     *)
(* wait and leaves the flag ("interrupted"), turns go on, the owed retry is *)
(* skipped, and a second failed turn loses the session. Start = "stale":    *)
(* what 1.0.88 hands over, an interrupted shutdown or a live one whose poll *)
(* timer is gone, each with an owed retry.                                  *)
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
                    \* "omit-parent-notice", "omit-durable-event", "omit-latest-response",
                    \* es1: "turn-in-shutdown", "poll-needs-timer", "drop-unreported", "deadline-fails",
                    \* "stale-kept", "pass-goes-on", "switch-before-poll", "message-before-due-poll",
                    \* "poll-after-deadline", "queued-lost"
    AllowExhaust,   \* tf1/ex1: the retry may fail with its retries spent (a terminal failure)
    Report,         \* tf1: "none" (no report) or "fix" (a terminal failure of a Workflow visit's turn is reported)
    AllowLaterSuccess, \* tf1/ex1: a later turn succeeds after exhaustion
    ExhaustMode,    \* ex1: "legacy" (1.0.87) or "fix" (1.0.88)
    HasParent,      \* ex1: session is a spawned child with parentSessionId
    ShutdownRule,   \* es1: "before" (1.0.88, and 1.0.89 before issue #594) or "end" (the fix)
    OtherMayFail,   \* es1: one other turn may fail too
    Start           \* es1: "fresh", or "stale" (the two states that 1.0.88 hands over)

ASSUME TimerKind \in {"none", "wait", "agent"} /\ AllowHandoff \in BOOLEAN /\ AllowShutdown \in BOOLEAN
ASSUME Mode \in {"1.0.83", "1.0.82"}
ASSUME Fault \in {"none", "other-first", "drop-at-can", "agent-released", "fresh-with-key", "report-early",
                  "drop-report-at-can", "omit-blocked-error", "client-wipes-error",
                  "stale-blocked-after-success", "drop-blocked-at-can", "notify-parent-early",
                  "omit-parent-notice", "omit-durable-event", "omit-latest-response",
                  "turn-in-shutdown", "poll-needs-timer", "drop-unreported", "deadline-fails",
                  "stale-kept", "pass-goes-on", "switch-before-poll", "message-before-due-poll",
                  "poll-after-deadline", "queued-lost"}
ASSUME AllowExhaust \in BOOLEAN /\ Report \in {"none", "fix"} /\ AllowLaterSuccess \in BOOLEAN
ASSUME ExhaustMode \in {"legacy", "fix"} /\ HasParent \in BOOLEAN
ASSUME ShutdownRule \in {"before", "end"} /\ OtherMayFail \in BOOLEAN /\ Start \in {"fresh", "stale"}

VARIABLES
    owed,       \* the owned retry: "none", "fail" (with the thrown key), "fresh" (lossy hand-off)
    key,        \* the thrown attempt's key is in state
    prompt,     \* another prompt is queued
    turn,       \* the running turn: "none", "first", "retry", "other"
    timer,      \* "none", "armed", "released", "pollAfter", "fired", "lost"
    failed,     \* the first turn has failed (once)
    cans,
    shutdown,   \* "none", "pending", "interrupted" (the flag without its agent wait), "ended" (as asked), "failed"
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
    kids,         \* es1: a child still runs
    poll,         \* es1: the shutdown's poll timer: "none" (not armed), "armed", "due"
    late,         \* es1: the shutdown's deadline has passed
    switched,     \* es1: a model switch was taken during the shutdown
    stream,       \* es1: another message is queued, a prompt or a model switch, any number of times
    dropped,      \* es1: a message that came during the shutdown: "none", "reported", "silent"
    otherFailed,  \* es1: another turn has failed (once)
    lost,         \* es1: the session failed: two retries were owed at a continue-as-new
    gh
vars == <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, rep, repCount,
          blockedError, customStatus, cmsState, durableEvent, latestResp, parentNotified, parentCount, parked, recovered,
          kids, poll, late, switched, stream, dropped, otherFailed, lost, gh>>

esVars == <<kids, poll, late, switched, stream, dropped, otherFailed, lost>>
exVars == <<blockedError, customStatus, cmsState, durableEvent, latestResp, parentNotified, parentCount, parked, recovered>>

InitFresh ==
    /\ owed = "none" /\ key = FALSE /\ turn = "first" /\ failed = FALSE /\ owedCount = 0
    /\ timer = IF TimerKind = "none" THEN "none" ELSE "armed"
    /\ shutdown = "none"
InitStale ==
    /\ owed = "fail" /\ key = TRUE /\ turn = "none" /\ failed = TRUE /\ owedCount = 1
    /\ timer = "none"
    /\ shutdown \in {"interrupted", "pending"}

Init ==
    /\ IF Start = "stale" THEN InitStale ELSE InitFresh
    /\ prompt = FALSE /\ cans = 0 /\ dispatched = 0 /\ gh = {}
    /\ terminal = FALSE /\ rep = "none" /\ repCount = 0
    /\ blockedError = FALSE /\ customStatus = "running" /\ cmsState = "running"
    /\ durableEvent = FALSE /\ latestResp = "none"
    /\ parentNotified = FALSE /\ parentCount = 0 /\ parked = FALSE /\ recovered = FALSE
    /\ kids = TRUE /\ poll = "none" /\ late = FALSE /\ switched = FALSE /\ stream = FALSE
    /\ dropped = "none" /\ otherFailed = FALSE /\ lost = FALSE

(* es1: the session has not ended, and no turn starts in a shutdown.       *)
Alive == ~lost /\ shutdown \notin {"ended", "failed"}
TurnMayStart == shutdown = "none" \/ ShutdownRule = "before" \/ (Fault = "turn-in-shutdown" /\ shutdown = "pending")
InShutdown == IF shutdown = "pending" THEN {"turnInShutdown"} ELSE {}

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
    /\ UNCHANGED <<prompt, timer, cans, shutdown, dispatched, terminal, repCount,
                   blockedError, cmsState, durableEvent, latestResp, recovered, esVars>>

FirstSucceeds ==
    /\ turn = "first" /\ turn' = "none"
    /\ customStatus' = "running" /\ cmsState' = "idle" /\ latestResp' = "completed"
    /\ blockedError' = FALSE /\ parked' = FALSE
    /\ UNCHANGED <<owed, key, prompt, timer, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount,
                   durableEvent, parentNotified, parentCount, recovered, esVars>>

(* A message is queued. Before the fix it also ends the agent wait of a     *)
(* pending shutdown and leaves the flag.                                   *)
PromptArrives ==
    /\ ~prompt /\ prompt' = TRUE
    /\ ShutdownRule = "end" => shutdown # "pending"
    /\ shutdown' = IF shutdown = "pending" THEN "interrupted" ELSE shutdown
    /\ poll' = IF shutdown = "pending" THEN "none" ELSE poll
    /\ gh' = gh \cup (IF shutdown = "pending" THEN {"interrupted"} ELSE {})
    /\ UNCHANGED <<owed, key, turn, timer, failed, cans, owedCount, dispatched, terminal, rep, repCount, exVars,
                   kids, late, switched, stream, dropped, otherFailed, lost>>

(* Continue-as-new between turns carries the owned retry, owed report,     *)
(* and blockedError (lifecycle.ts 626).                                    *)
ContinueAsNew ==
    /\ turn = "none" /\ cans < 1 /\ (owed # "none" \/ rep = "owed" \/ (ExhaustMode = "fix" /\ blockedError))
    /\ cans' = cans + 1
    /\ owed' = IF Fault = "drop-at-can" THEN "none" ELSE owed
    /\ rep' = IF Fault = "drop-report-at-can" /\ rep = "owed" THEN "none" ELSE rep
    /\ blockedError' = IF Fault = "drop-blocked-at-can" THEN FALSE ELSE blockedError
    /\ parked' = FALSE
    /\ UNCHANGED <<key, prompt, turn, timer, failed, shutdown, owedCount, dispatched, gh, terminal, repCount,
                   customStatus, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered, esVars>>

(* es1: done, cancel or delete is read between two turns. With no live child *)
(* the session ends at once; else the poll replaces the armed timer, and a *)
(* queued message leaves the queue and is reported (dropQueuedMessages).   *)
BeginShutdown ==
    /\ AllowShutdown /\ shutdown = "none" /\ turn = "none"
    /\ shutdown' = IF kids THEN "pending" ELSE "ended"
    /\ poll' = IF kids THEN "armed" ELSE "none"
    /\ LET drops == kids /\ prompt /\ ShutdownRule = "end" /\ Fault \notin {"turn-in-shutdown", "queued-lost"}
       IN prompt' = (prompt /\ ~drops) /\ dropped' = IF drops THEN "reported" ELSE dropped
    /\ UNCHANGED <<owed, key, turn, timer, failed, cans, owedCount, dispatched, gh, terminal, rep, repCount, exVars,
                   kids, late, switched, stream, otherFailed, lost>>

(* es1: drain and the pre-dispatch sweep take a message only while the poll's *)
(* timer still runs; a due or a cleared poll goes first (queue.ts,         *)
(* shutdownPollGoesFirst). Before the fix, and in the two faults, not so.  *)
TakesMessage == /\ shutdown = "pending" /\ turn = "none"
                /\ poll = "armed" \/ ShutdownRule = "before" \/ Fault = "switch-before-poll"
                   \/ (Fault = "message-before-due-poll" /\ poll = "due")

TakenLate == IF late THEN {"takenLate"} ELSE {}

(* es1: a message that comes during the shutdown is dropped, and the        *)
(* sender's report says so (queue.ts, drain and the pre-dispatch sweep).   *)
MessageDropped ==
    /\ ShutdownRule = "end" /\ TakesMessage /\ stream /\ stream' \in BOOLEAN
    /\ dropped' = IF Fault = "drop-unreported" THEN "silent" ELSE "reported"
    /\ gh' = gh \cup TakenLate
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, rep, repCount, exVars,
                   kids, poll, late, switched, otherFailed, lost>>

(* es1, environment: the child ends, or never; the poll's timer fires; the  *)
(* deadline passes, and the poll is never later than that, also when a     *)
(* continue-as-new took long (runtime.ts, restoreActiveTimer). A model switch clears the poll's timer and continues as *)
(* new. The next message can be there already: their number has no bound.  *)
KidsEnd ==
    /\ kids /\ kids' = FALSE
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount, exVars,
                   poll, late, switched, stream, dropped, otherFailed, lost>>
PollFires ==
    /\ shutdown = "pending" /\ poll = "armed" /\ poll' = "due"
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount, exVars,
                   kids, late, switched, stream, dropped, otherFailed, lost>>
DeadlinePasses ==
    /\ shutdown = "pending" /\ ~late /\ late' = TRUE
    /\ poll' = IF poll = "armed" /\ Fault # "poll-after-deadline" THEN "due" ELSE poll
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount, exVars,
                   kids, switched, stream, dropped, otherFailed, lost>>
MessageQueued ==
    /\ shutdown = "pending" /\ ~stream /\ stream' = TRUE
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount, exVars,
                   kids, poll, late, switched, dropped, otherFailed, lost>>
ModelSwitch ==
    /\ TakesMessage /\ stream /\ switched' = TRUE /\ poll' = "none"
    /\ stream' \in BOOLEAN
    /\ gh' = gh \cup TakenLate
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, rep, repCount, exVars,
                   kids, late, dropped, otherFailed, lost>>

(* es1: decide's poll (processTimer, agent-poll). A read of a child's status *)
(* can fail, so a poll can miss that the child ended. Before the fix only  *)
(* the poll's own timer started it.                                        *)
PollRuns == /\ shutdown = "pending" /\ turn = "none"
            /\ poll = "due" \/ (poll = "none" /\ ShutdownRule = "end" /\ Fault # "poll-needs-timer")
            /\ Fault = "switch-before-poll" => ~stream
            /\ (Fault = "message-before-due-poll" /\ poll = "due") => ~stream
ShutdownPoll ==
    /\ PollRuns
    /\ \/ ~kids /\ shutdown' = "ended" /\ poll' = "none"
       \/ ~late /\ shutdown' = shutdown /\ poll' = "armed"
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, owedCount, dispatched, gh, terminal, rep, repCount, exVars,
                   kids, late, switched, stream, dropped, otherFailed, lost>>
ShutdownDeadline ==
    /\ PollRuns /\ late
    /\ shutdown' = IF ShutdownRule = "before" \/ Fault = "deadline-fails" THEN "failed" ELSE "ended"
    /\ poll' = "none"
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, owedCount, dispatched, gh, terminal, rep, repCount, exVars,
                   kids, late, switched, stream, dropped, otherFailed, lost>>

(* es1: the child's last update ends the session inside drain or the sweep. *)
(* Before the fix the pass went on: a model switch behind the update        *)
(* continued as new, and a session that had answered "completed" went on.  *)
LastUpdate ==
    /\ shutdown = "pending" /\ turn = "none" /\ ~kids
    /\ \/ shutdown' = "ended" /\ gh' = gh
       \/ /\ ShutdownRule = "before" \/ Fault = "pass-goes-on"
          /\ shutdown' = "none" /\ gh' = gh \cup {"revived"}
    /\ poll' = "none"
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, owedCount, dispatched, terminal, rep, repCount, exVars,
                   kids, late, switched, stream, dropped, otherFailed, lost>>

(* es1: runLoop forgets a shutdown that 1.0.88 let a message interrupt.    *)
StaleStart ==
    /\ ShutdownRule = "end" /\ shutdown = "interrupted" /\ Fault # "stale-kept"
    /\ shutdown' = "none"
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, owedCount, dispatched, gh, terminal, rep, repCount, exVars, esVars>>

(* es1: another turn fails too. Its retry is owed; with one still owed, the *)
(* continue-as-new is refused and the session is lost (lifecycle.ts,       *)
(* versionedContinueAsNew).                                                *)
OtherFails ==
    /\ OtherMayFail /\ turn = "other" /\ ~otherFailed
    /\ turn' = "none" /\ otherFailed' = TRUE
    /\ IF owed = "none"
       THEN owed' = "fail" /\ key' = TRUE /\ owedCount' = owedCount + 1 /\ lost' = lost
       ELSE lost' = TRUE /\ UNCHANGED <<owed, key, owedCount>>
    /\ customStatus' = "error" /\ parked' = FALSE
    /\ UNCHANGED <<prompt, timer, failed, cans, shutdown, dispatched, gh, terminal, rep, repCount,
                   blockedError, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered,
                   kids, poll, late, switched, stream, dropped>>

(* drain while a retry is owed: an armed wait is released for it; an agent *)
(* wait is kept and its poll queued after the retry.                      *)
DrainForRetry ==
    /\ Mode = "1.0.83" /\ owed # "none" /\ turn = "none" /\ timer = "armed" /\ shutdown = "none"
    /\ timer' = IF TimerKind = "agent" /\ Fault # "agent-released" THEN "pollAfter" ELSE "released"
    /\ UNCHANGED <<owed, key, prompt, turn, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount, exVars, esVars>>

(* decide: the owed retry first (not during a graceful shutdown).         *)
DispatchRetry ==
    /\ Mode = "1.0.83" /\ owed # "none" /\ turn = "none" /\ shutdown = "none"
    /\ turn' = "retry" /\ owed' = "none" /\ dispatched' = dispatched + 1
    /\ customStatus' = "running" /\ parked' = FALSE
    /\ gh' = gh \cup (IF owed = "fresh" /\ key THEN {"freshKey"} ELSE {})
    /\ UNCHANGED <<key, prompt, timer, failed, cans, shutdown, owedCount, terminal, rep, repCount,
                   blockedError, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered, esVars>>

(* 1.0.82: the retry is the pending prompt, taken with any queued prompt;  *)
(* the thrown key stays in state for whichever turn runs next.            *)
DispatchRetry82 ==
    /\ Mode = "1.0.82" /\ owed # "none" /\ turn = "none" /\ shutdown = "none"
    /\ turn' = "retry" /\ owed' = "none" /\ dispatched' = dispatched + 1
    /\ customStatus' = "running" /\ parked' = FALSE
    /\ UNCHANGED <<key, prompt, timer, failed, cans, shutdown, owedCount, gh, terminal, rep, repCount,
                   blockedError, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered, esVars>>

(* Another prompt runs (either arriving after park or pre-queued in FIFO). *)
DispatchOther ==
    /\ prompt /\ turn = "none" /\ TurnMayStart
    /\ (owed = "none" \/ shutdown # "none" \/ Fault = "other-first" \/ Mode = "1.0.82")
    /\ turn' = "other" /\ prompt' = FALSE
    /\ customStatus' = "running" /\ parked' = FALSE
    /\ gh' = gh \cup InShutdown \cup (IF owed # "none" /\ shutdown = "none" /\ Mode = "1.0.83" THEN {"otherFirst"} ELSE {})
                \cup (IF key /\ Mode = "1.0.82" THEN {"keyMisused"} ELSE {})
    /\ UNCHANGED <<owed, key, timer, failed, cans, shutdown, owedCount, dispatched, terminal, rep, repCount,
                   blockedError, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered, esVars>>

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
    /\ UNCHANGED <<owed, prompt, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount,
                   customStatus, durableEvent, parentNotified, parentCount, esVars>>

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
    /\ UNCHANGED <<owed, prompt, failed, cans, shutdown, owedCount, dispatched, repCount, recovered, gh, esVars>>

(* drain parks when no turn or queued prompt is ready (queue.ts            *)
(* 988-998): publishes "error" iff blockedError is set, otherwise "idle".  *)
Park ==
    /\ turn = "none" /\ owed = "none" /\ ~prompt /\ ~parked /\ shutdown # "pending"
    /\ customStatus' = IF blockedError THEN "error" ELSE "idle"
    /\ parked' = TRUE
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, rep, repCount,
                   blockedError, cmsState, durableEvent, latestResp, parentNotified, parentCount, recovered, gh, esVars>>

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
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, rep, repCount,
                   blockedError, customStatus, durableEvent, latestResp, parentNotified, parentCount, parked, recovered, gh, esVars>>

(* tf1: the report activity reaches the store (its own retries are         *)
(* transparent: one report per terminal failure).                          *)
ReportSend ==
    /\ rep = "owed"
    /\ rep' = "sent" /\ repCount' = repCount + 1
    /\ gh' = gh \cup (IF ~terminal THEN {"earlyReport"} ELSE {})
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, exVars, esVars>>

(* tf1/ex1: a later turn succeeds after exhaustion: drops an owed report   *)
(* (d3230de4) and clears blockedError + CMS error while keeping the        *)
(* durable session.error event.                                            *)
LaterSuccess ==
    /\ AllowLaterSuccess /\ terminal /\ turn = "none" /\ TurnMayStart
    /\ (rep = "owed" \/ (ExhaustMode = "fix" /\ ~recovered))
    /\ rep' = IF rep = "owed" THEN "dropped" ELSE rep
    /\ recovered' = TRUE
    /\ blockedError' = IF Fault = "stale-blocked-after-success" THEN blockedError ELSE FALSE
    /\ cmsState' = "idle" /\ latestResp' = "completed" /\ parked' = FALSE
    /\ UNCHANGED <<owed, key, prompt, turn, timer, failed, cans, shutdown, owedCount, dispatched, terminal, repCount,
                   customStatus, durableEvent, parentNotified, parentCount, gh, esVars>>

TimerFires ==
    /\ timer = "armed" /\ turn = "none" /\ owed = "none" /\ TurnMayStart
    /\ timer' = "fired"
    /\ UNCHANGED <<owed, key, prompt, turn, failed, cans, shutdown, owedCount, dispatched, gh, terminal, rep, repCount, exVars, esVars>>

Done == /\ \/ ~Alive
           \/ ShutdownRule = "before" /\ shutdown # "none" /\ turn = "none"
           \/ turn = "none" /\ rep # "owed" /\ owed = "none" /\ ~prompt /\ parked
        /\ UNCHANGED vars

Step == TurnFails \/ FirstSucceeds \/ PromptArrives \/ ContinueAsNew \/ BeginShutdown \/ DrainForRetry
        \/ DispatchRetry \/ DispatchRetry82 \/ DispatchOther \/ FinishTurn \/ TimerFires
        \/ RetryExhausted \/ Park \/ StatusRead \/ ReportSend \/ LaterSuccess
        \/ MessageDropped \/ KidsEnd \/ PollFires \/ DeadlinePasses \/ MessageQueued \/ ModelSwitch \/ ShutdownPoll \/ ShutdownDeadline
        \/ LastUpdate \/ StaleStart \/ OtherFails
Next == (Alive /\ Step) \/ Done
Spec == Init /\ [][Next]_vars
Fairness == WF_vars(Alive /\ (TurnFails \/ FirstSucceeds)) /\ WF_vars(Alive /\ DrainForRetry) /\ WF_vars(Alive /\ DispatchRetry) /\ WF_vars(Alive /\ DispatchRetry82)
            /\ WF_vars(Alive /\ DispatchOther) /\ WF_vars(Alive /\ (FinishTurn \/ RetryExhausted \/ OtherFails)) /\ WF_vars(Alive /\ Park) /\ WF_vars(Alive /\ TimerFires) /\ WF_vars(Alive /\ ReportSend)
            /\ WF_vars(Alive /\ PollFires) /\ WF_vars(Alive /\ DeadlinePasses) /\ WF_vars(Alive /\ ShutdownPoll) /\ WF_vars(Alive /\ ShutdownDeadline) /\ WF_vars(Alive /\ StaleStart) /\ WF_vars(Alive /\ (ModelSwitch \/ MessageDropped))
LiveSpec == Spec /\ Fairness

-----------------------------------------------------------------------------
TypeOK == /\ owed \in {"none", "fail", "fresh"} /\ turn \in {"none", "first", "retry", "other"}
          /\ timer \in {"none", "armed", "released", "pollAfter", "fired", "lost"}
          /\ shutdown \in {"none", "pending", "interrupted", "ended", "failed"} /\ poll \in {"none", "armed", "due"}
          /\ {kids, late, switched, stream, otherFailed, lost} \subseteq BOOLEAN /\ dropped \in {"none", "reported", "silent"}
          /\ {key, prompt, failed, terminal, blockedError, durableEvent, parentNotified, parked, recovered} \subseteq BOOLEAN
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

(* es1: promises to the person who ends a session, or goes on using it.    *)
(* A failed turn never costs the session its life.                         *)
Inv_NeverLost == ~lost
(* The issue's sequence: the same loss after a message came in the wait.   *)
Inv_InterruptedKeepsSession == ~(lost /\ "interrupted" \in gh)
(* A session that was told to end starts no turn.                          *)
Inv_NoTurnInShutdown == "turnInShutdown" \notin gh
(* It ends as asked, never as failed.                                      *)
Inv_EndsAsAsked == shutdown # "failed"
(* A session that said it has ended does not go on.                        *)
Inv_EndedStays == "revived" \notin gh
(* After the deadline it takes no more message.                            *)
Inv_NothingTakenLate == "takenLate" \notin gh
(* A sender always learns that a message was not delivered.                *)
Inv_DropReported == dropped # "silent"
(* No message is left in the queue of a session that waits to end.         *)
Inv_NoneLeftQueued == ~(shutdown = "pending" /\ prompt)
(* A session that took the command ends; one that did not sends its retry. *)
Prop_ShutdownEnds == (shutdown = "pending") ~> (shutdown = "ended")
Prop_RetryOrEnd == (owed # "none") ~> (owed = "none" \/ shutdown = "ended")

W_NoEndWithRetry == ~(shutdown = "ended" /\ late /\ kids /\ switched /\ owed # "none" /\ dropped = "reported")
W_NoStaleRetrySent == ~(shutdown = "none" /\ dispatched = 1 /\ turn = "none" /\ owed = "none" /\ parked)
W_NoLiveStartEnds == ~(shutdown = "ended" /\ dispatched = 0 /\ ~switched)
W_NoRetry == dispatched = 0
W_NoPollAfter == timer # "pollAfter"
W_NoTerminalReport == rep # "sent"
W_NoDroppedReport == rep # "dropped"
W_NoExhaustedPark == ~(terminal /\ parked /\ ~recovered /\ customStatus = "error" /\ cmsState = "error" /\ durableEvent /\ latestResp = "error")
W_NoRecoveredAfterExhaust == ~(terminal /\ recovered /\ parked /\ customStatus = "idle" /\ cmsState = "idle" /\ durableEvent)
=============================================================================
