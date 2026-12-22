------------------------ MODULE DeliveryIdentity ------------------------
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS Traffic, Window, HasClientIds,
          Queue   \* issue 584: "none": the admitted prompts' further way is not modelled; "recent-only": a copy is known by the
                  \* recent ids alone (1.0.88); "waiting-known": also by the ids of the owed turn and of every queued prompt
ASSUME Queue \in {"none", "recent-only", "waiting-known"}
WithinWindow == <<"a", "a", "b", "b">>
RecencyRefresh == <<"a", "b", "a", "c", "a">>
EvictedRetry == <<"a", "b", "c", "a">>
ProductionEviction == <<0>> \o [i \in 1..20 |-> i] \o <<0>>
SessionRetry == <<"request-a", "request-a">>
VARIABLES next, recent, outcome, admissions,
          waiting,   \* admitted ids that have not run: queued, or owed by a gate, for any time (a sequence, oldest first)
          twice,     \* a copy was admitted behind a prompt that still waited
          rerun      \* an id that had run was admitted again
vars == <<next, recent, outcome, admissions, waiting, twice, rerun>>
Ids == {Traffic[i] : i \in DOMAIN Traffic}
Members(s) == {s[i] : i \in DOMAIN s}
\* Move id to the newest end of the list. Keep only the newest Window ids.
Touch(s, id) ==
    LET t == Append(SelectSeq(s, LAMBDA x : x # id), id)
    IN IF Len(t) > Window THEN Tail(t) ELSE t
\* Other ids received strictly between envelopes i and j.
Between(i, j) == {Traffic[k] : k \in (i + 1)..(j - 1)} \ {Traffic[i]}

Init ==
    /\ next = 1 /\ recent = <<>> /\ outcome = <<>>
    /\ admissions = [id \in Ids |-> 0]
    /\ waiting = <<>> /\ twice = FALSE /\ rerun = FALSE

\* Admission into the session queue only. It is not a model call.
\* The logical id is ghost state when HasClientIds is FALSE.
Receive ==
    /\ next <= Len(Traffic)
    /\ LET id == Traffic[next]
           duplicate == HasClientIds /\ (id \in Members(recent) \/ (Queue = "waiting-known" /\ id \in Members(waiting)))
       IN /\ outcome' = Append(outcome,
                               IF duplicate THEN "suppressed" ELSE "admitted")
          /\ recent' = IF HasClientIds THEN Touch(recent, id) ELSE recent
          /\ admissions' = IF duplicate THEN admissions
                           ELSE [admissions EXCEPT ![id] = @ + 1]
          /\ waiting' = IF Queue = "none" \/ duplicate THEN waiting ELSE Append(waiting, id)
          /\ twice' = (twice \/ (~duplicate /\ id \in Members(waiting)))
          /\ rerun' = (rerun \/ (Queue # "none" /\ ~duplicate /\ admissions[id] > 0 /\ id \notin Members(waiting)))
    /\ next' = next + 1

\* The oldest waiting prompt runs. Nothing says when: a gate can hold it past any number of arrivals.
Run ==
    /\ waiting # <<>> /\ waiting' = Tail(waiting)
    /\ UNCHANGED <<next, recent, outcome, admissions, twice, rerun>>

Next == Receive \/ Run

TypeOK ==
    /\ next \in 1..(Len(Traffic) + 1)
    /\ recent \in Seq(Ids) /\ Len(recent) <= Window
    /\ outcome \in Seq({"admitted", "suppressed"})
    /\ admissions \in [Ids -> 0..Len(Traffic)]
    /\ Members(waiting) \subseteq Ids /\ {twice, rerun} \subseteq BOOLEAN

\* Every received envelope has one outcome, and the counts agree.
ReceiptAccounting ==
    /\ Len(outcome) = next - 1
    /\ \A id \in Ids :
         admissions[id] =
           Cardinality({k \in 1..Len(outcome) :
                          Traffic[k] = id /\ outcome[k] = "admitted"})

\* The code's promise: a resend is suppressed while fewer than Window
\* other ids arrived after an earlier copy.
WindowDeduplication ==
    HasClientIds =>
      \A i, j \in 1..Len(outcome) :
        (i < j /\ Traffic[i] = Traffic[j] /\ Cardinality(Between(i, j)) < Window)
          => outcome[j] = "suppressed"

\* Issue 584: no second copy is queued behind a prompt that still waits, however many ids came between.
NoCopyBehindWaiting == ~twice
\* The known limit stays: an id that has run and left the window is admitted again.
W_NoRerun == ~rerun

\* A stronger rule that the code does not promise.
AtMostOnce == \A id \in Ids : admissions[id] <= 1

Spec == Init /\ [][Next]_vars /\ WF_vars(Receive)
AllEnvelopesClassified == <>(next = Len(Traffic) + 1)
=============================================================================
