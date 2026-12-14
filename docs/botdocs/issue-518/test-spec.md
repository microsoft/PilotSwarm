# Test Specification: Issue 518

Status: Proposed  
Pinned commit: `microsoft/PilotSwarm` `e72cfe00e24789d31ffe01a3d436da98e38e20dc`

## Summary

All regression tests run locally against fake SDK clients, fake artifact stores, and fake session catalogs with no live model or PostgreSQL server. Every new bug-reproducing test must fail on `origin/main` before the fix and pass after the fix.

## New Regression Tests

File: `packages/sdk/test/unit/copilot-sdk-v2-vision-attachments.test.mjs`

| # | Scenario | Expected pre-fix result | What passing proves |
|---|---|---|---|
| 1 | SDK 2 with per-session token differing from worker default (missing default and rejected default) | Fails on `main`: calls `listModels()`, returns `vision: false`, drops image as `no_vision_support` | `getModelVisionInfo` calls `rpc.models.list({ gitHubToken })` with the session token on both warm and cold paths; image is kept. |
| 2 | SDK 2 with valid worker default token belonging to another account | Fails on `main`: serves default account's cached list under `v2:` to every session | Default-token session calls `client.listModels()`; distinct-token sessions call `rpc.models.list({ gitHubToken })` with isolated token-scoped cache entries and no cross-account bleed. |
| 3 | SDK 1 with missing/rejected worker default token and valid different-account default | Passes on `main` (regression guard) | SDK 1 per-token client pooling and catalog isolation remain unchanged. |
| 4 | Full `runTurn` activity path on SDK 2 for a per-session token across turn 0 and turn 1 | Fails on `main`: drops image on turn 0 and turn 1 because `getOrCreate` warms `v2:` first | Image blob reaches `copilotSession.send` on turn 0 and turn 1 with zero `runtime.attachment_dropped` events. |
| 5 | Failed model list read (both `getModelVisionInfo` and full `runTurn` on SDK 1 and SDK 2) | Fails on `main`: no log emitted, event records `no_vision_support`, note says model lacks image support | Failure is logged via `console.warn` and activity `traceWarn`; event records `vision_check_failed` and no error text; note says the vision capability check failed. Genuine `vision: false` still emits `no_vision_support`. |
| 6 | Catalog image count limit (`max_prompt_images: 1`) with 3 images attached on SDK 1 and SDK 2 | Fails on `main` for SDK 2 per-session token; guard on SDK 1 | First image reaches `copilotSession.send`; images 2 and 3 drop with `too_many_images` and prompt note names both files. |
| 7 | Declared `vision.maxImages: 4` on a model whose catalog reports `max_prompt_images: 1` on SDK 1 and SDK 2 | Guard (verifies full `runTurn` path on both SDKs) | Declared capability wins and skips catalog; all 4 image blobs reach `copilotSession.send` with zero drop events. |
| 8 | Declared `vision: {}` with no count and 5 images supplied on SDK 1 and SDK 2 | Guard (verifies full `runTurn` path on both SDKs) | PilotSwarm's own cap of 4 (`ATTACHMENTS_MAX_COUNT`) applies; exactly 4 images reach `copilotSession.send`. |

## Existing Tests Covering Touched Code

Under the owner-approved `existing-test-edit` relaxation, only two tests in `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs` receive an SDK 2 branch while keeping SDK 1 assertions unchanged. All other existing test files run completely unmodified.

| Test file | Why it covers touched code |
|---|---|
| `packages/sdk/test/local/prompt-attachments.test.js` | Covers `sanitizePromptAttachmentRefs`, `getModelVisionInfo` contract, and `ManagedSession` blob pass-through. |
| `packages/sdk/test/unit/byok-vision-declaration.test.mjs` | Covers declared `vision` metadata on `ModelProviderRegistry` descriptors. |
| `packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs` | Covers cold `getModelVisionInfo` workspace pool keys, same-credential reuse, and per-user token isolation on both SDK 1 and SDK 2. |
| `packages/sdk/test/unit/copilot-runtime-idle-stop.test.mjs` | Covers `getModelVisionInfo` client leasing and warm-client binding across resets. |
| `packages/sdk/test/unit/session-proxy-turn-wire.test.mjs` | Covers `runTurn` activity wire whitelist including `attachments`. |

## Exact Commands

Run inside `/workspace/tasks/pilotswarm-issue-518` after `source /workspace/env.sh`:

```bash
# Build and typecheck SDK
npm run build --workspace=pilotswarm-sdk
npm run lint --workspace=pilotswarm-sdk

# Run new regression test file (default SDK 1 env and SDK 2 env)
node --test packages/sdk/test/unit/copilot-sdk-v2-vision-attachments.test.mjs
PILOTSWARM_COPILOT_SDK_V2=1 node --test packages/sdk/test/unit/copilot-sdk-v2-vision-attachments.test.mjs

# Run existing targeted unit tests under both SDK 1 and SDK 2
node --test \
  packages/sdk/test/unit/byok-vision-declaration.test.mjs \
  packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs \
  packages/sdk/test/unit/copilot-runtime-idle-stop.test.mjs \
  packages/sdk/test/unit/session-proxy-turn-wire.test.mjs

PILOTSWARM_COPILOT_SDK_V2=1 node --test \
  packages/sdk/test/unit/byok-vision-declaration.test.mjs \
  packages/sdk/test/unit/teardown-deadlines-and-idle-residuals.test.mjs \
  packages/sdk/test/unit/copilot-runtime-idle-stop.test.mjs \
  packages/sdk/test/unit/session-proxy-turn-wire.test.mjs

# Run existing local prompt-attachments tests under both SDK 1 and SDK 2
npx --workspace=pilotswarm-sdk vitest run test/local/prompt-attachments.test.js
PILOTSWARM_COPILOT_SDK_V2=1 npx --workspace=pilotswarm-sdk vitest run test/local/prompt-attachments.test.js

# Repository privacy check
node scripts/check-repository-privacy.mjs
```
