# Issue 622 Test Spec

- Status: Implemented
- Base commit: `f46e801aaf69ff25c645025d343e56998a118d86` (`origin/main`)

## Compatibility Rule

No line of any existing test file may be edited or deleted.
All new tests live in two new test files.

## New Regression Tests (Must Fail Before the Fix)

### 1. Hook Probe Suite: `packages/app/web/test/portal-auto-redirect.test.mjs`

Mounts a lightweight React `Probe` component over `usePortalAuth` and `BrowserPortalTransport` with the `@azure/msal-browser` stand-in pattern from `portal-sign-in.test.mjs`.
It exercises real `entra.js`, `use-portal-auth.js`, and `deep-link.js` (not `App.jsx`), and reads the deep-link stash via `parseStashedDeepLinkTarget`.
Every negative guard test is paired with an eligible control load that redirects.

| Case | What it verifies |
|---|---|
| Expired refresh token on iPhone | Starts one `loginRedirect` at page load with no tap and passes remembered `loginHint`. |
| Empty MSAL cache: `login_required` vs inconclusive error | Redirects on `login_required`; skips redirect on `server_error` and `temporarily_unavailable`. |
| Empty return across shared storage | Load 1 redirects once; empty load 2 removes mark, skips quiet renewal even with a cached grant, and shows Sign in (total redirects = 1). |
| Mark consumed on failing return | Redirect return whose subsequent renewal fails on the network still removes the mark so the next load can redirect. |
| Successful return and next-day load | Mark is cleared on return; next-day expired load redirects once; following empty return stops. |
| Return with URL error, no mark | Query `?error=` and hash `#error=` skip quiet renewal and redirect even without a mark (paired with clean-URL control). |
| `handleRedirectPromise` throws | Clears mark, does not redirect, shows sign-in screen. |
| Unwritable `sessionStorage` mark | Throwing or no-op `sessionStorage.setItem` prevents redirect (paired with writable control). |
| Inside an iframe | `window.parent !== window` prevents redirect (paired with top-level control). |
| Network down or timeout | `navigator.onLine === false`, `SIGN_IN_NETWORK`, `monitor_window_timeout`, and deadline prevent redirect (paired with online control). |
| Phone sign-out with two cached accounts (renewable and expired) | Deletes remembered name first, clears Bob via `clearCache` while keeping Alice for `logoutRedirect`; next load neither admits Bob nor redirects. |
| Open workspace renewal failure | Expired token in an admitted workspace shows Sign in again bar and starts zero redirects (paired with page-load control). |
| Deep-link stash and write failure | Failing deep-link write removes the new mark and cancels redirect; writable storage preserves `?session=` across return. |
| Example 2 wake-up network recovery | `silent` and `forceRefresh` fail on network, `ssoSilent` throws `login_required`, `retryRefresh` succeeds with valid token and no bar. |
| Example 2 mixed interaction error | `silent` fails on network, `forceRefresh` throws `InteractionRequiredAuthError`, `ssoSilent` throws `login_required`, one final `retryRefresh` succeeds. |
| Example 2 stalled retry deadline | Hanging `retryRefresh` expires at 29,500 ms inside the shared deadline: open workspace receives 401 and shows bar; page load returns `null` with zero redirects. |
| Single 29,500 ms deadline boundary | Ordinary renewal succeeds at 29,400 ms and throws `SIGN_IN_TIMEOUT` at 29,500 ms on desktop too. |
| Page-load `retryRefresh` last-step distinction | `InteractionRequiredAuthError` triggers one redirect; `no_network_connectivity` and `server_error` trigger zero redirects. |
| Desktop Chrome and Edge | Never auto-redirect, keep `loginPopup` on click, preserve `getAllAccounts()[0]` selection, and keep single-account `logoutPopup` without calling `clearCache`. |
| Mac Safari and iPad-as-Mac | Auto-redirects at page load only; manual `signIn()` still uses `loginPopup`. |
| Phone without remembered name | Starts zero redirects both when MSAL cache is empty and when an expired MSAL account exists (paired with remembered control). |
| Quiet admission enables next redirect | Starting with no remembered name, name stays absent until `/api/auth/me` admits quiet renewal, then a later expired load redirects once with that `loginHint`. |
| Phone with two accounts | Remembers only the last server-admitted username per `clientId`, passes that account to `acquireTokenSilent`, and passes it as `loginHint`. |

Command:

```bash
node --test packages/app/web/test/portal-auto-redirect.test.mjs
```

### 2. Real-Page Browser Test: `packages/app/web/test/e2e/phone-auto-redirect.spec.mjs`

Runs the real built `App.jsx` portal bundle in Playwright Chromium against `stub-server.mjs` with an iPhone User-Agent.
It intercepts `**/api/portal-config`, `**/api/auth/me`, and `**/assets/entra-*.js` (bundling real `entra.js` with an `@azure/msal-browser` stand-in).
This lets `App.jsx`, `use-portal-auth.js`, and `deep-link.js` consume the redirect and deep-link stash end to end.

| Case | What it verifies |
|---|---|
| Automatic redirect and deep-link return | Phone opens `/?session=<id>` with remembered account and expired token; page auto-redirects once with `loginHint`, returns to `/`, signs in, clears mark, and opens the linked session in `App.jsx`. |
| Empty return does not loop | Phone auto-redirects once, returns empty to `/`, clears mark, starts no second redirect, and renders the Sign In button. |

Command:

```bash
npm run build:web --workspace=pilotswarm && \
  npx --prefix packages/app playwright test --config=packages/app/web/playwright.config.mjs \
  packages/app/web/test/e2e/phone-auto-redirect.spec.mjs
```

## Existing Tests Covering Touched Code

| Test file | Command |
|---|---|
| `packages/app/web/test/portal-sign-in.test.mjs` | `node --test packages/app/web/test/portal-sign-in.test.mjs` |
| `packages/app/web/test/bundle-lazy-split.test.mjs` | `node --test packages/app/web/test/bundle-lazy-split.test.mjs` |
| `packages/app/web/test/build-freshness.test.mjs` | `node --test packages/app/web/test/build-freshness.test.mjs` |
| `packages/app/web/test/e2e/mobile-admin.spec.mjs` | `npx --prefix packages/app playwright test --config=packages/app/web/playwright.config.mjs packages/app/web/test/e2e/mobile-admin.spec.mjs` |
| `packages/app/web/test/e2e/view-navigation.spec.mjs` | `npx --prefix packages/app playwright test --config=packages/app/web/playwright.config.mjs packages/app/web/test/e2e/view-navigation.spec.mjs` |
| `packages/app/web/test/e2e/loading-splash.spec.mjs` | `npx --prefix packages/app playwright test --config=packages/app/web/playwright.config.mjs packages/app/web/test/e2e/loading-splash.spec.mjs` |
| Privacy check | `node scripts/check-repository-privacy.mjs` |

No real-model test is needed because this change affects only browser-side Entra sign-in in the portal.
