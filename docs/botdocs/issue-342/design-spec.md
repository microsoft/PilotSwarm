# Issue #342: Do Not Invalidate Drafts on Refused Decision Publish

**Status:** Proposed design
**Repository:** `microsoft/PilotSwarm` (`pilotswarm`)
**Pinned base SHA:** `03c00d0d3175857afd5893ffc895bffaac5d4a19`

## Summary

When a cluster administrator clears the Cluster Decision Default, publishing a valid Workflow draft that contains a Decision state is refused. Today, that refused publish also rewrites the stored draft revision as invalid and deletes its compiled graph. This change refuses the publish without writing to the store. It removes draft invalidation and updates the refusal message so authors know the draft stays valid.

## Background

A Workflow draft stores immutable revisions in PostgreSQL. Each revision holds the source YAML, a `valid` flag, diagnostics, and compiled intermediate representation (`ir` and `ir_sha256`). Callers publish or start a draft through the Workflow service, or run a draft test before publishing.

| Term | Meaning |
|---|---|
| Cluster Decision Default | Admin-configured shared Decision model required to save, publish, or start Decision workflows. |
| `applyWorkflowUpdate` | Service entry point that runs `publish`, `publish_and_start`, `start`, and `replace_definition`. |
| `invalidateDraftRevision` | Store method that rewrites a valid draft revision to `valid = false` and clears its `ir`. |
| `startWorkflowTest` | Service entry point that admits or replays a draft test run. |
| `workflowDecisionPublishDiagnostics` | Helper that checks a revision IR against the host Decision capability reader for publication. |

## Repro

An administrator clears the Cluster Decision Default during a rollback. A user tries to publish revision 1 of a valid draft (`yamlSha256 = "abc..."`, `irSha256 = "def..."`) that has one Decision state named `route`.

| Step | What happens | Stored state after step |
|---|---|---|
| Earlier | User saves revision 1 while default `decision:v1` is configured. | `state = "draft"`, `valid = true`, `irSha256 = "def..."`, `diagnostics = []`. |
| 1 | Administrator clears the Cluster Decision Default (`defaultModel = null`). | `state = "draft"`, `valid = true`, `irSha256 = "def..."`, `diagnostics = []`. |
| 2 | User runs `publish` for revision 1. Service refuses with `WORKFLOW_DECISION_MODEL_UNAVAILABLE`. | `state = "draft"`, `valid = false`, `irSha256 = null`, `diagnostics = [UNAVAILABLE]`. |
| 3 | Administrator restores the Cluster Decision Default (`defaultModel = "decision:v1"`). | `state = "draft"`, `valid = false`, `irSha256 = null`, `diagnostics = [UNAVAILABLE]`. |
| 4 | User runs `publish` for revision 1 again with a fresh operation ID. | Publish fails with `DEFINITION_INVALID` instead of publishing revision 1. |

The user observes a permanent failure on an unchanged, valid draft. To recover, the user must save the identical YAML again as revision 2. The same corruption happens if a management process with no Decision capability reader handles the publish request.

## Why it happens

Publishing revalidates the draft's compiled graph against the current Decision capability reader. When the default is missing or ineligible, the service does not only reject the request. It also persists the transient host failure onto the draft revision row.

Specifically, `applyWorkflowUpdate` in `packages/sdk/src/workflow/service.ts` calls `workflowSaveCompilation` and checks `revalidated.valid`. When `revalidated.valid` is false, it calls `host.store.invalidateDraftRevision` before throwing `WORKFLOW_DECISION_MODEL_UNAVAILABLE`. In `packages/sdk/src/workflow/store.ts`, `invalidateDraftRevision` runs an `UPDATE` on `workflow_revisions` that sets `valid = false`, overwrites `diagnostics`, and nulls `ir` and `ir_sha256`.

