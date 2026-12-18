# Design Spec — Issue 560: Read-Only `canvas-artifact` Bridge and Live Artifact Reload

> **Status:** DESIGN — 2026-12-17 · **Base `microsoft/PilotSwarm` `main`:** `f4e27c69d` · **Issue:** `#560` · **Owner:** `@affandar`

## Summary

When a session owner shares a session whose canvas loads Markdown files from session folders, colleagues receive a `403` error. Session artifacts already allow shared readers, but sandboxed canvas iframes cannot read artifacts or receive reload signals when artifacts change. This change adds a read-only, single-session `canvas-artifact` message bridge, ephemeral live reload notifications on `live_state`, and workspace-root access for artifact file transfers.

---

## Background

PilotSwarm renders each session canvas inside a sandboxed iframe with a `null` origin. That origin blocks a credentialed same-origin `fetch()` to the portal API, and the iframe holds no token. The portal host (`CanvasFrame`) handles `postMessage` calls from the iframe and talks to the server through `PortalController` and `HttpApiTransport`.

| Name | Meaning |
|---|---|
| `canvas-ws` | Existing `postMessage` bridge for session folders, restricted to the session owner (`session:files`). |
| `canvas-artifact` | New read-only `postMessage` bridge (`read` and `watch`) for text artifacts in the frame's own session (`session:read`). |
| `"artifacts"` live topic | Ephemeral `UNLOGGED` `live_state` map `{ [filename]: sha256 }` updated via `publishLive` `patch` after artifact writes. A portal delete sends `{ [filename]: null }`, which removes the name (RFC 7386). |
| `isOwnerOnlyArtifact` | Guard blocking Workflow base-instruction files (`base-instructions-*.md`) from non-owner readers and tools. |
| `isReservedCanvasArtifact` | Guard blocking canvas slot shell files (`canvas.html` and `canvas2.html` through `canvas10.html`) from `canvas-artifact` reads and live broadcasts. |

---

## Repro

A session owner shares a session containing a multi-tab Markdown viewer canvas with a colleague granted `read` or `write` access.

| Step | What happens | Observed state |
|---|---|---|
| 1 | Agent writes `report/overview.md` (`19 KB`) inside the session's attached workspace folder. | File exists on disk; `write_artifact({ fromFile })` fails because workspace roots are outside `/app` and `/tmp`. |
| 2 | Canvas app opens `report/overview.md` through `canvas-ws`. | Owner sees the rendered Markdown document. |
| 3 | Owner grants a colleague `read` access to the session and shares the session link. | Colleague loads the canvas shell and tab list from `canvas-kv`. |
| 4 | Colleague's canvas iframe calls `canvas-ws` to read `report/overview.md`. | Server checks `session:files` (`viewerIsOwner` only) and returns `403`. |
| 5 | Colleague has no way to load the `19 KB` file from session artifacts (`canvas-kv` caps keys at `16 KB`). | **Wrong result:** Colleague sees a permission error instead of the shared document. |

---

## Why It Happens

Three gaps block shareable canvas documents today. First, session folders include the owner's durable home directory, so `session:files` allows only the session owner. Second, session artifacts already allow `session:read` viewers, but `CanvasFrame` has no `postMessage` handler to fetch text artifacts or push live reload updates. Third, `write_artifact` and `read_artifact` jail worker-local file paths to `process.cwd()` and `os.tmpdir()`, rejecting the session's attached workspace folders. The pinned code anchors appear in the Source References table below.

---

## The Fix

Allow `write_artifact` and `read_artifact` to access the calling session's attached workspace folders. Publish best-effort `{ [filename]: sha256 }` patches on the `"artifacts"` live topic after uploads, and expose read-only `canvas-artifact` (`read` and `watch`) in `CanvasFrame`. Always bind `CanvasFrame`'s own `sessionId`, ignore caller-supplied `sessionId`, and subscribe to `"artifacts"` only on demand.

