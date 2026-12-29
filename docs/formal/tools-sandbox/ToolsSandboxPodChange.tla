------------------------- MODULE ToolsSandboxPodChange -------------------------
(* The pod of a Shared sandbox changes while a Worker looks at the commands that a session left in it, at the start of a turn.
   The Worker lists the commands, takes the channel of the session, and asks about each one. Between any two of these steps the
   pod can stop, another session can start the next one, and another Worker can take the channel.
   How a command ends is ToolsSandboxCallEnd. Here it only runs or is over. *)
EXTENDS Naturals, FiniteSets
CONSTANTS
    Without,     (* the rules that are taken away in this case *)
    MaxPods
AllRules == {
    "replaced-has-ended", (* the sandbox has another pod now, or none: the commands of the old one have ended, and nobody is asked *)
    "asks-own-pod",       (* a pod is asked only about its own commands *)
    "looks-at-owner",     (* before it says "replaced", the Worker looks if another one has the channel *)
    "pod-first",          (* it reads the pod first, and then the owner of the channel *)
    "release-first"       (* the next pod starts only after the confirmed release of the last one *)
    }
ASSUME Without \subseteq AllRules /\ MaxPods \in 2..4
Rule(r) == r \notin Without
Calls == {1, 2}    (* two commands of one session, both in pod 1 *)
None == 0
Me == 1            (* the Worker that starts the turn *)
Other == 2         (* another Worker with the same session *)
Sibling == 3       (* another session of the same sandbox *)
VARIABLES
    pod,      (* the row of the sandbox: number of the pod, and running, stopping or stopped *)
    alive,    (* the pods that live *)
    runs,     (* the commands whose process lives *)
    open,     (* the commands whose row says that they run *)
    chan,     (* the row of the channel: its owner and its epoch *)
    heard,    (* the newest epoch that the pod of now knows *)
    took,     (* another Worker took the channel after this one had it, also when a stop took it away again *)
    me,       (* the turn start: its step, its list, the pod and the epoch of its channel, the command it asks about, and what it read *)
    said,     (* what the turn start says about each command *)
    wrong     (* "new-pod": a pod was asked about a command of another one. "missed": "replaced" was said while another Worker had the channel *)
vars == <<pod, alive, runs, open, chan, heard, took, me, said, wrong>>
world == <<pod, alive, runs, open, chan, heard, took>>
Steps == {"list", "pod", "take", "taken", "ask", "fresh", "freshTaken", "look", "look2", "begins", "refused"}
Init ==
    /\ pod = [n |-> 1, row |-> "running"] /\ alive = {1} /\ runs = Calls /\ open = Calls
    /\ \E o \in {Me, Other} : chan = [owner |-> o, epoch |-> 1]
    /\ heard = 1 /\ took = FALSE /\ said = [c \in Calls |-> "none"] /\ wrong = {}
    /\ me = [at |-> "list", list |-> {}, pod |-> 0, epoch |-> 0, call |-> 0, again |-> FALSE, seen |-> 0]
TypeOK ==
    /\ pod.n \in 1..MaxPods /\ pod.row \in {"running", "stopping", "stopped"} /\ alive \subseteq 1..MaxPods
    /\ runs \subseteq Calls /\ open \subseteq Calls /\ chan.owner \in {None, Me, Other} /\ chan.epoch \in Nat /\ heard \in Nat /\ took \in BOOLEAN
    /\ me.at \in Steps /\ me.list \subseteq Calls /\ said \in [Calls -> {"none", "runs", "ended"}] /\ wrong \subseteq {"new-pod", "missed"}

--------------------------------------------------------------------------
(* The world *)
Finish(c) == c \in runs /\ runs' = runs \ {c} /\ UNCHANGED <<pod, alive, open, chan, heard, took, me, said, wrong>>
(* The stop takes the channel from everybody. *)
StopBegins ==
    /\ pod.row = "running" /\ pod' = [pod EXCEPT !.row = "stopping"] /\ chan' = [owner |-> None, epoch |-> chan.epoch + 1]
    /\ UNCHANGED <<alive, runs, open, heard, took, me, said, wrong>>
PodDies ==
    /\ pod.n \in alive /\ alive' = alive \ {pod.n} /\ runs' = IF pod.n = 1 THEN {} ELSE runs
    /\ UNCHANGED <<pod, open, chan, heard, took, me, said, wrong>>
