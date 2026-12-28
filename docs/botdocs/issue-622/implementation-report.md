# Issue 622 Implementation Report

- Status: Finalizing
- Base commit: `f46e801aaf69ff25c645025d343e56998a118d86` (`origin/main`)
- Branch: `waldemort/issue-622-portal-on-iphone-go-to-entra-by-itself-a`
- Issue: `#622`

## What Changed and Why

On phones and Mac Safari, returning users saw the Sign in screen once the 24-hour refresh token expired or iOS dropped MSAL's key.
Safari blocks Entra's session cookie inside hidden frames, so hidden renewal fails there.
A wake-up network blip also caused hidden renewal to return `login_required` right after network recovery, showing the bar despite a valid refresh token.

| File | Delta | Change |
|---|---|---|
| `packages/app/web/src/auth/providers/entra.js` | `+128 / -14` | Auto-redirect returning phone/Safari users with a remembered name, loop guard, URL error check, deep-link stash, `retryRefresh` inside a `29,500` ms deadline, and phone/Safari sign-out cleanup. |
| `packages/app/web/src/auth/use-portal-auth.js` | `+1 / -1` | Always call `provider.notifySignIn?.(Boolean(result.interactive))` after server admission (line 135, untouched near PR `#634`). |
| `packages/app/web/test/portal-auto-redirect.test.mjs` | `+759` (new) | 24 unit and hook-probe tests covering all rules, guards, multi-load counts, two accounts, desktop Chrome/Edge, Mac Safari, quiet admission, and wake-up retry. |
| `packages/app/web/test/e2e/phone-auto-redirect.spec.mjs` | `+238` (new) | 2 Playwright browser tests on the real built portal page with an iPhone User-Agent and an MSAL stand-in. |

## Bundle Size (Before and After)

| Bundle | Before (`f46e801aa`) | After (`c1d07526a`) | Delta | Headroom (`< 1,850,000`) |
|---|---|---|---|---|
| Eager startup JS (`index-*.js` + `react-*.js`) | `1,847,077` bytes | `1,847,095` bytes | `+18` bytes | `2,905` bytes |
| Lazy Entra chunk (`entra-*.js`) | `282,253` bytes | `284,437` bytes | `+2,184` bytes | Lazy-loaded |

## Deviations from Initial Brief (Owner Notes, 28 December 2026)

1. **Remembered name required for automatic redirect (Owner Note 1)**: automatic redirect checks `autoRedirect && remembered` rather than `account || remembered`. Every server-admitted quiet renewal also writes the username, so users whose session is still valid on upgrade get the name saved automatically. Users whose sign-in already expired at upgrade tap Sign in once more.
2. **Single `29,500` ms renewal deadline in every browser (Owner Note 2)**: `renew()` uses one `29,500` ms timer on desktop and mobile alike. This stays 500 ms inside `ApiClient`'s 30-second limit so a stalled `retryRefresh` returns `null` (`401`) and shows the Sign in again bar.
3. **Phone and Safari multi-account Sign out**: Sign out in `usesAutoRedirect()` browsers clears other cached portal accounts via `msal.clearCache({ account })`. This prevents silent admission or auto-redirect of a second account. Desktop Chrome and Edge keep single-account `logoutPopup`.

## Review Rounds

| Round | Head | Verdict | Findings & Resolution |
|---|---|---|---|
| 1 | `6f1ac7fe9` | `changes_required` | 10 findings (9 blocker, 1 minor). Fixed positive `definiteNoSignIn`, empty/error returns, two-account sign-out, retry deadline, mixed Rule 6 retry, and desktop selection. Fixed deep-link rollback, paired guard controls, additions inventory, and doc boundaries in `5511a70cd`. |
| 2 | `5511a70cd` | `changes_required` | 4 blockers: cached-account upgrade path, renewable second-account sign-out, 30 s deadline preservation, `retryRefresh` outcome table agreement. Addressed in `ca3f7dbd0`. |
| 3 | `ca3f7dbd0` | `changes_required` | 4 blockers aligned with Owner Notes (28 December 2026): require remembered name, single 29.5 s deadline in every browser, quiet-admission upgrade test, desktop single-account sign-out. Fixed in `c1d07526a`. |
| 4 | `c1d07526a` | `approved` | Approved with 2 minor non-blocking notes (3 stale comments mentioning 30 s in the new test file; concurrent-tab sign-out during startup recorded as follow-up). |

## Verification & Test Results

| Command | Result | Detail |
|---|---|---|
| `node --test packages/app/web/test/portal-auto-redirect.test.mjs packages/app/web/test/portal-sign-in.test.mjs packages/app/web/test/bundle-lazy-split.test.mjs packages/app/web/test/build-freshness.test.mjs` | Passed | 54 passed, 0 failed |
| `npm run test:web --workspace=pilotswarm` | Passed | 404 passed, 0 failed, 22 skipped |
| `npx --prefix packages/app playwright test --config=packages/app/web/playwright.config.mjs packages/app/web/test/e2e/phone-auto-redirect.spec.mjs packages/app/web/test/e2e/mobile-admin.spec.mjs packages/app/web/test/e2e/view-navigation.spec.mjs packages/app/web/test/e2e/loading-splash.spec.mjs` | Passed | 75 passed, 0 failed |
| `node scripts/check-repository-privacy.mjs` | Passed | 3,638 indexed files, 0 findings |
| F1 combine suite (`fullSuite: combine`) | Pending | Runs on this committed head next; results recorded after completion. |

## Compatibility

No existing test was edited or deleted, and no existing public surface, API route, SDK export, CLI flag, migration, or orchestration version changed.

Verification commands:

```bash
git diff --name-status origin/main...HEAD
git diff origin/main...HEAD -- packages/app/web/test/portal-sign-in.test.mjs
```

`git diff --name-status origin/main...HEAD` lists only the two modified product files (`entra.js`, `use-portal-auth.js`), two new test files, and four new docs under `docs/botdocs/issue-622/`.

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 Full local suite (`combine`) | Pending | Running next on this committed head (real-model step omitted; browser auth only). |
| F2 Existing tests | PASS | Zero existing test lines edited (`git diff origin/main...HEAD`). |
| F3 No workaround | PASS | Approved across 4 review rounds with owner notes applied. |
| F4 Component model | N/A | No TLA+ model covers browser-side MSAL portal auth. |
| F5 Independent review | PASS | Approved in round 4 on `c1d07526a`. |
| F6 What this adds | PASS | Complete inventory in `design-spec.md` and PR body. |
| F7 No personal email | PASS | Owner named only as `@affandar`; zero personal emails in diff. |

## Changelog entry

- **Portal sign-in on phones and Safari (#622):** Returning phone and Safari users auto-redirect to Entra at page load with their remembered `loginHint`. Deep links survive the redirect. Wake-up network errors retry the refresh token once inside a 29.5-second deadline, and phone/Safari Sign out clears other cached accounts.

## Follow-ups

- Manual verification of Example 1 (next-morning redirect) and Example 2 (wake-up network recovery) on a physical iPhone after deployment.
- Optional future enhancement (round-4 minor note): recheck `localStorage` remembered username right before `loginRedirect` if another tab signs out mid-startup.
- Optional cleanup (round-4 minor note): update three comments in `portal-auto-redirect.test.mjs` that still say 30 seconds instead of 29.5 seconds.
