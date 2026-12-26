# Workflow tool readmission

Status: **Implemented**. This report covers the code in the same revision.
Review base: `d96843fa80eed1fd8514f2aeb0f3b6e33b5fb580`. Issue \#580. Related: \#300.

Compatible tool edits no longer stop calls. An incompatible call pauses its run before the step can take a failure route.
Readmission keeps prior results and variables and retries the interrupted step.

## Background and trace

Start captures a grant from the coordinating session. The worker checks that grant before each call.
The former check compared schema text and the entire deployment agent tool list.

| Step | Before | After |
|---|---|---|
| Save cursor 42 | The first step completes. | Same result. |
| Rename `address` to `destination` | `record` runs, then `deliver` fails. | `record` runs, then the worker stores `tool_changed` and pauses. |
| Handle the refusal | A catch can select the failure route. | The coordinator gets `tools_changed` and the repeat warning. |
| Change the call | A new run loses the prefix. | `readmit` selects revision 2. Only the interrupted step repeats. |
| Observe effects | The failure route can loop. | Two `record` calls, one `deliver` effect and cursor 42. |

## Decisions

| Decision | Implemented behavior |
|---|---|
| Description-only changes | Record the observed change on the run. Send no notice. |
| Portal authority | Only the owner can request `readmit` on `tool_changed` or `needs_owner`. Agent-step subtrees retain human brakes only. |
| Timeout | Freeze the run budget for these two reasons only. Restore the remaining duration. Other pauses and admitted step timers keep counting. |
| Names | Use `readmit` for the operation and `tools_changed` for the notice. |
| Coordinator availability | Keep the pause if the coordinator cannot act. Parent termination still cancels the run. |
| Definition revision | Recompile a newer revision of the same editable definition. Permit only the interrupted script or inline prompt and version label to change. |
| Consent | If behavior changes, escalate with `needs_owner`. Match the owner reply to the pause or consume the current portal request. |
| Rollout | Upgrade all serving workers first. Do not change contracts or readmit during the first mixed-protocol rollout. |
| Notice size | Measure the escaped UTF-8 queue item. Above 60 KiB, send one warning and an immutable execution lookup instead. |
| Parallel users | If a script or agent remains pending, refuse the request without saving a receipt. Retry after it finishes. |
| Nested runs | Inherit the immediate parent's grant. Refresh only matching tools and providers. Check the parent grant again before committing. |

## What this adds

| Area | Additions |
|---|---|
| Tool grants | Normalized `schema`, `contractHash` and `descriptionHash`. Keep the legacy `schemaHash` and original Start grant. |
| Classification | `removed`, `unknown`, `incompatible`, `description`, `compatible`, `added` and audit-only `provider`. |
| Call and step | `WORKFLOW_TOOL_CHANGED`, `toolChange.tool`, `toolChange.kind`, outcome and winner `tool_changed`. |
| Messages | `tools_changed`, system display `workflow tools changed`, `state`, `pause`, `pauseId`, `stateId`, `changes`, `removed` and `read`. |
| Comparison | Each entry has `tool`, `kind`, `admitted`, `current`, `steps` and `possibleSteps`. Missing prior details use `null` and `unknown`. |
| Commands | `readmit` adds `pause_id`, `revision` and `needs_owner`. It requires a reason and operation ID. Portal acceptance returns `pending`. |
| Read model | `run.pauseReason`, `run.toolPause`, `run.toolAudit` and `execution.toolChange`. Reasons: `tool_changed` and `needs_owner`. |
| Pause and audit | The pause records tools, proposal, revision and owner request when present. The audit records actor, time, reason, hashes and per-tool changes. |
| Storage | Migration `0113`: `workflow_runs.tool_pause`, `tool_budget`, `tool_audit`, `workflow_node_executions.tool_change` and `tool_notice_sent`. |
| Session | `creation_config.workflowReadmissionBinding` holds the effective grant. Portal requests use the `workflow readmission` system sender. |
| Controller | Live `1.4.0`, frozen `1.3.0`, `retryTools` plan hash. Existing pause and resume events carry the change context. |
| Internal interfaces | `WorkflowToolChange`, `WorkflowToolChangedError`, `workflowChildBinding`, `compareWorkflowTool`, `checkWorkflowContract`, `describeToolChanges`, `changedGrants`, `toolChangeNotice`. |
| Internal recovery | A host-only effect result carries `kind: tool_changed` and `changes` if the pause write fails. The recorder retries the write. |
| Internal grant coordination | `parentGrant` supplies the expected parent snapshot. `draining` and `drained` signal release of the previous share. |
| Internal control | `ReadmitCommand`, `readmitWorkflow`, `processOwnerReadmission`, host capture and confirmation, owner visibility and annotation observer. |
| Store methods | `countToolInterruptions`, `pauseForToolChange`, `recordToolAnnotation`, `markToolNoticeSent`, `applyToolReadmission`. |
| Public package entry points, deployment flags and worker pins | None. |

