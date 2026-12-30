------------------------ MODULE ToolsSandboxScript ------------------------
(* Script steps of one Workflow whose session has a sandbox. Two Workers, one
   pod, one channel. The engine gives a step to a Worker (an execution). The
   execution takes a place in the pod, lets the database allow the attempt,
   sends the start, and then answers the requests of the script.
   A script makes at most one tool call: a command in the pod, a call of a tool
   server in the pod, which all scripts share, or a tool on the Worker.
   The pod can start again: its processes are gone, and nobody knows what a
   running command did. After a timeout or a cancellation, a step may keep its
   result without the proof: the end of the run cleans up.
   Not modelled: a full pod, a lost pod, an end that nobody can ever prove, and
   the run time of a tool that was admitted before its attempt became old. *)
EXTENDS Naturals, FiniteSets
CONSTANTS
    AllowFirst,      (* the start goes out only after the database allowed the attempt *)
    StartNeedsPlace, (* the pod starts a script only in the place that its message names *)
    ProofFirst,      (* a new attempt waits until older scripts of the step are proven gone *)
    BreakIsNoProof,  (* after a broken connection, the own script is ended first *)
    ExpectAttempt,   (* the database allows an attempt only after the one that the execution saw, and only with the channel *)
    AttemptAtDoor,   (* each tool call compares its attempt with the database *)
    AttemptAtResult, (* the result compares its attempt with the database *)
    QueueCleanup,    (* the end of an open call of the tool server waits until no other call of it runs *)
    PassQueues,      (* so does the pass of the clean-up, which ends what was ordered to end *)
    CommandsApart,   (* the end of a command waits for no other call *)
    TakeCurrent,     (* an execution takes the channel only while the attempt that it saw is the newest one *)
    OrderFenced,     (* so does its order to end what older attempts left, which it writes down before *)
    LookAgain,       (* after it took the channel, an execution looks once more for calls of older attempts *)
    NextAlone,       (* the next step begins only when nothing of this one lives in the pod *)
    SilenceAlways,   (* the limit without a question also counts before the start *)
    CleanAtEnd,      (* the end of a run cleans up *)
    NeverTakeBack,   (* a Worker that lost the channel gives the step back *)
    OneLocal,        (* a Worker works on a step only once at the same time *)
    OwnEndOnly,      (* an execution ends its script only with its own epoch *)
    TakeOnce,        (* the first clean-up of an execution takes the channel once *)
    EpochExact,      (* a newer epoch of the same Worker is not the epoch of an old script *)
    ProofAtResult,   (* a script succeeds only when nothing of it is left *)
    LateEndsFirst,   (* an execution that comes after the time of the step ends what older ones left, before the step has a result *)
    FailureEndsToo,  (* so does a script that ended by itself and failed, for example without memory *)
    CutIsUnsure,     (* the end of the process is no outcome for a command that had none *)
    Execs, Steps, MaxAttempts, Faults
Checks == {AllowFirst, StartNeedsPlace, ProofFirst, BreakIsNoProof, ExpectAttempt, AttemptAtDoor, AttemptAtResult,
           QueueCleanup, PassQueues, CommandsApart, TakeCurrent, OrderFenced, LookAgain, NextAlone, SilenceAlways, CleanAtEnd, NeverTakeBack, OneLocal, OwnEndOnly,
           TakeOnce, EpochExact, ProofAtResult, LateEndsFirst, FailureEndsToo, CutIsUnsure}
