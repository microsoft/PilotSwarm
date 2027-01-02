# Issue 619: Implementation Report

- **Issue:** `#619` — Portal: a prompt sent while a new sign-in is needed is lost (follow-up of `#606`)
- **Base commit:** `f46e801aa` (`origin/main`)
- **Branch:** `waldemort/issue-619-portal-a-prompt-sent-while-a-new-sign-in`
- **Owner:** `@affandar`

## What Changed and Why

Prompts sent while Entra needs interactive sign-in were previously marked `rejected` and deleted after six seconds.
The fix adds typed sign-in metadata (`signInRequired`, `requestSent`) on `ApiError` while keeping `code: "UNAUTHORIZED"` and `status: 401` unchanged for other callers.
When `dispatchPendingOutbox` catches `error.signInRequired`, it holds pending items with `authHold: true` (`"waiting for sign-in"`) and preserves `attempted`.
It runs zero timers or storage writes while the bar shows, and registers one resume callback in `usePortalAuth`'s `reconnects` set via `onUnauthorized(resume)`.

| Metric | Value |
|---|---|
| Product diff | `+137 / -29` lines across 9 files (zero existing test lines changed) |
| New regression test files | 3 (`api-client-signin-types.test.mjs`, `outbox-signin-hold.test.mjs`, `sign-in-prompt-hold.spec.mjs`) |
| Eager startup bundle (base `f46e801aa`) | `1,847,077` bytes (`2,923` bytes below the `1,850,000`-byte limit) |
| Eager startup bundle (head) | `1,849,322` bytes (`+2,245` bytes; `678` bytes below the `1,850,000`-byte limit) |

## Deviations from the Initial Specs

Review rounds 1–4 refined the initial round-1 spec without adding external surface:

| Refinement | Reason |
|---|---|
| Removed `ApiClient.authResumes` and `onAuthResumed` | Consolidated onto `usePortalAuth`'s single `reconnects` set (`onUnauthorized(resume)`) per owner note 1. |
| Kept `onUnauthorized?: (resume?: () => void) => void` | Preserved TypeScript assignability for existing zero-arg callbacks returning `number` or `Promise<void>`. |
| Added `sentPrompts.listSessions(owner)` and `{ unsentOnly: true }` startup restore | Prevented phone redirects onto chat A from stranding never-attempted holds on chat B while avoiding eager `getSessionEventsBefore` reads on unopened chats. |
| Scoped `child.outboxFlushPromises` to `sessionId` in `linkSessionOutbox` | Prevented concurrent duplicate dispatch between main and panes while ensuring closing pane B never waits on chat A's unresolved POST. |
| Excluded all unattempted pending items from text-only receipts | Prevented a same-text live `user.message` without IDs from deleting an unsent prompt while held or during resume. |
| Made attempted rows read-only and reconciled mirrored edits | Prevented silent loss of replacement text when editing an attempted hold or when another pane claims a mirrored hold. |
| Reused `isSessionGoneError(error)` in `dispatchPendingOutbox` | Stopped 10 ms retries on `404` (`NOT_FOUND`) for every send to a deleted chat (not only restored prompts) and saved 65 eager bundle bytes. |

## Review Rounds

| Round | Verdict | Findings and resolution |
|---|---|---|
| Round 1 (`53fd4849cf`) | `changes_required` (9 blockers) | Fixed all 9. Consolidated to one `reconnects` registry and restored `=> void` on `onUnauthorized`. Added cross-session restore, shared flush guard, text-only receipt guard, and read-only attempted edit. Upgraded lost-response, attempt-count, and baseline tests, and completed `"What this adds"`. |
| Round 2 (`3145db0f3f`) | `changes_required` (5 blockers, 1 minor) | Fixed all 6. Guarded all unattempted pending rows during resume and transferred runnable work on pane `unlink`. Reconciled mirrored `promptEdit` and live `editReadOnly`. Made `404` terminal, restricted startup restore to `{ unsentOnly: true }`, and synced the line count. |
| Round 3 (`11cf78a032`) | `changes_required` (1 blocker, 1 minor) | Fixed both plus owner's 5-item list: scoped `child.outboxFlushPromises` to `sessionId` and tested real `stop` + `suspend` + `unlink` close sequence while chat A stays unresolved; switched `404` check to `isSessionGoneError` (removing `SESSION_NOT_FOUND`); documented server `401` after good renewal in part `(f)`; aligned `impl-spec.md`; shrank bundle by 65 bytes. |
| Round 4 (`08d7c6e58d`) | `approved` (0 findings) | Approved with zero remaining findings. |

## Compatibility

No existing test was edited or deleted, no existing surface changed incompatibly, and no SQL migration, orchestration version, frozen copy, or `CHANGELOG.md` edit was added.

```bash
# Confirm zero existing test files were modified (only the 3 new test files appear):
git diff --name-status origin/main...HEAD -- "*test*" "*spec*"

# Confirm zero SQL migrations, orchestration versions, or CHANGELOG edits:
git diff --name-status origin/main...HEAD -- "*migration*" "*orchestration*" CHANGELOG.md
```

