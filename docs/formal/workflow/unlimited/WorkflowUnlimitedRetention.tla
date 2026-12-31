------------------- MODULE WorkflowUnlimitedRetention -------------------
(* A serial prefix with productive and idle execution boundaries. IDs rank
   the full (entered_at, node_execution_id) key, not a mutable offset. A pin
   represents an independent reference to a visit. Pruning reads outside
   the lock, deletes only terminal helpers, then locks session and run.
   Not modelled: SQL pin discovery, payloads, clock time, physical row sizes,
   version selection, or unbounded progress of a permanently failing store. *)
EXTENDS Naturals, FiniteSets
CONSTANTS Unlimited, Fault, Witness, Mode
VARIABLE s

Cap == 2
MaxSteps == 5
Ids == 1..MaxSteps
Initial ==
        [run |-> "running", pc |-> "loop", steps |-> 0, admissions |-> 0,
         settled |-> FALSE, atEnd |-> 0, old |-> 0,
         rows |-> {}, links |-> {}, pending |-> {}, helpers |-> {}, live |-> {},
         pinned |-> {}, candidates |-> {}, cleared |-> {}, pruned |-> 0,
         before |-> MaxSteps+1, badRead |-> FALSE, rerun |-> "none", trail |-> 0]
Init == s = [Initial EXCEPT !.run = "new"]
PreparePlan ==
    /\ s.run = "new"
    /\ s' = [s EXCEPT !.run = IF Mode = "unsupported" /\ Unlimited /\ Fault # "allow-unsupported"
                              THEN "refused" ELSE "running", !.pc = "plan"]
Uncapped == Unlimited /\ (Mode = "live" \/ Fault = "uncapped-test")
PlanLimit == IF Uncapped /\ Fault # "finite-limit" THEN MaxSteps+1 ELSE Cap
Mark(i,ok) == IF Witness /\ s.trail = i /\ ok THEN i+1 ELSE s.trail

(* The two latest roots stand for the retained window. The open cursor
   also needs its predecessor until the result is collected. References
   use logical visit IDs, not just the rows that survive deletion. *)
Window == {i \in 1..s.steps : i+2 > s.steps}
Tip == IF s.pending = {} THEN {} ELSE {s.steps-1} \ {0}
Protected == Window \cup Tip \cup s.pending \cup s.pinned
Eligible == s.rows \ (IF Fault = "drop-tip" /\ s.pending # {} THEN {s.steps} \cup s.pinned
                       ELSE Window \cup s.pinned)

ControllerAdmit ==
    /\ s.pc = "loop" /\ s.run = "running" /\ s.pending = {} /\ s.steps < MaxSteps
    /\ IF s.steps >= PlanLimit
       THEN s' = [s EXCEPT !.run = "limit_exceeded"]
       ELSE LET n == s.steps+1
            IN s' = [s EXCEPT !.steps = n, !.admissions = @+1,
                       !.rows = @ \cup {n}, !.pending = {n},
                       !.links = IF n = 1 THEN @ ELSE @ \cup {n-1},
                       !.helpers = @ \cup {n}, !.live = @ \cup {n}]

(* A result can commit while idle rollover prunes. Until Collect, the
   controller still carries the cursor and its predecessor. *)
EffectComplete ==
    /\ s.pending # {} /\ ~s.settled
    /\ s' = [s EXCEPT !.settled = TRUE]
Collect ==
    /\ s.pc = "loop" /\ s.settled
    /\ s' = [s EXCEPT !.pending = {}, !.settled = FALSE,
              !.pc = IF s.admissions >= Cap /\ Fault # "skip-can" THEN "boundary" ELSE s.pc]
IdleRollover ==
    /\ s.pc = "loop" /\ s.pending # {} /\ ~s.settled /\ s.admissions > 0
    /\ s' = [s EXCEPT !.pc = "boundary"]
HelperEnds(i) ==
    /\ i \in s.live /\ (i \notin s.pending \/ s.settled)
    /\ s' = [s EXCEPT !.live = @ \ {i}]

(* A late notice or a released reference can change eligibility between
   the candidate query and the commit. At most one such pin is needed. *)
ChangePin(i) ==
    /\ i \in s.rows
    /\ s' = [s EXCEPT !.pinned = IF i \in @ THEN {} ELSE {i}]

