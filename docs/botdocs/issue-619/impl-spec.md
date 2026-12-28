# Issue 619: Implementation Specification

- **Base commit:** `f46e801aa` (`origin/main`)
- **Estimated product diff:** ~115 lines across 9 files

## Overview

This plan adds one typed sign-in signal on `ApiError`, one held flag on `pending` outbox items, and one resume path through `usePortalAuth`'s `reconnects` set.
Every step preserves existing `ApiError.code`, `ApiError.status`, `sessionStorage` schema, and zero-argument callback compatibility.

## Ordered Implementation Steps

| Step | File | Change |
|---|---|---|
| 1 | `packages/sdk/api/src/protocol.js` | Accept optional `signInRequired` and `requestSent` in `ApiError` constructor and copy them when set. |
| 2 | `packages/sdk/api/index.d.ts` | Add `signInRequired` and `requestSent` to `ApiError`, add `AccessTokenRequest`, add optional arguments to `getAccessToken` and `onUnauthorized`, and add `onAuthResumed` on `ApiClient` and `HttpApiTransport`. |
| 3 | `packages/sdk/api/src/api-client.js` | Add `authResumes` set and `onAuthResumed` method; invoke `_flushAuthResumes` from `resumeSocket`; in `fetchResponse`, track `sent`, pass `this.resumeSocket` to `this.onUnauthorized`, set `error.requestSent = sent`, and set `error.signInRequired = true` when `onUnauthorized` returns `true` for a renewable auth path. |
| 4 | `packages/sdk/api/src/http-api-transport.js` | Forward `onAuthResumed(handler)` to `this.api.onAuthResumed(handler)`. |
| 5 | `packages/app/web/src/auth/use-portal-auth.js` | Return `true` from `handleUnauthorized` when `initial.provider === "entra"` and the workspace stays open; return `false` otherwise. |
| 6 | `packages/app/web/src/App.jsx` | In `PortalWorkspace`, wrap `auth.handleUnauthorized` so any recoverable `401` on main or pane transports also registers the stable main-controller `resumeAuthHeldOutbox` callback in `reconnects`. |
| 7 | `packages/app/web/src/moa/session-outbox-link.js` | Clear the panel controller's local mirrored outbox items for `sessionId` inside `unlink()` so a suspended panel cannot duplicate a resumed send. |
| 8 | `packages/app/ui/core/src/controller.js` | Hold pending items on `error.signInRequired`, preserve `attempted`, skip timers while held, allow edit and cancel while held, and resume once in `resumeAuthHeldOutbox`. |
| 9 | `packages/app/ui/core/src/selectors.js` | Render `"waiting for sign-in"` in the outbox strip header and `phaseLabel` when `item.waitingForSignIn` is `true`. |

## Detailed File Changes

### Step 1–2: `ApiError` and Declarations

In `packages/sdk/api/src/protocol.js`, extend `ApiError` constructor options:

```js
constructor(message, {
    code = "INTERNAL_ERROR", status = 500, candidates = undefined,
    etag = undefined, size = undefined, details = undefined,
    signInRequired = undefined, requestSent = undefined,
} = {}) {
    ...
    if (signInRequired === true) this.signInRequired = true;
    if (typeof requestSent === "boolean") this.requestSent = requestSent;
}
```

In `packages/sdk/api/index.d.ts`, update `ApiClientOptions`:

```ts
export interface AccessTokenRequest {
    forceRefresh?: boolean;
}

export interface ApiClientOptions {
    apiUrl: string;
    getAccessToken?: (request?: AccessTokenRequest) => Promise<string | null>;
    onUnauthorized?: (resume?: () => void) => void | boolean;
    onForbidden?: (message: string) => void;
    fetchImpl?: typeof fetch;
    WebSocketImpl?: unknown;
}
```

### Step 3–4: `ApiClient` and `HttpApiTransport`

In `packages/sdk/api/src/api-client.js`:

1. Initialize `this.authResumes = new Set()`.
2. Update `this.resumeSocket` to call `this.scheduleReconnect()` and `this._flushAuthResumes()`.
3. Add `onAuthResumed(handler)` returning an unsubscribe closure; clear `this.authResumes` in `stop()`.
4. In `fetchResponse(path, options)`:
   - Set `let sent = false;` before the `[false, true]` retry loop.
   - In the `authHeaders` `catch` block, if `!signal?.aborted && error.status === 401`, set `error.requestSent = sent` and set `error.signInRequired = true` if `this.onUnauthorized(this.resumeSocket) === true`.
   - Set `sent = true` immediately before calling `this.fetchImpl`.
   - Compute `const renewable = Boolean(headers.authorization?.startsWith("Bearer ") && canRenew(headers.authorization.slice("Bearer ".length)));`.
   - On a terminal HTTP `401`, create `error = await readErrorEnvelope(response)`, set `error.requestSent = true`, and set `error.signInRequired = true` only when `this.onUnauthorized(this.resumeSocket) === true && renewable`.

