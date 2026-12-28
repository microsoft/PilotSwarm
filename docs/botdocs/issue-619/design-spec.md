# Issue 619: Hold Prompts Sent While Sign-In Is Needed

- **Status:** Draft (pre-implementation)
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
| `signInRequired` | Optional boolean on `ApiError`, set `true` only when `onUnauthorized` returns `true` for a recoverable sign-in. |
| `requestSent` | Optional boolean on `ApiError`, set `false` before `fetchImpl` runs and `true` once a request leaves the browser. |
| `waitingForSignIn` | In-memory boolean on a `pending` outbox item that holds the item and suppresses all send timers. |
| `attempted` | Persisted boolean on an outbox item: `false` until a request may have reached the server, `true` thereafter. |
| `reconnects` | Existing callback `Set` in `usePortalAuth` that runs once after the same account signs in again. |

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

Third, `usePortalAuth.handleUnauthorized` keeps a `reconnects` set for Entra recovery, yet `fetchResponse` passes no resume callback and returns nothing.
The outbox has no held state and no way to resume once the same person signs in again.

## (e) The fix

### Core rule

`handleUnauthorized` returns `true` only when the host keeps the workspace open for interactive sign-in (Entra), and registers the given resume callback in `reconnects`.
`ApiClient.fetchResponse` marks `error.requestSent` (`false` before `fetch`, `true` after) and sets `error.signInRequired = true` only when `onUnauthorized(resume)` returns `true` for a renewable auth path.
When `dispatchPendingOutbox` catches `error.signInRequired`, it holds the item with `waitingForSignIn: true`, preserves `attempted`, schedules zero timers, and resumes once via `reconnects`.

### Same repro with the fix

| Step | What happens | Observed state |
|---|---|---|
| 1 | Quiet renewal fails during a background call. | Workspace stays open; sign-in bar shows (`needsSignIn: true`). |
| 2 | User types `"check the deploy"` and presses Send. | Composer clears; outbox adds `{ phase: "pending", attempted: false }`. |
| 3 | **Changed:** `fetchResponse` catches `401` before `fetchImpl`, registers resume in `reconnects`, sets `signInRequired: true` and `requestSent: false`. | No HTTP request leaves the browser. |
| 4 | **Changed:** `dispatchPendingOutbox` holds the item with `waitingForSignIn: true` and restores `attempted: false`. | Screen shows `"waiting for sign-in"`; `sessionStorage` stores `attempted: false`. |
| 5 | **Changed:** Six seconds pass while the bar shows. | Zero timers fire; zero send attempts; zero `sessionStorage` writes; prompt stays on screen. |
| 6 | **Changed:** Same user clicks "Sign in again" and completes sign-in. | `reconnects` clears `waitingForSignIn` and dispatches once; prompt sends once and joins chat. |

### Second path: lost answer, then failed renewal, then new prompt

| Step | What happens | Observed state |
|---|---|---|
| 1 | Prompt A is sent; server accepts it, then the HTTP response drops. | Outbox holds A with `phase: "pending", attempted: true`. |
| 2 | A's next try stops at failed renewal (`signInRequired: true, requestSent: false`). | Because A had `attempted: true`, A stays `attempted: true, waitingForSignIn: true`. |
| 3 | While the bar shows, user sends Prompt B. | Controller holds B immediately with `attempted: false, waitingForSignIn: true`; zero send attempts; A and B do not merge. |
| 4 | Same user signs in again. | Resume dispatches A alone first, then B alone; both prompts run once. |

### Third path: phone full-page redirect reload

| Case before redirect | Stored in `sessionStorage` | After redirect reload |
|---|---|---|
| Held prompt never left browser | `phase: "pending", attempted: false` | `restoreSentPrompts` restores `unconfirmed: false` and sends it once automatically. |
| Held prompt had prior lost answer | `phase: "pending", attempted: true` | `restoreSentPrompts` restores `unconfirmed: true` and waits for the user as today. |
| Different user signs in | Under original user's `ownerKey` | `restoreSentPrompts` reads new user's `ownerKey`, finds nothing, and sends nothing. |

