# Implementation Report — Issue 560: Read-Only `canvas-artifact` Bridge and Live Artifact Reload

> **Base `microsoft/PilotSwarm` `main`:** `3241b7a2c` · **Issue:** `#560` · **Owner:** `@affandar` · **Open review findings:** `0`

## What Changed and Why

Shared viewers of a session could not read documents that a canvas app loaded from the owner's folders. Canvas pages now read the session's text artifacts, which already follow `session:read`.

| Part | Change |
|---|---|
| Canvas bridge | A canvas page posts `canvas-artifact` with `op: "read"` or `op: "watch"`. The portal reads from the frame's own session and answers `canvas-artifact-result`. A watching page gets `canvas-artifact-change` for each known and each changed file, and `canvas-artifact-error` when the live plane is unavailable. |
| Live topic | Each artifact write (`write_artifact` and portal uploads) publishes `{ [filename]: sha256 }` on the unlogged `"artifacts"` topic. A failure never fails the write. Owner-only names and canvas slot documents are never announced. |
| Portal subscription | The portal subscribes to `"artifacts"` only while a canvas document watches. A redraw, navigation, unmount or unavailable plane ends the watch. |
| File previews | Live changes, session removal, delta deletion, preview eviction, file deletion, and `stop()` supersede pending preview reads. Cached entry names index once per batch update, and shown files refresh with fresh metadata. |
| Session folders | `write_artifact` and `read_artifact` accept paths in the calling session's own folders. A filesystem root is never a session folder. A `toFile` link is checked where the bytes land. |
| Docs | `canvas-apps/SKILL.md` documents `CanvasArtifact()`. `docs/proposals/canvas-artifact-bridge.md` is marked `IMPLEMENTED`. |

---

## Deviations From the Specs

| Deviation | Reason |
|---|---|
| No new public `publishLive` on the management client | The portal host reaches the catalog through the client's shared storage. A public method would add a write surface without a Web API or MCP twin. |
| Relative `fromFile` paths still resolve against the worker's process directory | Changing that would change the meaning of an existing argument. |
| Names holding `..` anywhere are refused | The issue lists `..` for rejection; review round 1 asked to follow it. |
| One browser spec added | Review round 2 asked for a test through the real canvas frame. |

---

## Review Rounds

| Round | Verdict | Findings | Result |
|---|---|---|---|
| 1 | `changes_required` | 11: watch registration, subscription lifetime, stale reads, stale metadata, `NOT_FOUND`, `toFile` links, weak tests, inventory, `..`, digest reuse, anchors | All 11 fixed |
| 2 | `changes_required` | 6: read during first metadata wait, All sessions selection, frame-level test, link test on `main`, duplicate inventory, bookkeeping growth | All 6 fixed |
| 3 | `changes_required` | 3: pending reads across session removal/`stop()`, read-inventory wording, and per-name list normalization | All 3 fixed |
| 4 | `changes_required` | 6: pre-dispatch subscriber ordering, F6 method inventory, All-sessions eviction guard, pending report status, batch selection lookup, and eviction spec note | All 6 fixed |
| 5 | `approved` | Cross-family verification on `fd51166c6` (`ghcp-u1:gpt-6.3-astra` `xhigh`, `0` findings) | Approved |

---

## Test Commands

| Command | Result |
|---|---|
| `node --test packages/sdk/api/test/canvas-artifact-transport.test.mjs` | 3 pass |
| `node --test packages/sdk/test/unit/artifact-live-workspace.test.mjs` | 5 pass |
| `node --test packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | 5 pass |
| `node --test packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | 19 pass |
| `npx playwright test --config=web/playwright.config.mjs canvas-artifact canvas-workspace` | 11 pass (2 new) |
| `npm run build && npm run lint && node scripts/check-repository-privacy.mjs` | Pass (0 findings) |
| `npm run test:api --workspace=pilotswarm-sdk` | 67 pass |
| `npm run test:unit --workspace=pilotswarm-sdk` | 3,406 pass, 1 skipped, 0 fail |
| `npm run test:host`, `test:cli`, `test:web`, `test:ui`, `test:mcp` (`pilotswarm`) | 33, 19, 334 (22 skipped), 2,174, and 1 pass; 0 fail |
| `./scripts/run-tests.sh` (full local suite, PostgreSQL 16 on `fd51166c6`) | 5,182 tests: 5,128 pass, 4 expected fail, 44 skipped, 6 fail across 4 live-model/contention files; all 4 files passed (`exit=0`) when re-run alone on `fd51166c6` |

Each new test file failed before the fix. Mutation checks confirm the stale-read, session-removal, `stop()`, stale-metadata, link, and frame-release guards.

---

## Gates

| Gate | Evidence |
|---|---|
| F1 Full local suite | Ran `./scripts/run-tests.sh` on `fd51166c6` (PostgreSQL 16, `max_connections = 1,600`): 5,128 of 5,182 tests passed (4 expected fail, 44 skipped). All 4 failed live-model/contention files passed (`exit=0`) when re-run alone on `fd51166c6`. |
| F2 Existing tests | No existing test was edited or deleted: `git diff --stat origin/main...HEAD -- '*test*'` lists only 5 new test files. |
| F3 No workaround | No test passes without its capability. A missing live plane answers `UNAVAILABLE`; it is not faked. |
| F4 Component model | Models in `docs/formal` cover session orchestration, turn control, Workflows, and tool composition. Touched code carries no `TLA+:` comments and adds no orchestration, lease, or Workflow engine logic. |
| F5 Independent review | Approved in Round 5 by `ghcp-u1:gpt-6.3-astra` (`xhigh`) on `fd51166c6` with `0` findings across all 24 files. |
| F6 What this adds | Section "What This Adds" in `design-spec.md` and in the PR body. |
| F7 No email address | The diff adds no person's email address; the owner is named `@affandar`. |

---

## Compatibility

- No existing test was edited or deleted (`git diff origin/main...HEAD -- '*test*'` shows new files only).
- No existing surface changed meaning. New exports, methods, message types, reducer actions, invocation fields, and the `"artifacts"` live topic are additive.
- One stricter security fix: a `toFile` symlink leading outside allowed roots is refused, while symlinks inside allowed roots keep existing behavior.
- No SQL migration, no orchestration version bump, no feature flag, and no `CHANGELOG.md` edit.

---

## Changelog Entry

- **Canvas apps can show shared documents.** A canvas page reads its session's text artifacts with `canvas-artifact` (`read`, `watch`) and reloads when one changes. People a session is shared with now see them. Artifact writes announce `{ filename: sha256 }` on the unlogged `"artifacts"` live topic. `write_artifact` and `read_artifact` accept files in the calling session's own folders. (#560)

---

## Follow-Ups

| Follow-up | Detail |
|---|---|
| `md-viewer` 1.5.0 | Adopt `CanvasArtifact()`, the `Owner-only` / `Shareable` pill, and the `share` request (proposal sections 7.3 and 7.4). |
| Cross-session reads (`v2`) | Optional `sessionId` with a dual `session:read` check (proposal section 8). |
