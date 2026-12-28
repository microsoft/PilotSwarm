# Issue 622 Implementation Spec

- Status: Implemented
- Base commit: `f46e801aaf69ff25c645025d343e56998a118d86` (`origin/main`)
- Product code cap: 160 lines

## Overview

The implementation touches two product files so almost all logic stays in the lazy-loaded Entra chunk.
Neighbour PR `#634` edits `renewalError` and `getAccessToken` in `use-portal-auth.js`, so those lines stay untouched.

| File | Role | Change |
|---|---|---|
| `packages/app/web/src/auth/use-portal-auth.js` | Admission hook (eager bundle) | Always call `provider.notifySignIn?.(Boolean(result.interactive))` after server admission. |
| `packages/app/web/src/auth/providers/entra.js` | Entra provider (lazy chunk) | Add Safari detection, remembered account storage, loop-guard mark, deep-link stash, automatic redirect, `retryRefresh`, and multi-account sign-out cleanup. |

## Step-by-Step Changes

| Step | Target | Change |
|---|---|---|
| 1 | `use-portal-auth.js` | Call `provider.notifySignIn?.(Boolean(result.interactive))` after server admission. |
| 2 | `entra.js` helpers | Add `usesAutoRedirect`, `hasAddressError`, `getStorage`, `readKey`, `writeKey`, and `removeKey`. |
| 3 | `entra.js` keys | Add `clientId`-scoped `lastAccountKey` and `redirectMarkKey` helpers. |
| 4 | `entra.js` `renew` | Keep `30_000` ms `deadline`, append `retryRefresh` on `login_required` after network error, race `retryRefresh` against `29_950` ms `retryDeadline`, and track `definiteNoSignIn`. |
| 5 | `entra.js` `initialize` | Consume returning marks in `finally`, stop empty/error returns before renewal, keep desktop account selection, verify deep-link stash, and auto-redirect when `account || remembered`. |
| 6 | `entra.js` `notifySignIn` / `signOut` | Persist username on admission; on Sign out delete it first and clear other cached MSAL accounts. |

### Step 1: Notify provider on every server-admitted sign-in

In `packages/app/web/src/auth/use-portal-auth.js`:

1. Replace `if (result.interactive) provider.notifySignIn?.();` with `provider.notifySignIn?.(Boolean(result.interactive));`.
2. Leave `renewalError`, `getAccessToken`, `signIn`, `signOut`, and all error handlers untouched.

### Step 2: Add browser, URL error, and storage helpers in `entra.js`

In `packages/app/web/src/auth/providers/entra.js`:

1. Import `DEEP_LINK_SESSION_STORAGE_KEY` and `readDeepLinkTargetFromUrl` from `../../lib/deep-link.js`.
2. Add `timeoutErrors` set containing `BrowserAuthErrorCodes.monitorWindowTimeout` and `BrowserAuthErrorCodes.timedOut`.
3. Add `usesAutoRedirect()` matching `isMobileBrowser()` or Safari (excluding `Chrome`, `Chromium`, `CriOS`, `Edg`, `OPR`, `Firefox`, `FxiOS`, and `Android`).
4. Add `hasAddressError()` checking `window.location?.search` and `window.location?.hash` for a non-empty `error` parameter via `URLSearchParams`.
5. Add `getStorage(kind)`, `readKey(kind, key)`, `writeKey(kind, key, value)`, and `removeKey(kind, key)` with `try/catch` guards.
6. Make `writeKey()` verify `store.getItem(key) === value` after `setItem` and return `false` on any error or mismatch.

### Step 3: Add per-clientId key helpers in `createEntraBrowserAuthProvider`

Inside `createEntraBrowserAuthProvider()`:

1. Track `clientId` from `authConfig?.client?.clientId || ""`.
2. Define `lastAccountKey` (`pilotswarm.portal.lastAccount:${clientId}`) for `localStorage`.
3. Define `redirectMarkKey` (`pilotswarm.portal.autoRedirect:${clientId}`) for `sessionStorage`.