| Step | What happens | Observed state |
|---|---|---|
| 1 | **Changed:** Agent calls `write_artifact({ fromFile: "<working folder>/report/overview.md", filename: "overview.md", pin: true })`. | `resolveJailedPath` accepts the session's own folder. The file streams to storage and publishes the `"artifacts"` patch `{ "overview.md": sha1 }`. |
| 2 | Owner shares the session (`read` or `write`) with a colleague. | Colleague opens the session and loads the canvas frame. |
| 3 | **Changed:** Colleague's canvas posts `{ type: "canvas-artifact", id: 1, op: "read", filename: "overview.md" }`. | `CanvasFrame` validates the flat filename, ignores any forged `sessionId`, calls `downloadArtifact`, and replies with `{ filename, text, sha256, sizeBytes }`. |
| 4 | **Changed:** Colleague's live frame posts `{ type: "canvas-artifact", id: 2, op: "watch", filenames: ["overview.md"] }`. | `CanvasFrame` registers this page document through `controller.subscribeCanvasArtifacts(sessionId, cb)` first. Only then does it reply `{ watching: true }`. The page then hears `{ type: "canvas-artifact-change", filename: "overview.md", sha256: sha1 }`, which matches its copy. |
| 5 | **Changed:** Agent later overwrites `overview.md` through `write_artifact` or portal upload (`sha2`). | **Right result:** the live update pushes `canvas-artifact-change { filename, sha256: sha2 }`. The page reads the file again. A cached file-pane preview of it is read again or dropped. |

### Second Path: Staging Frame Calls `watch`

| Step | What happens | Observed state |
|---|---|---|
| 1 | Staging iframe posts `{ type: "canvas-artifact", id: 1, op: "watch" }` before promotion. | `CanvasFrame` sees `fromLive === false` and replies `{ ok: false, code: "NOT_READY" }`. |
| 2 | Staging iframe is promoted to live and retries `op: "watch"`. | `CanvasFrame` sees `fromLive === true`, attaches the watcher, and replies `{ ok: true, result: { watching: true } }`. |

### Third Path: The Watch Ends

| Step | What happens | Observed state |
|---|---|---|
| 1 | The agent draws revision 2 of the canvas, which never calls `watch`. | The revision 1 page's watch ends. With no watcher left, the portal leaves the `"artifacts"` topic. |
| 2 | A page that watches navigates to another page, or the frame unmounts. | Its watch ends the same way. |
| 3 | The server reports that the live plane is unavailable. | The page gets `{ type: "canvas-artifact-error", code: "UNAVAILABLE" }`. Its watch ends, and a later `watch` subscribes again. |
| 4 | Registration throws (for example, 16 live topics already open). | The page gets `{ ok: false, code: "ERROR" }` and nothing stays registered. A later `watch` tries again. |
| 5 | Access to the session is revoked, or the socket closes with `4401` or `4403`. | The page gets `canvas-artifact-error` with `UNAVAILABLE`, and its watch ends. |

### Fourth Path: The Connection Drops and Returns

| Step | What happens | Observed state |
|---|---|---|
| 1 | The colleague's socket drops (for example, close code `1006`). | `ApiClient` marks the `unavailable` it sends as `reconnecting`. `subscribeArtifactUpdates` does not forward it, so the watch and the known digests stay. |
| 2 | The agent writes `overview.md` (`sha3`) and deletes `old.md` while the colleague is away. | No push reaches the colleague. |
| 3 | The client reconnects on its own and resubscribes `"artifacts"`. | The snapshot burst names `sha3`: the page hears `overview.md` and reads it again. `old.md` leaves the known digests with no change message. The page never calls `watch` again. |

### Fifth Path: Delete, Then Write the Same Bytes Again

| Step | What happens | Observed state |
|---|---|---|
| 1 | The owner deletes `overview.md` in the portal. | The portal host publishes `{ "overview.md": null }`. The name leaves the live map, and each watching portal forgets its digest. No page hears a change. |
| 2 | The agent writes `overview.md` again with the same bytes. | The digest is new to each portal, so each watching page hears `overview.md` again. |

---

## What the Fix Does Not Cover

