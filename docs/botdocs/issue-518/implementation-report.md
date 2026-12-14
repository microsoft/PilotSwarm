# Implementation Report: Issue 518

Status: Implemented  
Pinned base: `microsoft/PilotSwarm` `e72cfe00e24789d31ffe01a3d436da98e38e20dc`  
Branch: `waldemort/issue-518-copilot-sdk-2-image-attachments-are-drop`

## Summary

This change fixes Copilot SDK 2 image attachment drops for sessions using their own per-user or per-provider GitHub token. It also logs failed model-list reads and reports them as `vision_check_failed` rather than `no_vision_support`. Round 1 independent review approved the implementation with zero blockers.

## What Changed and Why

| File | Summary of change | Why |
|---|---|---|
| `packages/sdk/src/session-manager.ts` | Added `_resolveVisionGitHubToken` and updated `getModelVisionInfo` for SDK 2 token-scoped lookups. Distinct session tokens call `client.rpc.models.list({ gitHubToken })` with SHA-256 cache keys; default tokens keep `client.listModels()`. Catalog failures log via `console.warn` and return `lookupError`. | SDK 2 warm and cold lookups previously queried the worker default account via `client.listModels()`, cached under token-less `v2:`, and silently turned errors into `known: false, vision: false`. |
| `packages/sdk/src/session-proxy.ts` | Updated the `runTurn` image gate to log `lookupError` or thrown errors via `traceWarn`. Failed checks now emit `runtime.attachment_dropped` with `vision_check_failed` and tell the model the check failed. The event carries no error text. | Previously, failed catalog reads were indistinguishable from non-vision models and told the model it could not read images. |
| `packages/sdk/test/unit/copilot-sdk-v2-vision-attachments.test.mjs` | Added 17 regression tests covering all eight owner-requested scenarios across SDK 1 and SDK 2, plus default-token `client.listModels()` verification and missing-RPC fail-closed checks. | Guards per-token SDK 2 vision resolution, cache isolation, full `runTurn` blob pass-through on turns 0 and 1, failed-read reporting, and image count limits. |
| `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs` | Under owner-approved `existing-test-edit` relaxation, added SDK 2 branches to the two named issue-396 vision tests while leaving all SDK 1 assertions unchanged. | On SDK 2, per-user lookups now stay on the one shared runtime via `rpc.models.list({ gitHubToken })` instead of starting a second runtime. |
| `docs/botdocs/issue-518/` | Added `design-spec.md`, `impl-spec.md`, `test-spec.md`, and this report. | Documents root cause, design, test coverage, relaxed-rule audit, and review outcomes. |

## Deviations from the Specs

- None in product code or test scope.
- After Round 1 review, two non-blocking coverage notes were added to `design-spec.md` under `What the fix does not cover`. They note the unverified live `gitHubToken` behavior and BYOK undeclared-vision warnings without a Copilot token.

## Test Verification

All commands ran inside `/workspace/tasks/pilotswarm-issue-518` on `pse-devws8` after `source /workspace/env.sh` (Node 24.22.1, `PG*` and `AZURE_*` unset).

### Pre-fix TDD RED check (on `origin/main` `e72cfe00e`)

- `node --test packages/sdk/test/unit/copilot-sdk-v2-vision-attachments.test.mjs`: **9 failed, 8 passed** (all 9 bug-reproducing tests failed for the expected reasons; all 8 regression guards passed).

### Final post-merge verification

| Command | Result | Details |
|---|---|---|
| `npm run build --workspace=pilotswarm-sdk` | Passed | `tsc` exited 0 |
| `npm run lint --workspace=pilotswarm-sdk` | Passed | `tsc --noEmit` exited 0 |
| `node --test packages/sdk/test/unit/copilot-sdk-v2-vision-attachments.test.mjs` | Passed | 17 passed, 0 failed (SDK 1 env) |
| `PILOTSWARM_COPILOT_SDK_V2=1 node --test packages/sdk/test/unit/copilot-sdk-v2-vision-attachments.test.mjs` | Passed | 17 passed, 0 failed (SDK 2 env) |
| `node --test packages/sdk/test/unit/byok-vision-declaration.test.mjs packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs packages/sdk/test/unit/copilot-runtime-idle-stop.test.mjs packages/sdk/test/unit/session-proxy-turn-wire.test.mjs` | Passed | 65 passed, 0 failed (SDK 1 env) |
| `PILOTSWARM_COPILOT_SDK_V2=1 node --test packages/sdk/test/unit/byok-vision-declaration.test.mjs packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs packages/sdk/test/unit/copilot-runtime-idle-stop.test.mjs packages/sdk/test/unit/session-proxy-turn-wire.test.mjs` | Passed | 65 passed, 0 failed (SDK 2 env) |
| `npx --workspace=pilotswarm-sdk vitest run test/local/prompt-attachments.test.js` | Passed | 13 passed, 0 failed (SDK 1 env) |
| `PILOTSWARM_COPILOT_SDK_V2=1 npx --workspace=pilotswarm-sdk vitest run test/local/prompt-attachments.test.js` | Passed | 13 passed, 0 failed (SDK 2 env) |
| `node scripts/check-repository-privacy.mjs` | Passed | 3370 indexed files; 0 findings |

