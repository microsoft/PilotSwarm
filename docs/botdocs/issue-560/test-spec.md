# Test Spec — Issue 560: Read-Only `canvas-artifact` Bridge and Live Artifact Reload

> **Base `microsoft/PilotSwarm` `main`:** `f4e27c69d` · **Issue:** `#560` · **Owner:** `@affandar`

This specification lists the new regression tests and the existing suites that cover the touched code. Each new test file fails on `origin/main` and passes with the change. No existing test file is edited or deleted.

---

## New Regression Tests

| Test File | What It Checks | Failure on `main` |
|---|---|---|
| `packages/sdk/api/test/canvas-artifact-transport.test.mjs` | `isReservedCanvasArtifact` names. `subscribeArtifactUpdates` subscribes to `"artifacts"` on demand, filters `signal`, `unavailable` and non-object data, and unsubscribes. `subscribeSession` still opens only `turn` and `native-tasks`. | `subscribeArtifactUpdates is not a function`; the predicate is missing. |
| `packages/sdk/test/unit/artifact-live-workspace.test.mjs` | Writes from `content`, `fromFile` and `fromArtifact` publish `{ patch: { [filename]: sha256 } }`. No publish for `canvas*.html`, owner-only names or a SHA mismatch. A failing `publishLive` never fails the write. Session folders are accepted roots; outside paths, escaping links, dangling links and `/` roots are refused. | No publish; workspace paths refused. |
| `packages/app/host/test/node-sdk-transport-artifact-live.test.mjs` | `uploadArtifactContent` publishes for normal names, skips reserved and owner-only names, and succeeds when the live plane fails or the management client has no shared storage. | No publish. |
| `packages/app/ui/core/test/canvas-artifact-bridge.test.mjs` | Controller ref-counting, `sha256` dedupe, late-listener replay, preview drop and re-read, cleanup on `stop()`. Reducer `files/invalidatePreview`. Bridge name checks, forged `sessionId`, staging `watch` (`NOT_READY`), `UNAVAILABLE`, error codes, and SHA-256 parity of Web Crypto and the plain JavaScript digest. | The bridge module does not exist. |

```bash
node --test packages/sdk/api/test/canvas-artifact-transport.test.mjs
node --test packages/sdk/test/unit/artifact-live-workspace.test.mjs
node --test packages/app/host/test/node-sdk-transport-artifact-live.test.mjs
node --test packages/app/ui/core/test/canvas-artifact-bridge.test.mjs
```

---

## Existing Covering Suites

Run on `pse-devws10` after `source /workspace/env.sh`, with `PG*` and `AZURE_*` unset. The SDK unit suite holds the prompt and skill size budget tests for the `SKILL.md` edit.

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