That mutation is the only `UPDATE` on `workflow_revisions` anywhere in the codebase. Because of it, `startWorkflowTest` in `packages/sdk/src/workflow/service.ts` needed extra recovery code. It wrapped `readRevisionIr` in a `try/catch` and kept a `compileWorkflow` fallback (`identityIr`) to replay test receipts after invalidation. In addition, reusing save-time diagnostics caused the publish refusal message to tell authors that the revision stays invalid and to save again.

## The fix

When `publish` or `publish_and_start` finds that the current Decision capability cannot admit the revision, refuse with `WORKFLOW_DECISION_MODEL_UNAVAILABLE` and write nothing. Give publish refusals their own wording stating that the draft revision stays valid and unchanged. Delete `WorkflowStore.invalidateDraftRevision` and remove the invalidation fallback from `startWorkflowTest`.

Same repro scenario with the fix:

| Step | What happens | Stored state after step |
|---|---|---|
| Earlier | User saves revision 1 while default `decision:v1` is configured. | `state = "draft"`, `valid = true`, `irSha256 = "def..."`, `diagnostics = []`. |
| 1 | Administrator clears the Cluster Decision Default (`defaultModel = null`). | `state = "draft"`, `valid = true`, `irSha256 = "def..."`, `diagnostics = []`. |
| 2 | **User runs `publish` for revision 1. Service refuses with `WORKFLOW_DECISION_MODEL_UNAVAILABLE`, says the draft stays valid, and writes nothing.** | `state = "draft"`, `valid = true`, `irSha256 = "def..."`, `diagnostics = []`. |
| 3 | Administrator restores the Cluster Decision Default (`defaultModel = "decision:v1"`). | `state = "draft"`, `valid = true`, `irSha256 = "def..."`, `diagnostics = []`. |
| 4 | User runs `publish` for revision 1 again with a fresh operation ID. | `state = "published"`, `publishedRevision = 1` (succeeds without re-saving). |

Second path (management process without a Decision capability reader):

| Step | What happens | Stored state after step |
|---|---|---|
| 1 | Host with `decisionCapability = undefined` receives `publish` for valid revision 1. | Service refuses with `WORKFLOW_DECISION_MODEL_UNAVAILABLE`; revision 1 stays `valid = true`. |
| 2 | Capable host receives `publish` for revision 1 with a fresh operation ID. | `state = "published"`, `publishedRevision = 1`. |

Because `invalidateDraftRevision` is removed, `applyWorkflowUpdate` runs the Decision check before `host.store.publish` for both `publish` and `publish_and_start`. While the Decision default is unavailable, fresh `publish` and `publish_and_start` calls on any valid non-deleted Decision revision return `WORKFLOW_DECISION_MODEL_UNAVAILABLE`. That check runs before store guards (`DEFINITION_IMMUTABLE`, `PINNED_TO_SESSION_REVISION`, `REVISION_CONFLICT`, `DEFINITION_HASH_MISMATCH`). Deleted workflows still return `WORKFLOW_DELETED`, replays still return their receipts, and store guards apply once an eligible default is configured.

## What the fix does not cover

| Case | Example and behavior |
|---|---|
| Saving a draft while default is unset | Saving a new Decision draft via `createWorkflow` or `replace_definition` while default is cleared still stores `valid = false` with the save-again diagnostic. |
| Revisions invalidated by earlier builds | A draft row already rewritten to `valid = false` before this fix stays invalid; the author saves a new revision. |
| Starting or testing while default stays unset | Fresh `start`, `publish_and_start`, and `startWorkflowTest` calls still refuse with `WORKFLOW_DECISION_MODEL_UNAVAILABLE` until an eligible default exists. |

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Keep `invalidateDraftRevision` and recompile on publish | Adds write amplification, keeps mutable revision rows, and duplicates save logic during publish. |
| Remove Decision revalidation from `publish` | Allows publishing a Decision workflow when no eligible Cluster Decision Default exists, breaking rollback semantics. |
| Duplicate store lock guards in `service.ts` before Decision checks | Duplicates transactional `WorkflowStore.publish` checks outside the lock and requires special-casing incomplete unit-test store mocks. |
| Reuse save-time diagnostic text for refused publishes | Falsely tells authors that the revision stays invalid and to save again; saving while unset creates an invalid revision 2. |

