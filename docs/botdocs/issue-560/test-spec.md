# Test Spec — Issue 560: Read-Only `canvas-artifact` Bridge and Live Artifact Reload

> **Base `microsoft/PilotSwarm` `main`:** `f4e27c69d` · **Issue:** `#560` · **Owner:** `@affandar`

This specification defines the new TDD regression tests (each verified to fail before the fix) and the existing test suites covering every modified module. No existing test file is edited or deleted.

---

## New Regression Tests (RED Before Fix, GREEN After Fix)

| Test File | Coverage | Exact Command |
|---|---|---|
| `packages/sdk/api/test/canvas-artifact-transport.test.mjs` | `isReservedCanvasArtifact` (`canvas.html`, `canvas2.html`..`canvas10.html`, case-insensitive, non-reserved names); `HttpApiTransport.subscribeArtifactUpdates` subscribes on demand to `"artifacts"`, filters `signal`/`unavailable`, forwards `snapshot` and `patch`, unsubscribes cleanly, and leaves `subscribeSession` topics strictly `["turn", "native-tasks"]`. | `node --test packages/sdk/api/test/canvas-artifact-transport.test.mjs` |
| `packages/sdk/test/unit/artifact-live-workspace.test.mjs` | `createArtifactTools` publishes `{ patch: { [filename]: sha256 } }` on `"artifacts"` for `content`, `fromFile`, and `fromArtifact` (not on `expectedSha256` mismatch, not for `canvas*.html` or `base-instructions-*.md`, and swallows `publishLive` errors); `write_artifact({ fromFile })` and `read_artifact({ toFile })` accept calling session's `workspaceFileRoots` (absolute and relative to `workingDirectory`), reject outside roots, and block symlink escapes (including leaf symlinks). | `node --test packages/sdk/test/unit/artifact-live-workspace.test.mjs` |
| `packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | `NodeSdkTransport.uploadArtifactContent` publishes `{ patch: { [filename]: sha256 } }` to `"artifacts"` for normal artifacts, skips `base-instructions-*.md` and `canvas*.html`, and succeeds when `publishLive` rejects or is absent. | `node --test packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` |
| `packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | `PortalController.subscribeCanvasArtifacts` ref-counts one transport subscription per session and tracks `sha256` changes without duplicates. It invalidates stale `previews[filename]` while preserving other previews and `entries`, and cleans up on unsubscribe and `stop()`. `canvas-artifact-bridge.js` validates flat filenames and blocks traversal, NUL, `canvas*.html`, and `base-instructions-*.md`. It ignores payload `sessionId`, maps error codes, rejects staging `watch` with `NOT_READY`, and verifies Web Crypto and pure-JS SHA-256 parity. | `node --test packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` |
| `packages/sdk/test/unit/canvas-artifact-skill.test.mjs` | Verifies `canvas-apps/SKILL.md` retains valid YAML frontmatter, documents `CanvasArtifact()` (`readText`, `watch`, `canvas-artifact`, `canvas-artifact-change`), documents default-private vs. shareable artifacts, notes `v2` roadmap, and preserves `CanvasWorkspace()`. | `node --test packages/sdk/test/unit/canvas-artifact-skill.test.mjs` |

---

## Existing Covering Suites

Run after every edit cycle on `pse-devws10` (with `source /workspace/env.sh` and `PG*`/`AZURE_*` unset):

```bash
# Build, typecheck, and privacy check
npm run build && npm run lint && node scripts/check-repository-privacy.mjs

# Targeted existing + new suites
npm run test:api --workspace=pilotswarm-sdk
node --test packages/sdk/test/unit/artifact-api-v2.test.mjs \
  packages/sdk/test/unit/canvas-slot-text.test.mjs \
  packages/sdk/test/unit/canvas-tools.test.mjs \
  packages/sdk/test/unit/canvas-workspace.test.mjs \
  packages/sdk/test/unit/skills-index.test.mjs \
  packages/sdk/test/unit/workflow-skills-load-skill.test.mjs \
  packages/sdk/test/unit/artifact-live-workspace.test.mjs \
  packages/sdk/test/unit/canvas-artifact-skill.test.mjs
npm run test:host --workspace=pilotswarm
npm run test:ui --workspace=pilotswarm
npm run test:web --workspace=pilotswarm
```

At `publish` (Factory Gate F1), the full local PostgreSQL 16 suite runs on the merged `HEAD`.