### Architecture diagram

<svg viewBox="0 0 760 220" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Sign-in hold and resume flow">
  <rect width="760" height="220" rx="8" fill="#0d1117" stroke="#30363d"/>
  <rect x="20" y="30" width="160" height="60" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="100" y="56" fill="#e6edf3" font-size="13" text-anchor="middle" font-family="monospace">Controller Outbox</text>
  <text x="100" y="74" fill="#ffa657" font-size="11" text-anchor="middle" font-family="monospace">waitingForSignIn</text>
  <rect x="220" y="30" width="180" height="60" rx="6" fill="#161b22" stroke="#79c0ff"/>
  <text x="310" y="56" fill="#e6edf3" font-size="13" text-anchor="middle" font-family="monospace">ApiClient.fetchResponse</text>
  <text x="310" y="74" fill="#79c0ff" font-size="11" text-anchor="middle" font-family="monospace">signInRequired, requestSent</text>
  <rect x="440" y="30" width="150" height="60" rx="6" fill="#161b22" stroke="#56d364"/>
  <text x="515" y="56" fill="#e6edf3" font-size="13" text-anchor="middle" font-family="monospace">usePortalAuth</text>
  <text x="515" y="74" fill="#56d364" font-size="11" text-anchor="middle" font-family="monospace">reconnects Set</text>
  <rect x="625" y="30" width="115" height="60" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="682" y="56" fill="#e6edf3" font-size="13" text-anchor="middle" font-family="monospace">Portal / Server</text>
  <text x="682" y="74" fill="#8b949e" font-size="11" text-anchor="middle" font-family="monospace">no req if !sent</text>
  <line x1="180" y1="50" x2="220" y2="50" stroke="#79c0ff" stroke-width="1.5"/>
  <line x1="400" y1="50" x2="440" y2="50" stroke="#56d364" stroke-width="1.5"/>
  <line x1="590" y1="50" x2="625" y2="50" stroke="#8b949e" stroke-width="1.5" stroke-dasharray="4 3"/>
  <rect x="20" y="130" width="720" height="65" rx="6" fill="#161b22" stroke="#30363d"/>
  <text x="380" y="155" fill="#56d364" font-size="12" text-anchor="middle" font-family="monospace">Same user signs in -&gt; reconnects fires -&gt; clear waitingForSignIn synchronously -&gt; send once</text>
  <text x="380" y="177" fill="#ffa657" font-size="11" text-anchor="middle" font-family="monospace">Wrong account (ACCOUNT_MISMATCH) or signOut -&gt; reconnects skipped or cleared -&gt; zero sends</text>
</svg>

## (f) What the fix does not cover

| Case | Current behavior and example |
|---|---|
| Answer path (`sendAnswer`) | Unchanged. A failed answer to `ask_user` already restores the draft text to the composer. |
| Image attachment uploads | Unchanged. A failed upload before queueing keeps the draft and staged images in the composer. |
| Sign-in flow itself | Unchanged. Issue `#622` handles sign-in flow changes separately. |
| Server-side auth | Unchanged. No server route or token validator changes. |
| 10 ms retry on ordinary network errors | Unchanged (follow-up). When a non-auth network error occurs, `dispatchPendingOutbox` retries every 10 ms (up to ~100 sends/s and ~200 `sessionStorage` writes/s). |

## (g) Rejected alternatives

| Alternative | Reason rejected |
|---|---|
| Parse `error.message` in `controller.js` | Fragile; cannot distinguish pre-request failures from post-request failures; violates Rule 1. |
| Add a new persisted outbox phase (such as `"auth"`) | Changes stored `sessionStorage` shape and breaks existing `"pending"` checks in composer, edit, cancel, and `restoreSentPrompts`. |
| Poll `auth.needsSignIn` or retry on a timer | Burns retries and storage writes while the bar shows; duplicates `usePortalAuth`'s `reconnects` mechanism. |
| Add a second React effect watching `auth.needsSignIn` | Builds a second resume mechanism next to `reconnects`; violates Rule 3. |

