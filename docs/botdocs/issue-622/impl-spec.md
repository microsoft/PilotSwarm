# Issue 622 Implementation Spec

- Status: Implemented
- Base commit: `f46e801aaf69ff25c645025d343e56998a118d86` (`origin/main`)
- Product code delta: 109 insertions, 12 deletions across 2 files (97 net lines; cap: 160)

## Overview

The implementation touches two product files so almost all logic stays in the lazy-loaded Entra chunk.
Neighbour PR `#634` edits `renewalError` and `getAccessToken` in `use-portal-auth.js`, so those lines stay untouched.

| File | Role | Change |
|---|---|---|
| `packages/app/web/src/auth/use-portal-auth.js` | Admission hook (eager bundle) | Always call `provider.notifySignIn?.(Boolean(result.interactive))` after server admission. |
| `packages/app/web/src/auth/providers/entra.js` | Entra provider (lazy chunk) | Add Safari detection, remembered account storage, loop-guard mark, deep-link stash, automatic redirect, and `retryRefresh`. |

## Step-by-Step Changes

| Step | Target | Change |
|---|---|---|
| 1 | `use-portal-auth.js` | Call `provider.notifySignIn?.(Boolean(result.interactive))` after server admission. |
| 2 | `entra.js` helpers | Add `usesAutoRedirect`, `hasAddressError`, `getStorage`, `readKey`, `writeKey`, and `removeKey`. |
| 3 | `entra.js` keys | Add `clientId`-scoped `lastAccountKey` and `redirectMarkKey` helpers. |
| 4 | `entra.js` `renew` | Append one `retryRefresh` step on `login_required` after a network error. |
| 5 | `entra.js` `initialize` | Match remembered account, clear returning mark, stash deep link, and run guarded automatic redirect. |
| 6 | `entra.js` `notifySignIn` / `signOut` | Persist username on admission and delete it first on Sign out. |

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

1. Track `hadNetworkFailure` and `timedOut` across the renewal loop.
2. When `step === "ssoSilent"` catches an `InteractionRequiredAuthError` with `errorCode === "login_required"`, and `hadNetworkFailure && !interactionRequired && candidate`, append `"retryRefresh"` to `steps`.
3. Execute `"retryRefresh"` using `msal.acquireTokenSilent({ scopes, account: candidate, forceRefresh: true })` raced with the existing 30-second `deadline`.
4. Before returning `null`, set `flight.timedOut = timedOut` and `flight.networkFailed = networkFailure`.
5. Keep the existing `if (networkFailure && !interactionRequired)` throw intact so a failed `retryRefresh` still returns `null`.

### Step 5: Automatic redirect on page load in `initialize()`

Inside `initialize(authConfig, onSignIn)`:

1. Capture `clientId`, `hadRedirectMark`, and `hadAddressError` before calling `msal.handleRedirectPromise()`.
2. Wrap `await msal.handleRedirectPromise()` in `try/catch`: on error, remove the redirect mark if `hadRedirectMark && current === generation`, then rethrow.
3. Select `account` by checking `redirectResult?.account`, then matching `remembered` in `msal.getAllAccounts()`, then `msal.getActiveAccount?.()`, then `accounts[0]`.
4. When `!accessToken`, run `acquireToken(account)` and capture its `flight` object.
5. After `current === generation`, remove the redirect mark if `hadRedirectMark` was `true`.
6. Redirect automatically only when all conditions hold:
   - `!accessToken && !redirectResult`
   - `!hadRedirectMark && !hadAddressError`
   - `!flight?.timedOut && !flight?.networkFailed`
   - `topLevel && window.navigator?.onLine !== false`
   - `usesAutoRedirect() && Boolean(account || remembered)`
   - `writeKey("sessionStorage", redirectMarkKey(), "1")` returns `true`
7. Before `await msal.loginRedirect(...)`, stash `readDeepLinkTargetFromUrl()` under `DEEP_LINK_SESSION_STORAGE_KEY` if present, and pass `loginHint: remembered || account?.username` when present.
8. Return `{ account: null, accessToken: null, redirected: true }`.

### Step 6: Update `notifySignIn()` and `signOut()`

1. In `notifySignIn(interactive)`: remove the redirect mark and write trimmed `account.username` to `localStorage`; if `interactive === false`, return before `setActiveAccount` and `BroadcastChannel.postMessage`.
2. In `signOut()`: remove `lastAccountKey()` and `redirectMarkKey()` first, before `invalidate()` and before `logoutRedirect` or `logoutPopup`.

## Source References

| File | Symbol | Commit |
|---|---|---|
| `packages/app/web/src/auth/use-portal-auth.js` | `authorize`, `notifySignIn` call | `f46e801aa` |
| `packages/app/web/src/auth/providers/entra.js` | `renew`, `initialize`, `notifySignIn`, `signOut` | `f46e801aa` |
| `packages/app/web/src/lib/deep-link.js` | `DEEP_LINK_SESSION_STORAGE_KEY`, `readDeepLinkTargetFromUrl` | `f46e801aa` |
