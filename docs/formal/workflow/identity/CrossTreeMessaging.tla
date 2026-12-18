------------------------- MODULE CrossTreeMessaging -------------------------
(* Cross-tree session and Workflow messaging, and canvas ancestor access.   *)
(* Each session has an immutable logical identity and a tree root, read from *)
(* trusted session records (a Workflow is its bound run session). Two trees  *)
(* of identity "default" (A, D), two trees of identity "x" with the same     *)
(* owner (B, C), each with a child and a Workflow where named, and one       *)
(* session whose binding is unknown (u).                                     *)
(*                                                                           *)
(* A message (send, request, typed input, response) is checked when it is    *)
(* entered, which enqueues it on the recipient and wakes it, and again when  *)
(* it is released to the recipient after a resume. Across trees the          *)
(* deployment predicate CanMessage(sender, target) decides; with no          *)
(* configured predicate only default -> default passes. A lookup can fail    *)
(* and the predicate can fail (throw) at any time: both refuse.              *)
(* Canvas access goes only to a verified ancestor with the same root and     *)
(* identity, and never uses messaging permission.                            *)
(*                                                                           *)
(* NoCrossTreeCheck, EntryOnly, CanvasViaMessaging and FailOpen are the      *)
(* broken variants TLC must report VIOLATED.                                 *)
EXTENDS Naturals, FiniteSets

CONSTANTS NoCrossTreeCheck, EntryOnly, CanvasViaMessaging, FailOpen, Policies, MaxMsgs

Sessions == {"a", "ac", "aw", "b", "bc", "bw", "c", "d", "u"}
Workflows == {"aw", "bw"}
Ident == [s \in Sessions |-> CASE s \in {"a", "ac", "aw", "d"} -> "default"
                              [] s = "u" -> "unknown"
                              [] OTHER -> "x"]
Root == [s \in Sessions |-> CASE s \in {"a", "ac", "aw"} -> "ra"
                             [] s \in {"b", "bc", "bw"} -> "rb"
                             [] s = "c" -> "rc"
                             [] s = "d" -> "rd"
                             [] OTHER -> "none"]
Parent == [s \in Sessions |-> CASE s \in {"ac", "aw"} -> "a"
                               [] s \in {"bc", "bw"} -> "b"
                               [] OTHER -> "none"]
\* Sessions whose trusted lookup may fail transiently.
Flaky == {"a", "b"}

\* Policy "unset": no configured predicate (built-in default -> default only).
\* Policy "asym": the deployment allows default -> x across trees, nothing else.
\* Policy "throws": the predicate fails on every call.
AllPolicies == {"unset", "asym", "throws"}

Kinds == {"send", "request", "input", "response"}

VARIABLES entered, queued, delivered, refused, canvas, policy, down, n
vars == <<entered, queued, delivered, refused, canvas, policy, down, n>>

\* A snapshot is the message plus what was true when it was decided.
Snap == [id: 0..MaxMsgs, from: Sessions, to: Sessions, kind: Kinds,
         pol: AllPolicies, dn: SUBSET Flaky]

TypeOK == /\ entered \subseteq Snap /\ queued \subseteq Snap /\ delivered \subseteq Snap /\ refused \subseteq Snap
          /\ canvas \subseteq [w: Sessions, t: Sessions, pol: AllPolicies, dn: SUBSET Flaky]
          /\ policy \in Policies /\ down \subseteq Flaky /\ n \in 0..MaxMsgs

Known(s, dn) == Ident[s] # "unknown" /\ Root[s] # "none" /\ s \notin dn

\* The deployment predicate. "ok" or "fail" (thrown / not a boolean).
PolicyResult(pol, s, r) ==
    CASE pol = "throws" -> "fail"
      [] pol = "unset" -> IF Ident[s] = "default" /\ Ident[r] = "default" THEN "allow" ELSE "deny"
      [] OTHER -> IF Ident[s] = "default" /\ Ident[r] = "x" THEN "allow"
                  ELSE IF Ident[s] = "default" /\ Ident[r] = "default" THEN "allow" ELSE "deny"

\* What the specification requires (independent of the implementation flags).
Authorized(s, r, pol, dn) ==
    /\ Known(s, dn) /\ Known(r, dn)
    /\ \/ Root[s] = Root[r]
       \/ PolicyResult(pol, s, r) = "allow"

\* The implementation's decision (registry.interaction with the cross-tree step).
Decide(s, r, pol, dn) ==
    /\ Known(s, dn) /\ Known(r, dn)
    /\ \/ Root[s] = Root[r]
       \/ NoCrossTreeCheck
       \/ PolicyResult(pol, s, r) = "allow"
       \/ FailOpen /\ PolicyResult(pol, s, r) = "fail"

Init == /\ entered = {} /\ queued = {} /\ delivered = {} /\ refused = {} /\ canvas = {}
        /\ policy \in Policies /\ down = {} /\ n = 0

