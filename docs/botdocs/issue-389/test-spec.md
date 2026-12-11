# Test Specification: Workflow Script `--allow-net` Refusal on Node 26+

**Status:** Proposed  
**Issue:** `microsoft/PilotSwarm#389`  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)  

## Summary

This test plan verifies the Node 26+ `--allow-net` refusal with TDD red-then-green regression tests. It also re-runs every existing unit and script guardrail test covering the touched code, docs, and CI workflow. All tests run on Node `24.22.1` in `/workspace/tasks/pilotswarm-issue-389` with ambient `PG*` and `AZURE_*` variables unset.

## New Regression Tests

File: `packages/sdk/test/unit/workflow-script-network-flag.test.mjs`

| Test Case | Pre-Fix Failure Mode (Red) | Post-Fix Expectation (Green) |
|---|---|---|
| `workflowScriptRuntimeRefusal` refuses Node 26+ without `--allow-net` and names the cause | Fails because `workflowScriptRuntimeRefusal` is not exported from `dist/workflow/runner.js`. | Returns a refusal mentioning state ID, Node version, `--permission`, broker, and `--allow-net` for `26.12.1`, `26.13.0`, `27.0.0`, `v27.0.0`, and `30.1.2` when `--allow-net` is absent; returns `null` on Node 24 without `--allow-net` and on Node 26+ with `--allow-net`. |
| `workflowScriptRuntimeRefusal` preserves version-range refusal before flag check | Fails because `workflowScriptRuntimeRefusal` is not exported. | Returns the `WORKFLOW_NODE_ENGINES` refusal for `24.22.0`, `25.0.0`, `26.12.0`, `""`, `"not-a-version"`, and `undefined` regardless of `--allow-net`. |
| `runScriptNode` refuses simulated Node 27.0.0 and 26.13.0 without `--allow-net` before calling `enter` | Fails because `runScriptNode` accepts `27.0.0` and `26.13.0`, invokes `enter`, and runs the script instead of throwing `WorkflowExecutionError`. | Throws `WorkflowExecutionError` naming the state ID, Node version, and `--allow-net`; `enter` call count is `0`; child process is never spawned. |
| `workflowErrorWords` preserves the missing `--allow-net` cause for `execution_failed` | Fails because `runScriptNode` does not throw `WorkflowExecutionError`. | `workflowErrorWords({ code: "execution_failed", message })` returns `<= 240` characters containing the Node version and `--allow-net`. |

## Existing Targeted Tests

| Test File | Coverage |
|---|---|
| `packages/sdk/test/unit/workflow-node-guardrails.test.mjs` | Verifies `WORKFLOW_NODE_ENGINES`, `workflowNodeVersionSupported`, and live script execution. |
| `packages/sdk/test/unit/workflow-script-guard.test.mjs` | Verifies `runner.ts` source invariants (`executable`, `args`, `NETWORK_GRANT`) and `--permission` boundaries. |
| `packages/sdk/test/unit/workflow-script-tool-result-limit.test.mjs` | Verifies script broker tool result limits and serialization. |
| `packages/sdk/test/unit/workflow-error-words.test.mjs` | Verifies `workflowErrorWords` formatting on `execution_failed` errors. |
| `packages/sdk/test/unit/workflow-review-docs.test.mjs` | Verifies `docs/developer/building/workflow-sessions.md` invariants. |
| `packages/sdk/test/unit/workflows-always-on.test.mjs` | Verifies documentation and script enablement invariants. |
| `deploy/scripts/test/node-version.test.mjs` | Verifies `.github/workflows/pr-checks.yml` Node pin rules and workspace `engines.node`. |

## Exact Commands

Run from `/workspace/tasks/pilotswarm-issue-389` with `PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"` and `unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE`:

```bash
# 1. Build, typecheck, and privacy scan
npm run build
npm run lint
node scripts/check-repository-privacy.mjs

# 2. New regression test file (red before fix, green after fix)
node --test packages/sdk/test/unit/workflow-script-network-flag.test.mjs

# 3. Targeted existing unit and deploy-script suites
node --test \
  packages/sdk/test/unit/workflow-script-network-flag.test.mjs \
  packages/sdk/test/unit/workflow-node-guardrails.test.mjs \
  packages/sdk/test/unit/workflow-script-guard.test.mjs \
  packages/sdk/test/unit/workflow-script-tool-result-limit.test.mjs \
  packages/sdk/test/unit/workflow-error-words.test.mjs \
  packages/sdk/test/unit/workflow-review-docs.test.mjs \
  packages/sdk/test/unit/workflows-always-on.test.mjs \
  deploy/scripts/test/node-version.test.mjs
```

## Source References

| Reference | Repository Path |
|---|---|
| Script runner | `packages/sdk/src/workflow/runner.ts` |
| Node version guardrail tests | `packages/sdk/test/unit/workflow-node-guardrails.test.mjs` |
| Script permission guard tests | `packages/sdk/test/unit/workflow-script-guard.test.mjs` |
| Script tool limit tests | `packages/sdk/test/unit/workflow-script-tool-result-limit.test.mjs` |
| Error words unit tests | `packages/sdk/test/unit/workflow-error-words.test.mjs` |
| Workflow doc tests | `packages/sdk/test/unit/workflow-review-docs.test.mjs` |
| Always-on doc tests | `packages/sdk/test/unit/workflows-always-on.test.mjs` |
| Node pin deploy tests | `deploy/scripts/test/node-version.test.mjs` |
