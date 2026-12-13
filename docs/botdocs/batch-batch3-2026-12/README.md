# Batch 3 (`batch3-2026-12`): eight fixes in one pull request

| Item | Value |
| --- | --- |
| Repository | `microsoft/PilotSwarm` |
| Combined branch | `waldemort/batch3-2026-12` |
| Base (`origin/main`) | `e72cfe00e24789d31ffe01a3d436da98e38e20dc` (0.8.25) |
| Pull requests merged | 8: `#510`, `#511`, `#514`, `#523`, `#522`, `#524`, `#521`, `#508` |
| Pull requests left out | 2: `#525` (issue `#520`) and `#519` (issue `#516`), see "Excluded pull requests" |
| How to merge | As a squash commit. The branch holds a revert of pull request `#519`. |
| Release note | Stop every worker, deploy, then start them, because of orchestration 1.0.88. |
| Full test run | No test fails because of the batch. 4 tests fail on PostgreSQL for other reasons, none on HorizonDB. See [all-providers-report.md](all-providers-report.md). |

This batch combines eight pull requests into one. Each pull request fixes one GitHub issue.
Every merged pull request keeps its behavior, its tests and its documents.
Two pull requests, `#525` and `#519`, are left out. Each of them makes one existing test fail.

Merge the batch pull request as a squash commit. The branch holds a revert of pull request `#519`.
A merge commit would need a revert of that revert before `#519` can merge later.

## Open points for the owner

These points need a decision or a look from @affandar. None of them blocks the build.

| # | Point | What it means | What this batch did |
| --- | --- | --- | --- |
| 1 | Issue `#520` is left out | Pull request `#525` makes one existing test fail. The reason is in "Excluded pull requests". | Left `#525` open and unchanged. It can follow as its own pull request once the test line is decided. |
| 2 | Issue `#516` is left out | Pull request `#519` makes one existing test fail. The full all-providers run found it. The reason is in "Excluded pull requests". | Reverted its merge on the branch. Left `#519` open and unchanged. It can follow as its own pull request once the test line is decided. |
| 3 | Issue `#317`: the lock of the filesystem session store | Another worker takes the lock over after 60 seconds, also from a holder that still runs. A stalled old-format write can then replace a versioned save. The lock is older than pull request `#508`. The blob store, which production uses, is not affected. | Not fixed, as instructed. It is open decision OD-1 in the issue's design document. |
| 4 | Issue `#513`: a first turn that runs again is detected in a temporary way | The worker reads the transcript to see that a first prompt was already recorded. The lasting fix is a flag that the orchestration keeps. | Kept the temporary detection. The flag belongs in the next orchestration version. |
| 5 | Issue `#518` edits two existing tests | The owner allowed the edit and asked to review it. | Listed both tests in "Existing tests changed (for owner review)". |
| 6 | The blob store tests against real Azure storage did not run | The dev workspace has no Azure storage account for tests. The conditional old-format upload of `#508` ran against an in-memory container that enforces the same conditions. | Listed `npm run test:local:snapshot-blob` as not run. Nothing was faked. |
| 7 | The turn consistency model describes main, not the merged code | The model of `#507` has switches for three changes of this batch. Its default cases keep those switches off. | Ran all 184 cases as written. The re-bind to the merged code is a follow-up, see "Formal models". |
| 8 | The audit of the combined change did not finish | One audit round started. The auditor's model was rate-limited and gave no verdict. It reported no finding. | Published without that audit, as the batch workflow decided. Each merged pull request passed its own review rounds before this batch. |

## Upgrade

**Stop every worker, deploy, then start them. Do not roll the workers.**

| Change | Effect on an upgrade |
| --- | --- |
| Session orchestration 1.0.88 | New sessions start at 1.0.88. A worker of 0.8.25 does not have it. Version 1.0.87 is frozen and stays registered for replay. |
| Child limit of 100 | No child is stopped or deleted. A session that already holds 100 or more children that have not ended is refused at its next spawn. |

Issues `#466`, `#193`, `#515` and `#517` change the orchestration. They share one new version, 1.0.88. There is no 1.0.89.

## Key terms