## Test Results

All targeted suites and the full F1 `combine` suite passed with zero failures on Node `24.22.1` and disposable PostgreSQL 16 (`max_connections = 1600`):

| Suite | Command | Result |
|---|---|---|
| SDK unit + API + types | `node --env-file-if-exists=.env --test packages/sdk/test/unit/*.test.mjs packages/sdk/api/test/*.test.mjs` | 3,690 passed, 0 failed, 1 skipped |
| Horizon store unit | `npm test --prefix packages/horizon-store` | 42 passed, 0 failed (7 files) |
| Full `packages/app` suite | `npm test --prefix packages/app` | 2,712 passed (host 41, cli 19, web 402, ui 2,246, mcp 4 + 9 scripts), 0 failed |
| Deploy scripts | `npm run test:deploy-scripts` | 405 passed, 0 failed, 43 skipped |
| SDK non-model local suite (PG16) | `cd packages/sdk && npx vitest run --config vitest.suite.config.js --project local` | 4,934 passed, 0 failed, 23 skipped, 4 expected fail (452 passed files) |
| Startup bundle budget | `node --test packages/app/web/test/bundle-lazy-split.test.mjs` | 1 passed, 0 failed (`1,849,322` / `1,850,000` B) |
| Playwright browser suites | `npx playwright test --config=packages/app/web/playwright.config.mjs packages/app/web/test/e2e/sign-in-prompt-hold.spec.mjs packages/app/web/test/e2e/sent-prompt-reload.spec.mjs packages/app/web/test/e2e/outbox-receipts.spec.mjs` | 12 passed, 0 failed |
| Repository privacy check | `node scripts/check-repository-privacy.mjs` | 0 findings across 3,640 indexed files |

### Full Runs and Deferred Suites (`combine`)

| Run | Head | Result | Notes |
|---|---|---|---|
| `full-run-1-a19fdafa26.log` | `a19fdafa26` | Stopped (`test_setup`) | Login shell (`bash -lc`) reset `PATH` to Node `24.22.0` (26 setup failures) and report cited a forbidden trace filename (1 failure); fixed and re-run cleanly. |
| `full-run-2-66aa2ff681.log` | `66aa2ff681` | **11,795 passed, 0 failed, 67 skipped** | Clean pass across all `combine` steps on Node `24.22.1` + PG16 (`max_connections = 1600`). |

- **Not run in `combine` mode:** `real-model step (no real-model files named in test-spec.md; full real-model suite runs on the combined PR)` and `all-providers HorizonDB overlay (runs once on the combined PR)`.

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1 — Full local suite (`combine`) | PASS | `full-run-2-66aa2ff681.log`: 11,795 passed, 0 failed, 67 skipped on PG16; real-model step and HorizonDB overlay deferred to combined PR. |
| F2 — No existing test edited | PASS | `git diff --name-status origin/main...HEAD -- "*test*" "*spec*"` shows only the 3 newly added test files. |
| F3 — No workaround | PASS | Single `usePortalAuth` `reconnects` set; zero rules relaxed. |
| F4 — Component formal model | N/A | No formal model covers browser portal auth/outbox; single-tab client change only. |
| F5 — Independent cross-family review | PASS | Approved in round 4 (`08d7c6e58d`, 0 open findings). |
| F6 — What this adds | PASS | Complete inventory in `design-spec.md` (including `isSessionGoneError` making `404` terminal for all outbox sends). |
| F7 — No personal email address | PASS | Zero personal emails in commits, docs, or code (`@affandar` handle only); privacy check 0 findings. |
| Gate 5 — Portal & UX | PASS | Full `packages/app` suite + 12 Playwright browser tests + `bundle-lazy-split` (`1,849,322` B) green. |

## Changelog entry

- **Portal outbox sign-in hold (`#619`):** Hold prompts sent while Entra sign-in is required as `"waiting for sign-in"` with zero retries or storage writes while the bar shows. Resume once via existing auth reconnect callbacks across main view, split panes, and phone redirects. Preserve `attempted` history without merging tried prompts with new ones, keep attempted holds read-only, and treat `404` (`NOT_FOUND`) as terminal for sends to deleted sessions. Add optional `getAccessToken` / `onUnauthorized` arguments and `ApiError.signInRequired` / `ApiError.requestSent` to `pilotswarm-sdk/api` TypeScript declarations.

## Follow-ups

- **10 ms retry loop on ordinary non-auth network errors:** Verified on `origin/main` (`f46e801aa`). On a non-auth network error, `PilotSwarmUiController.dispatchPendingOutbox` reverts the item to `phase: "pending", attempted: true` and writes `sessionStorage`. Then `.finally()` unconditionally re-arms `scheduleOutboxDispatch` with a 10 ms `setTimeout` and no backoff or cap. Offline this reaches ~100 send attempts/s and ~200 `sessionStorage` writes/s. Left out of `#619` per owner brief and owner note 3; track as a separate follow-up.
