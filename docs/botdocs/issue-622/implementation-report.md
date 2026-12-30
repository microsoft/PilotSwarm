# Issue 622 Implementation Report

- Status: Complete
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

Full runs (`fullSuite: combine`): **2** (run 1 failed in `sdk-vitest-local` due to `test_setup` — an inner login shell reset `PATH` to Node `24.22.0`; run 2 preserved Node `v24.22.1` and passed with `0` failures).

| Run | Head | Passed | Failed | Log | Note |
|---|---|---|---|---|---|
| 1 | `26e60c129` | 11,639 | 227 | `full-run-1-26e60c129.log` | `test_setup`: inner login shell reset `PATH` to Node 24.22.0 during `sdk-vitest-local`. |
| 2 | `26e60c129` | 11,866 | 0 | `full-run-2-26e60c129.log` | All combine suites, browser sign-in tests, and privacy checks passed (`67` skipped, `4` expected fail). |

Per-step results from Run 2 (`26e60c129`, Node `v24.22.1`):

| Command | Result | Detail |
|---|---|---|
| `node --env-file-if-exists=.env --test packages/sdk/test/unit/*.test.mjs packages/sdk/api/test/*.test.mjs` | Passed | 3,686 passed, 0 failed, 1 skipped |
| `npm test --prefix packages/horizon-store` | Passed | 42 passed, 0 failed (7 files) |
| `npm test --prefix packages/app` | Passed | 2,724 passed, 0 failed (host 41, cli 19, web 426, ui 2,234, mcp 4) |
| `npm run test:deploy-scripts` | Passed | 405 passed, 0 failed, 43 skipped |
| `npm run test:mcp-server` | Passed | All MCP unit scripts passed, 0 failed |
| `cd packages/sdk && npx vitest run --config vitest.suite.config.js --project local` | Passed | 452 files passed / 7 skipped; 4,934 passed, 0 failed, 4 expected fail, 23 skipped |
| `npx --prefix packages/app playwright test --config=packages/app/web/playwright.config.mjs packages/app/web/test/e2e/phone-auto-redirect.spec.mjs packages/app/web/test/e2e/mobile-admin.spec.mjs packages/app/web/test/e2e/view-navigation.spec.mjs packages/app/web/test/e2e/loading-splash.spec.mjs` | Passed | 75 passed, 0 failed (including 2 new real-page phone tests) |
| `node scripts/check-repository-privacy.mjs` | Passed | 3,639 indexed files, 0 findings |

Not run (`combine` mode): `real-model step` (not needed for browser auth; complete suite runs once on the combined PR) and `all-providers HorizonDB overlay` (runs once on the combined PR).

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
| F1 Full local suite (`combine`) | PASS | Run 2 (`full-run-2-26e60c129.log`): 11,866 passed, 0 failed, 67 skipped (plus 75/75 browser tests). |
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
