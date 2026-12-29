------------------------- MODULE ToolsSandboxStart -------------------------
(* The start of a pod, and the ways in which it does not end well: the
   provider refuses it for good, another attempt takes it over, or the process
   that asked for it dies. The provider keeps a record of each allocation that
   it heard of, also without a pod, until it gets the release.
   Attempts 1 and 2 are two processes that start the same sandbox: two portals
   of one session ("same-channel", so the newer one takes over), or two
   sessions of a Shared sandbox. ToolsSandboxLifecycle has the rest of the
   life of a sandbox, and takes a start that ends well. *)
EXTENDS Naturals
CONSTANTS
    Without,    (* the rules that are taken away in this case *)
    World,      (* what can go wrong *)
    MaxPods
AllRules == {
    "release-refused",      (* a start that is refused for good goes through the normal stop with its release *)
    "late-changes-nothing", (* an attempt that lost the start to a newer one changes nothing *)
    "old-start-stops",      (* a start without a sign of life for an hour is stopped the normal way *)
    "note-needs-run",       (* only the stop of a pod that ran gives the model a note *)
    "wait-for-release",     (* who hears that somebody else gave the pod up waits, and starts the next one *)
    "other-pod-waits",      (* the same when the next pod is there already: the answer is late, the session is still a member *)
    "join-is-no-question",  (* a session that only joins or leaves does not keep an old start *)
    "look-under-lock",      (* the pass looks again when it has the lock: somebody can have asked since it read the row *)
    "second-try-keeps-pod"  (* the tools of the start are read once more for the same pod *)
    }
ASSUME Without \subseteq AllRules /\ World \subseteq {"refuse", "no-room", "same-channel", "crash", "idle", "join", "tools"}
Rule(r) == r \notin Without
Attempts == {1, 2}
Pods == 1..MaxPods
VARIABLES
    row,      (* the database: state of the sandbox, its allocation, and the highest one that it ever had *)
    record,   (* the provider: for each allocation none, kept (no pod), runs, closed *)
    newest,   (* the attempt that has the channel, when both use the same one *)
    try,      (* for each attempt: what it does, for which allocation, and the answer of the provider *)
    queued,   (* the allocations whose release is ordered *)
    asked,    (* somebody asked for the start within the last hour *)
    old,      (* the allocation that the pass read as an old start, before it has the lock *)
    note,     (* the next command tells the model that its sandbox was stopped *)
    ran       (* a pod of this sandbox ran before, so there was something to stop *)
vars == <<row, record, newest, try, queued, note, ran, asked, old>>
time == <<asked, old>>
Rests == [at |-> "rests", pod |-> 0]
Init == /\ row = [state |-> "stopped", pod |-> 0, last |-> 0] /\ record = [p \in Pods |-> "none"] /\ newest = 0
        /\ try = [a \in Attempts |-> Rests] /\ queued = {} /\ note = FALSE /\ ran = FALSE
        /\ asked = FALSE /\ old = 0
TypeOK == /\ row \in [state : {"stopped", "starting", "running", "stopping"}, pod : 0..MaxPods, last : 0..MaxPods]
          /\ record \in [Pods -> {"none", "kept", "runs", "closed"}] /\ newest \in {0} \cup Attempts
          /\ try \in [Attempts -> [at : {"rests", "asks", "again", "ok", "refused", "stale", "lost", "waits", "works", "gave-up", "failed", "dead"}, pod : 0..MaxPods]]
          /\ queued \subseteq Pods /\ {note, ran, asked} \subseteq BOOLEAN /\ old \in 0..MaxPods
Does(a, what) == try' = [try EXCEPT ![a].at = what]
Mine(a) == row.pod = try[a].pod
(* The one way to give up an allocation. *)
Stops(hadPod) == /\ row' = [row EXCEPT !.state = "stopping"] /\ queued' = queued \cup {row.pod}
                     /\ note' = (note \/ hadPod \/ ~Rule("note-needs-run")) /\ UNCHANGED ran
(* The way before: the database forgets it. *)
Forgets == row' = [row EXCEPT !.state = "stopped", !.pod = 0] /\ UNCHANGED <<queued, note, ran>>

