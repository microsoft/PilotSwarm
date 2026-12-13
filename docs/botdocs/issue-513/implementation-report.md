# Implementation Report: The Chat Pane Always Shows a Session's First Prompt

**Status:** Implemented, reviewed in three rounds, approved. **Repo:** `microsoft/PilotSwarm`. **Base:** `e72cfe00e24789d31ffe01a3d436da98e38e20dc` (`v0.8.25`). **Issue:** [#513](https://github.com/microsoft/PilotSwarm/issues/513). **Branch:** `waldemort/issue-513-chat-pane-always-show-a-session-s-first`.

A session that an agent, an agent definition or a Workflow starts now has its first prompt in its transcript. The worker records it once, with its real sender and a marker. The portal and the terminal draw it as the first row, and the session dump prints it.

The design is in [design-spec.md](design-spec.md), the steps in [impl-spec.md](impl-spec.md) and the tests in [test-spec.md](test-spec.md).

## What Changed and Why

| Area | Change | Why |
|---|---|---|
| Worker, `session-proxy.ts` | The turn records a bootstrap prompt that carries a sender, as `user.message` with that sender and `bootstrap: true` | The worker skipped every bootstrap prompt, so the transcript started at the first answer |
| Worker, `session-proxy.ts` | A later attempt of that prompt is recognised from the transcript | The orchestration passes the bootstrap flag to the first attempt only |
| UI, `history.js` | The chat message carries the marker | The selector needs it to tell the first prompt from a later message |
| UI, `selectors.js` | A marked message from an agent or the system is one collapsed row, named after its sender | An agent's message was a call row, which the portal folds into an activities bar |
| Dump, `session-dumper.ts` | A marked message prints as `First prompt (<sender>)` | The dump printed every prompt as a user's |
| Docs, `portal.md` | One sentence in the sub-agent walk-through | The child's pane now starts with its task |

The worker decides in this order.

| Attempt | What the worker checks | Result |
|---|---|---|
| First attempt with the flag and a sender | Nothing more | Records the prompt with the marker |
| Any attempt from an agent or the system, no flag, no client message id | The transcript is empty | Records the prompt with the marker, on a retry too |
| First attempt with retry count 0, the same shape | The three proofs of a lossy handoff's fresh attempt | Records nothing |
| Every other case | Nothing | Acts as before |

The three proofs are in the design spec. They are: the newest user message is this prompt's marked record; the orchestration's lossy handoff event is newer; no turn started or ended since.

## Deviations From the Specs

The final code matches the three specs. The specs changed in each review round, as the table of rounds shows.

| Deviation | Detail |
|---|---|
| Where commits were made | The task names the dev pod. Commits were made in a worktree of the session clone and copied to the pod by bundle. The tree that the pod tested equals the committed tree. |
| Test list | The list grew from 5 to 14 existing local files after the first review. |
| Live-model suites | `test/local/sub-agents/*.test.js`, `session-regen.test.js` and `transcript-selection.test.js` were not run. The dev pod has no GitHub Copilot token. |
| Browser check | The portal row was not checked in a browser. The task excludes browser suites and test portals. |
| Merge of `main` | `main` was still at the base when the branch was published. No merge commit was needed. |

## Tests Run

All commands ran on the dev pod at the published head, with a disposable PostgreSQL 16 on port 55613. The exact commands are in the test spec.

| Tests | Kind | Passed | Failed | Before the fix |
|---|---|---|---|---|
| `test/local/opening-prompt-record.test.js` | New, worker activity with a fake catalog | 28 | 0 | Base: 16 of the first 24 cases fail |
| `test/local/opening-prompt-native.test.js` | New, real orchestration, activities and CMS | 10 | 0 | Base: the first 7 cases fail |
| `test/local/opening-prompt-worker.test.js` | New, full worker with a scripted model | 2 | 0 | Base: 2 fail |
| `test/unit/session-dumper-opening-prompt.test.mjs` | New, session dump | 3 | 0 | Base: 2 fail |
| `ui/core/test/opening-prompt-row.test.mjs` | New, chat lines | 9 | 0 | Base: 7 fail |
| The first five existing `test/local` files | Existing, unchanged | 132 | 0 | Base: 132 pass |
| The nine further existing `test/local` files | Existing, unchanged | 108 | 0 | Base: 108 pass |
| The seven existing `test/unit` files | Existing, unchanged | 43 | 0 | Not measured on the base |
| `npm run test:ui --workspace=pilotswarm` | 2,142 existing cases and the 9 new ones | 2,151 | 0 | Base: 2,142 pass |
| `npm run lint --workspace=packages/sdk` | Type check | 1 | 0 | |
| `node scripts/check-repository-privacy.mjs` | Privacy check | 1 | 0 | |

Each review round also proved its new cases against the head of the round before.

| New cases of | Run against | Result |
|---|---|---|
| Round 2 | Round 1 head `f6cb6f266` | 6 record cases and 3 native cases fail |
| Round 3 | Round 2 head `d7a3110c4` | 6 record cases and 4 native cases fail |

## Review Rounds

| Round | Head | Verdict | Findings | What was done |
|---|---|---|---|---|
| 1 | `f6cb6f266` | Changes required | 1 blocker, 2 important, 3 minor | All accepted. See the first table below. |
| 2 | `d7a3110c4` | Changes required | 1 blocker, 4 minor | All accepted. See the second table below. |
| 3 | `24ad9191a` | Approved | 4 minor | See "Open Minor Findings". |

### Round 1

| Finding | Severity | Outcome |
|---|---|---|
| The retry read never ran for a real kickoff: a retry carries no bootstrap flag | Blocker | Fixed. The worker reads the transcript on a later attempt. A native test proves the retry's input on the real orchestration. |
| A lossy handoff after a recorded first attempt left a second record | Important | Fixed, with a native test of four lost connections. |
| No test on the real orchestration; a narrow test run | Important | Fixed. Two new test files and nine more existing files. The live-model suites stay for CI. |
| The read was described as the first records but returned the newest | Minor | Fixed. The read and its description now say newest. |
| A held session keeps the label `agent kickoff` | Minor | Documented. It needs an orchestration version. |
| The claim about outbox items was not exact | Minor | Corrected in the design spec. |

### Round 2

| Finding | Severity | Outcome |
|---|---|---|
| A repeat of a marked first message from the same sender was not recorded | Blocker | Fixed. A first attempt skips its record only with the three proofs. A native test sends the same message twice. |
| The emptiness check ignored a first prompt recorded as a system message | Minor | Fixed for a record with a sender or a client message id. A runtime note does not count. |
| The live-model suites must run on CI | Minor | Accepted. It is the first follow-up. |
| A comment overstated the failed-read fallback | Minor | Corrected. |
| A held session's label and marker | Minor | Documented, unchanged. |

## Open Minor Findings

The third review approved the change and listed four minor findings. None needed a code change before the pull request.

| Finding | Status |
|---|---|
| Ten runtime notes in a row can hide an older answer from the emptiness check | Open. Added to "What the fix does not cover". Only a label is wrong; nothing is lost or doubled. |
| The later-attempt detection is intricate | Open. Remove it when the orchestration keeps the flag on a retry. It is a follow-up. |
| The live-model suites still have to pass on CI | Open. Check before merge. |
| Known gaps that need an orchestration version | Open, documented. |

## Compatibility

No existing test was edited or deleted, and no existing surface changed. The change is additive.

| Rule | Result | How it was checked |
|---|---|---|
| No existing test, fixture, snapshot or helper edited or deleted | Holds. Test paths show five added files and nothing else. | `git diff --name-status origin/main...HEAD -- '*test*'` |
| No surface removed, renamed or changed in meaning | Holds. One new optional event field, `bootstrap: true`. Four new exports. | `git diff origin/main...HEAD -- packages/sdk/src packages/app/ui/core/src` |
| No SQL migration | Holds. No file under `packages/sdk/src/migrations` changed. | `git diff --stat origin/main...HEAD` |
| No orchestration file, version or frozen copy | Holds. No file under `packages/sdk/src/orchestration` changed. | `git diff --name-only origin/main...HEAD -- packages/sdk/src/orchestration` |
| No flag or setting | Holds | The same diff |
| `CHANGELOG.md` not edited | Holds | `git diff --name-only origin/main...HEAD -- CHANGELOG.md` |

The new exports are `isSessionOpeningPrompt`, `mayRerunOpeningPrompt` and `openingPromptRerunState` in the worker, and `isOpeningPromptMessage` in the UI core.

Rules relaxed for this change: None.

## Changelog entry

```markdown
### The chat pane shows a session's first prompt

A session that an agent, an agent definition or a Workflow starts now records
its first prompt as a `user.message` with its real sender and the marker
`bootstrap: true` (#513). Before, the worker recorded no bootstrap prompt, and
the transcript started at the agent's first answer. The portal and the
terminal draw the first prompt as one collapsed row named after its sender,
and the session dump prints it as `First prompt (<sender>)`. A retried first
turn and a lossy handoff leave one record. The same rule gives the marker to
an agent's plain message that is the first message of an empty session.
Sessions created before this release are unchanged. Runtime bootstrap prompts
(`Continue on <model>.`, wake-ups) stay unrecorded. No migration and no new
orchestration version.
```

## Follow-Ups

| Follow-up | Why |
|---|---|
| Check the live-model local suites on the pull request's CI before merge | They were not run on the dev pod |
| With the next orchestration version, keep the bootstrap flag on a retry and remove the worker's transcript reads | The detection is more than the issue needs once the flag is kept |
| With the same version, keep the real sender of a held kickoff and skip the hold path's second record | A held session shows the label `agent kickoff` |
| With the same version, correct two comments in `orchestration/queue.ts` and `orchestration/turn.ts` | They still say the worker records no bootstrap prompt |
| Give a system agent's `initialPrompt` a sender | Its first prompt is still not recorded |
| Check the first-prompt row once in a browser after release | The row is covered at the line-model level only |
| Look at the regeneration worker's read of its opening messages | From reading the code, not tested: with an after-sequence of 0 the read returns the newest events, not the first |

## Source References

| Claim | Where |
|---|---|
| The record step and the three helpers | `packages/sdk/src/session-proxy.ts`, functions `isSessionOpeningPrompt`, `mayRerunOpeningPrompt`, `openingPromptRerunState`, and the `promptRecords` block of `runTurn` |
| The marker on the chat message | `packages/app/ui/core/src/history.js`, function `buildChatMessage` |
| The first-prompt row | `packages/app/ui/core/src/selectors.js`, functions `isOpeningPromptMessage` and `buildChatMessageLinesUncached` |
| The dump label | `packages/sdk/src/session-dumper.ts`, case `user.message` |
| Review diffs of the three rounds | Session artifacts `issue-513-review-r1.diff`, `issue-513-review-r2.diff`, `issue-513-review-r3.diff` |