In `packages/sdk/api/src/http-api-transport.js`, add:

```js
onAuthResumed(handler) {
    return this.api.onAuthResumed(handler);
}
```

### Step 5–7: Portal Auth, `App.jsx`, and Pane Mirror

In `packages/app/web/src/auth/use-portal-auth.js`, return `false` for `!attached() || current.forbidden` and `initial.provider !== "entra"`, and return `true` after adding `resume` to `reconnects`.

In `packages/app/web/src/App.jsx` (`PortalWorkspace`):

```js
const controllerRef = React.useRef(null);
const resumeOutbox = React.useCallback(() => controllerRef.current?.resumeAuthHeldOutbox(), []);
const handleUnauthorized = React.useCallback((resume) => {
    if (auth.handleUnauthorized(resume) !== true) return false;
    auth.handleUnauthorized(resumeOutbox);
    return true;
}, [auth.handleUnauthorized, resumeOutbox]);
```

Pass `onUnauthorized: handleUnauthorized` to both `transport` and `createPanelTransport`, and assign `controllerRef.current = controller`.

In `packages/app/web/src/moa/session-outbox-link.js`, inside the `unlink` cleanup function, call `setChildItems(sessionId, [])` after unsubscribing.

### Step 8–9: Outbox Hold, Resume, Edit, Cancel, and Strip Label

In `packages/app/ui/core/src/controller.js`:

1. Initialize `this._authHold = false` and `this._authResumeUnsub = null` in the constructor.
2. In `getPendingOutboxItems(sessionId)`, require `!item.waitingForSignIn`.
3. In `getEditableOutboxItems(sessionId)`, read `getSessionOutbox(sessionId)` and require `item?.phase === "pending" && !item.unconfirmed && item?.attempted !== true`.
4. In `queuePromptInOutbox`, if `this._authHold` is `true`, set `item.waitingForSignIn = true`.
5. In `cancelOutboxItem`, skip `transport.cancelPendingMessage` for a `pending` item when `item.waitingForSignIn && item.attempted !== true`.
6. In `sendPrompt` under `if (promptEdit)`, exit edit mode with `restoreDraft: true` and return when `selectedOutboxItem?.waitingForSignIn` is `true`.
7. In `dispatchPendingOutbox`, record `const prevAttempted = Boolean(attemptedItem)` before creating `mergedItem`.
8. In `dispatchPendingOutbox`'s `catch`, if `error?.signInRequired`, call `this._holdOutboxForSignIn(sessionId, mergedItem.id, prevAttempted || error.requestSent !== false)`, set status `"Waiting for sign-in"`, and rethrow.
9. Implement `_holdOutboxForSignIn(sessionId, mergedId, attempted)` and `resumeAuthHeldOutbox()`.
10. In `stop()`, clear `this._outboxDispatchTimers`, unsubscribe `this._authResumeUnsub`, and reset `this._authHold = false`.

In `packages/app/ui/core/src/selectors.js` (`selectOutboxOverlayBlocks`):

1. Separate `heldCount` (`phase === "pending" && item.waitingForSignIn`) from `pendingCount` (`phase === "pending" && !item.waitingForSignIn`).
2. Append `${heldCount} waiting for sign-in` to `parts` when `heldCount > 0`.
3. Set `phaseLabel` to `"waiting for sign-in"` when `item.waitingForSignIn` is `true`.

## File Ownership

| File | Responsibility |
|---|---|
| `packages/sdk/api/src/protocol.js:438-452` | Typed `signInRequired` and `requestSent` fields on `ApiError`. |
| `packages/sdk/api/index.d.ts:42-135` | Public TypeScript declarations for `ApiError`, `ApiClientOptions`, `ApiClient`, and `HttpApiTransport`. |
| `packages/sdk/api/src/api-client.js:60-160` | Auth resume registry and `fetchResponse` error tagging. |
| `packages/sdk/api/src/http-api-transport.js:60-90` | Forwarding `onAuthResumed` to `ApiClient`. |
| `packages/app/web/src/auth/use-portal-auth.js:84-93` | Recoverable boolean return from `handleUnauthorized`. |
| `packages/app/web/src/App.jsx:734-775` | Shared `handleUnauthorized` registration for main and pane transports. |
| `packages/app/web/src/moa/session-outbox-link.js:55-65` | Clearing mirrored outbox items on panel unlink. |
| `packages/app/ui/core/src/controller.js:1980-3300` | Outbox hold, edit/cancel support, and one-shot resume. |
| `packages/app/ui/core/src/selectors.js:4287-4345` | `"waiting for sign-in"` strip header and item label. |