## Compatibility and limits

The worker compares only schema positions. It preserves literal values and property names.
Additive changes in positive positions pass. Exclusive and negative alternatives require equality after normalization.
Hash-only mismatches report unknown details except for the seven measured one-way native aliases. Ordinary spawned children keep strict checks.

An interrupted visit retains its immutable result. Its retry uses a new ordinal and keeps the predecessor.
It does not consume an extra business visit. Frozen controllers wait for their normal handoff, accelerated by wake hints.
The replacement plan must follow the recorded hash chain.

Dynamic calls can have possible rather than certain matches. A notice uses one stable identity and the recipient's existing duplicate suppression.
The protocol does not guarantee exactly-once external effects. It does not infer changes inside a handler.

## Alternatives and deviations

Starting over discards completed work. `rerun_from` requires an ended source and remains unchanged.
The portal cannot capture a warm tool catalog. It records consent and wakes the coordinator's worker instead.
A failed capture leaves the run paused. No deployment impact report or worker-image pinning is included.

## Rules relaxed for this change

The owner allowed the following narrow exceptions. The [implementation plan](impl-spec.md#rules-relaxed-for-this-change) lists the affected files.
Test paths use `packages/sdk/test` unless stated otherwise.

| Exception | Exact change and reason |
|---|---|
| SQL | Register one additive migration and companion note. In `fixtures/composition-migrations.json`, replace only the registry blob and add those two paths. |
| Controller | Freeze 1.3.0 and move the current version to 1.4.0. Keep the existing hashes and recorded histories. |
| Current-version checks | Update `workflow-controller-versions`, `workflow-carry-worker`, `webapi-e2e`, `workflow-approval-controller`, `workflow-human-commands` and web bootstrap. |
| Replay and registry | Extend `workflow-controller-handoff`, `workflow-controller-freeze-1-0-0`, `workflow-surface` and the frozen path list in `workflow-intake-activities`. |
| Pass-over | `workflow-controller-replay` pins the six histories at 1.3.0 and also replays them on 1.4.0. |
| Schema | `workflow-tool-pins-authority` line 139 requires `changed`. `artifact-api-v2` line 74 retains the name, digest and legacy resolution and checks new fields. |
| Command lists | Add `readmit` to the tool and web lists and MCP command help. Update the MCP controller expectation to 1.4.0. |
| Help and sender | Update the revision exception in `workflow-model-text-variants`. Extend the map and iteration in `workflow-parent-messages` and reject mismatched stamps. |
| Naming | Use the required repository branch prefix. |

## Review corrections

The first review found that a parallel retry could enter a failure route.
The reproducer held one script's executor while another script paused the run. The first retry stored `execution_failed`.
After the correction, an early request leaves the run paused. The same request succeeds after the sibling finishes.

| Finding | Evidence and disposition |
|---|---|
| Parallel visits | The sibling completed both calls. Only the interrupted branch retried. Two native sessions served successive grants and one notice covered the pause. |
| Cached or closing executor | The old code reported an active executor conflict. The replacement waits for actual release, not a timer. An unrelated grant remains invalid. |
| Legacy aliases | The old `bash` digest returned `unknown`. All seven measured transitions now classify as documentation. Reverse and MCP cases remain unknown. |
| Concurrent model | Two visits can refuse together or finish separately. Removing the drain, release or cache guard produces a conflicting call. |
| Nested authority | The child previously received `new_export`. It now excludes that tool. Removing a required parent grant before capture or during commit leaves the child paused. |
| Lost pause write | An uncommitted write left the node pending. Both write loss and reply loss now produce one stored refusal without repeating either call. |
| Static namesake | An annotation on a second declaration previously raised an authority error. Both declarations now undergo contract checks. A structural edit still interrupts the call. |
| Late notice | After a failed delivery, the old notice asked for another readmission. The corrected notice reports the recorded decision with the original identity and lookup. |
| Owner guidance | The active notice gives the exact reply and the portal action. The help explains when to retry after a parallel step. |
| MCP | The command schema accepts an owner's request and forwards it to the existing permission check. Only the coordinator can escalate. |
| Build transition | Two separate runtimes shared PostgreSQL history. The second continued the first runtime's pending approval, paused on `store_note` and handed off to 1.4.0. |

## Evidence during development

These are iteration results, not final verification. The [test plan](test-spec.md#commands) gives the commands.

| Check | Observation |
|---|---|
| Red cases | A missing sibling export did not appear in the comparison. A retry exhausted `maxVisits: 1`. An older portal request could win. |
| Agent call | A changed MCP method originally received `approve-once`. After the change it received `reject` and recorded the pause. |
| Earlier implementation | 152 local, 1,257 SDK and 864 application tests passed before the review fixes. |
| Correction runs | 22 readmission tests and 72 read-budget controls passed on PostgreSQL 16. Four selected SDK unit files passed 69 tests. |
| Worker builds | Build A committed the prefix once. Build B performed two lookups, one write and one readmission. The output retained cursor 42. |
| Worker boundary | The separate pre-protocol build still refused. The mixed-build test uses local native tools and captures notices at the parent delivery callback. |
| Legacy input | A genuine name-and-digest grant produced `unknown`. The comparison remained readable after readmission. |
| Formal models | All 44 directed cases matched. The readmission and paused collector cases explored 368,594 and 9,330 distinct states respectively. |

The [correspondence](../../formal/workflow/orchestration/CORRESPONDENCE-tools.md) covers 16 readmission faults, two witnesses and the handoff.
Earlier pause cases do not enable `ToolSpec`. Handoff cases before Decision support cannot exercise Decision dispatch or the new target.
The historical executor cases assume one fixed grant. The concurrent model checks the change of grant.

## Proposed changelog entry

Workflows keep running after compatible tool changes. Incompatible calls pause the run.
The coordinator or owner can review the change and retry the interrupted step without losing completed work.

## Gates and follow-ups

| Gate | Status |
|---|---|
| F1 | Full PostgreSQL suite reserved for the independently reviewed head. |
| F2 | Approved test changes listed above. |
| F3 | The child grant and parallel drain corrections are local. |
| F4 | Directed model checks completed during development. |
| F5 | The first review requested changes. The pull request records the final review and test results. |
| F6 | Inventory above. |
| F7 | Repository privacy scan returned zero findings during development. |

These local results do not establish deployed behavior, live guidance, browser behavior or coverage of other database providers.

## Source References

These paths are relative to `packages/sdk/src` in the same revision as this report.

| Claim | Source |
|---|---|
| Comparison and nested Start | `workflow/tool-policy.ts:194-197,326-390` |
| Capture and agent checks | `session-manager.ts:5910-5988`, `session-manager.ts:6305-6476` |
| New share | `session-manager.ts:6549-6584` |
| Pause and readmission | `workflow/store.ts:5589-5754`, `workflow/service.ts:1358-1501` |
| Parent notification | `workflow/runtime.ts:1798-1829`, `workflow/tool-changes.ts:47-66` |
| Retry and handoff | `workflow/runtime.ts:2893-2919`, `workflow/controller/index.ts:914-927` |
| Failed write and replay | `workflow/runtime.ts:3688-3707,3752-3758,3859-3878` |
| Regression and mixed-worker fixtures | `../test/local/workflow-tool-readmission.test.js:410-634`, `../test/manual/workflow-tool-upgrade.mjs:95-252` |
| Portal and owner confirmation | `workflow/human-commands.ts:148-169`, `session-proxy.ts:3556-3565`, `session-proxy.ts:5471-5482` |
