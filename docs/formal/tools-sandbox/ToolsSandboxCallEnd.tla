------------------------ MODULE ToolsSandboxCallEnd ------------------------
(* How a command of the agent ends, and when its folder is free again. No
   person is asked. The row of a call has two facts:
     end   how it ended. The agent and the portal read it.
     tree  if a process of it can still write. The lock of the folder reads it.
   and one mark: its end was ordered.
   One session, its turns, its pod, and another session that wants the same
   folder. The world below has what PilotSwarm cannot see: the request on its
   way, the process, and the record of the program in the pod. Two fields
   are for the proof only. `wanted`: somebody wanted the end, written down or
   not. `spent`: how many attempts of its turn waited for it in vain.
   `told` has the ends that the portal got. The same end can come twice.
   `owed`: the Worker still has to tell it, and forgets it when it dies.
   `itself`: the call closed its own row. `waits`: the call waits in its turn.
   `has`: its Worker has the result and did not write it yet. `missed`: the Worker
   died before it told the end. `ender`: who ordered the end still waits for it.
   `held`: a gate holds the message of the turn, until a turn that brought it is over with a saved conversation. `earlier`: the turns
   that are over and that worked on it, and those that failed for good since the last turn that ended well: the conversation of a
   turn that was stopped is not saved. `lost`, for the proof only: the turns that failed for good since then.
   `read` is what the agent remembers: "open" (it may still run, and no message
   comes when it ends), or "ended" (a result, cut, or it did not run).
   Not here: several sessions in one sandbox (ToolsSandboxMembers), a delete or
   a restore of the session (ToolsSandboxLifecycle), a save of the portal
   (ToolsSandboxSaveLock), scripts (ToolsSandboxScript). *)
EXTENDS Naturals, FiniteSets
CONSTANTS
    Without,     (* the rules that are taken away in this case *)
    World,       (* what can go wrong. "kept": another session of a Shared sandbox keeps the pod in use, so no idle stop comes *)
    MaxCalls, MaxTurns, MaxPods, Attempts, Faults
AllRules == {
    "empty-told",      (* a row loses its content only after a turn that ended well, at least as new as the turn of the call *)
    "ask-on",          (* no answer writes nothing, and somebody asks again *)
    "mark-first",      (* an order to end is written down before it is sent *)
    "mark-again",      (* whoever asks sends the order again *)
    "own-only",        (* a turn waits for its own commands, and for no others *)
    "list-of-calls",   (* a turn that starts again tells its model what the turn already ran *)
    "marked-no-wait",  (* a turn does not wait for a command whose end was ordered *)
    "over-turn-ends",  (* the write that ends a turn for good also orders the end of its open commands: a Stop, a normal end, a turn given up *)
    "refusal-ends-turn", (* a folder that is refused for good ends the turn with the same write, also when this attempt never began *)
    "held-keeps-name", (* a turn that a gate refuses for a while keeps its name for the next attempt, also when no message waits *)
    "turn-is-its-start", (* a turn runs from its start to its end. The word "running" alone is no turn: a late message writes it into the row of an ended session *)
    "late-result",     (* a row that says "it may still run" can still get the result of its command, once *)
    "name-ends-with-turn", (* a turn that failed for good, or that a new conversation ended, leaves its name to nobody *)
    "failed-turn-told", (* a turn that failed for good leaves its name to the next turn, only for the list of what already ran *)
    "stop-keeps-names", (* a Stop takes only the name of its own turn away. The conversation that got the list of the older ones is not saved *)
    "earlier-names-listed", (* the turn that brings its held message again tells the model what it already ran *)
    "end-takes-all", (* the end of a turn orders the end of each command of the session that still waits. A turn runs alone, so nobody waits for it *)
    "late-end-spares-newer", (* the write that ends a turn can come late, from a Worker that lost it. It ends nothing of a newer attempt or turn *)
    "ended-session-orders", (* the end of a session orders the end of everything that it left in a Shared sandbox *)
    "newest-attempt-orders", (* only the attempt that started last records a call *)
    "late-call-unsent", (* a call that is recorded after its run was over is not sent, and it closes its row *)
    "cut-is-no-order", (* a run that is cut and runs again orders nothing: its commands go on *)
    "ender-closes",    (* who ordered an end and stops waiting closes the row, also when the command may still run *)
    "own-close-unordered", (* a call closes its own row only while its end is not ordered *)
    "idle-stops-ordered", (* the idle stop may end a pod with a command whose end was ordered *)
    "tree-holds",      (* the lock reads the tree, not only the end *)
    "restart-no-proof",(* a new start of the program in the pod proves no end *)
    "idle-stops-unknown", (* the idle stop may end a pod with nothing but trees that nobody can prove *)
    "loss-is-no-proof",(* a report that the pod is lost only starts its stop *)
    "release-is-proof",(* only the confirmed release of a pod ends its calls *)
    "next-pod-after",  (* the next pod starts after that *)
    "closed-id",       (* a call that was answered with "never started" never runs *)
    "sent-once",       (* PilotSwarm never sends a call again *)
    "store-tells",     (* the store writes the end event for the portal in the same step as the close. One exception: the call
                          that closes its own row leaves the event to its Worker *)
    "first-close-tells", (* only the first close of a row says how it ended *)
    "one-end",         (* a call that waits no longer closes its row with the words that it answers *)
    "note-of-open",    (* the start of a turn tells the model which older commands can still write *)
    "words-follow-tree"(* a command that was cut is told as "it may still run" until its processes are proven gone *)
    }
