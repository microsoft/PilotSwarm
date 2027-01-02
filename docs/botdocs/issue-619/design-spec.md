# Issue 619: Hold Prompts Sent While Sign-In Is Needed

- **Status:** Draft (round 4)
- **Base commit:** `f46e801aa` (`origin/main`)
- **Owner:** `@affandar`

## (a) Summary

A user who sends a prompt while the portal needs a new sign-in loses that prompt.
The portal marks the prompt rejected with a red mark and deletes it six seconds later.
This fix holds the prompt as waiting for sign-in, stops retries while the bar shows, and sends it once after the same user signs in.

## (b) Background

The portal keeps unsent prompts in a local outbox per session and mirrors that outbox between the main chat and every split pane.
When a quiet sign-in renewal fails, the Entra auth hook keeps the workspace open and displays the sign-in bar.

| Term | Meaning |
|---|---|
| `signInRequired` | Optional boolean on `ApiError`, set `true` by the Entra token getter when interactive sign-in can recover the `401`. |
| `requestSent` | Optional boolean on `ApiError`, set `false` before `fetchImpl` runs and `true` once a request leaves the browser. |
| `authHold` | In-memory boolean on a `pending` outbox item that holds the item and suppresses all send timers. |
| `attempted` | Persisted boolean on an outbox item: `false` until a request may have reached the server, `true` thereafter. |
| `reconnects` | Existing callback `Set` in `usePortalAuth` (populated via `handleUnauthorized(resume)`) that runs once after the same user signs in. |

## (c) Repro

A user leaves the portal open over lunch on Entra auth, and quiet token renewal fails.

| Step | What happens | Observed state |
|---|---|---|
| 1 | Quiet renewal fails during a background call. | Workspace stays open; sign-in bar shows (`needsSignIn: true`). |
| 2 | User types `"check the deploy"` and presses Send. | Composer clears; outbox adds `{ phase: "pending", attempted: false }`. |
| 3 | `getAccessToken` sees `needsSignIn: true` and throws `ApiError` (`401 UNAUTHORIZED`). | No HTTP request leaves the browser; `dispatchPendingOutbox` catches `401`. |
| 4 | `dispatchPendingOutbox` treats every `401` as a server refusal. | Item changes to `phase: "rejected"` with a red `x` mark. |
| 5 | Six seconds pass. | The 6-second timer deletes the item from the outbox and `sessionStorage`. |
| 6 | User clicks "Sign in again" and completes Entra sign-in. | Nothing is sent; the prompt is permanently lost. |

## (d) Why it happens

Three pieces lose the distinction between a recoverable local sign-in pause and a real server refusal.

First, `usePortalAuth` throws a plain `401 UNAUTHORIZED` `ApiError` when `needsSignIn` is set or renewal yields no token.
`ApiClient.fetchResponse` also throws a `401` after sending a request whose server response was `401` and whose forced renewal failed.
Neither error says whether sign-in can recover or whether a request left the browser.

Second, `PilotSwarmUiController.dispatchPendingOutbox` marks every `401` as `authRefused`, sets `phase: "rejected"`, and deletes the item after 6,000 ms.
Before calling `transport.sendMessage`, it sets `attempted: true` and never restores `attempted: false` when no request left the browser.
For non-auth errors, `.finally()` always calls `scheduleOutboxDispatch` after 10 ms while any pending item remains.

Third, `usePortalAuth.handleUnauthorized` already collects resume callbacks in `reconnects`, yet the outbox never registers there.
After a phone redirect reload onto another chat, only the active session restores kept prompts, stranding held work in other sessions.

## (e) The fix

### Core rule

