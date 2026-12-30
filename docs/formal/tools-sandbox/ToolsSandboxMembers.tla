------------------------- MODULE ToolsSandboxMembers -------------------------
(* Sessions that share one sandbox. Each one has two roles: its agent and its
   portal ("control"). All of them can use the same number for a call, and a
   session can move to another Worker while its call runs.
   How a call ends is ToolsSandboxCallEnd. Here a call only runs or is over. *)
EXTENDS Naturals, FiniteSets
CONSTANTS
    Without,     (* the rules that are taken away in this case *)
    World,       (* what happens: "move", "new-tools", "leave", "portals" (a second portal gets the requests of the session) *)
    SecondCall,  (* the agent of session "a" has two calls *)
    MaxEpoch
AllRules == {
    "full-name",        (* a call is found by session, role and number *)
    "epoch",            (* only the newest channel of a session and role starts, asks or ends *)
    "one-writer",       (* a write needs its folder free of other sessions and roles *)
    "only-members",     (* only an active member gets a folder *)
    "tools-accepted",   (* a call runs only with the tool definitions that the pod accepted *)
    "ask-with-old-tools", (* to ask about a call or to end it needs no new tool definitions *)
    "ask-changes-nothing", (* and it does not change them *)
    "portal-waits",     (* a portal takes the channel only when no other portal waits for a command *)
    "wait-ends"         (* a command counts only until its own time limit, also when its portal is gone *)
    }
ASSUME Without \subseteq AllRules /\ World \subseteq {"move", "new-tools", "leave", "portals"}
Rule(r) == r \notin Without
(* <<session, role, number>>. The number can be the same everywhere. *)
Calls == {<<"a", "agent", 17>>, <<"a", "control", 17>>, <<"b", "agent", 17>>} \cup (IF SecondCall THEN {<<"a", "agent", 18>>} ELSE {})
Session(c) == c[1]
Channel(c) == <<c[1], c[2]>>
Channels == {Channel(c) : c \in Calls}
Sessions == {Session(c) : c \in Calls}
Workers == IF {"move", "portals"} \cap World # {} THEN {1, 2} ELSE {1}    (* or two portals *)
Tools(w) == IF "new-tools" \in World THEN w ELSE 1    (* Worker 2 has a newer image *)
VARIABLES
    call,      (* state (none, runs, over), folder, tools; ordered: its own session ended it; hurt: somebody else did or got its result *)
    epoch,     (* the newest channel in the database *)
    handle,    (* the channel that a Worker has *)
    podTools,  (* the definitions that the pod accepted *)
    member,    (* active, leaving, gone *)
    late,      (* an old Worker did something in the pod *)
    waited     (* "portals": the time limit of the command of the portal is not over, and it has no end yet *)
vars == <<call, epoch, handle, podTools, member, late, waited>>
Init ==
    /\ call = [c \in Calls |-> [state |-> "none", folder |-> 0, tools |-> 0, ordered |-> FALSE, hurt |-> FALSE]]
    /\ epoch = [k \in Channels |-> 0] /\ handle = [w \in Workers |-> [k \in Channels |-> 0]]
    /\ podTools = 1 /\ member = [s \in Sessions |-> "active"] /\ late = FALSE /\ waited = FALSE
TypeOK ==
    /\ \A c \in Calls : call[c].state \in {"none", "runs", "over"} /\ call[c].folder \in 0..2 /\ call[c].tools \in 0..2
    /\ epoch \in [Channels -> 0..MaxEpoch] /\ podTools \in 1..2 /\ member \in [Sessions -> {"active", "leaving", "gone"}] /\ late \in BOOLEAN /\ waited \in BOOLEAN
Runs(c) == call[c].state = "runs"
MayUse(w, k) == handle[w][k] # 0 /\ (handle[w][k] = epoch[k] \/ ~Rule("epoch"))
Late(w, k) == late' = (late \/ handle[w][k] # epoch[k])

