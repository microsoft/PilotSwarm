# Implementation Report: Workflow Script `--allow-net` Refusal on Node 26+

**Status:** Ready to Publish  
**Issue:** `microsoft/PilotSwarm#389`  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)  
**Branch:** `waldemort/issue-389-workflow-scripts-name-the-cause-when-a-n`  

## Summary

Workflow script states now fail fast with `WorkflowExecutionError` (mapped to `execution_failed`) on Node 26+ when `--allow-net` is absent from `process.allowedNodeEnvironmentFlags`. The refusal runs before creating the loopback server, scratch directory, or child process. It names the state ID, Node version, `--permission`, script broker, and missing `--allow-net` flag. The SDK `engines.node` range remains unchanged.

## What Changed and Why

| File | Change | Why |
|---|---|---|
| `packages/sdk/src/workflow/runner.ts` | Added `parseNodeVersion` and exported `workflowScriptRuntimeRefusal`; replaced the inline version guard in `runScriptNode`. | Refuse Node 26+ runtimes missing `--allow-net` with a clear `execution_failed` message instead of spawning a script whose broker calls fail with opaque `ERR_ACCESS_DENIED`. |
| `packages/sdk/test/unit/workflow-script-network-flag.test.mjs` | Added four TDD regression tests covering helper decisions, version-range precedence, simulated Node 26+ `runScriptNode` refusals, and `workflowErrorWords` truncation. | Lock in the refusal behavior on Node 24 and Node 26+ without modifying any existing test file. |
| `docs/developer/building/workflow-sessions.md` | Added one sentence to the script Node-version bullet. | Document the Node 26+ missing `--allow-net` pre-start refusal next to the engines-range refusal. |
| `docs/botdocs/issue-389/` | Committed `design-spec.md`, `impl-spec.md`, `test-spec.md`, and `implementation-report.md`. | Record the design, plan, test evidence, and review outcome. |

## Deviations from the Specs

1. **Omitted `.github/workflows/pr-checks.yml` edit:** Step 3 of `impl-spec.md` planned to add `packages/sdk/test/unit/workflow-script-network-flag.test.mjs` to the `workflow-scripts-node26` CI job. GitHub rejected the push because the GitHub App installation does not hold `workflows` permission. The new test file still runs automatically in `npm run test:unit` and `test:local:workflows` via glob, and adding it to `workflow-scripts-node26` is recorded under Follow-ups.
2. **Extra local runner verification:** In addition to the commands in `test-spec.md`, we ran `packages/sdk/test/local/workflow-script-runner.test.js` (no database required) to confirm full script-runner parity.

## Test Results

All commands ran in `/workspace/tasks/pilotswarm-issue-389` on Node `24.22.1` with ambient `PG*` and `AZURE_*` variables unset, after merging latest `origin/main` (`f7e250c36d8252d0d0226fe64a4ce9fbd7374378`, already up to date).

| Stage | Command | Result |
|---|---|---|
| TDD Red (pre-fix) | `node --test packages/sdk/test/unit/workflow-script-network-flag.test.mjs` | 0 passed, 4 failed (expected: helper missing, `runScriptNode` entered script) |
| Build | `npm run build` | Passed (all workspaces) |
| Typecheck | `npm run lint` | Passed (`tsc --noEmit`, 0 errors) |
| Privacy scan | `node scripts/check-repository-privacy.mjs` | Passed (3,223 indexed files; 0 findings) |
| Targeted unit + deploy tests | `node --test packages/sdk/test/unit/workflow-script-network-flag.test.mjs packages/sdk/test/unit/workflow-node-guardrails.test.mjs packages/sdk/test/unit/workflow-script-guard.test.mjs packages/sdk/test/unit/workflow-script-tool-result-limit.test.mjs packages/sdk/test/unit/workflow-error-words.test.mjs packages/sdk/test/unit/workflow-review-docs.test.mjs packages/sdk/test/unit/workflows-always-on.test.mjs deploy/scripts/test/node-version.test.mjs` | 41 passed, 0 failed, 0 skipped |
| Script runner local suite | `node node_modules/vitest/vitest.mjs run packages/sdk/test/local/workflow-script-runner.test.js` | 12 passed, 0 failed |