ASSUME Without \subseteq AllRules
ASSUME World \subseteq {"outage", "crash", "restart", "pod-dies", "stuck", "background", "late-worker", "stop", "stop-sandbox", "false-loss", "kept", "report", "mark-lost", "drain", "early-end", "late-close", "old-worker", "last-worker", "late-order", "session-ends", "refused", "gate", "regenerate", "late-end", "empty"}
Rule(r) == r \notin Without
VARIABLES
    call, turn, pod,
    alive,   (* the pods that exist in the cluster *)
    net,     (* the connection to the pod *)
    other,   (* the other session writes into the folder *)
    faults
vars == <<call, turn, pod, alive, net, other, faults>>
Calls == 1..MaxCalls
NoCall == [turn |-> 0, empty |-> FALSE, named |-> TRUE, pod |-> 0, start |-> 0, end |-> "none", tree |-> "none", mark |-> FALSE, told |-> {}, owed |-> FALSE, itself |-> FALSE, waits |-> FALSE, has |-> FALSE, missed |-> FALSE, ender |-> FALSE, wanted |-> FALSE, unsent |-> FALSE, spent |-> 0, read |-> "none",
           msg |-> "none", rec |-> "none", proc |-> "no", stuck |-> FALSE, ran |-> 0]
Init ==
    /\ call = [c \in Calls |-> NoCall]
    /\ turn = [n |-> 0, state |-> "idle", attempt |-> 0, held |-> FALSE, earlier |-> {}, lost |-> {}, good |-> 0]
    /\ pod = [n |-> 1, row |-> "running", start |-> 1] /\ alive = {1}
    /\ net = TRUE /\ other = FALSE /\ faults = 0
TypeOK ==
    /\ \A c \in Calls : /\ call[c].end \in {"none", "pending", "result", "cut", "never"}
                        /\ call[c].tree \in {"none", "running", "unknown", "exited"}
                        /\ call[c].msg \in {"none", "flying", "over"}
                        /\ call[c].rec \in {"none", "runs", "result", "closed"}
                        /\ call[c].proc \in {"no", "runs", "over"}
                        /\ call[c].read \in {"none", "open", "ended"} /\ call[c].told \subseteq {"result", "cut", "never", "error"}
    /\ turn.state \in {"idle", "start", "model", "failed", "over"} /\ turn.earlier \subseteq 1..MaxTurns /\ turn.lost \subseteq 1..MaxTurns
    /\ pod.row \in {"running", "stopping", "stopped"} /\ alive \subseteq 1..MaxPods

