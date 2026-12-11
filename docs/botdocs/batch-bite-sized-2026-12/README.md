# Bite-Sized Fixes Batch (`bite-sized-2026-12`)

**Repository:** `microsoft/PilotSwarm`  
**Combined Branch:** `waldemort/bite-sized-batch-2026-12`  
**Base Commit (`origin/main`):** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378`

This batch combines 15 small, backward-compatible fixes from individual issue pull requests into one pull request. No existing test assertion, fixture, snapshot, schema migration, or orchestration version changed.

## Included Issues

| Issue | Title | Intermediate PR | Documents | Summary |
| --- | --- | --- | --- | --- |
| `#194` | Ignore pre-redraw canvas data ticks on session load and redraws | `#494` | [design](../issue-194/design-spec.md) · [impl](../issue-194/impl-spec.md) · [test](../issue-194/test-spec.md) · [report](../issue-194/implementation-report.md) | Session canvas cold loads and redraws now ignore data ticks recorded before the latest draw event. |
| `#210` | Show `session.fifo_overflow` notices and undelivered outbox state in the portal | `#481` | [design](../issue-210/design-spec.md) · [impl](../issue-210/impl-spec.md) · [test](../issue-210/test-spec.md) · [report](../issue-210/implementation-report.md) | Renders `session.fifo_overflow` as a red transcript notice and marks matching sender outbox prompts as undelivered with dismiss support. |
| `#312` | Reject symlinks and realpath escapes during agent package staging | `#495` | [design](../issue-312/design-spec.md) · [impl](../issue-312/impl-spec.md) · [test](../issue-312/test-spec.md) · [report](../issue-312/implementation-report.md) | Hardens `stageAgentPackageDir` to reject symlinks, enforce `realpath` root containment, and copy files with `O_NOFOLLOW`. |
| `#335` | Clarify Decision test admission vs execution credential requirements | `#489` | [design](../issue-335/design-spec.md) · [impl](../issue-335/impl-spec.md) · [test](../issue-335/test-spec.md) · [report](../issue-335/implementation-report.md) | Clarifies in Decision docs that save and fresh test admission require a Cluster Decision Default while fixture execution makes no provider call. |
| `#338` | Align Decision facts with shown visit in `WorkflowNodeSummary` | `#487` | [design](../issue-338/design-spec.md) · [impl](../issue-338/impl-spec.md) · [test](../issue-338/test-spec.md) · [report](../issue-338/implementation-report.md) | Updates `WorkflowNodeSummary` so Decision facts and warnings read the displayed visit instead of always reading the latest execution. |
| `#339` | Reject incoherent Decision probability distributions | `#484` | [design](../issue-339/design-spec.md) · [impl](../issue-339/impl-spec.md) · [test](../issue-339/test-spec.md) · [report](../issue-339/implementation-report.md) | Validates probability sum and `noul` pair coherence in `normalizeAnswer` and rejects incoherent distributions with `invalid_output`. |
| `#348` | Resolve symlinked temp dir before launching workflow scripts | `#488` | [design](../issue-348/design-spec.md) · [impl](../issue-348/impl-spec.md) · [test](../issue-348/test-spec.md) · [report](../issue-348/implementation-report.md) | Canonicalizes the script runner temp directory with `fs.realpathSync` so Node `--permission` works on symlinked temp paths. |
| `#349` | Defer person Workflow Start default-folders check behind non-workspace refusals | `#491` | [design](../issue-349/design-spec.md) · [impl](../issue-349/impl-spec.md) · [test](../issue-349/test-spec.md) · [report](../issue-349/implementation-report.md) | Defers workspace and default-folders checks in person Workflow Start so step-session, replay, nesting, script-gate, and child-limit refusals run first. |
| `#387` | Add multi-worker lost activity lock test with real lease expiry | `#493` | [design](../issue-387/design-spec.md) · [impl](../issue-387/impl-spec.md) · [test](../issue-387/test-spec.md) · [report](../issue-387/implementation-report.md) | Adds a real two-worker, real-lease-expiry regression test (`L1`) proving cancelled attempt A exits unpublished while attempt B commits. |
| `#389` | Refuse workflow scripts on Node 26+ when `--allow-net` is absent | `#485` | [design](../issue-389/design-spec.md) · [impl](../issue-389/impl-spec.md) · [test](../issue-389/test-spec.md) · [report](../issue-389/implementation-report.md) | Fails Workflow script states fast with `execution_failed` and a clear cause when Node 26+ lacks `--allow-net`. |
| `#396` | Bound teardown disconnects and resolve idle-stop residuals | `#483` | [design](../issue-396/design-spec.md) · [impl](../issue-396/impl-spec.md) · [test](../issue-396/test-spec.md) · [report](../issue-396/implementation-report.md) | Shares one 20 s teardown deadline across shell cancel and `disconnect()` and stops cold resets and vision lookups from starting extra runtimes. |
| `#431` | Cancel background tasks at once on a lost-lock or terminal-cancel cut | `#482` | [design](../issue-431/design-spec.md) · [impl](../issue-431/impl-spec.md) · [test](../issue-431/test-spec.md) · [report](../issue-431/implementation-report.md) | Aborts the model run and cancels background shells immediately on non-drain cuts before releasing the session lock. |
| `#432` | Suppress `model_step_error` diagnostics when a turn is cut | `#490` | [design](../issue-432/design-spec.md) · [impl](../issue-432/impl-spec.md) · [test](../issue-432/test-spec.md) · [report](../issue-432/implementation-report.md) | Suppresses `runtime.model_step_error` diagnostics and corrective continuations after a turn is cut or receives a held stop. |
| `#433` | Record `session_lost` in Workflow memory-loss fence on `foreign_cancelled_winner` | `#486` | [design](../issue-433/design-spec.md) · [impl](../issue-433/impl-spec.md) · [test](../issue-433/test-spec.md) · [report](../issue-433/implementation-report.md) | Records `session_lost` when a decided continued-session Workflow visit ends with a `foreign_cancelled_winner` commit. |
| `#435` | Retry and rethrow pre-send status read errors in `_syncTurnCursors` | `#492` | [design](../issue-435/design-spec.md) · [impl](../issue-435/impl-spec.md) · [test](../issue-435/test-spec.md) · [report](../issue-435/implementation-report.md) | Retries `getStatus` briefly in `PilotSwarmClient._syncTurnCursors` and fails closed before enqueueing on persistent errors. |

## Excluded Pull Requests

None. All 15 pull requests merged cleanly and passed compatibility and test checks.

## Issues Not Included

| Issue | Reason |
| --- | --- |
| `#111` | declined: already fixed on main |
| `#188` | declined: the fix needs a change to an existing test |
| `#234` | declined: the fix needs a change to an existing test |
| `#317` | declined: the fix needs a change to an existing test |
| `#334` | declined: the fix needs a change to an existing test |
| `#340` | declined: the fix needs a change to an existing test |
