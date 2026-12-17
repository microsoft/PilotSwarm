# Implementation Report — Issue 560: Read-Only `canvas-artifact` Bridge and Live Artifact Reload

> **Base `microsoft/PilotSwarm` `main`:** `f4e27c69d` · **Issue:** `#560` · **Owner:** `@affandar` · **Published with open findings** after three review rounds.

## Open Findings From Review Round 3

The third review round ended with `changes_required`. The Workflow publishes after three rounds. These findings are open, or were fixed only in documents after the last review.

| Severity | Finding | State |
|---|---|---|
| Blocker | A preview read still pending when its session is removed is not superseded. `handleSessionGone` drops the stale marks but not the read tokens, and `stop()` clears the map without marking its tokens. If the session is listed again and a newer read finishes first, the older read can replace the newer preview. | **Open.** Follow-up: mark every pending token superseded on session removal and on `stop()`, with a deferred-read test (remove, list again, complete in reverse order). |
| Blocker | The read inventory promised a new read for a hidden file whose read was still pending. The code and its test drop that preview instead. | **Fixed in documents and a code comment** after the last review: a shown file with a cached or pending preview is read again; any other cached preview is dropped until its next view. No behavior changed. |
| Minor | A snapshot with many names normalizes the cached entry list once per name. | **Open.** Follow-up: index the cached filenames once per update. |

---

## What Changed and Why

Shared viewers of a session could not read documents that a canvas app loaded from the owner's folders. Canvas pages now read the session's text artifacts, which already follow `session:read`.

| Part | Change |
|---|---|
| Canvas bridge | A canvas page posts `canvas-artifact` with `op: "read"` or `op: "watch"`. The portal reads from the frame's own session and answers `canvas-artifact-result`. A watching page gets `canvas-artifact-change` for each known and each changed file, and `canvas-artifact-error` when the live plane is unavailable. |
| Live topic | Each artifact write (`write_artifact` and portal uploads) publishes `{ [filename]: sha256 }` on the unlogged `"artifacts"` topic. A failure never fails the write. Owner-only names and canvas slot documents are never announced. |
| Portal subscription | The portal subscribes to `"artifacts"` only while a canvas document watches. A redraw, navigation, unmount or unavailable plane ends the watch. |
| File previews | A live change supersedes older preview reads, refreshes the file's metadata, and reads the shown file again. |
| Session folders | `write_artifact` and `read_artifact` accept paths in the calling session's own folders. A filesystem root is never a session folder. A `toFile` link is checked where the bytes land. |
| Docs | `canvas-apps/SKILL.md` documents `CanvasArtifact()`. `docs/proposals/canvas-artifact-bridge.md` is marked `IMPLEMENTED`. |

---

## Deviations From the Specs

| Deviation | Reason |
|---|---|
| No new public `publishLive` on the management client | The portal host reaches the catalog through the client's shared storage. A public method would add a write surface without a Web API or MCP twin. |
| Relative `fromFile` paths still resolve against the worker's process directory | Changing that would change the meaning of an existing argument. |
| Names holding `..` anywhere are refused | The issue lists `..` for rejection; review round 1 asked to follow it. |
| One browser spec added | Review round 2 asked for a test through the real canvas frame. Only that spec and its neighbor ran, not the browser suite. |

---

## Review Rounds

| Round | Verdict | Findings | Result |
|---|---|---|---|
| 1 | `changes_required` | 11: watch registration, subscription lifetime, stale reads, stale metadata, `NOT_FOUND`, `toFile` links, weak tests, inventory, `..`, digest reuse, anchors | All fixed |
| 2 | `changes_required` | 6: read during the first metadata wait, All sessions selection, frame-level test, link test on `main`, duplicate inventory, bookkeeping growth | All fixed |
| 3 | `changes_required` | 3: pending reads on session removal, inventory wording, list normalization | Wording fixed; two open (see top) |

---

## Test Commands