| Term | Meaning |
| --- | --- |
| Intermediate PR | The pull request that one issue-to-pr run opened for one issue. This batch merges them into one pull request. |
| Session | One conversation with an agent. A worker runs each prompt of a session as a turn. |
| Orchestration version | The version of the durable program that drives a session's turns. An old version stays in the code so that running sessions can replay. |
| Snapshot | The saved copy of a session's folder in the snapshot store. A versioned snapshot carries a version number. An old-format (legacy) snapshot does not. |
| TLA+ and TLC | TLA+ is a language for models of concurrent systems. TLC is the tool that checks every state of a model. |
| Promise | A property that a model must keep, written as a promise to the user. |
| Expected violation | A case that must fail. It models old code or a removed protection, and proves that the model can see the fault. |

## Included issues

| Issue | Title | Intermediate PR | Documents | What changed |
| --- | --- | --- | --- | --- |
| `#193` | Session delete reports "Session deleted" even when the delete step fails | `#511` | [design](../issue-193/design-spec.md) · [impl](../issue-193/impl-spec.md) · [test](../issue-193/test-spec.md) · [report](../issue-193/implementation-report.md) | The delete step retries temporary database errors. A delete that still fails is reported as an error, with state `failed`. |
| `#317` | Blob store: a failed snapshot probe lets legacy dehydrate/checkpoint overwrite a versioned snapshot | `#508` | [design](../issue-317/design-spec.md) · [impl](../issue-317/impl-spec.md) · [test](../issue-317/test-spec.md) · [report](../issue-317/implementation-report.md) | The idle cleanup skips a session whose stored snapshot it cannot read. An old-format save is conditional. Every local folder is moved away before it is deleted. It adds the `SnapshotStore` model. |
| `#466` | Exhausting MAX_RETRIES in handleGenericRetry omits blockedError, resets session status/CMS row to idle, and leaves parent sessions unnotified | `#510` | [design](../issue-466/design-spec.md) · [impl](../issue-466/impl-spec.md) · [test](../issue-466/test-spec.md) · [report](../issue-466/implementation-report.md) | A prompt that fails three times leaves the session in `error`, records one error event and tells the parent. It opens orchestration 1.0.88. |
| `#507` | Build one comprehensive TLA+ model of turn consistency across runtime memory, worker disk, blob store and CMS under network and worker failures | `#514` | [model guide](../../formal/session-consistency/README.md) · [promises](../../formal/session-consistency/promises.md) · [plain-English version](../../formal/session-consistency/TurnConsistency.plain.md) · [code map](../../formal/session-consistency/CORRESPONDENCE-e5785173.md) · [review log](../../formal/session-consistency/REVIEW.md) | A TLA+ model with its promises, 184 TLC cases, a code map and tests for four findings. No product behavior changes. |
| `#513` | Chat pane: always show a session's first prompt (bootstrap prompts are never recorded) | `#523` | [design](../issue-513/design-spec.md) · [impl](../issue-513/impl-spec.md) · [test](../issue-513/test-spec.md) · [report](../issue-513/implementation-report.md) | The first prompt of a session that an agent or a Workflow starts is recorded once and shown as the first row. |
| `#515` | spawn_agent: the 50-child limit counts different children in the orchestration and inside the turn | `#522` | [design](../issue-515/design-spec.md) · [impl](../issue-515/impl-spec.md) · [test](../issue-515/test-spec.md) · [report](../issue-515/implementation-report.md) | One rule counts every child that has not ended. The limit goes from 50 to 100. |
| `#517` | An interrupted wait is always resumed, so a finished session takes one more turn and answers twice | `#524` | [design](../issue-517/design-spec.md) · [impl](../issue-517/impl-spec.md) · [test](../issue-517/test-spec.md) · [report](../issue-517/implementation-report.md) | Orchestration 1.0.88 drops a leftover wait when no child and no Workflow is left to wait for. |
| `#518` | Copilot SDK 2: image attachments are dropped as no_vision_support when a session runs on its own GitHub token | `#521` | [design](../issue-518/design-spec.md) · [impl](../issue-518/impl-spec.md) · [test](../issue-518/test-spec.md) · [report](../issue-518/implementation-report.md) | On Copilot SDK 2 the image check asks with the session's own token. A failed check is reported as a failed check. |

