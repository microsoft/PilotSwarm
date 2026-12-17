# Implementation Spec — Issue 560: Read-Only `canvas-artifact` Bridge and Live Artifact Reload

> **Base `microsoft/PilotSwarm` `main`:** `f4e27c69d` · **Issue:** `#560` · **Owner:** `@affandar`

This specification lists the ordered file and function edits required to implement issue `#560`. Every change is purely additive and leaves all existing tests and tool schemas unchanged.

---

## Ordered Implementation Steps

### Step 1 — Shared Reserved Canvas Artifact Predicate (`packages/sdk/api`)

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/api/src/canvas-slots.js` | `RESERVED_CANVAS_ARTIFACT_PATTERN`, `isReservedCanvasArtifact(filename)` | Add regex `/^canvas(?:10|[2-9])?\.html$/i` and predicate matching trimmed basename (matching `isOwnerOnlyArtifact` path-tail semantics). |
| `packages/sdk/api/src/canvas-slots.d.ts` | Type declarations | Declare `RESERVED_CANVAS_ARTIFACT_PATTERN` and `isReservedCanvasArtifact`. |
| `packages/sdk/api/index.js` & `packages/sdk/api/index.d.ts` | Barrel re-exports | Export `RESERVED_CANVAS_ARTIFACT_PATTERN` and `isReservedCanvasArtifact` alongside `canvasArtifactFilename`. |

### Step 2 — On-Demand Artifact Live Subscription on `HttpApiTransport` (`packages/sdk/api`)

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/api/src/http-api-transport.js` | `HttpApiTransport.prototype.subscribeArtifactUpdates(sessionId, handler)` | Subscribe via `this.api.subscribeLive(sessionId, "artifacts", ...)` without modifying `subscribeSession`. Ignore `signal`, `unavailable`, and non-object `data`; forward `{ sessionId, kind, seq, updatedAt, data }`. Return the unsubscribe function. |
| `packages/sdk/api/index.d.ts` | `HttpApiTransport` declaration | Add `subscribeArtifactUpdates` method signature. |

### Step 3 — Artifact Tools Live Publish & Session Workspace File Roots (`packages/sdk/src`)

| File | Function / Symbol | Change |
|---|---|---|
| `packages/sdk/src/artifact-tools.ts` | `allowedFileRoots(extraRoots)` | Merge deduplicated realpath-resolved `extraRoots` with `PILOTSWARM_ARTIFACT_FILE_ROOTS` (or `[process.cwd(), os.tmpdir()]`). |
| `packages/sdk/src/artifact-tools.ts` | `resolveJailedPath(candidate, mustExist, extraRoots, baseDir)` | Resolve relative paths against `baseDir` when provided; check both ancestor and existing leaf symlinks via `realpathSync` against `allowedFileRoots(extraRoots)`. |
| `packages/sdk/src/artifact-tools.ts` | `createArtifactTools({ blobStore, catalog })` | Accept optional `catalog?: Pick<SessionCatalog, "publishLive"> \| null`. After successful `fromFile`, `fromArtifact` (post-`expectedSha256` check), and `content` writes, call `catalog.publishLive(sessionId, "artifacts", { patch: { [metadata.filename]: metadata.sha256 } }, "artifact-store")` when filename is neither `isOwnerOnlyArtifact` nor `isReservedCanvasArtifact`, swallowing all errors. Pass `context?.workspaceFileRoots` and `context?.workingDirectory` to `resolveJailedPath` in both `write_artifact` and `read_artifact`. |
| `packages/sdk/src/worker.ts` | `PilotSwarmWorker.start()` | Pass `catalog: this._catalog` into `createArtifactTools({ blobStore: this.artifactStore, catalog: this._catalog })`. |
| `packages/sdk/src/managed-session.ts` | `wrappedUserTools` handler | Compute calling session's attached workspace paths (`attachedFoldersOf(this.config.workspaceAttach).map(f => f.path)`) plus `this.config.workingDirectory` at call time and pass `workspaceFileRoots` and `workingDirectory` on `augmented`. |
| `packages/sdk/src/management-client.ts` | `PilotSwarmManagementClient.prototype.publishLive` | Add `publishLive(sessionId, topic, input, updatedBy)` delegating to `this._catalog.publishLive` when available (mirroring `getLive`). |

