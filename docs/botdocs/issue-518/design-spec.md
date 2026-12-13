# Issue 518: Copilot SDK 2 Image Attachments on Per-Session Tokens

Status: Implemented  
Pinned commit: `microsoft/PilotSwarm` `e72cfe00e24789d31ffe01a3d436da98e38e20dc`

## Summary

With Copilot SDK 2 enabled, a session using its own GitHub token loses every image attachment on turn 1 and every later turn. The worker queries the wrong account or fails to read the model list, then tells the model images are unsupported. The fix reads the SDK 2 model list with any distinct session token, isolates the cache per token, logs errors, and reports failed checks accurately.

## Background

Before sending image blobs on a turn, the worker checks whether the session's model supports images and how many images it accepts. On SDK 1, each GitHub token owns a separate runtime client, so asking that client for its model list uses the session's token. On SDK 2, one shared runtime client serves every token while each session carries its own GitHub token in session options.

| Name | Meaning |
|---|---|
| `getModelVisionInfo` | Resolves a model's image capability and image limits from provider config or the Copilot model list. |
| `modelCatalogCaches` | In-memory 5-minute cache of fetched Copilot model lists, keyed by pool key and token scope. |
| `client.rpc.models.list` | SDK 2 JSON-RPC call that accepts `{ gitHubToken }` and returns that token's model list. |
| `lookupError` | Optional error string returned by `getModelVisionInfo` when reading the model list fails. |
| `vision_check_failed` | Attachment drop reason used when the model list check fails, distinct from `no_vision_support`. |

## Repro

Alice runs on a worker with `copilot.sdk_v2` enabled. The worker default GitHub token is missing or rejected. Alice has a valid per-user GitHub token `tok-alice` whose account includes `claude-sonnet-5` with image support. Alice sends a turn with `chart.png` attached.

| Step | What happens | State after step |
|---|---|---|
| 1 | Turn 0 opens Alice's session on the shared SDK 2 client. | `sessionClientKeys` maps Alice's session to `v2:`; warm client is the shared SDK 2 client. |
| 2 | The attachment gate calls `getModelVisionInfo` for `claude-sonnet-5` and Alice's session. | Lookup finds the warm client at key `v2:` and skips cold key resolution. |
| 3 | The lookup misses `modelCatalogCaches` for key `v2:` and calls `client.listModels()`. | SDK 2 sends `models.list({})` with the worker default token, not `tok-alice`. |
| 4 | The runtime rejects the call because the worker default token is missing or invalid. | `getModelVisionInfo` catches the error silently and returns `{ known: false, vision: false }`. |
| 5 | The attachment gate checks `!visionInfo?.vision` and drops `chart.png`. | Event `runtime.attachment_dropped` records `no_vision_support`; prompt tells the model `claude-sonnet-5` cannot read images (wrong). |

Alice observes the model replying that it received no image and cannot see images. No log line explains the failed model list call. If the worker instead holds a valid default token for another account, Step 3 reads that other account's list. That list is cached under `v2:` and served to every SDK 2 session.

## Why it happens

Three defects combine on SDK 2:

1. **Warm SDK 2 sessions skip per-token resolution during vision lookup.** Turn execution creates or resumes the session before the attachment gate runs. By the time `getModelVisionInfo` executes on turn 1, the session is already warm under the token-less key `v2:`. The cold branch that previously tried to route distinct tokens to SDK 1 never runs.
2. **SDK 2 queries and caches without the session token.** `client.listModels()` sends `models.list({})` using the client's worker default token and caches the result internally on the client. `SessionManager` also keys `modelCatalogCaches` by `v2:` alone, mixing accounts when the worker default token is valid.
3. **Failed reads are swallowed and misclassified.** `getModelVisionInfo` catches catalog errors without logging and returns `{ known: false, vision: false }`. The attachment gate cannot distinguish a failed catalog read from a non-vision model. It emits `no_vision_support` and tells the model that image input is unsupported.

Evidence for each defect is listed in the Source References table below.

## The fix

On SDK 2, `getModelVisionInfo` resolves the session's GitHub token on both warm and cold paths. When the session token differs from the worker default, it calls `client.rpc.models.list({ gitHubToken })`. It also keys `modelCatalogCaches` by a SHA-256 digest of that token. When the session has no distinct token of its own, it calls `client.listModels()` and caches under the pool key as before. When a model list read fails with no cache, `getModelVisionInfo` logs the error and returns `lookupError`. The attachment gate logs a warning and drops attachments with `vision_check_failed`.

### Same repro with the fix

| Step | What happens | State after step |
|---|---|---|
| 1 | Turn 0 opens Alice's session on the shared SDK 2 client. | `sessionClientKeys` maps Alice's session to `v2:`; `sessionModelRoutings` holds `tok-alice`. |
| 2 | **Differs:** `getModelVisionInfo` sees pool key `v2:` and resolves Alice's distinct session token `tok-alice`. | Distinct token is `tok-alice`; cache key is `v2:\0tok:<sha256(tok-alice)>`. |
| 3 | **Differs:** Lookup misses the token-scoped cache and calls `client.rpc.models.list({ gitHubToken: "tok-alice" })`. | SDK 2 runtime queries the model list for `tok-alice` and returns `claude-sonnet-5` with `vision: true`. |
| 4 | Lookup stores the list under Alice's token-scoped cache key and returns `{ known: true, vision: true, ... }`. | Cache holds Alice's account list isolated from the worker default and other users. |
| 5 | The attachment gate downloads `chart.png` and passes the blob to `ManagedSession.runTurn`. | `copilotSession.send` receives `chart.png` as a `blob` attachment; zero drop events are recorded (right). |

