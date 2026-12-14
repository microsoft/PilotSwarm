# Implementation Report: The Chat Pane Always Shows a Session's First Prompt

**Status:** Implemented, reviewed in three rounds, approved. Changed on 2026-12-13 after the audit of the batch 3 pull request: see "Change After the Batch Audit". **Repo:** `microsoft/PilotSwarm`. **Base:** `e72cfe00e24789d31ffe01a3d436da98e38e20dc` (`v0.8.25`). **Issue:** [#513](https://github.com/microsoft/PilotSwarm/issues/513). **Branch:** `waldemort/issue-513-chat-pane-always-show-a-session-s-first`.

A session that an agent, an agent definition or a Workflow starts now has its first prompt in its transcript. The worker records it once, with its real sender and a marker. The portal and the terminal draw it as the first row, and the session dump prints it.

The design is in [design-spec.md](design-spec.md), the steps in [impl-spec.md](impl-spec.md) and the tests in [test-spec.md](test-spec.md).

## What Changed and Why

| Area | Change | Why |
|---|---|---|
| Worker, `session-proxy.ts` | The turn records a bootstrap prompt that carries a sender, as `user.message` with that sender and `bootstrap: true` | The worker skipped every bootstrap prompt, so the transcript started at the first answer |
| Orchestration 1.0.88, `orchestration/turn.ts`, `state.ts`, `queue.ts` | Every attempt of a prompt keeps its bootstrap flag. A later attempt of an opening prompt carries `promptRecorded` once a record step confirmed the record. | A later attempt reached the worker with no flag, as an ordinary message does |
| Worker, `session-proxy.ts` | A later attempt of the opening prompt gives its record to turn start, unless it carries `promptRecorded`. The worker reads no transcript. | Turn start writes a record without ids once for each turn, and a returned error starts a new turn |
| Worker, `session-proxy.ts`, `types.ts` | An error result and a gate's wait say whether the opening prompt's record exists (`promptRecorded`) | The orchestration must not take a returned attempt for a recorded prompt |
| Orchestration 1.0.88, the hold path | The record of a kickoff that a gate holds has its sender and the marker. The hold path writes it only when no record exists. | It had the label `agent kickoff` and no marker. A gate on a later attempt lost the record or wrote it twice. |
| UI, `history.js` | The chat message carries the marker | The selector needs it to tell the first prompt from a later message |
| UI, `selectors.js` | A marked message from an agent or the system is one collapsed row, named after its sender | An agent's message was a call row, which the portal folds into an activities bar |
| Dump, `session-dumper.ts` | A marked message prints as `First prompt (<sender>)` | The dump printed every prompt as a user's |
| Docs, `portal.md` | One sentence in the sub-agent walk-through | The child's pane now starts with its task |

The worker decides in this order.

| Attempt | What the worker checks | Result |
|---|---|---|
| The flag and a sender, no `promptRecorded` | Nothing more | Gives the marked record to turn start. Turn start writes it on the turn's first start only. |
| The flag and a sender, with `promptRecorded` | Nothing more | Gives no prompt record |
| Every other case | Nothing | Acts as before: a first attempt records the prompt, a retry does not |

The first version of this change read the transcript to place a later attempt. "Change After the Batch Audit" says why that rule was removed.
"Change After the Review of the Delta" says how the bit is set, and what the hold path does with it.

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
| Ten runtime notes in a row can hide an older answer from the emptiness check | Closed on 2026-12-13. The emptiness check is removed. |
| The later-attempt detection is intricate | Closed on 2026-12-13. The orchestration keeps the flag, and the detection is removed. |
| The live-model suites still have to pass on CI | Open. Check before merge. |
| Known gaps that need an orchestration version | Two are closed on 2026-12-13. The others are in the design spec, "What the fix does not cover". |

## Compatibility

No existing test was edited or deleted, and no existing surface changed. The change is additive. The table below is the state at the third review. "Change After the Batch Audit" lists what the later change adds.

| Rule | Result | How it was checked |
|---|---|---|
| No existing test, fixture, snapshot or helper edited or deleted | Holds. Test paths show five added files and nothing else. | `git diff --name-status origin/main...HEAD -- '*test*'` |
| No surface removed, renamed or changed in meaning | Holds. One new optional event field, `bootstrap: true`. Four new exports. | `git diff origin/main...HEAD -- packages/sdk/src packages/app/ui/core/src` |
| No SQL migration | Holds. No file under `packages/sdk/src/migrations` changed. | `git diff --stat origin/main...HEAD` |
| No orchestration file, version or frozen copy | Holds. No file under `packages/sdk/src/orchestration` changed. | `git diff --name-only origin/main...HEAD -- packages/sdk/src/orchestration` |
| No flag or setting | Holds | The same diff |
| `CHANGELOG.md` not edited | Holds | `git diff --name-only origin/main...HEAD -- CHANGELOG.md` |

At the third review the new exports were `isSessionOpeningPrompt`, `mayRerunOpeningPrompt` and `openingPromptRerunState` in the worker, and `isOpeningPromptMessage` in the UI core. The later change removes the second and the third.

Rules relaxed for this change: none at the third review. The later change uses `orchestration-version`; see the design spec, "Rules relaxed for this change".

## Changelog entry

```markdown
### The chat pane shows a session's first prompt

A session that an agent, an agent definition or a Workflow starts now records
its first prompt as a `user.message` with its real sender and the marker
`bootstrap: true` (#513). Before, the worker recorded no bootstrap prompt, and
the transcript started at the agent's first answer. The portal and the
terminal draw the first prompt as one collapsed row named after its sender,
and the session dump prints it as `First prompt (<sender>)`. The first prompt
has one record, however many attempts its turn takes, except in three cases of
a prompt that a budget or workspace gate holds. The design document
(`docs/botdocs/issue-513/design-spec.md`) names them. Orchestration 1.0.88
keeps the bootstrap flag on a retry and on the fresh attempt after a lossy
handoff, and the worker reads no transcript. One bit, `promptRecorded`, says
that a record step wrote the record: the turn activity's result sets it, and
the next attempt carries it. A budget or workspace gate that holds a kickoff
records it with its sender and the marker, and only when no record exists.
Sessions created before this release are unchanged: an opening prompt whose
retry orchestration 1.0.87 or older built can miss its row or show twice.
Runtime bootstrap prompts (`Continue on <model>.`, wake-ups) stay unrecorded.
```

## Change After the Batch Audit

An independent audit of the batch 3 pull request read the transcript rule and reported two faults. The owner, Affan Dar, chose the lasting fix on 2026-12-13 08:14 PST: the orchestration keeps the flag, in 1.0.88.

| Fault of the transcript rule | Example |
|---|---|
| A real repeat of the opening prompt was not recorded | The kickoff is recorded. Another prompt loses its connection four times, and no turn starts after its handoff. The first sender repeats the kickoff's text. The worker took it for a fresh attempt. |
| The opening prompt was recorded twice | The kickoff is recorded and loses its connection four times. The transcript read fails at the fresh attempt. The worker recorded the prompt again. |

| What changed | Where |
|---|---|
| A retry keeps its prompt's `bootstrap` flag, after a thrown attempt and after a returned error | `orchestration/turn.ts`, `retryContinueOverrides` |
| A later attempt of an opening prompt carries `promptRecorded` once a record step confirmed the record | `orchestration/turn.ts`, `orchestration/state.ts` (`OwnedRetry`), `orchestration/queue.ts` |
| The worker's rule for a later attempt; the transcript helpers are removed | `session-proxy.ts` |
| The hold path's record of a kickoff has its sender and the marker | `orchestration/turn.ts`, `stashBudgetRefusedPrompt` |
| Two comments that said the worker records no bootstrap prompt | `orchestration/queue.ts`, `orchestration/turn.ts` |
| A new model, `OpeningPrompt`, with 12 cases (25 after the review of the delta) | `docs/formal/session-orchestration` |

`promptRecorded` is one new optional field on the existing turn activity's input. Only a prompt with the bootstrap flag and a sender gets it, so the retry of any other prompt keeps its input.
"Recorded once" cannot hold without it: a returned error raises the turn number, and turn start then writes a record without ids again.
The orchestration cannot learn from a thrown attempt whether the record was written. A thrown attempt keeps the turn number, and turn start writes the record once for that turn.

The table below is the state at commit `ea435651b`. The next section lists what changed after it.

| Tests | Passed | Failed | Before this change (`9f31fc9b`) |
|---|---|---|---|
| `test/local/opening-prompt-record.test.js` | 30 | 0 | 10 of the 30 cases fail, the two audit cases among them |
| `test/local/opening-prompt-native.test.js`, on 1.0.83 and on 1.0.88 | 10 | 0 | The 1.0.88 cases fail on the attempt inputs |
| `test/local/opening-prompt-held.test.js` | 4 | 0 | 2 fail: the label, and no marker |
| `test/local/opening-prompt-worker.test.js` | 2 | 0 | 2 pass |
| `ui/core/test/opening-prompt-row.test.mjs` and `test/unit/session-dumper-opening-prompt.test.mjs` | 12 | 0 | 12 pass |

The batch document lists the wider test runs and the model run on the batch head.

| Surface | Effect of the later change |
|---|---|
| Orchestration | 1.0.88 changes in place. No frozen version changes. There is no 1.0.89. |
| Turn activity input | One new optional field, `promptRecorded: true` |
| Worker exports | `mayRerunOpeningPrompt` and `openingPromptRerunState` are removed. Both were new in this change and never released. |
| Existing tests | None edited. The tests that this change added are updated. |
| A plain first message of an agent | It no longer gets the marker. Only a kickoff has it. |

## Change After the Review of the Delta

A second independent review read the change of the section above, at head `1dd04397`. It reported two blockers for this issue.
The coordinator ruled that both must be fixed: the owner asked for the lasting fix.

| Fault at `1dd04397` | Example | Result |
|---|---|---|
| A returned error set the bit | Attempt 1 cannot get the session lock, and returns an error before its turn start. The retry carries `promptRecorded`. | The retry records nothing. The session has no first-prompt row. |
| The workspace hold took every retry for recorded | Attempt 1 throws before its turn start. The folder is gone for the retry. | The hold path writes no record. The session has no first-prompt row. |
| The workspace hold recorded a fresh attempt again | The kickoff is recorded and loses its connection four times. The folder is gone for the fresh attempt. | Two records of the prompt. |
| The budget hold always recorded | Attempt 1 records the prompt and fails. The budget runs out before the retry. | Two records of the prompt. |

The fix has one rule: the bit means that a record step confirmed the record. Turn start and the hold path are the two record steps, and both read the bit.

| What changed | Where |
|---|---|
| The turn's result says whether the opening prompt's record exists: on an error, and on a gate's wait | `session-proxy.ts`, `withOpeningRecord`; `types.ts`, `PromptRecordedCarrier` |
| An attempt that ends before its turn start reads the session row: did this turn number already start? | `session-proxy.ts`, `withOpeningRecord` |
| The retry of a returned error gets the result's bit, never a bit of its own | `orchestration/turn.ts`, `handleTurnResult`, case `error` |
| The hold path writes an opening prompt's record only when the refused attempt's result has no bit | `orchestration/turn.ts`, `heldPromptRecorded`, `holdForWorkspace`, the budget hold |
| The model has an error before turn start, both gates, and the 1dd04397 rules as a comparison mode | `docs/formal/session-orchestration/OpeningPrompt.tla`, 25 cases |

The model found one more trace on the first form of this fix. That form read the session row only for a gate's wait.

| Step | What happens | State after it |
|---|---|---|
| 1 | Attempt 1 starts turn 0. Turn start writes the record. The attempt then throws. | One record. The orchestration got no result, so the bit is not set. |
| 2 | The retry cannot get the session lock. It returns an error before its turn start. | The turn number is 1. With the first form, the bit stays unset. |
| 3 | The second retry starts turn 1 with no bit. Turn start writes the record again. | Two records (wrong). |
| 2, fixed | **The retry reads the session row: turn 0 already started. Its result carries the bit.** | The turn number is 1, and the bit is set. |
| 3, fixed | The second retry carries the bit, and gives no prompt record. | One record (right). |

| Tests | Passed | Failed | Before this change (`1dd04397`) |
|---|---|---|---|
| `test/local/opening-prompt-gates.test.js`, new, on the real orchestration | 5 | 0 | The 4 cases written first fail. The fifth is the trace above. |
| `test/local/opening-prompt-held.test.js` | 21 | 0 | 7 of the first 20 cases fail |
| `test/local/opening-prompt-record.test.js` | 30 | 0 | 30 pass |
| `test/local/opening-prompt-native.test.js`, on 1.0.83 and on 1.0.88 | 10 | 0 | 10 pass |
| `test/local/workflow-intake-orchestration.test.js`, an existing test that pins an owed retry's fields | 10 | 0 | 10 pass |

| Surface | Effect of this change |
|---|---|
| Turn activity result | One new optional field, `promptRecorded: true`. Only an error result or a gate's wait of an opening prompt's attempt has it. |
| Database reads | One read of the session row, when an opening prompt's attempt ends before its turn start |
| Orchestration | 1.0.88 changes in place. No frozen version changes. There is no 1.0.89. |
| Existing tests | None edited |

Three cases of the hold path stay open. They are in the design spec, "What the fix does not cover", as hold cases (a) to (c).

| Case | Result | Why it is open |
|---|---|---|
| (a) The hold's event write fails | No record | The writer is best-effort. A third review found the case at head `dafe988f`. |
| (b) The hold activity's reply is lost after its write, and the activity runs again | Two records | The write has no key that the catalog can deduplicate. |
| (c) An abandoned attempt starts its turn after the hold's write | Two records | It needs a worker that lost its session lock and still runs. The model does not cover it. |

An ordinary held prompt on main behaves the same in each case. The follow-up is one confirmed, idempotent write for held prompts.

## Follow-Ups

| Follow-up | Why |
|---|---|
| Check the live-model local suites on the pull request's CI before merge | They were not run on the dev pod |
| Let the catalog deduplicate the hold path's write | An activity whose reply is lost runs again and writes the held record twice. It holds for every held prompt. |
| Give a system agent's `initialPrompt` a sender | Its first prompt is still not recorded |
| Check the first-prompt row once in a browser after release | The row is covered at the line-model level only |
| Look at the regeneration worker's read of its opening messages | From reading the code, not tested: with an after-sequence of 0 the read returns the newest events, not the first |

## Source References

| Claim | Where |
|---|---|
| The record step and its helper | `packages/sdk/src/session-proxy.ts`, function `isSessionOpeningPrompt`, and the `promptRecords` block of `runTurn` |
| The flag and `promptRecorded` on a later attempt | `packages/sdk/src/orchestration/turn.ts`, `retryContinueOverrides` and `RetryContext`; `packages/sdk/src/orchestration/state.ts`, `OwnedRetry` |
| The result field and the session-row read | `packages/sdk/src/session-proxy.ts`, `withOpeningRecord` and `isOpeningPromptAttempt`; `packages/sdk/src/types.ts`, `PromptRecordedCarrier` |
| The hold path's rule | `packages/sdk/src/orchestration/turn.ts`, `heldPromptRecorded`, `holdForWorkspace` and the budget hold in `handleTurnResult` |
| The marker on the chat message | `packages/app/ui/core/src/history.js`, function `buildChatMessage` |
| The first-prompt row | `packages/app/ui/core/src/selectors.js`, functions `isOpeningPromptMessage` and `buildChatMessageLinesUncached` |
| The dump label | `packages/sdk/src/session-dumper.ts`, case `user.message` |
| Review diffs of the three rounds | Session artifacts `issue-513-review-r1.diff`, `issue-513-review-r2.diff`, `issue-513-review-r3.diff` |
