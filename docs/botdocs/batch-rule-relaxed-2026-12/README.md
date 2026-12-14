# Rule-Relaxed Fixes Batch (`rule-relaxed-2026-12`)

**Repository:** `microsoft/PilotSwarm`  
**Combined Branch:** `waldemort/rule-relaxed-batch-2026-12`  
**Original Base Commit (`origin/main`):** `03c00d0d3175857afd5893ffc895bffaac5d4a19`  
**Now Includes `origin/main` At:** `7c962f50bed51cef6cc3fb49b4c94bf5f25b966f` (merged `2026-12-12`)

This batch combines 8 issue pull requests into one pull request under owner-approved rule relaxations.
All 8 pull requests merged cleanly, and zero pull requests were excluded.
Owner relaxations cover three stacked Catalog Management Store (CMS) migrations (`0107`, `0108`, `0109`). They also cover named existing-test edits and one raised canvas size cap (`32 KB` to `64 KB`).

## Update After the Merge of Main (`2026-12-12`)

The branch now includes main at `7c962f50b` (PR `#477` and PR `#455`).
PR `#455` took CMS migration number `0106`, so the three batch migrations moved up by one.
This document uses the new numbers everywhere.

| Issue | Migration name | Old number | New number |
| --- | --- | --- | --- |
| `#175` | `turn_control_soft_delete` | `0106` | `0107` |
| `#343` | `decision_performance` | `0107` | `0108` |
| `#386` | `turn_control_attempt_fence` | `0108` | `0109` |

The targeted tests and a migration order proof passed on the merged head on local PostgreSQL `16.15`.
The full all-providers run on the merged head is the owner's combined test. See the [test report](all-providers-report.md).

## Key Terms

| Term | Meaning |
| --- | --- |
| CMS | Catalog Management Store, the PostgreSQL schema storing sessions, turn controls, and provider usage. |
| PID 1 / `tini` | Process ID 1 inside a Linux container; `tini` is a small init process that reaps orphaned child processes. |
| Cluster Decision Default | The shared cluster-wide Decision model configured by an administrator for Workflow Decision states. |
| Snapshot probe | A storage metadata check that tests whether a versioned session archive already exists before uploading. |
| Canvas live state | The merged JSON data payload sent to an open canvas page by `update_canvas` ticks. |

## Included Issues

| Issue | Title | Intermediate PR | Documents | Summary |
| --- | --- | --- | --- | --- |
| `#175` | Deleting a live session should close its open turn controls | `#498` | [design](../issue-175/design-spec.md) · [impl](../issue-175/impl-spec.md) · [test](../issue-175/test-spec.md) · [report](../issue-175/implementation-report.md) | Soft-deleting a live session left pending stop, steer, and carried-steer records open. The fix adds CMS migration `0107` to close those records and clear the active turn during soft delete. |
| `#188` | Worker and portal images run node as PID 1 without an init, so killed process trees leave zombies | `#497` | [design](../issue-188/design-spec.md) · [impl](../issue-188/impl-spec.md) · [test](../issue-188/test-spec.md) · [report](../issue-188/implementation-report.md) | Worker and portal containers ran Node as PID 1, so killed shell sub-processes stayed as zombies until restart. The fix installs `tini` in both container images and launches Node under `tini` as PID 1. |
| `#234` | Non-canvas control tool refusals are returned as successful tool results | `#502` | [design](../issue-234/design-spec.md) · [impl](../issue-234/impl-spec.md) · [test](../issue-234/test-spec.md) · [report](../issue-234/implementation-report.md) | Refusals from four built-in control tools appeared as green Done results with zero recorded tool errors. The fix returns structured failure objects so chat shows Failed and telemetry counts each error. |
| `Part of #317` | Blob store: a failed snapshot probe lets legacy dehydrate/checkpoint overwrite a versioned snapshot | `#499` | [design](../issue-317/design-spec.md) · [impl](../issue-317/impl-spec.md) · [test](../issue-317/test-spec.md) · [report](../issue-317/implementation-report.md) | A temporary storage error during a snapshot check could let a stale worker overwrite a newer session archive. The fix aborts the upload on unknown probe errors, keeps local files, and accepts HTTP 404 only for missing blobs. |
| `#342` | Decision: a publish refused for an unavailable Cluster Decision Default should not invalidate the draft | `#500` | [design](../issue-342/design-spec.md) · [impl](../issue-342/impl-spec.md) · [test](../issue-342/test-spec.md) · [report](../issue-342/implementation-report.md) | A refused publish marked a valid Workflow draft invalid, forcing authors to re-save after restoring the default. The fix refuses the publish without modifying the stored draft so publishing succeeds once the default returns. |
| `#343` | Decision performance: inference-ledger indexes, a positional SQL coupling, and credential reads at Start | `#501` | [design](../issue-343/design-spec.md) · [impl](../issue-343/impl-spec.md) · [test](../issue-343/test-spec.md) · [report](../issue-343/implementation-report.md) | Usage queries scanned settled inference rows, risked column-order breakage, and read all personal credentials multiple times per Start. The fix adds CMS migration `0108` with two composite indexes, explicit summary columns, and one shared-only credential read per request. |
| `#386` | A cancelled turn attempt's CMS writeback can clear the retry's active turn at the same index | `#503` | [design](../issue-386/design-spec.md) · [impl](../issue-386/impl-spec.md) · [test](../issue-386/test-spec.md) · [report](../issue-386/implementation-report.md) | A delayed writeback from a cancelled turn attempt could clear the retry's active turn and break Stop and Steer. The fix adds CMS migration `0109` to fence writebacks by per-attempt ID and stop cancelled start retries. |
| `Part of #390` | Raise `update_canvas` merged state size cap from 32 KB to 256 KB (64 KB implemented) | `#504` | [design](../issue-390/design-spec.md) · [impl](../issue-390/impl-spec.md) · [test](../issue-390/test-spec.md) · [report](../issue-390/implementation-report.md) | Data-driven dashboards hit the `32 KB` merged canvas live-state limit and failed to update. The fix raises the shared cap to `64 KB` (`65,536` bytes) across runtime checks, tool descriptions, and docs. |

