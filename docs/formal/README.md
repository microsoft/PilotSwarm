# Formal models (TLA+) of the PilotSwarm orchestrations

This folder holds TLA+ models of the core PilotSwarm orchestrations, with the
case tables, runners and settings templates to check them with TLC. A TLC pass is a
**bounded check, not a proof**: it explores a small, finite version of the
model. A violation is a counterexample of the model; it needs a check against
the code before it is called a bug.

Some commit IDs in these folders name development commits that are not in the
public history.

## 1. Orchestration areas and model folders

There are three core areas:

1. The **durable session orchestration** (`packages/sdk/src/orchestration.ts`,
   `orchestration*/` files, `orchestration-registry.ts`).
2. The **Workflow controller and store** (`packages/sdk/src/workflow/`:
   live `controller/`, frozen `controller_*/`, `controller-registry.ts`,
   `controller-version.ts`, shared activities in `runtime.ts`, `store.ts`,
   `parallel.ts`).
3. **Session hydration and dehydration**: the dehydrate, hydrate and
   checkpoint activities and the snapshot commit in
   `packages/sdk/src/session-proxy.ts` and `session-manager.ts`; the
   orchestration's dehydrate and rehydrate paths in
   `packages/sdk/src/orchestration/lifecycle.ts`; the `shouldRehydrate` timers;
   the rehydration messages carried across continue-as-new. Its models live in
   `session-orchestration/`.

