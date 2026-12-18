# Implementation Spec — Issue 560: Read-Only `canvas-artifact` Bridge and Live Artifact Reload

> **Base `microsoft/PilotSwarm` `main`:** `f4e27c69d` · **Issue:** `#560` · **Owner:** `@affandar`

This specification lists the ordered file and function edits for issue `#560`. Every change is additive. No existing test, tool schema, route or stored state changes. Step 9 is the hardening pass after review.

---

## Ordered Implementation Steps

### Step 1 — Shared Reserved Canvas Artifact Predicate (`packages/sdk/api`)

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/api/src/canvas-slots.js` | `RESERVED_CANVAS_ARTIFACT_PATTERN`, `isReservedCanvasArtifact(filename)` | Add the regex `/^canvas(?:10|[2-9])?\.html$/i` and a predicate that tests the trimmed last path part. |
| `packages/sdk/api/src/canvas-slots.d.ts` | Type declarations | Declare both. |
| `packages/sdk/api/index.js` and `packages/sdk/api/index.d.ts` | Barrel exports | Export both next to `canvasArtifactFilename`. |

### Step 2 — On-Demand Artifact Subscription on `HttpApiTransport` (`packages/sdk/api`)

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/api/src/http-api-transport.js` | `subscribeArtifactUpdates(sessionId, handler)` | Return a no-op for a missing session or handler. Otherwise call `this.api.subscribeLive(sessionId, "artifacts", ...)`. Forward `snapshot` and `patch` messages with object data as `{ sessionId, kind, seq, updatedAt, data }`, and `unavailable` as `{ sessionId, kind: "unavailable", seq: 0, data: null }`. `subscribeSession` does not change. |
| `packages/sdk/api/index.d.ts` | `HttpApiTransport` | Declare the method. |

### Step 3 — Artifact Tools (`packages/sdk/src/artifact-tools.ts`)

| Function / Symbol | Change |
|---|---|
| `allowedFileRoots(sessionRoots)` | Add the session roots to the configured or default roots. Keep only absolute paths that are not a filesystem root. Realpath and deduplicate. |
| `sessionFileRoots(context)` | New. Read `context.workspaceFileRoots` and `context.workingDirectory`. |
| `splitPathSegments(p)`, `walkPath(base, segments, followLeaf, trailingDir)` | New (Step 11). Split only on the platform's separators. Walk one component at a time, left to right, as POSIX does. Replace each link by its target (at most 40 links) before the next component, `..` included. A component before the last must be a folder. From a missing component on, the rest is kept as written. |
| `resolveJailedPath(candidate, mustExist, sessionRoots)` | Pass the session roots to `allowedFileRoots`. Walk the given path with `walkPath`, with no lexical collapse first. Check where a write lands (`writePath`, through a leaf link) against the roots. Answer the path with a leaf link unfollowed. Relative paths resolve against the process directory. |
| `announceArtifactChange(catalog, sessionId, filename, sha256)` | New. Skip owner-only and reserved names. Call `catalog.publishLive(sessionId, "artifacts", { patch: { [filename]: sha256 } }, "artifact-store")` and swallow every error. |
| `createArtifactTools({ blobStore, catalog })` | Accept an optional `catalog`. Announce after a successful `content`, `fromFile` or `fromArtifact` write. A `fromArtifact` write passes `expectedSha256` to the store, which checks it before it writes. Pass the session roots for `fromFile` and `toFile`. |

### Step 4 — Worker and Session Wiring (`packages/sdk/src`)

| File | Function / Symbol | Change |
|---|---|---|
| `worker.ts` | artifact tool registration | Pass `catalog: this._catalog`. |
| `managed-session.ts` | `workspaceFileRoots()` | New private method. Return the attached folders' paths (`attachedFoldersOf`) and the attach `realPath`. |
| `managed-session.ts` | wrapped user tool handler | Add `workspaceFileRoots` and, when set, `workingDirectory` to the augmented invocation. |

### Step 5 — Portal Upload Announce (`packages/app/host/src/node-sdk-transport.js`)

| Function / Symbol | Change |
|---|---|
| `_announceArtifactChange(sessionId, filename, sha256)` | New. Skip owner-only and reserved names. Read the catalog from `this.mgmt._sharedClientStorage()` and call `publishLive`. Swallow every error. |
| `uploadArtifactContent` | Keep the stored metadata. Announce its `sha256`, or a SHA-256 of the uploaded bytes when the store gives none. The return shape does not change. |

### Step 6 — Controller and Reducer (`packages/app/ui/core/src`)