## Review Rounds

### Round 1 — Approved (0 blockers, 3 optional minor findings)

The reviewer verified the implementation diff, confirmed the issue assumptions on a real Node `26.13.0` binary, and approved with zero blockers. All three minor findings were optional and left unchanged to keep the approved commit minimal:

| Severity | Finding | Disposition |
|---|---|---|
| Minor | `NETWORK_GRANT` reads `process.allowedNodeEnvironmentFlags` at module load while `runScriptNode` reads it per call. | Kept as-is. In production the flag set is constant so both reads agree; per-call reading keeps the helper pure and directly testable. Tracked as optional follow-up. |
| Minor | Full refusal text for `fetch_status` on `27.0.0` is 266 characters, so the 240-character `workflowErrorWords` summary trims the trailing remedy sentence. | Kept as-is. The full cause (state ID, version, `--permission`, broker, `--allow-net`) fits inside 240 characters, and the full message is stored in the error envelope. Tracked as optional follow-up. |
| Minor | `runSimulatedNode` calls `spawnSync` without an explicit timeout. | Kept as-is. The fixed code throws before launching any child script, so the test finishes in under 500 ms. Tracked as optional follow-up. |

## Compatibility

No existing test was edited or deleted, and no existing SDK, Web API, MCP, CLI, event, or stored-state surface changed. `WORKFLOW_NODE_ENGINES`, `workflowNodeVersionSupported`, `NETWORK_GRANT`, `executable`, and `args` keep their exact signatures and behaviors. No SQL migration, orchestration version bump, workflow file change, or `CHANGELOG.md` edit was made.

Verification commands:

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/sdk/test deploy/scripts/test
git diff origin/main...HEAD -- packages/sdk/test deploy/scripts/test
```

Observed results:

- `git diff --stat origin/main...HEAD` shows changes only in `docs/botdocs/issue-389/*`, `docs/developer/building/workflow-sessions.md`, `packages/sdk/src/workflow/runner.ts`, and one new test file.
- `git diff --name-status origin/main...HEAD -- packages/sdk/test deploy/scripts/test` reports only `A packages/sdk/test/unit/workflow-script-network-flag.test.mjs`.

## Changelog entry

- **Workflow scripts (Node 26+):** Refuse script states with `execution_failed` before launch when Node 26+ omits `--allow-net` from `process.allowedNodeEnvironmentFlags`. The error names the Node version and missing flag instead of failing broker calls with `ERR_ACCESS_DENIED` (#389).

## Follow-ups

1. Add `packages/sdk/test/unit/workflow-script-network-flag.test.mjs` to the `workflow-scripts-node26` job in `.github/workflows/pr-checks.yml` from an account with `workflows` permission.
2. Optional minor cleanup: shorten the missing `--allow-net` refusal message slightly so the remediation sentence also fits inside the 240-character `workflowErrorWords` summary.
3. Optional minor cleanup: pass an explicit `timeout` (for example `30_000` ms) to `spawnSync` in `runSimulatedNode` inside `workflow-script-network-flag.test.mjs`.
4. Optional minor cleanup: align `NETWORK_GRANT` and `workflowScriptRuntimeRefusal` on a single flag-read source if `workflow-script-guard.test.mjs` source-regex assertions are ever relaxed.

## Source References

| Reference | Repository Path |
|---|---|
| Script runner refusal helper and call site | `packages/sdk/src/workflow/runner.ts:264-305`, `packages/sdk/src/workflow/runner.ts:415-421` |
| Regression test suite | `packages/sdk/test/unit/workflow-script-network-flag.test.mjs` |
| Workflow script isolation docs | `docs/developer/building/workflow-sessions.md:2098-2106` |
