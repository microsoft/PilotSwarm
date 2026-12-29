--------------------- MODULE ToolsSandboxFolderChange ---------------------
(* The folders of a Dedicated session change while its pod runs. A pod keeps
   its mounts, so the first command of the agent with the new folders stops
   the pod and starts another one. Two commands of one turn can see the
   difference at the same time. The portal of a person sends commands too,
   also late ones with the old folders, but it never stops a pod. The folders
   can also change back.
   An optional folder can go away and come back at any time. The pod goes on
   with what its start mounted, no command is refused for it, and each command
   works with the list of its pod. A Dedicated pod that nothing runs in starts
   again when the folder is back. A Shared pod (RestartForBack = FALSE) waits
   for its next start.
   ToolsSandboxLifecycle has the stop itself, its cleanup and the writer
   leases. Not modelled here: the idle stop, a lost pod, the queue, and a
   turn of a lost Worker that still sends commands (a known limit). *)
EXTENDS Naturals, FiniteSets
CONSTANTS
    CheckTool,     (* a change of folders is refused while a background command runs *)
    CheckBusy,     (* the stop is refused while a command runs *)
    PortalWaits,   (* the portal never stops a pod *)
    CheckAgain,    (* the stop compares again, in its transaction *)
    WaitRelease,   (* the next pod starts after the old one is gone *)
    StopStarting,  (* a pod whose start did not end is stopped too *)
    AllowReturn,   (* the folders can change back to those of the pod while a background command runs *)
    OptionalGoesOn, (* a command goes on in a busy pod without the optional folder that is back *)
    StopOnce,      (* a command stops a pod for the optional folder at most once *)
    UsePodList,    (* a command works with the folders that its pod has, not with those that are here now *)
    RestartForBack, (* TRUE: a Dedicated sandbox; FALSE: a Shared one *)
    Changes, Pods, Faults,
    Flaps          (* how often the optional folder goes away or comes back *)
ASSUME {CheckTool, CheckBusy, PortalWaits, CheckAgain, WaitRelease, StopStarting, AllowReturn, OptionalGoesOn, StopOnce, UsePodList, RestartForBack} \subseteq BOOLEAN
ASSUME Changes \in 0..3 /\ Pods \in 2..8 /\ Faults \in 0..3 /\ Flaps \in 0..3
VARIABLES
    rev,      (* how often the folders changed *)
    want,     (* the folders of the session now *)
    pod,      (* the row of the sandbox: state, folders and number of its pod *)
    alive,    (* the pods that can exist in the cluster *)
    job,      (* the pod with a background command of the agent; 0: none *)
    caller,
    faults,   (* how often a Worker was lost, a pod did not start, or a background command started after the check *)
    failed,   (* a new pod did not start *)
    here,     (* the optional folder can be reached now *)
    flaps,
    refused   (* a command was refused only because of the optional folder *)
folderVars == <<here, flaps>>
vars == <<rev, want, pod, alive, job, caller, faults, failed, here, flaps, refused>>

Turn == {"agent", "second"}   (* two commands of one turn *)
Callers == Turn \cup {"person"}
Folders == {"old", "new"}
Idle == [step |-> "idle", folders |-> "old", pod |-> 0, opt |-> TRUE, stopped |-> FALSE]
Init ==
    /\ rev = 0 /\ want = "old" /\ faults = 0 /\ job = 0 /\ failed = FALSE
    /\ here = TRUE /\ flaps = 0 /\ refused = FALSE
    /\ pod \in [state : {"running"}, folders : {"old"}, id : {1}, opt : IF Flaps = 0 THEN {TRUE} ELSE BOOLEAN] /\ alive = {1}
    /\ caller = [c \in Callers |-> Idle]

Runs == {c \in Callers : caller[c].step = "run"}
HasPod == pod.state \in {"starting", "running"}
TurnEnded == \A c \in Turn : caller[c].step = "idle"
Fault == faults < Faults /\ faults' = faults + 1

(* The agent changes the folders at the end of its turn. A person does it between two turns. *)
ChangeTo(f) ==
    /\ rev < Changes /\ TurnEnded /\ f # want
    /\ \/ (CheckTool => job = 0) /\ UNCHANGED faults
       \/ AllowReturn /\ pod.state = "running" /\ f = pod.folders /\ UNCHANGED faults
       \/ job # 0 /\ Fault   (* the command started after the check of a person's change *)
    /\ rev' = rev + 1 /\ want' = f
    /\ UNCHANGED <<pod, alive, job, caller, failed, folderVars, refused>>

Flap ==
    /\ flaps < Flaps /\ flaps' = flaps + 1 /\ here' = ~here
    /\ UNCHANGED <<rev, want, pod, alive, job, caller, faults, failed, refused>>