ASSUME Checks \subseteq BOOLEAN
W == 1..2
E == 1..Execs
S == 1..Steps
VARIABLES
    alive, sess,   (* the Worker that holds the engine's session lease; 0: nobody. It decides the place only *)
    item,          (* the execution that holds the lease of the step; 0: nobody *)
    chan,          (* the Worker that has the channel of the pod *)
    valid,         (* the execution has the current epoch *)
    exec, inst, call,
    unseen,        (* steps with a script in the pod that its Worker forgot *)
    starts,        (* start messages that can still arrive: execution and attempt *)
    attempt, step, run,
    clean,         (* the Worker that cleans up after the run; 0: nobody, 3: done *)
    faults, harmed, oldTool, oldResult, guessed
vars == <<alive, sess, item, chan, valid, exec, inst, call, unseen, starts, attempt, step, run, clean, faults, harmed, oldTool, oldResult, guessed>>
db == <<attempt, step, run>>
flags == <<harmed, oldTool, oldResult, unseen, guessed>>
engine == <<alive, sess, item, faults>>

Live == {"reserved", "running", "dying"}
Working == {"open", "old", "held", "place", "look", "allow", "loop", "end"}
Init ==
    /\ alive = [w \in W |-> TRUE] /\ sess = 0 /\ item = [s \in S |-> 0] /\ chan = 0
    /\ valid = [e \in E |-> FALSE]
    /\ exec = [e \in E |-> [w |-> 0, s |-> 0, pc |-> "free", att |-> 0, own |-> "none"]]
    /\ inst = [e \in E |-> [st |-> "none", att |-> 0, allowed |-> FALSE]]
    /\ call = [e \in E |-> [st |-> "none", kind |-> "pod"]]
    /\ starts = {} /\ attempt = [s \in S |-> 0] /\ step = [s \in S |-> "pending"] /\ run = "active"
    /\ clean = 0 /\ faults = 0 /\ harmed = FALSE /\ oldTool = FALSE /\ oldResult = FALSE /\ unseen = {} /\ guessed = FALSE

Pc(e, pc) == [exec EXCEPT ![e].pc = pc]
Dying(set) == [f \in E |-> IF f \in set /\ inst[f].st \in {"reserved", "running"} THEN [inst[f] EXCEPT !.st = "dying"] ELSE inst[f]]
Takes(w, mine) ==   (* a new epoch: the pod ends all scripts of the old one *)
    IF chan = w THEN /\ valid' = [f \in E |-> valid[f] \/ f \in mine] /\ UNCHANGED <<chan, inst>>
    ELSE /\ chan' = w /\ valid' = [f \in E |-> f \in mine] /\ inst' = Dying(E)

---------------------------------------------------------------------------
(* The engine *)
Deliver(w, s) ==
    /\ run = "active" /\ step[s] = "pending" /\ item[s] = 0 /\ alive[w] /\ sess \in {0, w}
    /\ OneLocal => ~\E f \in E : exec[f].w = w /\ exec[f].s = s /\ exec[f].pc \in Working
    /\ exec[1].pc = "free" => w = 1 /\ s = 1   (* the first names of a Worker and a step mean nothing *)
    /\ \E e \in E :
        /\ exec[e].pc = "free" /\ \A f \in 1..(e - 1) : exec[f].pc # "free"
        /\ exec' = [exec EXCEPT ![e] = [@ EXCEPT !.w = w, !.s = s, !.pc = "open", !.att = attempt[s]]]
        /\ item' = [item EXCEPT ![s] = e]
    /\ sess' = w
    /\ UNCHANGED <<alive, chan, valid, inst, call, starts, db, clean, faults, flags>>
Fault == faults < Faults /\ faults' = faults + 1
LoseSession == /\ Fault /\ sess # 0 /\ sess' = 0
               /\ UNCHANGED <<alive, item, chan, valid, exec, inst, call, starts, db, clean, flags>>
LoseStep(s) == /\ Fault /\ item[s] # 0 /\ item' = [item EXCEPT ![s] = 0]
               /\ UNCHANGED <<alive, sess, chan, valid, exec, inst, call, starts, db, clean, flags>>
Die(w) ==
    /\ Fault /\ alive[w] /\ (\E v \in W \ {w} : alive[v]) /\ exec[1].pc # "free"
    /\ alive' = [alive EXCEPT ![w] = FALSE]
    /\ sess' = IF sess = w THEN 0 ELSE sess
    /\ item' = [s \in S |-> IF item[s] # 0 /\ exec[item[s]].w = w THEN 0 ELSE item[s]]
    /\ exec' = [e \in E |-> IF exec[e].w = w /\ exec[e].pc \in Working THEN [exec[e] EXCEPT !.pc = "dead"] ELSE exec[e]]
    /\ call' = [e \in E |-> IF exec[e].w = w /\ (call[e].st = "queued" \/ (call[e].st = "running" /\ call[e].kind = "worker"))
                            THEN [call[e] EXCEPT !.st = "over"] ELSE call[e]]
    /\ clean' = IF clean = w THEN 0 ELSE clean
    /\ UNCHANGED <<chan, valid, inst, starts, db, flags>>

