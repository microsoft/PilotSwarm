# Test Spec — Issue 560: Read-Only `canvas-artifact` Bridge and Live Artifact Reload

> **Base `microsoft/PilotSwarm` `main`:** `f4e27c69d` · **Issue:** `#560` · **Owner:** `@affandar`

This specification lists the new regression tests and the existing suites that cover the touched code. Each new test file fails on `origin/main` and passes with the change. No existing test file is edited or deleted.

---

## New Regression Tests

| Test File | What It Checks | Failure on `main` |
|---|---|---|
| `packages/sdk/api/test/canvas-artifact-transport.test.mjs` | `isReservedCanvasArtifact` names. `subscribeArtifactUpdates` subscribes to `"artifacts"` on demand, forwards `unavailable`, filters `signal` and non-object data, and unsubscribes. `subscribeSession` still opens only `turn` and `native-tasks`. With the real `ApiClient` and a scripted socket, a `1006` close is not forwarded. The reconnect resubscribes `"artifacts"`, and its snapshot and a `null` patch arrive. A relay restart marked `reconnecting` keeps the watch. A live-scope error, `ACCESS_REVOKED`, `4403` and `4401` still deliver one `unavailable`, with no reconnect after a close. | `subscribeArtifactUpdates is not a function`; the predicate is missing. |
| `packages/app/web/test/e2e/canvas-artifact.spec.mjs` | Browser test through the real `CanvasFrame`. Reads go to the frame's own session; a forged `sessionId` is ignored. A missing file answers `NOT_FOUND`. A watch hears the snapshot and a change. A redraw that only reads releases the `"artifacts"` topic. An unavailable live plane ends the watch until the page watches again. A dropped socket (`1006`) reconnects and resubscribes with the page's single watch alive, and the reconnect snapshot reloads the text. A slow first read that answers after a newer one leaves the newer text shown. |
| `packages/app/web/test/canvas-artifact-shared-viewer.test.mjs` | No mocks on the request path. It runs the dev auth provider, `PortalRuntime`, the `/api/v1` routes, and `NodeSdkTransport` with `FilesystemArtifactStore`. It also runs the live-plane relay, `api/ws.js`, `ApiClient`, `HttpApiTransport`, the controller and the bridge. Only the catalog access row and the live row are in memory. The owner writes; a `read` collaborator reads and watches with a scoped filter; the owner overwrites and the viewer reloads. The viewer's socket drops (`1006`) while the owner writes v3: the reconnect delivers v3 with no second watch. A delete forgets the digest, and an identical re-upload is heard again. An unshared person reads `FORBIDDEN` and the watch ends `UNAVAILABLE`. | The bridge does not exist. Against the previous head, the reconnect step and the delete step time out. | The bridge does not exist: reads never answer. |
| `packages/sdk/test/unit/artifact-live-workspace.test.mjs` | Writes from `content`, `fromFile` and `fromArtifact` publish `{ patch: { [filename]: sha256 } }`. No publish for `canvas*.html`, owner-only names or a SHA mismatch. Failing publishers are called and never fail the write. Session folders are accepted roots; outside paths, escaping links, dangling links that lead outside and `/` roots are refused. Links inside a session folder (with a different configured root) answer the link and create a missing target. A download that swaps the `toFile` leaf, or its parent folder, for a link outside the roots answers `PATH_OUTSIDE_WORKDIR` and leaves the outside file untouched; an in-folder link still writes through. A refusal at the row cap logs one warning. | No publish; workspace paths refused. |
| `packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | `uploadArtifactContent` publishes for normal names and skips reserved and owner-only names (with a positive control). A failing publisher is called and the upload succeeds. Missing shared storage is tried, then a positive control publishes. A read of a missing file through the real filesystem store answers `NOT_FOUND`. `copyArtifact` publishes the copy on the target session. `deleteArtifact` publishes `{ [filename]: null }` only when a file was deleted. A `refused: true` answer logs one warning. | No publish; the bridge module does not exist. |
| `packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | Controller ref-counting, `sha256` dedupe, late-listener replay, preview drop and re-read, cleanup on `stop()`. Older reads resolved after newer ones (success and error) never win; a changed binary replaced by text is read with fresh metadata. A change during the first metadata read of a shown file still ends with the new content. The All sessions selection is read again, not dropped. Bookkeeping holds only cached files and resolves entry names plus global selection once per update. Pre-dispatch cleanup supersedes old reads without cancelling synchronous subscriber replacements. `evictStaleSessionState` spares the displayed All sessions preview, and session/file removal plus `stop()` supersede pending reads. Reducer actions. Bridge name checks, forged `sessionId`, `NOT_READY`, `UNAVAILABLE`, error codes, untyped not-found, SHA-256 parity. Watch registry: a failing registration answers `ERROR` and can be retried; `unavailable` posts `canvas-artifact-error` and releases; replacement and navigation release the topic. A `null` member forgets a digest with no callback, so the same bytes written again are announced. A reconnect snapshot prunes deleted names and announces only changed files. Scoped watches filter, widen without dropping the topic, and refuse a reserved, owner-only, empty or malformed filter. Invalidation listeners hear changes and deletions. An unreadable session reads `FORBIDDEN`. The skill's `CanvasArtifact()` helper, run as written: two instances never share a request id, and `readLatest` never lets a slow older read win. | The bridge module does not exist. |

