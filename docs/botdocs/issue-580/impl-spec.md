# Workflow tool readmission implementation

Base: `4541405a8fd939be29a49de19cbb29b0486acc8c`. Keep the original Start receipt and store the effective grant separately.

## Background and example

Today a renamed `address` stops `deliver` after `record` succeeded. Only the worker has the current tool catalog.
Replacing the original grant would break Start retries. Reusing it would refuse `deliver` again.
Instead, store the refusal, obtain a new grant through the coordinator and retry the interrupted visit.

## Implementation steps

| Order | Component | Change and check |
|---|---|---|
| 1 | Tool policy | Compare schema positions, not arbitrary keys. Exercise optional, required, enum and legacy cases. |
| 2 | Worker | Keep strict checks for ordinary children. Convert only known grant drift into `WORKFLOW_TOOL_CHANGED`. |
| 3 | Store | Lock session, run and pending visit. Commit its result, pause and immutable comparison together. |
| 4 | Delivery | Use a stable message identity per pause. Preserve the comparison by execution ID after recovery. |
| 5 | Controller | Freeze 1.3.0. In 1.4.0 retry the interrupted cursor with a fresh ordinal instead of selecting a failure route. |
| 6 | Control | Require the pause ID, operation ID and reason. Compare live ownership, workspace, package pins and tool requirements. |
| 7 | Revision | Recompile the saved revision. Permit compatible script or prompt edits, not changed graph edges, inputs or limits. |
| 8 | Portal | Check the signed-in owner on the server. Request fresh capture in the coordinator, not in the browser. |
| 9 | Documentation | Explain repeat effects, owner approval, upgrade order and immutable detail lookup. |

## Transitions

| Current | Event | Commit |
|---|---|---|
| Running | Incompatible grant | Complete the visit as `tool_changed`, pause from running and freeze the remaining run duration. |
| Paused | Duplicate refusal | Keep one pause and one notice identity. |
| Paused | Another script or agent remains pending | Refuse readmission until it settles. Do not reserve a stale request or change the clock. |
| Paused | Parent grant changed during capture | Reject the stale nested readmission under the parent row lock. |
| Paused | Changed effects | Set `needs_owner`. Preserve the original budget. |
| Paused | Wrong owner, obsolete pause, missing grant or incompatible revision | Refuse without resuming. |
| Paused | Valid readmission | Record actor, reason, time and changes. Restore the remaining budget. |
| Running | Retry | Continue with the current plan. Keep earlier results and variables. |

## Compatibility and limits

An old controller must not route a refusal. Keep it in the paused collector until its normal handoff.
Validate any plan hash transition against the recorded readmission. Do not change session orchestration, effect history or rerun rules.
Do not trust an error string from an application handler. Only host checks can initiate a pause.
If the first pause write fails, the durable recorder retries the host refusal rather than running the script again.
For a cut visit, the replacement executor waits for actual release of the old lease. A fresh share discards stale admission records.

## Decisions and alternatives

Use an additive migration rather than rewriting Start. Use the existing owner channel rather than accepting a grant from the browser.
The [design](design-spec.md) lists the consent, timing and rollout decisions.

## Rules relaxed for this change

These are the approved exceptions. Paths below use the SDK test root unless stated otherwise.

| File | Exact scope and reason |
|---|---|
| `fixtures/composition-migrations.json` | Update only the registry blob and insert the migration and companion note for 0113. |
| `local/workflow-tool-pins-authority.test.js` | Make `changed` required at line 139 to retain the incompatible test. |
| `unit/artifact-api-v2.test.mjs` | Retain the name, full digest and legacy resolution. Check normalized fields too. |
| `unit/workflow-parent-messages.test.mjs` | Add the runtime sender and iteration. Test refusal of mismatched stamps. |
| `unit/workflow-model-text-variants.test.mjs` | State the readmission exception to revision immutability. |
| `unit/workflow-milestone-tools.test.mjs`, `unit/workflow-test-mode-switch.test.mjs` | Append `readmit` to the current command list only. |
| `local/workflow-controller-versions.test.js`, `local/workflow-carry-worker.test.js`, `local/webapi-e2e.test.js` | Expect 1.4.0 for current starts. Retain 1.3.0 in historical checks. |
| `unit/workflow-approval-controller.test.mjs`, `unit/workflow-human-commands.test.mjs`, `unit/workflow-surface.test.mjs` | Update current version and registration lists. |
| `unit/workflow-controller-handoff.test.mjs`, `unit/workflow-controller-freeze-1-0-0.test.mjs` | Add frozen 1.3.0 and both hashes. Expect live 1.4.0. |
| `unit/workflow-controller-replay.test.mjs` | Keep the pass-over recordings at 1.3.0. Replay them on 1.4.0 too. |
| `unit/workflow-intake-activities.test.mjs` | Include the two newly frozen modules in the controller file list. |
| `packages/app/web/test/workflow-capabilities-bootstrap.test.mjs` | Update the current version and command list. |
| `packages/app/mcp/test/unit/workflows.unit.mjs`, `dispatch.unit.mjs` | Expect controller 1.4.0 and include `readmit` in command descriptions and the wire schema. |

## What this adds

Add CMS migration 0113 and its companion note, one controller version, a typed refusal, two pause reasons and one command and notice.
Do not add a feature flag, image pin or deployment service.

| Boundary | Contract |
|---|---|
| Grant | Keep `schemaHash`. Store normalized `schema`, `contractHash` and optional `descriptionHash`. |
| Call | `WORKFLOW_TOOL_CHANGED` includes `toolChange.tool` and `toolChange.kind`. The host decides the visit before replying. |
| Storage | Add `tool_pause`, `tool_budget`, `tool_audit`, `tool_change`, `tool_notice_sent`. Keep the effective `workflowReadmissionBinding` separate from Start. |
| Controller | `retryTools` carries the readmitted plan hash. Frozen controllers see only the pause. |
| Consent | Match the signed-in owner and observed `pause_id`. Recheck the portal request under the run lock after capturing the grant. |

## Source References

All paths use `packages/sdk` at the base above.

| Contract | Source |
|---|---|
| Lock order | `src/workflow/store.ts:4684-4698` |
| Start checks | `src/workflow/session-definitions.ts:1579-1628` |
| Plan pin | `src/workflow/runtime.ts:2309-2339` |
| Portal host | `src/management-client.ts:2439-2464` |
| Migration inventory | `test/local/tool-composition-historical.test.js:38-49` |