| File | Function / Symbol | Change |
|---|---|---|
| `reducer.js` | `"files/invalidatePreview"` | Drop `previews[filename]` for the session. Return the same state when nothing is cached. |
| `controller.js` | `subscribeCanvasArtifacts(sessionId, callback)` | One transport subscription per session, shared by every listener. A later listener hears the known files at once. The last listener to leave ends the subscription. |
| `controller.js` | `applyCanvasArtifactUpdate(sessionId, entry, update)` | On `unavailable`, forget known files and notify listeners with `{ unavailable: true }`. Lazily index cached `entries` names and resolve `selectSelectedFileBrowserItem` once per batch. Pass both to `noteArtifactChanged`, then notify listeners. |
| `controller.js` | `noteArtifactChanged(sessionId, filename, cachedEntryNames?, selectedItem?)` | New. Mark in-flight preview reads for the file as superseded and mark its cached entry stale. When the file is shown and has a cached or pending preview, read it again; else drop cached previews. |
| `controller.js` | `isArtifactShown(sessionId, filename, selectedItem?)` | New. True for the session's own selection, `selectedArtifactId`, or `selectedItem` (defaulting to `selectSelectedFileBrowserItem`). |
| `controller.js` | `ensureFilePreview` | Register each read token in `_previewReads` before its first await and remove it in `finally`. Fetch fresh metadata for stale entries (`files/entryRefreshed`), and ignore results from superseded tokens. |
| `controller.js` | `stop()`, `handleSessionGone`, `dispatch`, `evictStaleSessionState` | Supersede pre-action tokens before `store.dispatch` on `sessions/gone`, `sessions/deltaLoaded` tombstones, `files/evictPreviews`, and `files/deleted` (and on `stop()` / `handleSessionGone`). Clear `_staleArtifactEntries` on session/file removal, retain them across `files/evictPreviews` (which keeps `entries`), and spare the shown file's session in `evictStaleSessionState`. |
| `reducer.js` | `"files/entryRefreshed"` | Replace the named entry's fields with the fresh metadata. |
| `controller.js` | `stop()` | End every artifact subscription. |

### Step 7 — `canvas-artifact` Bridge (`packages/app/ui/react/src`)

| File | Function / Symbol | Change |
|---|---|---|
| `canvas-artifact-bridge.js` | `validateCanvasArtifactFilename`, `sha256HexUtf8`, `mapCanvasArtifactError`, `handleCanvasArtifactMessage` | New browser-safe module. Names with `/`, `\`, NUL or `..` are refused. `read` downloads with the frame's session and answers `{ filename, text, sha256, sizeBytes }`; an untyped failure is `NOT_FOUND` when `getArtifactMetadata` answers null. `watch` needs the live frame, registers first, and answers only when that worked. The digest falls back to `ui/core/src/sha256.js`. |
| `canvas-artifact-bridge.js` | `createCanvasArtifactWatches` | New. One controller subscription per watching page window; `release`, `releaseExcept`, `releaseAll`; an `unavailable` change posts `canvas-artifact-error` and ends that watch. |
| `web-app.js` | `CanvasFrame` | Route `canvas-artifact` messages to the module. Keep one watch registry per controller and session. Release every window except the live document when the live revision or `leftPage` changes, and release all on unmount. |

### Step 9 — Hardening Pass (Watch Continuity, Write-Time Jail, Deletions, Scoped Watch)

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/api/src/api-client.js` | socket `close` listener | Compute `reconnecting = !this.stopped && code !== 4401 && code !== 4403`. Add `reconnecting: true` to each live subscriber's `unavailable` message when set. |
| `packages/sdk/api/src/http-api-transport.js` | `subscribeArtifactUpdates` | Return without forwarding an `unavailable` message that has `reconnecting === true`. Forward every other `unavailable` (live-scope error, `ACCESS_REVOKED`, `4401`, `4403`). The `turn` and `native-tasks` handlers do not change. |
| `packages/app/web/api/live-plane.js` | re-`LISTEN` in `connect()` | Add `reconnecting: true` to the `unavailable` sent before the snapshot that follows. |
| `packages/sdk/src/artifact-tools.ts` | `resolveJailedPath(candidate, mustExist, sessionRoots)` | Answer `{ path, writePath }`: `path` is the path as given (unchanged); `writePath` is where a write lands through links. |
| `packages/sdk/src/artifact-tools.ts` | `writeJailedFile(candidate, body, sessionRoots)` | New. Run `resolveJailedPath` again, make the parent, check its `realpath` against `allowedFileRoots`, and open the leaf with `O_WRONLY \| O_CREAT \| O_TRUNC \| O_NOFOLLOW`. `ELOOP` or `EMLINK` answers an error. Close the descriptor in `finally`. |
| `packages/sdk/src/artifact-tools.ts` | `read_artifact` `toFile` | Keep the check before the download. After `downloadArtifact`, write through `writeJailedFile`; an error answers `PATH_OUTSIDE_WORKDIR`. |
| `packages/sdk/src/artifact-tools.ts` | `announceArtifactChange` | Keep the `publishLive` answer. On `refused: true`, log one `[artifact-live] live_state cap reached` warning. |
| `packages/app/host/src/node-sdk-transport.js` | `copyArtifact` | Announce the copy's `filename` and `sha256` on the target session, then answer the metadata. |
| `packages/app/host/src/node-sdk-transport.js` | `deleteArtifact` | When the store deleted the file, announce the basename with `sha256: null`. |
| `packages/app/host/src/node-sdk-transport.js` | `_announceArtifactChange` | Accept a non-empty digest or `null`. Log one warning on `refused: true`. |
| `packages/app/ui/core/src/controller.js` | `applyCanvasArtifactUpdate` | On a snapshot, forget each known name that the snapshot does not hold, through `noteArtifactRemoved`. On a `null` member, do the same. Neither calls the listeners. |
| `packages/app/ui/core/src/controller.js` | `noteArtifactRemoved`, `registerArtifactInvalidationListener`, `notifyArtifactInvalidated` | New. A removal supersedes pending preview reads, drops a cached preview, and tells the invalidation listeners. `noteArtifactChanged` tells them too. |
| `packages/app/ui/react/src/web-app.js` | `evictArtifactThumbCache`, `PilotSwarmWebApp` | New helper next to `ARTIFACT_THUMB_CACHE`: drop the entry and revoke a `blob:` URL. Register it with `controller.registerArtifactInvalidationListener` in an effect. |
| `packages/app/ui/react/src/canvas-artifact-bridge.js` | `validateCanvasArtifactWatchFilter(payload)` | New. No `filename` and no `filenames` answers `null` (every file). Otherwise check each name like a read; an empty or non-list `filenames` is `INVALID_REQUEST`. |
| `packages/app/ui/react/src/canvas-artifact-bridge.js` | `handleCanvasArtifactMessage` | `watch` checks the filter first and passes it to `onWatch(filenames)`. A failed `read` asks `getArtifactMetadata`: `null` answers `NOT_FOUND`, and a refused probe answers `FORBIDDEN`. |
| `packages/app/ui/react/src/canvas-artifact-bridge.js` | `createCanvasArtifactWatches().watch(win, filenames)` | Keep an unscoped watch. Replace a scoped watch whose filter lacks a name: register the merged filter first, then end the old subscription. Post a change only for a name in the filter. |
| `packages/sdk/plugins/system/skills/canvas-apps/SKILL.md` | `CanvasArtifact()` | Request ids carry a page-wide instance prefix. Add `readLatest(filename)` (a per-name generation) and `watch(fn, filenames)`; a scoped helper passes on only its names. Describe scoped and unscoped watches, deletion, and reconnects. |