Pull request `#514` has no `docs/botdocs` folder. Its documents are the model's own files, linked above.
Pull requests `#508` and `#514` were written by Blackfinger child sessions, not by issue-to-pr runs.

## What went wrong, and what each fix does

| Issue | What went wrong for the user or the caller | What the fix does |
| --- | --- | --- |
| `#193` | A caller that deleted a session was told "Session deleted" even when the database delete failed. The session stayed in the list. | The delete is tried again on a temporary database error. The caller hears "Session deleted" only after the delete worked, and an error otherwise. |
| `#317` | After a storage error, an idle worker could save an old copy of a session over a newer one. A half-deleted local folder could also be trusted later. The session lost its newest turns with no notice. | The idle cleanup leaves a session alone when it cannot read the stored copy. An old-format save writes only over the copy that it checked. A folder is moved away by one rename before it is deleted. |
| `#466` | When a prompt failed three times, the session went back to idle and showed no error. A parent agent waited with no notice. | The session stays in the error state, with one lasting error event for that prompt. The parent gets a failure notice. |
| `#507` | No single model checked that the five copies of a session's state stay consistent when calls fail and workers die. | The batch adds that model, its cases and tests for four of its findings. Product behavior does not change. |
| `#513` | When an agent or a Workflow started a session, the chat pane did not show what the session was asked to do. | The first prompt is recorded once, with its real sender, and shown as the first row. |
| `#515` | A session could pass its child limit, because idle children did not count inside a turn. | Every child that has not ended counts, on every path, with one refusal text. The limit is 100. |
| `#517` | A session that had given its final answer took one more turn later and answered twice. | The leftover wait is dropped when nothing is left to wait for. |
| `#518` | With Copilot SDK 2, a session on its own GitHub token lost every image attachment. | The image check uses the session's own token. A check that fails is reported as failed, not as "no image support". |

## Rules relaxed

The owner, Affan Dar, relaxed these rules for these issues only (dates in PST). Every other rule stays strict.
Issues `#317`, `#507` and `#513` relaxed no rule. Issue `#517` was allowed an existing-test edit and used none.

| Issue | Rule | Exactly what was touched | Approval |
| --- | --- | --- | --- |
| `#466` | `orchestration-version` | Froze 1.0.87 in `packages/sdk/src/orchestration_1_0_87/` and opened 1.0.88. Added `packages/sdk/test/unit/orchestration-freeze-1-0-87.test.mjs`. Updated `orchestration-version.ts`, `orchestration-registry.ts`, `orchestration.ts`, `orchestration/index.ts` and `docs/developer/legacy-orchestration-build.md`. | 2026-12-11 |
| `#466` | `existing-test-edit` | Version pins and registry lists only, in 14 files: `workflow-intake-native-fixture.js`, `orchestration-older-versions-compat.test.js`, `orchestration-retired-versions.test.js`, `orchestration-workspace-compat.test.js`, `workflow-full-engine-sessions.test.js`, `orchestration-freeze-1-0-82.test.mjs`, `orchestration-freeze-1-0-84.test.mjs`, `orchestration-freeze-1-0-85.test.mjs`, `orchestration-freeze-1-0-86.test.mjs`, `orchestration-intake-1-0-83.test.mjs`, `orchestration-registry-modules.test.mjs`, `orchestration-retired-versions.test.mjs`, `workflow-intake-activities.test.mjs`, `workflow-milestone-worker.test.mjs`. | 2026-12-11 |
| `#193` | `orchestration-version` | Changes 1.0.88, which `#466` opened: `orchestration/agents.ts`, `orchestration/index.ts`, `session-proxy.ts` and `client.ts`. | 2026-12-11 |
| `#193` | `existing-test-edit` | None. The base branch of `#466` already updated the version pins. | 2026-12-11 |
| `#515` | `orchestration-version` | Changes 1.0.88 in place: `MAX_SUB_AGENTS` from 50 to 100 in `orchestration/state.ts`, and the refusal text in `orchestration/agents.ts`. No frozen version is touched. | 2026-12-12 21:09 |
| `#515` | `existing-test-edit` | Six files: `workflow-child-budget.test.mjs`, `workflow-scripts-gate.test.mjs`, `child-lifecycle-parent-view.test.js`, `workflow-start-limits.test.js`, `workflow-child-spawn-store.test.js`, `workflow-start-review.test.js`. The edits are the limit (50 to 100, 49 to 99), the counted child states and the refusal text. | 2026-12-12 21:09 |
| `#515` | `documented-limit` | The child limit goes from 50 to 100 in `docs/user-guide/workflows.md`, `docs/architecture/system.md`, `docs/architecture/orchestration/design.md` and the Workflow skills `workflow-limits` and `workflow-patterns`. | 2026-12-12 21:09 |
| `#517` | `orchestration-version` | Changes 1.0.88 in place: `orchestration/queue.ts`, `orchestration/turn.ts` and `types.ts`. No frozen version is touched. | 2026-12-12 21:09 |
| `#518` | `existing-test-edit` | Exactly two tests in `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs`. See the next section. | 2026-12-12 22:09 |