Begin(a) ==
    /\ try[a].at \in {"rests", "waits"} /\ row.state # "stopping" /\ (row.state = "stopped" => row.last < MaxPods)
    /\ LET pod == IF row.state = "stopped" THEN row.last + 1 ELSE row.pod
       IN /\ row' = IF row.state = "stopped" THEN [state |-> "starting", pod |-> pod, last |-> pod] ELSE row
          /\ try' = [try EXCEPT ![a] = [at |-> "asks", pod |-> pod]]
    /\ newest' = a /\ asked' = TRUE /\ UNCHANGED <<record, queued, note, ran, old>>
(* The tools of the start are refused, before the provider is asked. The second try asks for the same pod. *)
ToolsRefused(a) ==
    /\ "tools" \in World /\ try[a].at = "asks" /\ Mine(a) /\ row.state = "starting" /\ ~("same-channel" \in World /\ newest # a) /\ Does(a, "again")
    /\ IF Rule("second-try-keeps-pod") THEN asked' = TRUE /\ UNCHANGED <<row, queued, note, ran>> ELSE Stops(FALSE) /\ UNCHANGED asked
    /\ UNCHANGED <<record, newest, old>>
Lost(a) == "same-channel" \in World /\ newest # a
Provider(a) ==
    LET pod == try[a].pod
        says(what, now) == Does(a, what) /\ record' = [record EXCEPT ![pod] = now]
    IN /\ try[a].at \in {"asks", "again"}
       /\ \/ Lost(a) /\ says("stale", record[pod])
          \/ ~Lost(a) /\ record[pod] = "closed" /\ says("lost", "closed")
          \/ ~Lost(a) /\ record[pod] # "closed" /\ says("ok", "runs")
          \/ ~Lost(a) /\ record[pod] \in {"none", "kept"} /\ "refuse" \in World /\ says("refused", "kept")
          (* Shared: the folders or the profile of one session can be refused while the pod already runs for the other one. *)
          \/ ~Lost(a) /\ record[pod] = "runs" /\ row.state = "starting" /\ "refuse" \in World /\ says("refused", "runs")
          \/ ~Lost(a) /\ record[pod] \in {"none", "kept"} /\ "no-room" \in World /\ says("rests", "kept")
       /\ UNCHANGED <<row, newest, queued, note, ran, time>>
Complete(a) ==
    /\ try[a].at = "ok"
    /\ IF Mine(a) /\ row.state \in {"starting", "running"} /\ ~Lost(a)
       THEN row' = [row EXCEPT !.state = "running"] /\ ran' = TRUE /\ Does(a, "works")
       ELSE UNCHANGED <<row, ran>> /\ Does(a, IF Lost(a) THEN "gave-up"
                ELSE IF Rule(IF row.state \in {"starting", "running"} THEN "other-pod-waits" ELSE "wait-for-release") THEN "waits" ELSE "failed")
    /\ UNCHANGED <<record, newest, queued, note, time>>
Refused(a) ==
    /\ try[a].at = "refused" /\ Does(a, "gave-up")
    /\ IF Mine(a) /\ row.state = "starting" THEN (IF Rule("release-refused") THEN Stops(FALSE) ELSE Forgets) ELSE UNCHANGED <<row, queued, note, ran>>
    /\ UNCHANGED <<record, newest, time>>
Stale(a) ==
    /\ try[a].at = "stale" /\ Does(a, "gave-up")
    /\ IF ~Rule("late-changes-nothing") /\ Mine(a) /\ row.state = "starting" THEN Forgets ELSE UNCHANGED <<row, queued, note, ran>>
    /\ UNCHANGED <<record, newest, time>>
HearsLoss(a) == try[a].at = "lost" /\ Does(a, IF Rule("wait-for-release") THEN "waits" ELSE "failed") /\ UNCHANGED <<row, record, newest, queued, note, ran, time>>
Crash(a) == "crash" \in World /\ try[a].at \in {"asks", "again", "ok", "refused"} /\ Does(a, "dead") /\ UNCHANGED <<row, record, newest, queued, note, ran, time>>
Again(a) == try[a].at \in {"works", "gave-up", "failed"} /\ Does(a, "rests") /\ UNCHANGED <<row, record, newest, queued, note, ran, time>>
(* An hour without a question. A living process has its answer long before that. *)
HourPasses ==
    /\ asked /\ row.state = "starting" /\ \A a \in Attempts : ~(Mine(a) /\ try[a].at \in {"asks", "again", "ok", "refused"})
    /\ asked' = FALSE /\ UNCHANGED <<row, record, newest, try, queued, note, ran, old>>
Join == "join" \in World /\ row.state = "starting" /\ asked' = (asked \/ ~Rule("join-is-no-question")) /\ UNCHANGED <<row, record, newest, try, queued, note, ran, old>>
(* The pass reads an old start, and then takes its lock. *)
ReadsOldStart == /\ Rule("old-start-stops") /\ old = 0 /\ row.state = "starting" /\ ~asked /\ old' = row.pod
                 /\ UNCHANGED <<row, record, newest, try, queued, note, ran, asked>>
OldStart ==
    /\ old # 0 /\ old' = 0 /\ UNCHANGED <<record, newest, try, asked>>
    /\ IF row.state = "starting" /\ row.pod = old /\ (asked => ~Rule("look-under-lock")) THEN Stops(FALSE) ELSE UNCHANGED <<row, queued, note, ran>>
IdleStop == "idle" \in World /\ row.state = "running" /\ Stops(TRUE) /\ UNCHANGED <<record, newest, try, time>>
Release(p) ==
    /\ p \in queued /\ queued' = queued \ {p} /\ record' = [record EXCEPT ![p] = "closed"]
    /\ row' = IF row.pod = p /\ row.state = "stopping" THEN [row EXCEPT !.state = "stopped", !.pod = 0] ELSE row
    /\ UNCHANGED <<newest, try, note, ran, time>>
Next == \/ \E a \in Attempts : Begin(a) \/ ToolsRefused(a) \/ Provider(a) \/ Complete(a) \/ Refused(a) \/ Stale(a) \/ HearsLoss(a) \/ Crash(a) \/ Again(a)
        \/ HourPasses \/ Join \/ ReadsOldStart \/ OldStart \/ IdleStop \/ \E p \in Pods : Release(p)
Spec == Init /\ [][Next]_vars
FairSpec == /\ Spec /\ WF_vars(HourPasses) /\ WF_vars(ReadsOldStart) /\ WF_vars(OldStart) /\ WF_vars(IdleStop) /\ \A p \in Pods : WF_vars(Release(p))
            /\ \A a \in Attempts : /\ WF_vars(Provider(a)) /\ WF_vars(Complete(a)) /\ WF_vars(Refused(a)) /\ WF_vars(Stale(a)) /\ WF_vars(HearsLoss(a))
                                   /\ WF_vars(try[a].at = "waits" /\ Begin(a))

Open(p) == record[p] \in {"kept", "runs"}
(* What the provider knows, the database knows too: it is the allocation of now, or its release is ordered. *)
Inv_NothingForgotten == \A p \in Pods : Open(p) => p = row.pod \/ p \in queued
Inv_OnePod == \A p, q \in Pods : record[p] = "runs" /\ record[q] = "runs" => p = q
(* Who has its answer works in the pod that the database knows, until a stop. *)
Inv_WorksInThePodOfNow == \A a \in Attempts : try[a].at = "ok" /\ record[try[a].pod] = "runs" => Mine(a) \/ try[a].pod \in queued
Inv_NoNoteAfterAFailedStart == note => ran
(* Nothing stays with the provider for ever, whoever died. *)
Live_ProviderForgets == \A p \in Pods : Open(p) ~> ~Open(p)
(* Whoever only shared the start of a pod gets no error because of the other one. *)
Inv_OnlyTheRefusedOneFails == \A a \in Attempts : try[a].at # "failed"
(* The pass never ends a start that somebody asked for within the hour. *)
Prop_NoFreshStartIsStopped == [][row.state = "starting" /\ row'.state = "stopping" /\ try' = try => ~asked]_vars
(* A second look at the tools gives up no pod. *)
Prop_SecondTryKeepsThePod == [][\A a \in Attempts : try[a].at = "asks" /\ try'[a].at = "again" => row' = row]_vars
Wit_WaiterGetsNextPod == ~\E a, b \in Attempts : a # b /\ try[a].at = "works" /\ try[a].pod = 2 /\ try[b].at = "gave-up" /\ try[b].pod = 1
Wit_LateAttemptBesideNewOne == ~\E a, b \in Attempts : try[a].at = "stale" /\ try[b].at = "ok" /\ try[a].pod = try[b].pod
=============================================================================