Row(c) == call[c].end # "none"
Open(c) == Row(c) /\ (call[c].end = "pending" \/ call[c].tree # "exited")
(* A turn finds its calls by its name. *)
Own(c) == Row(c) /\ call[c].named /\ (call[c].turn = turn.n \/ (~Rule("name-ends-with-turn") /\ call[c].turn \in turn.earlier))
Earlier(c) == Row(c) /\ call[c].turn \in turn.earlier
(* The Cleanup pass removes the arguments and the result of a finished call ("empty"). Its row stays, so nothing runs a second time.
   `good` is the last turn that ended well and saved its conversation. *)
Empties(c) ==
    /\ "empty" \in World /\ Row(c) /\ ~call[c].empty /\ call[c].end # "pending" /\ call[c].tree = "exited" /\ ~call[c].owed
    /\ call[c].turn <= turn.good \/ ~Rule("empty-told")
    /\ call' = [call EXCEPT ![c].empty = TRUE] /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
Holds(c) == Row(c) /\ (call[c].end = "pending" \/ (Rule("tree-holds") /\ call[c].tree # "exited"))
Locked == \E c \in Calls : Holds(c)
Same(c) == call[c].pod = pod.n /\ call[c].start = pod.start
InTurn == turn.state \in {"start", "model"}
Fault(w) == w \in World /\ faults < Faults /\ faults' = faults + 1

(* One close of a row. Only a pending row gets an end, or one that was closed without a proof and gets its result. The tree goes on by
   its own rule. *)
Close(k, end, tree, byCall) ==
    LET first == k.end = "pending" \/ (k.end = "cut" /\ k.tree # "exited" /\ end = "result" /\ Rule("late-result"))
        says == first \/ ~Rule("first-close-tells")
        store == Rule("store-tells") /\ ~byCall
    IN [k EXCEPT !.end = IF first THEN end ELSE @, !.ender = FALSE,
                 !.tree = IF @ = "exited" THEN @ ELSE tree,
                 !.told = IF says /\ store THEN @ \cup {end} ELSE @,
                 !.owed = @ \/ (says /\ ~store), !.itself = @ \/ (first /\ byCall)]
(* What the agent reads about a call. *)
Words(k) == IF k.end = "pending" \/ (k.end = "cut" /\ k.tree # "exited" /\ Rule("words-follow-tree")) THEN "open" ELSE "ended"
(* The call itself waits in its running turn. It is the only one that gives an end to the model later than the start of the turn. *)
WaitsItself(c) == turn.state = "model" /\ call[c].waits /\ call[c].end = "pending"
Heard(c, k) == IF WaitsItself(c) /\ k.end # "pending" THEN [k EXCEPT !.read = Words(k)] ELSE k

--------------------------------------------------------------------------
(* The person and the turn *)
NextTurn == [n |-> turn.n + 1, good |-> turn.good, state |-> "start", attempt |-> 1, held |-> turn.held,
              lost |-> turn.lost \cup (IF turn.state = "failed" THEN {turn.n} ELSE {}),
              earlier |-> turn.earlier \cup (IF turn.held \/ (turn.state = "failed" /\ Rule("failed-turn-told")) THEN {turn.n} ELSE {})]
Message ==
    /\ turn.state \in {"idle", "failed"} /\ turn.n < MaxTurns /\ turn' = NextTurn
    /\ UNCHANGED <<call, pod, alive, net, other, faults>>
(* The conversation starts anew while a gate holds the turn, or before its next attempt. That turn is over, and its message comes with a
   turn of the new one. *)
Regenerates ==
    /\ "regenerate" \in World /\ turn.state = "start" /\ (turn.held \/ turn.attempt > 1) /\ turn.n < MaxTurns
    /\ turn' = [NextTurn EXCEPT !.earlier = turn.earlier \cup {turn.n}]
    /\ UNCHANGED <<call, pod, alive, net, other, faults>>
Waits(c) ==
    /\ call[c].end = "pending"
    /\ Own(c) \/ ~Rule("own-only")
    /\ ~(call[c].mark /\ Rule("marked-no-wait"))
StartModel ==
    /\ turn.state = "start" /\ \A c \in Calls : ~Waits(c)
    /\ turn' = [turn EXCEPT !.state = "model"]
    /\ call' = [c \in Calls |->
         IF ~call[c].empty /\
            (\/ (Own(c) \/ (Earlier(c) /\ Rule("earlier-names-listed"))) /\ Rule("list-of-calls")
             \/ Row(c) /\ ~Own(c) /\ call[c].end # "result" /\ Open(c) /\ Rule("note-of-open"))
         THEN [call[c] EXCEPT !.read = Words(call[c])] ELSE call[c]]
    /\ UNCHANGED <<pod, alive, net, other, faults>>
(* The write that ends a turn is repeated until it succeeds, so an order in it is never lost. *)
EndsWithTurn(k) == IF Rule("over-turn-ends") /\ k.end = "pending" /\ (Rule("end-takes-all") \/ k.turn = turn.n) THEN [k EXCEPT !.mark = TRUE, !.wanted = TRUE] ELSE k
(* The folder of the session is refused for good. The person gets the reason as the answer, and the turn is over. *)
RefusedForGood ==
    /\ "refused" \in World /\ turn.state = "start" /\ turn' = [turn EXCEPT !.state = "idle", !.earlier = @ \cup {turn.n}]
    /\ call' = [c \in Calls |-> IF Rule("refusal-ends-turn") THEN EndsWithTurn(call[c]) ELSE call[c]]
    /\ UNCHANGED <<pod, alive, net, other, faults>>
(* A folder or a budget refuses the attempt for a while. The next attempt has the same name, also when another message starts it. *)
GateRefuses ==
    /\ "gate" \in World /\ turn.state = "start" /\ turn' = [turn EXCEPT !.held = TRUE]
    /\ call' = [c \in Calls |-> IF Own(c) /\ ~Rule("held-keeps-name") THEN [call[c] EXCEPT !.named = FALSE] ELSE call[c]]
    /\ UNCHANGED <<pod, alive, net, other, faults>>
(* Written down first. The own session may write next to its own older commands. *)
Order(c) ==
    /\ turn.state = "model" /\ ~Row(c) /\ (c > 1 => Row(c - 1))
    /\ \A d \in Calls : ~(Own(d) /\ call[d].end = "pending")
    /\ pod.row = "running" /\ pod.n \in alive /\ ~other
    /\ \E s \in (IF "stuck" \in World THEN BOOLEAN ELSE {FALSE}) :
        call' = [call EXCEPT ![c] = [NoCall EXCEPT !.turn = turn.n, !.pod = pod.n, !.start = pod.start,
                                         !.end = "pending", !.tree = "running", !.stuck = s, !.read = "open", !.waits = TRUE]]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
(* "old-worker": a Worker lost the turn and does not know it yet. Until the next attempt starts ("start"), its call is allowed, and
   that attempt finds it. "last-worker": the turn was given up, so no newer attempt started, and its last Worker lives on. *)
OldWorkerOrders(c) ==
    /\ turn.n > 0
    /\ Rule("newest-attempt-orders") => turn.state = "start" \/ (turn.state = "failed" /\ "last-worker" \in World)
    /\ ~Row(c) /\ (c > 1 => Row(c - 1)) /\ pod.row = "running" /\ pod.n \in alive /\ ~other /\ Fault("old-worker")
    /\ call' = [call EXCEPT ![c] = [NoCall EXCEPT !.turn = turn.n, !.pod = pod.n, !.start = pod.start, !.end = "pending", !.tree = "running", !.msg = "flying"]]
    /\ UNCHANGED <<turn, pod, alive, net, other>>
(* The run is over (its turn has ended, or it was cut and starts again), and a call was already past its checks. The write that
   ended the turn did not see its row. *)
LateOrder(c) ==
    /\ "late-order" \in World /\ turn.n > 0 /\ (turn.state = "idle" \/ (turn.state = "start" /\ turn.attempt > 1))
    /\ ~Row(c) /\ (c > 1 => Row(c - 1)) /\ pod.row = "running" /\ pod.n \in alive /\ ~other
    /\ call' = [call EXCEPT ![c] = [NoCall EXCEPT !.turn = turn.n, !.pod = pod.n, !.start = pod.start, !.end = "pending", !.tree = "running",
                                       !.msg = IF Rule("late-call-unsent") THEN "none" ELSE "flying", !.unsent = Rule("late-call-unsent")]]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
ClosesUnsent(c) ==
    /\ call[c].unsent /\ call' = [call EXCEPT ![c] = [Close(@, "never", "exited", FALSE) EXCEPT !.unsent = FALSE, !.msg = "over"]]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
Send(c) ==
    /\ Row(c) /\ call[c].msg = "none" /\ ~call[c].unsent
    /\ (Own(c) /\ turn.state = "model" /\ ~call[c].mark) \/ "late-worker" \in World
    /\ call' = [call EXCEPT ![c].msg = "flying"]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
(* Without the rule: the start of a turn sends a call again that never started. *)
SendAgain(c) ==
    /\ ~Rule("sent-once") /\ call[c].end = "never" /\ turn.state = "start" /\ call[c].msg # "flying" /\ Same(c)
    /\ call' = [call EXCEPT ![c].msg = "flying", ![c].rec = "none"]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
(* "early-end": a sub-agent of the turn still waits for a command when the model has finished. *)
ModelEnds ==
    /\ turn.state = "model" /\ ("early-end" \in World \/ \A c \in Calls : ~WaitsItself(c))
    /\ turn' = [turn EXCEPT !.state = "idle", !.held = FALSE, !.earlier = {}, !.lost = {}, !.good = IF "empty" \in World THEN turn.n ELSE 0]
    /\ call' = [c \in Calls |-> [EndsWithTurn(call[c]) EXCEPT !.waits = FALSE]]
    /\ UNCHANGED <<pod, alive, net, other, faults>>
NextAttempt == IF turn.attempt < Attempts THEN [turn EXCEPT !.state = "start", !.attempt = @ + 1] ELSE [turn EXCEPT !.state = "failed"]

(* "late-end": a Worker lost its turn, or hung while it gave the turn up. Another one runs the next attempt or the next turn when this
   write comes. It may take the older commands, because nobody waits for them. *)
LateEnd ==
    /\ turn.state = "model" /\ (turn.attempt > 1 \/ turn.n > 1) /\ Fault("late-end")
    /\ call' = [c \in Calls |-> IF call[c].end = "pending" /\ call[c].turn < turn.n THEN [call[c] EXCEPT !.mark = TRUE, !.wanted = TRUE]
                               ELSE IF call[c].end = "pending" /\ ~Rule("late-end-spares-newer") THEN [call[c] EXCEPT !.mark = TRUE] ELSE call[c]]
    /\ UNCHANGED <<turn, pod, alive, net, other>>

