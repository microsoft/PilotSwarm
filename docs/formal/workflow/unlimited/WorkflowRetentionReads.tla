--------------------- MODULE WorkflowRetentionReads ---------------------
(* Same serial admissions with and without retention. Full is an implicit
   immutable journal; rows is the implementation. Visit i emits i. State
   A runs rarely (1 and 5), B on every other visit. A sender consumes one
   input at B's second visit. Times straddle the rate and dedupe cutoffs.
   The sender can be another Workflow: until Heard, its send is undecided,
   and it sends the same input again.
   Not modelled: payload encoding, other senders, helpers or lock order.
   WorkflowUnlimitedRetention checks helper deletion and transaction races. *)
EXTENDS Naturals, FiniteSets
CONSTANTS Kind, Fault
VARIABLE s
Max == 7
Clock == {0,599,600,86399,86400,86401}
Full == 1..s.n
Nodes == {"A","B"}
Node(i) == IF i \in {1,5} THEN "A" ELSE "B"
Visits(h,k) == {i \in h : Node(i) = k}
Ordinal(i) == Cardinality(Visits(1..i,Node(i)))
Newest(h) == IF h = {} THEN 0 ELSE CHOOSE i \in h : \A j \in h : i >= j
Oldest(h) == IF h = {} THEN 0 ELSE CHOOSE i \in h : \A j \in h : i <= j
(* A failed visit carries a predecessor but has no business output pin. *)
Business(i) == Kind # "clock" \/ i # 3
Output(h,k) == Newest({i \in Visits(h,k) : Business(i)})
Deadline(h,k) == IF Kind = "receive" THEN Oldest(Visits(h,k)) ELSE 0
Route(h) == IF Output(h,"A") % 2 = 1 THEN "odd" ELSE "even"
Revision(i) == IF i > s.change THEN 1 ELSE 0
Current == IF s.change = Max+1 THEN 0 ELSE 1
Sent == Kind = "receive" /\ s.n >= 3
Reply(receipt) == IF receipt THEN "replayed" ELSE "new"
RateLimited(receipt) == receipt /\ s.age < 600

(* Only root scope is legal here. Commit the highest deleted ordinal per
   state with its deletion, even when a later batch removes an older pin. *)
AdvanceFloor(del,k) ==
    LET prev == s.floor[k]
        batch == Newest({Ordinal(i) : i \in Visits(del,k)})
    IN IF Fault = "split-floor" THEN prev
       ELSE IF Fault = "replace-floor" /\ batch > 0 THEN batch
       ELSE IF batch > prev THEN batch ELSE prev

(* One locked lookup. A retained receipt wins even below the floor. *)
Lookup(i) ==
    LET stale == Ordinal(i) <= s.floor[Node(i)]
        pred == IF s.fk[i] # 0 THEN s.fk[i] ELSE s.original[i]
    IN CASE Fault = "floor-first" /\ stale -> "stale"
         [] OTHER -> IF i \in s.rows THEN (IF pred = i-1 THEN "receipt" ELSE "mismatch")
                     ELSE IF stale /\ Fault # "row-only" THEN "stale" ELSE "insert"

Init ==
    s = [n |-> 0, rows |-> {}, age |-> 0, receipt |-> FALSE,
         change |-> Max+1, kv |-> {0}, duplicate |-> FALSE, retried |-> FALSE,
         justPruned |-> FALSE, badRoute |-> FALSE, events |-> {},
         heard |-> Kind # "receive", floor |-> [k \in Nodes |-> 0], fk |-> [i \in 1..Max |-> 0],
         original |-> [i \in 1..Max |-> 0], replay |-> "none", backwards |-> FALSE]

ClockStepBack ==
    /\ Kind = "clock" /\ s.n = 2 /\ ~s.backwards
    /\ s' = [s EXCEPT !.backwards = TRUE]

(* Visit numbers follow serial admission under the run lock, not wall time.
   In the old rule the third visit can sort behind both prior visits. *)
AdmissionOrder(i) == IF Fault = "wall-clock" /\ s.backwards /\ i = 3 THEN 0 ELSE i
AdmissionWindow(i) ==
    Cardinality({j \in s.rows : AdmissionOrder(j) > AdmissionOrder(i)}) < 2

