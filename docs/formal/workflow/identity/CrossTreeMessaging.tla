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

Sessions == {"a", "aw", "b", "bc", "bw", "c", "d", "u"}
Workflows == {"aw", "bw"}
Ident == [s \in Sessions |-> CASE s \in {"a", "aw", "d"} -> "default"
                              [] s = "u" -> "unknown"
                              [] OTHER -> "x"]
Root == [s \in Sessions |-> CASE s \in {"a", "aw"} -> "ra"
                             [] s \in {"b", "bc", "bw"} -> "rb"
                             [] s = "c" -> "rc"
                             [] s = "d" -> "rd"
                             [] OTHER -> "none"]
Parent == [s \in Sessions |-> CASE s = "aw" -> "a"
                               [] s \in {"bc", "bw"} -> "b"
                               [] OTHER -> "none"]
\* Sessions whose trusted lookup may fail transiently.
Flaky == {"a", "b"}

\* Policy "unset": no configured predicate (built-in default -> default only).
\* Policy "asym": the deployment allows default -> default and default -> x across trees, never x -> anything.
\* Policy "throws": the predicate fails on every call.
AllPolicies == {"unset", "asym", "throws"}

Kinds == {"send", "request", "input", "response"}

VARIABLES queued, delivered, badEnqueue, badDelivery, crossRefused, canvasUses, canvasBad, policy, down, n
vars == <<queued, delivered, badEnqueue, badDelivery, crossRefused, canvasUses, canvasBad, policy, down, n>>

Msg == [from: Sessions, to: Sessions, kind: Kinds]

TypeOK == /\ queued \subseteq Msg /\ delivered \subseteq Msg
          /\ badEnqueue \in BOOLEAN /\ badDelivery \in BOOLEAN /\ crossRefused \in BOOLEAN
          /\ canvasUses \in 0..1 /\ canvasBad \in BOOLEAN
          /\ policy \in Policies /\ down \subseteq Flaky /\ n \in 0..MaxMsgs

Known(s, dn) == Ident[s] # "unknown" /\ Root[s] # "none" /\ s \notin dn

\* The deployment predicate: "allow", "deny" or "fail" (thrown / not a boolean).
PolicyResult(pol, s, r) ==
    CASE pol = "throws" -> "fail"
      [] pol = "unset" -> IF Ident[s] = "default" /\ Ident[r] = "default" THEN "allow" ELSE "deny"
      [] OTHER -> IF Ident[s] = "default" /\ Ident[r] \in {"default", "x"} THEN "allow" ELSE "deny"

\* What the specification requires at the moment of the effect (independent of the implementation flags).
Authorized(s, r) ==
    /\ Known(s, down) /\ Known(r, down)
    /\ \/ Root[s] = Root[r]
       \/ PolicyResult(policy, s, r) = "allow"

\* The implementation's decision (registry.interaction with the cross-tree step).
Decide(s, r) ==
    /\ Known(s, down) /\ Known(r, down)
    /\ \/ Root[s] = Root[r]
       \/ NoCrossTreeCheck
       \/ PolicyResult(policy, s, r) = "allow"
       \/ FailOpen /\ PolicyResult(policy, s, r) = "fail"

Init == /\ queued = {} /\ delivered = {} /\ badEnqueue = FALSE /\ badDelivery = FALSE /\ crossRefused = FALSE
        /\ canvasUses = 0 /\ canvasBad = FALSE /\ policy \in Policies /\ down = {} /\ n = 0

\* An allowed entry enqueues on the recipient and wakes it in the same step; badEnqueue records a breach.
Admit(m) ==
    IF Decide(m.from, m.to)
      THEN /\ queued' = queued \cup {m} /\ badEnqueue' = (badEnqueue \/ ~Authorized(m.from, m.to))
           /\ UNCHANGED crossRefused
      ELSE /\ crossRefused' = (crossRefused \/ Root[m.from] # Root[m.to])
           /\ UNCHANGED <<queued, badEnqueue>>

\* Entry: send_session_message, message_agent, a Workflow send/request state, typed input.
Enter(s, r, k) ==
    /\ n < MaxMsgs /\ s # r /\ k # "response"
    /\ (k = "input") = (r \in Workflows)
    /\ Admit([from |-> s, to |-> r, kind |-> k])
    /\ n' = n + 1 /\ UNCHANGED <<delivered, badDelivery, canvasUses, canvasBad, policy, down>>