Plan ==
    /\ s.pc = "plan" /\ s.run # "refused"
    /\ s' = [s EXCEPT !.pc = IF (Uncapped /\ Fault # "no-prune" /\ s.steps > 2) \/ Fault = "prune-finite"
                              THEN "scan" ELSE "loop"]
PruneReadCandidates ==
    /\ s.pc = "scan" /\ s' = [s EXCEPT !.candidates = Eligible, !.pc = "helpers"]

(* Including an already absent helper makes a lost reply retryable. *)
PruneDuroxideHelpers ==
    /\ s.pc = "helpers"
    /\ LET gone == s.candidates \ s.live
       IN s' = [s EXCEPT !.helpers = @ \ gone, !.cleared = gone, !.pc = "trim"]

(* Another sweeper can win before the targeted delete. The caller must
   still establish absence. Execution pruning is a separate RPC. *)
Sweep ==
    /\ s.pc = "helpers" /\ s.candidates \cap s.helpers # {}
    /\ s' = [s EXCEPT !.helpers = @ \ (s.candidates \ s.live)]
PruneExecutions ==
    /\ s.pc = "trim"
    /\ s' = [s EXCEPT !.old = IF @ > 2 /\ Fault # "skip-trim" THEN 2 ELSE @, !.pc = "commit"]

(* The second read can remove candidates, never add unchecked helpers.
   An end that won the lock freezes its history for step-level re-run. *)
PruneCommitCms ==
    /\ s.pc = "commit"
    /\ LET del == CASE s.run \in {"stopped","cancelled"} /\ Fault # "after-stop" -> {}
                    [] Fault = "stale-scan" -> s.cleared
                    [] Fault = "new-batch" -> Eligible \ s.live
                    [] Fault = "live-helper" -> Eligible \cap s.candidates
                    [] OTHER -> Eligible \cap s.cleared
       IN s' = [s EXCEPT !.rows = @ \ del, !.pruned = @ + Cardinality(del),
                 !.links = IF Fault = "keep-link" THEN @ ELSE {i \in @ : i \notin del /\ i+1 \notin del},
                 !.pc = "return", !.trail = Mark(1,del # {})]

(* Lost replies before or after either commit discard local state only. *)
Crash ==
    /\ s.pc \in {"helpers","trim","commit","return"} /\ Uncapped
    /\ s' = [s EXCEPT !.pc = "scan", !.candidates = {}, !.cleared = {},
              !.pruned = IF Fault = "lost-count" /\ s.pc = "return" THEN 0 ELSE @,
              !.trail = IF s.pc \in {"trim","commit"} THEN Mark(0,s.cleared # {})
                        ELSE Mark(2,s.pc = "return")]
PlanReply ==
    /\ s.pc = "return" /\ s' = [s EXCEPT !.pc = "loop", !.candidates = {}, !.cleared = {},
                                !.trail = Mark(3,TRUE)]
ControllerCan ==
    /\ s.pc = "boundary" /\ s' = [s EXCEPT !.pc = "plan", !.admissions = 0, !.old = @+1]

Control ==
    /\ s.run \in {"running","paused"}
    /\ \E op \in {"running","paused","stopped","cancelled"} :
         s' = [s EXCEPT !.run = op, !.atEnd = IF op \in {"stopped","cancelled"} THEN s.pruned ELSE @]

(* A one-item page must return the greatest retained key strictly below
   the caller's cursor, even if that cursor's row is already gone. *)
Top(keys) == IF keys = {} THEN 0 ELSE CHOOSE i \in keys : \A j \in keys : j <= i
ReaderKeysetPage ==
    /\ s.before > 0
    /\ LET page == Top({i \in s.rows : i < s.before \/ (Fault = "inclusive" /\ i = s.before)})
       IN s' = [s EXCEPT !.before = page,
                 !.badRead = (@ \/ page >= s.before \/ \E j \in s.rows : page < j /\ j < s.before),
                 !.trail = Mark(4,page > 0)]

RerunAttempt ==
    /\ s.run \in {"stopped","cancelled"} /\ s.rerun = "none"
    /\ LET refuse == s.pruned > 0 /\ Fault # "copy-gap"
       IN s' = [s EXCEPT !.rerun = IF refuse THEN "refused" ELSE "copied",
                 !.trail = Mark(5,refuse)]