| Orchestration area | Model folder | Modules | Main code files | Binding head | Last full TLC run |
|---|---|---|---|---|---|
| Named sandbox checkout custody, recovery and mount leases | [tools-sandbox](tools-sandbox/README.md#named-sandbox-checkouts) | `ToolsSandboxNamedCheckout` | `examples/repo-workspaces/repo-service.mjs`, `provider.mjs` | `b4cb69df0` | 2026-12-19: 59 directed cases as expected (7 safety checks, 28 fault controls, 24 witnesses) |
| Durable session orchestration: turn loop, turn commit, timers, child delivery, delivery identity; 1.0.83 owned retry and intake run loop; worker shutdown; 1.0.83 as the latest version (hand-off from 1.0.82, deploy, digest window, prompt merge rule, forced refresh) | `session-orchestration/` | `TurnLoop`, `TurnCommit`, `TimerGeneration`, `TimerHandoff`, `TimerInterrupt`, `TimerStarvation`, `ChildDelivery`, `DeliveryIdentity`; `OwnedRetry`, `IntakeDrain`, `WorkerShutdown`, `CarriedGiveBack`, `VersionHandoff`, `RollingDeploy`, `DigestWindow`, `MergeRule`, `ForcedRefresh`, `RuntimeLoss` | `orchestration/{queue,turn,lifecycle,agents,state}.ts`, `orchestration-registry.ts`; `orchestration_1_0_83/{queue,turn,lifecycle,state,runtime,intake-state,intake-wiring}.ts`, `activity-routing.ts`, `worker.ts` | `198ad79a` (orchestration 1.0.82; the same code on main and at `e76a6133`); `e76a6133` for the 1.0.83 run loop (behind the Workflow test option) and the worker shutdown; `bb162ed8` (identical at `8aaf5435`, v0.8.10) for `CarriedGiveBack`; `f4ef5cd8` for `RuntimeLoss` rl1 and `0b338528` for rl2 (rebased onto main `1f6af957`, 0.8.18); `e4cc41b7` for `RuntimeLoss` with `TurnCut` (#382 with main #410 and its second review) | 2026-10-27: 38 cases, 21 PASS, 17 FAIL (12 describe the code: 7 likely bugs, 5 design limits; 5 deliberate faults); all matched their predictions. 2026-11-08, so3: 36 of 36 as expected, two design limits, both accepted as known limits (a 1.0.83 session fails at its first continue-as-new while 1.0.82 is the latest version; a legacy session's dehydrate cut by the shutdown deadline loses its local state if the worker folder does not survive), no new code finding. so4b to so5b: the 1.0.83 late-cancel give-back; three code findings fixed in place, so5b 48 of 48 as expected. ws2 (final review): `WorkerShutdown` with steps started after the deadline and overlapping, 11 of 11 as expected. Re-run on v0.8.10 (`8aaf5435`): all as expected. Latest-1.0.83 batch (to `91def26a`): every case as expected; findings fixed (sender stamping, the frozen 1.0.82 entry, a person's quoted runtime header); known limits: a rolling version flip, 1.0.82-queued prompts; tf1 (2026-11-10, an agent child's turn that fails terminally, bound to `069eca30`): 63 of 63 and 72 of 72 as expected; rl1 (2026-11-23, issue #329, a Copilot runtime that dies; re-run 2026-11-24 bound to `261ea6c7` on 0.8.17, then to `f4ef5cd8` on 0.8.18): 15 of 15 as expected, the fix holds and main's four defects are reproduced; rl2 (2026-11-24, bound to `dd1029c6`, re-run bound to `0b338528` on 0.8.18, review M1 of #376: a first turn with an empty store, the eviction sweep and the legacy publish guard): 23 of 23 `RuntimeLoss` cases as expected (rl1's 15 unchanged and 8 new), the sweep that published a lost first turn's dirty dir is reproduced on the code before the guard; the whole folder at `e4cc41b7` (2026-11-30, `TurnCut` with tc3 and main #410): 236 of 236 as expected (89 PASS, 147 expected violations, 0 PARTIAL, 0 VOID); es1 (2026-12-24, issue #594, a session that was told to end always ends): 59 of 59 `OwnedRetry` cases as expected |
| Workflow core: run, wait, admission, lifecycle, session commands, receive, send | `workflow/` | `WorkflowRun`, `Wait`, `Admission`, `Lifecycle`, `SessionCommands`, `Receive`, `Send` | `workflow/runtime.ts`, `store.ts`, `service.ts` | `9fcbf377` | 129 cases (4 retired in the version collapse); no complete run recorded in the folder's notes |
| Workflow execution graph, agent children, parent queue, recover, paging, paused runs, tool-session lease | `workflow/orchestration/` | `WfGraph`, `WfAgent`, `WfParent`, `WfRecover`, `WfPaging`, `WfPaused`, `WfExecutor`, `WfExecLease`, `WfExecShare` | `workflow/runtime.ts`, `store.ts`, `agent-node-service.ts` | `efe44835`, final heads `1f7bdc77`, `a10c2e07`, `8dd3eae1` and later; `9a8d0f66` for `WfGraph`, `WfParent`, `WfPaused`, `WfExecShare` (r3), their fixes at the code of `069eca30` (r4); `WfAgent`, `WfRecover`, `WfPaging` hold for agent sessions that are new per visit; `WfExecutor`, `WfExecLease` are history | r2-final packet (160 of 188 cases): 158 as expected, 2 mismatches (both explained in the folder's README); the other 28 cases have no recorded result. 2026-11-09, r3: 196 of 202 as expected at 300 s; liveness cases re-run at 1,800 s (two not checked); 2 expected values corrected; three findings (a timed cut leaves a decided agent child running; a deletion after another end drops its parent notice; the parent told twice after a crash); r4: the fixes bound at the code of `069eca30` (`0df9e8a4` when run), 79 of 79 as expected (`impl.parent-live-request-n1` at 1,800 s). 283 cases; the two S-RT1b cases of controller 1.8.0 are retired (version collapse); tf1 (2026-11-10, an agent child's turn that fails terminally, bound to `069eca30`): 63 of 63 and 72 of 72 as expected |
| Parallel join (k of n, timer) | `workflow/parallel/` | `WorkflowParallel` | `workflow/parallel.ts`, `runtime.ts`, `store.ts` | `8d568890` (design-pinned) | 2026-11-04, batches p1-p5 with the reminder: 110 of 112 as predicted (model errors fixed and re-run); one complete run not recorded |
| In-turn step reminder | `workflow/reminder/` | `WorkflowReminder` | `workflow/agent-reminder.ts`, `managed-session.ts`, `store.ts` | `8d568890` | 2026-11-04, r1: 18 of 18 as predicted |
| Fork + join (named branches) | `workflow/fork-join/` | `AbsForkJoin`, `WfForkJoin`, `WfForkTokens` | `workflow/runtime.ts`, `store.ts`, `parallel.ts`, `compiler.ts` | `e76a6133` (engine identical to `cf2a3141`) | 2026-11-08, fj3: 91 of 91 as expected (48 PASS, 43 expected violations, 0 PARTIAL); includes the NB-R2 and NB-R5 fault and fix cases |
| Workflow controller idle waits | `workflow/idle-wake/` | `WfIdleWake` | `workflow/runtime.ts` (1.8.0 and 1.9.0 running loops) | `bb162ed8` (identical at `8aaf5435`) | 2026-11-08, so5b: 11 of 11 as expected; finding fixed in place: a wake with no command was not an idle wait, so under a steady wake stream the controller never continued as new. Its four 1.8.0 cases are retired (the Workflow version collapse removes controller 1.8.0) |
| Workflow agent session that continues across visits (session lifecycle "continue", the default for an agent state in the outer graph) | `workflow/continued-session/` | `WfContinuedSession` | `workflow/runtime.ts`, `store.ts`, `agent-host.ts` | `069eca30` (design run at `a1772a01`, before the fixes at `9a8d0f66`) | 2026-11-09, design run: 27 of 27 as expected; findings G1, G2, G3, G5, then the G1 residual (an end asked during a turn) found by binding the G1 fix, then DRR-1, DRR-2, DRR-1b/1c and DR2-001/003 from later reviews; all fixed by `069eca30`. Runs: cc4 39 of 39, cc5d 56 of 59, cc6b 67 of 67, cc6l 4 of 5 (one not checked within 1,800 s, then passed at 3,600 s), cc7 11 of 11, cc9 83 of 83 and cc9l 2 of 2 at the final code, as expected; all 89 cases checked; tf1 (2026-11-10, an agent child's turn that fails terminally, bound to `069eca30`): 63 of 63 and 72 of 72 as expected |
| Workflow messaging request (intent and code models) | `workflow/paired/` | `WorkflowRequestSpec`, `Spec57`, `Code`, `CodeAuth`, `Code57`, wrappers | `workflow/store.ts`, `authority.ts` | `8021c75e`, `57fbb0d6` | 2026-11-01 to 11-02: 14 of 42 cases run: 3 PASS, 7 expected violations, 4 PARTIAL |
| Workflow durable recipient intake | `workflow/paired/recipient/` | 19 modules (`RecipientIntake*`, `RecipientTurn*`, `RecipientExposure*`, `RecipientCancelOrder*`, `MCExposure*`) | `orchestration_1_0_83/intake-*.ts`, `workflow/intake*.ts`, `store.ts`, `session-proxy.ts` | `66739e07`, `5df032f1`, `22a66ef7`, `1e240b0f` | 2026-11-01 to 11-02: 70 of 113 cases run: 23 PASS, 46 expected violations, 1 VOID (model error) |
| Workflow request, variant B | `workflow/paired/request/` | `WorkflowRequestSpec57`, `MCRequestCandidate`, `WorkflowRequestSpecB`, `MCRequestBStrict` | design `docs/proposals/workflow-messaging-request.md` at `2943167c` | `2943167c` | 2026-11-02: 21 of 36 cases run: 4 PASS, 17 expected violations |
| Workflow Decision state on controller 1.2.0: dispatch (the Decision effect 1.1.0, or the test interception), at most two provider deliveries, the ledger claim before each call, settlement once and inert, the pending-only compare-and-swap, cancellation and crashes | `workflow/decision/` | `WorkflowDecision` | `workflow/controller/index.ts`, `workflow/effect_1_1_0/index.ts`, `workflow/runtime.ts` (`runDecision`, `recordEffectResult`), `workflow/store.ts` (`enterScript`, `completeNode`, `endRunIn`), `provider-store.ts`, migration 0100 | `911c5558` | 2026-11-20, dd1: 21 of 21 as expected (5 PASS including one liveness case, 8 deliberate faults each on its rule, 8 witnesses reached; largest 13,504 distinct states); three limits recorded (two crashes after entry leave the node unavailable with no call; a cancellation after entry does not stop the claim and call, whose result then loses; a crash or swallowed failure before settlement leaves a claim unsettled). The proposal's `DecisionEffectCompletion` design model: PASS, 164 distinct states |
| Session resurrection (FB-046, CMS 0094) | `workflow/resurrection/` | `SessionResurrection` | migration 0094 (`cms_create_session` overloads, `cms_create_workflow_session`) | `dbfb61a7` | 2026-11-13: rs3 28 of 28 as expected; FB-052 adoption kept as a finding |
| Run-as-me identity propagation into Workflows: session -> Workflow -> agent step / script step; identity lookup, sandbox availability, owner delegation | `workflow/identity/` | `WorkflowIdentity` | `identity-sessions.ts`, `session-manager.ts` (`_workflowStepIdentityRestricted`), `workflow/script-sandbox.ts` (`classifyScriptIdentity`) | this change | 2026-12-07: 9 cases (run-tlc.sh writes the cfg files), all as expected: `main` and `wrongrow` PASS (120 and 188 distinct states); `failopen` and `failopen_creds` (the old fail-open lookup) violate their rules; 5 non-vacuity witnesses reached |
| MCP dispatch under per-method identity rows: authorization before credential and send, per-call grants on one STDIO host per (server, session), public calls without authority, the HTTP gate's recheck at the send, policy publication | `identity-mcp/` | `McpDispatch` | `mcp-http-gate.ts`, `mcp-dispatch.ts`, `identity-user-fetch.ts` (`assertBeforeSend`), `identity-registry.ts` (`publishMcpToolPolicy`); STDIO host and relay: the step-5 design | `a71753d96` (HTTP) | 2026-12-19: 15 cases (run-tlc.sh writes the cfg files), all as expected: `main` PASS (232,547 distinct states); `nogrant`, `nogrant_order`, `keepgrant`, `publicgrant`, `norecheck`, `norecheck_http` and `nocoalesce` violate their rule; 7 non-vacuity witnesses reached |
| Queued session messages (1.0.91): a session message rechecked at arrival, at release and on every retry, under a hostile change of the pair rule, the identity configuration or a party between any two steps | `session-messaging/` | `QueuedSessionMessage` | `session-messages.ts`, `session-message-admission.ts`, `orchestration/queue.ts` (`drain`, `decide`), `session-proxy.ts` (`recheckSessionMessage`) | this change | 2026-12-16: 11 cases (run-tlc.sh writes the cfg files), all as expected: `main` and `main_legacy` PASS (635 and 2,075 distinct states); `arrival_only`, `v1088_nocheck`, `reuse_allow`, `retry_unchecked` and `trust_fresh_legacy` violate their rule; 4 non-vacuity witnesses reached |
| Session hydration and dehydration | `session-orchestration/` | the existing modules (1.0.82); `RehydrationNotice`, `SnapshotWarmDrop`; `RuntimeLoss`; `TurnCut` | `session-proxy.ts`, `session-manager.ts`, `session-lifecycle.ts`, `orchestration/lifecycle.ts`, `orchestration/queue.ts` | 1.0.82 as above; `e76a6133` for the two new modules; `f4ef5cd8` for `RuntimeLoss` rl1 and `0b338528` for rl2 (rebased onto main `1f6af957`, 0.8.18); `e4cc41b7` for `RuntimeLoss` and `TurnCut` together (#382 with main #410 and its second review) | 2026-11-08, so2: 16 of 16 as expected, one code finding (a queued prompt cancelled at dispatch loses the rehydration notice); the 1.0.83 fix is bound to `bb162ed8` and passes (so5b, `CarriedGiveBack`, which also covers the carried child digest) and the worker shutdown's release sweep (`WorkerShutdown`). The hydration mechanism is unchanged since 1.0.81. In 1.0.82, already on main, a compact timer item keeps `shouldRehydrate` and an unqueued prompt gives back the rehydration notice. This line adds two edits, both modelled: in 1.0.83 a given-up hydration records an intake attempt, and in every session the warm session is dropped before the snapshot commit after an unsettled aborted run. rl1 (2026-11-23, re-run 2026-11-24 at `261ea6c7`, then at `f4ef5cd8` on 0.8.18, issue #329, `RuntimeLoss`): a turn whose Copilot runtime died is not committed and its turn sentinel stays dirty, so the retry hydrates the last commit on a fresh runtime; 15 of 15 as expected. rl2 (2026-11-24 at `dd1029c6`, re-run at `0b338528` on 0.8.18, review M1 of #376): no legacy publish (the eviction sweep, the dehydrate activity, the drain's dehydrate, the safety checkpoint) archives a dir whose turn sentinel is dirty; the sweep deletes such a dir and the store keeps its last commit; 23 of 23 as expected. tc2 (2026-11-24, `TurnCut`): a turn cut by a drain, a lost activity lock or a terminal cancel is never saved or adopted and runs again; no legacy dehydrate, checkpoint or sweep publishes the cut files; a draining worker keeps a cut session, a live one reclaims it, and a session that ends clears its mark; 26 of 26 as expected. tc3 (2026-11-30, review of #382): every exit of a cut attempt reads the cancellation then, not the cancel poll's last sample; on the code before the fix (`e028109f`) the shutdown releases, a retry adopts, or a live sweep publishes a cut turn. Both fixes at `e4cc41b7` (`CORRESPONDENCE-e4cc41b7-rltc.md`): 236 of 236 as expected. |
| Turn consistency across runtime memory, worker disk, the snapshot store, the CMS and the orchestration history, under store, CMS, lock, worker and runtime failures (issue \#507) | `session-consistency/` | `TurnConsistency` | `session-proxy.ts`, `session-lifecycle.ts`, `session-manager.ts`, `blob-store.ts`, `session-store.ts`, `cms.ts`, the turn-control migrations 0082, 0083, 0107 and 0109, migration 0115, `orchestration/turn.ts` | `6951613a` (`b17e0cf70` / `f4a939b87` for `SbxKind` dedicated sandbox extension) | 2026-12-14 (issue \#520 guard): 193 cases — 22 of 22 directed cases as expected at `6951613a` (plus 17 unchanged directed cases at `b48d49b6` and 154 unchanged unreachable cases); F11 without a lost lock closed, F1–F10, F11 stale-lock (`wit.520-stale-lossy-delete`), and F12–F15 open in its README. 2026-12-16 (`ToolsSandbox` Promise A): 23 of 23 directed cases as expected (`tc.sbx-dedicated-delete` PASS, 2,419,891 distinct states). |
| ToolsSandbox: lifetime, cleanup and stop of a sandbox; how a command ends and when its folder is free; the lock of a save; a start that does not end well; several sessions in one sandbox; a pod that changes at the start of a turn | [tools-sandbox](tools-sandbox/README.md) | `ToolsSandboxLifecycle`, `ToolsSandboxCallEnd`, `ToolsSandboxSaveLock`, `ToolsSandboxStart`, `ToolsSandboxMembers`, `ToolsSandboxPodChange` | `cms.ts`, `managed-session.ts`, `session-manager.ts`, `tools-sandbox.ts`, `tools-sandbox-journal.ts`, `tools-sandbox-cleanup.ts`, `tools-sandbox-workspace.ts`, `tools-sandbox-control.ts`, `workspace-files.ts`, `artifact-tools.ts`, migrations 0115, 0116 and 0117 | the commit of these files | 2026-12-26: 176 cases as expected (37 passes, 25 witnesses, 114 cases that must fail). 2026-12-28: the 9 cases of `ToolsSandboxPodChange` as expected (1 pass, 3 witnesses, 5 cases that must fail) |
| Durable session signals and atomic webhook coalescing (issue \#25, orchestration 1.0.89, migration 0112) | `session-signals/` | `SignalWait`, `WebhookCoalescing` | `orchestration/signals.ts`, `orchestration/queue.ts`, `orchestration/turn.ts`, `migrations/webhooks-0112.ts`, `webhook-store.ts`, `webhook-runtime.ts` | `65cc78cd1` | 8 cases: 2 PASS (safety), 4 expected deliberate faults (gate bypass, child-digest timeout drop, takeover orphan, creator self-follow), 2 non-vacuity witnesses |

### Turn-control attempt-scoped writeback fence (issue #386, migration 0109, 2026-12-12)

`TurnControlAttemptFence.tla` models `cms_turn_start`, `cms_turn_control_add`,
and `cms_complete_turn_writeback` (`packages/sdk/src/migrations/turn-control-attempt-fence-0109.ts`,
`packages/sdk/src/cms.ts`, `packages/sdk/src/session-proxy.ts`, bound to `1b90e781a`) with Duroxide
`lockHolder` separated from DB `active_turn_attempt`. Four configurations were
checked exhaustively with TLC on `Attempts = {"a1","a2","a3"}` (safety) and
`{"a1","a2"}` (witness/faults), `MaxTurn = 1`, `MaxControls = 2`:
- `TurnControlAttemptFence.cfg` (`FenceEnabled = TRUE`, `AllowLateStart = FALSE`): PASS, 11,851 states generated, 5,860 distinct states, depth 18, 0 errors.
- `TurnControlAttemptFence_witness.cfg`: expected violation of `Canary_RaceAndRecoveryReachable` (10-state trace: same-turn race fenced, Steer/Stop accepted, owner writeback clears).
- `TurnControlAttemptFence_fault.cfg` (`FenceEnabled = FALSE`, migration 0082 guard): expected violation of `Inv_ActiveAttemptNeverClearedByOlderAttempt` (7-state trace).
- `TurnControlAttemptFence_late_start_fault.cfg` (`AllowLateStart = TRUE`): expected violation of `Inv_ActiveAttemptNeverClearedByOlderAttempt` (5-state trace reproducing the documented residual in-flight `cms_turn_start` limit).

### Blob snapshot store under a hostile environment (issue #317, 2026-12-12)

`session-orchestration/SnapshotStore.tla` models one session's blob snapshot across two workers: the versioned commit
with its conditional write, the turn preamble's warm, hydrated or fresh start, `hydrate`, the legacy `dehydrate` and
`checkpoint`, the idle and drain sweeps (`packages/sdk/src/blob-store.ts`, `session-manager.ts`, `session-lifecycle.ts`,
bound to `c7a887ef` by `session-orchestration/CORRESPONDENCE-c7a887ef-ss3.md`). Batch ss1 reproduced issue #317 on the code
before its fix. Batch ss2 states six promises to the user as invariants and adds a hostile environment: an upload that
lands while its reply is lost, a crash between two steps, a local delete or extract that stops part-way, and steps
between a legacy path's probe and its upload. All 63 cases ran exhaustively with TLC: 63 of 63 as expected (30 PASS,
33 expected safety violations, 0 PARTIAL, 0 VOID; the largest case has 12,583,896 distinct states). Findings: a partial
local folder that the next turn trusts or the sweep uploads (fixed at four sites, open at the preamble's discard), and
a legacy upload after a stale probe (item 4 of the issue, open). The covered code carries `// TLA+:` comments; see
"Code annotations" in the folder's README.

Batch ss3 (third pass, 2026-12-12, bound to `c7a887ef` by `session-orchestration/CORRESPONDENCE-c7a887ef-ss3.md`) closes
the two open findings and a third gap: one discard rule for every local folder (`session-store.ts` `discardLocalDir`),
a condition on the legacy upload, and a reaper and an install that are renames of one directory entry (new hostile kind
`reap`: a slow hydrate is three steps, and the reaper may take its temp root in between). The model has 89 cases: 89 of
89 as expected (48 PASS, 41 expected safety violations, 0 PARTIAL, 0 VOID; the largest case has 37,732,727 distinct
states). The five cases that failed on purpose in batch ss2 pass on the third pass's code, and the same cases on the
second pass's code (Mode `pass2`) still fail.

### Workflow script test fixtures and admission compatibility (2026-12-16)

[`workflow/test-fixtures/`](workflow/test-fixtures/README.md) binds code
`c9304a390c33e4a7efff8e6836730557cbb79da4`: legacy/new admission call-number
alignment through refusals and modeled crash/redelivery, execution namespaces,
and selector ordering/reuse on assumed eligibility. The executed packet is
`3e39a2bac9417d8563368dd892ed3792b7c0f80b` (same runtime). TLC 2.19 /
TLA+ 1.7.4: 24 of 24 expectations matched, 14 complete safety passes and
10 expected comparison/fault/witness violations, no partial/model-error
results in the final run. Bounds: 16 selector tiers with two entries each,
one or two node executions, two recorded calls after refusals, one crash;
largest positive search 5,184 distinct states. Both the pre-fix mismatch and
silent identical-call shifted-row collision are reproduced. Deterministic
model replies do not independently check stored-response precedence or row
survival; the actual PostgreSQL X/Y replay test supplies response-precedence
evidence. Namespace/error-tag/invalid-admission variants include isomorphic
anchors, not independent semantic proofs. The folder records exact query
domains, the shared eligibility assumption, code correspondence, search depths,
hashes, historical SQL NULL/JSON `null` normalization, rollout limits and the
corrected initial model error. Code checks: 66 units at `e7474466`, 17 native
tests plus eight distinct guide checks at `69f78ea6`; the compiled old `a8a2e2fc`
reader/activity refuses version-2 fixtures from a stubbed store before entry.
This is bounded evidence, not an implementation proof.

The later storage-depth fix at `f7f18066994414698a7b90e6fc4ebe70909b2a46`
preserves the legacy fixture-list depth budget across version-2 serialization
and persisted reads. Its unit and PostgreSQL regressions are separate from
TLC: JSON depth/size remain outside the model. See the
[depth correspondence](workflow/test-fixtures/CORRESPONDENCE.md#storage-depth-follow-up).
The executable model packet and call-number/selector semantics did not change;
TLC was not rerun for this fix.

### Workflow custom-tool callback lifetime (2026-12-07)

[`workflow/tool-invocation/`](workflow/tool-invocation/README.md) complements
`WfExecShare` with one-use callback admission, cancellation before/after entry,
release/rebinding and sibling isolation. Code correspondence binds
`5827da2922b07075eee64f7ab5adac9b8ea83ab5`; the corrected model at
`ab991f501f6b810c8b9a7e0a483f43b21fe9afff` has identical runtime source.
TLC: all 8 expectations matched (3 complete bounded safety passes, 5 deliberate
faults violating their named properties; 0 timeouts/model errors). Bounds are
one or two owners and one or two calls per owner; largest positive search is
512 distinct states. The folder records case-level results, toolchain and
counterexample interpretation. This is not an exactly-once or liveness proof.

### Workflow controller hand-off at continue-as-new (FB-064, 2026-11-13)

[`workflow/handoff/`](workflow/handoff/README.md) models the move of a running
Workflow to the latest controller at continue-as-new, with the carry and approval
gates read from the run's admission version. Batch ch2: 13 of 13 as expected
(6 PASS, 7 VIOLATION, each on its named property). The
[correspondence](workflow/handoff/CORRESPONDENCE-93710d97.md) binds source
`93710d9768b4c281ae2afbcad6e8941395175c15`.

Controller 1.2.0 (2026-11-20): batch ch3 adds the third version. A run admitted
at 1.0.0 or 1.1.0 moves to 1.2.0 with its gates still read from its admission
version (1.2.0's features are 1.1.0's), never moves down, and, because the frozen
parsers refuse a Decision plan, never holds a Decision state. 30 of 30 as expected
(13 PASS, 17 VIOLATION, each on its named property, the 13 FB-064 rows included).
The [correspondence](workflow/handoff/CORRESPONDENCE-911c5558.md) binds source
`911c55582f08b4165ed58d4a0884a6610137e46b`. The Decision state itself is in
[`workflow/decision/`](workflow/decision/README.md).

### Workflow controller freeze correspondence (2026-11-13)

The [controller-freeze correspondence](workflow/CONTROLLER-VERSIONING-163007b5.md)
binds source `163007b5777e6326d69aa09509fa80e724f29d6a`: frozen controller
1.0.0 and live 1.1.0 are separate, registered handlers. New runs use the latest
version; stored admission versions govern a run's first execution and its
feature gates. Since FB-064 every continue-as-new moves a run to the latest
controller, as for sessions. The old pre-release rejection statements in the
core model's historical notes are not the current registry's policy.

The [carry](workflow/carry/CORRESPONDENCE-163007b5.md) and
[approval](workflow/approval/CORRESPONDENCE-163007b5.md) correspondences retain
their prior `ca2` and `ap4` models, bounds and results. No model or TLC run changes
for this behavior-preserving extraction. Its five obligations are frozen-source
identity, live behavior equivalence, version-preserving dispatch, shared activity
guards and equivalent schedules. Thirty recorded histories supply bounded replay
evidence; they do not cover every possible state or replace the historical limits
and results in the table above.

The Workflow models were derived from the intended design first, then
independently from the written code; each model's README states the mapping
from model actions to code, with line ranges at the pinned commit. Line
numbers refer to those commits (`git show <commit>:<path>`), not to the
current head. Where the code has moved on, the binding head says so.

Each model folder has the same files: `*.tla` modules; `cases.tsv` (the case
list the runner reads: id, settings file, module); `cases.json` (one record per
case: its expected result, its note and, under `tlc`, its TLC settings);
`tlc-templates.json` (per module: the order of its constants, the indentation
and the layout of its settings files); `cases-retired.json` where cases were
retired (the code they bound no longer exists; kept for the record, never run);
`run-tlc.sh`, `check-packet.sh`, `SHA256SUMS` and a `README.md` with the
modules, the code binding, the case taxonomy and the recorded results. A folder
whose cases are written by a script has `gen-cases.py`, which writes
`cases.tsv`, `cases.json` and `tlc-templates.json`.

The TLC settings files (`<case>.cfg`) are **generated, never committed**
(`docs/formal/.gitignore`). `tlc_cases.py` renders them from `cases.json` and
`tlc-templates.json`; `run-tlc.sh` and `check-packet.sh` call it before they
use them. When the settings files were last committed (`01caf109`, 1,089
files), the generator reproduced every one of them byte for byte from the
tables (`python3 tlc_cases.py check`, with the retired cases).

Names: Workflow support was called Workflow V2 until the rename that followed the PR 270 collapse. In sections bound to earlier commits, files and identifiers are given by their current names; at those commits the code used `packages/sdk/src/workflow/v2/`, `WorkflowV2*`/`workflowV2*`/`WORKFLOW_V2_*`, `workflow-v2-*` orchestrations, `workflow.v2.*` activities and `workflow_v2_*` database objects (`git show <commit>:<path>`).

Names (2): until the session rename in PR 270, the session that owns Workflow Definitions was called a chat, an agent state's session an agent chat, and the IR field `session` was `chat`. Sections bound to earlier commits use today's names; migration 0088 keeps the old table names, which migration 0089 renames.

## 2. How to run

Java 17 or later and Python 3 are required (Java 21 was used). Download `tla2tools.jar`
v1.7.4 from the TLA+ releases
(`https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar`);
the runner checks its SHA-256.

```sh
cd docs/formal/<folder>
TLA_TOOLS=<dir with tla2tools.jar> ./check-packet.sh      # checks the folder before a run
TLA_TOOLS=<dir with tla2tools.jar> ./run-tlc.sh [out]     # SANY on every module, then TLC on every case
```

- Both scripts first generate the settings files of the cases in `cases.tsv`
  (`python3 ../tlc_cases.py gen <folder>`, found in the folder or above it)
  and remove any other `.cfg` there. To look at them without a run:
  `python3 docs/formal/tlc_cases.py gen docs/formal/<folder>` (`--all` for
  every folder; `--with-retired` adds the retired cases).
- `check-packet.sh` checks that every line of `cases.tsv` passes the runner's
  own guard, that every generated settings file states `CHECK_DEADLOCK`, and
  that `SHA256SUMS` matches. It must print `OK`.
- `run-tlc.sh` runs TLC with `-workers 2 -Xmx2g` and a limit of
  `TLC_CASE_SECONDS` per case (default 300 s). It writes `executions.tsv`
  and one `tlc.log` per case into the output folder, with `generated.sha256`
  (the generator and every settings file it ran). The script's own exit code
  is not the verdict: read `executions.tsv` and the logs.
- TLC exit code **0**: no violation in the bounded search (a pass only if the
  search finished). **12**: a safety violation. **13**: a liveness violation.
  **124**: the case timed out: it is **PARTIAL, never PASS**. Other codes are
  setup or model errors (VOID).
- Compare each result with `expected` in `cases.json`. A case with an expected
  violation passes only if TLC reports the named property with the expected
  cause.

TLC does not run in CI. It runs locally or on demand with each folder's
`run-tlc.sh`. There is no workflow file for it.

To run a folder elsewhere (a packet for another machine), copy the folder,
put `tlc_cases.py` in it, and keep `cases.tsv` and `cases.json` in step if
you cut the case list (`cases.tsv` may list a subset of `cases.json`, in
order). Regenerate `SHA256SUMS` over the committed inputs only.

A TLC pass is a bounded check, not a proof. The models cover small, finite
instances; they check the model, not the TypeScript or PostgreSQL code.

## 3. Adding or updating models

See `.github/skills/tla-formal-validation/SKILL.md` for how to add a model
folder or refresh one after the code changed (`cases.tsv`, `cases.json`,
`tlc-templates.json`, the runners and `SHA256SUMS` must stay in step).

- A folder with `gen-cases.py`: edit its table there and run it; it writes the
  three tables. Never edit its `cases.json` by hand.
- Any other folder: add or edit the case's record in `cases.json` (and its
  line in `cases.tsv`). To table settings files written by hand, put them in
  the folder and run `python3 docs/formal/tlc_cases.py import <folder>`.
- To retire a case whose code no longer exists:
  `python3 docs/formal/tlc_cases.py retire <folder> <case_id> "<reason>"` (a
  folder with `gen-cases.py`: list it in the script's `RETIRED`). Say so in the
  folder's README.
- Then regenerate `SHA256SUMS` (the committed inputs, no `.cfg`) and run
  `check-packet.sh`.

Comments of some modules and settings files were edited when these folders were
prepared for the repository (internal references removed); no definition
changed.
