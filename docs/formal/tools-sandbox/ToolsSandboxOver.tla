-------------------------- MODULE ToolsSandboxOver --------------------------
(***************************************************************************)
(* The end of a sandbox: when the provider hears that everything that      *)
(* belongs to it can go, for example its disk (migration 0124, cms.ts,     *)
(* tools-sandbox-cleanup.ts).                                              *)
(*                                                                         *)
(* It runs on top of ToolsSandboxLifecycle: each step there is a step      *)
(* here, and the trigger of the database adds its entry to the same step.  *)
(* A sandbox is over when its delete has begun and its last pod is gone,   *)
(* also while its folders or members still need time, or when its          *)
(* Dedicated session can run no turn any more, because its program has     *)
(* ended. Only the program decides. The row can say completed while a      *)
(* schedule goes on, and a program can end without a word in the row.      *)
(*                                                                         *)
(* Not modelled here: which Worker runs the pass and how it fences a late  *)
(* one, and the sweep (both ToolsSandboxCleanupPass), and the backoff      *)
(* between two tries. The release also waits for a save outside the pod    *)
(* (ToolsSandboxSaveLock, Leave). For a Workflow, "its program has ended"  *)
(* means: its live run has ended, and none of its test runs is active. For *)
(* a draft or a session for tests, which had no live run, it is the        *)
(* program of the session that made it.                                    *)
(***************************************************************************)
EXTENDS ToolsSandboxLifecycle

CONSTANT OverFault

OverFaults == {
    "none",
    "entry-at-stop",             \* The trigger takes a stop for the end
    "entry-at-delete-request",   \* The entry comes with the request, while the pod still runs
    "entry-after-folders",       \* The entry waits until the folders are released too
    "over-while-program-works",  \* Only the row of the session is asked, not its program
    "start-after-over",          \* A start does not look if the sandbox is over
    "second-entry-at-delete",    \* The later delete of the session opens the entry again
    "hidden-end-stays",          \* Only the programs of sessions that say the end are asked
    "word-stops-the-pod",        \* The word "completed" is enough for the pass to take the pod
    "failed-call-is-done"        \* An error of the provider completes the entry
}
ASSUME OverFault \in OverFaults /\ Scenario \in {"dedicated", "shared"}

VARIABLES
    ended,      \* [Lifetimes -> BOOLEAN]: its program has ended
    told,       \* [Lifetimes -> BOOLEAN]: the row says how the session ended
    inTurn,     \* [Lifetimes -> BOOLEAN]: a turn runs
    turnCut,    \* BOOLEAN: the pass took the pod of a turn that runs
    over,       \* [Lifetimes -> BOOLEAN]: tools_sandboxes.over_at
    entry,      \* [Ids -> {"none", "pending", "in_progress", "completed"}]: the row with scope "sandbox"
    disk,       \* [Ids -> {"none", "kept", "deleted"}]: what the provider keeps between two starts
    turnLost    \* BOOLEAN: a turn that could come was refused, because its sandbox was over
rowVars == <<told, inTurn, turnCut>>
overVars == <<ended, told, inTurn, turnCut, over, entry, disk, turnLost>>

Ids == IF Scenario = "dedicated" THEN Lifetimes ELSE Boxes
CompState(i) == IF Scenario = "dedicated" THEN dedCompState[i] ELSE boxState[i]
PodsOf(i) == {a \in Allocs : allocOwnerKind[a] = Scenario /\ allocOwnerId[a] = i}
HasPod(i) == \E a \in PodsOf(i) : provState[a] \in {"creating", "live"}

OverInit ==
    /\ Init
    /\ ended = [l \in Lifetimes |-> FALSE]
    /\ told = [l \in Lifetimes |-> FALSE] /\ inTurn = [l \in Lifetimes |-> FALSE] /\ turnCut = FALSE
    /\ over = [l \in Lifetimes |-> FALSE]
    /\ entry = [i \in Ids |-> "none"]
    /\ disk = [i \in Ids |-> "none"]
    /\ turnLost = FALSE

\* The sandbox has no pod any more: it never had one, or its release is confirmed.
NoPodLeft(i) ==
    LET a == IF Scenario = "dedicated" THEN dedAlloc[i] ELSE boxAlloc[i] IN a = 0 \/ resCleanup[a] = "completed"
