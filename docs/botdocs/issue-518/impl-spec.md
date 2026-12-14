# Implementation Specification: Issue 518

Status: Proposed  
Pinned commit: `microsoft/PilotSwarm` `e72cfe00e24789d31ffe01a3d436da98e38e20dc`

## Summary

This change modifies two SDK source files, adds one new unit test file, and updates two existing issue-396 tests under the owner-approved `existing-test-edit` relaxation. No migrations, orchestration versions, flags, or configuration keys are modified.

## Ordered Implementation Steps

| Step | File | Function or Area | Change |
|---|---|---|---|
| 1 | `packages/sdk/src/session-manager.ts` | `_resolveVisionGitHubToken` (new private helper) | Resolve the GitHub token for a vision lookup. Check provider-level `githubToken`, skip non-GitHub providers, reuse warm SDK 2 CAPI routing, or query `sessionCatalog` via `_resolveSessionGitHubToken`. |
| 2 | `packages/sdk/src/session-manager.ts` | `getModelVisionInfo` | Extend return type with optional `lookupError?: string`. Hoist `normalizedRef` once at the top. Remove the cold `hasDistinctUserToken ? "v1"` override so SDK 2 cold lookups stay on the shared SDK 2 client. |
| 3 | `packages/sdk/src/session-manager.ts` | `getModelVisionInfo` (SDK 2 RPC and cache keying) | Detect SDK 2 via `this._parsePoolKey(poolKey).sdkVersion === "v2" \|\| isCopilotClientV2(client)`. Compute `hasDistinctSessionToken = Boolean(sessionToken && sessionToken !== defaultToken)`. On SDK 2 with `hasDistinctSessionToken`, key the cache as `${poolKey}\0tok:${sha256(sessionToken)}` and call `client.rpc.models.list({ gitHubToken: sessionToken })`, throwing if `rpc.models.list` is unavailable. On SDK 2 without a distinct token, keep `cacheKey = poolKey` and call `client.listModels()`. |
| 4 | `packages/sdk/src/session-manager.ts` | `getModelVisionInfo` (error logging and reporting) | Log errors from `ensureClientForKey`, `_startClient`, `listModels`, and `rpc.models.list` with `console.warn` without printing token values. Return `{ modelId: sdkModelName, known: false, vision: false, lookupError: message }` when no stale cache exists or no client is available. |
| 5 | `packages/sdk/src/session-proxy.ts` | `runTurn` image attachment gate | Treat `visionInfo?.lookupError` or a thrown error as `visionLookupError`: log with `traceWarn`, record `runtime.attachment_dropped` with `reason: "vision_check_failed"` (the error text stays in the trace, not in the event), and append `[image attachment '<name>' omitted — vision capability check failed for model '<model>']`. Keep `input.config.model`, `no_vision_support`, and all other drop reasons unchanged. |
| 6 | `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs` | Two existing issue-396 tests | Keep SDK 1 assertions unchanged; add SDK 2 branches verifying single shared runtime reuse, `rpc.models.list({ gitHubToken })`, and default-vs-user cache isolation. |
| 7 | `packages/sdk/test/unit/copilot-sdk-v2-vision-attachments.test.mjs` | New regression test file | Add unit and full `runTurn` tests covering all eight scenarios specified by the owner plus default-token `listModels()` verification. Confirm failing tests fail before Steps 1–5 and pass after. |

## Detailed Contracts

### `SessionManager.getModelVisionInfo` return shape

```ts
Promise<{
    modelId: string;
    known: boolean;
    vision: boolean;
    supportedMediaTypes?: string[];
    maxImages?: number;
    maxImageBytes?: number;
    lookupError?: string;
}>
```

### SDK 2 model list dispatch table

| Client type | Distinct session token | `rpc.models.list` present | Action | Cache key |
|---|---|---|---|---|
| SDK 1 (`v1`) | Any | N/A | `client.listModels()` on per-token client | `poolKey` |
| SDK 2 (`v2`) | Yes (`sessionToken !== defaultToken`) | Yes | `client.rpc.models.list({ gitHubToken: sessionToken })` | `${poolKey}\0tok:${sha256(sessionToken)}` |
| SDK 2 (`v2`) | Yes (`sessionToken !== defaultToken`) | No | Throw error (logged, returns `lookupError`) | Not cached |
| SDK 2 (`v2`) | No (`!sessionToken \|\| sessionToken === defaultToken`) | Yes or No | `client.listModels()` | `poolKey` |

### `runtime.attachment_dropped` event and prompt note

The event carries no error text. The `traceWarn` line carries it.

| Condition | Event `reason` | Prompt omission note |
|---|---|---|
| Model list read failed (`lookupError` or thrown) | `vision_check_failed` | `[image attachment '<file>' omitted — vision capability check failed for model '<model>']` |
| Catalog read succeeded and model lacks vision (or absent) | `no_vision_support` | `[image attachment '<file>' omitted — model '<model>' does not support image input]` |
| Image count exceeds model cap | `too_many_images` | `[image attachment '<file>' omitted — too many images]` |

## Source References

| Item | Repository | Location | Commit |
|---|---|---|---|
| `getModelVisionInfo` implementation | `microsoft/PilotSwarm` | `packages/sdk/src/session-manager.ts:1736-1892` | `e72cfe00e` |
| `_resolveSessionGitHubToken` helper | `microsoft/PilotSwarm` | `packages/sdk/src/session-manager.ts:2662-2709` | `e72cfe00e` |
| `runTurn` image attachment gate | `microsoft/PilotSwarm` | `packages/sdk/src/session-proxy.ts:5459-5547` | `e72cfe00e` |
| Relaxed issue-396 tests | `microsoft/PilotSwarm` | `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs:430-462`, `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs:595-614` | `e72cfe00e` |