### Step 8 — Documentation

| File | Change |
|---|---|
| `packages/sdk/plugins/system/skills/canvas-apps/SKILL.md` | Add `## Session artifacts (canvas-artifact)`: when to use it, the `CanvasArtifact()` helper (`readText`, `watch`, `onChange`), codes, and the v2 note. Point to it from the `canvas-ws` section. |
| `docs/proposals/canvas-artifact-bridge.md` | Add the HLD from `23c809c6` with `Status: IMPLEMENTED` and the corrected host file path. |
| `docs/proposals/canvas-artifact-bridge.md` (Step 9) | Replace the `No fetch()` claim with the `origin: null` statement. Add the watch filter, `null` deletions, the cap warning and reconnect behavior. |

### Step 10 — Review Round 6 Fixes

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/src/artifact-tools.ts` | `linkDestination(start)` | Superseded by `walkPath` in Step 11. |
| `packages/sdk/api/src/protocol.js` and `packages/sdk/src/web/generated-op-methods.ts` | `copyArtifact` | Add the optional `expectedSha256` body parameter, and regenerate the typed operations. |
| `packages/sdk/api/src/http-api-transport.js` | `copyArtifact(from, fromName, to, toName, options)` | Send `expectedSha256` whenever it is not `undefined`, a blank value included (Step 11). |
| `packages/app/web/runtime.js` | `copyArtifact` dispatch | Pass `{ expectedSha256 }` as a fifth argument only when the request names it. |
| `packages/app/host/src/node-sdk-transport.js` | `copyArtifact(..., options)` | Superseded by Step 11: the store checks the digest, and nothing is deleted. |
| `packages/app/mcp/src/tools/artifacts.ts` | `copy_artifact` | Send `expectedSha256`. Answer a thrown `SHA_MISMATCH` as a tool error. Step 11 makes the post-copy check non-destructive. |
| `packages/app/ui/core/src/controller.js` | `getKnownCanvasArtifactDigests(sessionId)` | New. Answer the session subscription's known `[filename, sha256]` pairs. |
| `packages/app/ui/react/src/canvas-artifact-bridge.js` | `createCanvasArtifactWatches().watch(win, filenames)` | When the window's filter already covers the request, schedule a microtask. It posts the known digests of the named files, then returns without a second subscription. |
| `packages/app/ui/react/src/web-app.js` | `evictArtifactThumbCache`, `fetchArtifactObjectUrl`, `useArtifactThumbRevision` | Stamp each invalidated file from one counter, free a settled `blob:` URL, and tell listeners. A download whose stamp changed frees its URL and reads again. The hook bumps a revision that both image components add to their effect dependencies. |
| `packages/sdk/plugins/system/skills/canvas-apps/SKILL.md` | `CanvasArtifact().follow(filename, render, onError?)` | New. Track the shown digest, the wanted digest and a generation. A change back to the shown digest bumps the generation with no read, so a slow older read is dropped. |
| `packages/sdk/api/index.d.ts` | `LiveUpdate` | Add `reconnecting?: boolean` to the `unavailable` variant. |

### Step 11 — Review Round 7 Fixes

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/src/session-store.ts` | `ArtifactCopyOptions`, `assertArtifactCopyDigest(body, expectedSha256)`, `FilesystemArtifactStore.copyArtifact` | New options type with `expectedSha256`. Hash the downloaded source bytes and compare them exactly before `uploadArtifact`. A mismatch throws `SHA_MISMATCH` (409, with `actualSha256` and `expectedSha256`) and writes nothing. The option is never stored as metadata. |
| `packages/sdk/src/blob-store.ts` | `SessionBlobStore.copyArtifact` | The same check on the downloaded blob bytes, before the upload. |
| `packages/sdk/src/index.ts` | `ArtifactCopyOptions` | Export the type. |
| `packages/sdk/src/artifact-tools.ts` | `write_artifact` `fromArtifact` | Pass `expectedSha256` to the store when it is not `undefined`. A thrown `SHA_MISMATCH` answers the tool error with its hint. A store that ignores the option gets `SHA_MISMATCH` with no delete and no announcement. |
| `packages/sdk/src/artifact-tools.ts` | `splitPathSegments`, `walkPath`, `resolveJailedPath` | Replace `linkDestination` and the lexical `path.resolve` with the component walk of Step 3. A file before `..` answers `Not a directory`. On POSIX a backslash is part of a name. |
| `packages/app/host/src/node-sdk-transport.js` | `copyArtifact(..., options)` | Pass `expectedSha256` to the store unchanged, as `String`, only when it is not `undefined`. Remove the metadata pre-check, the trim and the delete. Announce after the store answers. |
| `packages/sdk/api/src/http-api-transport.js` | `copyArtifact` | Send `expectedSha256` whenever it is not `undefined`. |
| `packages/app/mcp/src/tools/artifacts.ts` | `copy_artifact` | Send `expected_sha256` whenever it is not `undefined`. Remove the delete: a server that ignored the digest gets `SHA_MISMATCH`, and the copy is kept. |
| `packages/app/ui/react/src/web-app.js` | `fetchArtifactObjectUrl` LRU loop | On eviction, revoke only the entry's own `settledUrl`, after it settles. A download invalidated in flight never sets `settledUrl`, so the newer URL it hands out stays live. |
| `packages/sdk/plugins/system/skills/canvas-apps/SKILL.md` | `CanvasArtifact()` | Keep `{ fn, filter }` per listener. Each `watch(fn, filenames)` hears only its own names; `onChange` and an error reach every listener. |