(* The confirmed release closes the rows of the commands of this pod, in one transaction. *)
Released ==
    /\ pod.row = "stopping" /\ pod.n \notin alive
    /\ pod' = [pod EXCEPT !.row = "stopped"] /\ open' = IF pod.n = 1 THEN {} ELSE open
    /\ UNCHANGED <<alive, runs, chan, heard, took, me, said, wrong>>
(* A command of another session starts the next pod, or one of this session on another Worker, or one of this Worker. *)
NextPod(who) ==
    /\ pod.n < MaxPods /\ (pod.row = "stopped" \/ (pod.row = "stopping" /\ ~Rule("release-first")))
    /\ pod' = [n |-> pod.n + 1, row |-> "running"] /\ alive' = alive \cup {pod.n + 1}
    /\ IF who = Sibling THEN heard' = 0 /\ UNCHANGED <<chan, took>>
       ELSE chan' = [owner |-> who, epoch |-> chan.epoch + 1] /\ heard' = chan.epoch + 1 /\ took' = (took \/ who = Other)
    /\ UNCHANGED <<runs, open, me, said, wrong>>
OtherTakes ==
    /\ pod.row = "running" /\ chan.owner # Other /\ chan' = [owner |-> Other, epoch |-> chan.epoch + 1] /\ took' = TRUE
    /\ UNCHANGED <<pod, alive, runs, open, heard, me, said, wrong>>
OtherArrives ==
    /\ chan.owner = Other /\ heard < chan.epoch /\ pod.n \in alive /\ heard' = chan.epoch
    /\ UNCHANGED <<pod, alive, runs, open, chan, took, me, said, wrong>>

--------------------------------------------------------------------------
(* The turn start *)
At(s) == me.at = s
Goto(s) == me' = [me EXCEPT !.at = s]
Says(cs, what) == said' = [c \in Calls |-> IF c \in cs THEN what ELSE said[c]]
Left == {c \in me.list : said[c] = "none"}
Begins == Goto("begins") /\ Says(Left, "runs")
(* It says "ended" also about a command that the old pod called running a moment ago: all of them are of that pod. *)
Replaced == Goto("begins") /\ Says(me.list, "ended")
Refuses == Goto("refused") /\ Says(Left, "runs")
NextCall(what) ==
    /\ Says({me.call}, what)
    /\ LET rest == Left \ {me.call} IN
       me' = IF rest = {} THEN [me EXCEPT !.at = "begins"] ELSE [me EXCEPT !.at = "ask", !.call = CHOOSE c \in rest : TRUE, !.again = FALSE]
Lists ==
    /\ At("list") /\ me' = [me EXCEPT !.at = IF open = {} THEN "begins" ELSE "pod", !.list = open]
    /\ UNCHANGED <<said, wrong, world>>
(* Only a pod that runs is asked. *)
ReadsPod ==
    /\ At("pod") /\ (IF pod.row = "running" /\ pod.n = 1 THEN Goto("take") /\ UNCHANGED said ELSE Begins)
    /\ UNCHANGED <<wrong, world>>
(* It takes the channel from everybody, but it never starts a pod. *)
TakesChannel ==
    /\ At("take")
    /\ IF pod.row # "running" THEN Begins /\ UNCHANGED <<chan, took>>
       ELSE LET e == IF chan.owner = Me THEN chan.epoch ELSE chan.epoch + 1 IN
            /\ chan' = [owner |-> Me, epoch |-> e] /\ took' = FALSE /\ UNCHANGED said
            /\ me' = [me EXCEPT !.at = "taken", !.pod = pod.n, !.epoch = e, !.call = CHOOSE c \in me.list : TRUE]
    /\ UNCHANGED <<pod, alive, runs, open, heard, wrong>>