\* A reply goes back over the reversed endpoints, decided like any other message.
Reply(m) ==
    /\ m \in delivered /\ m.kind = "request" /\ n < MaxMsgs
    /\ Admit([from |-> m.to, to |-> m.from, kind |-> "response"])
    /\ n' = n + 1 /\ UNCHANGED <<delivered, badDelivery, canvasUses, canvasBad, policy, down>>

\* Release to the recipient after a resume: decided again under the current state.
Deliver(m) ==
    /\ m \in queued
    /\ queued' = queued \ {m}
    /\ IF EntryOnly \/ Decide(m.from, m.to)
         THEN /\ delivered' = delivered \cup {m} /\ badDelivery' = (badDelivery \/ ~Authorized(m.from, m.to))
              /\ UNCHANGED crossRefused
         ELSE /\ crossRefused' = (crossRefused \/ Root[m.from] # Root[m.to])
              /\ UNCHANGED <<delivered, badDelivery>>
    /\ UNCHANGED <<badEnqueue, canvasUses, canvasBad, policy, down, n>>

IsAncestor(t, w) == Parent[w] = t
CanvasOk(w, t) == IsAncestor(t, w) /\ Known(w, down) /\ Known(t, down) /\ Root[w] = Root[t] /\ Ident[w] = Ident[t]

\* draw/update/read canvas, canvas_kv, show_canvas with session_id = parent or an explicit id.
\* One canvas effect per behaviour is enough; canvasBad records whether it broke the rule at that moment.
Canvas(w, t) ==
    /\ w # t /\ canvasUses = 0
    /\ \/ CanvasOk(w, t)
       \/ CanvasViaMessaging /\ Decide(w, t)
    /\ canvasUses' = 1 /\ canvasBad' = ~CanvasOk(w, t)
    /\ UNCHANGED <<queued, delivered, badEnqueue, badDelivery, crossRefused, policy, down, n>>

\* A redeploy with another predicate, and transient lookup failures.
ChangePolicy(p) == p # policy /\ policy' = p
                   /\ UNCHANGED <<queued, delivered, badEnqueue, badDelivery, crossRefused, canvasUses, canvasBad, down, n>>
LookupDown(s) == s \notin down /\ down' = down \cup {s}
                 /\ UNCHANGED <<queued, delivered, badEnqueue, badDelivery, crossRefused, canvasUses, canvasBad, policy, n>>
LookupUp(s) == s \in down /\ down' = down \ {s}
               /\ UNCHANGED <<queued, delivered, badEnqueue, badDelivery, crossRefused, canvasUses, canvasBad, policy, n>>

Next == \/ \E s, r \in Sessions, k \in Kinds : Enter(s, r, k)
        \/ \E m \in delivered : Reply(m)
        \/ \E m \in queued : Deliver(m)
        \/ \E w, t \in Sessions : Canvas(w, t)
        \/ \E p \in Policies : ChangePolicy(p)
        \/ \E s \in Flaky : LookupDown(s) \/ LookupUp(s)

Spec == Init /\ [][Next]_vars

\* Safety: no unauthorized enqueue or wake (entry), no unauthorized delivery (release),
\* no canvas effect outside a verified same-tree, same-identity ancestor.
NoUnauthorizedEnqueue == ~badEnqueue
NoUnauthorizedDelivery == ~badDelivery
NoCrossTreeCanvas == ~canvasBad

\* Non-vacuity witnesses (each must be VIOLATED: the permitted behavior is reachable).
NoCrossTreeDefaultDelivery == \A m \in delivered :
    ~(Root[m.from] # Root[m.to] /\ Ident[m.from] = "default" /\ Ident[m.to] = "default")
NoSameTreeXDelivery == \A m \in delivered : ~(Ident[m.from] = "x" /\ Root[m.from] = Root[m.to] /\ m.to \notin Workflows)
NoWorkflowDelivery == \A m \in delivered : ~(m.to \in Workflows /\ Ident[m.to] = "x")
NoAsymCrossTreeDelivery == \A m \in delivered : ~(Root[m.from] # Root[m.to] /\ Ident[m.to] = "x")
NoCrossTreeRefusal == ~crossRefused
NoCanvasEffect == canvasUses = 0
=============================================================================
