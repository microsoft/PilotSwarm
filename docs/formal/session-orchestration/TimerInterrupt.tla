--------------------------- MODULE TimerInterrupt ---------------------------
EXTENDS Naturals
(*
 * Models an armed wait or cron timer interrupted by an incoming stimulus
 * (user prompt, child update digest, child workflow end notice, non-ended
 * workflow message, or model switch) and settled in schedulePostTurnContinuation
 * after the interrupting turn finishes (queue.ts Handle, turn.ts FinishReply).
 *
 * 2026-12-13 (audit of the batch 3 pull request, finding 5): `activeChildren`
 * is the truth. The parent decides on its own list of children, as the
 * post-turn listing left it (agents.ts refreshTrackedSubAgents). The two
 * differ for one kind of child, `reworkedChild`: it exhausted its retries,
 * so the parent remembers it as failed, and then it got a prompt and works
 * again. DropMode "stale_failed_child" is 1.0.88 before the fix: the list
 * keeps "failed" for that child, so the parent does not see it. With the fix
 * the listing replaces the remembered "failed", and the list is the truth.
 *
 * Not modelled: turns returning a new wait/cron/cron_at (those replace the
 * interrupted wait before schedulePostTurnContinuation), multi-interrupt
 * sequences, sub-100 ms rounding, a listing that is older than the child's
 * state, and a child in a retry backoff (its status reads "error", as for a
 * child that is parked in error).
 *)
CONSTANTS Kind, Rule, MaxDelay, InterruptSources, DropMode
\* One time unit is 100 ms. The armed wait or cron is due at Deadline (3 s).
Deadline == 30
\* JavaScript Math.round(ms / 1000) for ms >= 0.
RoundSec(ms) == (ms + 500) \div 1000
Max(a, b) == IF a > b THEN a ELSE b
VARIABLES phase, now, handledAt, savedMs, savedSec, queued, outcome,
          source, interruptKind, turnResult, activeChildren, listingOk,
          pendingChildAction, reworkedChild
vars == <<phase, now, handledAt, savedMs, savedSec, queued, outcome,
          source, interruptKind, turnResult, activeChildren, listingOk,
          pendingChildAction, reworkedChild>>

Init ==
    /\ phase = "armed" /\ now = 0 /\ handledAt = 0
    /\ savedMs = 0 /\ savedSec = 0 /\ queued = FALSE /\ outcome = "pending"
    /\ source = "none" /\ interruptKind = "none"
    /\ turnResult = "none" /\ activeChildren = FALSE
    /\ listingOk = TRUE /\ pendingChildAction = FALSE
    /\ reworkedChild = FALSE

\* Time passes while the timer is armed. It may jump to any earlier moment.
Tick ==
    /\ phase = "armed"
    /\ \E t \in (now + 1)..(Deadline - 1) : now' = t
    /\ UNCHANGED <<phase, handledAt, savedMs, savedSec, queued, outcome,
                   source, interruptKind, turnResult, activeChildren, listingOk,
                   pendingChildAction, reworkedChild>>

\* Nothing interrupts: the timer fires at its deadline and its turn runs.
TimerFires ==
    /\ phase = "armed"
    /\ now' = Deadline /\ phase' = "settled" /\ outcome' = "fired"
    /\ UNCHANGED <<handledAt, savedMs, savedSec, queued,
                   source, interruptKind, turnResult, activeChildren, listingOk,
                   pendingChildAction, reworkedChild>>

\* A stimulus wins the race against the timer before the deadline.
MessageArrives ==
    /\ phase = "armed"
    /\ \E src \in InterruptSources : source' = src
    /\ phase' = "received"
    /\ UNCHANGED <<now, handledAt, savedMs, savedSec, queued, outcome,
                   interruptKind, turnResult, activeChildren, listingOk,
                   pendingChildAction, reworkedChild>>

\* The loop handles the stimulus up to MaxDelay later and saves what is left.
\* Rule "prompt": drain prompt interrupt. Rule "release": releaseTimerForQueuedWork.
\* Rule "atLeastOne": captureModelSwitchInterruptedTimer.
Handle ==
    /\ phase = "received"
    /\ \E d \in 0..MaxDelay :
         LET at == now + d
             ms == IF at < Deadline THEN (Deadline - at) * 100 ELSE 0
             due == ms = 0 \/ (Kind = "wait" /\ RoundSec(ms) = 0)
             ik == CASE source \in {"child_update", "workflow_ended"} -> "child"
                     [] source = "user" -> "user"
                     [] OTHER -> "none"
         IN /\ handledAt' = at
            /\ savedMs' = ms
            /\ savedSec' = IF Rule = "atLeastOne" THEN Max(1, RoundSec(ms))
                           ELSE RoundSec(ms)
            /\ queued' = (Rule = "release" /\ due)
            /\ interruptKind' = ik
    /\ phase' = "replying"
    /\ UNCHANGED <<now, outcome, source, turnResult, activeChildren, listingOk,
                   pendingChildAction, reworkedChild>>

\* What the parent's list of children says after the post-turn listing: is a
\* child still active? `ac` is the truth. `rw`: the active child is a reworked one.
SeenActive(ac, rw) == IF DropMode = "stale_failed_child" THEN ac /\ ~rw ELSE ac