(* What an order to end does in the pod. The program ends the processes, or it closes the number of a call that has not come. *)
Reaches(c) == net /\ call[c].pod \in alive /\ Same(c)
Ended(k) ==
    IF k.rec = "none" THEN [k EXCEPT !.rec = IF Rule("closed-id") THEN "closed" ELSE @]
    ELSE IF k.stuck THEN k
    ELSE [k EXCEPT !.rec = IF @ = "runs" THEN "result" ELSE @, !.proc = IF @ = "runs" THEN "over" ELSE @]
(* The attempt is over, and the agent does not remember it. What it read in earlier turns does not matter here. *)
MarkedAll(own(_)) ==
    [c \in Calls |->
        IF ~(Open(c) /\ own(c)) THEN [call[c] EXCEPT !.read = "none", !.waits = FALSE]
        ELSE IF Rule("mark-first") THEN [call[c] EXCEPT !.mark = TRUE, !.ender = (call[c].end = "pending"), !.wanted = TRUE, !.read = "none", !.waits = FALSE]
        ELSE [(IF Reaches(c) THEN Ended(call[c]) ELSE call[c]) EXCEPT !.wanted = TRUE, !.read = "none", !.waits = FALSE]]
(* "mark-lost": the order of the one
   who ends the commands was lost, because the database or the sandbox did not answer. *)
Stop ==
    /\ "stop" \in World /\ InTurn
    /\ \E lost \in (IF "mark-lost" \in World THEN BOOLEAN ELSE {FALSE}) :
        call' = [c \in Calls |-> EndsWithTurn(
            IF lost THEN [call[c] EXCEPT !.wanted = @ \/ (call[c].end = "pending" /\ Own(c)), !.read = "none", !.waits = FALSE]
            ELSE MarkedAll(Own)[c])]
    /\ turn' = [turn EXCEPT !.state = "idle", !.held = @ /\ turn.state = "start",
                             !.earlier = IF Rule("stop-keeps-names") \/ (turn.held /\ turn.state = "start") THEN @ ELSE {}]
    /\ UNCHANGED <<pod, alive, net, other, faults>>
