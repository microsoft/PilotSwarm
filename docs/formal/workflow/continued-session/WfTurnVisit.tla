------------------------------ MODULE WfTurnVisit ------------------------------
(***************************************************************************)
(* Issue 584: which visit a turn of a continued agent session works for,   *)
(* and what becomes of a turn that a gate refuses.                         *)
(*                                                                         *)
(* A visit's prompt carries the visit's id. The visit's later turns (a     *)
(* finished wait, a sub-agent's report) carry none. A turn whose visit is  *)
(* decided does not run. One turn passes separate atomic points, and can   *)
(* fail at each: it is taken (one step of the session orchestration), a    *)
(* gate lets it pass or refuses it, turn start commits (cms_turn_start,    *)
(* one transaction), its visit is read, the model runs. A visit is opened  *)
(* in one step and its prompt is sent in another, so a prompt can arrive   *)
(* after a later visit's.                                                  *)
(*                                                                         *)
(* Code: orchestration/{queue,turn,state,lifecycle}.ts (1.0.89),           *)
(* session-proxy.ts runTurn, migrations/workflow-turn-visit-0113.ts,       *)
(* workflow/store.ts readTurnVisit. CORRESPONDENCE-issue584.md maps them.  *)
(*                                                                         *)
(* Not modelled: a decision that commits while a turn is admitted and the  *)
(* visit that runs (WfContinuedSession, i1); Stops; the session's end; the *)
(* retries' limit (OwnedRetry, tf1); the texts of prompts; another         *)
(* session's messages (one                                                 *)
(* in a visit's prompt shares its fate); images and required tools (they   *)
(* go with the turn's envelope); a schedule's own turns; the digest's      *)
(* window and one sub-agent's newer report (DigestWindow, ChildDelivery);  *)
(* a second provider wake (it starts no turn while a turn is owed).        *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    MaxVisit,   \* the state's visits, 1..MaxVisit, in the Workflow store's order
    MaxReport,  \* sub-agents' reports, 1..MaxReport
    MaxWait,    \* bound on finished waits
    MaxFail,    \* bound on failed attempts
    MaxRefuse,  \* bound on refusals
    MaxAgain,   \* bound on prompts delivered twice
    QueueCap,   \* prompts that the session's own queue can hold
    Schedules,  \* TRUE: a turn can set a schedule (cron, cron_at), which wakes its visit
    MaxRegen,   \* bound on context regenerations while a turn is owed
    Workers,    \* "new"; "old": the visit is searched in the prompt records; "mixed": either worker takes a turn
    Split,      \* TRUE: a report behind a visit's prompt makes all of it a system note, so no prompt is recorded
    Hold,       \* "keep": a refused turn is owed as it is; "drop": the code before the fix
    Fault       \* "none", or one protection removed (Faults)

Faults == {"none", "store-last", "join", "drop-reports", "restart-reports", "store-after",
           "queued-leaves-returned", "update-joins-returned", "late-ends-schedule", "silent-loss", "copy-of-waiting",
           "package-in-turn", "package-refused-only", "report-without-timer", "report-reads-first"}

ASSUME {MaxVisit, MaxReport} \subseteq Nat \ {0} /\ {MaxWait, MaxFail, MaxRefuse, MaxAgain, QueueCap, MaxRegen} \subseteq Nat
ASSUME Workers \in {"new", "old", "mixed"} /\ Split \in BOOLEAN /\ Hold \in {"keep", "drop"}
ASSUME Fault \in Faults /\ Schedules \in BOOLEAN

Visits == 1..MaxVisit
Reports == 1..MaxReport
\* A turn: the visits whose prompt it has, the reports in its text, and whether a held turn and an arrival were made one.
Turns == [v : SUBSET Visits, r : SUBSET Reports, j : BOOLEAN]
None == [v |-> {}, r |-> {}, j |-> FALSE]

VARIABLES
    state,      \* [Visits -> {"none", "pending", "decided"}] (workflow_node_executions)
    unsent,     \* visits whose prompt was not sent yet
    queue,      \* the session's queued prompts, in order; each with the reports that were put into it
    digest,     \* reports that wait in the session
    returned,   \* reports that turns which were not run gave back: they start no turn (returnedChildDigest)
    given,      \* history: the reports that were ever given back
    fired,      \* a finished wait has not started its turn
    slot,       \* the owed turn (ownedRetry), a failed or a refused one
    owes,       \* a turn is owed (a wait's turn has no visit and no report, so None can be one)
    gated,      \* a gate's timer holds the owed turn (gateHoldsTurn)
    cur, pc,    \* the turn in flight and where it is: "idle", "gate", "start", "bind", "model"
    old,        \* an older worker has the turn in flight
    stored,     \* sessions.workflow_turn_visit; 0: NULL
    known,      \* visits whose id a prompt record holds
    newest,     \* the visits that the newest such record names
    begun,      \* visits whose prompt's turn has started once
    read,       \* visits whose task the model has read
    told,       \* reports that the model has read
    arrived, waits, fails, refusals, again,
    lost,       \* visits whose prompt the full queue did not take, and whose report is owed (workflowPromptLoss)
    sched,      \* the visit whose schedule is set; 0: none
    delayed,    \* visits that an attempt of the loss report is about to decide; the attempt can be slow, or have lost its lease
    quiet,      \* fault "report-without-timer": a report failed, and nothing makes it again before a turn starts
    refusedTurn,\* the owed turn is a refused one, not a failed one's retry
    pack,       \* the resume package of a new conversation: "none", "session" (it waits for a turn that runs), "turn" (it is
                \* in the owed turn's note), "behind" (a turn of its own brings it, after the owed one), "gone"
    regens,
    credit,     \* events that may start a turn and have not yet
    bad,        \* broken promises
    seen        \* witness: the hard paths taken

storeVars == <<stored, known, newest, begun>>
modelVars == <<read, told>>
counts == <<arrived, waits, fails, refusals, again>>
envV == <<lost, delayed, quiet, sched, pack, regens>>
vars == <<state, unsent, queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, cur, pc, old, storeVars, modelVars, counts, envV, credit, bad, seen>>

Range(q) == {q[i] : i \in DOMAIN q}
Max(S) == CHOOSE x \in S : \A y \in S : y <= x
Pending == {v \in Visits : state[v] = "pending"}

TypeOK ==
    /\ state \in [Visits -> {"none", "pending", "decided"}] /\ unsent \subseteq Visits
    /\ Range(queue) \subseteq Turns /\ {digest, returned, given} \subseteq SUBSET Reports /\ {fired, owes, gated, refusedTurn, quiet, old} \subseteq BOOLEAN
    /\ slot \in Turns /\ cur \in Turns /\ pc \in {"idle", "gate", "start", "bind", "model"}
    /\ stored \in 0..MaxVisit /\ {known, newest, begun, read} \subseteq SUBSET Visits /\ told \subseteq Reports
    /\ arrived \in 0..MaxReport /\ waits \in 0..MaxWait /\ fails \in 0..MaxFail /\ refusals \in 0..MaxRefuse /\ again \in 0..MaxAgain
    /\ {lost, delayed} \subseteq SUBSET Visits /\ sched \in 0..MaxVisit /\ pack \in {"none", "session", "turn", "behind", "gone"} /\ regens \in 0..MaxRegen
    /\ credit \in Nat /\ bad \subseteq {"dropped", "early", "expired", "spin", "left", "unscheduled", "ungrounded", "failedLive"}
    /\ seen \subseteq {"behind", "refused", "refusedRetry", "late", "overHeld", "givenBack", "between", "laterCycle",
                       "takenLate", "queueFull", "copyKnown", "droppedByNew", "keptSchedule", "packageKept", "slowReport", "twoReports"}

Init ==
    /\ state = [v \in Visits |-> "none"] /\ unsent = {} /\ queue = <<>> /\ digest = {} /\ returned = {} /\ given = {} /\ fired = FALSE
    /\ slot = None /\ owes = FALSE /\ gated = FALSE /\ refusedTurn = FALSE /\ cur = None /\ pc = "idle" /\ old = FALSE
    /\ stored = 0 /\ known = {} /\ newest = {} /\ begun = {} /\ read = {} /\ told = {}
    /\ arrived = 0 /\ waits = 0 /\ fails = 0 /\ refusals = 0 /\ again = 0 /\ credit = 0 /\ bad = {} /\ seen = {}
    /\ lost = {} /\ delayed = {} /\ quiet = FALSE /\ sched = 0 /\ pack = "none" /\ regens = 0

-----------------------------------------------------------------------------
(* The Workflow and the sub-agents.                                        *)

\* The controller opens the next visit after the previous one was decided.
Admit(v) ==
    /\ state[v] = "none" /\ \A u \in Visits : u < v => state[u] = "decided"
    /\ state' = [state EXCEPT ![v] = "pending"] /\ unsent' = unsent \cup {v}
    /\ UNCHANGED <<queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, cur, pc, old, storeVars, modelVars, counts, credit, bad, seen, envV>>

\* The agent completes the visit, or its deadline passes.
Decide(v) ==
    /\ state[v] = "pending" /\ state' = [state EXCEPT ![v] = "decided"]
    /\ UNCHANGED <<unsent, queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, cur, pc, old, storeVars, modelVars, counts, credit, bad, seen, envV>>

\* A visit's prompt reaches the session: the waiting reports go into it, but not given-back ones (they wait for a turn), and
\* a gate's wait ends (one try for each arrival). A full queue does not take it: the visit's failure is owed then
\* (reportUnstoredItems, oweWorkflowPromptLoss), unless a turn has started for the visit, whose prompt it has.
Waiting == UNION {t.v : t \in Range(queue)} \cup slot.v
Arrive(v) ==
    IF Len(queue) < QueueCap
    THEN /\ queue' = Append(queue, [v |-> {v}, r |-> digest, j |-> FALSE]) /\ digest' = {}
         /\ gated' = FALSE /\ credit' = credit + 1
         /\ seen' = seen \cup (IF owes /\ gated THEN {"behind"} ELSE {})
         /\ UNCHANGED lost
    ELSE /\ gated' = FALSE /\ lost' = (IF Fault = "silent-loss" \/ v \in begun THEN lost ELSE lost \cup {v})
         /\ seen' = seen \cup {"queueFull"}
         /\ UNCHANGED <<queue, digest, credit>>
Send(v) ==
    /\ v \in unsent /\ unsent' = unsent \ {v} /\ Arrive(v)
    /\ UNCHANGED <<state, returned, given, fired, slot, owes, refusedTurn, cur, pc, old, storeVars, modelVars, counts, delayed, quiet, sched, pack, regens, bad>>
\* The send's answer was lost and it is made again, past the queue's window of known ids. A copy of a prompt that still waits
\* is known all the same (duplicateClientMessageIds). The session reads its messages between turns.
SendAgain(v) ==
    /\ pc = "idle" /\ state[v] # "none" /\ v \notin unsent /\ again < MaxAgain /\ again' = again + 1
    /\ IF v \in Waiting /\ Fault # "copy-of-waiting"
       THEN seen' = seen \cup {"copyKnown"} /\ UNCHANGED <<queue, digest, gated, credit, lost>>
       ELSE Arrive(v)
    /\ UNCHANGED <<state, unsent, returned, given, fired, slot, owes, refusedTurn, cur, pc, old, storeVars, modelVars, arrived, waits, fails, refusals, delayed, quiet, sched, pack, regens, bad>>

\* The report of a lost prompt: an activity attempt starts. It is owed until one is heard, and its own timer makes it again,
\* whatever else the session waits for (queue.ts dequeueOrReportPromptLoss). With "report-reads-first" the attempt looks for
\* a started turn here, before its decision.
Unhandled(v) == state[v] = "pending" /\ stored # v
ReportLoss(v) ==
    /\ v \in lost /\ v \notin delayed /\ ~quiet
    /\ delayed' = (IF Fault = "report-reads-first" /\ ~Unhandled(v) THEN delayed ELSE delayed \cup {v})
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, cur, pc, old, storeVars, modelVars, counts, lost, quiet, sched, pack, regens, credit, bad, seen>>
\* The attempt decides, at any later time, in one transaction with the check that no turn has started for the visit
\* (completeNode, unlessStartedIn). The session hears its answer, or not (a lost lease), and then the report stays owed.
ReportDecides(v) ==
    /\ v \in delayed /\ delayed' = delayed \ {v} /\ lost' \in {lost, lost \ {v}}
    /\ LET decides == state[v] = "pending" /\ (stored # v \/ Fault = "report-reads-first")
       IN /\ state' = (IF decides THEN [state EXCEPT ![v] = "decided"] ELSE state)
          /\ bad' = bad \cup (IF decides /\ v \in begun THEN {"failedLive"} ELSE {})
          /\ seen' = seen \cup (IF state[v] = "pending" /\ stored = v THEN {"slowReport"} ELSE {})
    /\ UNCHANGED <<unsent, queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, cur, pc, old, storeVars, modelVars, counts, quiet, sched, pack, regens, credit>>
\* The attempt fails, and the store did not change.
ReportFails(v) ==
    /\ v \in delayed /\ fails < MaxFail /\ fails' = fails + 1 /\ delayed' = delayed \ {v} /\ quiet' = (Fault = "report-without-timer")
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, cur, pc, old, storeVars, modelVars, arrived, waits, refusals, again, lost, sched, pack, regens, credit, bad, seen>>

\* A context regeneration while a turn is owed (advanceRegenPipeline, the flip).
Regenerate ==
    /\ regens < MaxRegen /\ regens' = regens + 1 /\ pc = "idle" /\ owes /\ pack = "none"
    /\ pack' = CASE Fault = "package-in-turn" -> "turn"
                 [] Fault = "package-refused-only" /\ ~refusedTurn -> "behind"
                 [] OTHER -> "session"
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, cur, pc, old, storeVars, modelVars, counts, lost, delayed, quiet, sched, credit, bad, seen>>

\* A sub-agent reports. The given-back reports stay apart from it. With the "update-joins-returned" fault they become one
\* digest, which a prompt that is queued already does not take.
Report ==
    /\ arrived < MaxReport /\ arrived' = arrived + 1 /\ credit' = credit + 1
    /\ LET joins == Fault = "update-joins-returned"
       IN digest' = digest \cup {arrived + 1} \cup (IF joins THEN returned ELSE {}) /\ returned' = (IF joins THEN {} ELSE returned)
    /\ seen' = seen \cup (IF returned # {} /\ queue # <<>> THEN {"twoReports"} ELSE {})
    /\ UNCHANGED <<state, unsent, given, queue, fired, slot, owes, gated, refusedTurn, cur, pc, old, storeVars, modelVars, waits, fails, refusals, again, bad, envV>>

\* A wait that the agent asked for is over.
WaitEnds ==
    /\ waits < MaxWait /\ ~fired /\ read # {} /\ waits' = waits + 1 /\ fired' = TRUE /\ credit' = credit + 1
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, slot, owes, gated, refusedTurn, cur, pc, old, storeVars, modelVars, arrived, fails, refusals, again, bad, seen, envV>>

-----------------------------------------------------------------------------
(* The session orchestration: what starts next (queue.ts decide).          *)

\* Every turn that starts takes the given-back reports (takeReturnedChildDigest).
Took(queued) == IF queued /\ Fault = "queued-leaves-returned" THEN {} ELSE returned
Begin(t, queued) ==
    /\ cur' = [t EXCEPT !.r = @ \cup Took(queued)] /\ returned' = returned \ Took(queued) /\ quiet' = FALSE
    /\ pc' = "gate" /\ old' \in (IF Workers = "mixed" THEN BOOLEAN ELSE {Workers = "old"})
Ready == pc = "idle" /\ ~gated
restV == <<lost, delayed, sched, pack, regens>>

\* The owed turn goes first. With the "join" fault it takes the next queued prompt with it, as the stash of other sessions.
TakeOwed ==
    /\ Ready /\ owes
    /\ LET joins == Fault = "join" /\ queue # <<>>
       IN  /\ Begin(IF joins THEN [v |-> slot.v \cup Head(queue).v, r |-> slot.r \cup Head(queue).r, j |-> slot.v # {}] ELSE slot, FALSE)
           /\ queue' = IF joins THEN Tail(queue) ELSE queue
    /\ slot' = None /\ owes' = FALSE /\ refusedTurn' = FALSE
    /\ UNCHANGED <<state, unsent, given, digest, fired, gated, storeVars, modelVars, counts, restV, credit, bad, seen>>

\* The first n queued prompts (the queue merges neighbours; MergeRule).
TakeQueued(n) ==
    /\ Ready /\ ~owes /\ n <= Len(queue)
    /\ Begin([v |-> UNION {queue[i].v : i \in 1..n}, r |-> UNION {queue[i].r : i \in 1..n}, j |-> FALSE], TRUE)
    /\ seen' = seen \cup (IF returned # {} THEN {"takenLate"} ELSE {})
    /\ queue' = SubSeq(queue, n + 1, Len(queue)) /\ credit' = IF credit < n THEN 0 ELSE credit - n
    /\ UNCHANGED <<state, unsent, given, digest, fired, slot, owes, gated, refusedTurn, storeVars, modelVars, counts, restV, bad>>

\* A finished wait's turn takes the waiting reports with it.
TakeWait ==
    /\ Ready /\ ~owes /\ queue = <<>> /\ fired /\ fired' = FALSE
    /\ Begin([None EXCEPT !.r = digest], FALSE) /\ digest' = {} /\ credit' = IF credit = 0 THEN 0 ELSE credit - 1
    /\ UNCHANGED <<state, unsent, given, queue, slot, owes, gated, refusedTurn, storeVars, modelVars, counts, restV, bad, seen>>

\* The waiting reports start a turn. The given-back ones do not, but with the "restart-reports" fault.
TakeReports ==
    /\ Ready /\ ~owes /\ queue = <<>> /\ (digest # {} \/ (returned # {} /\ Fault = "restart-reports"))
    /\ Begin([None EXCEPT !.r = digest], FALSE) /\ digest' = {} /\ credit' = IF credit = 0 THEN 0 ELSE credit - 1
    /\ bad' = bad \cup (IF credit = 0 THEN {"spin"} ELSE {})
    /\ UNCHANGED <<state, unsent, given, queue, fired, slot, owes, gated, refusedTurn, storeVars, modelVars, counts, restV, seen>>

\* The gate's timer, "retry now", a workspace change or the provider's wake ends the wait of the refused turn.
GateOpens ==
    /\ pc = "idle" /\ gated /\ gated' = FALSE
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, fired, slot, owes, refusedTurn, cur, pc, old, storeVars, modelVars, counts, credit, bad, seen, envV>>

-----------------------------------------------------------------------------
(* The turn attempt (session-proxy.ts, the runTurn activity).              *)

Idle == cur' = None /\ pc' = "idle" /\ old' = FALSE

\* A gate refuses the turn before its start: nothing of it is recorded.
Refuse ==
    /\ pc = "gate" /\ refusals < MaxRefuse /\ refusals' = refusals + 1 /\ Idle
    /\ IF Hold = "keep" THEN slot' = cur /\ owes' = TRUE /\ gated' = TRUE /\ refusedTurn' = TRUE
       ELSE UNCHANGED <<slot, owes, gated, refusedTurn>>
    /\ seen' = seen \cup (IF cur.v = {} THEN {} ELSE {"refused"}) \cup (IF cur.v # {} /\ fails > 0 THEN {"refusedRetry"} ELSE {})
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, fired, storeVars, modelVars, arrived, waits, fails, again, credit, bad, envV>>
Pass ==
    /\ pc = "gate" /\ pc' = "start"
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, cur, old, storeVars, modelVars, counts, credit, bad, seen, envV>>

\* The prompt record of a turn's start: none when all of the prompt is in the note, and none when one of its ids is known.
RecordedIds(t) == IF (Split /\ t.r # {}) \/ t.v \cap known # {} THEN {} ELSE t.v
\* The ids that turn start gets: the turn's prompt ids; from an older worker, those of the records it passes.
StartIds(t) == IF old /\ Split /\ t.r # {} THEN {} ELSE t.v
Newer(ids) == IF ids = {} THEN stored ELSE IF Fault = "store-last" \/ stored = 0 THEN Max(ids) ELSE Max(ids \cup {stored})

\* Turn start commits. With the "store-after" fault the visit is stored later, by a write of its own.
Start ==
    /\ pc = "start" /\ pc' = "bind"
    /\ stored' = IF Fault = "store-after" THEN stored ELSE Newer(StartIds(cur))
    /\ LET ids == RecordedIds(cur) IN known' = known \cup ids /\ newest' = IF ids # {} THEN ids ELSE newest
    /\ begun' = begun \cup cur.v
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, cur, old, modelVars, counts, credit, bad, seen, envV>>

\* The turn's visit (readTurnVisit): of the visits it names, the open one, else the newest. One that names none works for the
\* stored visit; on an older worker, for the newest record's. 0: none, and such a turn runs.
Pick(ids) == IF ids = {} THEN 0 ELSE IF ids \cap Pending # {} THEN Max(ids \cap Pending) ELSE Max(ids)
Bound == IF cur.v # {} THEN Pick(cur.v) ELSE IF old THEN Pick(newest) ELSE stored
Over == IF Bound = 0 THEN FALSE ELSE state[Bound] # "pending"
Live == Pending \cap begun

\* A turn that is not run ends its own visit's schedule. The schedule belongs to the newest visit that a turn was started for,
\* so a turn that names an earlier visit leaves it (readLaterVisitStarted, resetsWorkflowSchedule).
LateTurn == sched' = IF cur.v # {} /\ stored # Bound /\ stored # 0 /\ Fault # "late-ends-schedule" THEN sched ELSE 0

\* The visit is over: the turn is not run. It gives its reports back, and they start no turn of their own.
NotRun ==
    /\ pc = "bind" /\ Over /\ Idle /\ LateTurn
    /\ pack' = (IF pack = "turn" THEN "gone" ELSE pack) /\ UNCHANGED <<lost, delayed, quiet, regens>>
    /\ LET back == IF Fault = "drop-reports" THEN {} ELSE cur.r
       IN  returned' = returned \cup back /\ given' = given \cup back
    /\ bad' = bad \cup (IF sched' # sched /\ sched \in Pending THEN {"unscheduled"} ELSE {})
                  \cup (IF (cur.v = {} /\ Live # {}) \/ cur.v \cap Pending # {} THEN {"dropped"} ELSE {})
    /\ seen' = seen \cup (IF cur.v # {} /\ Live # {} THEN {"late"} ELSE {})
                    \cup (IF cur.v # {} /\ refusals > 0 THEN {"overHeld"} ELSE {})
                    \cup (IF cur.r # {} THEN {"givenBack"} ELSE {})
                    \cup (IF cur.v = {} THEN {"between"} ELSE {})
                    \cup (IF cur.v # {} /\ sched' # 0 THEN {"keptSchedule"} ELSE {})
                    \cup (IF pack = "session" THEN {"packageKept"} ELSE {})
                    \cup (IF ~old /\ cur.v = {} /\ Live # {} THEN {"droppedByNew"} ELSE {})
    /\ UNCHANGED <<state, unsent, queue, digest, fired, slot, owes, gated, refusedTurn, storeVars, modelVars, counts, credit>>
Bind ==
    /\ pc = "bind" /\ ~Over /\ pc' = "model"
    /\ sched' = (IF cur.v # {} THEN 0 ELSE sched) /\ UNCHANGED <<lost, delayed, quiet, pack, regens>>
    /\ bad' = bad \cup (IF Bound # 0 /\ Bound \notin read \cup cur.v THEN {"early"} ELSE {})
                  \cup (IF returned \cup (digest \cap given) # {} THEN {"left"} ELSE {})
                  \cup (IF pack \in {"gone", "behind"} THEN {"ungrounded"} ELSE {})
                  \cup (IF cur.j /\ \E u \in cur.v \ read : state[u] = "decided" THEN {"expired"} ELSE {})
    /\ seen' = seen \cup (IF cur.v = {} /\ Bound > 1 THEN {"laterCycle"} ELSE {})
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, cur, old, storeVars, modelVars, counts, credit>>

\* The model has run and its conversation is saved. With the "store-after" fault the visit's own write can be lost here.
Finish ==
    /\ pc = "model" /\ Idle /\ read' = read \cup cur.v /\ told' = told \cup cur.r
    /\ sched' \in (IF Schedules /\ Bound # 0 THEN {sched, Bound} ELSE {sched}) /\ pack' = "none" /\ UNCHANGED <<lost, delayed, quiet, regens>>
    /\ stored' \in (IF Fault = "store-after" THEN {stored, Newer(cur.v)} ELSE {stored})
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, fired, slot, owes, gated, refusedTurn, known, newest, begun, counts, credit, bad, seen>>

\* The attempt fails at any point: a store that does not answer, a commit whose answer is lost, a lost worker. Its retry is owed.
Fail ==
    /\ pc # "idle" /\ fails < MaxFail /\ fails' = fails + 1 /\ Idle /\ slot' = cur /\ owes' = TRUE /\ refusedTurn' = FALSE
    /\ UNCHANGED <<state, unsent, queue, digest, returned, given, fired, gated, storeVars, modelVars, arrived, waits, refusals, again, credit, bad, seen, envV>>

Step == TakeOwed \/ TakeQueued(1) \/ TakeQueued(2) \/ TakeWait \/ TakeReports \/ GateOpens
        \/ (\E v \in Visits : ReportLoss(v) \/ ReportDecides(v))
        \/ Pass \/ Start \/ NotRun \/ Bind \/ Finish
Next == (\E v \in Visits : Admit(v) \/ Decide(v) \/ Send(v) \/ SendAgain(v)) \/ Regenerate \/ Report \/ WaitEnds \/ Refuse \/ Fail \/ (\E v \in Visits : ReportFails(v)) \/ Step
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Step) /\ (\A v \in Visits : WF_vars(ReportLoss(v)) /\ SF_vars(ReportDecides(v) /\ lost' # lost)) /\ \A v \in Visits : WF_vars(Send(v))

-----------------------------------------------------------------------------
(* Promises to the person who runs the Workflow.                           *)

\* A turn of a cycle that has started and is not over is never dropped.
Inv_LiveCycleTurnRuns == "dropped" \notin bad
\* A cycle that is not over keeps its task: it is on its way, in a turn, owed, or was read by the model; or its failure is about
\* to be reported.
Inv_TaskNotLost == \A v \in Pending : v \in lost \cup unsent \cup UNION {t.v : t \in Range(queue)} \cup cur.v \cup slot.v \cup read
\* No turn works for a cycle before the model has that cycle's task.
Inv_NoTurnBeforeTask == "early" \notin bad
\* A task that was held until its cycle was over never runs in a later cycle's turn. (Two prompts that wait in the queue
\* start one turn, with or without a gate: MergeRule.)
Inv_NoExpiredTask == "expired" \notin bad
\* A report is in exactly one place, and the last one is the model: it is never lost and never told twice.
Places(r) == (IF r \in digest THEN 1 ELSE 0) + (IF r \in returned THEN 1 ELSE 0) + Cardinality({i \in DOMAIN queue : r \in queue[i].r}) + (IF r \in cur.r THEN 1 ELSE 0)
             + (IF r \in slot.r THEN 1 ELSE 0) + (IF r \in told THEN 1 ELSE 0)
Inv_ReportOnce == \A r \in 1..arrived : Places(r) = 1
\* A session between two cycles does not start turns that are not run, one after another, with no event to start them.
Inv_NoSpin == "spin" \notin bad
\* When a turn runs, it has every report that a turn which was not run gave back, also when another report came since.
Inv_RunningTurnTakesReports == "left" \notin bad
\* No turn of another cycle removes the schedule of a cycle that is not over.
Inv_LiveScheduleKept == "unscheduled" \notin bad
\* A cycle's prompt waits in one place only, whatever is delivered again: its task does not run again behind itself.
Inv_OneCopyWaits == \A v \in Visits : Cardinality({i \in DOMAIN queue : v \in queue[i].v}) + (IF v \in slot.v THEN 1 ELSE 0)
                                      + (IF v \in cur.v THEN 1 ELSE 0) <= 1
\* The first turn that runs in a new conversation brings the resume package.
Inv_PackageDelivered == "ungrounded" \notin bad
\* The report of a lost prompt never fails a cycle that a turn has started for, however late the report decides.
Inv_LossReportSparesStarted == "failedLive" \notin bad
\* The stored visit never moves back.
Prop_StoredForward == [][stored' >= stored]_stored
\* A cycle's task reaches the model, or the cycle is over.
Prop_TaskReachesModel == \A v \in Visits : (state[v] = "pending") ~> (v \in read \/ state[v] = "decided")

\* Witnesses: every hard path in one behaviour.
W_HardPaths2 == ~({"takenLate", "twoReports", "copyKnown", "keptSchedule", "late", "givenBack"} \subseteq seen)
\* A new worker drops a live cycle's turn, because an older worker started the cycle and stored no visit for it.
W_NewWorkerDrops == "droppedByNew" \notin seen
W_SlowReport == "slowReport" \notin seen
W_HardPaths3 == ~({"queueFull", "packageKept", "overHeld"} \subseteq seen)
W_HardPaths == ~({"behind", "refused", "refusedRetry", "late", "overHeld", "givenBack", "between", "laterCycle"} \subseteq seen)
=============================================================================
