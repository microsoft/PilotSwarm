# Implementation Spec — Issue 560: Read-Only `canvas-artifact` Bridge and Live Artifact Reload

> **Base `microsoft/PilotSwarm` `main`:** `f4e27c69d` · **Issue:** `#560` · **Owner:** `@affandar`

This specification lists the ordered file and function edits for issue `#560`. Every change is additive. No existing test, tool schema, route or stored state changes.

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
| `linkDestination(start)` | New. Follow a chain of links (at most 40) to where a write lands, and resolve the existing part of that path. |
| `resolveJailedPath(candidate, mustExist, sessionRoots)` | Pass the session roots to `allowedFileRoots`. For a destination (`mustExist === false`), check `linkDestination` against the roots, and still answer the path as given. Relative paths still resolve against the process directory. |
| `announceArtifactChange(catalog, sessionId, filename, sha256)` | New. Skip owner-only and reserved names. Call `catalog.publishLive(sessionId, "artifacts", { patch: { [filename]: sha256 } }, "artifact-store")` and swallow every error. |
| `createArtifactTools({ blobStore, catalog })` | Accept an optional `catalog`. Announce after a successful `content`, `fromFile` or `fromArtifact` write (after the `expectedSha256` check). Pass the session roots for `fromFile` and `toFile`. |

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

### Step 8 — Documentation

| File | Change |
|---|---|
| `packages/sdk/plugins/system/skills/canvas-apps/SKILL.md` | Add `## Session artifacts (canvas-artifact)`: when to use it, the `CanvasArtifact()` helper (`readText`, `watch`, `onChange`), codes, and the v2 note. Point to it from the `canvas-ws` section. |
| `docs/proposals/canvas-artifact-bridge.md` | Add the HLD from `23c809c6` with `Status: IMPLEMENTED` and the corrected host file path. |
