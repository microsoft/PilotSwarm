# Test Spec — Resolve Canonical Temp Directory in Workflow Script Runner

**Status:** Proposed  
**Issue:** microsoft/PilotSwarm#348  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This specification defines the new regression tests that fail before the fix and the existing targeted tests that cover `runScriptNode()`. All commands run inside the task worktree with `PG*` and `AZURE_*` environment variables unset.

## New Regression Tests

File: `packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs`

All three tests set `TMPDIR`, `TEMP`, and `TMP` to a symlinked directory path inside a private test root and restore the prior values in `finally`. On Windows (`win32`), the test helper creates directory junctions (`"junction"`) so the tests run without elevated privileges in `sdk-unit-windows`.

| Test Case | Setup | Expected Before Fix (RED) | Expected After Fix (GREEN) |
|---|---|---|---|
| **1. Ancestor symlink (`macOS /var -> /private/var` layout)** | Create `<realBase>/private/var/folders/ab` and symlink `<realBase>/var` to `<realBase>/private/var`. Point temp env vars to `<realBase>/var/folders/ab`. Script reads `context`, calls `callTool`, writes/reads relative and `os.tmpdir()` scratch files, and calls `setResult`. | Fails with `exitCode: 1`, `outcome: "failure"`, `ERR_ACCESS_DENIED` on `<realBase>/var`. | `outcome: "done"`, `exitCode: 0`; `cwd` and child temp/home env vars use `<realBase>/private/var/folders/ab/...`; ephemeral folder is deleted after return. |
| **2. Chained symlinks in temp directory** | Create `<realBase>/real/deep`, `link1 -> <realBase>/real`, and `link2 -> <realBase>/link1/deep`. Point temp env vars to `link2`. | Fails with `exitCode: 1`, `outcome: "failure"`, `ERR_ACCESS_DENIED` on symlink component. | `outcome: "done"`, `exitCode: 0`; `cwd` resolves through both links into `<realBase>/real/deep/...`. |
| **3. Sandbox guardrails stay intact under symlinked `os.tmpdir()`** | Under `<realBase>/var/folders/ab`, plant `<realBase>/private/var/folders/ab/sibling/secret.txt`. Script verifies inside read/write works while sibling canonical read, sibling symlink read, own-file unresolved-symlink read, parent write, and `child_process.spawnSync` all throw `ERR_ACCESS_DENIED`. | Fails at startup before script body runs (`exitCode: 1`, `ERR_ACCESS_DENIED` on `<realBase>/var`). | `outcome: "done"`, `exitCode: 0`; inside scratch succeeds and all five restricted operations return `ERR_ACCESS_DENIED`. |

## Existing Targeted Tests Covering Touched Code

| Test File | Runner | What It Covers |
|---|---|---|
| `packages/sdk/test/unit/workflow-script-guard.test.mjs` | `node --test` | Runner `args` regex check, read/write isolation, child-process block, env filtering. |
| `packages/sdk/test/unit/workflow-node-guardrails.test.mjs` | `node --test` | Stdin context, scratch folder, broker tool call, stderr tail, Node version range. |
| `packages/sdk/test/unit/workflow-script-tool-result-limit.test.mjs` | `node --test` | Per-call tool result size limits inside `runScriptNode()`. |
| `packages/sdk/test/local/workflow-script-runner.test.js` | `vitest` | End-to-end `runScriptNode()` behavior (tool retries, failure pipe, tokens, exit mapping, timeout; no DB needed). |

## Exact Verification Commands

Run in the task worktree on Node `24.22.1+` with `PG*` and `AZURE_*` unset:

```bash
# 1. Build and typecheck SDK
npm run build --workspace=pilotswarm-sdk
npm run lint --workspace=pilotswarm-sdk

# 2. Run new regression test file (RED before fix, GREEN after fix)
node --test packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs

# 3. Run existing targeted unit tests covering runner.ts
node --test \
  packages/sdk/test/unit/workflow-script-guard.test.mjs \
  packages/sdk/test/unit/workflow-node-guardrails.test.mjs \
  packages/sdk/test/unit/workflow-script-tool-result-limit.test.mjs \
  packages/sdk/test/unit/workflow-script-symlink-tmpdir.test.mjs

# 4. Run existing local script runner suite (vitest, no DB required)
npm exec --workspace=pilotswarm-sdk -- vitest run test/local/workflow-script-runner.test.js

# 5. Repository privacy check
node scripts/check-repository-privacy.mjs
```

## Source References

| Item | Repository | Location |
|---|---|---|
| Script runner under test | `microsoft/PilotSwarm` | `packages/sdk/src/workflow/runner.ts:474-672` |
| Existing script guard unit test | `microsoft/PilotSwarm` | `packages/sdk/test/unit/workflow-script-guard.test.mjs:1-106` |
| Existing node guardrails unit test | `microsoft/PilotSwarm` | `packages/sdk/test/unit/workflow-node-guardrails.test.mjs:1-85` |
| Existing local script runner test | `microsoft/PilotSwarm` | `packages/sdk/test/local/workflow-script-runner.test.js:1-180` |
