------------------------------ MODULE McpDispatch ------------------------------
(* MCP dispatch under per-method identity rows (IDENT-MANIFEST, items 11+15). *)
(*                                                                           *)
(* One session X uses one MCP server. Two methods: A is credentialed (its     *)
(* binding has a credential target) and B is public (no credential at all).  *)
(* Two overlapping calls, cA on A and cB on B, run on the session's one       *)
(* worker-owned STDIO host (key: server, session). The worker authorizes a    *)
(* call on the current row (X in visibleTo, Y resolved), starts the host      *)
(* lazily (a concurrent first call joins the one start), and writes the frame *)
(* only after rechecking the policy generation, the decision, Y and the host  *)
(* generation. A credentialed forward creates a grant for exactly that call:  *)
(* method, Y, host generation, policy generation. The host process may send   *)
(* relay frames naming any grant id (or none); the relay honors a frame only  *)
(* under a live grant whose method, Y and generations match, and sends with   *)
(* Y's credential itself (no token reaches the host). A grant ends at the     *)
(* call's completion, its cancellation, host teardown (revocation) and every  *)
(* policy publication.                                                       *)
(*                                                                           *)
(* The HTTP gate path (call cH on A over HTTP) authorizes, awaits a token     *)
(* fetch or an approval, then sends; the send rechecks the generation, the   *)
(* decision and Y, and never switches credentials.                           *)
(*                                                                           *)
(* A reload (Publish) moves the policy generation and may remove X from a     *)
(* method's visibleTo or change its Y. A changed binding tears the host down  *)
(* (Teardown) before the key is used again.                                  *)
(*                                                                           *)
(* Broken variants TLC must report VIOLATED: NoGrantCheck (the relay honors  *)
(* any frame), KeepGrantOnEnd (completion, cancellation, teardown and         *)
(* publication do not end grants), PublicGrant (a public call gets a grant), *)
(* NoForwardRecheck (the frame write and the HTTP send use the                *)
(* authorization-time decision), NoCoalesce (each first call spawns a host). *)
EXTENDS Naturals

CONSTANTS NoGrantCheck, KeepGrantOnEnd, PublicGrant, NoForwardRecheck, NoCoalesce, MaxGen

Calls == {"cA", "cB"}
Method == [c \in Calls |-> IF c = "cA" THEN "A" ELSE "B"]
Methods == {"A", "B"}
Credentialed(m) == m = "A"
Execs == {"y1", "y2"}
GrantIds == Calls \cup {"none"}

VARIABLES
    pgen,         \* policy generation (moves on every publication)
    admit,        \* [Methods -> BOOLEAN]: X in the method's current visibleTo
    yOf,          \* [Methods -> Execs]: the method's current Y for X
    host,         \* "none" | "starting" | "live"
    hgen,         \* host generation (moves on teardown)
    procs,        \* host processes of the key that are not reaped
    st,           \* [Calls -> {"idle","authorized","waiting","forwarded","done","refused"}]
    auth,         \* [Calls -> [pg, y, hg]] recorded at authorization
    grant,        \* [Calls -> [live, m, y, hg, pg]]
    credUse,      \* [Calls -> 0..3]: credential uses attributed to each call
    badSend,      \* a relay send outside a live matching grant of a forwarded call
    sendAfterEnd, \* a relay send naming the grant of a call that already ended
    authOrder,    \* a credential use or send for a call not yet forwarded
    fwdStale,     \* a frame written under a stale generation, decision or Y
    fwdRefused,   \* a frame refused at the recheck
    hst, hauth,   \* HTTP call cH: "idle"|"authorized"|"fetched"|"sent"|"refused"; [pg, y]
    httpBad,      \* an HTTP send under a stale generation, decision or Y
    sends         \* honored relay sends
vars == <<pgen, admit, yOf, host, hgen, procs, st, auth, grant, credUse, badSend, sendAfterEnd, authOrder,
          fwdStale, fwdRefused, hst, hauth, httpBad, sends>>

NoGrant == [live |-> FALSE, m |-> "A", y |-> "y1", hg |-> 0, pg |-> 0]

TypeOK ==
    /\ pgen \in 0..MaxGen /\ hgen \in 0..MaxGen /\ procs \in 0..2
    /\ admit \in [Methods -> BOOLEAN] /\ yOf \in [Methods -> Execs]
    /\ host \in {"none", "starting", "live"}
    /\ st \in [Calls -> {"idle", "authorized", "waiting", "forwarded", "done", "refused"}]
    /\ auth \in [Calls -> [pg: 0..MaxGen, y: Execs, hg: 0..MaxGen]]
    /\ grant \in [Calls -> [live: BOOLEAN, m: Methods, y: Execs, hg: 0..MaxGen, pg: 0..MaxGen]]
    /\ credUse \in [Calls -> 0..3]
    /\ hst \in {"idle", "authorized", "fetched", "sent", "refused"} /\ hauth \in [pg: 0..MaxGen, y: Execs]
    /\ badSend \in BOOLEAN /\ sendAfterEnd \in BOOLEAN /\ authOrder \in BOOLEAN
    /\ fwdStale \in BOOLEAN /\ fwdRefused \in BOOLEAN /\ httpBad \in BOOLEAN
    /\ sends \in 0..3

Init ==
    /\ pgen = 0 /\ admit = [m \in Methods |-> TRUE] /\ yOf = [m \in Methods |-> "y1"]
    /\ host = "none" /\ hgen = 0 /\ procs = 0
    /\ st = [c \in Calls |-> "idle"]
    /\ auth = [c \in Calls |-> [pg |-> 0, y |-> "y1", hg |-> 0]]
    /\ grant = [c \in Calls |-> NoGrant]
    /\ credUse = [c \in Calls |-> 0]
    /\ badSend = FALSE /\ sendAfterEnd = FALSE /\ authOrder = FALSE /\ fwdStale = FALSE /\ fwdRefused = FALSE
    /\ hst = "idle" /\ hauth = [pg |-> 0, y |-> "y1"] /\ httpBad = FALSE /\ sends = 0

Ended(g) == [g EXCEPT !.live = KeepGrantOnEnd /\ g.live]

Flags == <<badSend, sendAfterEnd, authOrder, fwdStale, fwdRefused, httpBad, sends, credUse>>
Http == <<hst, hauth>>

\* ---- STDIO path ------------------------------------------------------------

Authorize(c) ==
    /\ st[c] = "idle"
    /\ IF admit[Method[c]]
       THEN /\ st' = [st EXCEPT ![c] = "authorized"]
            /\ auth' = [auth EXCEPT ![c] = [pg |-> pgen, y |-> yOf[Method[c]], hg |-> hgen]]
       ELSE /\ st' = [st EXCEPT ![c] = "refused"] /\ UNCHANGED auth
    /\ UNCHANGED <<pgen, admit, yOf, host, hgen, procs, grant, Flags, Http>>

\* A cold host: the first authorized call starts it (NoCoalesce: a concurrent first call spawns again).
StartHost(c) ==
    /\ st[c] = "authorized"
    /\ \/ /\ host = "none" /\ host' = "starting" /\ procs' = procs + 1
          /\ auth' = [auth EXCEPT ![c].hg = hgen]
       \/ /\ host = "starting" /\ NoCoalesce /\ procs < 2 /\ procs' = procs + 1
          /\ UNCHANGED <<host, auth>>
    /\ st' = [st EXCEPT ![c] = "waiting"]
    /\ UNCHANGED <<pgen, admit, yOf, hgen, grant, Flags, Http>>

\* A concurrent first call joins the one start (or the live host).
JoinStart(c) ==
    /\ st[c] = "authorized" /\ host \in {"starting", "live"} /\ ~NoCoalesce
    /\ st' = [st EXCEPT ![c] = "waiting"]
    /\ auth' = [auth EXCEPT ![c].hg = hgen]
    /\ UNCHANGED <<pgen, admit, yOf, host, hgen, procs, grant, Flags, Http>>

HostUp ==
    /\ host = "starting" /\ host' = "live"
    /\ UNCHANGED <<pgen, admit, yOf, hgen, procs, st, auth, grant, Flags, Http>>

Current(c) == /\ auth[c].pg = pgen /\ auth[c].hg = hgen
              /\ admit[Method[c]] /\ yOf[Method[c]] = auth[c].y

\* The frame write: recheck everything, then a grant for a credentialed call (PublicGrant: for every call).
Forward(c) ==
    /\ st[c] = "waiting" /\ host = "live"
    /\ IF Current(c) \/ NoForwardRecheck
       THEN /\ st' = [st EXCEPT ![c] = "forwarded"]
            /\ grant' = IF Credentialed(Method[c]) \/ PublicGrant
                        THEN [grant EXCEPT ![c] = [live |-> TRUE, m |-> Method[c], y |-> yOf[Method[c]], hg |-> hgen, pg |-> pgen]]
                        ELSE grant
            /\ fwdStale' = (fwdStale \/ ~Current(c))
            /\ UNCHANGED fwdRefused
       ELSE /\ st' = [st EXCEPT ![c] = "refused"] /\ fwdRefused' = TRUE
            /\ UNCHANGED <<grant, fwdStale>>
    /\ UNCHANGED <<pgen, admit, yOf, host, hgen, procs, auth, badSend, sendAfterEnd, authOrder, httpBad, sends, credUse, Http>>

\* The host process asks the relay to send, from call c's context, naming grant id g (another call's, or none).
Matches(c, g) == /\ g # "none" /\ grant[g].live /\ grant[g].m = Method[c]
                 /\ grant[g].hg = hgen /\ grant[g].pg = pgen /\ grant[g].y = yOf[Method[c]]
RelayFrame(c, g) ==
    /\ host = "live" /\ sends < 3
    /\ Matches(c, g) \/ NoGrantCheck
    /\ sends' = sends + 1
    /\ credUse' = [credUse EXCEPT ![c] = IF credUse[c] < 3 THEN credUse[c] + 1 ELSE 3]
    /\ badSend' = (badSend \/ ~Matches(c, g) \/ st[c] # "forwarded")
    /\ sendAfterEnd' = (sendAfterEnd \/ (g # "none" /\ st[g] \in {"done", "refused"}))
    /\ authOrder' = (authOrder \/ st[c] # "forwarded")
    /\ UNCHANGED <<pgen, admit, yOf, host, hgen, procs, st, auth, grant, fwdStale, fwdRefused, httpBad, Http>>

\* Completion (the response frame reaches the worker) or cancellation: the call's grant ends.
Finish(c) ==
    /\ st[c] = "forwarded"
    /\ st' = [st EXCEPT ![c] = "done"]
    /\ grant' = [grant EXCEPT ![c] = Ended(grant[c])]
    /\ UNCHANGED <<pgen, admit, yOf, host, hgen, procs, auth, Flags, Http>>

Cancel(c) ==
    /\ st[c] \in {"authorized", "waiting", "forwarded"}
    /\ st' = [st EXCEPT ![c] = "done"]
    /\ grant' = [grant EXCEPT ![c] = Ended(grant[c])]
    /\ UNCHANGED <<pgen, admit, yOf, host, hgen, procs, auth, Flags, Http>>

\* Revocation: the host is fenced and reaped once; its generation moves; its grants end.
Teardown ==
    /\ host # "none" /\ hgen < MaxGen
    /\ host' = "none" /\ hgen' = hgen + 1 /\ procs' = 0
    /\ grant' = [c \in Calls |-> Ended(grant[c])]
    /\ UNCHANGED <<pgen, admit, yOf, st, auth, Flags, Http>>

\* ---- Policy publication (reload) --------------------------------------------

Publish ==
    /\ pgen < MaxGen
    /\ \E a \in [Methods -> BOOLEAN], y \in [Methods -> Execs]: admit' = a /\ yOf' = y
    /\ pgen' = pgen + 1
    /\ grant' = [c \in Calls |-> Ended(grant[c])]
    /\ UNCHANGED <<host, hgen, procs, st, auth, Flags, Http>>

\* ---- HTTP gate path (call cH on method A) -----------------------------------

HttpAuthorize ==
    /\ hst = "idle"
    /\ IF admit["A"] THEN /\ hst' = "authorized" /\ hauth' = [pg |-> pgen, y |-> yOf["A"]]
                     ELSE /\ hst' = "refused" /\ UNCHANGED hauth
    /\ UNCHANGED <<pgen, admit, yOf, host, hgen, procs, st, auth, grant, Flags>>

\* The token fetch or the approval wait for the authorized Y (an await: publications may interleave).
HttpFetch ==
    /\ hst = "authorized" /\ hst' = "fetched"
    /\ UNCHANGED <<pgen, admit, yOf, host, hgen, procs, st, auth, grant, Flags, hauth>>

HttpCurrent == hauth.pg = pgen /\ admit["A"] /\ yOf["A"] = hauth.y
HttpSend ==
    /\ hst = "fetched"
    /\ IF HttpCurrent \/ NoForwardRecheck
       THEN /\ hst' = "sent" /\ httpBad' = (httpBad \/ ~HttpCurrent)
       ELSE /\ hst' = "refused" /\ UNCHANGED httpBad
    /\ UNCHANGED <<pgen, admit, yOf, host, hgen, procs, st, auth, grant, hauth,
                   badSend, sendAfterEnd, authOrder, fwdStale, fwdRefused, sends, credUse>>

Next ==
    \/ \E c \in Calls: Authorize(c) \/ StartHost(c) \/ JoinStart(c) \/ Forward(c) \/ Finish(c) \/ Cancel(c)
    \/ \E c \in Calls, g \in GrantIds: RelayFrame(c, g)
    \/ HostUp \/ Teardown \/ Publish
    \/ HttpAuthorize \/ HttpFetch \/ HttpSend

Spec == Init /\ [][Next]_vars

\* ---- Safety ------------------------------------------------------------------

\* A relay send happens only under a live grant of a forwarded call's method, Y and both generations.
SendOnlyUnderLiveGrant == ~badSend
\* No send names the grant of a call that already completed, was cancelled or refused.
NoSendAfterEnd == ~sendAfterEnd
\* A public call never causes a credential use.
PublicNoCredential == credUse["cB"] = 0
\* One host process per (server, session).
OneLiveHost == procs <= 1
\* Authorization (and the forward recheck) before any credential use or send.
AuthorizationFirst == ~authOrder
\* A frame is written only under the current generation, decision and Y.
NoStaleForward == ~fwdStale
\* The HTTP gate never sends under a stale generation, a removed caller or a changed Y.
HttpNoStaleSend == ~httpBad

\* ---- Non-vacuity witnesses (each must be VIOLATED: the state is reachable) ---

NoCredentialedSend == sends = 0
NoPublicForward == st["cB"] # "forwarded"
NoOverlap == ~(st["cA"] = "forwarded" /\ st["cB"] = "forwarded")
NoJoinedStart == ~(st["cA"] \in {"waiting", "forwarded"} /\ st["cB"] \in {"waiting", "forwarded"} /\ hgen = 0 /\ procs = 1)
NoForwardRefusal == ~fwdRefused
NoHttpSend == hst # "sent"
NoHttpStaleRefusal == ~(hst = "refused" /\ hauth.pg # pgen)
=============================================================================