## Review Rounds

### Round 1 — Verdict: Approved (`2669eb85b`)

Zero blockers were found. The reviewer verified all tests independently under both SDK 1 and SDK 2 settings and recorded 2 important and 5 minor non-blocking notes:

| Severity | Finding | Action taken |
|---|---|---|
| Important | No live check that `@microsoft/copilot-sdk` 2.0.6 honours the experimental `gitHubToken` on `models.list`. | Recorded in `design-spec.md` under `What the fix does not cover` and listed under Follow-ups. |
| Important | BYOK models with undeclared vision and no Copilot token now report `vision_check_failed` and warn per image turn. | Recorded in `design-spec.md` under `What the fix does not cover` and listed under Follow-ups. |
| Minor | `getModelVisionInfo` JSDoc sits above `_resolveVisionGitHubToken`, and comments on `known: false` and `modelCatalogCaches` are stale. | Recorded as a follow-up to avoid unreviewed post-approval source edits. |
| Minor | Empty error message (`new Error("")`) makes `visionInfo.lookupError` falsy and falls back to `no_vision_support`. | Recorded as a follow-up. |
| Minor | `_resolveVisionGitHubToken` returns `resolvedProvider.githubToken` even when `sessionCatalog` is absent. | Recorded as a follow-up. |
| Minor | `makeHarness` restores `CopilotClientV2.prototype.rpc` in FIFO `t.after` order when two harnesses run in one test. | Recorded as a follow-up. |
| Minor | SDK 1 guard Arrangement A uses only a rejected default token; missing default is covered indirectly by v1 limit and error tests. | Recorded as a follow-up. |

## Compatibility

No existing public or internal surface was removed, renamed, or broken. `getModelVisionInfo` adds only optional `lookupError?: string`, and `runtime.attachment_dropped` adds only the new reason `vision_check_failed` for failed checks. The event's fields are unchanged. No SQL migration, orchestration version, feature flag, environment variable, or config key was added.

### Rules relaxed for this change

| Rule | Why the fix requires it | Exact scope touched | Owner approval |
|---|---|---|---|
| `existing-test-edit` | On SDK 2, the fix reads a per-user token's model list via `rpc.models.list({ gitHubToken })` on the one shared runtime instead of spawning a second runtime. Two existing issue-396 tests assert two runtimes and `listModels:runtime2` unconditionally. | Exactly two tests in `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs`, branching only when the runtime is `CopilotClientV2` while leaving SDK 1 assertions unchanged. | Affan Dar (2026-12-12 22:09 PST): "go ahead with the test change and just note it for my review." |

### Verification commands and exact edited test diff

Checked with:

```bash
git diff --stat origin/main...HEAD
git diff origin/main...HEAD -- packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs
```

No other existing test file under `packages/` was edited or deleted.