| Case | Behavior and Example |
|---|---|
| Cross-session artifact reads (`v2`) | Passing `{ sessionId: "other-session" }` in `canvas-artifact` is ignored; `v1` always reads the frame's own session. |
| Anonymous canvas share links (`?canvasShare=`) | Public share links hold no `session:read` principal and cannot subscribe to live topics or read session artifacts. |
| Binary artifacts | `downloadArtifact` returns `ARTIFACT_IS_BINARY` for PNG or archive files; `canvas-artifact` serves UTF-8 text only. |
| Reserved or owner-only artifacts | `canvas.html`, `canvas2.html` through `canvas10.html`, and `base-instructions-*.md` return `FORBIDDEN` and emit no `"artifacts"` live updates. |
| Text that is not valid UTF-8 | The bridge hashes the decoded text, so its `sha256` can differ from the stored one. The page then reads the file once more after `watch`; nothing repeats. |
| Deleted artifacts | A deletion sends no change to the page. Its next `readText` answers `NOT_FOUND`. Only the portal host's `deleteArtifact` publishes the `null` member; other deletions (session cleanup, for example) leave the name in the live map. |
| A full live row | `live_state` refuses a patch only when the merged JSONB payload would exceed 262,144 bytes (256 KiB), about 2,500 file names. A new digest for a name already in the map keeps its length and still fits. Past the cap, `publishLive` answers `{ refused: true }`, and the writer logs one `[artifact-live]` warning. Pages hear no new names until deletions free room. Reads still work. |
| Relative `fromFile` paths | `fromFile: "report/overview.md"` still resolves against the worker's process directory, as before. Pass an absolute path. |
| Deployments without the live plane | `watch` answers `UNAVAILABLE` when the transport has no `subscribeArtifactUpdates` (an in-process host). `read` still works. |

---

## Rejected Alternatives

| Alternative | Reason Rejected |
|---|---|
| Relax `session:files` for shared viewers | Session folders include the owner's durable home directory; exposing folders breaks workspace privacy. |
| Add `"artifacts"` inside `HttpApiTransport.subscribeSession` | Adds a live subscription to every idle session and changes existing `subscribeSession` behavior. |
| Store artifact reload notifications in `session_events` | Appends permanent WAL-logged rows on every upload, whereas `live_state` is `UNLOGGED` and holds one row per session. |
| Add a public `publishLive` method to the management client | Adds a write surface that the Web API and MCP do not have. The portal host already reaches the catalog through the client's shared storage. |
| Resolve relative `fromFile` paths against the session's working folder | Changes the meaning of an existing argument. The issue asks only for more roots. |
| Skip the first snapshot so a watcher hears only later writes | A write between the page's read and its watch would be lost. The page compares `sha256` values instead. |
| End the watch on every socket drop and let the page watch again | Each page needs its own retry code, and a page without it stays deaf after one network drop. The reconnect snapshot already carries every change. |
| Delete a name by a snapshot of the whole map | A snapshot write races concurrent patches. A `null` member composes with them under the same row lock. |

---

## Compatibility and Risks

