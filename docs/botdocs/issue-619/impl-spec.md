# Issue 619: Implementation Specification

- **Base commit:** `f46e801aa` (`origin/main`)
- **Product diff:** `+106 / -19` lines across 9 files (zero second resume registry)

## Overview

This plan adds one typed sign-in signal on `ApiError` and one `authHold` flag on `pending` outbox items.
Resume goes through `usePortalAuth`'s existing `reconnects` set.
Every step preserves existing `ApiError.code`, `ApiError.status`, `sessionStorage` schema, and `() => void` callback assignability.

## Ordered Implementation Steps

| Step | File | Change |
|---|---|---|
| 1 | `packages/sdk/api/src/protocol.js` | Accept optional `signInRequired` and `requestSent` in `ApiError` constructor and assign them when provided. |
| 2 | `packages/sdk/api/index.d.ts` | Add `signInRequired` and `requestSent` to `ApiError`, export `AccessTokenRequest`, and add optional arguments to `getAccessToken` and `onUnauthorized` (keeping `=> void`). |
| 3 | `packages/sdk/api/src/api-client.js` | Preserve `error.signInRequired` in `requestToken`; track `sent` in `fetchResponse` and assign `error.requestSent` on pre-request and post-request `401` errors. |
| 4 | `packages/app/web/src/auth/use-portal-auth.js` | Set `signInRequired: true` on `renewalError` inside `workspaceActions.getAccessToken` only when `initial.provider === "entra"`. |
| 5 | `packages/app/web/src/lib/sent-prompt-store.js` | Add `listSessions(owner)` returning unique stored session IDs for `owner`. |
| 6 | `packages/app/web/src/moa/session-outbox-link.js` | Share `parent.outboxFlushPromises` with `child` while linked; on `unlink`, restore `child`'s map, clear `child`'s mirrored items, and call `parent._onAuthResume?.()` if `parent` holds an `authHold` item. |
| 7 | `packages/app/ui/core/src/controller.js` | Hold pending items with `authHold: true` on `error.signInRequired` and register resume via `onUnauthorized`. Guard text-only receipts, restore all owner sessions in `start()`, and mark attempted rows `readOnly`. |
| 8 | `packages/app/ui/core/src/selectors.js` | Render `"waiting for sign-in"` in the outbox strip header and `phaseLabel` when `item.authHold` is `true`. |
| 9 | `packages/app/ui/react/src/web-app.js` | Forward `promptEdit.readOnly` into composer `selectedReadOnly` so attempted held items cannot silently swallow replacement text. |

## Detailed File Changes

### Step 1–3: `ApiError`, Declarations, and `ApiClient`

In `packages/sdk/api/src/protocol.js`, copy `signInRequired` (when `true`) and `requestSent` (when boolean) onto `ApiError`.

In `packages/sdk/api/index.d.ts`:

```ts
export interface AccessTokenRequest {
    forceRefresh?: boolean;
}

export interface ApiClientOptions {
    apiUrl: string;
    getAccessToken?: (request?: AccessTokenRequest) => Promise<string | null>;
    onUnauthorized?: (resume?: () => void) => void;
    onForbidden?: (message: string) => void;
    fetchImpl?: typeof fetch;
    WebSocketImpl?: unknown;
}
```

In `packages/sdk/api/src/api-client.js`:

1. In `requestToken`'s `catch`, pass `...(unauthorized && error?.signInRequired ? { signInRequired: true } : {})` to `ApiError`.
2. In `fetchResponse`, set `let sent = false;` before the `[false, true]` loop, assign `error.requestSent = sent` on `authHeaders` `401`, set `sent = true` before `this.fetchImpl`, and assign `error.requestSent = true` on terminal HTTP `401`.

### Step 4–6: Portal Auth, Sent Prompt Store, and Pane Link