For Entra, `usePortalAuth.getAccessToken` throws `ApiError` with `signInRequired: true`; `ApiClient.requestToken` preserves it and `fetchResponse` sets `requestSent` (`false` before `fetch`, `true` after).
When `dispatchPendingOutbox` catches `error.signInRequired`, it marks pending items `authHold: true` and restores `attempted: false` if never sent.
It schedules zero timers and registers one resume callback via `onUnauthorized(resume)` in `usePortalAuth`'s `reconnects` set.
Linked panes share `parent.outboxFlushPromises` to prevent duplicate concurrent dispatches, and `start()` restores kept prompts across every stored session of the signed-in owner.

### Same repro with the fix

| Step | What happens | Observed state |
|---|---|---|
| 1 | Quiet renewal fails during a background call. | Workspace stays open; sign-in bar shows (`needsSignIn: true`). |
| 2 | User types `"check the deploy"` and presses Send. | Composer clears; outbox adds `{ phase: "pending", attempted: false }`. |
| 3 | **Changed:** `getAccessToken` throws `signInRequired: true`; `fetchResponse` sets `requestSent: false`. | No HTTP request leaves the browser. |
| 4 | **Changed:** `dispatchPendingOutbox` sets `authHold: true`, restores `attempted: false`, and registers resume via `onUnauthorized`. | Screen shows `"waiting for sign-in"`; `sessionStorage` keeps `attempted: false`. |
| 5 | **Changed:** Six seconds pass while the bar shows. | Zero timers fire; zero send attempts; zero `sessionStorage` writes; prompt stays on screen. |
| 6 | **Changed:** Same user clicks "Sign in again" and completes sign-in. | `reconnects` clears `authHold` and dispatches once; prompt sends once and joins chat. |

### Second path: lost answer, then failed renewal, then new prompt

| Step | What happens | Observed state |
|---|---|---|
| 1 | Prompt A is sent; server accepts its IDs, then the HTTP response drops. | Outbox holds A with `phase: "pending", attempted: true`. |
| 2 | A's next try stops at failed renewal (`signInRequired: true, requestSent: false`). | Because A had `attempted: true`, A stays `attempted: true, authHold: true` and is read-only if selected. |
| 3 | While the bar shows, user sends Prompt B. | Controller holds B immediately with `attempted: false, authHold: true`; zero send attempts; A and B never merge. |
| 4 | Same user signs in again. | Resume retries A alone with its original IDs (deduplicated by server), then sends B with new IDs; both run once. |

### Third path: phone full-page redirect reload (including another landing session)

| Case before redirect | Stored in `sessionStorage` | After redirect reload (even onto another chat) |
|---|---|---|
| Held prompt on session B never left browser | `phase: "pending", attempted: false` | `start()` calls `restoreSentPrompts()` (`unsentOnly: true`); B restores `unconfirmed: false` and sends once automatically. |
| Held prompt on session B had prior lost answer | `phase: "pending", attempted: true` | Stays untouched in `sessionStorage` until B opens (zero eager receipt reads); opening B restores `unconfirmed: true`. |
| Different user signs in | Under original user's `ownerKey` | `listSessions(newOwner)` returns `[]`; nothing is restored or sent. |

### Architecture diagram

<svg viewBox="0 0 760 220" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Single-registry sign-in hold and resume flow">
  <rect width="760" height="220" rx="8" fill="#0d1117" stroke="#30363d"/>
  <rect x="20" y="30" width="185" height="60" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="112" y="55" fill="#e6edf3" font-size="12" text-anchor="middle" font-family="monospace">Main + Pane Controllers</text>
  <text x="112" y="74" fill="#ffa657" font-size="11" text-anchor="middle" font-family="monospace">authHold + shared flush Map</text>
  <rect x="245" y="30" width="190" height="60" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="340" y="55" fill="#e6edf3" font-size="12" text-anchor="middle" font-family="monospace">ApiClient.fetchResponse</text>
  <text x="340" y="74" fill="#79c0ff" font-size="11" text-anchor="middle" font-family="monospace">signInRequired, requestSent</text>
  <rect x="475" y="30" width="265" height="60" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="607" y="55" fill="#e6edf3" font-size="12" text-anchor="middle" font-family="monospace">usePortalAuth (one reconnects Set)</text>
  <text x="607" y="74" fill="#56d364" font-size="11" text-anchor="middle" font-family="monospace">handleUnauthorized(resume)</text>
  <line x1="205" y1="58" x2="245" y2="58" stroke="#79c0ff" stroke-width="1.5"/>
  <line x1="435" y1="58" x2="475" y2="58" stroke="#56d364" stroke-width="1.5"/>
  <rect x="20" y="128" width="720" height="68" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="380" y="154" fill="#56d364" font-size="12" text-anchor="middle" font-family="monospace">Same user signs in -&gt; reconnects fires -&gt; clear authHold -&gt; serialized send once</text>
  <text x="380" y="177" fill="#ffa657" font-size="11" text-anchor="middle" font-family="monospace">Wrong account (ACCOUNT_MISMATCH) or signOut -&gt; reconnects skipped or cleared -&gt; zero sends</text>