TakeChannel(w, k) ==
    /\ epoch[k] < MaxEpoch /\ (handle[w][k] # epoch[k] \/ epoch[k] = 0)
    /\ k[2] = "control" => epoch[k] = 0
    /\ epoch' = [epoch EXCEPT ![k] = @ + 1] /\ handle' = [handle EXCEPT ![w][k] = epoch[k] + 1]
    /\ call' = [c \in Calls |-> IF ~Rule("full-name") /\ Runs(c) /\ Session(c) = k[1] /\ Channel(c) # k THEN [call[c] EXCEPT !.state = "over", !.hurt = TRUE] ELSE call[c]]
    /\ UNCHANGED <<podTools, member, late, waited>>
(* A second portal gets a request of the same session. The answer to the command of the first one would not reach it any more.
   The question and the new owner are one step: the database has both in one transaction, and a start waits for it. *)
MoveChannel(w, k) ==
    /\ "portals" \in World /\ k[2] = "control" /\ epoch[k] \in 1..(MaxEpoch - 1) /\ handle[w][k] # epoch[k]
    /\ ~waited \/ ~Rule("portal-waits")
    /\ epoch' = [epoch EXCEPT ![k] = @ + 1] /\ handle' = [handle EXCEPT ![w][k] = epoch[k] + 1]
    /\ call' = [c \in Calls |-> IF waited /\ Channel(c) = k THEN [call[c] EXCEPT !.hurt = TRUE] ELSE call[c]]
    /\ UNCHANGED <<podTools, member, late, waited>>
TimeOver == waited /\ Rule("wait-ends") /\ waited' = FALSE /\ UNCHANGED <<call, epoch, handle, podTools, member, late>>
(* The pod changes its definitions only when nothing runs in it. *)
AcceptTools(w) ==
    /\ podTools # Tools(w) /\ \A c \in Calls : ~Runs(c)
    /\ \E k \in Channels : MayUse(w, k)
    /\ podTools' = Tools(w) /\ UNCHANGED <<call, epoch, handle, member, late, waited>>
Start(w, c) ==
    /\ call[c].state = "none" /\ MayUse(w, Channel(c)) /\ Late(w, Channel(c))
    /\ member[Session(c)] = "active" \/ ~Rule("only-members")
    /\ podTools = Tools(w) \/ ~Rule("tools-accepted")
    /\ \E f \in 1..2 :
        /\ \A d \in Calls : Runs(d) /\ call[d].folder = f /\ Rule("one-writer") => Channel(d) = Channel(c)
        /\ call' = [call EXCEPT ![c] = [@ EXCEPT !.state = "runs", !.folder = f, !.tools = Tools(w)]]
    /\ waited' = (waited \/ ("portals" \in World /\ c[2] = "control")) /\ UNCHANGED <<epoch, handle, podTools, member>>
Ends(c) ==
    /\ Runs(c)
    /\ \E d \in Calls :
        /\ d = c \/ (~Rule("full-name") /\ d[3] = c[3] /\ Runs(d))
        /\ call' = [call EXCEPT ![d] = [@ EXCEPT !.state = "over", !.hurt = (@ \/ d # c)]]
    /\ waited' = (waited /\ c[2] # "control") /\ UNCHANGED <<epoch, handle, podTools, member, late>>
Asks(w, c) ==
    /\ Runs(c) /\ MayUse(w, Channel(c)) /\ ~Rule("ask-changes-nothing") /\ podTools # Tools(w)
    /\ podTools' = Tools(w) /\ UNCHANGED <<call, epoch, handle, member, late, waited>>
Cancels(w, c) ==
    /\ Runs(c) /\ MayUse(w, Channel(c)) /\ Late(w, Channel(c))
    /\ podTools = Tools(w) \/ Rule("ask-with-old-tools")
    /\ \E d \in Calls :
        /\ d = c \/ (~Rule("full-name") /\ d[3] = c[3] /\ Runs(d))
        /\ call' = [call EXCEPT ![d] = [@ EXCEPT !.state = "over", !.ordered = (d = c), !.hurt = (@ \/ d # c)]]
    /\ waited' = (waited /\ c[2] # "control") /\ UNCHANGED <<epoch, handle, podTools, member>>
Leave(s) == "leave" \in World /\ member[s] = "active" /\ member' = [member EXCEPT ![s] = "leaving"] /\ UNCHANGED <<call, epoch, handle, podTools, late, waited>>
Left(s) ==
    /\ member[s] = "leaving" /\ \A c \in Calls : Session(c) = s => ~Runs(c)
    /\ member' = [member EXCEPT ![s] = "gone"] /\ UNCHANGED <<call, epoch, handle, podTools, late, waited>>

Next == \/ \E w \in Workers, k \in Channels : TakeChannel(w, k) \/ MoveChannel(w, k)
        \/ TimeOver
        \/ \E w \in Workers : AcceptTools(w)
        \/ \E w \in Workers, c \in Calls : Start(w, c) \/ Asks(w, c) \/ Cancels(w, c)
        \/ \E c \in Calls : Ends(c)
        \/ \E s \in Sessions : Leave(s) \/ Left(s)
Spec == Init /\ [][Next]_vars
(* A command does not have to end by itself. Its session can always end it, and the pod then takes the new definitions.
   But a portal can be gone. *)
FairSpec ==
    /\ Spec /\ WF_vars(TimeOver)
    /\ \A w \in Workers : WF_vars(AcceptTools(w)) /\ \A c \in Calls : WF_vars("portals" \notin World /\ Cancels(w, c))

Inv_NobodyElseEndsOrReadsACall == \A c \in Calls : ~call[c].hurt
Inv_OldWorkerDoesNothing == ~late
Inv_OneWriterPerFolder == \A c, d \in Calls : Runs(c) /\ Runs(d) /\ call[c].folder = call[d].folder => Channel(c) = Channel(d)
Inv_OnlyMembersWrite == \A c \in Calls : Runs(c) => member[Session(c)] # "gone"
Inv_RunsWithAcceptedTools == \A c \in Calls : Runs(c) => call[c].tools = podTools
Live_NewToolsArrive == \A k \in Channels : (2 \in Workers /\ handle[2][k] # 0 /\ handle[2][k] = epoch[k] /\ epoch[k] = MaxEpoch) ~> podTools = 2 \/ \E c \in Calls : call[c].state = "none"
(* A second portal never waits for ever, also when the command still runs. *)
Live_PortalGetsItsTurn == []<>(~waited)
Wit_PortalTakesOver == ~\E c \in Calls : Runs(c) /\ c[2] = "control" /\ epoch[Channel(c)] = 2
Wit_SameNumberInTwoSessions == ~\E c, d \in Calls : c # d /\ c[3] = d[3] /\ Session(c) # Session(d) /\ Runs(c) /\ Runs(d)
Wit_MoveLeavesPortalCall == ~\E c, d \in Calls : Runs(c) /\ c[2] = "control" /\ Session(d) = Session(c) /\ d[2] = "agent" /\ epoch[Channel(d)] = 2 /\ Runs(d)
Wit_NewToolsAfterOldCall == ~(podTools = 2 /\ \E c, d \in Calls : call[c].tools = 1 /\ call[c].state = "over" /\ call[d].tools = 2)
=============================================================================
