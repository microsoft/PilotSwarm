# Workflow tool readmission checks

Base: `4541405a8fd939be29a49de19cbb29b0486acc8c`. A refused visit must never run a failure route.

## Background and example

Start a job with cursor 42. `record` succeeds and `deliver` rejects a renamed parameter.
Today the script exits and its failure route repeats the write. With readmission the run waits for a decision.
After the decision only the interrupted step repeats. Verify two `record` calls, one `deliver` effect and cursor 42.

## Directed cases

| Suite | Inputs and expected observations |
|---|---|
| `workflow-tool-readmission.test.mjs` | Change nested annotations. Preserve literal `description` fields in defaults, enums and properties. |
| Policy | Accept optional additions and enum widening. Reject removal, required additions, type changes, narrower enums and changed defaults. |
| Legacy | Use only name and original digest. Retain seven one-way native aliases. Other mismatches give unknown details. |
| Namesake | Check the static declaration and pinned provider. Accept documentation only for Workflow grants. |
| Parallel | Hold a sibling across a refusal. Reject early readmission, drain the executor and retry only the interrupted branch. |
| Nested grant | Add a coordinator-only export. Remove a required parent tool before capture or between capture and commit. |
| Persistence | Lose a write or its acknowledgement. Replay the effect recorder without repeating a tool. |
| Delayed notice | Refuse delivery, readmit, then accept the historical notice under the original identity. |
| Authority | Add a deployment tool, change the prompt, remove a granted tool and exercise an ordinary spawned child. |
| Notification | Check exact serialized boundary, multibyte overflow, stable identity, repeat warning, removed tools and usage. |
| `workflow-tool-readmission.test.js` | Exercise real storage with a refused script, a caught error, an agent visit and competing completions. |
| Control | Reject resume, wrong owner, stale pause, lost parent, lost permissions, wrong package pin and changed workspace. |
| Competing requests | Replace the request during capture. Refuse the stale worker and keep the pause. |
| Visit limit | Set `maxVisits: 1`. Retry the interrupted call without taking `exhausted`. |
| Agent | Run an attached handler after a description edit. Refuse a changed argument before dispatch. Reject an incompatible MCP method. |
| Consent | Escalate to `needs_owner`. Reject unattended retry. Accept explicit owner consent. Read back the audit and original comparison. |
| Revision | Accept the replacement call. Reject a changed route or timeout. Preserve earlier visits and variables. |
| Clock | Hold the run budget on both tool pauses. Do not freeze an ordinary pause or a pending step timer. |
| Rollout | Run two differing protocol builds. Check compatible and incompatible calls separately from the original worker and old full hashes. |
| Replay | Run the controller freeze, handoff and history suites. Preserve the earlier handlers and all recorded visits. |
| Portal | Exercise the owner, another editor, an ordinary pause and an agent subtree. Verify sender provenance. |
| Model | Run the directed pause, retry and consent checks. Require failure of the broken case and a reachable retry witness. |

## Commands

Build the SDK and application MCP package first. Run these commands from the repository root against the isolated database.

```bash
node --test packages/sdk/test/unit/workflow-*.test.mjs packages/sdk/test/unit/{artifact-api-v2,cms-migrations-shape}.test.mjs
node --test packages/app/ui/core/test/workflow-*.test.mjs packages/app/web/test/workflow-*.test.mjs
npm exec --workspace=packages/sdk -- vitest run test/local/{workflow-tool-readmission,workflow-agent-tool-admission,workflow-tool-pins-authority,workflow-agent-tool-contract-assumptions,workflow-run-deadline,workflow-controller-versions,workflow-carry-worker,tool-binding-reads,spawn-in-memory-config,tool-composition-historical}.test.js
node packages/sdk/test/manual/workflow-tool-upgrade.mjs "$SDK_A" "$SDK_B" "$SDK_BEFORE"
```

Set `PS_TEST_DATABASE_URL` to a disposable local database. Each SDK argument names a separate compiled output.
Use two protocol builds with different registered tools and a pre-protocol build.
Stop the first runtime at an approval. Resume the same PostgreSQL history on the second and verify one notice, audit and retry.
For the models, generate configurations with `docs/formal/tlc_cases.py`. Run orchestration batch `tools` and handoff batches `ch3` and `ch4`.

## Compatibility and limits

Use disposable PostgreSQL 16. Run targeted tests during development. Reserve the full suite for the reviewed commit.
Check migration inventory and idempotency. Do not claim a deployed browser check or another database provider from local results.

## Decisions and alternatives

Prefer real store transitions and observable effects over matching text in source. A mocked delivery alone cannot demonstrate the queue limit.

## Rules relaxed for this change

Only the [listed compatibility expectations](impl-spec.md#rules-relaxed-for-this-change) may change. Keep all historical controller recordings.

## What this adds

Add policy, notification, storage, controller, authorization and portal regressions. Include fault and reachability checks.

## Source References

All paths use `packages/sdk` at the base above.

| Contract | Source |
|---|---|
| Historical grants | `test/local/workflow-tool-pins-authority.test.js:93-150` |
| Ordinary pause | `test/local/workflow-run-deadline.test.js:325-340` |
| Sender stamp | `test/unit/workflow-parent-messages.test.mjs:225-246` |
| Retry | `src/workflow/controller/index.ts:652-681,911-949` |
