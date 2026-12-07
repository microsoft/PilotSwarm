------------------------- MODULE WorkflowMessaging -------------------------
(* SEC-WF-001 (Feature 5932093): Workflow session-to-session messaging never   *)
(* crosses a Run-as-me tree. Sessions have a mode (managed / user / unknown), *)
(* a principal and a tree root. A send, a request, a response or typed input  *)
(* is checked when it is entered and again on every delivery attempt (the     *)
(* outbox row's recipient can change between attempts: Retarget). Unknown     *)
(* modes are refused. CheckOnDelivery = FALSE and IgnoreRoot = TRUE are the   *)
(* broken variants TLC must report VIOLATED.                                   *)
EXTENDS Naturals, FiniteSets

CONSTANTS CheckOnDelivery, IgnoreRoot, MaxMsgs

Sessions == {"a1", "a1c", "a2", "b1", "m1", "m2", "x"}
Mode == [s \in Sessions |-> CASE s \in {"m1", "m2"} -> "managed"
                              [] s = "x" -> "unknown"
                              [] OTHER -> "user"]
Principal == [s \in Sessions |-> IF s = "b1" THEN "bob" ELSE "alice"]
Root == [s \in Sessions |-> CASE s \in {"a1", "a1c"} -> "r1"
                              [] s = "a2" -> "r2"
                              [] s = "b1" -> "r3"
                              [] OTHER -> s]
Kinds == {"send", "request", "response", "input"}

\* identityTreePermits (workflow/authority.ts).
Permits(a, b) ==
    \/ Mode[a] = "managed" /\ Mode[b] = "managed"
    \/ /\ Mode[a] = "user" /\ Mode[b] = "user"
       /\ Principal[a] = Principal[b]
       /\ (IgnoreRoot \/ Root[a] = Root[b])

VARIABLES outbox, delivered, refused, n
vars == <<outbox, delivered, refused, n>>

Msg == [id: 0..MaxMsgs, from: Sessions, to: Sessions, kind: Kinds]

TypeOK == /\ outbox \subseteq Msg /\ delivered \subseteq Msg
          /\ refused \subseteq Msg /\ n \in 0..MaxMsgs

Init == outbox = {} /\ delivered = {} /\ refused = {} /\ n = 0

\* Entry: enterNode / acceptInput / respondToRequest lock both sessions and decide.
Enter(s, r, k) ==
    /\ n < MaxMsgs /\ s # r
    /\ LET m == [id |-> n, from |-> s, to |-> r, kind |-> k] IN
         IF Permits(s, r) THEN outbox' = outbox \cup {m} /\ UNCHANGED refused
         ELSE refused' = refused \cup {m} /\ UNCHANGED outbox
    /\ n' = n + 1 /\ UNCHANGED delivered

\* A pending row whose recipient changed (a retry sees the new row).
Retarget(m, r) ==
    /\ m \in outbox /\ r # m.from
    /\ outbox' = (outbox \ {m}) \cup {[m EXCEPT !.to = r]}
    /\ UNCHANGED <<delivered, refused, n>>

\* Every delivery attempt (first or retry, and the intake claim) decides again.
Deliver(m) ==
    /\ m \in outbox
    /\ outbox' = outbox \ {m}
    /\ IF ~CheckOnDelivery \/ Permits(m.from, m.to)
         THEN delivered' = delivered \cup {m} /\ UNCHANGED refused
         ELSE refused' = refused \cup {m} /\ UNCHANGED delivered
    /\ UNCHANGED n

Next == \/ \E s, r \in Sessions, k \in Kinds : Enter(s, r, k)
        \/ \E m \in outbox, r \in Sessions : Retarget(m, r)
        \/ \E m \in outbox : Deliver(m)

Spec == Init /\ [][Next]_vars

\* Safety: nothing is delivered (no inbox write, no wake) across a tree, a principal, or managed <-> user.
NoCrossTreeDelivery ==
    \A m \in delivered :
        \/ Mode[m.from] = "managed" /\ Mode[m.to] = "managed"
        \/ /\ Mode[m.from] = "user" /\ Mode[m.to] = "user"
           /\ Principal[m.from] = Principal[m.to] /\ Root[m.from] = Root[m.to]

\* Non-vacuity witnesses (each must be VIOLATED: the behavior is reachable).
NoSameTreeDelivery == \A m \in delivered : ~(Mode[m.from] = "user" /\ Root[m.from] = Root[m.to])
NoManagedDelivery == \A m \in delivered : ~(Mode[m.from] = "managed")
NoCrossTreeRefusal == \A m \in refused : Root[m.from] = Root[m.to]
=============================================================================
