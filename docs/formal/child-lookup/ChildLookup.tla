----------------------------- MODULE ChildLookup -----------------------------
EXTENDS Naturals, FiniteSets

(* One turn, four callers, three read keys. Two callers want the same key.
   A job occupies one slot through all its sequential reads. A slow, failed
   or lost reply can delay it arbitrarily. Rejection releases the slot too.
   Not modelled: SQL plans, result contents, writes, or other turns' pools. *)
CONSTANT Mode
Calls == 1..4
Key == <<"a", "b", "a", "c">>
Limit == 2
VARIABLES phase, owner, shared, queued, failed
vars == <<phase, owner, shared, queued, failed>>

Init ==
    /\ phase = [i \in Calls |-> "new"]
    /\ owner = [i \in Calls |-> i]
    /\ shared = FALSE /\ queued = FALSE /\ failed = FALSE

Active == {i \in Calls : phase[i] = "reading"}
Pending == {i \in Calls : phase[i] \in {"queued", "reading", "released"}}

Request(i) ==
    /\ phase[i] = "new"
    /\ LET matches == {j \in Pending : Key[j] = Key[i]}
           join == Mode \in {"fixed", "detach"} /\ matches # {}
       IN /\ owner' = [owner EXCEPT ![i] = IF join THEN CHOOSE j \in matches : TRUE ELSE i]
          /\ phase' = [phase EXCEPT ![i] = IF join THEN "joined" ELSE "queued"]
          /\ shared' = (shared \/ join)
          /\ queued' = (queued \/ (~join /\ Cardinality(Active) = Limit))
    /\ UNCHANGED failed

Acquire(i) ==
    /\ phase[i] = "queued"
    /\ Mode = "old" \/ Cardinality(Active) < Limit
    /\ phase' = [phase EXCEPT ![i] = "reading"]
    /\ UNCHANGED <<owner, shared, queued, failed>>

Release(i) ==
    /\ phase[i] = "reading"
    /\ phase' = [phase EXCEPT ![i] = "released"]
    /\ failed' \in {failed, TRUE}
    /\ UNCHANGED <<owner, shared, queued>>

Settle(i) ==
    /\ phase[i] = "released"
    /\ phase' = [j \in Calls |-> IF j = i \/ (owner[j] = i /\ Mode # "detach") THEN "done" ELSE phase[j]]
    /\ UNCHANGED <<owner, shared, queued, failed>>

Done == \A i \in Calls : phase[i] = "done"
Next == (\E i \in Calls : Request(i) \/ Acquire(i) \/ Release(i) \/ Settle(i))
        \/ (Done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in [Calls -> {"new", "queued", "joined", "reading", "released", "done"}]
          /\ owner \in [Calls -> Calls]
          /\ {shared, queued, failed} \subseteq BOOLEAN

\* A turn stays within its read budget. The old path starts one read per
\* child for each named call, here with just two children.
Bounded == Cardinality(Active) * (IF Mode = "old" THEN 2 ELSE 1) <= Limit
\* Two overlapping requests for the same key do not start two loads.
SingleFlight == Cardinality({Key[i] : i \in Pending}) = Cardinality(Pending)
\* A joined caller always has a job that will deliver its result or error.
Attached == \A i \in Calls : phase[i] = "joined" => owner[i] \in Pending /\ Key[owner[i]] = Key[i]
Witness == ~(shared /\ queued /\ failed /\ Done)
=============================================================================
