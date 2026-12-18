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
| Watch continuity (hardening) | A socket drop that the client reconnects from no longer ends a watch. `ApiClient` marks that `unavailable` as `reconnecting`, and `subscribeArtifactUpdates` drops it. The reconnect snapshot announces files changed meanwhile and prunes names deleted meanwhile. |
| Write-time jail (hardening) | `read_artifact` checks a `toFile` destination again after the download (`writeJailedFile`). It resolves the parent once more and opens the leaf with `O_NOFOLLOW`. |
| Deletions and copies (hardening) | The portal host announces `copyArtifact`, and `deleteArtifact` publishes `{ [filename]: null }`. The name leaves the live map, the portal forgets the digest, and the same bytes written again are a change. A refusal at the `256 KiB` cap logs one warning. |
| Caches (hardening) | `registerArtifactInvalidationListener` tells the web app about changed and deleted files. It drops their cached thumbnails and revokes `blob:` URLs. Mounted preview images and chat thumbnails read the file again (`useArtifactThumbRevision`), and a download under way at the change is never shown. |
| Scoped watch and helper (hardening) | `watch` takes `filename` or `filenames`. `CanvasArtifact()` gives each instance its own request ids and adds `readLatest`, `watch(fn, filenames)` and the race-safe `follow(filename, render)`. A covered `watch` replays the known digests it names (`getKnownCanvasArtifactDigests`). |
| Link order and copy digest (round 6) | `toFile` links resolve one path component at a time, as POSIX does. `copyArtifact` checks `expectedSha256` before it writes, so a refused copy keeps the destination and announces nothing. |
| Exact copy digest and path walk (round 7) | The stores hash the source bytes they read and compare `expectedSha256` exactly before the upload. No layer trims the digest or deletes a destination. `fromFile` and `toFile` paths are walked one component at a time with no lexical collapse first. A file before `..` fails, and on POSIX a backslash is part of a name. A thumbnail cache eviction frees only its own URL. Each helper `watch` hears only its own files. |
| Same-turn folders and failed reads (round 8) | The artifact tools take paths in an extra folder as soon as `set_session_workspace` attaches it in the turn. A replaced or removed folder is refused at once. `follow` forgets a failed read and retries a digest heard again during it. A `toFile` that ends in a separator is refused. A digest that is not a string is passed on and refused, never coerced. |

---

## Deviations From the Specs

| Deviation | Reason |
|---|---|
| No new public `publishLive` on the management client | The portal host reaches the catalog through the client's shared storage. A public method would add a write surface without a Web API or MCP twin. |
| Relative `fromFile` paths still resolve against the worker's process directory | Changing that would change the meaning of an existing argument. |
| Names holding `..` anywhere are refused | The issue lists `..` for rejection; review round 1 asked to follow it. |
| One browser spec added | Review round 2 asked for a test through the real canvas frame. |
| A read refused for the session answers `FORBIDDEN` | The skill already named `FORBIDDEN` for no access. A refused metadata probe tells it apart from a missing file, and the frame names its own session, so nothing is disclosed. |
| The live-plane relay marks its re-`LISTEN` `unavailable` as `reconnecting` | A snapshot follows it, as after a socket drop. Without the mark, a database reconnect ended every artifact watch. |
| Only the portal host publishes deletions | Other deletions (session cleanup) leave the name in the live map. A page then reads `NOT_FOUND`, as before. |
| A copy through a store or server that ignores `expectedSha256` is kept | The `write_artifact` and MCP fallbacks answer `SHA_MISMATCH` but delete nothing. A delete could remove a file that the copy replaced. Both stores in this repository check the digest first, so the fallback is only for other stores and older servers. |

---

## Review Rounds

| Round | Verdict | Findings | Result |
|---|---|---|---|
| 1 | `changes_required` | 11: watch registration, subscription lifetime, stale reads, stale metadata, `NOT_FOUND`, `toFile` links, weak tests, inventory, `..`, digest reuse, anchors | All 11 fixed |
| 2 | `changes_required` | 6: read during first metadata wait, All sessions selection, frame-level test, link test on `main`, duplicate inventory, bookkeeping growth | All 6 fixed |
| 3 | `changes_required` | 3: pending reads across session removal/`stop()`, read-inventory wording, and per-name list normalization | All 3 fixed |
| 4 | `changes_required` | 6: pre-dispatch subscriber ordering, F6 method inventory, All-sessions eviction guard, pending report status, batch selection lookup, and eviction spec note | All 6 fixed |
| 5 | `approved` | Cross-family verification on `fd51166c6` (`ghcp-u1:gpt-6.3-astra` `xhigh`, `0` findings) | Approved |
| Hardening | Post-review pass | 4 items: watch continuity across reconnects, write-time `toFile` jail, deletion and copy live patches with cap logging, scoped watch with a race-safe helper | All 4 implemented with tests that failed first |
| 6 | `changes_required` | 5 on `6dd458f5e`: link resolution order, copy digest checked too late, covered watch without replay, mounted images not refreshed, `A -> B -> A` stale overwrite | All 5 fixed with tests that failed first |
| 7 | `changes_required` | 4 on `4e883c587`, and 2 notes: copy digest, lexical `..`, a file before `..`, thumbnail URL; watch filter, browser test start | All fixed with tests that failed first |
| 8 | `changes_required` | 2 on `658a69152`, and 3 notes: same-turn extra folders, a failed `follow` read; folder-path `toFile`, digest coercion, docs | All fixed with tests that failed first; awaits review |