The guards for stale reads, stale metadata and in-root links were also checked by mutation: with each guard removed, its test fails. With the frame's release effect removed, the browser test fails because the `"artifacts"` topic stays subscribed.

## Review Round 6 Tests

Each test below failed on `6dd458f5e` and passes with the round 6 fixes.

| Test File | Test | What It Checks |
|---|---|---|
| `packages/sdk/test/unit/artifact-live-workspace.test.mjs` | `toFile through a link whose target climbs out of a linked folder lands where the OS resolves it` | With `current -> releases/v2` and `report.md -> current/../summary.md`, POSIX writes `releases/summary.md` while Windows writes `summary.md` and refuses `current/../../outside/escape.md`. Reading `report.md` returns the bytes on both. |
| `packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | `copyArtifact with a mismatching expectedSha256 copies nothing, keeps the destination, and announces nothing` | A wrong digest answers `SHA_MISMATCH` (409). The destination keeps its bytes, and no live patch is sent. A right digest copies and announces once. |
| `packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | `copyArtifact whose source changes between the check and the copy deletes the copy and announces nothing` | Replaced in round 7: a copy no longer deletes anything (see the next section). |
| `packages/app/web/test/canvas-artifact-shared-viewer.test.mjs` | `a copy refused for its expected digest leaves the destination as it was and announces nothing` | Through `HttpApiTransport`, the routes and `NodeSdkTransport`, the refused copy sends no live patch. The watching viewer hears nothing new. |
| `packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | `a second helper whose watch an earlier helper's watch already covers still hears the current digest` | For an unscoped and a scoped first watch, the second helper hears `{ watching: true }` and then the v2 digest. The session keeps one subscription. |
| `packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | `follow keeps A when the file changes to B and back to A before B's slow read answers` | The change back to A reads nothing, and the slow B answer is dropped. A later change C renders. |
| `packages/app/web/test/e2e/canvas-artifact.spec.mjs` | `follow() stays on A when the file changes to B and back to A before B's slow read answers` | The same race in the browser, through the real `CanvasFrame`. |
| `packages/app/web/test/e2e/canvas-artifact.spec.mjs` | `a chat thumbnail shows the new picture when it is written again, and an error mark when it is deleted` | A mounted chat thumbnail changes from a 1-pixel to a 3-pixel PNG. A deletion shows the error mark. |
| `packages/app/web/test/e2e/canvas-artifact.spec.mjs` | `an image open in Files shows the new picture when it is written again under its name` | The open SVG preview shows the new bytes. This path also passed before the fix, because the shown preview remounts. |

## Review Round 7 Tests

Each test below failed on `4e883c587` and passes with the round 7 fixes.

| Test File | Test | What It Checks |
|---|---|---|
| `packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | `copyArtifact of a legacy source without a stored digest checks the bytes and keeps the destination` | The source metadata has no `sha256`. A wrong digest answers 409 `SHA_MISMATCH`. The pinned destination keeps its bytes and its pin, and no live patch is sent. |
| `packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | `copyArtifact whose source is rewritten during the call checks the bytes it read and keeps the destination` | The source changes just before the store reads it. The check uses the bytes read, so the pinned destination stays and nothing is announced. |
| `packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | `copyArtifact compares expectedSha256 exactly: a padded or blank digest is refused, never trimmed or ignored` | A digest with a trailing or leading space, `"   "` and `""` each answer 409. The exact digest copies and announces once. |
| `packages/app/web/test/canvas-artifact-shared-viewer.test.mjs` | `a padded or blank expectedSha256 over HTTP is refused exactly: the destination stays and nothing is announced` | The same three values through `HttpApiTransport` and the routes. |
| `packages/sdk/test/unit/artifact-live-workspace.test.mjs` | `fromArtifact with a wrong expectedSha256 keeps an existing pinned destination and announces nothing` | `write_artifact` answers `SHA_MISMATCH` with the hint. The existing pinned `copy.md` keeps its bytes and its pin. |
| `packages/sdk/test/unit/artifact-live-workspace.test.mjs` | `fromArtifact through a store that ignores expectedSha256 answers SHA_MISMATCH, keeps the copy and announces nothing` | A store that drops the option: the tool reports the mismatch, deletes nothing and announces nothing. |
| `packages/sdk/test/unit/artifact-live-workspace.test.mjs` | `toFile walks each component as the OS does: a file is not a folder, and .. follows platform link rules` | `plain.txt/child.md` answers `Not a directory`. POSIX refuses `plain.txt/../summary.md`, writes `releases/summary.md` for `current/../summary.md`, and keeps `a\b.md` as one name. Windows writes `summary.md` for `current\..\summary.md`. |
| `packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | `two watches on one helper each hear only the files they name; an error reaches both` | One `CanvasArtifact()` with watches for `a.md` and `b.md`: each listener hears its own file and the error. |
| `packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | `a thumbnail evicted while it downloads, then invalidated, never frees the newer download's URL` | The cache code from `web-app.js`: a slow download, 60 other files, an invalidation and a new download. The new URL stays live and a cached read gets it. |

