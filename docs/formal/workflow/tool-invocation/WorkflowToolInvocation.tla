------------------------ MODULE WorkflowToolInvocation ------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Owners, Attempts, Fault
ASSUME Owners \in 1..2 /\ Attempts \in 1..2
ASSUME Fault \in {"none", "late-admission", "no-release-abort", "cross-cancel", "stale-release", "shared-callid-collision"}

Users == 1..Owners
Calls == Users \X (1..Attempts)
None == <<0, 0>>
Owner(c) == c[1]
CallNum(c) == c[2]

VARIABLES bound, used, released, stopped, runtimeDead, signal, entries,
          effects, delivered, badEffect, crossCancel, staleRelease
vars == <<bound, used, released, stopped, runtimeDead, signal, entries,
          effects, delivered, badEffect, crossCancel, staleRelease>>

Init ==
    /\ bound = [u \in Users |-> None]
    /\ used = {}
    /\ released = {}
    /\ stopped = {}
    /\ runtimeDead = FALSE
    /\ signal = [c \in Calls |-> FALSE]
    /\ entries = [c \in Calls |-> 0]
    /\ effects = {}
    /\ delivered = [u \in Users |-> {}]
    /\ badEffect = FALSE
    /\ crossCancel = FALSE
    /\ staleRelease = FALSE

Cancelled(c) == c \in released \/ Owner(c) \in stopped \/ runtimeDead

\* A slot can be reused after the earlier callback consumed it. The old
\* release closure still refers to its original call, not the new slot owner.
Bind(c) ==
    /\ c \notin used
    /\ bound[Owner(c)] = None
    /\ bound' = [bound EXCEPT ![Owner(c)] = c]
    /\ used' = used \cup {c}
    /\ signal' = [signal EXCEPT ![c] = (Owner(c) \in stopped \/ runtimeDead)]
    /\ UNCHANGED <<released, stopped, runtimeDead, entries, effects,
                    delivered, badEffect, crossCancel, staleRelease>>

\* Both an exact callback and a wrong-origin callback consume one-use admission.
\* A callback can arrive after release or repeat after the first handler entry.
Callback(c, matches) ==
    /\ c \in used
    /\ entries[c] < 2
    /\ LET owns == bound[Owner(c)] = c
           admit == (owns /\ matches /\ ~signal[c])
                    \/ (Fault = "late-admission" /\ ~owns /\ matches)
       IN /\ bound' = IF owns THEN [bound EXCEPT ![Owner(c)] = None] ELSE bound
          /\ entries' = IF admit THEN [entries EXCEPT ![c] = @ + 1] ELSE entries
          /\ signal' = IF Fault = "late-admission" /\ ~owns /\ admit
                       THEN [signal EXCEPT ![c] = FALSE] ELSE signal
    /\ UNCHANGED <<used, released, stopped, runtimeDead, effects,
                    delivered, badEffect, crossCancel, staleRelease>>

Release(c) ==
    /\ c \in used \ released
    /\ released' = released \cup {c}
    /\ bound' = IF bound[Owner(c)] = c \/ Fault = "stale-release"
                THEN [bound EXCEPT ![Owner(c)] = None] ELSE bound
    /\ signal' = IF Fault = "no-release-abort" THEN signal
                 ELSE IF Fault = "cross-cancel"
                      THEN [d \in Calls |-> IF d \in used THEN TRUE ELSE signal[d]]
                      ELSE [signal EXCEPT ![c] = TRUE]
    /\ crossCancel' = (crossCancel \/ (Fault = "cross-cancel" /\
           \E d \in used : Owner(d) # Owner(c) /\ ~Cancelled(d) /\ ~signal[d]))
    /\ staleRelease' = (staleRelease \/ (Fault = "stale-release" /\
           bound[Owner(c)] \notin {None, c}))
    /\ UNCHANGED <<used, stopped, runtimeDead, entries, effects, delivered, badEffect>>

Stop(u) ==
    /\ u \notin stopped
    /\ stopped' = stopped \cup {u}
    /\ signal' = [c \in Calls |-> IF c \in used /\ Owner(c) = u THEN TRUE ELSE signal[c]]
    /\ UNCHANGED <<bound, used, released, runtimeDead, entries, effects,
                    delivered, badEffect, crossCancel, staleRelease>>

RuntimeExit ==
    /\ ~runtimeDead
    /\ runtimeDead' = TRUE
    /\ signal' = [c \in Calls |-> IF c \in used THEN TRUE ELSE signal[c]]
    /\ UNCHANGED <<bound, used, released, stopped, entries, effects,
                    delivered, badEffect, crossCancel, staleRelease>>

\* Cooperative effect: the handler checks its effective signal immediately
\* before this abstract effect. This does not model a check/write atomicity guarantee.
Effect(c) ==
    /\ entries[c] > 0 /\ c \notin effects /\ ~signal[c]
    /\ effects' = effects \cup {c}
    /\ badEffect' = (badEffect \/ Cancelled(c))
    /\ UNCHANGED <<bound, used, released, stopped, runtimeDead, signal,
                    entries, delivered, crossCancel, staleRelease>>

\* Per-member channel result delivery (ToolsSandbox Promise C):
\* results are keyed by (lifetimeId, role, callId) and matched to ToolsSandboxCallRef
\* so colliding logical call numbers across shared-sandbox members never cross-deliver.
DeliverResult(c, u) ==
    /\ c \in effects
    /\ \A v \in Users : c \notin delivered[v]
    /\ \/ u = Owner(c)
       \/ (Fault = "shared-callid-collision" /\ <<u, CallNum(c)>> \in used)
    /\ delivered' = [delivered EXCEPT ![u] = @ \cup {c}]
    /\ UNCHANGED <<bound, used, released, stopped, runtimeDead, signal,
                    entries, effects, badEffect, crossCancel, staleRelease>>

Next ==
    \/ \E c \in Calls : Bind(c) \/ Release(c) \/ Effect(c)
    \/ \E c \in Calls, u \in Users : DeliverResult(c, u)
    \/ \E c \in Calls, matches \in BOOLEAN : Callback(c, matches)
    \/ \E u \in Users : Stop(u)
    \/ RuntimeExit

Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ bound \in [Users -> Calls \cup {None}]
    /\ used \subseteq Calls /\ released \subseteq used /\ stopped \subseteq Users
    /\ runtimeDead \in BOOLEAN /\ signal \in [Calls -> BOOLEAN]
    /\ entries \in [Calls -> 0..2] /\ effects \subseteq Calls
    /\ delivered \in [Users -> SUBSET Calls]
    /\ badEffect \in BOOLEAN /\ crossCancel \in BOOLEAN /\ staleRelease \in BOOLEAN
OneUse == \A c \in Calls : entries[c] <= 1
NoCancelledEffect == ~badEffect
SiblingIsolation == ~crossCancel
NoCrossMemberResult == \A u \in Users : \A c \in delivered[u] : Owner(c) = u
ReleaseKeepsNewBinding == ~staleRelease
CancellationVisible == \A c \in used : Cancelled(c) => signal[c]
W_NoSharedSameCallIdIsolated ==
    ~(Owners = 2
      /\ (<<1, 1>> \in delivered[1])
      /\ (<<2, 1>> \in delivered[2])
      /\ ~crossCancel
      /\ NoCrossMemberResult)
=============================================================================