IsOver(i) == (CompState(i) \in {"deleting", "deleted"} /\ NoPodLeft(i)) \/ (Scenario = "dedicated" /\ over[i])

\* cms_tools_sandbox_on_over(): in the transaction that ends the sandbox. ON CONFLICT DO NOTHING: one entry for good.
OverTrigger ==
    entry' = [i \in Ids |->
        LET ends == \/ IsOver(i)' /\ (~IsOver(i) \/ (CompState(i)' = "deleted" /\ CompState(i) # "deleted"))
                    \/ OverFault = "entry-at-stop" /\ CompState(i)' = "stopped" /\ CompState(i) = "stopping"
                    \/ OverFault = "entry-at-delete-request" /\ CompState(i)' = "deleting" /\ CompState(i) # "deleting"
        IN IF ends /\ (OverFault = "entry-after-folders" => CompState(i)' = "deleted") /\ (entry[i] = "none" \/ OverFault = "second-entry-at-delete") THEN "pending" ELSE entry[i]]

\* A start makes the disk when it is missing. beginToolsSandboxAcquire refuses a sandbox that is over.
WithTheEnd ==
    /\ LifecycleNext /\ UNCHANGED startVars
    /\ UNCHANGED <<ended, rowVars, over, turnLost>>
    /\ OverFault # "start-after-over" => \A l \in Lifetimes : over[l] => dedEpoch'[l] = dedEpoch[l]
    /\ OverTrigger
    /\ disk' = [i \in Ids |-> IF HasPod(i)' /\ ~HasPod(i) THEN "kept" ELSE disk[i]]

\* The row is free: it says anything at any time. Without a fault no step reads it, so then it stays the same, which gives fewer states.
Words == IF OverFault \in {"over-while-program-works", "hidden-end-stays", "word-stops-the-pod"} THEN BOOLEAN ELSE {FALSE}

\* The end of the session is written directly before the end of the program. That write can fail, a late message can follow it, and
\* a program that fails or is aborted writes nothing. It never goes on: every message to it is refused.
ProgramEnds(l) ==
    /\ Scenario = "dedicated" /\ dedRowState[l] = "live" /\ ~ended[l]
    /\ ended' = [ended EXCEPT ![l] = TRUE] /\ inTurn' = [inTurn EXCEPT ![l] = FALSE]
    /\ \E word \in Words : told' = [told EXCEPT ![l] = word]
    /\ UNCHANGED <<allVars, turnCut, over, entry, disk, turnLost>>

\* A schedule wakes a session that said "completed". The word "running" can get lost.
TurnBegins(l) ==
    /\ Scenario = "dedicated" /\ dedRowState[l] = "live" /\ ~ended[l] /\ ~inTurn[l]
    /\ inTurn' = [inTurn EXCEPT ![l] = TRUE]
    /\ \E lost \in Words : told' = [told EXCEPT ![l] = @ /\ lost]
    /\ UNCHANGED <<allVars, ended, turnCut, over, entry, disk, turnLost>>
TurnEnds(l) ==
    /\ Scenario = "dedicated" /\ inTurn[l]
    /\ inTurn' = [inTurn EXCEPT ![l] = FALSE]
    /\ \E word \in Words : told' = [told EXCEPT ![l] = word]
    /\ UNCHANGED <<allVars, ended, turnCut, over, entry, disk, turnLost>>

\* The stop itself is a step of ToolsSandboxLifecycle (SweepEndedDedicatedSession). Here is only what the pass may take.
PassTakesPod(l) ==
    /\ Scenario = "dedicated" /\ dedRowState[l] = "live" /\ dedCompState[l] \in {"starting", "running"}
    /\ ended[l] \/ (OverFault = "word-stops-the-pod" /\ told[l])
    /\ turnCut' = (turnCut \/ inTurn[l])
    /\ UNCHANGED <<allVars, ended, told, inTurn, over, entry, disk, turnLost>>

\* A pass asks for the program first, and then endToolsSandbox checks the rows again in one statement.
EndSandbox(l) ==
    /\ Scenario = "dedicated" /\ dedRowState[l] = "live" /\ dedBindState[l] = "active"
    /\ dedCompState[l] = "stopped" /\ dedAlloc[l] = 0 /\ ~over[l]
    /\ IF OverFault = "over-while-program-works" THEN told[l] ELSE ended[l] /\ (OverFault = "hidden-end-stays" => told[l])
    /\ over' = [over EXCEPT ![l] = TRUE]
    /\ UNCHANGED <<allVars, ended, rowVars, disk, turnLost>>
    /\ OverTrigger