| Topic | Statement |
|---|---|
| Zero breaking changes | All new methods, message types, reducer actions, and options are additive. Existing `subscribeSession`, `write_artifact` / `read_artifact` parameter schemas, and `NodeSdkTransport.uploadArtifactContent` return values stay unchanged. |
| Security boundaries | `canvas-artifact` enforces flat basename validation, refuses traversal, NUL, `canvas*.html`, and `base-instructions-*.md`, ignores caller `sessionId`, and relies on server-side `session:read`. Workspace path resolution walks each component through its links to block symlink escapes outside the calling session's own roots. |
| Session roots | Only absolute paths count as session roots. A filesystem root such as `/` is never a root, so a session whose working directory is `/` cannot end the jail. |
| One stricter case | A `toFile` destination that is already a link is now checked where the bytes land. A link that leads outside the roots is refused; before this change, the write went through it. A link inside the roots works as before: the answer names the link, and a link to a missing file creates that file. |
| Folder paths as `toFile` | A `toFile` path that ends in a separator names a folder. It is refused, also when that folder does not exist yet, and nothing is made. |
| Extra folders changed in a turn | `set_session_workspace` attaches a new or replaced extra folder at once, and the turn goes on. The artifact tools take paths in that folder in the same turn (`workspaceFileRoots(turnState)`). A replaced or removed folder's old path is refused from then on. The working folder and the default folders stay. |
| Link resolution order | `walkPath` walks a `fromFile` or `toFile` path one component at a time, left to right, as POSIX does. Nothing is collapsed lexically first. A link is replaced by its target before a later `..` applies. Example: with `current -> releases/v2`, `current/../summary.md` is `releases/summary.md`, as a link target or as the given path. |
| Path components | A component before the last must be a folder: `plain.txt/../summary.md` fails with `Not a directory`, as `ENOTDIR` does. On POSIX only `/` separates components, so `a\b.md` is one file name. |
| Copy digest check | The store's `copyArtifact` hashes the source bytes it downloaded and compares them with `expectedSha256` before the upload. A mismatch answers 409 `SHA_MISMATCH`, keeps an existing destination, and announces nothing. This holds for a legacy source with no stored digest and for a source rewritten during the call. No layer deletes a destination. |
| Exact digests | `expectedSha256` is compared exactly at every layer. A padded or blank value is sent on and refused, never trimmed or ignored. A value that is not a string, such as an array that holds the digest, is refused too, never coerced. |
| Covered watches | A `watch` that the window's filter already covers keeps one subscription. It replays the known digests that it names (`getKnownCanvasArtifactDigests`), so a second helper on the page hears a change made before its watch. |
| Failed reads in `follow` | A read that fails, as when the file was deleted just then, goes to `onError` and leaves no digest behind. The same bytes uploaded again are read and shown. When they are heard while the failing read runs, `follow` reads once more as soon as it fails. |
| Mounted images | A file preview image or chat thumbnail of a changed or deleted file reads it again (`useArtifactThumbRevision`). A download under way when the file changes is freed and read again, never shown. A cache eviction frees only the URL that the evicted download made, never a newer download's URL that it handed out. |
| Write-time check | `read_artifact` checks a `toFile` destination again after the download, resolves its parent once more, and opens the file with `O_NOFOLLOW`. A link or folder swapped in during the download cannot move the write outside the roots. |
| Socket drops | A socket drop that the client reconnects from no longer ends an artifact watch. Other `unavailable` consumers (`turn`, `native-tasks`) behave as before. |
| Read codes | A read refused because the session is not readable now answers `FORBIDDEN`, as the skill documents. A missing file still answers `NOT_FOUND`. |
| Preview reads | A live change supersedes every preview read started before it, so an older read never replaces a newer one or brings back a dropped preview. Reads with no live change behave as before. |
| New invocation fields | Every worker tool invocation now carries `workspaceFileRoots` and, when set, `workingDirectory`. Tools that ignore them see no change. |
| Live-plane resilience | `publishLive` runs best-effort and swallows failures so artifact uploads succeed even when `live_state` is unavailable. |
| Browser SHA-256 fallback | If `crypto.subtle` is absent in a non-HTTPS browser context, a pure-JS SHA-256 fallback computes the hex digest identically. |

---

## Rules Relaxed for This Change

None.

---

## What This Adds

### Surfaces

