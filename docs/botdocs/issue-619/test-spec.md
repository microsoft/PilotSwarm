# Issue 619: Test Specification

- **Base commit:** `f46e801aa` (`origin/main`)
- **Rule:** No existing test line changes. All new tests are added in new test files and must fail on `origin/main` before the fix.

## Overview

Verification covers four layers: SDK API client and types, controller outbox logic, Playwright browser flows, and the startup bundle budget.
No live LLM model call is required.

## New Regression Tests (Must Fail Before Fix)

| Test file | Cases covered | Why `origin/main` fails |
|---|---|---|
| `packages/sdk/api/test/api-client-signin-types.test.mjs` | (1) `tsc --noEmit` compiles `getAccessToken` and `onUnauthorized` both with and without optional arguments, plus `ApiError.signInRequired`, `ApiError.requestSent`, and `onAuthResumed`. (2) `fetchResponse` sets `signInRequired: true, requestSent: false` before `fetch`; sets `requestSent: true` after a server `401` + failed renewal; leaves `signInRequired` unset when `onUnauthorized` returns `void`/`false` or token is non-renewable (`dev:`). | `index.d.ts` rejects callback arguments; `fetchResponse` sets neither field and passes no resume callback. |
| `packages/app/ui/core/test/outbox-signin-hold.test.mjs` | (1) Held prompt stays `pending`, `attempted: false`, `waitingForSignIn: true` with `"waiting for sign-in"` label; zero retries and zero `sentPrompts.put` writes over 10 s; sends once on `onAuthResumed`. (2) Lost answer (`attempted: true`), then failed renewal, then new prompt B: A stays `attempted: true`, B stays `attempted: false`, zero merging; on resume, A and B each send once. (3) Edit and cancel a held prompt while bar shows. (4) Non-recoverable `401` (CLI host / dev / `signInRequired` absent) and `403` stay terminal `rejected` and drop after 6 s. (5) Phone reload simulation via `restoreSentPrompts`: `attempted: false` sends once; `attempted: true` becomes `unconfirmed`; different `ownerKey` sends nothing. | `controller.js` rejects every `401` and drops the item after 6 s; `selectors.js` has no `"waiting for sign-in"` label. |
| `packages/app/web/test/e2e/sign-in-prompt-hold.spec.mjs` | Uses a route stand-in for `assets/entra-*.js` on the built portal page. (1) Runs all 5 steps of issue `#619`, holds >6 s with zero retries or storage writes, then signs in and sends once. (2) Lost answer, failed renewal, new prompt, sign in: both run once. (3) Split pane next to main view: zero retries while held, sends once on sign-in. (4) Phone redirect reload for `attempted: false` (auto-sends) and `attempted: true` (`unconfirmed`). (5) Wrong account (`ACCOUNT_MISMATCH`) and `signOut` send nothing. (6) Edit and cancel a held prompt. | `origin/main` drops the prompt after 6 s, never shows `"waiting for sign-in"`, and sends nothing after sign-in. |

## Existing Tests Covering Touched Code

| Test suite | Command |
|---|---|
| SDK API unit tests | `node --test packages/sdk/api/test/*.test.mjs` |
| Portal sign-in unit tests | `node --test packages/app/web/test/portal-sign-in.test.mjs` |
| Outbox and sent-prompt unit tests | `node --test packages/app/ui/core/test/outbox-reconcile.test.mjs packages/app/web/test/sent-prompt-store.test.mjs packages/app/web/test/moa-session-outbox-link.test.mjs` |
| Startup bundle budget test | `npm run build:web --workspace=pilotswarm && node --test packages/app/web/test/bundle-lazy-split.test.mjs` |
| Existing browser tests for sent prompts and outbox receipts | `npx playwright test --config=packages/app/web/playwright.config.mjs packages/app/web/test/e2e/sent-prompt-reload.spec.mjs packages/app/web/test/e2e/outbox-receipts.spec.mjs` |

## Exact Targeted Verification Commands

Run all commands from the repository root:

```bash
# 1. Build SDK and web bundle, then verify startup bundle size (< 1,850,000 bytes)
npm run build --workspace=pilotswarm-sdk
npm run build:web --workspace=pilotswarm
node --test packages/app/web/test/bundle-lazy-split.test.mjs

# 2. SDK API and TypeScript declaration tests
node --test packages/sdk/api/test/api-client-signin-types.test.mjs packages/sdk/api/test/api-client.test.mjs

# 3. UI core and portal auth / outbox unit tests
node --test packages/app/ui/core/test/outbox-signin-hold.test.mjs \
  packages/app/ui/core/test/outbox-reconcile.test.mjs \
  packages/app/web/test/portal-sign-in.test.mjs \
  packages/app/web/test/sent-prompt-store.test.mjs \
  packages/app/web/test/moa-session-outbox-link.test.mjs

# 4. Playwright browser tests (new sign-in hold + existing sent-prompt and outbox suites)
npx playwright test --config=packages/app/web/playwright.config.mjs \
  packages/app/web/test/e2e/sign-in-prompt-hold.spec.mjs \
  packages/app/web/test/e2e/sent-prompt-reload.spec.mjs \
  packages/app/web/test/e2e/outbox-receipts.spec.mjs
```

## Bundle Size Check

Measure raw bytes of all eager JS assets in `packages/app/web/dist/index.html` before and after the change.
Baseline on `origin/main` (`f46e801aa`): `1,847,077` bytes (`2,923` bytes below the `1,850,000`-byte limit).
The post-change build must remain strictly under `1,850,000` bytes and pass `bundle-lazy-split.test.mjs`.