## Existing tests changed (for owner review)

Issue `#518` changes two tests in `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs`.
Both tests keep their three original assertions for Copilot SDK 1, in an `else` branch.
For Copilot SDK 2 they assert the new behavior: one shared runtime, and a model list read with the session's own token.

| Test | Old assertion (still used for SDK 1) | New assertion for SDK 2 | Reason |
| --- | --- | --- | --- |
| `#396: cold vision lookup without workspaceRoot reuses a started same-credential runtime and keeps per-user tokens isolated` | The lookup starts a second runtime, and the last call is `listModels:runtime2`. | The lookup stays on one runtime, calls `rpc.models.list` with the user's token, and gets that account's list. | SDK 2 serves every token from one shared runtime. A second runtime is the SDK 1 design. |
| `#396 (review R1): getOrCreate runtime-loss teardown bounds hung disconnect and BYOK-detection throw preserves per-user token` | The per-user token leads to a second runtime, and the last call is `listModels:runtime2`. | The per-user token is kept, and the lookup calls `rpc.models.list` with it on the one runtime. | The same reason. The test still proves that the token survives the thrown error. |

## Flagged test-file edits

The compatibility check lists every existing test, fixture or test helper that lost a line.
The command was `git diff --numstat --diff-filter=MDRT -M origin/main...HEAD`.
It flags 20 files. Each hunk was read. Every edit is one that a relaxed rule above allows.

| Files | Issue | What the edit is |
| --- | --- | --- |
| The 13 version-pin files of `#466` named above (`orchestration-retired-versions.test.js` has no deleted line) | `#466` | `1.0.87` becomes `1.0.88` as the latest version, and `1.0.87` joins the lists of older versions. |
| `workflow-child-budget.test.mjs`, `workflow-scripts-gate.test.mjs`, `child-lifecycle-parent-view.test.js`, `workflow-start-limits.test.js`, `workflow-child-spawn-store.test.js`, `workflow-start-review.test.js` | `#515` | The limit, the counted child states and the refusal text. |
| `teardown-deadlines-and-idle-residuals.test.mjs` | `#518` | The two tests of the section above. |

No other existing test, fixture, snapshot or helper has an edited or deleted line.

## How the branches were combined

The branch starts at `origin/main` and merges each pull request branch with `git merge --no-ff`.

| Step | Pull request | Issue | Result |
| --- | --- | --- | --- |
| 1 | `#510` | `#466` | Clean merge. |
| 2 | `#511` | `#193` | Clean merge. The branch is stacked on `#466`, so `#466` went first. |
| 3 | `#514` | `#507` | Conflicts in `client.ts` and `orchestration/turn.ts`, resolved. |
| 4 | `#523` | `#513` | Clean merge. |
| 5 | `#522` | `#515` | Clean merge. |
| 6 | `#519` | `#516` | Clean merge. Reverted in step 10. |
| 7 | `#524` | `#517` | Clean merge. |
| 8 | `#521` | `#518` | Clean merge. |
| 9 | `#508` | `#317` | Merged last, as instructed. Conflicts in eight files, resolved. |
| 10 | `#519` | `#516` | The merge of step 6 is reverted with `git revert -m 1`, after all-providers run 1. The revert had no conflict. |