### Step 12 — Review Round 8 Fixes

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/src/managed-session.ts` | `workspaceFileRoots(turnState?)` and the wrapped user tool handler | Pass the turn state. With no change in the turn, answer as before. After `set_session_workspace` changed extra folders, answer the working folder and its `realPath`. Add each extra folder in `workspaceDraft.extra`: the path in `workspaceDraftPaths` when this turn attached it, else its turn-start path. Add each default folder that no extra folder of the same name replaces. Deduplicate. |
| `packages/sdk/plugins/system/skills/canvas-apps/SKILL.md` | `CanvasArtifact().follow(filename, render, onError?)` | Replace the wanted digest with `shownSha`, `inflightSha` and `queuedSha`. A failed read clears the digest being read, so the same digest heard later is read again. That digest heard again during the read is queued, and a failed read retries it at once. A change back to the shown digest clears both and drops the read. |
| `packages/sdk/src/artifact-tools.ts` | `resolveJailedPath(candidate, mustExist, sessionRoots)` | For a write, refuse a path that ends in a separator before the walk, whether or not the folder exists. |
| `packages/app/host/src/node-sdk-transport.js` | `copyArtifact(..., options)` | Pass `expectedSha256` on as given. Drop the `String` coercion of Step 11. |
| `packages/sdk/src/session-store.ts` | `assertArtifactCopyDigest(body, expectedSha256)` | Accept only a string equal to the hash. Any other value throws the same 409 `SHA_MISMATCH`. |