### Second path: failed model list read

Suppose `tok-alice` is temporarily rejected with `HTTP 401` and no cached entry exists for `tok-alice`.

| Step | What happens | State after step |
|---|---|---|
| 1 | `client.rpc.models.list({ gitHubToken: "tok-alice" })` throws `HTTP 401`. | `getModelVisionInfo` logs the error via `console.warn` and returns `{ modelId, known: false, vision: false, lookupError: "HTTP 401" }`. |
| 2 | The attachment gate sees `visionInfo.lookupError` and logs a warning on the activity trace. | `runtime.attachment_dropped` records `reason: "vision_check_failed"`. The error text `HTTP 401` stays in the trace. |
| 3 | The attachment gate appends the omission note to the prompt. | Prompt says `[image attachment 'chart.png' omitted — vision capability check failed for model 'claude-sonnet-5']`, not `does not support image input`. |

## What the fix does not cover

| Case | Behavior and example |
|---|---|
| Declared provider `vision` | Skips the Copilot catalog on both SDKs and applies declared limits or PilotSwarm's cap of 4. For example, `vision: {}` never queries `models.list`. |
| Stale cache on refresh failure | Logs the refresh error and keeps serving the prior cached entry. For example, a transient network error 6 minutes after a valid read keeps images working. |
| SDK 2 client lacking `rpc.models.list` on a distinct token | Fails closed with a logged `lookupError` instead of falling back to the worker default account. For example, a stripped client stub drops images as `vision_check_failed`. |
| Auxiliary model list callers | The standalone `listModels` activity and `resolveCapiUtilityModel` do not run per-session image gating and remain unchanged. |
| Live verification of experimental `gitHubToken` on `models.list` | Every regression test mocks `client.rpc.models.list`. No live runtime check verified that `@microsoft/copilot-sdk` 2.0.6 honours `gitHubToken` across two accounts. |
| BYOK models with undeclared vision and no Copilot token | A non-GitHub model without declared `vision` still queries the Copilot catalog. Without a worker token, each image turn warns and drops with `vision_check_failed`. |

## Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Spawn a per-token SDK 1 client for every distinct-token vision lookup (Possible Fix 2). | Spawns an extra runtime process per user token, defeats SDK 2 shared-runtime pooling, and contradicts owner direction to fix this at the model-list layer. |
| Call `client.rpc.models.list` even when the session uses the worker default token. | Uses an experimental RPC when `client.listModels()` already uses the client's default token, and breaks existing SDK 2 mocks that only stub `listModels()`. |
| Pass `vision` through a new feature flag, environment variable, or config knob. | Adds unnecessary operational surface and is disallowed by owner direction. |
| Retry or fall back to `client.listModels()` when `client.rpc.models.list` fails for a distinct token. | Silently reads the wrong account's model list or hides authentication failures behind default-account state. |
| Throw out of `getModelVisionInfo` on catalog failure. | Breaks existing callers and tests expecting `{ known: false, vision: false }` without an unhandled rejection. |

## Compatibility and risks

- **Public and internal contracts:** `getModelVisionInfo` keeps its signature and existing fields, adding only optional `lookupError?: string`. Existing `runtime.attachment_dropped` reasons (`no_vision_support`, `too_many_images`, `type_rejected`, `store_unavailable`, `size_exceeded`, `fetch_failed`) and their prompt notes remain unchanged.
- **Open point for the owner:** A failed image-support check is now stored with the reason `vision_check_failed`. Before, it was stored as `no_vision_support`, which was not true. This is a new value of an existing event field. Not yet approved by the owner.
- **Secret hygiene:** Token-scoped cache keys store `sha256(token)` rather than raw GitHub tokens. Log messages never print token strings.
- **SDK 2 experimental RPC risk:** `ModelsListRequest.gitHubToken` is marked `@experimental` in `@microsoft/copilot-sdk` 2.0.6. If a future SDK removes `rpc.models.list`, the code detects the missing method and fails closed with a logged `vision_check_failed` error.
- **Minimal diff scope:** `_getOrCreateUnlocked` and `runConfig.model` handling remain untouched. Only `getModelVisionInfo`, its token helper, and the `runTurn` attachment gate change in product code.

## Rules relaxed for this change

| Rule | Why the fix requires it | Exact scope touched | Owner approval |
|---|---|---|---|
| `existing-test-edit` | On SDK 2, the fix reads a per-user token's model list via `rpc.models.list({ gitHubToken })` on the one shared runtime instead of spawning a second runtime. Two existing issue-396 tests assert two runtimes and `listModels:runtime2` unconditionally. | Exactly two tests in `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs`, branching only when the runtime is `CopilotClientV2` while leaving SDK 1 assertions unchanged. | Affan Dar (2026-12-12 22:09 PST): "go ahead with the test change and just note it for my review." |