Begin(c) ==
    /\ caller[c].step = "idle"
    /\ caller' = [caller EXCEPT ![c] = [step |-> "compare", folders |-> want, pod |-> 0, opt |-> here, stopped |-> FALSE]]
    /\ UNCHANGED <<rev, want, pod, alive, job, faults, failed, folderVars, refused>>

(* The answer is an error, and the next command begins again. A Worker that restarts looks the same. *)
Refuse(c) == caller' = [caller EXCEPT ![c] = Idle]
Crash(c) ==
    /\ caller[c].step \in {"compare", "stop"} /\ Refuse(c) /\ Fault
    /\ UNCHANGED <<rev, want, pod, alive, job, failed, folderVars, refused>>

(* Only the optional folder differs: the pod has it, or it is here now. Two reasons to stop the pod are left. *)
OnlyOptional(c) == pod.folders = caller[c].folders /\ pod.opt # caller[c].opt
StopsForOptional(c) == c # "person" /\ ~(StopOnce /\ caller[c].stopped) /\ (IF pod.opt THEN pod.state = "starting" ELSE RestartForBack)
GoOn(c) ==
    /\ caller' = [caller EXCEPT ![c].step = "run", ![c].pod = pod.id, ![c].opt = IF UsePodList THEN pod.opt ELSE @]
    /\ pod' = [pod EXCEPT !.state = "running"]

(* A start that did not end goes on with the next command that has the same folders. *)
Compare(c) ==
    /\ caller[c].step = "compare" /\ HasPod
    /\ IF pod.folders = caller[c].folders /\ ~(OnlyOptional(c) /\ StopsForOptional(c))
       THEN GoOn(c)
       ELSE /\ IF PortalWaits /\ c = "person" THEN Refuse(c) ELSE caller' = [caller EXCEPT ![c].step = "stop", ![c].pod = pod.id]
            /\ UNCHANGED pod
    /\ UNCHANGED <<rev, want, alive, job, faults, failed, folderVars, refused>>