StartRefused(l) ==
    /\ Scenario = "dedicated" /\ dedRowState[l] = "live" /\ over[l]
    /\ turnLost' = (turnLost \/ ~ended[l])
    /\ UNCHANGED <<allVars, ended, rowVars, over, entry, disk>>

ClaimEnd(i) ==
    /\ entry[i] = "pending"
    /\ entry' = [entry EXCEPT ![i] = "in_progress"]
    /\ UNCHANGED <<allVars, ended, rowVars, over, disk, turnLost>>

\* The provider deletes the disk. The answer can be lost, or the call fails before it did anything. Then the entry waits
\* again, as after a Worker that died. So the provider can hear it more than once.
ReleaseSandbox(i, answer) ==
    /\ entry[i] = "in_progress"
    /\ disk' = [disk EXCEPT ![i] = IF answer = "failed" THEN @ ELSE "deleted"]
    /\ entry' = [entry EXCEPT ![i] = IF answer = "ok" \/ OverFault = "failed-call-is-done" THEN "completed" ELSE "pending"]
    /\ UNCHANGED <<allVars, ended, rowVars, over, turnLost>>

OverNext ==
    \/ WithTheEnd
    \/ \E l \in Lifetimes : ProgramEnds(l) \/ TurnBegins(l) \/ TurnEnds(l) \/ PassTakesPod(l) \/ EndSandbox(l) \/ StartRefused(l)
    \/ \E i \in Ids : ClaimEnd(i) \/ \E answer \in {"ok", "lost", "failed"} : ReleaseSandbox(i, answer)

OverSpec == OverInit /\ [][OverNext]_<<allVars, overVars>>
OverFairness ==
    /\ StopFairness
    /\ \A l \in Lifetimes : WF_<<allVars, overVars>>(EndSandbox(l))
    /\ \A i \in Ids : WF_<<allVars, overVars>>(ClaimEnd(i)) /\ SF_<<allVars, overVars>>(ReleaseSandbox(i, "ok"))
OverLiveSpec == OverSpec /\ OverFairness

-----------------------------------------------------------------------------
OverTypeOK ==
    /\ TypeOK
    /\ {ended, told, inTurn, over} \subseteq [Lifetimes -> BOOLEAN] /\ {turnLost, turnCut} \subseteq BOOLEAN
    /\ entry \in [Ids -> {"none", "pending", "in_progress", "completed"}]
    /\ disk \in [Ids -> {"none", "kept", "deleted"}]

\* Each end writes the entry, and a stop, an idle stop or a restart never does.
Inv_EntryOnlyForTheEnd == \A i \in Ids : entry[i] # "none" <=> IsOver(i)

\* The provider hears it only after the last pod is confirmed gone, and no pod comes after it.
Inv_NoPodAfterTheEnd == \A i \in Ids : entry[i] # "none" => ~HasPod(i)

\* What a stopped sandbox keeps is there at its next start.
Inv_DiskStaysUntilTheEnd == \A i \in Ids : disk[i] = "deleted" => entry[i] # "none"

Inv_NoTurnIsLost == ~turnLost

Inv_NoTurnLosesItsPod == ~turnCut

Inv_DoneMeansDeleted == \A i \in Ids : entry[i] = "completed" => disk[i] = "deleted"

\* The end of the session, and its delete later on, are one end.
Prop_OneEntryForGood == [][\A i \in Ids : entry[i] = "completed" => entry'[i] = "completed"]_<<allVars, overVars>>

\* That the pod of an ended session goes first is Prop_Stop_EndedSessionPodGoes. A person can start it once more in between.
Prop_TheEndComes ==
    /\ \A i \in Ids : IsOver(i) ~> (entry[i] = "completed")
    /\ \A l \in Lifetimes : (Scenario = "dedicated" /\ ended[l] /\ dedCompState[l] = "stopped")
           ~> (entry[l] = "completed" \/ dedCompState[l] # "stopped")

\* A session ends after two starts, its provider hears it, and then the session is deleted.
Wit_EndThenDelete ==
    ~(Scenario = "dedicated" /\ stoppedAllocs = Allocs /\ over[1] /\ entry[1] = "completed" /\ dedCompState[1] = "deleted")
=============================================================================