A control test, `a thumbnail evicted while it downloads, and not invalidated, still frees its own URL when it settles`, passes before and after. The browser follow test now sets the first text before the page opens.

## Review Round 8 Tests

Each test below failed on `658a69152` and passes with the round 8 fixes.

| Test File | Test | What It Checks |
|---|---|---|
| `packages/sdk/test/unit/artifact-live-workspace.test.mjs` | `extra folders that set_session_workspace attaches in a turn take file paths at once; replaced and removed ones do not` | A real `ManagedSession` tool path. `set_session_workspace` replaces `extra-a` and adds `extra-b`. In the same turn, `fromFile` in `extra-b` and `toFile` in the new `extra-a` work. The old `extra-a` path and an outside path answer `PATH_OUTSIDE_WORKDIR`. The working and default folders stay. Removing `extra-b` refuses its path at once. |
| `packages/sdk/test/unit/artifact-live-workspace.test.mjs` | `toFile ending in a separator names a folder and is refused, even when that folder does not exist yet` | `<ws>/missing-dir/` and two-hop separator links (`via-hop -> hop/`, `hop -> file|missing|dir`) answer `PATH_OUTSIDE_WORKDIR`, and nothing is written. |
| `packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | `copyArtifact passes expectedSha256 on as given: an array holding the digest is refused, never coerced` | `[digest]` answers 409 `SHA_MISMATCH`. The pinned destination stays, and nothing is announced. |
| `packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | `follow reads a digest again after its read failed, and a re-upload heard during a failing read retries it at once` | A failed B read, then the same B heard again, renders B. A C read that fails after C is heard again retries at once. `D -> E -> D` stays on D, and E's failing read neither reports nor retries. |
| `packages/app/web/test/e2e/canvas-artifact.spec.mjs` | `follow() reads a digest again after its read failed, and retries at once when it is uploaded again during that read` | The same cases in the browser, with live `null` deletions and `NOT_FOUND` answers from the routes. |

The hardening tests were run against the previous source first. The transport reconnect, write-time jail, copy, delete and cap tests failed there. The browser reconnect test failed with two `watch` calls, and with `readText` in place of `readLatest` the out-of-order test showed v1.

```bash
node --test packages/sdk/api/test/canvas-artifact-transport.test.mjs
node --test packages/sdk/test/unit/artifact-live-workspace.test.mjs
node --test packages/app/host/test/node-sdk-transport-artifact-live.test.mjs
node --test packages/app/ui/core/test/canvas-artifact-bridge.test.mjs
node --test packages/app/web/test/canvas-artifact-shared-viewer.test.mjs
# One browser spec, plus the canvas-workspace spec it sits next to (build:web first).
cd packages/app && npm run build:web && npx playwright test --config=web/playwright.config.mjs canvas-artifact canvas-workspace
```

---

## Existing Covering Suites

Run in the builder environment with Node 24 first on `PATH`, and with `PG*` and `AZURE_*` unset. The SDK unit suite holds the prompt and skill size budget tests for the `SKILL.md` edit.

```bash
npm run build && npm run lint && node scripts/check-repository-privacy.mjs
npm run test:api --workspace=pilotswarm-sdk
npm run test:unit --workspace=pilotswarm-sdk
npm run test:host --workspace=pilotswarm
npm run test:cli --workspace=pilotswarm
npm run test:web --workspace=pilotswarm
npm run test:ui --workspace=pilotswarm
npm run test:mcp --workspace=pilotswarm
```

At publish (Factory Gate F1), the full local PostgreSQL 16 suite runs on the merged head.
