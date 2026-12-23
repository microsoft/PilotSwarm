# Design spec: Copilot integration id per `github` provider type (issue \#582)

Status: implemented.
Base: `origin/main` at `4541405a8`.

## (a) Summary

A model that Copilot offers only to the Copilot CLI is refused through PilotSwarm with `Model "mai-code-2.1" is not available.`
The runtime that PilotSwarm starts announces a different client id, and there is no way to change that id for some sessions only.
The fix lets a `github` provider type name the id, and runs that type's sessions on their own runtime process started with it.

## (b) Background

PilotSwarm runs each session through a Copilot runtime process, a child process that the Copilot SDK starts. The session manager keeps a pool of these processes and picks one for each session.

| Name | Meaning |
|---|---|
| integration id | The client id that the runtime sends to the Copilot API. The API uses it to decide which models the caller sees. |
| `GITHUB_COPILOT_INTEGRATION_ID` | Environment variable that the runtime reads once, when its process starts. It sets the integration id. |
| pool key | The string that names one pooled runtime process. Two sessions with the same pool key share one process. |
| `ensureClient` | The session-manager function that returns the pooled runtime client for a pool key, and starts it when it is missing. |
| `copilotIntegrationId` | New optional string field on a `github` provider type in the model catalog. |

## (c) Repro

A worker serves two `github` provider types on SDK v2. Type `copilot-cli` holds `mai-code-2.1`. Type `copilot` holds `gpt-5.3`. Both use the same GitHub token.

| Step | What happens | Value or state after it |
|---|---|---|
| 1 | A user starts a session on `copilot-cli:mai-code-2.1`. | Session model is `copilot-cli:mai-code-2.1`. |
| 2 | The session manager builds the pool key. On SDK v2 the key holds no token. | Pool key `"v2:"`. |
| 3 | `ensureClient` starts a runtime for `"v2:"` with the worker environment. | `GITHUB_COPILOT_INTEGRATION_ID` is not set. The runtime sends `copilot-sdk`. |
| 4 | The runtime asks the Copilot API for the model. | The model list for `copilot-sdk` has no `mai-code-2.1`. |
| 5 | The session create fails. | The user sees `Model "mai-code-2.1" is not available.` |

The only workaround today is to set `GITHUB_COPILOT_INTEGRATION_ID` on the whole worker. Then every session on that worker, including every `copilot` session, sends the CLI id.

## (d) Why it happens

The runtime takes the integration id only from its process environment, and the session manager gives every runtime the worker's environment unchanged. Also, all SDK v2 sessions of one transport share one runtime process. So no session can get a different id than its neighbours.

The Source References table at the end gives the code evidence on `4541405a8`.

## (e) The fix

A `github` provider type may set `copilotIntegrationId`. A session of that type gets a pool key with two extra parts: the id and the type. Its runtime starts with `GITHUB_COPILOT_INTEGRATION_ID` set to the id.

The same repro with the fix. Type `copilot-cli` now sets `"copilotIntegrationId": "copilot-developer-cli"`.

| Step | What happens | Value or state after it |
|---|---|---|
| 1 | A user starts a session on `copilot-cli:mai-code-2.1`. | The resolved provider carries `copilotIntegrationId: "copilot-developer-cli"`. |
| 2 | **The pool key gets the id part and the type part.** | Pool key `"v2:\0copilot-integration:copilot-developer-cli\0copilot-type:copilot-cli"`. |
| 3 | **`ensureClient` starts a new runtime with the variable set.** | The runtime sends `copilot-developer-cli`. |
| 4 | The runtime asks the Copilot API for the model. | The model list has `mai-code-2.1`. |
| 5 | The session runs. | `assistant.usage.model` is `mai-code-2.1`. |
| 6 | Another user starts a session on `copilot:gpt-5.3`. | Pool key stays `"v2:"`. That runtime keeps the default id. |

On SDK v1 the key also holds the token: `"<token>\0copilot-integration:copilot-developer-cli\0copilot-type:copilot-cli"`. A plain `copilot` session on the same token keeps the key `"<token>"`.

The type part keeps types apart. If a second type `copilot-cli-b` names the same id, its sessions get their own runtime. Every shared and personal instance of `copilot-cli` still shares the type's runtime. A personal instance keeps its type id, because the runtime registry records it next to the instance name.

Three other places pick a runtime for a session of the type, and all use the same rule:

| Place | What it does with the id |
|---|---|
| Session resume | Rebuilds the same key, so a cold resume lands on a runtime with the id. |
| `getModelVisionInfo` | Reads the model list through a runtime with the type's id. It never borrows a started runtime of another id or type. A key recorded on an earlier turn is checked against the requested model's current id first. If they differ, the key is built again from the current transport and token. |
| Regen LLM distiller (opt-in) | Starts its one-shot runtime with the variable when the resolved distiller model is on such a type. |

The catalog load checks the field. It refuses the field on a type that is not `github`. It refuses a value that is not 1 to 64 letters, digits, `.`, `_` or `-` that starts with a letter or digit. The error names the provider.

## (f) What the fix does not cover

