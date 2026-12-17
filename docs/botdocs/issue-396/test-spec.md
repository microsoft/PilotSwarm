# Issue #396 Test Specification

**Issue:** microsoft/PilotSwarm#396  
**Base Commit:** `f7e250c36d8252d0d0226fe64a4ce9fbd7374378` (`origin/main`)

This specification defines the new regression tests that must fail before the fix and pass after it. It also lists the existing test suites covering the modified code paths.

---

## Environment Hygiene

Run every build and test command inside `/workspace/tasks/pilotswarm-issue-396` on the dev builder pod with Node `24.22.1` on `PATH` and ambient database/Azure variables unset:

```bash
export PATH="/workspace/toolchains/node-v24.22.1-linux-x64/bin:$PATH"
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE AZURE_CLIENT_ID AZURE_TENANT_ID AZURE_FEDERATED_TOKEN_FILE
```

---

## New Regression Tests (Must Fail Before Fix)

All new tests live in a new unit test file, `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs`. Every test uses `node:test` with mock timers and mocked `CopilotClient` methods so each case finishes in milliseconds with deterministic timing.

| # | Test Case | Expected Failure Before Fix | Expected Behavior After Fix |
|---|---|---|---|
| 1 | Hung disconnect on `destroySession` bounds teardown at one 20 s deadline and releases the session lock | `destroySession` never settles after advancing mock clock past 20 s; handle stays in `sessions`. | Settles at 20 s, forgets warm handle, clears turn state, and releases the session lock. |
| 2 | Hung disconnect on `getOrCreate` model rebind and epoch start bounds teardown at 20 s and completes the turn setup | `getOrCreate` hangs forever on the old handle's `disconnect()`. | Drops old handle at 20 s and creates/resumes the replacement session cleanly. |
| 3 | Hung disconnect on `_resetSessionState`, `_resetSessionStateForEpoch`, client change, `dropWarmSession`, and `invalidateWarmSession` (without deadline) | Each path hangs past 20 s because `destroy()` has no deadline. | Every path settles at 20 s (sharing the budget with slow cancel) and forgets the warm handle. |
| 4 | Hung disconnect on `dehydrate` stays within one 20 s budget and still runs Phase 2 store persistence; fast disconnect failures still retry up to 3 times inside the budget | Hung `dehydrate` never settles and never reaches `sessionStore.dehydrate`. | Hung `dehydrate` stops retries at 20 s, forgets the handle, and calls `sessionStore.dehydrate`; fast failures retry up to 3 attempts. |
| 5 | Cold `_resetSessionState` and `_resetSessionStateForEpoch` after idle stop create no `CopilotClient` and leave `clients.size === 0` | `clients.size` becomes 1 after reset, and advancing the idle timer logs/triggers a stop on a second unused client. | `clients.size` remains 0, no new client is constructed, no idle stop fires, and local files are still removed. |
| 6 | Cold `getModelVisionInfo` for a workspace session (via `workspaceRoot` option and via `holdWorkspaceFolders`) reuses the same runtime as `getOrCreate` | `getModelVisionInfo` starts a bare-key runtime, then `getOrCreate` starts a second workspace-key runtime (`runtimes.length === 2`). | Only one runtime starts (`runtimes.length === 1`, `clients.size === 1`), shared by both vision lookup and `getOrCreate`. |
| 7 | Cold `getModelVisionInfo` without `workspaceRoot` reuses an already-started pooled client for the same credential, and never crosses per-user credentials | `getModelVisionInfo` starts a second bare-key runtime even when a started workspace runtime for the same credential exists. | Same-credential lookup reuses the existing started runtime (`runtimes.length === 1`); different per-user token stays isolated. |
| 8 | Dehydrate retry resume disconnects a late-resumed handle when the deadline fires during `_skillCatalogForSession` | Late-resolved `resumeWork` leaves the resumed `CopilotSession` attached with no `disconnect()`. | `dehydrate` settles at 20 s, runs Phase 2, and disconnects the late-resumed handle once it resolves. |
| 9 | `_resetSessionState` and `_resetSessionStateForEpoch` bound a hung `deleteSession` inside one 20 s deadline | `deleteSession` hangs forever and holds the session lock even after disconnect finishes or times out. | Both resets settle at 20 s, skip `deleteSession` when deadline is already spent, and release the session lock. |
| 10 | `getOrCreate` runtime-loss teardown bounds hung disconnect; BYOK-detection throw on legacy `github-copilot:*` ref preserves per-user token | Runtime-loss teardown hangs forever on `disconnect()`; BYOK throw falls back to default credential. | Runtime-loss drops hung handle at 20 s and resumes; legacy ref keeps per-user token on its own runtime. |

---

## Targeted Test Commands

### 1. Build, Typecheck, and Privacy Check

```bash
npm run build --workspace=pilotswarm-sdk
npm run lint --workspace=pilotswarm-sdk
node scripts/check-repository-privacy.mjs
```

### 2. New Regression Test File

```bash
node --test packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs
```

### 3. Existing Covering Unit Tests

```bash
node --test \
  packages/sdk/test/unit/copilot-runtime-idle-stop.test.mjs \
  packages/sdk/test/unit/session-workspace-release.test.mjs \
  packages/sdk/test/unit/session-workspace-binding.test.mjs \
  packages/sdk/test/unit/byok-vision-declaration.test.mjs
```

### 4. Existing Covering Vitest Local Tests (No Live Model Calls)

```bash
(cd packages/sdk && GITHUB_TOKEN=placeholder node ../../node_modules/vitest/vitest.mjs run \
  test/local/tool-binding-reads.test.js \
  test/local/session-manager-dehydrate.test.js \
  test/local/prompt-attachments.test.js \
  test/local/stop-turn.test.js)
```

---

## Coverage Map

| Touched File / Area | Covered By |
|---|---|
| `_cancelAndDisconnect`, `destroySession`, `invalidateWarmSession`, `dropWarmSession`, `getOrCreate` teardowns | `teardown-deadlines-and-idle-residuals.test.mjs`, `copilot-runtime-idle-stop.test.mjs`, `session-workspace-release.test.mjs`, `tool-binding-reads.test.js`, `stop-turn.test.js` |
| `_dehydrateUnlocked` Phase 1 retries and Phase 2 persistence | `teardown-deadlines-and-idle-residuals.test.mjs`, `session-manager-dehydrate.test.js`, `copilot-runtime-idle-stop.test.mjs` |
| `_resetSessionState`, `_resetSessionStateForEpoch`, `_leasedPooledClientForSession` | `teardown-deadlines-and-idle-residuals.test.mjs`, `copilot-runtime-idle-stop.test.mjs` |
| `getModelVisionInfo`, `_findStartedClientForCredential`, `session-proxy.ts` vision gate | `teardown-deadlines-and-idle-residuals.test.mjs`, `copilot-runtime-idle-stop.test.mjs`, `prompt-attachments.test.js`, `byok-vision-declaration.test.mjs` |
