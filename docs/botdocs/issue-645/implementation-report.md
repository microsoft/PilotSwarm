# Issue 645: Implementation Report

- **Issue:** `#645`, the portal sends a waiting prompt again about 100 times a second while the network is down
- **Base commit:** `b3f31aa7f` (`origin/main`)
- **Product commit:** `00587bf46`
- **Owner:** `@affandar`

## What Changed and Why

A prompt that could not be sent was tried again 10 ms after each failure, without end.
The portal now waits 1, 2, 4, 8, 16 and then 30 seconds between the tries, for each session on its own.
A waiting prompt goes out at once when the browser is online, the tab is visible, or the user sends another prompt.
A prompt that the server refuses for good is tried once and stays as "Not delivered" with the reason.
In Master of Agents, the main chat holds one timer for all panes of a session.

| Metric | Value |
|---|---|
| Product diff | `+96 / -73` lines in 4 files |
| New test files | 2, with 34 unit tests and 11 browser tests |
| Changed lines in existing tests | 0 |
| Tries in 60 seconds | 6,001 before, 6 after |
| Start files of the portal | 1,828,288 bytes before, 1,829,564 after. The limit is 1,850,000. |

## Deviations from the First Version

The first version was built on top of pull request 634.
That pull request holds prompts for a new sign-in and is a separate change.
This version stands on `main` alone and copies no line of it.

| Place | Problem without pull request 634 | Solution |
|---|---|---|
| Stop of the portal | A waiting try was still sent once after the stop. | `stop` ends the waiting timers. |
| Hidden pane that reads the session late | It started a second timer for the same prompt. | The pane plans its tries through the main chat, also after it is hidden. |
| Hidden pane whose load ends late | Its old copy of a settled prompt came back and was sent again. | The handover between panes is removed. A pane shares the list of the main chat from the start. |
| Wait after a receipt | The next new prompt started with the longer wait. The first version has this fault too. | Only a prompt that was tried before makes the wait longer. |
| New prompt behind a waiting one | After a receipt or a cancel it waited up to 30 seconds more. | It goes out at once. |
| Pane that could not load and is hidden during an upload | The pane was disconnected too early. A failed send was never tried again. | A failed load keeps the pane connected. Hiding waits for every send under way. |
| 404 | The first version ended the tries, because pull request 634 does so. | The portal waits and tries again, until it learns that the session is gone. |

## Review Rounds

An independent reviewer of another model family read the final diff in three rounds, without write access.

| Round | Verdict |
|---|---|
| 1 | Not ready |
| 2 | Not ready |
| 3 | Not ready. After two checks of the corrections: ready, for `00587bf46` |

| Round | Weight | Finding | What was done |
|---|---|---|---|
| 1 | Major | A late load of a hidden pane sends a refused prompt again. | Reproduced in a browser test and fixed. |
| 1 | Minor | A receipt does not reset the wait. | Fixed, with a unit test. |
| 1 | Minor | A session that leaves the list while another is open keeps its timer until it fires. | Left. Nothing is sent, and the timer lasts at most 30 seconds. |
| 1 | Minor | A stop during the start can leave the new `online` listener. | Left. `main` has the same race for the listener beside it. After a stop it plans nothing. |
| 1 | Minor | Some unit tests do not isolate their branch. | Left. The browser tests send through the composer. |
| 2 | Major | The second caller of the handover can bring back an old prompt after a slow answer to a question. | Not reproduced, but sound in the code. The handover is removed, so the path is gone. |
| 2 | Minor | The reset after a receipt misses a prompt that is sent before the old timer ends. | Fixed. The unit test now covers this order. |
| 3 | Major | A failed load disconnects a pane that is hidden later, while an image uploads. The prompt is lost after one failed send. | `main` does not have it. Reproduced in two browser tests and fixed. |
| 3 | Minor | A new prompt waits for the old timer after a receipt of the prompt before it. | Fixed, with three unit tests. |
| 3 | Minor | A send can start after a stop when an image upload ends then. | Left. `main` has it too. |
| 3, first check | Minor | A late receipt in a hidden pane shortens the wait of a newer prompt. | Fixed, with a unit test. |
| 3, first check | Minor | A late failure of a settled pane prompt makes one try of a newer prompt early. | Left. No prompt is lost or doubled. |
| 3, first check | Minor | The list of old sends of a cached pane grows. | Fixed. |
| 3, second check | Minor | A receipt arrives before its own send ends. The prompt behind it waits for that send. | Left. `main` has it too. |

## Compatibility

No existing test was edited or deleted.
No SQL migration, orchestration version or formal model changed.
Message ids, the order of prompts and the 10 ms of a normal send are unchanged.

```bash
# Only the two new test files appear:
git diff --name-status origin/main...HEAD -- "packages/app/*/test/*"

# Nothing appears:
git diff --name-status origin/main...HEAD -- "*migration*" "*orchestration*" docs/formal
```

## Test Results

The runs used Node 24.22.1 on `00587bf46`.

| Suite | Result |
|---|---|
| Web build, lint and repository privacy check | pass |
| All unit tests of `packages/app` (host, terminal, web, UI, MCP) | 0 failures. 22 web tests are skipped, as on `main` |
| Browser tests, 12 files, Chromium | 197 of 197 |
| Browser tests, 12 files, WebKit | 195 of 197 |

The two WebKit failures are in tests that also fail on `main`.
The [test specification](test-spec.md) has the commands, the result of each suite, the repeated runs and what is not tested.

### Not run on this pull request

The complete suite did not run on this pull request.
It runs on the combined pull request of the release.

## Gates

| Gate | Status | Evidence |
|---|---|---|
| F1: Full local suite | NOT RUN | It runs on the combined pull request of the release. The suites of `packages/app` ran here. |
| F2: No existing test edited | PASS | The first command under Compatibility shows only the 2 new test files. |
| F3: No workaround | PASS | No rule is relaxed. The limit of the start files is unchanged. |
| F4: Component formal model | N/A | No model in `docs/formal` covers the waiting prompts of the portal. |
| F5: Independent cross-family review | PASS | Ready after round 3 for `00587bf46`. Six minor findings are left. These documents came later and were not reviewed there. |
| F6: What this adds | PASS | The list is in `design-spec.md`. |
| F7: No personal email address | PASS | The privacy check has 0 findings. The commits use GitHub noreply addresses. |
| Gate 5: Portal and UX | PASS, with 2 known failures | Chromium 197 of 197, WebKit 195 of 197. A real phone was not tested. |

## Changelog Entry

- **The portal waits between tries when a prompt cannot be sent (`#645`):** the entry is in `CHANGELOG.md` under `## Unreleased`.

## Follow-ups

- Pull request 634 changes three of the same files: `controller.js`, `selectors.js` and `session-outbox-link.js`. The combined pull request of the release joins both.
- One test of pull request 634, `outbox-signin-hold.test.mjs`, must then wait 1,000 ms instead of 15 ms for the next try.
- While the first send of a pane is slow, the main chat can send the same prompt too. The shared list of sends under way from #634 prevents this in the joined version.