(* An orderly stop of a Worker. The turn runs again, on another Worker. *)
Drain ==
    /\ InTurn /\ Fault("drain") /\ turn' = [turn EXCEPT !.state = "start"]
    /\ call' = [c \in Calls |-> [call[c] EXCEPT !.owed = FALSE, !.missed = @ \/ call[c].owed, !.read = "none", !.waits = FALSE, !.has = FALSE,
                     !.mark = @ \/ (~Rule("cut-is-no-order") /\ WaitsItself(c))]]
    /\ UNCHANGED <<pod, alive, net, other>>
(* A Workflow step reports while another command of it runs. Its end is ordered, and the turn goes on to its own end. *)
Reports ==
    /\ "report" \in World /\ turn.state = "model" /\ \E c \in Calls : WaitsItself(c) /\ ~call[c].mark
    /\ call' = [c \in Calls |-> IF WaitsItself(c) THEN [call[c] EXCEPT !.mark = TRUE, !.wanted = TRUE, !.ender = TRUE] ELSE call[c]]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
EnderDies(c) ==
    /\ call[c].ender /\ ~InTurn /\ Fault("crash") /\ call' = [call EXCEPT ![c].ender = FALSE]
    /\ UNCHANGED <<turn, pod, alive, net, other>>
(* The call has waited for its end as long as it may. *)
AnswersWithoutEnd(c) ==
    /\ WaitsItself(c) /\ call[c].mark
    /\ call' = [call EXCEPT ![c] = IF Rule("one-end") THEN [Heard(c, Close(@, "cut", "unknown", FALSE)) EXCEPT !.waits = FALSE]
                                   ELSE [@ EXCEPT !.told = @ \cup {"error"}, !.read = "ended", !.waits = FALSE]]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
(* The step that gives a turn up after the last attempt marks each open call of the session, also when no Worker lives. *)
GivesUp(k) == IF NextAttempt.state = "failed" THEN EndsWithTurn(k) ELSE k
(* A call that was not sent does not use up the time limit: its process lives and closes the row with its next write. *)
TimeLimit ==
    /\ \/ turn.state = "start" /\ \E c \in Calls : Waits(c) /\ ~call[c].unsent
       \/ turn.state = "model" /\ \E c \in Calls : WaitsItself(c)
    /\ LET marked == MarkedAll(Own)
       IN call' = [c \in Calls |-> GivesUp(IF turn.state = "start" /\ Waits(c) THEN [marked[c] EXCEPT !.spent = @ + 1] ELSE marked[c])]
    /\ turn' = NextAttempt
    /\ UNCHANGED <<pod, alive, net, other, faults>>
(* The Worker is gone and marks nothing. *)
Crash ==
    /\ InTurn /\ Fault("crash") /\ turn' = NextAttempt
    /\ call' = [c \in Calls |-> GivesUp([call[c] EXCEPT !.owed = FALSE, !.missed = @ \/ call[c].owed, !.read = "none", !.waits = FALSE, !.has = FALSE, !.ender = FALSE])]
    /\ UNCHANGED <<pod, alive, net, other>>

--------------------------------------------------------------------------
(* Who asks: the turn that starts or waits, and the Cleanup pass *)
TurnAsks(c) == Open(c) /\ (turn.state = "start" \/ (turn.state = "model" /\ Own(c)))
(* The session is completed, cancelled or failed for good. No turn comes any more, and the Cleanup pass does the rest. *)
SessionEnds ==
    /\ "session-ends" \in World /\ turn.n > 0 /\ turn.state \in {"idle", "failed"} /\ turn' = [turn EXCEPT !.state = "over"]
    /\ UNCHANGED <<call, pod, alive, net, other, faults>>
PassEndsLeftover(c) ==
    /\ Rule("ended-session-orders") /\ turn.state = "over" /\ Open(c) /\ ~call[c].mark
    /\ call' = [call EXCEPT ![c].mark = TRUE, ![c].wanted = TRUE]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
PassAsks(c) == Open(c) /\ (call[c].end # "pending" \/ (call[c].mark /\ ~InTurn /\ (Rule("turn-is-its-start") \/ turn.state # "over")))
Asked(c) == (TurnAsks(c) \/ PassAsks(c)) /\ Rule("ask-on")
SendsEnd(c) ==
    /\ Asked(c) /\ call[c].mark /\ Rule("mark-again") /\ Reaches(c) /\ Ended(call[c]) # call[c]
    /\ call' = [call EXCEPT ![c] = Ended(@)]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
(* "late-close": the call has its result, and something happens before it writes its row. The Worker tells an end only while it waits. *)
GetsResult(c) ==
    /\ "late-close" \in World /\ WaitsItself(c) /\ ~call[c].has /\ Reaches(c) /\ call[c].rec = "result"
    /\ call' = [call EXCEPT ![c].has = TRUE]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
ClosesItself(c) ==
    /\ call[c].has /\ call[c].end = "pending"
    /\ LET closed == [Heard(c, Close(call[c], "result", IF call[c].proc = "runs" THEN "running" ELSE "exited", TRUE)) EXCEPT !.has = FALSE]
       IN call' = [call EXCEPT ![c] =
            IF call[c].mark /\ Rule("own-close-unordered") THEN [@ EXCEPT !.has = FALSE]
            ELSE IF WaitsItself(c) THEN closed ELSE [closed EXCEPT !.owed = FALSE]]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
(* The one who ordered the end has waited as long as it may. The tree is what the pod said last. The mark stays, so the pass goes on.
   If he died, the Cleanup pass closes the row when the order is 10 minutes old and no end came. *)
