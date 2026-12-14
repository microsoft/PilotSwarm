# Issue 349 Implementation Report

Issue: `microsoft/PilotSwarm#349`
Branch: `waldemort/issue-349-a-person-s-workflow-start-on-an-agent-st`
Base commit: `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## Summary

`PilotSwarmManagementClient.startSessionWorkflowDefinition` now defers workspace event reads and the uncaptured default-folders check behind an optional `resolveWorkspace` callback passed to `startSessionWorkflowDefinition` in `packages/sdk/src/workflow/session-definitions.ts`.
All non-workspace guards now run first in canonical store order. These include step-session protection (`403 WORKFLOW_HUMAN_INPUT_DENIED`), replay, definition checks, disabled scripts (`422`), nesting limits (`409`), and child limits (`429`).

## What Changed and Why

| File | Change | Reason |
|---|---|---|
| `packages/sdk/src/workflow/session-definitions.ts` | Added internal `ResolvedStartWorkspace` interface and optional `resolveWorkspace` callback on `startSessionWorkflowDefinition`, invoked only after non-workspace guards in fresh Start, legacy `rerunFrom`, and explicit-workspace replay. | Ensures step-session (`403`), nesting-limit (`409`), replay, definition, scripts, and child-budget checks run before uncaptured default-folders refusal. |
| `packages/sdk/src/management-client.ts` | Wrapped workspace catalog queries and the uncaptured default-folders check inside a lazy `resolveWorkspace` callback, short-circuiting `workspace: "none"` without unused DB queries. | Removes the eager pre-store `400 WORKFLOW_COMMAND_INVALID` check while keeping identical workspace-pinning semantics. |
| `packages/sdk/test/unit/workflow-start-refusal-order.test.mjs` | Added 2 unit regression tests asserting `403` and `409` with zero workspace catalog reads. | Locks refusal ordering and lazy read behavior without a database. |
| `packages/sdk/test/local/workflow-start-refusal-order.test.js` | Added 4 local PostgreSQL regression tests. They cover step sessions, level-3 nesting, missing definitions, disabled scripts, replay, defaults-change conflicts, and the 0-turn `400` control. | Verifies end-to-end PostgreSQL behavior on sessions with no default-folders record. |

## Deviations from the Specs

None in product behavior.
During publish, `design-spec.md` and `test-spec.md` were tightened per Round 1 review notes, and one explicit-workspace replay defaults-change test was added to `workflow-start-refusal-order.test.js`.

## Tests Run

Every new regression test failed with `400 WORKFLOW_COMMAND_INVALID` on unmodified `origin/main` before the fix and passed after the fix and after merging `origin/main`.

| Command | Result | Counts / Details |
|---|---|---|
| `npm run build` | Passed | TypeScript workspace build succeeded |
| `npm run lint` | Passed | `tsc --noEmit` reported `0` errors |
| `node scripts/check-repository-privacy.mjs` | Passed | `3223` indexed files, `0` findings |
| `node --test packages/sdk/test/unit/workflow-start-refusal-order.test.mjs packages/sdk/test/unit/workflow-scripts-gate.test.mjs packages/sdk/test/unit/workflow-start-replay.test.mjs` | Passed | `20` passed, `0` failed (includes `2` new unit tests) |
| `node --test packages/app/web/test/workflow-session-definitions-runtime.test.mjs` | Passed | `7` passed, `0` failed |
| `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-start-refusal-order.test.js test/local/workflow-definitions-step-guard.test.js test/local/workflow-start-review.test.js test/local/workflow-start-tool-grant.test.js test/local/workflow-rerun-read.test.js test/local/workflow-start-limits.test.js test/local/workflow-start-key.test.js test/local/workflow-session-definitions.test.js` | Passed | `8` test files, `47` passed, `0` failed on local PG16 (includes `4` new local tests) |

## Review Rounds

### Round 1 — Approved (`0` blockers, `1` important, `5` minor)

| Severity | Finding | Action Taken |
|---|---|---|
| Important | Explicit non-`"none"` workspace replay branch reading resolved defaults had no dedicated test. | Fixed: added a local PG test in `workflow-start-refusal-order.test.js` verifying replay on unchanged defaults and `409 OPERATION_CONFLICT` after defaults change. |
| Minor | `design-spec.md` replay table omitted explicit `workspace: null` retry against a 0-turn `workspace: "none"` Start (`400`). | Fixed: added the row to `design-spec.md` and asserted the case in `workflow-start-refusal-order.test.js`. |
| Minor | `test-spec.md` inaccurately described the unit mock as throwing and `npm run lint` as ESLint. | Fixed: updated `test-spec.md` to match the recording mock and `tsc --noEmit`. |
| Minor | `test-spec.md` named an internal builder pod and local path. | Fixed: replaced with generic disposable PostgreSQL instructions. |
| Minor | Non-workspace refusal ordering beyond the two issue cases (`DEFINITION_NOT_FOUND`, `WORKFLOW_SCRIPTS_DISABLED`, `CHILD_LIMIT`, replay) should be noted in PR text. | Fixed: documented in `design-spec.md`, `implementation-report.md`, and the PR body; `CHILD_LIMIT` on 0-turn session listed in Follow-ups. |
| Minor | `workspaceInherited` is carried on both the request and `ResolvedStartWorkspace`. | Kept reviewed product diff unchanged; listed as an optional cleanup in Follow-ups. |

## Compatibility

No existing test file, assertion, fixture, snapshot, or test helper was edited or deleted.
No public SDK export, management-client signature, Web API route, MCP tool, error code, HTTP status, SQL migration, or orchestration version changed.

Verification commands run against `origin/main...HEAD`:

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/sdk/test packages/app/web/test packages/app/mcp/test
git diff origin/main...HEAD -- packages/sdk/test/local/workflow-definitions-step-guard.test.js \
  packages/sdk/test/local/workflow-start-review.test.js \
  packages/sdk/test/local/workflow-start-tool-grant.test.js \
  packages/sdk/test/local/workflow-rerun-read.test.js
```

Result summary:

- `git diff --name-status origin/main...HEAD -- packages/sdk/test packages/app/web/test packages/app/mcp/test` reported only two added (`A`) files: `packages/sdk/test/local/workflow-start-refusal-order.test.js` and `packages/sdk/test/unit/workflow-start-refusal-order.test.mjs`.
- `git diff origin/main...HEAD` on all existing test files returned empty output.

## Changelog entry

- Fixed person Workflow Start (`PilotSwarmManagementClient.startSessionWorkflowDefinition`) to run non-workspace refusals before the uncaptured default-folders check (`400 WORKFLOW_COMMAND_INVALID`). Agent step-session (`403`), nesting-limit (`409`), replay, scripts-gate (`422`), and child-limit (`429`) outcomes now take precedence on 0-turn sessions. (#349)

## Follow-ups

- Existing tests `packages/sdk/test/local/workflow-definitions-step-guard.test.js` and `packages/sdk/test/local/workflow-start-review.test.js` (`S2RT-F4`) can optionally drop their `recordSessionRanATurn` calls on refused sessions in a separate cleanup PR once the compatibility freeze ends.
- Optional cleanup: drop the redundant `workspaceInherited` field from `ResolvedStartWorkspace` so `request.workspaceInherited` is the sole copy.
- Optional coverage: add a local PG test exercising `429 CHILD_LIMIT` on a 0-turn session with no default-folders record.