\* Entry: send_session_message, message_agent, a Workflow send/request state, typed input.
\* An allowed entry enqueues on the recipient and wakes it in the same step.
Enter(s, r, k) ==
    /\ n < MaxMsgs /\ s # r
    /\ (k = "input") = (r \in Workflows)
    /\ LET m == [id |-> n, from |-> s, to |-> r, kind |-> k, pol |-> policy, dn |-> down] IN
         IF Decide(s, r, policy, down) THEN queued' = queued \cup {m} /\ entered' = entered \cup {m} /\ UNCHANGED refused
         ELSE refused' = refused \cup {m} /\ UNCHANGED <<queued, entered>>
    /\ n' = n + 1 /\ UNCHANGED <<delivered, canvas, policy, down>>

\* A reply goes back over the reversed endpoints, decided like any other message.
Reply(m) ==
    /\ m \in delivered /\ m.kind = "request" /\ n < MaxMsgs
    /\ LET rep == [id |-> n, from |-> m.to, to |-> m.from, kind |-> "response", pol |-> policy, dn |-> down] IN
         IF Decide(m.to, m.from, policy, down) THEN queued' = queued \cup {rep} /\ entered' = entered \cup {rep} /\ UNCHANGED refused
         ELSE refused' = refused \cup {rep} /\ UNCHANGED <<queued, entered>>
    /\ n' = n + 1 /\ UNCHANGED <<delivered, canvas, policy, down>>

\* Release to the recipient after a resume: decided again under the current state.
Deliver(m) ==
    /\ m \in queued
    /\ queued' = queued \ {m}
    /\ LET now == [m EXCEPT !.pol = policy, !.dn = down] IN
         IF EntryOnly \/ Decide(m.from, m.to, policy, down)
           THEN delivered' = delivered \cup {now} /\ UNCHANGED refused
           ELSE refused' = refused \cup {now} /\ UNCHANGED delivered
    /\ UNCHANGED <<entered, canvas, policy, down, n>>

IsAncestor(t, w) == Parent[w] = t

\* draw/update/read canvas, canvas_kv, show_canvas with session_id = parent or an explicit id.
Canvas(w, t) ==
    /\ w # t
    /\ \/ /\ IsAncestor(t, w) /\ Known(w, down) /\ Known(t, down)
          /\ Root[w] = Root[t] /\ Ident[w] = Ident[t]
       \/ CanvasViaMessaging /\ Decide(w, t, policy, down)
    /\ canvas' = canvas \cup {[w |-> w, t |-> t, pol |-> policy, dn |-> down]}
    /\ UNCHANGED <<entered, queued, delivered, refused, policy, down, n>>

\* A redeploy with another predicate, and transient lookup failures.
ChangePolicy(p) == p \in Policies /\ p # policy /\ policy' = p
                   /\ UNCHANGED <<entered, queued, delivered, refused, canvas, down, n>>
LookupDown(s) == s \in Flaky /\ down' = down \cup {s}
                 /\ UNCHANGED <<entered, queued, delivered, refused, canvas, policy, n>>
LookupUp(s) == s \in down /\ down' = down \ {s}
               /\ UNCHANGED <<entered, queued, delivered, refused, canvas, policy, n>>

Next == \/ \E s, r \in Sessions, k \in Kinds : Enter(s, r, k)
        \/ \E m \in delivered : Reply(m)
        \/ \E m \in queued : Deliver(m)
        \/ \E w, t \in Sessions : Canvas(w, t)
        \/ \E p \in Policies : ChangePolicy(p)
        \/ \E s \in Flaky : LookupDown(s) \/ LookupUp(s)

Spec == Init /\ [][Next]_vars

\* Safety: no unauthorized enqueue or wake (entry), no unauthorized delivery (release),
\* no canvas effect outside a verified same-tree, same-identity ancestor.
NoUnauthorizedEnqueue == \A m \in entered : Authorized(m.from, m.to, m.pol, m.dn)
NoUnauthorizedDelivery == \A m \in delivered : Authorized(m.from, m.to, m.pol, m.dn)
NoCrossTreeCanvas == \A e \in canvas :
                        /\ IsAncestor(e.t, e.w) /\ Root[e.w] = Root[e.t] /\ Ident[e.w] = Ident[e.t]
                        /\ Known(e.w, e.dn) /\ Known(e.t, e.dn)

\* Non-vacuity witnesses (each must be VIOLATED: the permitted behavior is reachable).
NoCrossTreeDefaultDelivery == \A m \in delivered :
    ~(Root[m.from] # Root[m.to] /\ Ident[m.from] = "default" /\ Ident[m.to] = "default")
NoSameTreeXDelivery == \A m \in delivered : ~(Ident[m.from] = "x" /\ Root[m.from] = Root[m.to] /\ m.to \notin Workflows)
NoWorkflowDelivery == \A m \in delivered : ~(m.to \in Workflows /\ Ident[m.to] = "x")
NoAsymCrossTreeDelivery == \A m \in delivered : ~(Root[m.from] # Root[m.to] /\ Ident[m.to] = "x")
NoCrossTreeRefusal == \A m \in refused : Root[m.from] = Root[m.to]
NoCanvasEffect == canvas = {}
=============================================================================
