# Implementation Spec: Issue #193 — Report Session Delete Failures Accurately

> **Status:** Implemented (Round 2 review fixes applied)  
> **Stacked base:** `waldemort/issue-466-exhausting-max-retries-in-handlegenericr@36cdc94aa`  
> **Branch:** `waldemort/issue-193-session-delete-reports-session-deleted-e`

## Overview

This plan updates four SDK source files on orchestration `1.0.88`, updates the orchestration design and `1.0.88` correspondence notes, and adds one new regression test file. Frozen `1.0.87` and all existing test files remain untouched.

## Ordered Implementation Steps

| Step | File | Symbol | Change |
|---|---|---|---|
| 1 | `packages/sdk/test/local/session-delete-failure.test.js` | New regression suite | Write tests for `cancelSession` delete failures, self-cancel skip, proxy payload shape, and `deleteSession` activity retries. |
| 2 | `packages/sdk/src/client.ts` | `_deleteSession`, `_deleteOneSession` | Keep public `deleteSession(sessionId)` unchanged. Add `@internal _deleteSession(sessionId, { skipSelfOrchestrationCancel })` so self-delete skips `cancelInstance` on itself while still cancelling descendants. |
| 3 | `packages/sdk/src/session-proxy.ts` | `createSessionManagerProxy.deleteSession` | Accept optional `opts?: { skipOrchestrationCancel?: boolean }` and attach `skipOrchestrationCancel: true` only when set so frozen versions keep exact payloads. |
| 4 | `packages/sdk/src/session-proxy.ts` | `registerActivities` (`"deleteSession"`) | Wrap client setup, delete call, and `sdkClient.stop()` in `cmsRetryCritical`. Route `skipOrchestrationCancel: true` to `_deleteSession(..., { skipSelfOrchestrationCancel: true })`. |
| 5 | `packages/sdk/src/orchestration/agents.ts` | `cancelSession` | Keep `deleteAfterCancel = false` unchanged. For `deleteAfterCancel = true`, call `deleteSession` for self with `{ skipOrchestrationCancel: true }` before writing `"Session deleted"`. |
| 6 | `packages/sdk/src/orchestration/agents.ts` | `cancelSession` (catch branch) | On self-delete throw, build `errorMessage` and write `{ id: commandId, cmd: "delete", error }`. Publish `"failed"`, call `updateCmsState("failed")` inside `try/catch`, and set `orchestrationResult = "failed"`. |
| 7 | `packages/sdk/src/orchestration/index.ts` | File header comment | Note delete-failure reporting alongside issue #466 in the `1.0.88` header comment. |
| 8 | `docs/architecture/orchestration/design.md` and `CORRESPONDENCE-latest-1088.md` | §8 and `1.0.88` notes | Document the `1.0.88` delete retry, self-cancel skip, and failed-delete behavior; refresh `docs/formal/session-orchestration/SHA256SUMS`. |
| 9 | Build and verify | `npm run build` + targeted tests | Build `pilotswarm-sdk`, verify `check-packet.sh` and privacy check, and run all targeted tests in `test-spec.md`. |

## Detailed Change Contract

### `packages/sdk/src/session-proxy.ts`

```ts
runtime.registerActivity("deleteSession", async (
    activityCtx: any,
    input: { sessionId: string; reason?: string; skipOrchestrationCancel?: boolean },
): Promise<void> => {
    activityCtx.traceInfo(
        `[deleteSession] session=${input.sessionId} reason=${input.reason ?? "none"}`
        + `${input.skipOrchestrationCancel ? " skipOrchestrationCancel" : ""}`,
    );
    if (!storeUrl) throw new Error("No storeUrl — cannot create PilotSwarmClient");

    await cmsRetryCritical(
        `deleteSession session=${input.sessionId}`,
        async () => {
            const sdkClient = new PilotSwarmClient(internalClientConfig());
            try {
                await startInternalClient(sdkClient);
                if (input.skipOrchestrationCancel === true) {
                    await sdkClient._deleteSession(input.sessionId, { skipSelfOrchestrationCancel: true });
                } else {
                    await sdkClient.deleteSession(input.sessionId);
                }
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

For `deleteAfterCancel = true`, error extraction handles `Error`, error-like objects, empty messages, and strings:

```ts
const rawDetail = err instanceof Error
    ? err.message
    : typeof err?.message === "string"
        ? err.message
        : String(err ?? "");
const detail = rawDetail.trim() || "Unknown error";
const errorMessage = `Failed to delete session: ${detail}`;
```

When `updateCmsState` fails inside the catch block, log the error with `runtime.ctx.traceInfo` and still return with `runtime.state.orchestrationResult = "failed"`.

## File Ownership

| File | Action | Notes |
|---|---|---|
| `packages/sdk/src/client.ts` | Edit | Add `@internal _deleteSession` with `skipSelfOrchestrationCancel`. |
| `packages/sdk/src/session-proxy.ts` | Edit | Optional `skipOrchestrationCancel` payload and `cmsRetryCritical` retry in `"deleteSession"`. |
| `packages/sdk/src/orchestration/agents.ts` | Edit | Pass `{ skipOrchestrationCancel: true }` on self-delete, defer reply, and fail cleanly on error. |
| `packages/sdk/src/orchestration/index.ts` | Edit | Comment update only for `1.0.88`. |
| `packages/sdk/src/orchestration_1_0_87/*` | Unchanged | Frozen `1.0.87` copy stays byte-identical. |
| `docs/architecture/orchestration/design.md` | Edit | Update §8 delete behavior summary. |
| `docs/formal/session-orchestration/CORRESPONDENCE-latest-1088.md` | Edit | Document issue #193 `1.0.88` delete changes (update `SHA256SUMS`). |
| `packages/sdk/test/local/session-delete-failure.test.js` | Create | New regression suite (13 tests) for issue #193. |