| Conflict | Files | How it was resolved |
| --- | --- | --- |
| `#507` against the `#466` chain | `packages/sdk/src/client.ts`, `packages/sdk/src/orchestration/turn.ts` | Pull request `#514` adds only `TLA+:` comments there. The chain's code is kept. Each comment sits on the line that now does the step it names. |
| `#317` against the comments of `#507` | `packages/sdk/src/blob-store.ts`, `session-store.ts`, `session-manager.ts` | The code of `#508` is kept. Both models' comments are kept. Eight comments of `#507` moved to the lines that replaced their old lines. |
| `#317` against the `#466` chain | `docs/formal/session-orchestration`: `README.md`, `cases.json`, `cases.tsv`, `SHA256SUMS` | The case lists are merged: 260 cases of the chain and 89 new `SnapshotStore` cases give 349. The checksum file was written again. |
| `#317` against `#507` | `CHANGELOG.md` | Both entries are kept. |

## Formal models

The batch touches two model folders. Every case of both folders ran on the combined head with TLC 2.19.
Each case has a limit of 2,400 seconds. A case counts only when it ends as its case list expects.

| Model folder | Cases | As expected | PASS | Expected violations | Timeouts | Longest case |
| --- | --- | --- | --- | --- | --- | --- |
| `docs/formal/session-orchestration` (22 models) | 349 | 349 | 141 | 208 | 0 | 600 seconds |
| `docs/formal/session-consistency` (`TurnConsistency`) | 184 | 184 | 53 | 131 | 0 | 708 seconds |

The models that the owner's instructions name:

| Model | Folder | Cases | As expected | PASS | Expected violations |
| --- | --- | --- | --- | --- | --- |
| `SnapshotStore` (issue `#317`) | `session-orchestration` | 89 | 89 | 48 | 41 |
| `OwnedRetry` (issue `#466`) | `session-orchestration` | 35 | 35 | 12 | 23 |
| `TimerInterrupt` (issue `#517`) | `session-orchestration` | 15 | 15 | 4 | 11 |
| The 19 other models of the folder | `session-orchestration` | 210 | 210 | 77 | 133 |
| `TurnConsistency` (issue `#507`) | `session-consistency` | 184 | 184 | 53 | 131 |

The `session-orchestration` folder holds the cases of both merged lines: 260 cases of the 1.0.88 chain and the 89 `SnapshotStore` cases.
The run used the code at merge commit `4298b88b`. Later commits change documents, and one reverts pull request `#519`.
Pull request `#519` touches no code that a model covers. The annotation checks ran again after the revert, with the same results.

| Check | Result |
| --- | --- |
| `docs/formal/session-consistency/check-annotations.py` | 118 rows with a comment, 118 comments in the code, 0 differences. |
| `SnapshotStore` comments against the branch of `#508` | 54 comments in 5 files. Same actions, same lines. |
| `OwnedRetry` and `TimerInterrupt` comments against the branch of `#517` | 3 and 4 comments. Same actions, same lines. |
| `TurnConsistency` comments against the branch of `#507` | 118 comments in 10 files. Same actions. Nine comments sit on the lines that replaced their old lines. |
| `check-packet.sh` in both folders | Passes: the case lists generate, and `SHA256SUMS` matches. |

The model of `#507` describes main at `e5785173`. It has a switch for each of three changes that this batch also merges.
Its default cases keep those switches off, so they still describe main.

| Change in this batch | Switch in the `TurnConsistency` model | Cases that already run with the switch on |
| --- | --- | --- |
| `#466`: a read no longer hides a final error | `F466` | `fix.f10-as-filed-with-466`, `find.f10b-after-466`, `find.f10c-read-race-after-466` |
| `#317`: the idle cleanup skips a session whose probe failed | `F317c` | `tc.sweep-probe-next` |
| `#317`: the old-format upload is conditional (finding F5) | proposed fix `cond-upload` | `fix.f5-cond-upload`, `fix.f5-new-session-cond-upload` |
| `#317`: the old-format restore swaps the folder in (finding F15) | proposed fix `legacy-swap` | `fix.f15-legacy-swap` |