| Case | Example |
|---|---|
| Session title summarizer | The summarizer does not ask for the configured `github` default model. For a `github` default it uses the worker token and the runtime's default id, with a utility model from the Copilot catalog or `gpt-4o-mini`. The type's id plays no part there. |
| The `listModels` activity | It lists models with the worker token and the default id, as before. |
| A worker that sets `GITHUB_COPILOT_INTEGRATION_ID` itself | Runtimes without a type id keep inheriting the worker value, as before. |
| Known ids only | The check is on format. A wrong id such as `vscode-chatt` loads, and Copilot then refuses the model. |
| Model quality per SDK | The issue notes vision answers that differ between SDK v1 and v2 for `mai-code-2.1`. That is model behaviour, not routing. |

## (g) Rejected alternatives

| Alternative | Why it was rejected |
|---|---|
| Set `GITHUB_COPILOT_INTEGRATION_ID` on the worker. | It changes the id of every session on the worker. Requirement 3 forbids that. |
| A general runtime environment map on the type. | A catalog could then set any runtime variable, for example `COPILOT_CLI_PATH`. The narrow field keeps the change small. |
| An allowlist of known ids. | Copilot adds client ids without notice. A format check refuses garbage and needs no release for a new id. |
| A per-session SDK option. | Neither SDK has one. SDK v2 `RuntimeHostConfiguration.integrationId` applies only to the in-process runtime host, which PilotSwarm does not use. |
| `COPILOT_INTEGRATION_ID_OVERRIDE`. | It had no effect in the checks that the issue reports. |

## (h) Compatibility and risks

| Topic | Effect |
|---|---|
| Pool keys | A key without an id is spelled byte for byte as before. All key spelling now goes through one helper, `_buildPoolKey`. |
| Runtime environment | A client without an id gets the same environment as before. |
| Resolve output | Only a `github` type with the field gains `copilotIntegrationId` and `copilotIntegrationTypeId`. Every other resolve output is unchanged. |
| BYOK | A BYOK client never takes an id, even when a caller passes one. |
| Older releases | An older release ignores the unknown field. Its sessions behave as today. |
| Downstream patch | The field name `copilotIntegrationId` and its meaning match the reference. A downstream patch of the reference retires by a plain release import. |
| Extra processes | Each type with an id adds one runtime process per SDK line, token (v1 only) and workspace root. Only types with the field pay this. |
| Claimed identity | The id tells Copilot which client calls. The configuration reference tells operators to use only an id whose use they may claim. |

### Changes compared with the reference (`b746cc455`)

The reference is kept in design and in every name. These changes were made:

| Change | Why |
|---|---|
| The two new helpers are placed outside the existing doc comments. | In the reference, `validateCopilotIntegrationId` and `_copilotIntegrationIdFor` sat between an existing doc comment and its function, so the old comments described the wrong function. |
| One helper, `copilotIntegrationEnv`, builds the environment part in both the session manager and the distiller. | One spelling of the variable name, used by every runtime start. |
| The configuration reference also says that the image-support lookup and the regen distiller use the id. | Operators can see every place that the id reaches. |
| The pool key also names the type that set the id, and the runtime registry keeps that type id on each personal instance. | The reference pooled by id only, so two types that named the same id shared one runtime. Requirement 2 says sessions of the type never share a runtime with another type. |
| A cold image-support lookup checks a key recorded on an earlier turn against the requested model's current id. If they differ, it builds the key again from the current transport, token and SDK, and keeps the workspace. | With the reference, a catalog change or a model switch between turns made the lookup read models through the old runtime. |
| The live test's negative control runs in the same manager as a served session of the configured type, on SDK v1 and v2. | The reference control ran alone, so it also passed without the feature. |
| New unit tests cover the SDK v2 runtime env, the vision lookup, borrowing of started runtimes and the regen distiller. Others cover `resolveModelSessionOptions`, types that share an id, and the rebind. | These are new coverage: the reference tests did not exercise these paths. |

## (i) Rules relaxed for this change

| Rule | Why the fix needs it | What it touched | Approval |
|---|---|---|---|
| `changelog` | The owner asked for a CHANGELOG entry in this PR. | `CHANGELOG.md`: one new entry under `## Unreleased`, titled "Copilot integration id on a github provider type". No other line changed. | The owner (GitHub `affandar`), 2026-12-21, in the owner session. |

No existing test was edited or deleted. No SQL migration and no orchestration version were added.

## Source References

All lines are on `origin/main` `4541405a8`.

| Fact | Where |
|---|---|
| Runtime env is `process.env` plus `COPILOT_HOME` only. | `packages/sdk/src/session-manager.ts:2387-2390` |
| The SDK v2 pool key omits the token, so all v2 sessions of one transport share a process. | `packages/sdk/src/session-manager.ts:2362-2366` |
| Session create and resume build the same key. | `packages/sdk/src/session-manager.ts:3674-3678` |
| The model-catalog lookup behind `getModelVisionInfo` builds the same key. | `packages/sdk/src/session-manager.ts:1875-1878` |
| The regen LLM distiller starts its own runtime with `process.env`. | `packages/sdk/src/regen-worker.ts:747-751` |
| A `github` resolved provider carries no integration id. | `packages/sdk/src/model-providers.ts:695-702`, `packages/sdk/src/provider-catalog.ts:593-601` |