\* After the reply turn, schedulePostTurnContinuation runs. `ac` is SeenActive.
ShouldDropWait(tr, ac, lok, pa) ==
    CASE DropMode = "always_resume" -> FALSE
      [] DropMode \in {"drop_resolved_child", "stale_failed_child"} ->
           tr = "completed" /\ interruptKind = "child" /\ lok /\ ~ac /\ ~pa
      [] DropMode = "fault_drop_user" ->
           tr = "completed" /\ lok /\ ~ac /\ ~pa
      [] DropMode = "fault_drop_active" ->
           tr = "completed" /\ interruptKind = "child" /\ lok /\ ~pa
      [] DropMode = "fault_drop_unverified" ->
           tr = "completed" /\ interruptKind = "child" /\ ~ac /\ ~pa
      [] DropMode = "fault_drop_on_stop" ->
           interruptKind = "child" /\ lok /\ ~ac /\ ~pa
      [] DropMode = "fault_drop_pending_action" ->
           tr = "completed" /\ interruptKind = "child" /\ lok /\ ~ac
      [] OTHER -> FALSE

FinishReply ==
    /\ phase = "replying"
    /\ \E tr \in {"completed", "stopped"},
          ac \in BOOLEAN,
          rw \in BOOLEAN,
          lok \in BOOLEAN,
          pa \in BOOLEAN :
         /\ rw => ac
         /\ turnResult' = tr
         /\ activeChildren' = ac
         /\ reworkedChild' = rw
         /\ listingOk' = lok
         /\ pendingChildAction' = pa
         /\ outcome' = CASE queued -> "queued"
                          [] Kind = "wait" /\ savedSec > 0 /\ ShouldDropWait(tr, SeenActive(ac, rw), lok, pa) -> "dropped"
                          [] Kind = "wait" /\ savedSec > 0 -> "resumed"
                          [] Kind = "cron" /\ savedMs > 0 -> "resumed"
                          [] Kind = "wait" -> "lost"
                          [] OTHER -> "skipped"
    /\ phase' = "settled"
    /\ UNCHANGED <<now, handledAt, savedMs, savedSec, queued, source, interruptKind>>

Next == Tick \/ TimerFires \/ MessageArrives \/ Handle \/ FinishReply

TypeOK ==
    /\ phase \in {"armed", "received", "replying", "settled"}
    /\ now \in 0..Deadline /\ handledAt \in 0..(Deadline + MaxDelay)
    /\ savedMs \in 0..(Deadline * 100) /\ savedSec \in 0..4
    /\ queued \in BOOLEAN
    /\ outcome \in {"pending", "fired", "queued", "resumed", "dropped", "lost", "skipped"}
    /\ source \in {"none", "user", "child_update", "workflow_ended", "workflow_other", "model_switch"}
    /\ interruptKind \in {"none", "user", "child"}
    /\ turnResult \in {"none", "completed", "stopped"}
    /\ activeChildren \in BOOLEAN
    /\ listingOk \in BOOLEAN
    /\ pendingChildAction \in BOOLEAN
    /\ reworkedChild \in BOOLEAN

\* Legacy invariant: an interrupted timer is resumed, or its due fire is queued.
NoLostTimer == phase = "settled" => outcome \in {"fired", "queued", "resumed"}

\* Issue #517 user-promise invariants (1.0.88):
NoDuplicateTurnAfterResolvedChild ==
    (phase = "settled" /\ Kind = "wait" /\ ~queued /\ savedSec > 0
     /\ source \in {"child_update", "workflow_ended"}
     /\ turnResult = "completed" /\ listingOk /\ ~activeChildren /\ ~pendingChildAction)
    => outcome = "dropped"

ActiveChildKeepsWait ==
    (phase = "settled" /\ Kind = "wait" /\ ~queued /\ savedSec > 0 /\ activeChildren)
    => outcome = "resumed"

PendingActionKeepsWait ==
    (phase = "settled" /\ Kind = "wait" /\ ~queued /\ savedSec > 0 /\ pendingChildAction)
    => outcome = "resumed"

FailedListingKeepsWait ==
    (phase = "settled" /\ Kind = "wait" /\ ~queued /\ savedSec > 0 /\ ~listingOk)
    => outcome = "resumed"

UserOrOtherInterruptKeepsWait ==
    (phase = "settled" /\ Kind = "wait" /\ ~queued /\ savedSec > 0
     /\ source \in {"user", "workflow_other", "model_switch"})
    => outcome = "resumed"

StopKeepsWait ==
    (phase = "settled" /\ Kind = "wait" /\ ~queued /\ savedSec > 0 /\ turnResult = "stopped")
    => outcome = "resumed"

\* Non-vacuity witnesses (negated reachability canaries):
Wit_ResolvedChildDrops ==
    ~(phase = "settled" /\ outcome = "dropped" /\ source = "workflow_ended")

Wit_ActiveChildResumes ==
    ~(phase = "settled" /\ outcome = "resumed" /\ source = "workflow_ended" /\ activeChildren)

Wit_UserInterruptResumes ==
    ~(phase = "settled" /\ outcome = "resumed" /\ source = "user" /\ ~activeChildren)

Wit_ReworkedChildResumes ==
    ~(phase = "settled" /\ outcome = "resumed" /\ source = "child_update" /\ reworkedChild)

Spec == Init /\ [][Next]_vars
=============================================================================