(* The channel is open in the pod. The second look at the database refuses a pod that was given up, and then an old epoch. *)
ChannelOpens ==
    /\ At("taken") /\ UNCHANGED <<pod, alive, runs, open, chan, took, wrong>>
    /\ \/ pod.n = me.pod /\ heard > me.epoch /\ Refuses /\ UNCHANGED heard
       \/ (pod.row # "running" \/ pod.n # me.pod) /\ Begins /\ UNCHANGED heard
       \/ /\ pod.row = "running" /\ pod.n = me.pod /\ heard <= me.epoch
          /\ IF chan.epoch # me.epoch THEN Refuses ELSE Goto("ask") /\ UNCHANGED said
          /\ heard' = me.epoch
(* A question to the pod of the channel. "unknown" is the answer of a program that started again, or that is gone. *)
Asks ==
    /\ At("ask") /\ me.pod = 1 /\ UNCHANGED <<wrong, world>>
    /\ \/ 1 \in alive /\ pod.n = 1 /\ heard > me.epoch /\ Goto("look") /\ UNCHANGED said
       \/ 1 \in alive /\ ~(pod.n = 1 /\ heard > me.epoch) /\ NextCall(IF me.call \in runs THEN "runs" ELSE "ended")
       \/ 1 \notin alive /\ Begins
       \/ ~me.again /\ Goto("fresh") /\ UNCHANGED said
       \/ NextCall("runs")    (* no answer, or nobody knows *)
AsksNewPod ==
    /\ At("ask") /\ me.pod # 1 /\ UNCHANGED world
    /\ IF ~Rule("asks-own-pod") THEN wrong' = wrong \cup {"new-pod"} /\ NextCall("ended")
       ELSE /\ UNCHANGED wrong
            /\ IF Rule("replaced-has-ended") THEN Replaced ELSE Goto("look") /\ UNCHANGED said
(* A fresh channel, only while this Worker is its owner. It changes nothing in the database. *)
TakesFresh ==
    /\ At("fresh") /\ UNCHANGED <<wrong, world>>
    /\ IF pod.row # "running" THEN NextCall("runs")
       ELSE IF chan.owner # Me \/ chan.epoch < me.epoch THEN Goto("look") /\ UNCHANGED said
       ELSE me' = [me EXCEPT !.at = "freshTaken", !.pod = pod.n, !.epoch = chan.epoch, !.again = TRUE] /\ UNCHANGED said
FreshOpens ==
    /\ At("freshTaken") /\ UNCHANGED <<pod, alive, runs, open, chan, took, wrong>>
    /\ IF (pod.n = me.pod /\ heard > me.epoch) \/ chan.owner = Other THEN Goto("look") /\ UNCHANGED <<said, heard>>
       ELSE Goto("ask") /\ UNCHANGED said /\ heard' = IF pod.n = me.pod THEN me.epoch ELSE heard
(* It heard STALE_EPOCH. Who has the channel, and which pod is there? Two reads, one after the other. *)
Pod == IF pod.row = "stopped" THEN 0 ELSE pod.n
Decide(podSeen, ownerSeen) ==
    IF Rule("replaced-has-ended") /\ podSeen # 1 /\ (ownerSeen # Other \/ ~Rule("looks-at-owner"))
    THEN Replaced /\ wrong' = IF chan.owner = Other THEN wrong \cup {"missed"} ELSE wrong
    ELSE Refuses /\ UNCHANGED wrong
LooksFirst ==
    /\ At("look") /\ me' = [me EXCEPT !.at = "look2", !.seen = IF Rule("pod-first") THEN Pod ELSE chan.owner]
    /\ UNCHANGED <<said, wrong, world>>
LooksAgain ==
    /\ At("look2") /\ (IF Rule("pod-first") THEN Decide(me.seen, chan.owner) ELSE Decide(Pod, me.seen)) /\ UNCHANGED world

World == (\E c \in Calls : Finish(c)) \/ StopBegins \/ PodDies \/ Released \/ OtherTakes \/ OtherArrives
         \/ \E who \in {Me, Other, Sibling} : NextPod(who)
(* The promises are about the moment of the answer, so nothing happens after it. *)
Next == \/ me.at \notin {"begins", "refused"} /\ World
        \/ Lists \/ ReadsPod \/ TakesChannel \/ ChannelOpens \/ Asks \/ AsksNewPod \/ TakesFresh \/ FreshOpens \/ LooksFirst \/ LooksAgain
Spec == Init /\ [][Next]_vars

--------------------------------------------------------------------------
Inv_RefusedOnlyForAnotherWorker == At("refused") => took
Inv_AnotherWorkerIsNotMissed == "missed" \notin wrong
Inv_NewPodIsNotAsked == "new-pod" \notin wrong
Inv_EndedIsOver == \A c \in Calls : said[c] = "ended" => c \notin runs
(* The next pod is there before the Worker has the channel, and its commands count as ended. *)
Wit_PodChangesBeforeChannel == ~(At("begins") /\ me.pod = 2 /\ ~took /\ ~me.again /\ \A c \in Calls : said[c] = "ended")
(* The first question is over, and that command counts as one that runs. Then another session started the next pod, before the question about the second one. *)
Wit_PodChangesBetweenQuestions == ~(At("look2") /\ me.pod = 1 /\ pod.n = 2 /\ pod.row = "running" /\ chan.owner = None /\ \E c \in Calls : said[c] = "runs")
Wit_AnotherWorkerInNewPod == ~(At("refused") /\ pod.n = 2 /\ chan.owner = Other)
=============================================================================