Admit ==
    /\ s.n < Max
    /\ s' = [s EXCEPT !.n = @+1, !.rows = @ \cup {s.n+1}, !.justPruned = FALSE,
              !.events = @ \cup {s.n+1}, !.fk[s.n+1] = s.n,
              !.duplicate = (@ \/ Lookup(s.n+1) # "insert"),
              !.receipt = (@ \/ (Kind = "receive" /\ s.n = 2)),
              !.badRoute = (@ \/ Route(s.rows) # Route(Full))]

SetVars ==
    /\ Current = 0
    /\ s' = [s EXCEPT !.change = s.n, !.kv = @ \cup {1}]
Tick ==
    /\ Sent /\ \E age \in Clock : age > s.age /\ s' = [s EXCEPT !.age = age, !.justPruned = FALSE]
Heard ==
    /\ Sent /\ ~s.heard /\ s' = [s EXCEPT !.heard = TRUE, !.justPruned = FALSE]
(* The one condition for the message and for the visit that took it. *)
Kept == s.age < 86400 \/ (~s.heard /\ Fault # "forget-undecided")

(* Compute eligibility from stored rows only. The oracle below independently
   reads the full journal. A cleared predecessor link does not turn an old
   visit into the tip of the serial controller. *)
Needed(i) ==
    \/ Fault = "keep-all"
    \/ AdmissionWindow(i)
    \/ (Fault # "drop-output" /\ Business(i) /\
         ~(\E j \in s.rows : j > i /\ Node(j) = Node(i) /\ Business(j)))
    \/ (Kind = "receive" /\ Fault # "drop-anchor" /\
        ~(\E j \in s.rows : j < i /\ Node(j) = Node(i)))
    \/ (Fault = "island" /\ i+1 \notin s.rows)

Prune ==
    /\ s.n > 2
    /\ LET oldVisit == \E i \in s.rows : ~Needed(i) /\ i # 3
           receipt == s.receipt /\ (Kept \/ (Fault = "only-with-visit" /\ ~oldVisit)) /\ Fault # "drop-receipt"
           keep == {i \in s.rows : Needed(i) \/ (receipt /\ i = 3)}
           del == s.rows \ keep
           kv == IF Fault = "current-only" THEN {Current} ELSE {Current} \cup {Revision(i) : i \in keep}
       IN s' = [s EXCEPT !.rows = keep, !.kv = kv, !.receipt = receipt, !.justPruned = TRUE,
                 !.floor = [k \in Nodes |-> AdvanceFloor(del,k)],
                 !.fk = [i \in 1..Max |-> IF i \in keep /\ s.fk[i] \notin del THEN s.fk[i] ELSE 0],
                 !.original = [i \in 1..Max |->
                   IF i \notin keep \/ Fault = "forget-predecessor" THEN 0
                   ELSE IF s.fk[i] \in del THEN s.fk[i] ELSE s.original[i]],
                 !.events = IF Fault = "event-count" THEN {i \in keep : i+2 > s.n} ELSE keep]

RetryInput ==
    /\ Sent /\ (s.age < 86400 \/ ~s.heard) /\ s.rows # Full /\ ~s.retried
    /\ s' = [s EXCEPT !.retried = Reply(s.receipt) = "replayed"]

(* A redelivered, already committed admission is not a new side effect.
   Missing old IDs must fail closed before evaluating inputs again. *)
RetryEnter(i) ==
    /\ i \in Full
    /\ LET result == Lookup(i)
       IN s' = [s EXCEPT !.duplicate = (@ \/ result = "insert"),
                 !.replay = CASE result = "mismatch" -> "mismatch"
                              [] result = "stale" /\ i \in s.rows -> "lost"
                              [] result = "receipt" /\ s.original[i] # 0 -> "unlinked"
                              [] result = "receipt" /\ Ordinal(i) <= s.floor[Node(i)] -> "below"
                              [] OTHER -> @]

Next ==
    \/ Admit \/ SetVars \/ Tick \/ Heard \/ ClockStepBack \/ Prune \/ RetryInput
    \/ \E i \in Full : RetryEnter(i)
Spec == Init /\ [][Next]_s

TypeOK ==
    /\ s.n \in 0..Max /\ s.rows \subseteq Full /\ s.age \in Clock
    /\ s.change \in 0..(Max+1) /\ s.kv \subseteq {0,1} /\ s.events \subseteq Full
    /\ s.floor \in [Nodes -> 0..Max] /\ {s.fk,s.original} \subseteq [1..Max -> 0..Max]
    /\ s.replay \in {"none","mismatch","lost","unlinked","below"}
    /\ {s.receipt,s.duplicate,s.retried,s.justPruned,s.badRoute,s.backwards,s.heard} \subseteq BOOLEAN
LivePredecessor == s.n > 0 => s.n \in s.rows
Wit_ClockRollback == ~(s.backwards /\ s.n = 3 /\ s.justPruned /\ 3 \in s.rows)
SameOutputs == \A k \in Nodes : Output(s.rows,k) = Output(Full,k)
SameRoutes == ~s.badRoute
SameDeadlines == \A k \in Nodes : Deadline(s.rows,k) = Deadline(Full,k)
SameReceipts == s.age < 86400 \/ ~s.heard => Reply(s.receipt) = Reply(Sent)
(* Expired messages do not pile up, also in a run without old visits. *)
ExpiredReclaimed == s.justPruned /\ s.age >= 86400 /\ s.heard => ~s.receipt
SameRateLimit == RateLimited(s.receipt) = RateLimited(Sent)
NoMissingRead ==
    /\ Current \in s.kv /\ \A i \in s.rows : Revision(i) \in s.kv
    /\ s.receipt => 3 \in s.rows
SameAdmissions == ~s.duplicate
SameCoordinates == s.replay # "mismatch"
ReceiptBeforeFloor == s.replay # "lost"
ExactFloor == \A k \in Nodes : s.floor[k] = Newest({Ordinal(i) : i \in Visits(Full \ s.rows,k)})
SameTimeline == s.events = s.rows
(* A and B have both run again. Nothing needs A's old output any more,
   except a receive deadline. A tip test based on missing links leaks it. *)
RareOutputReclaimed == s.justPruned /\ s.n >= 5 /\ Kind # "receive" => 1 \notin s.rows
BoundedRows ==
    s.justPruned => Cardinality(s.rows) <= 2 + Cardinality(Nodes)
        + (IF Kind = "receive" THEN Cardinality(Nodes) ELSE 0) + (IF s.receipt THEN 1 ELSE 0)
Wit_Delete == ~(s.rows # Full /\ s.n = Max)
Wit_Retry == ~s.retried
Wit_LateRetry == ~(s.retried /\ s.age >= 86400)
Wit_Rare == ~(s.n = Max /\ 1 \notin s.rows)
Wit_UnlinkedReplay == s.replay # "unlinked"
Wit_RetainedBelowFloor == s.replay # "below"
=============================================================================