### Step 4: Retry refresh token once after a network failure in `renew()`

Inside `renew(flight, candidate)`:

1. Keep `deadline` at `30_000` ms for `silent`, `forceRefresh`, and `ssoSilent`.
2. Add `retryDeadline` at `29_950` ms (measured from the same start, cancelled with `flight.cancel`, cleared in `finally`, with `.catch(() => {})` attached) used only when `step === "retryRefresh"`.
3. Track `hadNetworkFailure` and `definiteNoSignIn` across the renewal loop.
4. When `step === "ssoSilent"` catches `InteractionRequiredAuthError` with `errorCode === "login_required"`, and `hadNetworkFailure && candidate`, append `"retryRefresh"` to `steps`.
5. If `error === timeout` during `"retryRefresh"`, set `flight.definiteNoSignIn = false` and return `null` so an open workspace receives `401` and shows the bar while page load does not redirect.
6. On every non-timeout error, set `definiteNoSignIn = isInteraction`; before returning `null`, store `flight.definiteNoSignIn = definiteNoSignIn`.

### Step 5: Automatic redirect on page load in `initialize()`

Inside `initialize(authConfig, onSignIn)`:

1. Capture `clientId`, `hadRedirectMark`, and `hadAddressError` before calling `msal.handleRedirectPromise()`.
2. Run `await msal.handleRedirectPromise()` inside `try/finally`: in `finally`, remove the redirect mark whenever `hadRedirectMark && current === generation`.
3. If `!redirectResult && (hadRedirectMark || hadAddressError)`, return `{ account: null, accessToken: null, interactive: false }` before calling `acquireToken`.
4. Read `remembered` only when `usesAutoRedirect()` is `true`; select `redirectResult?.account || matched || accounts[0] || null` so desktop Chrome and Edge keep exact `origin/main` selection.
5. When `!accessToken`, run `acquireToken(account)` and capture its `flight` object.
6. Redirect automatically only when all conditions hold:
   - `!accessToken && !redirectResult`
   - `!hadRedirectMark && !hadAddressError`
   - `flight?.definiteNoSignIn`
   - `topLevel && window.navigator?.onLine !== false`
   - `autoRedirect && Boolean(account || remembered)`
   - `writeKey("sessionStorage", redirectMarkKey(), "1")` returns `true`
7. If `readDeepLinkTargetFromUrl()` returns a target, write it with `writeKey("sessionStorage", DEEP_LINK_SESSION_STORAGE_KEY, JSON.stringify(target))`; if that write returns `false`, remove the redirect mark and return without redirecting.
8. Compute `loginHint = remembered || account?.username`, call `await msal.loginRedirect({ scopes, ...(loginHint ? { loginHint } : {}) })`, and return `{ account: null, accessToken: null, redirected: true }`.

### Step 6: Update `notifySignIn()` and `signOut()`

1. In `notifySignIn(interactive)`: remove the redirect mark and write trimmed `account.username` to `localStorage`; if `interactive === false`, return before `setActiveAccount` and `BroadcastChannel.postMessage`.
2. In `signOut()`: remove `lastAccountKey()` and `redirectMarkKey()` first, then clear every other cached MSAL account via `msal.clearCache({ account: cached })` before `logoutRedirect` or `logoutPopup`.

## Source References

| File | Symbol | Commit |
|---|---|---|
| `packages/app/web/src/auth/use-portal-auth.js` | `authorize`, `notifySignIn` call | `f46e801aa` |
| `packages/app/web/src/auth/providers/entra.js` | `renew`, `initialize`, `notifySignIn`, `signOut` | `f46e801aa` |
| `packages/app/web/src/lib/deep-link.js` | `DEEP_LINK_SESSION_STORAGE_KEY`, `readDeepLinkTargetFromUrl` | `f46e801aa` |