</svg>

## (f) What the fix does not cover

| Case | Current behavior and example |
|---|---|
| Answer path (`sendAnswer`) | Unchanged. A failed answer to `ask_user` already restores the draft text to the composer. |
| Image attachment uploads | Unchanged. A failed upload before queueing keeps the draft and staged images in the composer. |
| Sign-in flow itself | Unchanged. Issue `#622` handles sign-in flow changes separately. |
| Server-side auth | Unchanged. No server route or token validator changes. |
| Server `401` after a good renewal | Unchanged. If forced renewal returns a fresh token and the server still answers `401`, the bar shows and the prompt is refused as today. |
| 10 ms retry on ordinary network errors | Unchanged (follow-up). When a non-auth network error occurs, `dispatchPendingOutbox` retries every 10 ms (up to ~100 sends/s and ~200 `sessionStorage` writes/s). |

## (g) Rejected alternatives

| Alternative | Reason rejected |
|---|---|
| Parse `error.message` in `controller.js` | Fragile; cannot distinguish pre-request failures from post-request failures; violates Rule 1. |
| Keep a second resume `Set` on `ApiClient` | Duplicates `usePortalAuth`'s `reconnects` set and adds unnecessary SDK API surface and bundle bytes. |
| Change `onUnauthorized` return type to `void \| boolean` | Breaks TypeScript assignability for existing zero-arg callbacks returning `number` or `Promise<void>`. |
| Add a new persisted outbox phase (such as `"auth"`) | Changes stored `sessionStorage` shape and breaks existing `"pending"` checks in composer, edit, cancel, and `restoreSentPrompts`. |

## (h) Compatibility and risks

| Area | Compatibility and mitigation |
|---|---|
| `ApiError` callers | `error.code` (`"UNAUTHORIZED"`) and `error.status` (`401`) stay identical. `signInRequired` and `requestSent` are optional. |
| `ApiClientOptions` callers | `getAccessToken` and `onUnauthorized` gain optional parameters while keeping `=> void` return compatibility (`number`, `Promise<void>`). |
| Non-interactive hosts | CLI host and dev/none auth leave `signInRequired` unset, so `401` stays terminal. |
| Main + pane dispatch | `linkSessionOutbox` scopes `child.outboxFlushPromises` to `sessionId` on `parent` so closing pane B never waits for chat A. `unlink` clears `child`'s mirror and hands held or runnable work to `parent`. |
| Text-only live receipts | `acknowledgeOutboxPrompt` excludes `phase === "pending" && attempted !== true`, protecting unsent rows while held and during resume. |
| Attempted and mirrored edits | Selecting an attempted row makes the composer read-only. `setSessionOutboxItems` exits `promptEdit` if another view claims or removes a mirrored editable row. |
| Deleted chats on send | `dispatchPendingOutbox` uses `isSessionGoneError` (`403`/`404`/`FORBIDDEN`/`NOT_FOUND`) plus `401`, making `404` terminal for every send to a deleted chat. |
| Unopened chats on restore | Zero-arg `restoreSentPrompts()` uses `{ unsentOnly: true }` and skips `scheduleOutboxRecheck`, causing zero eager `getSessionEventsBefore` reads. |
| Bundle budget | Eager startup JS measured `1,847,077` bytes on `f46e801aa` and `1,849,322` bytes on head (`+2,245` bytes; `678` bytes below `1,850,000`). |