### Step 4 — Portal/Host Upload Live Publish (`packages/app/host`)

Note: On `origin/main` (`f4e27c69d`), `NodeSdkTransport` lives at `packages/app/host/src/node-sdk-transport.js` (formerly under `tui`).

| File | Function / Symbol | Change |
|---|---|---|
| `packages/app/host/src/node-sdk-transport.js` | `NodeSdkTransport.prototype.uploadArtifactContent` | Capture `metadata` from `this.artifactStore.uploadArtifact(...)` (computing SHA-256 fallback from `safeContent` if absent). If `!isOwnerOnlyArtifact(safeFilename)` and `!isReservedCanvasArtifact(safeFilename)`, call `publishLive(safeSessionId, "artifacts", { patch: { [safeFilename]: sha256 } }, "artifact-store")` via `this.mgmt?.publishLive` (or `this.mgmt?._sharedClientStorage?.()?.catalog?.publishLive`), swallowing all errors. Keep the exact return shape. |

### Step 5 — Controller Subscription & Preview Cache Invalidation (`packages/app/ui/core`)

| File | Function / Symbol | Change |
|---|---|---|
| `packages/app/ui/core/src/reducer.js` | `"files/invalidatePreview"` | Handle `{ type: "files/invalidatePreview", sessionId, filename }` by deleting only `previews[filename]` under `state.files.bySessionId[sessionId]` while preserving all other previews and `entries`. |
| `packages/app/ui/core/src/controller.js` | `PortalController.prototype.subscribeCanvasArtifacts(sessionId, callback)` | Maintain ref-counted `_canvasArtifactSubscriptions` map per `sessionId`. Subscribe to `transport.subscribeArtifactUpdates(sessionId, ...)` once on the first listener and unsubscribe when the last listener leaves (or in `stop()`). Track per-filename `sha256`; on each new or changed `sha256` (skipping owner-only and reserved canvas filenames), dispatch `"files/invalidatePreview"` if cached and call each listener with `{ filename, sha256 }`. |

### Step 6 — `canvas-artifact` `postMessage` Bridge in `CanvasFrame` (`packages/app/ui/react`)

| File | Function / Symbol | Change |
|---|---|---|
| `packages/app/ui/react/src/canvas-artifact-bridge.js` | `validateCanvasArtifactFilename`, `sha256HexUtf8`, `mapCanvasArtifactError`, `handleCanvasArtifactMessage` | Browser-safe helper validating flat filenames and blocking `canvas*.html` and `base-instructions-*.md` as `FORBIDDEN`. Handles `read` and `watch`, checks staging `NOT_READY`, pins `sessionId`, computes UTF-8 `sizeBytes` and `sha256` (Web Crypto plus pure-JS fallback), and maps error codes. |
| `packages/app/ui/react/src/web-app.js` | `CanvasFrame` | Add `artifactWatchersRef` and revision-scoped watch state. Dispatch `payload.type === "canvas-artifact"` to `handleCanvasArtifactMessage`. When watching, subscribe via `controller.subscribeCanvasArtifacts(sessionId, ...)` and forward `{ type: "canvas-artifact-change", filename, sha256 }` via `postToCanvas` to watching live frames only. |

### Step 7 — Skill & Proposal Documentation

| File | Change |
|---|---|
| `packages/sdk/plugins/system/skills/canvas-apps/SKILL.md` | Add `## Session artifacts (canvas-artifact)` documenting `CanvasArtifact()` (`readText`, `watch`/`onChange`), default-private `canvas-ws` vs. on-demand shareable artifact pattern, error codes, and the `v2` multi-session roadmap note. Preserve existing `CanvasWorkspace()` and `1-10` slot text unchanged. |
| `docs/proposals/canvas-artifact-bridge.md` | Commit the pinned HLD from `23c809c617` updated to `Status: IMPLEMENTED` with accurate `packages/app/host/src/node-sdk-transport.js` file ownership. |
