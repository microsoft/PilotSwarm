# Test spec: Copilot integration id per `github` provider type (issue \#582)

All commands run in the worktree root on a Linux dev box with Node 24 and a local PostgreSQL 16. No test here needs PostgreSQL. Before each run, unset the ambient `PG*`, `AZURE_*` and `GITHUB_COPILOT_INTEGRATION_ID` variables.

Unit tests import `packages/sdk/dist`, so build first:

```bash
npm run build --workspace=pilotswarm-sdk
```

## New regression tests

File: `packages/sdk/test/unit/provider-copilot-integration-id.test.mjs`.

| # | Test | Fails before the fix because |
|---|---|---|
| 1 | The type's id reaches the resolved provider on every path: file registry, `resolveProviderCredential`, and `buildRuntimeRegistry` for a personal instance. A plain `github` type has no id. | `resolve()` drops the field. |
| 2 | The catalog refuses the field on a non-`github` type and refuses malformed values, naming the provider. Good values load. | The registry accepts any value. |
| 3 | Pool keys carry the id and parse back. A key without an id is spelled as before. | `_buildPoolKey` does not exist. |
| 4 | A session on the type gets its own pool key on SDK v1 and v2, and `ensureClient` receives the id. A plain `github` session gets no id and a different key. | The key has no id part. |
| 5 | On SDK v1 and v2, `ensureClient` sets `GITHUB_COPILOT_INTEGRATION_ID` only for a client with an id. It reuses that client and drops the id for BYOK. | The env never has the variable. |
| 6 | `getModelVisionInfo` for a session on the type, on a cold worker, prepares a client at a key with the id part. | The vision key has no id part. |
| 7 | `_findStartedClientForCredential` never borrows a started client with another id, in either direction. | Keys with and without an id cannot differ. |
| 8 | `resolveModelSessionOptions` returns the id for a model on the type and none for a plain `github` model. | The field is dropped. |
| 9 | The regen LLM distiller starts its runtime with the variable set when the resolved model carries an id, and without it otherwise. A stub runtime records its env. | The distiller env never has the variable. |

Added after review round 1:

| # | Test | Fails before the round-2 change because |
|---|---|---|
| 10 | Two types that name the same id get distinct keys and clients on SDK v1 and v2. Instances of one type share its runtime on SDK v2. Resolve output carries the type id. | The key holds only the id. |
| 11 | A started client of another type with the same id is never borrowed across workspace roots. The same type's client is borrowed. | Borrowing compares only the id. |
| 12 | A catalog change adds or removes the id. Then a cold vision lookup reads through the runtime of the current id, on SDK v1 and v2. | The recorded key is reused as is. |
| 13 | Test 3 and test 4 also check the type part of the key. | The key has no type part. |
| 14 | The session switches from a BYOK model (SDK v1 and v2) or from another github token (SDK v1). Then a cold vision lookup reads through the configured type's runtime, with the new token. | The recorded transport and token are reused. Added after review round 2. |

The live negative control now runs in the same manager as a served session of the configured type. Without the feature, the configured turn is refused and the test fails. It also checks that both sessions recorded a key, and that their pooled clients exist and differ.

Each test must fail on `origin/main` (after the test file is added) and pass with the fix. Command:

```bash
cd packages/sdk && node --test test/unit/provider-copilot-integration-id.test.mjs
```

## Opt-in live test (not run here)

File: `packages/sdk/test/local/copilot-integration-id-live.test.js`. It needs `PILOTSWARM_LIVE_MODEL_TESTS=1` and a `GITHUB_TOKEN` for a Copilot seat that has `mai-code-2.1`. No such token is available here, so it is not run. The owner ran it on the reference commit, and it passed on SDK v1 and v2.

```bash
cd packages/sdk && PILOTSWARM_LIVE_MODEL_TESTS=1 npx vitest run test/local/copilot-integration-id-live.test.js
```

## Existing tests that cover the touched code

| File | Covers |
|---|---|
| `test/unit/provider-headers.test.mjs` | Registry validation loop next to the new check. |
| `test/unit/provider-credentials.test.mjs`, `test/unit/provider-workload-identity.test.mjs`, `test/unit/model-list-unavailable.test.mjs` | `resolveProviderCredential`, `buildRuntimeRegistry`, resolve output. |
| `test/unit/provider-wire-api.test.mjs` | Resolve output and BYOK client keys. |
| `test/unit/copilot-client.test.mjs` | `createCopilotClient` env handling. |
| `test/unit/copilot-runtime-idle-stop.test.mjs`, `test/unit/session-workspace-binding.test.mjs`, `test/unit/session-workspace-release.test.mjs` | Pool keys, `ensureClient`, workspace-root key part. |
| `test/unit/copilot-sdk-v2-vision-attachments.test.mjs`, `test/unit/byok-vision-declaration.test.mjs` | `getModelVisionInfo`. |
| `test/unit/regen-opening.test.mjs` | Regen worker. |

Command:

```bash
cd packages/sdk && node --test test/unit/provider-headers.test.mjs test/unit/provider-credentials.test.mjs \
  test/unit/provider-workload-identity.test.mjs test/unit/model-list-unavailable.test.mjs test/unit/provider-wire-api.test.mjs \
  test/unit/copilot-client.test.mjs test/unit/copilot-runtime-idle-stop.test.mjs test/unit/session-workspace-binding.test.mjs \
  test/unit/session-workspace-release.test.mjs test/unit/copilot-sdk-v2-vision-attachments.test.mjs \
  test/unit/byok-vision-declaration.test.mjs test/unit/regen-opening.test.mjs
```

## Wider check (finalize only)

The owner asked for the SDK's full unit suite once on the final head and once on `origin/main` `4541405a8`, compared by failing test names:

```bash
npm run test:unit --workspace=pilotswarm-sdk
```

On `origin/main`, 7 unit tests already fail locally. The change must add no new failure.
