# Issue 622 Test Spec

- Status: Proposed
- Base commit: `f46e801aaf69ff25c645025d343e56998a118d86` (`origin/main`)

## Compatibility Rule

No line of any existing test file may be edited or deleted.
All new tests live in two new test files.

## New Regression Tests (Must Fail Before the Fix)

### 1. Unit and React Hook Suite: `packages/app/web/test/portal-auto-redirect.test.mjs`

Uses the same `@azure/msal-browser` stand-in pattern as `portal-sign-in.test.mjs`, with real `entra.js`, `use-portal-auth.js`, `App.jsx`, `deep-link.js`, and shared `localStorage`/`sessionStorage` mocks.

| Case | What it verifies |
|---|---|
| Expired refresh token on iPhone | Starts exactly one `loginRedirect` at page load with no tap and passes remembered `loginHint`. |
| Empty MSAL cache with remembered name | iOS cleared MSAL session key; `localStorage` username alone triggers one redirect with `loginHint`. |
| Return without account (multi-load) | Two loads sharing storage: load 1 redirects once, empty load 2 clears mark and shows sign-in screen (total redirects = 1). |
| Return with URL error, no mark | Query `?error=access_denied` and hash `#error=login_required` block redirect even without a `sessionStorage` mark. |
| `handleRedirectPromise` throws error | Clears redirect mark, does not redirect, shows sign-in screen. |
| Unwritable `sessionStorage` mark | Throwing or no-op `sessionStorage.setItem` prevents any redirect. |
| Inside an iframe | `window.parent !== window` prevents automatic redirect. |
| Network down or timeout | `SIGN_IN_NETWORK`, `navigator.onLine === false`, 30s timeout, and `monitor_window_timeout` prevent redirect. |
| After Sign out | `signOut` deletes `localStorage` username first; next load starts zero redirects. |
| Open workspace renewal failure | Expired token in an admitted workspace shows Sign in again bar and starts zero redirects. |
| Deep link survives automatic redirect | `/?session=sess-42&view=canvas&slot=2` is stashed before automatic redirect and restored on return to `/`. |
| Example 2 wake-up network recovery | `silent` and `forceRefresh` fail with network error, `ssoSilent` throws `login_required`, `retryRefresh` succeeds with valid token and no bar. |
| Example 2 retry failure | If `retryRefresh` fails inside the deadline, the Sign in again bar shows as before. |
| Desktop Chrome and Edge | Full Chrome and Edge desktop UAs never auto-redirect and keep popup sign-in. |
| Mac Safari and iPad-as-Mac | Mac Safari UA auto-redirects at page load only; manual `signIn()` still uses `loginPopup`. |
| Phone without remembered name | Fresh iPhone with empty MSAL cache and no `localStorage` name starts zero redirects. |
| Phone with two accounts | Two accounts in MSAL cache; last server-admitted username is selected and passed as `loginHint`; only username is stored (no token) under client-id key. |

Command:

```bash
node --test packages/app/web/test/portal-auto-redirect.test.mjs
```

### 2. Browser Test on Real Portal Page: `packages/app/web/test/e2e/phone-auto-redirect.spec.mjs`

Runs in Playwright Chromium against the real built portal bundle served by `stub-server.mjs` with an iPhone User-Agent.
It intercepts only the lazy `entra-*.js` chunk to wire an `@azure/msal-browser` stand-in while running real `entra.js`, `use-portal-auth.js`, `deep-link.js`, and `App.jsx`.

| Case | What it verifies |
|---|---|
| Automatic redirect and deep-link return | Phone opens `/?session=<id>` with remembered account and expired token; page auto-redirects once with `loginHint`, returns to `/`, signs in, clears mark, and opens the linked session. |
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