## Compatibility and risks

- **Public surface:** No public SDK export, REST route, MCP tool, CLI flag, or stored schema changes. `WorkflowStore` is not re-exported from `packages/sdk/src/index.ts`.
- **Error contract:** Refused `publish` and `publish_and_start` keep the same error code (`WORKFLOW_DECISION_MODEL_UNAVAILABLE`) and `{ revision, diagnostics }` details shape. Their message and diagnostics now state that the draft revision stays valid and unchanged instead of telling the author to save again.
- **Refusal precedence:** Without `invalidateDraftRevision`, fresh `publish` and `publish_and_start` calls on already-published, session-pinned, stale-revision, or hash-mismatched valid Decision revisions return `WORKFLOW_DECISION_MODEL_UNAVAILABLE` while the default is unavailable. Replays and `WORKFLOW_DELETED` still run first, and store guards run once the default is eligible.
- **Database and orchestrations:** Zero SQL migrations and zero Duroxide orchestration or controller version changes.
- **Rollout risk:** Removing `identityIr` drops receipt-replay fallback for drafts invalidated by an older build before deployment. During a rolling deploy, an older worker can also invalidate a draft between `readRevision` and `readRevisionIr` on a newer worker, causing `readRevisionIr` to throw `DEFINITION_INVALID`.

## Rules relaxed for this change

| Rule | Why needed | Exact files and assertions touched | Owner approval |
|---|---|---|---|
| `existing-test-edit` | Two existing local tests assert that a refused publish marks the draft `valid: false, irSha256: null` and makes a fresh test fail with `DEFINITION_INVALID`. | `packages/sdk/test/local/workflow-decision-model-admission.test.js`: (1) lines 248–263 assert refusal diagnostics keep `path: "states.route.type"`, message omits invalidation wording, `readDefinition` and `readRevision` stay unchanged, and `readRevisionIr` stays non-null. (2) lines 642–660 assert `valid: true, irSha256: draft.irSha256` and fresh-test refusal `UNAVAILABLE`. They check `admissionReads` stays equal on replay and increments `capability` by 1 on the fresh test. | Owner (Affan Dar) relaxed `existing-test-edit` on 2026-12-11 (PST) in the Blackfinger session that started this run. |

## Source references

| Claim | Repository | Location | Commit |
|---|---|---|---|
| Save-time Decision diagnostic wording | `pilotswarm` | `packages/sdk/src/workflow/agent-models.ts:119-133` | `03c00d0d3` |
| `applyWorkflowUpdate` calls `invalidateDraftRevision` | `pilotswarm` | `packages/sdk/src/workflow/service.ts:1265-1280` | `03c00d0d3` |
| `startWorkflowTest` invalidation catch and `identityIr` fallback | `pilotswarm` | `packages/sdk/src/workflow/service.ts:1909-1934` | `03c00d0d3` |
| `WorkflowStore.invalidateDraftRevision` implementation | `pilotswarm` | `packages/sdk/src/workflow/store.ts:3536-3577` | `03c00d0d3` |
| Existing publish-invalidation assertion | `pilotswarm` | `packages/sdk/test/local/workflow-decision-model-admission.test.js:248-263` | `03c00d0d3` |
| Existing test-receipt invalidation assertion | `pilotswarm` | `packages/sdk/test/local/workflow-decision-model-admission.test.js:642-660` | `03c00d0d3` |
| Unit test capability read-failure mock | `pilotswarm` | `packages/sdk/test/unit/workflow-decision-models.test.mjs:218-243` | `03c00d0d3` |
| UI core publish refusal reload test | `pilotswarm` | `packages/app/ui/core/test/workflow-definition-controls.test.mjs:209-220` | `03c00d0d3` |