| Kind | Name | Location |
|---|---|---|
| Exported helper | `RESERVED_CANVAS_ARTIFACT_PATTERN`, `isReservedCanvasArtifact(filename)` | `packages/sdk/api/src/canvas-slots.js`, `packages/sdk/api/index.js`, `packages/sdk/api/index.d.ts` |
| Public transport method | `HttpApiTransport.prototype.subscribeArtifactUpdates(sessionId, handler)` | `packages/sdk/api/src/http-api-transport.js`, `packages/sdk/api/index.d.ts` |
| Internal host transport method | `NodeSdkTransport.prototype._announceArtifactChange(sessionId, filename, sha256)` (`sha256` is a digest or `null`); `copyArtifact` and `deleteArtifact` now announce | `packages/app/host/src/node-sdk-transport.js` |
| Copy digest option | Optional `expectedSha256` body parameter on the `copyArtifact` operation; an optional fifth argument `{ expectedSha256 }` on `NodeSdkTransport.copyArtifact` and `HttpApiTransport.copyArtifact`; `expectedSha256` on `ArtifactCopyOptions`, the store `copyArtifact` options; MCP `copy_artifact` sends its `expected_sha256` | `packages/sdk/src/session-store.ts`, `packages/sdk/src/blob-store.ts`, `packages/sdk/src/index.ts`, `packages/sdk/api/src/protocol.js`, `packages/sdk/src/web/generated-op-methods.ts`, `packages/sdk/api/src/http-api-transport.js`, `packages/app/web/runtime.js`, `packages/app/host/src/node-sdk-transport.js`, `packages/app/mcp/src/tools/artifacts.ts` |
| Copy digest check & error fields | Exported `assertArtifactCopyDigest(body, expectedSha256)`: it hashes the bytes read and accepts only a string that matches exactly. Its `SHA_MISMATCH` error carries `status: 409`, `actualSha256` and `expectedSha256` | `packages/sdk/src/session-store.ts`, `packages/sdk/src/blob-store.ts` |
| Live message field | `reconnecting: true` on the `unavailable` message that `ApiClient` sends for a recoverable socket close, and that the live-plane relay sends before its re-`LISTEN` snapshot | `packages/sdk/api/src/api-client.js`, `packages/app/web/api/live-plane.js` |
| Tool option & internal helpers | `createArtifactTools({ blobStore, catalog? })`; internal `sessionFileRoots`, `splitPathSegments`, `walkPath`, `announceArtifactChange`, `writeJailedFile(candidate, body, sessionRoots)`; `resolveJailedPath` answers `{ path?, writePath?, error? }` | `packages/sdk/src/artifact-tools.ts` |
| Internal session method & invocation fields | Private `ManagedSession.workspaceFileRoots(turnState?): string[]`, which adds the extra folders that `set_session_workspace` attached earlier in the turn and drops replaced or removed ones; `workspaceFileRoots` and optional `workingDirectory` on worker tool invocations | `packages/sdk/src/managed-session.ts` |
| Live topic | `"artifacts"` on `UNLOGGED` `live_state`: payload `{ [filename]: sha256 }` via `patch` (`null` removes a name), writer `"artifact-store"` | `packages/sdk/src/artifact-tools.ts`, `packages/app/host/src/node-sdk-transport.js` |
| Controller methods & helper | Public `subscribeCanvasArtifacts(sessionId, callback)`, `getKnownCanvasArtifactDigests(sessionId)` (answers `[filename, sha256]` pairs) and `registerArtifactInvalidationListener(listener)` (answers an unsubscriber); internal `applyCanvasArtifactUpdate(sessionId, entry, update)`, `noteArtifactChanged(sessionId, filename, cachedEntryNames?, selectedItem?)`, `noteArtifactRemoved(sessionId, filename)`, `notifyArtifactInvalidated(sessionId, filename)`, `isArtifactShown(sessionId, filename, selectedItem?)`, and module helper `supersedePreviewReads(previewReads, sessionId?, filename?)` | `packages/app/ui/core/src/controller.js` |
| Reducer actions | `"files/invalidatePreview"` `{ sessionId, filename }`; `"files/entryRefreshed"` `{ sessionId, entry }` | `packages/app/ui/core/src/reducer.js` |
| React bridge module & watch registry | `validateCanvasArtifactFilename`, `validateCanvasArtifactWatchFilter(payload)`, `sha256HexUtf8`, `mapCanvasArtifactError`, `handleCanvasArtifactMessage`, and `createCanvasArtifactWatches` returning `{ size, has(win), watch(win, filenames?), release(win), releaseExcept(keepWin), releaseAll() }` | `packages/app/ui/react/src/canvas-artifact-bridge.js` |
| Thumbnail cache helpers | Module function `evictArtifactThumbCache(sessionId, filename)`, registered with the controller by `PilotSwarmWebApp`; it stamps the file and tells mounted images. Hook `useArtifactThumbRevision(sessionId, filenames)`, used by `BinaryArtifactPreviewPanel` and `ArtifactImageStrip` | `packages/app/ui/react/src/web-app.js` |
| Documented skill helper & proposal | `CanvasArtifact()` page helper (`{ readText(filename), readLatest(filename), watch(fn?, filenames?), follow(filename, render, onError?), onChange(fn) }`, with a page-wide request id prefix; each `watch` hears only its own files) in `canvas-apps/SKILL.md`. `follow` tracks the shown digest, the digest being read and that digest heard again, so a failed read is forgotten. `docs/proposals/canvas-artifact-bridge.md` (`Status: IMPLEMENTED`) | `packages/sdk/plugins/system/skills/canvas-apps/SKILL.md`, `docs/proposals/canvas-artifact-bridge.md` |

### Message and Callback Fields

