---------------------------- MODULE WorkflowIdentity ----------------------------
(***************************************************************************)
(* Identity propagation across session -> Workflow -> agent step and       *)
(* script step, for Run-as-me ("identity") sessions.                       *)
(*                                                                         *)
(* Code bound (worktree branch run-as-me-workflows):                       *)
(*  - stored mode: a child row inherits its parent's identity (cms.ts      *)
(*    trigger); a fault may store a wrong ("managed") step row.            *)
(*  - agent step: session-manager.ts _workflowStepIdentityRestricted.      *)
(*    Both the Workflow's and the step's lookups must answer user or       *)
(*    managed; otherwise IDENTITY_LOOKUP_UNAVAILABLE. A managed step under *)
(*    a user Workflow is refused. Either user => the step runs Run-as-me:  *)
(*    owner-tokens through the owner delegate only.                        *)
(*  - script step: workflow/script-sandbox.ts classifyScriptIdentity and   *)
(*    runtime.ts. Only an explicit managed answer runs with the worker     *)
(*    env; user => scrubbed env in the sandbox, or                         *)
(*    IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE; anything else =>                *)
(*    IDENTITY_LOOKUP_FAILED.                                              *)
(* FailOpen = TRUE models the earlier "Workflow fail-open lookup" finding  *)
(* (an unknown or failed lookup treated as regular) as a deliberate fault. *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS FailOpen, WrongStepRow, MaxRuns

Modes    == {"user", "managed"}
Outcomes == {"ok", "fail", "missing", "unknown"}
Steps    == {"agent", "script"}
Creds    == {"cluster", "owner", "none"}

VARIABLES rootMode, wfStarted, sandbox, ran, refused, runs

vars == <<rootMode, wfStarted, sandbox, ran, refused, runs>>

\* What a lookup answers for a row whose stored mode is m.
Observe(m, o) == IF o = "ok" THEN m ELSE o

\* The pre-fix rule: anything that is not "user" is regular.
Classify(obs) == IF FailOpen THEN (IF obs = "user" THEN "user" ELSE "managed") ELSE obs

Init ==
    /\ rootMode \in Modes
    /\ wfStarted = FALSE
    /\ sandbox \in BOOLEAN
    /\ ran = {}
    /\ refused = {}
    /\ runs = 0

StartWorkflow ==
    /\ ~wfStarted
    /\ wfStarted' = TRUE
    /\ UNCHANGED <<rootMode, sandbox, ran, refused, runs>>

\* stepMode: the stored row of the agent step (inherited, or a wrong row under the fault).
RunAgent(ow, oa, stepMode) ==
    LET w == Classify(Observe(rootMode, ow))
        a == Classify(Observe(stepMode, oa))
        rec(c, regular) == [kind |-> "agent", creds |-> c, regular |-> regular,
                             lookupsOk |-> (ow = "ok" /\ oa = "ok"), tree |-> rootMode]
    IN
    /\ wfStarted /\ runs < MaxRuns
    /\ runs' = runs + 1
    /\ IF w \notin Modes \/ a \notin Modes
         THEN /\ refused' = refused \cup {"IDENTITY_LOOKUP_UNAVAILABLE"} /\ UNCHANGED ran
       ELSE IF w = "user" /\ a = "managed"
         THEN /\ refused' = refused \cup {"IDENTITY_SESSION_DENIED"} /\ UNCHANGED ran
       ELSE IF w = "user" \/ a = "user"
         THEN /\ ran' = ran \cup {rec("owner", FALSE)} /\ UNCHANGED refused
       ELSE /\ ran' = ran \cup {rec("cluster", TRUE)} /\ UNCHANGED refused
    /\ UNCHANGED <<rootMode, wfStarted, sandbox>>

RunScript(ow) ==
    LET w == Classify(Observe(rootMode, ow))
        rec(c, regular) == [kind |-> "script", creds |-> c, regular |-> regular,
                             lookupsOk |-> (ow = "ok"), tree |-> rootMode]
    IN
    /\ wfStarted /\ runs < MaxRuns
    /\ runs' = runs + 1
    /\ IF w = "managed"
         THEN /\ ran' = ran \cup {rec("cluster", TRUE)} /\ UNCHANGED refused
       ELSE IF w = "user"
         THEN IF sandbox
                THEN /\ ran' = ran \cup {rec("none", FALSE)} /\ UNCHANGED refused
                ELSE /\ refused' = refused \cup {"IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE"} /\ UNCHANGED ran
       ELSE /\ refused' = refused \cup {"IDENTITY_LOOKUP_FAILED"} /\ UNCHANGED ran
    /\ UNCHANGED <<rootMode, wfStarted, sandbox>>

StepRows == IF WrongStepRow THEN Modes ELSE {rootMode}

Next ==
    \/ StartWorkflow
    \/ \E ow, oa \in Outcomes, sm \in StepRows : RunAgent(ow, oa, sm)
    \/ \E ow \in Outcomes : RunScript(ow)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ rootMode \in Modes /\ wfStarted \in BOOLEAN /\ sandbox \in BOOLEAN
    /\ \A r \in ran : r.kind \in Steps /\ r.creds \in Creds
    /\ runs \in 0..MaxRuns

\* No step in an identity tree ever runs with cluster credentials.
NoClusterCredsInIdentityTree == \A r \in ran : r.tree = "user" => r.creds # "cluster"

\* A step that runs as regular (cluster env) had every lookup answer an explicit mode.
LookupFailureNeverRegular == \A r \in ran : r.regular => r.lookupsOk

\* An agent step in an identity tree acts only as the owner; a script there holds no credentials.
IdentityStepsScoped == \A r \in ran : r.tree = "user" =>
    (r.kind = "agent" => r.creds = "owner") /\ (r.kind = "script" => r.creds = "none")

\* Non-vacuity witnesses: each is EXPECTED to be violated (the behaviour is reachable).
NoOwnerAgentStep    == ~(\E r \in ran : r.tree = "user" /\ r.kind = "agent" /\ r.creds = "owner")
NoSandboxedScript   == ~(\E r \in ran : r.tree = "user" /\ r.kind = "script" /\ r.creds = "none")
NoRegularStep       == ~(\E r \in ran : r.tree = "managed" /\ r.regular)
NoSandboxRefusal    == "IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE" \notin refused
NoLookupRefusal     == "IDENTITY_LOOKUP_UNAVAILABLE" \notin refused
=============================================================================