## Existing tests changed (for owner review)

File: `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs`

### 1. `#396: cold vision lookup without workspaceRoot reuses a started same-credential runtime and keeps per-user tokens isolated`

- **SDK 1 branch:** Unchanged; keeps the exact three original assertions.
- **SDK 2 branch:** Replaces the two-runtime assertions with single-runtime token-scoped RPC and cache-isolation assertions.

| Old assertion | New assertion (SDK 2 branch) | Why |
|---|---|---|
| `assert.deepEqual([userInfo.known, userInfo.vision], [true, true]);` | `assert.deepEqual([userInfo.known, userInfo.vision], [true, false], "per-user token receives its own account list instead of worker-default cache");` and `assert.deepEqual([sameCredAfter.known, sameCredAfter.vision], [true, true]);` | Proves the per-user token receives its own account list (`vision: false`) and does not collide with the default account cache (`vision: true`). |
| `assert.equal(h.runtimes.length, 2, "per-user credential stays isolated on its own runtime");` | `assert.equal(h.runtimes.length, 1, "SDK 2 reuses the shared runtime with the session token");` | On SDK 2, per-user vision lookup stays on the one shared runtime instead of spawning a second SDK 1 process. |
| `assert.equal(h.log.at(-1), "listModels:runtime2");` | `assert.deepEqual(rpcCalls, [{ gitHubToken: "user-secret-token" }]);` | On SDK 2, the lookup calls `rpc.models.list({ gitHubToken })` with the user's token on runtime 1 rather than `listModels` on runtime 2. |

### 2. `#396 (review R1): getOrCreate runtime-loss teardown bounds hung disconnect and BYOK-detection throw preserves per-user token`

- **SDK 1 branch:** Unchanged; keeps the exact three original assertions.
- **SDK 2 branch:** Replaces the two-runtime assertions with single-runtime token-scoped RPC and default-vs-user isolation assertions.

| Old assertion | New assertion (SDK 2 branch) | Why |
|---|---|---|
| `assert.deepEqual([info.known, info.vision], [true, true]);` | `assert.deepEqual([defaultInfo.known, defaultInfo.vision], [true, false]);` and `assert.deepEqual([info.known, info.vision], [true, true]);` | Proves the legacy per-user session gets its own `vision: true` catalog instead of the default session's `vision: false` cache even after `_resolveProviderConfig` throws. |
| `assert.equal(u.runtimes.length, 2, "per-user token was preserved even though _resolveProviderConfig threw");` | `assert.equal(u.runtimes.length, 1, "SDK 2 reuses the shared runtime while preserving per-user token after _resolveProviderConfig threw");` | On SDK 2, preserving the per-user token keeps the lookup on the shared runtime instead of starting a second runtime. |
| `assert.equal(u.log.at(-1), "listModels:runtime2");` | `assert.deepEqual(rpcCalls, [{ gitHubToken: "user-legacy-token" }]);` | On SDK 2, the preserved per-user token is passed to `rpc.models.list({ gitHubToken: "user-legacy-token" })` on runtime 1. |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| Shared SDK 2 client created with worker default token and token-less pool key `v2:` | `microsoft/PilotSwarm` | `packages/sdk/src/session-manager.ts:2261-2280` | `e72cfe00e` |
| `getOrCreate` records `sessionClientKeys` and `sessionModelRoutings` before turn body | `microsoft/PilotSwarm` | `packages/sdk/src/session-manager.ts:3518-3584` | `e72cfe00e` |
| `runTurn` calls `getOrCreate` before the attachment vision gate | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:3160`, `packages/sdk/src/session-proxy.ts:5477` | `e72cfe00e` |
| `getModelVisionInfo` warm path, cold v1 override, unkeyed cache, and silent catch | `microsoft/PilotSwarm` | `packages/sdk/src/session-manager.ts:1736-1892` | `e72cfe00e` |
| Attachment gate drops every `!visionInfo?.vision` as `no_vision_support` | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:5459-5547` | `e72cfe00e` |
| Existing issue-396 vision lookup tests | `microsoft/PilotSwarm` | `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs:430-462`, `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs:595-614` | `e72cfe00e` |
| Attachment count ceiling `ATTACHMENTS_MAX_COUNT = 4` | `microsoft/PilotSwarm` | `packages/sdk/src/types.ts:2497-2519` | `e72cfe00e` |
| SDK 2 `ModelsListRequest` accepts `gitHubToken` | `@microsoft/copilot-sdk@2.0.6` | `node_modules/@microsoft/copilot-sdk/dist/generated/rpc.d.ts:30819-30832` | `e72cfe00e` |
| SDK 2 `client.listModels()` sends `models.list({})` and caches on the client | `@microsoft/copilot-sdk@2.0.6` | `node_modules/@microsoft/copilot-sdk/dist/client.js:3114-3184` | `e72cfe00e` |