Next ==
    \/ PreparePlan \/ (s.steps < 4 /\ ControllerAdmit) \/ EffectComplete \/ Collect \/ IdleRollover
    \/ Plan \/ PlanReply \/ PruneReadCandidates
    \/ Sweep \/ PruneDuroxideHelpers \/ PruneExecutions \/ PruneCommitCms \/ Crash \/ ControllerCan
    \/ Control \/ ReaderKeysetPage \/ RerunAttempt
    \/ \E i \in Ids : HelperEnds(i) \/ ChangePin(i)
    \/ (s.run \in {"stopped","cancelled","limit_exceeded","refused"} \/ s.steps = 4) /\ UNCHANGED s
Spec == Init /\ [][Next]_s

(* Progress after recovery: one persistent pin and two rolling visits.
   No readers, commands or new references. Helpers terminate by the bulk
   delete. Normalize IDs and counters only after checking exact survivors.
   The five-ID horizon traps excess rows instead of silently dropping them. *)
Steady == [Initial EXCEPT !.steps = 3, !.old = 2, !.rows = {1,2,3}, !.helpers = {1,2,3}, !.links = {2}, !.pinned = {1}]
Rolled == s.pc = "loop" /\ s.admissions = 0 /\ s.steps = MaxSteps
Renumber ==
    /\ Rolled /\ s.old <= 2 /\ s.rows = {1,4,5} /\ s.helpers = {1,4,5} /\ s.links = {4}
    /\ s' = Steady
SteadyStep ==
    \/ ControllerAdmit \/ EffectComplete \/ Collect \/ Plan \/ PlanReply \/ PruneReadCandidates
    \/ (s.live = {} /\ PruneDuroxideHelpers) \/ PruneExecutions \/ PruneCommitCms \/ ControllerCan
    \/ (\E i \in Ids : HelperEnds(i)) \/ Renumber
    \/ (Rolled /\ UNCHANGED s)
LiveSpec == s = Steady /\ [][SteadyStep]_s /\ WF_s(SteadyStep)
Prop_InfiniteProgressBoundedStore ==
    []<>(s.pc = "boundary") /\ []<>(Rolled /\ Cardinality(s.rows) <= 3)

TypeOK ==
    /\ s.run \in {"new","running","paused","stopped","cancelled","limit_exceeded","refused"}
    /\ s.pc \in {"loop","boundary","plan","scan","helpers","trim","commit","return"}
    /\ {s.steps,s.admissions,s.pruned,s.atEnd,s.old} \subseteq 0..MaxSteps /\ s.settled \in BOOLEAN
    /\ {s.rows,s.pending,s.links,s.helpers,s.live,s.pinned,s.candidates,s.cleared} \subseteq SUBSET Ids
    /\ s.before \in 0..(MaxSteps+1) /\ s.badRead \in BOOLEAN /\ s.trail \in 0..6
    /\ s.rerun \in {"none","copied","refused"}
Inv_UnlimitedNeverLimitExceeded == Unlimited /\ Mode = "live" => s.run # "limit_exceeded"
Inv_ValidGraph == Unlimited /\ Mode = "unsupported" => s.run \in {"new","refused"}
Inv_EndFreezesHistory == s.run \in {"stopped","cancelled"} => s.pruned = s.atEnd
Inv_ProtectedNeverPruned == Protected \subseteq s.rows
Inv_NoOrphanHelperAndFkClean ==
    /\ s.live \subseteq s.helpers /\ s.helpers \subseteq s.rows
    /\ \A i \in s.links : {i,i+1} \subseteq s.rows
Inv_ExecutionHistoryBounded == s.admissions <= Cap
Inv_OldExecutionsTrimmed == s.pc \in {"commit","return"} => s.old <= 2
Inv_PrunedRunRefusesStepRerun == s.pruned > 0 => s.rerun # "copied"
Inv_ReaderPageMonotonic == ~s.badRead
Inv_ReplayCount == s.steps = Cardinality(s.rows) + s.pruned
Inv_FiniteUnchanged == (~Unlimited \/ Mode = "test") => s.pruned = 0 /\ s.steps <= Cap /\ s.pc # "scan"
Wit_PendingAcrossRollover == ~(s.steps >= 2 /\ s.pc = "loop" /\ s.admissions = 0 /\ s.settled)
Wit_CrashBetweenPruneAndPlanReply == s.trail # 6
Wit_UnlimitedPassesFiniteCap == s.steps <= Cap
Wit_FiniteLimit == s.run # "limit_exceeded"
=============================================================================