Follow-up: bind the `TurnConsistency` model to the merged code. Turn these switches on by default and update the line numbers of its code map.

## Tests on the combined head

All tests ran on the dev workspace pod, on Node 24.22.1 and local PostgreSQL 16.15.
The full all-providers run also uses the live HorizonDB test cluster. Its report is [all-providers-report.md](all-providers-report.md).

### Full all-providers run 2 (head `02f91ea5`, the final code): no failure from the batch

| Provider | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | 5,087 | 5,056 | 4 | 27 |
| Live HorizonDB | 2,350 | 2,343 | 0 | 7 |

The run took 98 minutes. Its exit code is 1, because of the 4 failures on PostgreSQL. None comes from the batch.

| Failing tests | Provider | Cause | Evidence |
| --- | --- | --- | --- |
| `model-catalog-truth.test.js` (1 test) and `model-selection.test.js` (2 tests) | PostgreSQL | Fails on main too | The dev workspace's model catalog has no `claude-sonnet-5`. The same 3 tests fail with the same errors on a clean `origin/main`. |
| `cms-event-type-filter.test.js`, 1 test | PostgreSQL | The test environment | `could not open relation with OID ...`. A read of `pg_indexes` met an index drop of a parallel test. The file equals main and passes on three re-runs. |

The report has the command, the counts of every suite, the evidence and the skipped tests with their reasons.

### Full all-providers run 1 (head `c2919e6f`, with pull request `#519`): red

| Provider | Tests | Pass | Fail | Skipped |
| --- | --- | --- | --- | --- |
| Local PostgreSQL 16 | 5,089 | 5,055 | 7 | 27 |
| Live HorizonDB | 2,352 | 2,343 | 2 | 7 |

The run took 97 minutes. Its failures have four causes.

| Failing tests | Provider | Cause | Evidence |
| --- | --- | --- | --- |
| `client-session-subscription.test.js`, 2 tests | Both | The batch: pull request `#519` | See "Excluded pull requests". The merge is reverted. |
| `model-catalog-truth.test.js` (1 test) and `model-selection.test.js` (2 tests) | PostgreSQL | Fails on main too | The dev workspace's model catalog has no `claude-sonnet-5`. The same 3 tests fail with the same errors on a clean `origin/main`. |
| `workflow-migration-0089.test.js`, 1 test | PostgreSQL | The test environment | `could not resize shared memory segment ... No space left on device`. The pod's shared memory was full. The file passes on a re-run and on `origin/main`. |
| `workflow-release-features-real-model.test.js`, 1 test | PostgreSQL | The test environment | A live model did not call the tool in that run. The file passes on a re-run and on `origin/main`. |

### Checks after the revert of pull request `#519`

| Step | Command | Result |
| --- | --- | --- |
| Build, type check, privacy check | `npm run build`, `npm run lint`, `node scripts/check-repository-privacy.mjs` | Pass. |
| SDK unit tests | `npm run test:unit --workspace=pilotswarm-sdk` | 3,383 tests: 3,382 pass, 1 skipped, 0 fail. |
| SDK API tests | `npm run test:api --workspace=pilotswarm-sdk` | 64 tests: 64 pass. |
| App tests (host, CLI, web, UI, MCP) | `npm test --workspace=pilotswarm` | 2,555 tests: 2,533 pass, 22 skipped, 0 fail. |
| Seven local test files on PostgreSQL | `vitest run`: `client-session-subscription`, `tool-composition-historical` (the migration pin), `pg-migrator`, `cms-event-type-filter`, `cms-read-bounds.integration`, `session-proxy-events`, `opening-prompt-worker` | 7 files pass, 34 tests pass. |

Full all-providers run 2 then ran on the head after the revert. Its result is above.

### Targeted tests before the first full run (with pull request `#519`)

These ran on the nine-branch merge, before pull request `#519` was reverted.

| Step | Result |
| --- | --- |
| Targeted local tests on PostgreSQL, 63 files of `packages/sdk/test/local` | 62 files pass, 1 file skipped. 986 tests: 981 pass, 4 expected failures, 1 skipped, 0 fail. |

