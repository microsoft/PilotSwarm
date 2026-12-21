# Issue 349 Test Spec

Status: Proposed for `microsoft/PilotSwarm#349`
Base commit: `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

## Summary

Verification uses two new regression test files plus existing unit, local PostgreSQL, and web runtime test suites covering `startSessionWorkflowDefinition`.
Every new regression case must fail on unmodified `origin/main` before the fix and pass after the fix.
No existing test file is edited.

## Environment Setup

Run all commands from the repository root with Node 24.22.1+ and ambient `PG*` and `AZURE_*` unset, pointing `PS_TEST_DATABASE_URL` at a disposable local PostgreSQL 16 database:

```bash
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
export PS_TEST_DATABASE_URL="postgresql://postgres@127.0.0.1:<local-port>/pilotswarm"
```

## New Regression Tests (Must Fail Before Fix)

### 1. Local PostgreSQL Regression Suite (`packages/sdk/test/local/workflow-start-refusal-order.test.js`)

| Case | Setup (no `session.workspace_defaults` event, no `creationConfig.workspaceDefaults`) | Expected Before Fix | Expected After Fix |
|---|---|---|---|
| **Step session (`step`) and child (`below`), omitted `workspace`** | Agent step session `step` and child `below` under a Workflow; `definitionId: "def-any"`. | Fails (`400 WORKFLOW_COMMAND_INVALID`) | Passes (`403 WORKFLOW_HUMAN_INPUT_DENIED`, message names Workflow, 0 rows written) |
| **Step session with explicit `workspace: null` and object** | Same `step` session with no default-folders record. | Fails (`400 WORKFLOW_COMMAND_INVALID`) | Passes (`403 WORKFLOW_HUMAN_INPUT_DENIED`) |
| **Level-3 session (`greatGrandchild`)** | Chain `root -> child -> grandchild -> greatGrandchild` with valid saved definition `deepSaved`. | Fails (`400 WORKFLOW_COMMAND_INVALID`) | Passes (`409 WORKFLOW_NESTING_LIMIT`, 0 workflows, 0 child session rows) |
| **Missing definition on 0-turn top-level session** | Top-level session with no default-folders record; `definitionId: "def-missing"`. | Fails (`400 WORKFLOW_COMMAND_INVALID`) | Passes (`404 DEFINITION_NOT_FOUND`) |
| **Scripts disabled on 0-turn top-level session** | Client with `workflowScripts: false`; valid script workflow saved on 0-turn session. | Fails (`400 WORKFLOW_COMMAND_INVALID`) | Passes (`422 WORKFLOW_SCRIPTS_DISABLED`) |
| **Idempotent replay on 0-turn session** | Earlier Start with `workspace: "none"` and `operationId: "op-replay"`; retry omits `workspace`. | Fails (`400 WORKFLOW_COMMAND_INVALID`) | Passes (`replayed: true`, same `workflowId`) |
| **Replay conflict on 0-turn session** | Earlier Start with `workspace: "none"`; retry passes explicit `workspace: { schema: 1, root: "repos", folder: "x" }`. | Fails (`400 WORKFLOW_COMMAND_INVALID`) | Passes (`409 OPERATION_CONFLICT`) |
| **Control: valid definition on 0-turn level-0 session** | Top-level session, valid wait definition, omitted `workspace`. | Passes (`400 WORKFLOW_COMMAND_INVALID`) | Passes (`400 WORKFLOW_COMMAND_INVALID`, exact "Send one turn..." message, 0 rows written) |
| **Explicit-workspace replay compares resolved defaults** | Session with defaults `D1` starts with explicit workspace `{ root, folder }`; retry replays; after new defaults `D2`, retry conflicts. | Passes (eager resolution) | Passes (same defaults replay, changed defaults return `409 OPERATION_CONFLICT`) |

Command:

```bash
npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-start-refusal-order.test.js
```

### 2. Fast Unit Regression Suite (`packages/sdk/test/unit/workflow-start-refusal-order.test.mjs`)

| Case | Assertion | Expected Before Fix | Expected After Fix |
|---|---|---|---|
| **Step session refusal skips workspace reads** | Mock catalog records workspace reads and asserts the list is empty; `startSessionWorkflowDefinition` throws `403 WORKFLOW_HUMAN_INPUT_DENIED`. | Fails (workspace read called before guard) | Passes (0 workspace reads) |
| **Nesting-limit refusal skips workspace reads** | Level-3 mock lineage with valid definition; `startSessionWorkflowDefinition` throws `409 WORKFLOW_NESTING_LIMIT`. | Fails (workspace read called before guard) | Passes (0 workspace reads) |

Command:

```bash
node --test packages/sdk/test/unit/workflow-start-refusal-order.test.mjs
```

## Existing Targeted Tests (Unmodified)

| Suite | Coverage | Exact Command |
|---|---|---|
| Step-guard local tests | Agent step session save, start, copy, update, delete, test refusals | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-definitions-step-guard.test.js` |
| Start review local tests | `S2RT-F4` nesting limits, `S2RT-F5` receipt-first replay, `S2RT-F3` child budget | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-start-review.test.js` |
| Start tool-grant & workspace tests | Default-folders refusal message, `workspace: "none"`, workspace inheritance | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-start-tool-grant.test.js` |
| Re-run read & person surface tests | `rerunFrom` on 0-turn session vs fresh Start `400` refusal | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-rerun-read.test.js` |
| Start limits & keys tests | Nesting depth, child budget, idempotency keys | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-start-limits.test.js test/local/workflow-start-key.test.js` |
| Session definitions local tests | Person save/start/delete flows and model validation | `npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-session-definitions.test.js` |
| Scripts gate & start replay unit tests | Scripts gate ordering, nesting limits, replay workspace conflict | `node --test packages/sdk/test/unit/workflow-scripts-gate.test.mjs packages/sdk/test/unit/workflow-start-replay.test.mjs` |
| Web session-definitions runtime tests | HTTP transport, authz, and PRS-002 step-session refusal | `node --test packages/app/web/test/workflow-session-definitions-runtime.test.mjs` |
| Build, lint, and privacy check | TypeScript build, `tsc --noEmit` typecheck, repository privacy | `npm run build && npm run lint && node scripts/check-repository-privacy.mjs` |
