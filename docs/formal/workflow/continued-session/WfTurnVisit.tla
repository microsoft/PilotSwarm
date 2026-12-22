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
(* retries' limit (OwnedRetry, tf1); the texts of prompts; a report whose  *)
(* data copy the queue drops for its size; another session's messages (one *)
(* in a visit's prompt shares its fate); images and required tools (they   *)
(* go with the turn's envelope); a context regeneration.                   *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    MaxVisit,   \* the state's visits, 1..MaxVisit, in the Workflow store's order
    MaxReport,  \* sub-agents' reports, 1..MaxReport
    MaxWait,    \* bound on finished waits
    MaxFail,    \* bound on failed attempts
    MaxRefuse,  \* bound on refusals
    MaxAgain,   \* bound on prompts delivered twice
    Workers,    \* "new"; "old": the visit is searched in the prompt records; "mixed": either worker takes a turn
    Split,      \* TRUE: a report behind a visit's prompt makes all of it a system note, so no prompt is recorded
    Hold,       \* "keep": a refused turn is owed as it is; "drop": the code before the fix
    Fault       \* "none", "store-last", "join", "drop-reports", "restart-reports", "store-after"

ASSUME {MaxVisit, MaxReport} \subseteq Nat \ {0} /\ {MaxWait, MaxFail, MaxRefuse, MaxAgain} \subseteq Nat
ASSUME Workers \in {"new", "old", "mixed"} /\ Split \in BOOLEAN /\ Hold \in {"keep", "drop"}
ASSUME Fault \in {"none", "store-last", "join", "drop-reports", "restart-reports", "store-after"}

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
    parked,     \* the waiting reports were given back: they start no turn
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
    credit,     \* events that may start a turn and have not yet
    bad,        \* broken promises
    seen        \* witness: the hard paths taken

storeVars == <<stored, known, newest, begun>>
modelVars == <<read, told>>
counts == <<arrived, waits, fails, refusals, again>>
vars == <<state, unsent, queue, digest, parked, fired, slot, owes, gated, cur, pc, old, storeVars, modelVars, counts, credit, bad, seen>>

Range(q) == {q[i] : i \in DOMAIN q}
Max(S) == CHOOSE x \in S : \A y \in S : y <= x
Pending == {v \in Visits : state[v] = "pending"}

TypeOK ==
    /\ state \in [Visits -> {"none", "pending", "decided"}] /\ unsent \subseteq Visits
    /\ Range(queue) \subseteq Turns /\ digest \subseteq Reports /\ {parked, fired, owes, gated, old} \subseteq BOOLEAN
    /\ slot \in Turns /\ cur \in Turns /\ pc \in {"idle", "gate", "start", "bind", "model"}
    /\ stored \in 0..MaxVisit /\ {known, newest, begun, read} \subseteq SUBSET Visits /\ told \subseteq Reports
    /\ arrived \in 0..MaxReport /\ waits \in 0..MaxWait /\ fails \in 0..MaxFail /\ refusals \in 0..MaxRefuse /\ again \in 0..MaxAgain
    /\ credit \in Nat /\ bad \subseteq {"dropped", "early", "expired", "spin"}
    /\ seen \subseteq {"behind", "refused", "refusedRetry", "late", "overHeld", "givenBack", "between", "laterCycle"}

Init ==
    /\ state = [v \in Visits |-> "none"] /\ unsent = {} /\ queue = <<>> /\ digest = {} /\ parked = FALSE /\ fired = FALSE
    /\ slot = None /\ owes = FALSE /\ gated = FALSE /\ cur = None /\ pc = "idle" /\ old = FALSE
    /\ stored = 0 /\ known = {} /\ newest = {} /\ begun = {} /\ read = {} /\ told = {}
    /\ arrived = 0 /\ waits = 0 /\ fails = 0 /\ refusals = 0 /\ again = 0 /\ credit = 0 /\ bad = {} /\ seen = {}

-----------------------------------------------------------------------------
(* The Workflow and the sub-agents.                                        *)

\* The controller opens the next visit after the previous one was decided.
Admit(v) ==
    /\ state[v] = "none" /\ \A u \in Visits : u < v => state[u] = "decided"
    /\ state' = [state EXCEPT ![v] = "pending"] /\ unsent' = unsent \cup {v}
    /\ UNCHANGED <<queue, digest, parked, fired, slot, owes, gated, cur, pc, old, storeVars, modelVars, counts, credit, bad, seen>>

\* The agent completes the visit, or its deadline passes.
Decide(v) ==
    /\ state[v] = "pending" /\ state' = [state EXCEPT ![v] = "decided"]
    /\ UNCHANGED <<unsent, queue, digest, parked, fired, slot, owes, gated, cur, pc, old, storeVars, modelVars, counts, credit, bad, seen>>

\* A visit's prompt reaches the session: the waiting reports go into it, and a gate's wait ends (one try for each arrival).
Arrive(v) ==
    /\ queue' = Append(queue, [v |-> {v}, r |-> digest, j |-> FALSE]) /\ digest' = {} /\ parked' = FALSE
    /\ gated' = FALSE /\ credit' = credit + 1
    /\ seen' = seen \cup (IF owes /\ gated THEN {"behind"} ELSE {})
Send(v) ==
    /\ v \in unsent /\ unsent' = unsent \ {v} /\ Arrive(v)
    /\ UNCHANGED <<state, fired, slot, owes, cur, pc, old, storeVars, modelVars, counts, bad>>
\* The send's answer was lost and it is made again, past the queue's window of known ids.
SendAgain(v) ==
    /\ state[v] # "none" /\ v \notin unsent /\ again < MaxAgain /\ again' = again + 1 /\ Arrive(v)
    /\ UNCHANGED <<state, unsent, fired, slot, owes, cur, pc, old, storeVars, modelVars, arrived, waits, fails, refusals, bad>>

\* A sub-agent reports. A new report takes the parked ones with it.
Report ==
    /\ arrived < MaxReport /\ arrived' = arrived + 1 /\ digest' = digest \cup {arrived + 1} /\ parked' = FALSE /\ credit' = credit + 1
    /\ UNCHANGED <<state, unsent, queue, fired, slot, owes, gated, cur, pc, old, storeVars, modelVars, waits, fails, refusals, again, bad, seen>>

\* A wait that the agent asked for is over.
WaitEnds ==
    /\ waits < MaxWait /\ ~fired /\ read # {} /\ waits' = waits + 1 /\ fired' = TRUE /\ credit' = credit + 1
    /\ UNCHANGED <<state, unsent, queue, digest, parked, slot, owes, gated, cur, pc, old, storeVars, modelVars, arrived, fails, refusals, again, bad, seen>>

-----------------------------------------------------------------------------
(* The session orchestration: what starts next (queue.ts decide).          *)

Begin(t) == cur' = t /\ pc' = "gate" /\ old' \in (IF Workers = "mixed" THEN BOOLEAN ELSE {Workers = "old"})
Ready == pc = "idle" /\ ~gated

\* The owed turn goes first. With the "join" fault it takes the next queued prompt with it, as the stash of other sessions.
TakeOwed ==
    /\ Ready /\ owes
    /\ LET joins == Fault = "join" /\ queue # <<>>
       IN  /\ Begin(IF joins THEN [v |-> slot.v \cup Head(queue).v, r |-> slot.r \cup Head(queue).r, j |-> slot.v # {}] ELSE slot)
           /\ queue' = IF joins THEN Tail(queue) ELSE queue
    /\ slot' = None /\ owes' = FALSE
    /\ UNCHANGED <<state, unsent, digest, parked, fired, gated, storeVars, modelVars, counts, credit, bad, seen>>

\* The first n queued prompts (the queue merges neighbours; MergeRule).
TakeQueued(n) ==
    /\ Ready /\ ~owes /\ n <= Len(queue)
    /\ Begin([v |-> UNION {queue[i].v : i \in 1..n}, r |-> UNION {queue[i].r : i \in 1..n}, j |-> FALSE])
    /\ queue' = SubSeq(queue, n + 1, Len(queue)) /\ credit' = IF credit < n THEN 0 ELSE credit - n
    /\ UNCHANGED <<state, unsent, digest, parked, fired, slot, owes, gated, storeVars, modelVars, counts, bad, seen>>

\* A finished wait's turn takes the waiting reports with it.
TakeWait ==
    /\ Ready /\ ~owes /\ queue = <<>> /\ fired /\ fired' = FALSE
    /\ Begin([None EXCEPT !.r = digest]) /\ digest' = {} /\ parked' = FALSE /\ credit' = IF credit = 0 THEN 0 ELSE credit - 1
    /\ UNCHANGED <<state, unsent, queue, slot, owes, gated, storeVars, modelVars, counts, bad, seen>>

\* The waiting reports start a turn, unless they were given back.
TakeReports ==
    /\ Ready /\ ~owes /\ queue = <<>> /\ digest # {} /\ (~parked \/ Fault = "restart-reports")
    /\ Begin([None EXCEPT !.r = digest]) /\ digest' = {} /\ parked' = FALSE /\ credit' = IF credit = 0 THEN 0 ELSE credit - 1
    /\ bad' = bad \cup (IF credit = 0 THEN {"spin"} ELSE {})
    /\ UNCHANGED <<state, unsent, queue, fired, slot, owes, gated, storeVars, modelVars, counts, seen>>

\* The gate's timer, "retry now", a workspace change or the provider's wake ends the wait of the refused turn.
GateOpens ==
    /\ pc = "idle" /\ gated /\ gated' = FALSE
    /\ UNCHANGED <<state, unsent, queue, digest, parked, fired, slot, owes, cur, pc, old, storeVars, modelVars, counts, credit, bad, seen>>

-----------------------------------------------------------------------------
(* The turn attempt (session-proxy.ts, the runTurn activity).              *)

Idle == cur' = None /\ pc' = "idle" /\ old' = FALSE

\* A gate refuses the turn before its start: nothing of it is recorded.
Refuse ==
    /\ pc = "gate" /\ refusals < MaxRefuse /\ refusals' = refusals + 1 /\ Idle
    /\ IF Hold = "keep" THEN slot' = cur /\ owes' = TRUE /\ gated' = TRUE
       ELSE UNCHANGED <<slot, owes, gated>>
    /\ seen' = seen \cup (IF cur.v = {} THEN {} ELSE {"refused"}) \cup (IF cur.v # {} /\ fails > 0 THEN {"refusedRetry"} ELSE {})
    /\ UNCHANGED <<state, unsent, queue, digest, parked, fired, storeVars, modelVars, arrived, waits, fails, again, credit, bad>>
Pass ==
    /\ pc = "gate" /\ pc' = "start"
    /\ UNCHANGED <<state, unsent, queue, digest, parked, fired, slot, owes, gated, cur, old, storeVars, modelVars, counts, credit, bad, seen>>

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
    /\ UNCHANGED <<state, unsent, queue, digest, parked, fired, slot, owes, gated, cur, old, modelVars, counts, credit, bad, seen>>

\* The turn's visit (readTurnVisit): of the visits it names, the open one, else the newest. One that names none works for the
\* stored visit; on an older worker, for the newest record's. 0: none, and such a turn runs.
Pick(ids) == IF ids = {} THEN 0 ELSE IF ids \cap Pending # {} THEN Max(ids \cap Pending) ELSE Max(ids)
Bound == IF cur.v # {} THEN Pick(cur.v) ELSE IF old THEN Pick(newest) ELSE stored
Over == IF Bound = 0 THEN FALSE ELSE state[Bound] # "pending"
Live == Pending \cap begun

\* The visit is over: the turn is not run. It gives its reports back, and they start no turn of their own.
NotRun ==
    /\ pc = "bind" /\ Over /\ Idle
    /\ LET back == IF Fault = "drop-reports" THEN {} ELSE cur.r
       IN  digest' = digest \cup back /\ parked' = (IF digest = {} THEN back # {} ELSE parked)
    /\ bad' = bad \cup (IF (cur.v = {} /\ Live # {}) \/ cur.v \cap Pending # {} THEN {"dropped"} ELSE {})
    /\ seen' = seen \cup (IF cur.v # {} /\ Live # {} THEN {"late"} ELSE {})
                    \cup (IF cur.v # {} /\ refusals > 0 THEN {"overHeld"} ELSE {})
                    \cup (IF cur.r # {} THEN {"givenBack"} ELSE {})
                    \cup (IF cur.v = {} THEN {"between"} ELSE {})
    /\ UNCHANGED <<state, unsent, queue, fired, slot, owes, gated, storeVars, modelVars, counts, credit>>
Bind ==
    /\ pc = "bind" /\ ~Over /\ pc' = "model"
    /\ bad' = bad \cup (IF Bound # 0 /\ Bound \notin read \cup cur.v THEN {"early"} ELSE {})
                  \cup (IF cur.j /\ \E u \in cur.v \ read : state[u] = "decided" THEN {"expired"} ELSE {})
    /\ seen' = seen \cup (IF cur.v = {} /\ Bound > 1 THEN {"laterCycle"} ELSE {})
    /\ UNCHANGED <<state, unsent, queue, digest, parked, fired, slot, owes, gated, cur, old, storeVars, modelVars, counts, credit>>

\* The model has run and its conversation is saved. With the "store-after" fault the visit's own write can be lost here.
Finish ==
    /\ pc = "model" /\ Idle /\ read' = read \cup cur.v /\ told' = told \cup cur.r
    /\ stored' \in (IF Fault = "store-after" THEN {stored, Newer(cur.v)} ELSE {stored})
    /\ UNCHANGED <<state, unsent, queue, digest, parked, fired, slot, owes, gated, known, newest, begun, counts, credit, bad, seen>>

\* The attempt fails at any point: a store that does not answer, a commit whose answer is lost, a lost worker. Its retry is owed.
Fail ==
    /\ pc # "idle" /\ fails < MaxFail /\ fails' = fails + 1 /\ Idle /\ slot' = cur /\ owes' = TRUE
    /\ UNCHANGED <<state, unsent, queue, digest, parked, fired, gated, storeVars, modelVars, arrived, waits, refusals, again, credit, bad, seen>>

Step == TakeOwed \/ TakeQueued(1) \/ TakeQueued(2) \/ TakeWait \/ TakeReports \/ GateOpens
        \/ Pass \/ Start \/ NotRun \/ Bind \/ Finish
Next == (\E v \in Visits : Admit(v) \/ Decide(v) \/ Send(v) \/ SendAgain(v)) \/ Report \/ WaitEnds \/ Refuse \/ Fail \/ Step
Spec == Init /\ [][Next]_vars
LiveSpec == Spec /\ WF_vars(Step) /\ \A v \in Visits : WF_vars(Send(v))

-----------------------------------------------------------------------------
(* Promises to the person who runs the Workflow.                           *)

\* A turn of a cycle that has started and is not over is never dropped.
Inv_LiveCycleTurnRuns == "dropped" \notin bad
\* A cycle that is not over keeps its task: it is on its way, in a turn, owed, or was read by the model.
Inv_TaskNotLost == \A v \in Pending : v \in unsent \cup UNION {t.v : t \in Range(queue)} \cup cur.v \cup slot.v \cup read
\* No turn works for a cycle before the model has that cycle's task.
Inv_NoTurnBeforeTask == "early" \notin bad
\* A task that was held until its cycle was over never runs in a later cycle's turn. (Two prompts that wait in the queue
\* start one turn, with or without a gate: MergeRule.)
Inv_NoExpiredTask == "expired" \notin bad
\* A report is in exactly one place, and the last one is the model: it is never lost and never told twice.
Places(r) == (IF r \in digest THEN 1 ELSE 0) + Cardinality({i \in DOMAIN queue : r \in queue[i].r}) + (IF r \in cur.r THEN 1 ELSE 0)
             + (IF r \in slot.r THEN 1 ELSE 0) + (IF r \in told THEN 1 ELSE 0)
Inv_ReportOnce == \A r \in 1..arrived : Places(r) = 1
\* A session between two cycles does not start turns that are not run, one after another, with no event to start them.
Inv_NoSpin == "spin" \notin bad
\* The stored visit never moves back.
Prop_StoredForward == [][stored' >= stored]_stored
\* A cycle's task reaches the model, or the cycle is over.
Prop_TaskReachesModel == \A v \in Visits : (state[v] = "pending") ~> (v \in read \/ state[v] = "decided")

\* Witness: every hard path in one behaviour.
W_HardPaths == ~({"behind", "refused", "refusedRetry", "late", "overHeld", "givenBack", "between", "laterCycle"} \subseteq seen)
=============================================================================