## (h) Compatibility and risks

- **Existing callers of `ApiError`:** `error.code` (`"UNAUTHORIZED"`) and `error.status` (`401`) remain identical. `signInRequired` and `requestSent` are additive optional properties.
- **Existing callers of `ApiClientOptions`:** `getAccessToken` and `onUnauthorized` gain optional parameters in `index.d.ts`. Zero-argument callbacks remain valid in TypeScript and JavaScript.
- **Hosts without interactive re-sign-in (CLI host, dev/none auth):** `onUnauthorized` returns `false` or `undefined`. `signInRequired` stays unset, so `401` remains terminal as today.
- **Main view + split pane deduplication:** `linkSessionOutbox` mirrors `setSessionOutboxItems` synchronously between parent and live panels and clears a panel's local copy on `unlink`. The first resume callback to run clears `waitingForSignIn` synchronously, so no second controller dispatches the same session twice.
- **Bundle budget risk:** Eager startup JS on `main` is 1,847,077 bytes (2,923 bytes below the 1,850,000-byte cap). Keep changes compact (~115 lines across existing modules, zero new dependencies).

## (i) Rules relaxed for this change

None.

## What this adds

| Surface | Addition |
|---|---|
| `ApiError` (`packages/sdk/api/src/protocol.js`, `index.d.ts`) | Optional `signInRequired?: boolean` and `requestSent?: boolean` properties and constructor options. |
| `AccessTokenRequest` (`packages/sdk/api/index.d.ts`) | Exported interface `{ forceRefresh?: boolean }` for optional `getAccessToken` argument. |
| `ApiClientOptions` (`packages/sdk/api/index.d.ts`) | Optional `request?: AccessTokenRequest` on `getAccessToken`; optional `resume?: () => void` and `void \| boolean` return on `onUnauthorized`. |
| `ApiClient` & `HttpApiTransport` (`packages/sdk/api`) | Additive `onAuthResumed(handler): () => void` method to subscribe to auth resume callbacks. |
| `PilotSwarmUiController` (`packages/app/ui/core/src/controller.js`) | In-memory `waitingForSignIn` flag on `pending` outbox items and `resumeAuthHeldOutbox()` method. |

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| `renewalError`, `getAccessToken`, `handleUnauthorized`, `reconnects` | `pilotswarm` | `packages/app/web/src/auth/use-portal-auth.js:37-130` | `f46e801aa` |
| `ApiError` class definition | `pilotswarm` | `packages/sdk/api/src/protocol.js:438-452` | `f46e801aa` |
| `requestToken`, `fetchResponse`, `resumeSocket` | `pilotswarm` | `packages/sdk/api/src/api-client.js:77-155` | `f46e801aa` |
| `ApiClientOptions` TypeScript declarations | `pilotswarm` | `packages/sdk/api/index.d.ts:42-76` | `f46e801aa` |
| Main and pane transport wiring | `pilotswarm` | `packages/app/web/src/App.jsx:734-775` | `f46e801aa` |
| Parent-child pane outbox mirror | `pilotswarm` | `packages/app/web/src/moa/session-outbox-link.js:22-65` | `f46e801aa` |
| `keepSentPrompts`, `restoreSentPrompts`, `getPendingOutboxItems` | `pilotswarm` | `packages/app/ui/core/src/controller.js:2171-2247` | `f46e801aa` |
| `dispatchPendingOutbox` 401 rejection and 10 ms retry | `pilotswarm` | `packages/app/ui/core/src/controller.js:2812-2939` | `f46e801aa` |
| `sendPrompt` prompt-edit commit path | `pilotswarm` | `packages/app/ui/core/src/controller.js:12739-12751` | `f46e801aa` |
| Outbox strip header and `phaseLabel` formatting | `pilotswarm` | `packages/app/ui/core/src/selectors.js:4287-4345` | `f46e801aa` |