(* The database *)
CancelRun ==
    /\ run = "active" /\ run' = "over"
    /\ step' = [s \in S |-> IF step[s] = "pending" THEN "cancelled" ELSE step[s]]
    /\ UNCHANGED <<engine, chan, valid, exec, inst, call, starts, attempt, clean, flags>>
EndRun ==
    /\ run = "active" /\ (\A s \in S : step[s] # "pending") /\ run' = "over"
    /\ UNCHANGED <<engine, chan, valid, exec, inst, call, starts, attempt, step, clean, flags>>

---------------------------------------------------------------------------
(* One execution on its Worker *)
Release(e) == item' = [s \in S |-> IF item[s] = e THEN 0 ELSE item[s]]
SameStep(e) == {f \in E : exec[f].s = exec[e].s}
Older(e) == IF ProofFirst THEN SameStep(e) ELSE {e}
Leftover(f) == call[f].kind # "worker" /\ call[f].st \in {"running", "background", "cut"}
Lives(f) == inst[f].st \in Live \/ Leftover(f)
Newest(e) == step[exec[e].s] = "pending" /\ attempt[exec[e].s] = exec[e].att
MayTake(e) == TakeCurrent => Newest(e)
Steals(e) == chan # exec[e].w /\ step[exec[e].s] = "pending" /\ attempt[exec[e].s] # exec[e].att /\ \E f \in SameStep(e) : inst[f].st = "running" /\ valid[f]
Open(e) ==   (* only what an older execution left needs the channel now *)
    /\ exec[e].pc = "open" /\ (\E f \in Older(e) : Lives(f)) /\ MayTake(e)
    /\ Takes(exec[e].w, {e}) /\ exec' = Pc(e, "old") /\ harmed' = (harmed \/ Steals(e))
    /\ UNCHANGED <<engine, call, starts, db, clean, oldTool, oldResult, unseen, guessed>>
NothingOld(e) ==
    /\ exec[e].pc = "open" /\ (\A f \in Older(e) : ~Lives(f)) /\ MayTake(e) /\ attempt[exec[e].s] < MaxAttempts /\ step[exec[e].s] = "pending"
    /\ exec' = [exec EXCEPT ![e] = [@ EXCEPT !.pc = "place", !.att = attempt[exec[e].s], !.own = "none"]]
    /\ UNCHANGED <<engine, chan, valid, inst, call, starts, db, clean, flags>>
TooLate(e) ==   (* the step is decided, or it has a newer attempt: this execution takes nothing *)
    /\ exec[e].pc \in {"open", "place"} /\ (~MayTake(e) \/ step[exec[e].s] # "pending") /\ exec' = Pc(e, "back") /\ Release(e)
    /\ UNCHANGED <<alive, sess, faults, chan, valid, inst, call, starts, db, clean, flags>>
OrderLate(e) ==   (* the fault: a late execution orders the end of the newer attempt too, and the clean-up ends it *)
    /\ ~OrderFenced /\ exec[e].pc = "open" /\ ~Newest(e)
    /\ LET newer == {f \in SameStep(e) : inst[f].st = "running" /\ valid[f]} IN newer # {} /\ inst' = Dying(newer)
    /\ harmed' = TRUE
    /\ UNCHANGED <<engine, chan, valid, exec, call, starts, db, clean, oldTool, oldResult, unseen, guessed>>
NoMore(e) ==
    /\ exec[e].pc = "open" /\ (\A f \in Older(e) : ~Lives(f)) /\ Newest(e) /\ attempt[exec[e].s] >= MaxAttempts
    /\ exec' = Pc(e, "done") /\ step' = [step EXCEPT ![exec[e].s] = "given up"]
    /\ UNCHANGED <<engine, chan, valid, inst, call, starts, attempt, run, clean, flags>>
Stale(e) ==   (* the pod answered: old epoch *)
    /\ exec[e].pc \in {"old", "held", "look", "allow", "loop", "end"} /\ ~valid[e] /\ call[e].st # "running"
    /\ IF NeverTakeBack THEN exec' = Pc(e, "back") /\ Release(e) ELSE exec' = [exec EXCEPT ![e] = [@ EXCEPT !.pc = "open", !.att = attempt[exec[e].s]]] /\ UNCHANGED item
    /\ call' = [call EXCEPT ![e].st = IF @ = "queued" THEN "over" ELSE @]
    /\ UNCHANGED <<alive, sess, faults, chan, valid, inst, starts, db, clean, flags>>

KillScripts(e) ==
    /\ exec[e].pc = "old" /\ valid[e] /\ (\E f \in Older(e) : inst[f].st \in {"reserved", "running"})
    /\ inst' = Dying(Older(e))
    /\ UNCHANGED <<engine, chan, valid, exec, call, starts, db, clean, flags>>
(* The end of one leftover call. To end an open call of the tool server ends the server, and so the other calls of it. *)
Runs(f) == {g \in E \ {f} : call[g].kind # "worker" /\ call[g].st = "running"}
EndCall(f, waits) ==
    /\ Leftover(f)
    /\ LET others == IF call[f].kind = "server" THEN {g \in Runs(f) : call[g].kind = "server"} ELSE {} IN
       /\ call[f].kind = "server" => (waits => others = {})
       /\ call[f].kind = "pod" => (CommandsApart \/ Runs(f) = {})
       /\ harmed' = (harmed \/ others # {})
       /\ call' = [g \in E |-> IF g = f \/ g \in others
                                THEN [call[g] EXCEPT !.st = IF @ = "cut" /\ CutIsUnsure THEN "unsure" ELSE "over"] ELSE call[g]]
    /\ guessed' = (guessed \/ (call[f].st = "cut" /\ ~CutIsUnsure))
    /\ UNCHANGED <<engine, chan, valid, exec, inst, starts, db, clean, oldTool, oldResult, unseen>>
KillCall(f) == EndCall(f, QueueCleanup)
CleanStep(e) == exec[e].pc \in {"old", "look"} /\ valid[e] /\ \E f \in Older(e) : KillCall(f)
CleanOrdered == run = "active" /\ \E f \in E : exec[f].s # 0 /\ step[exec[f].s] \notin {"pending", "next"} /\ EndCall(f, PassQueues)   (* the pass of the clean-up *)
CleanOwn(e) == exec[e].pc = "end" /\ valid[e] /\ KillCall(e)
OldGone(e) ==
    /\ exec[e].pc = "old" /\ valid[e]
    /\ \A f \in Older(e) : inst[f].st \notin Live /\ ~Leftover(f)
    /\ call[e].st # "running"
    /\ LET s == exec[e].s IN
       IF step[s] # "pending" THEN exec' = Pc(e, "done") /\ UNCHANGED step
       ELSE IF attempt[s] >= MaxAttempts THEN exec' = Pc(e, "done") /\ step' = [step EXCEPT ![s] = "given up"]
       ELSE exec' = [exec EXCEPT ![e] = [@ EXCEPT !.pc = "held", !.att = attempt[s], !.own = "none"]] /\ UNCHANGED step
    /\ call' = [call EXCEPT ![e].st = "none"]
    /\ UNCHANGED <<engine, chan, valid, inst, starts, attempt, run, clean, flags>>
LateRetry(e) ==   (* the time of the step is over, and an earlier attempt was allowed *)
    /\ Fault /\ ((exec[e].pc \in {"old", "held"} /\ valid[e]) \/ (exec[e].pc = "place" /\ Newest(e))) /\ step[exec[e].s] = "pending" /\ attempt[exec[e].s] > 0
    /\ LateEndsFirst => \A f \in Older(e) : inst[f].st \notin Live /\ ~Leftover(f) /\ call[f].st # "running"
    /\ step' = [step EXCEPT ![exec[e].s] = "over"] /\ exec' = Pc(e, "done") /\ Release(e)
    /\ UNCHANGED <<alive, sess, chan, valid, inst, call, starts, attempt, run, clean, flags>>
Place(e) ==   (* the place comes with the channel. An execution that had it already does not take it again *)
    /\ (exec[e].pc = "place" /\ MayTake(e)) \/ (exec[e].pc = "held" /\ valid[e])
    /\ LET mine == [st |-> "reserved", att |-> exec[e].att + 1, allowed |-> FALSE] IN
       IF chan = exec[e].w THEN chan' = chan /\ valid' = [valid EXCEPT ![e] = TRUE] /\ inst' = [inst EXCEPT ![e] = mine]
       ELSE chan' = exec[e].w /\ valid' = [f \in E |-> f = e] /\ inst' = [Dying(E) EXCEPT ![e] = mine]
    /\ exec' = Pc(e, "look") /\ harmed' = (harmed \/ Steals(e))
    /\ starts' = IF AllowFirst THEN starts ELSE starts \cup {<<e, exec[e].att + 1>>}
    /\ UNCHANGED <<engine, call, db, clean, oldTool, oldResult, unseen, guessed>>
LookedAgain(e) ==   (* nobody writes a call for an older attempt any more, so this look sees all of them *)
    /\ exec[e].pc = "look" /\ valid[e]
    /\ LookAgain => \A f \in Older(e) \ {e} : ~Leftover(f) /\ ~(inst[f].st \in Live /\ inst[f].allowed)
    /\ exec' = Pc(e, "allow")
    /\ UNCHANGED <<engine, chan, valid, inst, call, starts, db, clean, flags>>
Allow(e) ==
    /\ exec[e].pc = "allow" /\ (ExpectAttempt => valid[e])
    /\ LET s == exec[e].s IN
       IF step[s] # "pending" THEN exec' = Pc(e, "end") /\ UNCHANGED <<attempt, inst, starts>>
       ELSE IF ExpectAttempt /\ attempt[s] # exec[e].att THEN exec' = Pc(e, "old") /\ UNCHANGED <<attempt, inst, starts>>
       ELSE /\ attempt' = [attempt EXCEPT ![s] = @ + 1]
            /\ exec' = [exec EXCEPT ![e] = [@ EXCEPT !.pc = "loop", !.att = attempt[s] + 1]]
            /\ inst' = [inst EXCEPT ![e].allowed = TRUE]
            /\ starts' = starts \cup {<<e, inst[e].att>>}
    /\ UNCHANGED <<engine, chan, valid, call, step, run, clean, flags>>
Ask(e) ==   (* a request comes with an exchange *)
    /\ exec[e].pc = "loop" /\ valid[e] /\ inst[e].st = "running" /\ call[e].st = "none"
    /\ \E k \in {"pod", "server", "worker"} : call' = [call EXCEPT ![e] = [st |-> "queued", kind |-> k]]
    /\ UNCHANGED <<engine, chan, valid, exec, inst, starts, db, clean, flags>>
Current(e) == step[exec[e].s] = "pending" /\ attempt[exec[e].s] = exec[e].att
Admit(e) ==   (* its turn: the database, then the pod or the Worker *)
    /\ call[e].st = "queued" /\ exec[e].pc = "loop"
    /\ ~\E f \in E \ {e} : call[f].st = "running" /\ exec[f].w = exec[e].w
    /\ call[e].kind # "worker" => valid[e] \/ (~EpochExact /\ chan = exec[e].w)
    /\ IF AttemptAtDoor /\ ~Current(e) THEN call' = [call EXCEPT ![e].st = "over"] /\ UNCHANGED oldTool
       ELSE call' = [call EXCEPT ![e].st = "running"] /\ oldTool' = (oldTool \/ ~Current(e) \/ (call[e].kind # "worker" /\ ~valid[e]))
    /\ UNCHANGED <<engine, chan, valid, exec, inst, starts, db, clean, harmed, oldResult, unseen, guessed>>
FinishCall(e) ==
    /\ call[e].st = "running"
    /\ \E st \in {"over"} \cup (IF call[e].kind = "pod" THEN {"background"} ELSE {}) : call' = [call EXCEPT ![e].st = st]
    /\ UNCHANGED <<engine, chan, valid, exec, inst, starts, db, clean, flags>>
Break(e) ==   (* the connection broke, or an answer was lost *)
    /\ Fault /\ exec[e].pc = "loop" /\ valid[e]
    /\ exec' = Pc(e, "old")
    /\ call' = [call EXCEPT ![e].st = IF @ = "queued" THEN "over" ELSE @]
    /\ IF BreakIsNoProof THEN UNCHANGED <<inst, unseen>>
       ELSE /\ inst' = [inst EXCEPT ![e].st = "none"]
            /\ unseen' = IF inst[e].st \in Live THEN unseen \cup {exec[e].s} ELSE unseen
    /\ UNCHANGED <<alive, sess, item, chan, valid, starts, db, clean, harmed, oldTool, oldResult, guessed>>
LeaveLoop(e) ==
    /\ exec[e].pc = "loop" /\ valid[e]
    /\ \/ inst[e].st = "exit" /\ \E r \in {"done", "failed"} : exec' = [exec EXCEPT ![e] = [@ EXCEPT !.pc = "end", !.own = r]]
       \/ inst[e].st = "gone" /\ exec' = Pc(e, "old")
       \/ inst[e].st # "exit" /\ step[exec[e].s] # "pending" /\ exec' = Pc(e, "end")
    /\ call' = [call EXCEPT ![e].st = IF @ = "queued" THEN "over" ELSE @]
    /\ UNCHANGED <<engine, chan, valid, inst, starts, db, clean, flags>>
TimeUp(e) ==   (* also when the pod has not answered for a while, so the Worker does not know that it lost the channel *)
    /\ Fault /\ exec[e].pc = "loop" /\ exec' = Pc(e, "end")
    /\ call' = [call EXCEPT ![e].st = IF @ = "queued" THEN "over" ELSE @]
    /\ UNCHANGED <<alive, sess, item, chan, valid, inst, starts, db, clean, flags>>
EndByTaking(e) ==   (* the faults: to end its script, or an older one, the execution takes the channel again *)
    /\ (~OwnEndOnly /\ exec[e].pc = "end") \/ (~TakeOnce /\ exec[e].pc = "old")
    /\ ~valid[e] /\ Takes(exec[e].w, {e})
    /\ harmed' = (harmed \/ \E f \in E : inst[f].st = "running" /\ valid[f] /\ exec[f].pc = "loop")
    /\ UNCHANGED <<engine, exec, call, starts, db, clean, oldTool, oldResult, unseen, guessed>>
CancelOwn(e) ==
    /\ exec[e].pc = "end" /\ valid[e] /\ inst[e].st \in {"reserved", "running"} /\ inst' = Dying({e})
    /\ UNCHANGED <<engine, chan, valid, exec, call, starts, db, clean, flags>>
Store(e) ==   (* the result of the script itself, or "late": it was stopped *)
    /\ exec[e].pc = "end"
    /\ ((exec[e].own = "done" /\ ProofAtResult) \/ (exec[e].own = "failed" /\ FailureEndsToo)
        => inst[e].st \notin Live /\ call[e].st # "running" /\ ~Leftover(e))
    /\ LET s == exec[e].s
           wins == step[s] = "pending" /\ (AttemptAtResult => attempt[s] = exec[e].att) IN
       /\ step' = IF wins THEN [step EXCEPT ![s] = IF exec[e].own = "none" THEN "late" ELSE exec[e].own] ELSE step
       /\ oldResult' = (oldResult \/ (wins /\ attempt[s] # exec[e].att))
    /\ exec' = Pc(e, "done") /\ Release(e)
    /\ UNCHANGED <<alive, sess, faults, chan, valid, inst, call, starts, attempt, run, clean, harmed, oldTool, unseen, guessed>>

---------------------------------------------------------------------------
(* The controller: this step has a next one *)
Route(s) ==
    /\ run = "active" /\ step[s] \in {"done", "failed", "late", "over"}
    /\ NextAlone => \A f \in E : exec[f].s = s => ~Lives(f)
    /\ step' = [step EXCEPT ![s] = "next"]
    /\ UNCHANGED <<engine, chan, valid, exec, inst, call, starts, attempt, run, clean, flags>>

---------------------------------------------------------------------------
(* The pod *)
PodStart(m) ==
    /\ m \in starts /\ starts' = starts \ {m}
    /\ LET e == m[1] IN
       inst' = IF (inst[e].st = "reserved" /\ inst[e].att = m[2]) \/ ~StartNeedsPlace THEN [inst EXCEPT ![e].st = "running"] ELSE inst
    /\ UNCHANGED <<engine, chan, valid, exec, call, db, clean, flags>>
Exit(e) ==
    /\ inst[e].st = "running" /\ inst' = [inst EXCEPT ![e].st = "exit"]
    /\ UNCHANGED <<engine, chan, valid, exec, call, starts, db, clean, flags>>
Silence(e) ==
    /\ inst[e].st \in (IF SilenceAlways THEN {"reserved", "running"} ELSE {"running"})
    /\ exec[e].pc \in {"dead", "back", "done"}
    /\ inst' = Dying({e})
    /\ UNCHANGED <<engine, chan, valid, exec, call, starts, db, clean, flags>>
Gone(e) ==
    /\ inst[e].st = "dying" /\ inst' = [inst EXCEPT ![e].st = "gone"]
    /\ UNCHANGED <<engine, chan, valid, exec, call, starts, db, clean, flags>>

PodRestart ==
    /\ Fault /\ (\E e \in E : inst[e].st \in Live \/ Leftover(e))
    /\ inst' = [e \in E |-> IF inst[e].st \in Live THEN [inst[e] EXCEPT !.st = "gone"] ELSE inst[e]]
    /\ call' = [e \in E |-> IF ~Leftover(e) THEN call[e] ELSE [call[e] EXCEPT !.st = IF @ = "background" THEN "over" ELSE "cut"]]
    /\ UNCHANGED <<alive, sess, item, chan, valid, exec, starts, db, clean, flags>>

(* The durable step at the end of a run *)
CleanOpen(w) ==
    /\ CleanAtEnd /\ run = "over" /\ clean = 0 /\ alive[w]
    /\ Takes(w, {}) /\ clean' = w
    /\ UNCHANGED <<engine, exec, call, starts, db, flags>>
CleanScripts ==   (* every script of the run, also one whose attempt was never allowed *)
    /\ clean \in W /\ (\E f \in E : inst[f].st \in {"reserved", "running"}) /\ inst' = Dying(E)
    /\ UNCHANGED <<engine, chan, valid, exec, call, starts, db, clean, flags>>
CleanCalls == clean \in W /\ \E f \in E : KillCall(f)
CleanDone ==
    /\ clean \in W /\ (\A f \in E : inst[f].st \notin Live /\ ~Leftover(f)) /\ clean' = 3
    /\ UNCHANGED <<engine, chan, valid, exec, inst, call, starts, db, flags>>

Work(e) == Open(e) \/ NothingOld(e) \/ TooLate(e) \/ NoMore(e) \/ LookedAgain(e) \/ KillScripts(e) \/ CleanStep(e) \/ OldGone(e) \/ Place(e) \/ Allow(e)
           \/ LeaveLoop(e) \/ EndByTaking(e) \/ CancelOwn(e) \/ CleanOwn(e) \/ Store(e)
Cleaner == (\E w \in W : CleanOpen(w)) \/ CleanScripts \/ CleanCalls \/ CleanDone
Bad == LoseSession \/ (\E s \in S : LoseStep(s)) \/ (\E w \in W : Die(w)) \/ (\E e \in E : Break(e) \/ TimeUp(e) \/ LateRetry(e)) \/ CancelRun \/ PodRestart
Of(e) == Work(e) \/ Stale(e) \/ Admit(e) \/ FinishCall(e) \/ Exit(e) \/ Silence(e) \/ Gone(e) \/ \E m \in starts : m[1] = e /\ PodStart(m)
Deliveries == \E w \in W, s \in S : Deliver(w, s)
Next == Bad \/ (\E e \in E : OrderLate(e)) \/ EndRun \/ CleanOrdered \/ (\E s \in S : Route(s)) \/ Cleaner \/ Deliveries \/ \E e \in E : Of(e) \/ Ask(e)
Spec == Init /\ [][Next]_vars
FairSpec == Spec /\ WF_vars(CleanOrdered) /\ (\A s \in S : WF_vars(Route(s))) /\ WF_vars(EndRun \/ Cleaner \/ Deliveries) /\ \A e \in E : WF_vars(Of(e))

---------------------------------------------------------------------------
TypeOK ==
    /\ sess \in 0..2 /\ chan \in 0..2 /\ clean \in 0..3 /\ faults \in 0..Faults
    /\ \A s \in S : item[s] \in 0..Execs /\ step[s] \in {"pending", "done", "late", "over", "failed", "given up", "cancelled", "next"}
    /\ \A e \in E : /\ exec[e].pc \in Working \cup {"free", "done", "back", "dead"}
                    /\ inst[e].st \in Live \cup {"none", "exit", "gone"}
                    /\ call[e].st \in {"none", "queued", "running", "background", "cut", "unsure", "over"}
(* A script runs only after the database allowed its attempt. *)
Inv_Script_Allowed == \A e \in E : inst[e].st = "running" => inst[e].allowed
HasProcess(e) == inst[e].st = "running" \/ (inst[e].st = "dying" /\ inst[e].allowed)
(* Two scripts of one step never run at the same time. One that was never allowed has no process, also while its place ends. *)
Inv_Script_OneAtATime ==
    /\ \A e \in E : inst[e].st = "running" => exec[e].s \notin unseen
    /\ \A e, f \in E : e # f /\ exec[e].s = exec[f].s /\ exec[e].s # 0
                            => ~(HasProcess(e) /\ inst[f].st = "running")
(* An old attempt starts no tool, and a script that lost its channel starts no tool in the pod. *)
Inv_Script_OldStartsNoTool == ~oldTool
Inv_Script_OldStoresNothing == ~oldResult
(* The end of one script never ends another script or its tool, and an old execution never ends the newer attempt. *)
Inv_Script_SiblingUnharmed == ~harmed
(* After a script that ended by itself, also with a failure, and after a retry that came too late, nothing of the step runs in the pod. A late execution can still have a place without a script. *)
Inv_Script_ResultLeavesNothing == \A e \in E : exec[e].s # 0 /\ step[exec[e].s] \in {"done", "failed", "over"} => inst[e].st # "running" /\ ~Leftover(e)
(* When an attempt runs, no command of an older one can still change files. *)
Inv_Script_AttemptAlone == \A e, f \in E : e # f /\ exec[e].s # 0 /\ exec[e].s = exec[f].s /\ inst[e].st = "running" => ~Leftover(f)
(* The next step begins when nothing of this one lives in the pod, whatever its result was, and nothing of it starts later. *)
Inv_Script_NextAlone == \A e \in E : exec[e].s # 0 /\ step[exec[e].s] = "next" => ~Leftover(e) /\ ~HasProcess(e)
(* What a script left running ends while a parallel script waits for a long call. *)
Inv_Script_CommandsEndAlone == \A e \in E : exec[e].pc = "end" /\ valid[e] /\ call[e].kind = "pod" /\ call[e].st = "background" => ENABLED KillCall(e)
(* A command that was cut is told as cut, and never gets a guessed result. *)
Inv_Script_UncertainStays == ~guessed
(* An execution without the channel never makes the attempt of a running script old. *)
Inv_Script_NoTheft == \A e \in E : inst[e].st = "running" /\ valid[e] /\ exec[e].pc = "loop" /\ step[exec[e].s] = "pending"
                                    => attempt[exec[e].s] = exec[e].att
(* With one more attempt than faults, no step fails for lack of attempts. *)
Inv_Script_FaultsAreSurvived == \A s \in S : step[s] # "given up"
(* Every script whose Worker is away ends. *)
Orphan(e) == inst[e].st \in {"reserved", "running"} /\ exec[e].pc \in {"dead", "back"}
Live_Script_OrphanEnds == \A e \in E : Orphan(e) ~> ~Orphan(e)
(* After the run, nothing of it lives in the pod. *)
Nothing == \A e \in E : inst[e].st \notin Live /\ ~Leftover(e)
Live_Script_RunLeavesNothing == (run = "over") ~> [](Nothing)
(* Every step ends. Workers never fight for the channel for ever. *)
Live_Script_StepEnds == \A s \in S : (step[s] = "pending") ~> (step[s] # "pending")
(* A decided step does not hold the run for ever. *)
Live_Script_NextBegins == \A s \in S : (step[s] \in {"done", "failed", "late", "over"}) ~> (step[s] = "next" \/ run = "over")
W_NoSecondAttempt == ~\E s \in S : attempt[s] = 2 /\ step[s] = "next"
W_NoLateStart == ~\E m \in starts : inst[m[1]].st \in {"dying", "gone"}
W_NoTwoWorkers == ~\E e, f \in E : exec[e].pc = "loop" /\ exec[f].pc = "loop" /\ exec[e].w # exec[f].w
W_NoLateRetry == ~\E s \in S : step[s] = "over"
W_NoUnsureCall == ~(\E e \in E : call[e].st = "unsure")
W_NoCleanedCall == ~(clean = 3 /\ \E e \in E : exec[e].pc = "dead" /\ call[e].st = "over" /\ call[e].kind # "worker")
=============================================================================