| Command | Result |
|---|---|
| `node --test packages/sdk/api/test/canvas-artifact-transport.test.mjs` | 3 pass |
| `node --test packages/sdk/test/unit/artifact-live-workspace.test.mjs` | 5 pass |
| `node --test packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | 5 pass |
| `node --test packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | 14 pass |
| `npx playwright test --config=web/playwright.config.mjs canvas-artifact canvas-workspace` | 11 pass (2 new) |
| `npm run build && npm run lint && node scripts/check-repository-privacy.mjs` | Pass |
| `npm run test:api --workspace=pilotswarm-sdk` | 67 pass |
| `npm run test:unit --workspace=pilotswarm-sdk` | 3,407 tests on the merged head, 0 fail |
| `npm run test:host`, `test:cli`, `test:web`, `test:ui`, `test:mcp` (`pilotswarm`) | 33, 19, 334 (22 skipped), 2,169 and 3 pass; 0 fail |
| `./scripts/run-tests.sh` (full local suite, PostgreSQL 16, head merged with `main` `3241b7a2c`) | 5,182 tests: 5,129 pass, 5 fail, 4 expected fail, 44 skipped. Each failure has a cause outside this change (see Gates). |

Each new test file failed on `main`. Mutation checks: with the stale-read guard, the stale-metadata guard, the link rule or the frame's release effect removed, its test fails.

---

## Gates

| Gate | Evidence |
|---|---|
| F1 Full local suite | Final run on the head merged with `main` `3241b7a2c`, local PostgreSQL 16 (`max_connections` 1,600): 501 files, 5,182 tests, 5 failures in 4 files. Three files pass when re-run alone on the same head: `fault-injection-live`, `turn-control`, `workflow-release-features-real-model` (model rate limits and load under 6 workers). The fourth is the live-model eval `contracts.test.js` "LLM Sees Exact Always-On Toolset". The model recites 64 tool names from memory and dropped one (`stop_agent_turn`). Alone on this head it passed 2 of 3 runs; on `main` 3 of 3. This change alters no tool name, description or prompt the model sees, and the authoritative metadata matched the expected list in every run. The pre-merge run on `f0aa3e424` passed it; that run's 9 failures also passed alone. Two earlier starts stopped on environment checks. First, `max_connections` was 400, below the floor of 1,500. Then the web bundle was older than its sources; that test passed alone after `npm run build:web`. |
| F2 Existing tests | No existing test was edited or deleted: `git diff --stat f4e27c69d...HEAD` lists only new test files. |
| F3 No workaround | No test passes without its capability. A missing live plane answers `UNAVAILABLE`; it is not faked. |
| F4 Component model | The models in `docs/formal` cover session orchestration, turn control, Workflows and tool composition. None covers the canvas bridge or the artifact tools, and the touched code carries no `TLA+:` comments. The change adds no orchestration, lease or Workflow engine logic. |
| F5 Independent review | Three rounds by the Workflow's review step; two findings remain open (top of this report). |
| F6 What this adds | Section "What This Adds" in `design-spec.md` and in the PR body. |
| F7 No email address | The diff adds no person's email address; the owner is named `@affandar`. |

---

## Compatibility

- No existing test was edited or deleted. Checked with `git diff --stat f4e27c69d...HEAD` and `git diff f4e27c69d...HEAD -- '*test*'`: only new files appear.
- No existing surface changed meaning. New exports, methods, message types, reducer actions, invocation fields and a live topic are additive.
- One stricter case: a `toFile` link that leads outside the allowed roots is refused. Links inside the roots keep their old answer and creation behavior.
- No SQL migration, no orchestration version, no feature flag, no `CHANGELOG.md` edit.

---

## Changelog Entry

- **Canvas apps can show shared documents.** A canvas page reads its session's text artifacts with `canvas-artifact` (`read`, `watch`) and reloads when one changes. People a session is shared with now see them. Artifact writes announce `{ filename: sha256 }` on the unlogged `"artifacts"` live topic. `write_artifact` and `read_artifact` accept files in the calling session's own folders. (#560)

---

## Follow-Ups

| Follow-up | Detail |
|---|---|
| Supersede pending reads on session removal and `stop()` | Open blocker from review round 3. |
| Index cached filenames once per live update | Open minor finding from review round 3. |
| `md-viewer` 1.5.0 | Adopt `CanvasArtifact()`, the share pill and the share request (proposal sections 7.3 and 7.4). |
| Cross-session reads (v2) | Optional `sessionId` with a dual `session:read` check (proposal section 8). |
