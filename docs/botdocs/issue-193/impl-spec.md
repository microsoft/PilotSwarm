# Implementation Spec: Issue #193 — Report Session Delete Failures Accurately

> **Status:** Draft  
> **Stacked base:** `waldemort/issue-466-exhausting-max-retries-in-handlegenericr@36cdc94aa`  
> **Branch:** `waldemort/issue-193-session-delete-reports-session-deleted-e`

## Overview

This plan makes two surgical code edits on orchestration `1.0.88` and adds one new regression test file. Frozen `1.0.87` and all existing test files remain untouched.

## Ordered Implementation Steps

| Step | File | Symbol | Change |
|---|---|---|---|
| 1 | `packages/sdk/test/local/session-delete-failure.test.js` | New regression suite | Write RED tests for `cancelSession` delete failures, `updateCmsState` failures, missing `commandId`, reply order, descendant delete, and `deleteSession` activity retries. |
| 2 | `packages/sdk/src/session-proxy.ts` | `registerActivities` (`"deleteSession"`) | Wrap `new PilotSwarmClient`, `startInternalClient(sdkClient)`, `sdkClient.deleteSession(input.sessionId)`, and `finally { await sdkClient.stop(); }` inside `cmsRetryCritical(\`deleteSession session=${input.sessionId}\`, ..., (msg) => activityCtx.traceInfo(msg))`. |
| 3 | `packages/sdk/src/orchestration/agents.ts` | `cancelSession` | Keep the `deleteAfterCancel = false` path identical. For `deleteAfterCancel = true`, remove the premature `writeCommandResponse` before delete. Run descendant deletes (non-fatal) and `yield runtime.manager.deleteSession(runtime.input.sessionId, deleteReason)`. |
| 4 | `packages/sdk/src/orchestration/agents.ts` | `cancelSession` (catch branch) | On self-delete throw, build `errorMessage` and write `{ id: commandId, cmd: "delete", error }`. Publish `"failed"`, call `updateCmsState("failed")` inside `try/catch`, and set `orchestrationResult = "failed"`. |
| 5 | `packages/sdk/src/orchestration/agents.ts` | `cancelSession` (success branch) | After self `deleteSession` succeeds, write `{ id: commandId, cmd: "delete", result: { ok: true, message: "Session deleted" } }` when `commandId` is present and set `runtime.state.orchestrationResult = "deleted"`. |
| 6 | `packages/sdk/src/orchestration/index.ts` | File header comment | Note delete-failure reporting alongside issue #466 in the `1.0.88` header comment. |
| 7 | Build and verify | `npm run build` + targeted tests | Build `pilotswarm-sdk` and run all targeted tests listed in `test-spec.md` until green. |

## Detailed Change Contract

### `packages/sdk/src/session-proxy.ts`

```ts
runtime.registerActivity("deleteSession", async (
    activityCtx: any,
    input: { sessionId: string; reason?: string },
): Promise<void> => {
    activityCtx.traceInfo(`[deleteSession] session=${input.sessionId} reason=${input.reason ?? "none"}`);
    if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");

    await cmsRetryCritical(
        `deleteSession session=${input.sessionId}`,
        async () => {
            const sdkClient = new PilotSwarmClient(internalClientConfig());
            try {
                await startInternalClient(sdkClient);
                // This does both: CMS soft-delete + duroxide cancel
                await sdkClient.deleteSession(input.sessionId);
            } finally {
                await sdkClient.stop();
            }
        },
        (msg) => activityCtx.traceInfo(msg),
    );
    activityCtx.traceInfo(`[deleteSession] deleted session-${input.sessionId}`);
});
```

### `packages/sdk/src/orchestration/agents.ts`

For `deleteAfterCancel = true`, error extraction handles `Error`, error-like objects, and strings:

```ts
const detail = err instanceof Error
    ? err.message
    : typeof err?.message === "string"
        ? err.message
        : String(err);
const errorMessage = `Failed to delete session: ${detail}`;
```

When `updateCmsState` fails inside the catch block, log the error with `runtime.ctx.traceInfo` and still return with `runtime.state.orchestrationResult = "failed"`.

## File Ownership

| File | Action | Notes |
|---|---|---|
| `packages/sdk/src/session-proxy.ts` | Edit | Retry inside `"deleteSession"` activity with `cmsRetryCritical`. |
| `packages/sdk/src/orchestration/agents.ts` | Edit | Defer delete command response and fail cleanly on self-delete error. |
| `packages/sdk/src/orchestration/index.ts` | Edit | Comment update only for `1.0.88`. |
| `packages/sdk/src/orchestration_1_0_87/*` | Unchanged | Frozen `1.0.87` copy stays byte-identical. |
| `packages/sdk/test/local/session-delete-failure.test.js` | Create | New regression tests for issue #193. |
