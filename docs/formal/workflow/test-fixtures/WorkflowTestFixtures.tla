------------------------ MODULE WorkflowTestFixtures ------------------------
EXTENDS Naturals, Integers, Sequences, FiniteSets, TLC

CONSTANTS Mode, Admission, Scopes, ScopeKind, Granted, Identical, Seeded,
          ErrorFirst, MaxCrash, Fault

Execs == 1..Scopes
Numbers == 1..3
Keys == Execs \X Numbers
None == [owner |-> 0, state |-> 0, visit |-> 0, logical |-> 0, tool |-> "none", args |-> 0,
         value |-> <<0, 0, "none">>]
State(e) == IF ScopeKind = "states" THEN e ELSE 1
Visit(e) == IF ScopeKind = "visits" THEN e ELSE 1
Tool(p) == IF Identical \/ p = 1 THEN "read" ELSE "audit"
ValidMode(m) == m \in {"legacy", "admitted"}
Number(m, p) == p + IF Granted /\ m = "legacy" THEN 1 ELSE 0
Reply(e, p) == <<e, p, IF ErrorFirst /\ p = 1 THEN "error" ELSE "success">>
Record(e, p) == [owner |-> e, state |-> State(e), visit |-> Visit(e), logical |-> p, tool |-> Tool(p), args |-> 1,
                 value |-> Reply(e, p)]
EmptyRows == [k \in Keys |-> None]
SeedRows == [k \in Keys |->
    IF k[2] \in {Number(Admission, 1), Number(Admission, 2)}
    THEN Record(k[1], k[2] - IF Granted /\ Admission = "legacy" THEN 1 ELSE 0)
    ELSE None]

\* Two list entries per specificity tier, least specific first. Their values
\* differ, so list-order ties and non-consumption are observable.
Tier(i) == (i - 1) \div 2
Fixture(i) == [arg |-> (Tier(i) \div 8) % 2, visit |-> (Tier(i) \div 4) % 2,
               state |-> (Tier(i) \div 2) % 2, call |-> Tier(i) % 2]
Matches(f, q) ==
    /\ q.tool = 1
    /\ \A field \in {"arg", "visit", "state", "call"}:
        f[field] = 0 \/ f[field] = q[field]
Score(f) == IF Fault = "state-first"
           THEN 8*f.state + 4*f.call + 2*f.arg + f.visit
           ELSE 8*f.arg + 4*f.visit + 2*f.state + f.call
Better(a, b) ==
    \/ a.arg > b.arg
    \/ a.arg = b.arg /\ a.visit > b.visit
    \/ a.arg = b.arg /\ a.visit = b.visit /\ a.state > b.state
    \/ a.arg = b.arg /\ a.visit = b.visit /\ a.state = b.state /\ a.call > b.call
Eligible(q, ceiling) == {i \in 1..32: Tier(i) <= ceiling /\ Matches(Fixture(i), q)}
FirstBest(candidates) ==
    IF candidates = {} THEN 0
    ELSE CHOOSE i \in candidates:
        \A j \in candidates: Score(Fixture(i)) > Score(Fixture(j))
          \/ (Score(Fixture(i)) = Score(Fixture(j)) /\ i <= j)
Oracle(q, ceiling) ==
    LET candidates == Eligible(q, ceiling) IN
    IF candidates = {} THEN 0
    ELSE CHOOSE i \in candidates:
        \A j \in candidates: Better(Fixture(i), Fixture(j))
          \/ (Fixture(i) = Fixture(j) /\ i <= j)

VARIABLES
    admitted, rows,                 \* immutable admission; durable interception transactions
    worker, pc, pos, count, pending, crashes, \* worker-local script attempts
    wrongAnswer, mismatch, wrongId, crossScope, enteredInvalid, crashCommitted, \* history, read by no action
    query, ceiling, selection, selected, reused \* pure matcher exercise

durable == <<admitted, rows>>
work == <<worker, pc, pos, count, pending, crashes>>
history == <<wrongAnswer, mismatch, wrongId, crossScope, enteredInvalid, crashCommitted>>
matcher == <<query, ceiling, selection, selected, reused>>
vars == <<durable, work, history, matcher>>
Key(e, n) == <<IF Fault = "shared-scope" THEN 1 ELSE e, n>>

Init ==
    /\ admitted = Admission
    /\ rows = IF Seeded /\ ValidMode(Admission) THEN SeedRows ELSE EmptyRows
    /\ worker = "admitted"
    /\ pc = [e \in Execs |-> "load"]
    /\ pos = [e \in Execs |-> 1]
    /\ count = [e \in Execs |-> 0]
    /\ pending = [e \in Execs |-> None]
    /\ crashes = 0
    /\ wrongAnswer = FALSE /\ mismatch = FALSE /\ wrongId = FALSE
    /\ crossScope = FALSE /\ enteredInvalid = FALSE /\ crashCommitted = FALSE
    /\ query \in (IF Mode = "selection"
                 THEN [arg: 0..2, visit: 0..2, state: 1..2, call: 0..2, tool: 1..2]
                 ELSE {[arg |-> 1, visit |-> 1, state |-> 1, call |-> 1, tool |-> 1]})
    /\ ceiling \in (IF Mode = "selection" THEN 0..15 ELSE {15})
    /\ selection = 0 /\ selected = 0 /\ reused = 0

Load(e) ==
    /\ pc[e] = "load"
    /\ pc' = [pc EXCEPT ![e] = IF ValidMode(admitted) \/ Fault = "default-invalid" THEN "pre-refusal" ELSE "refused"]
    /\ UNCHANGED <<durable, worker, pos, count, pending, crashes, history, matcher>>