(* The portal does not wait for a stop, and it does not start a second pod for the same command. *)
GiveUp ==
    /\ caller["person"].step = "compare" /\ Refuse("person")
    /\ pod.state = "stopping" \/ (pod.state = "stopped" /\ caller["person"].pod # 0)
    /\ UNCHANGED <<rev, want, pod, alive, job, faults, failed, folderVars, refused>>

(* One transaction with the lock of the sandbox. *)
Stop(c) ==
    /\ caller[c].step = "stop"
    /\ LET same == HasPod /\ pod.id = caller[c].pod /\ (pod.folders # caller[c].folders \/ (OnlyOptional(c) /\ StopsForOptional(c)))
           busy == CheckBusy /\ (job # 0 \/ Runs # {})
           left == ~StopStarting /\ pod.state = "starting"
       IN IF CheckAgain /\ ~same
          THEN /\ caller' = [caller EXCEPT ![c].step = "compare"] /\ UNCHANGED <<pod, refused>>
          ELSE IF busy /\ OnlyOptional(c) /\ OptionalGoesOn THEN GoOn(c) /\ UNCHANGED refused
          ELSE IF busy \/ left THEN Refuse(c) /\ UNCHANGED pod /\ refused' = (refused \/ OnlyOptional(c))
          ELSE /\ pod' = [pod EXCEPT !.state = "stopping"]
               /\ caller' = [caller EXCEPT ![c].step = "compare", ![c].stopped = Flaps > 0] /\ UNCHANGED refused
    /\ UNCHANGED <<rev, want, alive, job, faults, failed, folderVars>>

(* The cleanup deletes the pod, and then the row is free for the next one. *)
Release ==
    /\ pod.state = "stopping"
    /\ alive' = alive \ {pod.id} /\ pod' = [pod EXCEPT !.state = "stopped"]
    /\ UNCHANGED <<rev, want, job, caller, faults, failed, folderVars, refused>>

(* With an optional folder that comes and goes, nothing limits the number of pods: a number that nobody uses is taken again. *)
FreePods == IF Flaps = 0 THEN {pod.id + 1} \cap 1..Pods
            ELSE {i \in 1..Pods : i \notin alive /\ i # pod.id /\ \A c \in Callers : caller[c].pod # i}
(* The row names the folders of the pod before the pod exists. The portal can start one with the old folders. *)
Start(c) ==
    /\ caller[c].step = "compare" /\ FreePods # {} /\ (c = "person" => caller[c].pod = 0)
    /\ pod.state = "stopped" \/ (~WaitRelease /\ pod.state = "stopping")
    /\ \/ /\ pod' = [state |-> "starting", folders |-> caller[c].folders, id |-> CHOOSE i \in FreePods : TRUE, opt |-> caller[c].opt]
          /\ alive' = alive \cup {pod'.id} /\ UNCHANGED <<faults, failed>>
          /\ caller' = [caller EXCEPT ![c].pod = pod'.id]
       \/ Fault /\ failed' = TRUE /\ Refuse(c) /\ UNCHANGED <<pod, alive>>
    /\ UNCHANGED <<rev, want, job, folderVars, refused>>

Finish(c) ==
    /\ caller[c].step = "run"
    /\ Refuse(c) /\ UNCHANGED <<rev, want, pod, alive, job, faults, failed, folderVars, refused>>
LeaveJob ==
    /\ caller["agent"].step = "run" /\ job = 0
    /\ job' = caller["agent"].pod /\ UNCHANGED <<rev, want, pod, alive, caller, faults, failed, folderVars, refused>>
JobEnds == job # 0 /\ job' = 0 /\ UNCHANGED <<rev, want, pod, alive, caller, faults, failed, folderVars, refused>>

Next ==
    \/ (\E f \in Folders : ChangeTo(f)) \/ Release \/ GiveUp \/ LeaveJob \/ JobEnds \/ Flap
    \/ \E c \in Callers : Begin(c) \/ Crash(c) \/ Compare(c) \/ Stop(c) \/ Start(c) \/ Finish(c)
Spec == Init /\ [][Next]_vars
Fair ==
    /\ WF_vars(Release) /\ WF_vars(GiveUp) /\ WF_vars(JobEnds)
    /\ \A c \in Callers : WF_vars(Compare(c)) /\ WF_vars(Stop(c)) /\ WF_vars(Start(c)) /\ WF_vars(Finish(c))
    /\ WF_vars(Begin("agent"))
LiveSpec == Spec /\ Fair
(* A command that waits is not passed by for ever by the others. *)
FairSpec == LiveSpec /\ \A c \in Callers : SF_vars(Compare(c))

TypeOK ==
    /\ rev \in 0..Changes /\ want \in Folders /\ alive \subseteq 1..Pods /\ job \in 0..Pods /\ faults \in 0..Faults /\ failed \in BOOLEAN
    /\ here \in BOOLEAN /\ flaps \in 0..Flaps /\ refused \in BOOLEAN
    /\ pod \in [state : {"starting", "running", "stopping", "stopped"}, folders : Folders, id : 1..Pods, opt : BOOLEAN]
    /\ caller \in [Callers -> [step : {"idle", "compare", "stop", "run"}, folders : Folders, pod : 0..Pods, opt : BOOLEAN, stopped : BOOLEAN]]
(* A command runs in a pod that exists and has the folders of the command. *)
Inv_RunsInItsFolders == \A c \in Runs : pod.state = "running" /\ pod.id = caller[c].pod /\ pod.folders = caller[c].folders
Inv_OnePod == Cardinality(alive) <= 1
(* A change of folders never ends a command. *)
Inv_JobSurvives == job # 0 => job \in alive /\ pod.id = job /\ pod.state = "running"
(* A background command keeps the agent out of its folders only if it started after the check. *)
Inv_JobIsReachable == job # 0 /\ faults = 0 => pod.folders = want
(* And then the folders can change back, also if the command never ends. *)
Inv_WayBack == job # 0 /\ pod.folders # want /\ faults = Faults /\ rev < Changes /\ TurnEnded => ENABLED ChangeTo(pod.folders)
(* The prompt, the portal and the locks of a command name what its pod has: the optional folder too, also when it is away now. *)
Inv_UsesPodList == \A c \in Runs : caller[c].opt = pod.opt
Inv_OptionalRefusesNothing == ~refused
(* A pod that has the folders of the session is not stopped. *)
Prop_CurrentPodStays == [][HasPod /\ pod'.state = "stopping" => pod.folders # want \/ (Flaps > 0 /\ (~pod.opt \/ pod.state = "starting"))]_vars
(* Shared: only a start that waits for a folder that is away is stopped. *)
Prop_SharedPodStays == [][pod.state = "running" => pod'.state = "running"]_vars
(* Every command of the agent gets an answer, and in the end one runs in the folders of the session. *)
Prop_CommandIsAnswered == caller["agent"].step = "compare" ~> caller["agent"].step \in {"idle", "run"}
Prop_NewFoldersReached == []<>(pod.state = "running" /\ pod.folders = want)
(* An optional folder that is back, and stays, is in the pod in the end, unless something else runs in the pod again and again. *)
Alone == job = 0 /\ \A c \in Callers \ {"agent"} : caller[c].step = "idle"
Prop_OptionalComesBack == <>[](here /\ Alone) => []<>(pod.state = "running" /\ pod.opt)
W_NoBackInNextPod == [](~(pod.id = 2 /\ pod.opt /\ caller["agent"].step = "run"))
W_NoMoveAndBack == [](~(rev = 2 /\ want = "old" /\ pod.id = 3 /\ caller["agent"].step = "run"))
W_NoFailedStart == [](~(failed /\ pod.folders = "new" /\ caller["agent"].step = "run"))
=============================================================================