1. In `packages/app/web/src/auth/use-portal-auth.js`, pass `initial.provider === "entra"` into `renewalError(signInRequired)` inside `workspaceActions.getAccessToken`. Leave `handleUnauthorized(resume)` unchanged so `reconnects` stays the single resume registry.
2. In `packages/app/web/src/lib/sent-prompt-store.js`, add `listSessions(owner)` scanning keys under `${keyOf(owner)}:` and decoding unique session IDs.
3. In `packages/app/web/src/moa/session-outbox-link.js`, alias `child.outboxFlushPromises = parent.outboxFlushPromises` (migrating any in-flight `sessionId` promise first). On `unlink()`, restore `child`'s map, clear `child`'s local mirror (`setChildItems(sessionId, [])`), and call `parent._onAuthResume?.()` if `parent` holds an `authHold` item.

### Step 7–9: Controller Outbox, Selectors, and Read-Only Composer

In `packages/app/ui/core/src/controller.js`:

1. In `restoreSentPrompts(sessionId)`, when `sessionId` is omitted, iterate `kept.listSessions?.(this._sentPromptOwner())` and call `this.restoreSentPrompts(id)`; invoke `this.restoreSentPrompts()` at the end of `start()`.
2. Exclude `item.authHold` in `getPendingOutboxItems(sessionId)`; include `item.authHold` when `attempted !== true` in `getEditableOutboxItems(sessionId)`.
3. Set `readOnly: item.attempted === true` in `enterPendingPromptEdit` and return early from `setPrompt` when `currentUi.promptEdit?.readOnly` is `true`.
4. In `cancelOutboxItem`, skip `cancelPendingMessage` for a `pending` item when `item.authHold && item.attempted !== true`.
5. In `queuePromptInOutbox`, set `item.authHold = true` when `this._authHold` is `true`.
6. In `acknowledgeOutboxPrompt`, exclude `item.authHold && item.attempted !== true` from text-only fallback matching.
7. In `dispatchPendingOutbox`, record `prevAttempted = Boolean(attemptedItem)`. On `error?.signInRequired`, set `this._authHold = true`, call `this._onAuthResume()`, update pending items to `authHold: true` (preserving `attempted: prevAttempted || error.requestSent !== false` on `mergedItem`), set status `"Waiting for sign-in"`, and rethrow.
8. Add `_onAuthResume()` registering `this._resumeAuth` directly via `(this.transport?.api?.onUnauthorized || this.transport?.onUnauthorized)?.(this._resumeAuth)`.
9. In `sendPrompt` under `if (promptEdit)`, exit edit mode with `restoreDraft: true` when `selectedOutboxItem?.authHold` is `true`.
10. In `stop()`, clear `this._outboxDispatchTimers` and reset `this._authHold = false`.

In `packages/app/ui/core/src/selectors.js`, count `heldCount` (`phase === "pending" && item.authHold`), show `${heldCount} waiting for sign-in` in the strip header, and set `phaseLabel` to `"waiting for sign-in"`.

In `packages/app/ui/react/src/web-app.js`, expose `editReadOnly` from `promptEdit.readOnly` and include it in `selectedReadOnly`.

## File Ownership

| File | Responsibility |
|---|---|
| `packages/sdk/api/src/protocol.js:438-454` | Typed `signInRequired` and `requestSent` fields on `ApiError`. |
| `packages/sdk/api/index.d.ts:42-88` | TypeScript declarations for `ApiError`, `AccessTokenRequest`, and `ApiClientOptions`. |
| `packages/sdk/api/src/api-client.js:97-160` | Preserving `signInRequired` and tagging `requestSent` on `401` errors. |
| `packages/app/web/src/auth/use-portal-auth.js:37-85` | Marking Entra renewal failures `signInRequired: true` while keeping `reconnects` as the sole registry. |
| `packages/app/web/src/lib/sent-prompt-store.js:18-32` | Listing stored session IDs per owner for cross-session reload restore. |
| `packages/app/web/src/moa/session-outbox-link.js:22-72` | Shared `outboxFlushPromises` guard and unlink handoff between main and pane controllers. |
| `packages/app/ui/core/src/controller.js:2191-12885` | Outbox hold, single-registry resume, text-fallback guard, cross-session restore, and read-only attempted edit. |
| `packages/app/ui/core/src/selectors.js:4287-4345` | `"waiting for sign-in"` strip header and item `phaseLabel`. |
| `packages/app/ui/react/src/web-app.js:11894-11936` | Read-only composer enforcement for selected attempted outbox rows. |