\* Control tools, ungranted calls without fixtures, and argument validation
\* fail before counting in both generations.
PreRefusal(e) ==
    /\ pc[e] = "pre-refusal"
    /\ pc' = [pc EXCEPT ![e] = "oversize"]
    /\ count' = [count EXCEPT ![e] = IF Fault = "count-refusal" THEN @ + 1 ELSE @]
    /\ UNCHANGED <<durable, worker, pos, pending, crashes, history, matcher>>

Oversize(e) ==
    /\ pc[e] = "oversize"
    /\ LET mode == IF Fault = "worker-gate" THEN worker
                   ELSE IF Fault = "pre-fix" THEN "admitted" ELSE admitted IN
       count' = [count EXCEPT ![e] = @ + IF Granted /\ mode = "legacy" THEN 1 ELSE 0]
    /\ pc' = [pc EXCEPT ![e] = "call"]
    /\ UNCHANGED <<durable, worker, pos, pending, crashes, history, matcher>>

\* The store transaction commits before the activity/script receives its result.
\* Existing records win; another tool or arguments is a mismatch, never a reply.
CommitCall(e) ==
    /\ pc[e] = "call"
    /\ count[e] < 3
    /\ LET n == count[e] + 1
           k == Key(e, n)
           previous == rows[k]
           same == IF previous = None THEN TRUE
                   ELSE previous.tool = Tool(pos[e]) /\ previous.args = 1
           answer == IF previous = None THEN Record(e, pos[e]) ELSE previous
       IN /\ rows' = IF previous = None THEN [rows EXCEPT ![k] = answer] ELSE rows
          /\ pending' = [pending EXCEPT ![e] = IF same THEN answer ELSE None]
          /\ mismatch' = (mismatch \/ ~same)
          /\ wrongId' = (wrongId \/ n # Number(admitted, pos[e]))
          /\ crossScope' = (crossScope \/ (same /\ answer.owner # e))
    /\ count' = [count EXCEPT ![e] = @ + 1]
    /\ pc' = [pc EXCEPT ![e] = "ack"]
    /\ enteredInvalid' = (enteredInvalid \/ ~ValidMode(admitted))
    /\ UNCHANGED <<admitted, worker, pos, crashes, wrongAnswer, crashCommitted, matcher>>

Ack(e) ==
    /\ pc[e] = "ack"
    /\ wrongAnswer' = (wrongAnswer \/
         IF pending[e] = None THEN FALSE ELSE pending[e].value # Reply(e, pos[e]))
    /\ pc' = [pc EXCEPT ![e] = IF pos[e] = 2 \/ pending[e] = None THEN "done" ELSE "call"]
    /\ pos' = [pos EXCEPT ![e] = @ + 1]
    /\ UNCHANGED <<durable, worker, count, pending, crashes, mismatch, wrongId,
                   crossScope, enteredInvalid, crashCommitted, matcher>>

\* Redelivery restarts the script with local counters reset, not durable rows.
\* The next worker's default is deliberately allowed to differ.
Crash(e) ==
    /\ pc[e] \in {"pre-refusal", "oversize", "call", "ack"}
    /\ crashes < MaxCrash
    /\ crashes' = crashes + 1
    /\ worker' \in {"legacy", "admitted"}
    /\ pc' = [pc EXCEPT ![e] = "load"]
    /\ pos' = [pos EXCEPT ![e] = 1]
    /\ count' = [count EXCEPT ![e] = 0]
    /\ pending' = [pending EXCEPT ![e] = None]
    /\ crashCommitted' = (crashCommitted \/ pc[e] = "ack")
    /\ UNCHANGED <<durable, wrongAnswer, mismatch, wrongId, crossScope, enteredInvalid, matcher>>

Select ==
    /\ selection < 2
    /\ LET candidates == Eligible(query, ceiling)
           remaining == IF Fault = "consume" /\ selection = 1
                        THEN candidates \ {selected} ELSE candidates
           chosen == FirstBest(remaining)
       IN /\ selected' = IF selection = 0 THEN chosen ELSE selected
          /\ reused' = IF selection = 1 THEN chosen ELSE reused
    /\ selection' = selection + 1
    /\ UNCHANGED <<durable, work, history, query, ceiling>>

Idle == UNCHANGED vars
Next == (IF Mode = "selection" THEN Select
         ELSE \E e \in Execs: Load(e) \/ PreRefusal(e) \/ Oversize(e) \/ CommitCall(e) \/ Ack(e) \/ Crash(e))
        \/ Idle
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ admitted \in {"legacy", "admitted", "unknown", "missing"}
    /\ worker \in {"legacy", "admitted"}
    /\ pc \in [Execs -> {"load", "pre-refusal", "oversize", "call", "ack", "done", "refused"}]
    /\ count \in [Execs -> 0..3] /\ pos \in [Execs -> 1..3]
    /\ DOMAIN rows = Keys /\ crashes \in 0..MaxCrash
    /\ wrongAnswer \in BOOLEAN /\ mismatch \in BOOLEAN /\ wrongId \in BOOLEAN
    /\ crossScope \in BOOLEAN /\ enteredInvalid \in BOOLEAN /\ crashCommitted \in BOOLEAN
    /\ selection \in 0..2 /\ selected \in 0..32 /\ reused \in 0..32
AdmissionStable == admitted = Admission
StableCallIds == ~wrongId
NoWrongAnswer == ~wrongAnswer
NoMismatch == ~mismatch
ScopeIsolation == ~crossScope
FailClosed == ~enteredInvalid
SelectorPriority == selection >= 1 => selected = Oracle(query, ceiling)
FixtureReuse == selection = 2 => reused = selected
WCrashAfterCommit == ~(crashCommitted /\ \E e \in Execs: pc[e] = "done")
WRefused == ~(\E e \in Execs: pc[e] = "refused")
=============================================================================