EnderCloses(c) ==
    /\ Rule("ender-closes") /\ call[c].mark /\ call[c].end = "pending" /\ (call[c].ender \/ PassAsks(c))
    /\ call' = [call EXCEPT ![c] = [Heard(c, Close(@, "cut", IF Reaches(c) /\ @.rec = "runs" THEN "running" ELSE "unknown", FALSE)) EXCEPT !.ender = FALSE]]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
(* The answer of the pod. "It still runs" and no answer write nothing. "false-loss": the provider calls a living pod lost. *)
Answer(c) ==
    /\ Asked(c) /\ net
    /\ IF call[c].pod \notin alive \/ ("false-loss" \in World /\ call[c].pod = pod.n /\ pod.row = "running")
       THEN /\ call' = [call EXCEPT ![c] = Heard(c, Close(@, "cut", IF Rule("loss-is-no-proof") THEN "unknown" ELSE "exited", WaitsItself(c) /\ ~call[c].mark))]
            /\ pod' = IF call[c].pod = pod.n /\ pod.row = "running" THEN [pod EXCEPT !.row = "stopping"] ELSE pod
       ELSE /\ UNCHANGED pod
            /\ call' = [call EXCEPT ![c] = Heard(c,
                 IF ~Same(c) THEN Close(@, "cut", IF Rule("restart-no-proof") THEN "unknown" ELSE "exited", WaitsItself(c) /\ ~call[c].mark)
                 ELSE IF @.rec \in {"none", "closed"} THEN Close([@ EXCEPT !.rec = IF Rule("closed-id") THEN "closed" ELSE @], "never", "exited", WaitsItself(c) /\ ~call[c].mark)
                 ELSE IF @.rec = "result" THEN Close(@, "result", IF @.proc = "runs" THEN "running" ELSE "exited", WaitsItself(c) /\ ~call[c].mark)
                 ELSE @)]
    /\ <<call', pod'>> # <<call, pod>>
    /\ UNCHANGED <<turn, alive, net, other, faults>>
(* Without "ask-on": the first silence closes the row for ever. *)
SilenceCloses(c) ==
    /\ ~Rule("ask-on") /\ ~net /\ call[c].end = "pending"
    /\ call' = [call EXCEPT ![c] = Heard(c, Close(@, "cut", "unknown", FALSE))]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
Tell(c) ==
    /\ call[c].owed /\ call' = [call EXCEPT ![c].owed = FALSE, ![c].told = @ \cup {call[c].end}]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>

--------------------------------------------------------------------------
(* The pod *)
Arrive(c) ==
    /\ call[c].msg = "flying"
    /\ LET runs == call[c].pod \in alive /\ Same(c) /\ call[c].rec = "none"
       IN call' = [call EXCEPT ![c].msg = "over", ![c].rec = IF runs THEN "runs" ELSE @,
                               ![c].proc = IF runs THEN "runs" ELSE @, ![c].ran = IF runs THEN @ + 1 ELSE @]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
LoseRequest(c) ==
    /\ call[c].msg = "flying" /\ ~net /\ call' = [call EXCEPT ![c].msg = "over"]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
Finish(c) ==
    /\ call[c].rec = "runs" /\ call[c].proc = "runs" /\ call[c].pod \in alive /\ Same(c) /\ ~call[c].stuck
    /\ \E p \in (IF "background" \in World THEN {"runs", "over"} ELSE {"over"}) :
        call' = [call EXCEPT ![c].rec = "result", ![c].proc = p]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
ProcessEnds(c) ==
    /\ call[c].proc = "runs" /\ (call[c].rec = "result" \/ ~Same(c)) /\ ~call[c].stuck
    /\ call' = [call EXCEPT ![c].proc = "over"]
    /\ UNCHANGED <<turn, pod, alive, net, other, faults>>
NetDown == net /\ Fault("outage") /\ net' = FALSE /\ UNCHANGED <<call, turn, pod, alive, other>>
NetUp == ~net /\ net' = TRUE /\ UNCHANGED <<call, turn, pod, alive, other, faults>>
(* The program in the pod starts again. A process can live on. *)
ProgramRestarts ==
    /\ pod.n \in alive /\ pod.start = 1 /\ Fault("restart") /\ pod' = [pod EXCEPT !.start = 2]
    /\ UNCHANGED <<call, turn, alive, net, other>>
Dead(p) ==
    /\ alive' = alive \ {p}
    /\ call' = [c \in Calls |-> IF call[c].pod = p /\ call[c].proc = "runs" THEN [call[c] EXCEPT !.proc = "over"] ELSE call[c]]
PodDies == pod.n \in alive /\ Fault("pod-dies") /\ Dead(pod.n) /\ UNCHANGED <<turn, pod, net, other>>
StopSandbox ==
    /\ "stop-sandbox" \in World /\ pod.row = "running" /\ pod' = [pod EXCEPT !.row = "stopping"]
    /\ UNCHANGED <<call, turn, alive, net, other, faults>>
