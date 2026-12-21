# Implementation spec: Copilot integration id per `github` provider type (issue \#582)

Read `design-spec.md` first. Each step below is small and keeps the build green.

## Terms

| Term | Meaning |
|---|---|
| id | The value of `copilotIntegrationId` on a `github` provider type. |
| id part | The pool-key segment `"\0copilot-integration:<id>"`. It sits after the token and before the workspace-root part. |

## Steps

| # | File | Change |
|---|---|---|
| 1 | `packages/sdk/src/model-providers.ts` | Add optional `copilotIntegrationId?: string` to `ModelProviderConfig` and to `ResolvedProvider`, with doc comments. |
| 2 | `packages/sdk/src/model-providers.ts` | Add `COPILOT_INTEGRATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` and `validateCopilotIntegrationId(provider)`. It throws `Invalid copilotIntegrationId on provider "<id>": only github providers may set it.` for a non-`github` type, and `Invalid copilotIntegrationId on provider "<id>": use 1-64 letters, ...` for a bad value. Place it before `validateProviderHeaders`, outside that function's doc comment. |
| 3 | `packages/sdk/src/model-providers.ts` | Call `validateCopilotIntegrationId(p)` in the `ModelProviderRegistry` constructor loop, next to `validateProviderHeaders(p)`. |
| 4 | `packages/sdk/src/model-providers.ts` | In the `github` branch of `resolveCatalogProvider`, spread `copilotIntegrationId` when the type sets it. |
| 5 | `packages/sdk/src/provider-catalog.ts` | In the `github` branch of `resolveCatalogProviderCredential`, spread the type's `copilotIntegrationId`. A credential row has no id of its own. `buildRuntimeRegistry` already copies type fields into each instance, so no change there. |
| 6 | `packages/sdk/src/copilot-client.ts` | Add `COPILOT_INTEGRATION_ID_ENV = "GITHUB_COPILOT_INTEGRATION_ID"` and `copilotIntegrationEnv(id?: string)`. It returns `{ GITHUB_COPILOT_INTEGRATION_ID: id }` when `id` is set, else `{}`. |
| 7 | `packages/sdk/src/session-manager.ts` | Add `COPILOT_INTEGRATION_CLIENT_SEPARATOR = "\0copilot-integration:"`. Add `_buildPoolKey({ sdkVersion, byokOpenAi, token, copilotIntegrationId, workspaceRoot })`, the one place a key is spelled. A key without an id is spelled as before. |
| 8 | `packages/sdk/src/session-manager.ts` | `_parsePoolKey` also returns `copilotIntegrationId`, read from the id part. |
| 9 | `packages/sdk/src/session-manager.ts` | `_lookupPooledClient` builds its canonical key with `_buildPoolKey` and keeps the id. `_findStartedClientForCredential` skips a started client whose id differs from the target's. |
| 10 | `packages/sdk/src/session-manager.ts` | `ensureClient(token, byokOpenAi, workspaceRoot, sdkVersion, copilotIntegrationId)`: drop the id for a BYOK client, build the key with `_buildPoolKey`, and add `copilotIntegrationEnv(id)` to the runtime env. `ensureClientForKey` passes the parsed id. |
| 11 | `packages/sdk/src/session-manager.ts` | Session create and resume: take the id from the resolved provider when it is `github` and the transport is not BYOK. Build `desiredClientKey` with `_buildPoolKey` and pass the id to both `ensureClient` calls. |
| 12 | `packages/sdk/src/session-manager.ts` | `getModelVisionInfo`: build the cold key with `_buildPoolKey` and `_copilotIntegrationIdFor(normalizedRef)`. Add `_copilotIntegrationIdFor(model)`, which never throws. Place it before the doc comment of `_resolveProviderConfig`. |
| 13 | `packages/sdk/src/session-manager.ts` | `resolveModelSessionOptions` returns `copilotIntegrationId` for a `github` model that has one. Widen its return type. |
| 14 | `packages/sdk/src/regen-worker.ts` | Widen `RegenWorkerDeps.resolveModelOptions` and the local `resolved` type with `copilotIntegrationId?: string`. Add `copilotIntegrationEnv(resolved.copilotIntegrationId)` to the distiller client env. |
| 15 | `docs/developer/reference/configuration.md` | Add the section "Copilot Integration Id (`copilotIntegrationId`)" before "Tool Catalog Overflow". It also says that the image-support lookup and the regen distiller use the id. |
| 16 | `CHANGELOG.md` | Add the entry under `## Unreleased`. |

## Not changed

| Item | Reason |
|---|---|
| Pool keys and env of clients without an id | Requirement 3. |
| `session-proxy.ts` summarizer and `listModels` activity | They do not run a session of the type. See design spec section (f). |
| SQL, CMS migrations, orchestration versions | Not needed. |
| Existing tests | None edited. |