## (i) Rules relaxed for this change

None.

## What this adds

| Surface | Addition |
|---|---|
| `ApiError` (`packages/sdk/api/src/protocol.js`, `index.d.ts`) | Optional `signInRequired?: boolean` and `requestSent?: boolean` properties and constructor options. |
| `AccessTokenRequest` (`packages/sdk/api/index.d.ts`) | Exported interface `{ forceRefresh?: boolean }` for optional `getAccessToken` argument. |
| `ApiClientOptions` (`packages/sdk/api/index.d.ts`) | Optional `request?: AccessTokenRequest` on `getAccessToken` and optional `resume?: () => void` on `onUnauthorized` (retaining `=> void`). |
| `createSentPromptStore` (`packages/app/web/src/lib/sent-prompt-store.js`) | `listSessions(owner)` method returning stored session IDs for that owner. |
| `PilotSwarmUiController` (`packages/app/ui/core/src/controller.js`) | Outbox flag `authHold`, fields `_authHold` and `_resumeAuth`, helper `_onAuthResume()`, and `promptEdit.readOnly`. Adds `{ unsentOnly }` on `restoreSentPrompts()` with zero eager receipt reads. Uses `isSessionGoneError` in `dispatchPendingOutbox`, making `404` terminal for every send to a deleted chat. |
| Composer selector (`packages/app/ui/react/src/web-app.js`) | `editReadOnly` boolean derived from `promptEdit.readOnly` to make attempted rows read-only in the textarea. |
| Outbox overlay (`packages/app/ui/core/src/selectors.js`) | `"waiting for sign-in"` display label in the strip header and item `phaseLabel`. |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `renewalError`, `getAccessToken`, `handleUnauthorized`, `reconnects` | `pilotswarm` | `packages/app/web/src/auth/use-portal-auth.js:37-130` | `f46e801aa` |
| `ApiError` class definition | `pilotswarm` | `packages/sdk/api/src/protocol.js:438-452` | `f46e801aa` |
| `requestToken`, `fetchResponse` | `pilotswarm` | `packages/sdk/api/src/api-client.js:97-155` | `f46e801aa` |
| `ApiClientOptions` TypeScript declarations | `pilotswarm` | `packages/sdk/api/index.d.ts:42-76` | `f46e801aa` |
| Sent prompt sessionStorage helper | `pilotswarm` | `packages/app/web/src/lib/sent-prompt-store.js:12-40` | `f46e801aa` |
| Parent-child pane outbox mirror | `pilotswarm` | `packages/app/web/src/moa/session-outbox-link.js:22-65` | `f46e801aa` |
| `restoreSentPrompts`, `getPendingOutboxItems`, `enterPendingPromptEdit` | `pilotswarm` | `packages/app/ui/core/src/controller.js:2191-2275` | `f46e801aa` |
| `acknowledgeOutboxPrompt`, `dispatchPendingOutbox`, `start`, `stop` | `pilotswarm` | `packages/app/ui/core/src/controller.js:2645-3300` | `f46e801aa` |
| `sendPrompt` and `setPrompt` edit paths | `pilotswarm` | `packages/app/ui/core/src/controller.js:12739-12880` | `f46e801aa` |
| Outbox strip header and `phaseLabel` formatting | `pilotswarm` | `packages/app/ui/core/src/selectors.js:4287-4345` | `f46e801aa` |
| Composer `selectedReadOnly` textarea binding | `pilotswarm` | `packages/app/ui/react/src/web-app.js:11894-11936` | `f46e801aa` |