## Important Verification and Scope Notes

| Topic | Details |
| --- | --- |
| `#188` container image build not run | The dev workspace pod has no container builder (`docker`, `podman`, `buildah`, or `kaniko`). Docker image builds and live container PID-1, zombie-reaping, and stop checks were not run. Run the exact Docker commands in `docs/botdocs/issue-188/test-spec.md` on a Docker host before deploying. |
| `#317` stays open (`Part of #317`) | This batch fixes the blob-store probe fence and `BlobNotFound` 404 check. Eviction-sweep probe handling remains deferred to a follow-up with a formal model. |
| `#390` stays open (`Part of #390`) | This batch raises the merged canvas live-state cap from `32 KB` to `64 KB`, not the `256 KB` requested in the issue. |
| Batch integration compatibility fix | During combination, `packages/sdk/src/management-client.ts` received a prototype fallback for plain-object test stand-ins calling `updateWorkflow`. This kept `packages/app/web/test/workflow-capabilities-bootstrap.test.mjs` passing with zero test edits. |

## Rules Relaxed

Owner Affan Dar approved these relaxations on `2026-12-11` (PST) for these issues only. Every other compatibility rule remains strict.

| Issue | Rule | Exactly What Was Touched |
| --- | --- | --- |
| `#175` | `sql-migration` | Added CMS migration `0107` (`packages/sdk/src/migrations/turn-control-soft-delete-0107.ts`, `0107_diff.md`, registered in `packages/sdk/src/cms-migrations.ts`) replacing only `cms_soft_delete_session(TEXT)`. |
| `#175` | `existing-test-edit` | Updated `packages/sdk/test/fixtures/composition-migrations.json` with the new `src/cms-migrations.ts` blob hash and entries for `0107_diff.md` and `turn-control-soft-delete-0107.ts`. |
| `#188` | `existing-test-edit` | Updated `deploy/scripts/test/worker-otel-contracts.test.mjs` line 25 to expect `"tini", "--"` in the worker `ENTRYPOINT` regex. |
| `#234` | `existing-test-edit` | Updated five string-matcher assertions to expect structured failure objects with the same refusal text. Touched `packages/sdk/test/local/session-title-tools.test.js` (lines 111, 164), `packages/sdk/test/local/inline-control-tools.test.js` (lines 798–800, 1128), and `packages/sdk/test/unit/orchestration-composition-1-0-84.test.mjs` (line 144). |
| `#317` | `existing-test-edit` | Added `getProperties()` `BlobNotFound` 404 stubs to three fake blob clients in `packages/sdk/test/local/blob-store.test.js` (lines 31–51, 85–96, 115–133) with zero assertion edits. |
| `#342` | `existing-test-edit` | Updated two tests in `packages/sdk/test/local/workflow-decision-model-admission.test.js` (lines 248–263 and 642–660) to assert that a refused publish leaves the draft valid and unchanged. |
| `#343` | `sql-migration` | Added CMS migration `0108` (`packages/sdk/src/migrations/decision-performance-0108.ts`, `0108_diff.md`, registered in `packages/sdk/src/cms-migrations.ts`) adding two concurrent indexes, explicit `RETURNS TABLE` summary functions, and `cms_provider_shared_credentials()`. |
| `#343` | `existing-test-edit` | Updated `packages/sdk/test/fixtures/composition-migrations.json` with the new `src/cms-migrations.ts` blob hash and entries for `0108_diff.md` and `decision-performance-0108.ts`. |
| `#386` | `sql-migration` | Added CMS migration `0109` (`packages/sdk/src/migrations/turn-control-attempt-fence-0109.ts`, `0109_diff.md`, registered in `packages/sdk/src/cms-migrations.ts`) adding `sessions.active_turn_attempt` and updating four turn-control procedures. |
| `#386` | `existing-test-edit` | Updated `packages/sdk/test/fixtures/composition-migrations.json` with the new `src/cms-migrations.ts` blob hash and entries for `0109_diff.md` and `turn-control-attempt-fence-0109.ts`. |
| `#390` | `documented-limit` | Raised the merged live canvas state cap from `32 KB` (`32,768` bytes) to `64 KB` (`65,536` bytes) in `CANVAS_LIVE_STATE_MAX_BYTES`, `managed-session.ts`, `canvas-operations.ts`, `cms.ts`, `html-visuals/SKILL.md`, and five canvas docs. |
| `#390` | `existing-test-edit` | Updated 32 KB boundary pins to use `CANVAS_LIVE_STATE_MAX_BYTES` in `packages/sdk/test/unit/canvas-tools.test.mjs` (lines 301–302, 452), `packages/sdk/test/local/inline-control-tools.test.js` (lines 273–274, 307), and `packages/sdk/test/local/canvas-plane.test.js` (lines 105, 116, 191). |

## Excluded Pull Requests

None. All 8 pull requests merged cleanly and passed compatibility and targeted verification checks.

## Issues Not Included

| Issue | Reason |
| --- | --- |
| `#466` | Held: needs orchestration version `1.0.87`, which open PR `#477` already creates; runs after that PR merges. |
| `#402` | Held: folds into `#466`. |
| `#193` | Held: needs orchestration version `1.0.87`; runs after PR `#477` merges. |