---

## Test Commands

| Command | Result |
|---|---|
| `node --test packages/sdk/api/test/canvas-artifact-transport.test.mjs` | 6 pass (3 new) |
| `node --test packages/sdk/test/unit/artifact-live-workspace.test.mjs` | 14 pass (2 new in round 8) |
| `node --test packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | 13 pass (1 new in round 8) |
| `node --test packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | 32 pass (1 new in round 8) |
| `node --test packages/app/web/test/canvas-artifact-shared-viewer.test.mjs` | 4 pass |
| `npx playwright test test/e2e/canvas-artifact.spec.mjs` (`pilotswarm`) | 8 pass (1 new in round 8) |
| `npm run build && npm run lint && node scripts/check-repository-privacy.mjs` | Pass (0 findings) |
| `npm run test:api --workspace=pilotswarm-sdk` | 70 pass |
| `npm run test:unit --workspace=pilotswarm-sdk` | 3,416 tests: 3,415 pass, 1 skipped, 0 fail |
| `npm test --workspace=pilotswarm` (`test:host`, `test:cli`, `test:web`, `test:ui`, `test:mcp`) | 41, 19, 360 (22 skipped), 2,187, and all `test:mcp` files pass; 0 fail |
| `./scripts/run-tests.sh` (full local suite, PostgreSQL 16 on `fd51166c6`) | 5,182 tests: 5,128 pass, 4 expected fail, 44 skipped, 6 fail across 4 live-model/contention files; all 4 files passed (`exit=0`) when re-run alone on `fd51166c6` |

Each new test file failed before the fix. Mutation checks confirm the stale-read, session-removal, `stop()`, stale-metadata, link, and frame-release guards. Each hardening test was first run against the previous source and failed there (see the test spec).

---

## Gates

| Gate | Evidence |
|---|---|
| F1 Full local suite | Ran `./scripts/run-tests.sh` on `fd51166c6` (PostgreSQL 16, `max_connections = 1,600`): 5,128 of 5,182 tests passed (4 expected fail, 44 skipped). All 4 failed live-model/contention files passed (`exit=0`) when re-run alone on `fd51166c6`. The hardening head needs the same run at publish. |
| F2 Existing tests | No existing test was edited or deleted: `git diff --name-status 3241b7a2c -- '*.test.*' '*.spec.*'` lists only 6 added (`A`) test files. |
| F3 No workaround | No test passes without its capability. A missing live plane answers `UNAVAILABLE`; it is not faked. |
| F4 Component model | Models in `docs/formal` cover session orchestration, turn control, Workflows, and tool composition. Touched code carries no `TLA+:` comments and adds no orchestration, lease, or Workflow engine logic. |
| F5 Independent review | Approved in Round 5 by `ghcp-u1:gpt-6.3-astra` (`xhigh`) on `fd51166c6` with `0` findings across all 24 files. Round 6 on the hardening head found 5 blockers, all fixed. Round 7 on `4e883c587` found 4 blockers and 2 notes, all fixed. Round 8 on `658a69152` found 2 blockers and 3 notes. All are fixed and await re-review. |
| F6 What this adds | Section "What This Adds" in `design-spec.md` and in the PR body. |
| F7 No email address | The diff adds no person's email address; the owner is named `@affandar`. |

---

## Compatibility

- No existing test was edited or deleted (`git diff origin/main...HEAD -- '*test*'` shows new files only).
- No existing surface changed meaning. New exports, methods, message types, reducer actions, invocation fields, and the `"artifacts"` live topic are additive.
- One stricter security fix: a `toFile` symlink leading outside allowed roots is refused, while symlinks inside allowed roots keep existing behavior.
- The `toFile` check runs again when the bytes are written, so a link or folder swapped in during the download is refused too.
- Paths walk as POSIX does: a file or missing folder before `..` fails.
- A copy never deletes a destination; a blank, padded or non-string digest is refused.
- A `toFile` that ends in a separator is refused, also when the folder does not exist yet.
- A socket drop no longer ends an artifact watch; `turn` and `native-tasks` still treat every `unavailable` as before.
- No SQL migration, no orchestration version bump, no feature flag, and no `CHANGELOG.md` edit.

---

## Changelog Entry

- **Canvas apps can show shared documents.** A canvas page reads its session's text artifacts with `canvas-artifact` (`read`, `watch`) and reloads when one changes. People a session is shared with now see them. Artifact writes announce `{ [filename]: sha256 }` on the unlogged `"artifacts"` live topic. Pages hear `{ type: "canvas-artifact-change", filename, sha256 }`. `write_artifact` and `read_artifact` accept files in the calling session's own folders. Watches survive reconnects, follow deletions, and can name their files. (#560)

---

## Follow-Ups

| Follow-up | Detail |
|---|---|
| `md-viewer` 1.5.0 | Adopt `CanvasArtifact()`, the `Owner-only` / `Shareable` pill, and the `share` request (proposal sections 7.3 and 7.4). |
| Cross-session reads (`v2`) | Optional `sessionId` with a dual `session:read` check (proposal section 8). |