IdleStop ==
    /\ "kept" \notin World /\ ~InTurn /\ pod.row = "running"
    /\ \A c \in Calls : Row(c) /\ call[c].pod = pod.n =>
        \/ call[c].end # "pending" /\ (call[c].tree = "exited" \/ (Rule("idle-stops-unknown") /\ call[c].tree = "unknown"))
        \/ call[c].mark /\ Rule("idle-stops-ordered")
    /\ pod' = [pod EXCEPT !.row = "stopping"]
    /\ UNCHANGED <<call, turn, alive, net, other, faults>>
Kill == pod.row = "stopping" /\ pod.n \in alive /\ Dead(pod.n) /\ UNCHANGED <<turn, pod, net, other, faults>>
Confirm ==
    /\ pod.row = "stopping" /\ (Rule("release-is-proof") => pod.n \notin alive)
    /\ pod' = [pod EXCEPT !.row = "stopped"]
    /\ call' = [c \in Calls |-> IF Row(c) /\ call[c].pod = pod.n THEN Heard(c, Close(call[c], "cut", "exited", FALSE)) ELSE call[c]]
    /\ UNCHANGED <<turn, alive, net, other, faults>>
NextPod ==
    /\ turn.state = "model" /\ pod.n < MaxPods
    /\ pod.row = "stopped" \/ (~Rule("next-pod-after") /\ pod.row = "stopping")
    /\ pod' = [n |-> pod.n + 1, row |-> "running", start |-> 1] /\ alive' = alive \cup {pod.n + 1}
    /\ UNCHANGED <<call, turn, net, other, faults>>
(* The next command finds that its pod is gone. *)
FindsLoss ==
    /\ turn.state = "model" /\ net /\ pod.row = "running" /\ pod.n \notin alive
    /\ pod' = [pod EXCEPT !.row = "stopping"]
    /\ UNCHANGED <<call, turn, alive, net, other, faults>>
OtherBegins == ~other /\ ~Locked /\ other' = TRUE /\ UNCHANGED <<call, turn, pod, alive, net, faults>>
OtherEnds == other /\ other' = FALSE /\ UNCHANGED <<call, turn, pod, alive, net, faults>>

Step(c) == \/ Empties(c) \/ PassEndsLeftover(c) \/ OldWorkerOrders(c) \/ LateOrder(c) \/ ClosesUnsent(c) \/ EnderCloses(c) \/ EnderDies(c) \/ GetsResult(c) \/ ClosesItself(c) \/ AnswersWithoutEnd(c) \/ Order(c) \/ Send(c) \/ SendAgain(c) \/ SendsEnd(c) \/ Answer(c) \/ SilenceCloses(c) \/ Tell(c)
           \/ Arrive(c) \/ LoseRequest(c) \/ Finish(c) \/ ProcessEnds(c)
Next == \/ Message \/ Regenerates \/ RefusedForGood \/ LateEnd \/ GateRefuses \/ StartModel \/ ModelEnds \/ Stop \/ SessionEnds \/ Reports \/ Drain \/ TimeLimit \/ Crash
        \/ \E c \in Calls : Step(c)
        \/ NetDown \/ NetUp \/ ProgramRestarts \/ PodDies \/ StopSandbox \/ IdleStop \/ Kill \/ Confirm \/ NextPod \/ FindsLoss
        \/ OtherBegins \/ OtherEnds
Spec == Init /\ [][Next]_vars
(* Nothing that a person does is fair, and no command has to end by itself. *)
Fair == /\ WF_vars(StartModel) /\ WF_vars(ModelEnds) /\ WF_vars(TimeLimit) /\ WF_vars(NetUp) /\ WF_vars(IdleStop)
        /\ WF_vars(Kill) /\ WF_vars(Confirm) /\ WF_vars(OtherEnds)
        /\ \A c \in Calls : WF_vars(Arrive(c)) /\ WF_vars(AnswersWithoutEnd(c)) /\ SF_vars(EnderCloses(c)) /\ WF_vars(PassEndsLeftover(c)) /\ WF_vars(ClosesItself(c)) /\ WF_vars(ClosesUnsent(c)) /\ SF_vars(Answer(c)) /\ SF_vars(SendsEnd(c)) /\ WF_vars(Tell(c))
FairSpec == Spec /\ Fair

--------------------------------------------------------------------------
(* The promises *)
CanStillWrite(c) ==
    \/ call[c].proc = "runs"
    \/ Row(c) /\ call[c].pod \in alive /\ Same(c) /\ call[c].rec = "none"
       /\ (call[c].msg = "flying" \/ (call[c].msg = "none" /\ "late-worker" \in World))
Inv_FolderFreeOnlyWithProof == \A c \in Calls : Row(c) /\ CanStillWrite(c) => Holds(c)
Inv_NeverTwoWriters == other => \A c \in Calls : call[c].proc # "runs"
Inv_PodsNeverWriteTogether == \A c, d \in Calls : call[c].proc = "runs" /\ call[d].proc = "runs" => call[c].pod = call[d].pod
Inv_RunsAtMostOnce == \A c \in Calls : call[c].ran <= 1
Inv_NeverStartedNeverRuns == \A c \in Calls : call[c].end = "never" => call[c].ran = 0 /\ ~CanStillWrite(c)
(* The portal gets the end of each call. Only "it may still run" can be followed by another one, the result. One exception: the call
   closed its own row, and its Worker died before it told the end. *)