```diff
diff --git a/packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs b/packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs
index 8d6bd83ea..237260c65 100644
--- a/packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs
+++ b/packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs
@@ -453,11 +453,36 @@ test("#396: cold vision lookup without workspaceRoot reuses a started same-crede
     assert.equal(h.runtimes.length, 1, "reused the already-started same-credential runtime");
     assert.equal(h.manager.clients.size, 1, "no bare-credential runtime created");
 
-    // Cold lookup for a session with a distinct per-user token must NOT reuse runtime1.
-    const userInfo = await h.manager.getModelVisionInfo("github-copilot:vision-model", { sessionId: "user-session" });
-    assert.deepEqual([userInfo.known, userInfo.vision], [true, true]);
-    assert.equal(h.runtimes.length, 2, "per-user credential stays isolated on its own runtime");
-    assert.equal(h.log.at(-1), "listModels:runtime2");
+    // Cold lookup for a session with a distinct per-user token stays isolated from runtime1's default account.
+    if (h.runtimes[0].client instanceof CopilotClientV2) {
+        const rpcCalls = [];
+        Object.defineProperty(h.runtimes[0].client, "rpc", {
+            configurable: true,
+            value: {
+                models: {
+                    list: async (params) => {
+                        rpcCalls.push(params);
+                        return {
+                            models: params?.gitHubToken === "user-secret-token"
+                                ? [{ id: "vision-model", capabilities: { supports: { vision: false } } }]
+                                : [VISION_MODEL],
+                        };
+                    },
+                },
+            },
+        });
+        const userInfo = await h.manager.getModelVisionInfo("github-copilot:vision-model", { sessionId: "user-session" });
+        assert.deepEqual([userInfo.known, userInfo.vision], [true, false], "per-user token receives its own account list instead of worker-default cache");
+        assert.equal(h.runtimes.length, 1, "SDK 2 reuses the shared runtime with the session token");
+        assert.deepEqual(rpcCalls, [{ gitHubToken: "user-secret-token" }]);
+        const sameCredAfter = await h.manager.getModelVisionInfo("github-copilot:vision-model", { sessionId: "cold-same-cred" });
+        assert.deepEqual([sameCredAfter.known, sameCredAfter.vision], [true, true]);
+    } else {
+        const userInfo = await h.manager.getModelVisionInfo("github-copilot:vision-model", { sessionId: "user-session" });
+        assert.deepEqual([userInfo.known, userInfo.vision], [true, true]);
+        assert.equal(h.runtimes.length, 2, "per-user credential stays isolated on its own runtime");
+        assert.equal(h.log.at(-1), "listModels:runtime2");
+    }
 });
@@ -607,8 +632,34 @@ test("#396 (review R1): getOrCreate runtime-loss teardown bounds hung disconnect
     assert.equal(u.runtimes.length, 1);
 
     u.hooks.listModels = () => [{ id: "legacy-vision-model", capabilities: { supports: { vision: true } } }];
-    const info = await u.manager.getModelVisionInfo("github-copilot:legacy-vision-model", { sessionId: "legacy-user-session" });
-    assert.deepEqual([info.known, info.vision], [true, true]);
-    assert.equal(u.runtimes.length, 2, "per-user token was preserved even though _resolveProviderConfig threw");
-    assert.equal(u.log.at(-1), "listModels:runtime2");
+    if (u.runtimes[0].client instanceof CopilotClientV2) {
+        u.hooks.listModels = () => [{ id: "legacy-vision-model", capabilities: { supports: { vision: false } } }];
+        const defaultInfo = await u.manager.getModelVisionInfo("github-copilot:legacy-vision-model", { sessionId: "default-session" });
+        assert.deepEqual([defaultInfo.known, defaultInfo.vision], [true, false]);
+        const rpcCalls = [];
+        Object.defineProperty(u.runtimes[0].client, "rpc", {
+            configurable: true,
+            value: {
+                models: {
+                    list: async (params) => {
+                        rpcCalls.push(params);
+                        return {
+                            models: params?.gitHubToken === "user-legacy-token"
+                                ? [{ id: "legacy-vision-model", capabilities: { supports: { vision: true } } }]
+                                : [{ id: "legacy-vision-model", capabilities: { supports: { vision: false } } }],
+                        };
+                    },
+                },
+            },
+        });
+        const info = await u.manager.getModelVisionInfo("github-copilot:legacy-vision-model", { sessionId: "legacy-user-session" });
+        assert.deepEqual([info.known, info.vision], [true, true]);
+        assert.equal(u.runtimes.length, 1, "SDK 2 reuses the shared runtime while preserving per-user token after _resolveProviderConfig threw");
+        assert.deepEqual(rpcCalls, [{ gitHubToken: "user-legacy-token" }]);
+    } else {
+        const info = await u.manager.getModelVisionInfo("github-copilot:legacy-vision-model", { sessionId: "legacy-user-session" });
+        assert.deepEqual([info.known, info.vision], [true, true]);
+        assert.equal(u.runtimes.length, 2, "per-user token was preserved even though _resolveProviderConfig threw");
+        assert.equal(u.log.at(-1), "listModels:runtime2");
+    }
 });
```

## Changelog entry

- Fixed Copilot SDK 2 image drops on per-user and per-provider GitHub tokens (#518). Distinct tokens now query `client.rpc.models.list({ gitHubToken })` with SHA-256 cache keys on the shared runtime. Failed model-list reads are logged and reported as `vision_check_failed` instead of `no_vision_support`.

## Follow-ups

- Run one live check against `@microsoft/copilot-sdk` 2.0.6 with two accounts to verify the runtime honours `ModelsListRequest.gitHubToken` end to end.
- Decide whether non-GitHub BYOK models with undeclared `vision` should skip the Copilot catalog lookup to avoid `vision_check_failed` warnings when no worker GitHub token is configured.
- Move `_resolveVisionGitHubToken` out from under the `getModelVisionInfo` JSDoc and refresh stale comments on `known: false` and `modelCatalogCaches`.
- Handle empty `Error("")` messages via `lookupError !== undefined`, align `_resolveVisionGitHubToken` with no-catalog `getOrCreate` precedence, and cache the real `CopilotClientV2.prototype.rpc` descriptor once in `copilot-sdk-v2-vision-attachments.test.mjs`.