| Message or callback | Fields and values |
|---|---|
| Page to portal `canvas-artifact` | `type`, `id`, `op` (`"read"` or `"watch"`), `filename` (a read's file, or a watch's optional file), `filenames` (a watch's optional, non-empty list). Any `sessionId` is ignored. |
| Portal to page `canvas-artifact-result` | `type`, `id`, `ok`; on success `result` is `{ filename, text, sha256, sizeBytes }` or `{ watching: true }`; on failure `error` and `code` (`INVALID_REQUEST`, `FORBIDDEN`, `NOT_FOUND`, `ARTIFACT_IS_BINARY`, `NOT_READY`, `UNAVAILABLE`, `ERROR`). |
| Portal to page `canvas-artifact-change` | `type`, `filename`, `sha256` (64 lowercase hex digits). |
| Portal to page `canvas-artifact-error` | `type`, `code` (`"UNAVAILABLE"`), `error`. The watch has ended. |
| `subscribeArtifactUpdates` handler | `{ sessionId, kind, seq, updatedAt?, data }`; `kind` is `"snapshot"`, `"patch"` or `"unavailable"` (when `"unavailable"`, `seq` is 0, `data` is null, and `updatedAt` is omitted). A patch value is a digest or `null` (deleted). A recoverable socket drop is not sent. |
| `subscribeCanvasArtifacts` callback | `{ filename, sha256 }` for each known and each changed file, or `{ unavailable: true }`. A deleted file gets no callback. |
| `registerArtifactInvalidationListener` listener | `(sessionId, filename)` for each changed or deleted file. |

### New Reads and Writes

| Read or write | Trigger | Cost |
|---|---|---|
| `publishLive` on `"artifacts"` | Each successful `write_artifact`, portal `uploadArtifactContent`, `copyArtifact`, and `deleteArtifact` (a `null` member), except owner-only and canvas slot names | One unlogged row update and one notify |
| Text download of one artifact | Each `canvas-artifact` `read` | One `downloadArtifact` call, gated by `session:read` |
| Metadata read of one artifact | A failed `read` with an untyped or `NOT_FOUND` error, to tell a missing file (`NOT_FOUND`) from an unreadable session (`FORBIDDEN`) | One `getArtifactMetadata` call |
| Live subscription and its snapshot | The first `watch` for a session in this portal; ends with the last watching document | One `subscribeLive` and the server's snapshot burst |
| Forced preview reread with fresh metadata | A live change to a shown file (by session or All sessions selection) that has a cached or pending preview | One `getArtifactMetadata` and one `downloadArtifact` |
| Metadata refresh on next view | The next preview of a changed file that was not shown | One `getArtifactMetadata` |
| `lstat` and `readlink` per path component | Each `write_artifact` with `fromFile` once; each `read_artifact` with `toFile` twice before the download and twice after it, then one `realpath` of the parent and one `open` with `O_NOFOLLOW` | Local filesystem calls on the worker |
| Hash of a copy source | Each `copyArtifact` that names `expectedSha256` | One SHA-256 over the downloaded source bytes, in the store, before the upload |
| Image download again | A changed or deleted file that a mounted preview image or chat thumbnail shows | One authenticated download per mounted image |
| Reconnect snapshot | Each socket reconnect while a page watches | The server's snapshot burst for the session's live topics, as for every live topic |

---

## Source References

| Component | File & Line Anchor | Commit |
|---|---|---|
| Owner-only `session:files` gate | `packages/sdk/api/src/session-authz.js:76-88` | `f4e27c69d` |
| Artifact `session:read` route and `isOwnerOnlyArtifact` | `packages/sdk/api/src/protocol.js:102`, `packages/app/web/runtime.js:1981-1987` | `f4e27c69d` |
| `CanvasFrame` message bridges (`canvas-kv`, `canvas-ws`) | `packages/app/ui/react/src/web-app.js:9842-9950` | `f4e27c69d` |
| `UNLOGGED` `live_state` and `cms_publish_live` | `packages/sdk/src/cms-migrations.ts:14800-14883` | `f4e27c69d` |
| `HttpApiTransport` live topic subscriptions | `packages/sdk/api/src/http-api-transport.js:845-885` | `f4e27c69d` |
| `createArtifactTools` path jail and `ManagedSession` tool wrapper | `packages/sdk/src/artifact-tools.ts:72-125`, `packages/sdk/src/managed-session.ts:3805-3813` | `f4e27c69d` |
| `set_session_workspace` extra folders attached within a turn (`workspaceDraft`, `workspaceDraftPaths`) | `packages/sdk/src/managed-session.ts:4218-4245` | `658a69152` |