Inv_PortalGetsTheEnd == \A c \in Calls :
    LET over == call[c].end \notin {"none", "pending"}
    IN call[c].told \subseteq ({call[c].end} \cup (IF call[c].end = "result" THEN {"cut"} ELSE {})) /\ (over => call[c].told # {} \/ call[c].owed \/ (call[c].itself /\ call[c].missed))
Inv_OnePod == Cardinality(alive) <= 1
(* A result that the pod has is not lost, however long nobody could ask for it: only a pod that is gone or that started again keeps it. *)
Inv_ResultIsKept == \A c \in Calls : call[c].end = "cut" /\ call[c].tree = "exited" /\ call[c].pod \in alive /\ Same(c) => call[c].rec # "result"
(* A turn that starts again does not run its work twice without a word: the model knows each call that the turn ran. *)
Inv_ModelKnowsItsCalls == turn.state = "model" => \A c \in Calls : Row(c) /\ call[c].turn = turn.n => call[c].read # "none"
(* The same for a message that comes again after its turn failed for good, or after the conversation started anew. *)
Inv_ModelKnowsHeldWork == turn.state = "model" => \A c \in Calls : Earlier(c) => call[c].read # "none"
(* A turn failed for good, and its command can have ended when nobody listened. The later turns know it, until the conversation of one
   of them is saved. *)
Inv_ModelKnowsFailedTurn == turn.state = "model" => \A c \in Calls : Row(c) /\ call[c].turn \in turn.lost => call[c].read # "none"
(* A Stop, a time limit and the end of a turn leave the server of another turn alone. *)
Prop_ServersOfOthersStay == [][InTurn => \A c \in Calls : Row(c) /\ call[c].turn # turn.n /\ call[c].end # "pending" => call'[c].mark = call[c].mark]_vars
(* The agent never works beside an older command that it does not know. A server that a finished command left is not meant. *)
Inv_ModelKnowsWhatStillRuns ==
    turn.state = "model" => \A c \in Calls : Row(c) /\ call[c].end # "result" /\ CanStillWrite(c) => call[c].read # "none"
(* No turn tells the agent that a command has ended, or did not run, while it can still write. *)
Inv_NoFalseEnd == \A c \in Calls : call[c].read = "ended" /\ call[c].end # "result" => ~CanStillWrite(c)
(* A command is ended only when somebody ordered it. An orderly stop of a Worker is no order. *)
Inv_OnlyAnOrderEnds == \A c \in Calls : call[c].mark => call[c].wanted
(* A command costs its turn one attempt at the most. *)
Inv_WaitsInVainOnce == \A c \in Calls : call[c].spent <= 1
(* A message gets to the model, or the person stops it. No click, no restart of the sandbox and no further message is needed. *)
Live_MessageReachesModel == (turn.state = "start" /\ turn.attempt = 1) ~> turn.state \in {"model", "idle"}
(* When nothing of a command can write any more, its folder gets free. *)
Live_FolderGetsFree == \A c \in Calls : []<>(~Row(c) \/ CanStillWrite(c) \/ ~Holds(c))
(* An order to end reaches the command, also after an outage. *)
Live_StopArrives == \A c \in Calls : (call[c].wanted /\ ~call[c].stuck) ~> ~CanStillWrite(c)
(* The portal shows an end for it, also when its process lives on, and also when the one who gave the order died. *)
Live_StoppedCommandHasAnEnd == \A c \in Calls : call[c].mark ~> call[c].end # "pending"
(* It then frees its folder, at the latest with its pod. *)
Live_EndedCommandFreesFolder == \A c \in Calls : call[c].wanted ~> ~Holds(c)
(* An ended session leaves nothing that writes, also not a server, although others keep the pod in use. *)
Live_EndedSessionLeavesNothing == \A c \in Calls : (turn.state = "over" /\ ~call[c].stuck) ~> ~CanStillWrite(c)
(* No command stays without an end when no turn waits for it. *)
Live_NoCommandWithoutTurn == \A c \in Calls : []<>(InTurn \/ call[c].end # "pending")
(* The promise that we do NOT make: the last word about a cut command can be "it may still run", also without a Stop. *)
Not_EachCutIsRead == turn.state = "idle" => \A c \in Calls : call[c].end = "cut" /\ call[c].tree = "exited" => call[c].read # "open"
Not_EachEndReachesPortal == \A c \in Calls : call[c].end \notin {"none", "pending"} => call[c].told # {} \/ call[c].owed
Wit_StoppedCommandLivesOn == ~(turn.state = "model" /\ \E c \in Calls : call[c].turn < turn.n /\ call[c].end = "cut" /\ call[c].told = {"cut"}
                                                                          /\ call[c].proc = "runs" /\ call[c].read = "open")
Wit_NamesOutliveAStop == ~(turn.state = "model" /\ turn.n = 3 /\ turn.lost = {1} /\ \E c \in Calls : call[c].turn = 1 /\ call[c].end = "result" /\ call[c].read = "ended")
Wit_ResultAfterOutage == ~\E c \in Calls : call[c].end = "result" /\ faults > 0 /\ turn.attempt = 2
Wit_Empties == \A c \in Calls : ~call[c].empty
Wit_CutThenNextPod == ~(\E c \in Calls : call[c].end = "cut" /\ pod.n = 2 /\ turn.state = "model")
Wit_NewTurnBesideOldCommand == ~(turn.state = "model" /\ \E c \in Calls : call[c].turn < turn.n /\ call[c].proc = "runs")
=============================================================================