The 63 local files are every local test that the batch added or changed, and every local test that an issue's test specification names.
That list did not hold `client-session-subscription.test.js`, so the failure showed only in the full run.
The table below lists the tests that the owner's instructions name.

| Test file | What it covers | Result |
| --- | --- | --- |
| `snapshot-hostile-environment.test.js` | `#317`: lost replies, crashes between steps, a delete that stops part-way, a reaped hydrate | 24 tests pass. |
| `turn-lifecycle.test.js` | `#317`: the idle cleanup with a failed probe, beside the existing lifecycle tests | 36 tests pass. |
| `turn-consistency-findings.test.js` | `#507`: four findings of the model, each with a test that reaches the scenario and a test of the promise | 4 pass. 4 fail as expected (`it.fails`): findings F1, F2, F3 and F11 are open on main. |
| `snapshot-protocol-fs.test.js` | The snapshot conformance tests on the filesystem store | 13 tests pass. |
| `snapshot-protocol-blob.test.js` | The same conformance tests on the blob store, against real Azure storage (`npm run test:local:snapshot-blob`) | Not run. The dev workspace has no Azure storage account. The test skips with a notice. |
| `blob-store.test.js` | The blob store against fake blob clients | 10 tests pass. |
| `workflow-intake-adoption.test.js` | The existing test that pull request `#525` breaks | 8 tests pass without `#525`. |

Findings F2 and F11 are the two that issue `#520` fixes. Their tests stay `it.fails`, as pull request `#514` wrote them.

## Excluded pull requests

| Pull request | Issue | Reason |
| --- | --- | --- |
| `#525` | `#520` A refused resume ends in a lossy replay that deletes the session's intact stored snapshot | PR 525 makes one existing test fail (`workflow-intake-adoption.test.js`, case `lossy-fresh control`, line 298: expects model runs `[1, 2]`, gets `[2]`). The owner has not approved a change to that test. From reading the code, production behavior is the same; the test's session-manager double did not reset the folder on a first turn. |
| `#519` | `#516` getSessionEvents: after_seq 0 returns the newest page, not the first page | PR 519 makes one existing test fail (`client-session-subscription.test.js`, both cases of "shares one poll and cursor for ... subscribers, including reconnect", line 28: expects the first poll's position to be `[0]`, gets `[undefined]`). The owner has not approved a change to that test. The fix makes position 0 mean "the first page", so it changed the clients to send no position at the start. The test pins the old call. Migration 0110 of the session catalog (CMS) leaves the batch with it. |

The evidence for `#525` is three runs of its test file.

| Code | Result of `workflow-intake-adoption.test.js` |
| --- | --- |
| `origin/main` at `e72cfe00` | All 8 tests pass. |
| Pull request `#525` alone, at `b5fce699` | 2 of 8 tests fail, both `lossy-fresh control`, with the assertion above. |
| This batch without `#525` | All 8 tests pass. |

The ten-branch merge with `#525` is kept as a local branch and a bundle. It was never pushed.
Pull request `#525` stays open and unchanged.

The evidence for `#519` is four runs of its test file on local PostgreSQL 16.

| Code | Result of `client-session-subscription.test.js` |
| --- | --- |
| `origin/main` at `e72cfe00` | Both tests pass. |
| Pull request `#519` alone, at `79eefa18` | Both tests fail: `expected [ undefined ] to deeply equal [ +0 ]`. |
| This batch with `#519`, at `c2919e6f` (all-providers run 1) | Both tests fail the same way, on PostgreSQL and on HorizonDB. |
| This batch after the revert | Both tests pass. |

After the revert nothing of `#519` is left: no migration 0110, no `docs/botdocs/issue-516` folder, and the three clients send the position as on main.
Pull request `#519` stays open and unchanged.

## Issues not included

| Issue | Reason |
| --- | --- |
| `#402` Direct user turns can exhaust empty-response retries and appear idle without a reply | Part of `#402` is in pull request `#510`. The issue stays open: this batch says "Part of #402", not "Fixes". |
| `#520` | See "Excluded pull requests". |
| `#516` | See "Excluded pull requests". |
