# Issue 619: Test Specification

- **Base commit:** `f46e801aa` (`origin/main`)
- **Rule:** No existing test line changes. Every new test fails on `origin/main` before the fix.

## Overview

Verification covers four layers: SDK API client and types, controller and linked-pane outbox logic, Playwright browser flows, and the startup bundle budget.
No live LLM model call is required.

## New Regression Tests (Each Must Fail Before Fix)

| Test file | Cases covered | Why `origin/main` fails |
|---|---|---|
| `packages/sdk/api/test/api-client-signin-types.test.mjs` | (1) `tsc --noEmit --strict` compiles `getAccessToken` and `onUnauthorized` with and without optional arguments, including callbacks returning `number` (`events.push(...)`) and `Promise<void>`. (2) `fetchResponse` preserves `signInRequired: true` and sets `requestSent: false` before `fetch` or `true` after a server `401`. Plain `401`, `dev:` tokens, and `403` leave `signInRequired` unset. | `index.d.ts` rejects callback arguments; `ApiError` and `fetchResponse` omit `signInRequired` and `requestSent`. |
| `packages/app/ui/core/test/outbox-signin-hold.test.mjs` | (1) Pre-request hold (`attempted: false`, `authHold: true`, `"waiting for sign-in"`), zero sends and zero storage writes over 12 s, resumes once via `onUnauthorized`. (2) Lost response with server deduplication: A reuses original `clientMessageIds`, B uses distinct IDs, both run once. (3) Linked main + pane controllers: zero `sendMessage` and storage writes while held, delayed POST shared in-flight guard stops duplicate dispatch, unlink hands resume to main. (4) Live same-text `user.message` without IDs cannot delete an unsent hold. (5) Fresh hold edits and cancels cleanly; attempted hold is explicitly read-only without swallowing edits. (6) Recoverable hold past 6 s alongside terminal `401`/`403` rejection. (7) Cross-session reload onto session A from real failed sends on session B (`attempted: false` auto-sends once, `attempted: true` stays `unconfirmed`, other user sends nothing). | `origin/main` rejects every `401` after 6 s, lacks `authHold`, lacks shared flush lock, lacks cross-session restore, and lacks read-only attempted edit. |
| `packages/app/web/test/e2e/sign-in-prompt-hold.spec.mjs` | Uses a route stand-in for `assets/entra-*.js` on the built portal page and counts raw `/messages` POST attempts before auth validation. (1) All 5 steps of issue `#619`, >6 s hold with zero raw sends or storage writes, then sends once. (2) Deterministic lost-response test: deferred first POST accepted before expiring auth. Attempted row is `readonly`, A reuses original IDs, B uses distinct IDs, and both run once. (3) MoA split panes A + B: zero raw sends or storage writes while held, each sends once on sign-in. (4) Phone redirect from B onto A sends B's never-attempted prompt without reopening B. (5) Phone redirect keeps `attempted: true` prompt `unconfirmed`. (6) Edit fresh hold, cancel held item, wrong account (`ACCOUNT_MISMATCH`), `Sign out`, and other-user reload send nothing. | `origin/main` drops the prompt after 6 s, never shows `"waiting for sign-in"`, strands cross-session prompts on redirect, and sends nothing after sign-in. |

## Existing Tests Covering Touched Code

| Test suite | Command |
|---|---|
| SDK API unit tests | `node --test packages/sdk/api/test/*.test.mjs` |
| Portal sign-in unit tests | `node --test packages/app/web/test/portal-sign-in.test.mjs` |
| Outbox and sent-prompt unit tests | `node --test packages/app/ui/core/test/outbox-reconcile.test.mjs packages/app/web/test/sent-prompt-store.test.mjs packages/app/web/test/moa-session-outbox-link.test.mjs` |
| Full `packages/app` unit and policy suites | `npm test --workspace=pilotswarm` |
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
node --test packages/sdk/api/test/*.test.mjs

# 3. UI core, portal auth, outbox, and full app unit + policy suites
npm test --workspace=pilotswarm
node scripts/check-repository-privacy.mjs

# 4. Playwright browser tests (new sign-in hold + existing sent-prompt and outbox suites)
npx playwright test --config=packages/app/web/playwright.config.mjs \
  packages/app/web/test/e2e/sign-in-prompt-hold.spec.mjs \
  packages/app/web/test/e2e/sent-prompt-reload.spec.mjs \
  packages/app/web/test/e2e/outbox-receipts.spec.mjs
```

## Bundle Size Check

Measure raw bytes of all eager JS assets in `packages/app/web/dist/index.html` before and after the change.
Baseline on `origin/main` (`f46e801aa`): `1,847,077` bytes (`2,923` bytes below the `1,850,000`-byte limit).
Measured on round-2 head: `1,849,021` bytes (`+1,944` bytes; `979` bytes of headroom remaining).
