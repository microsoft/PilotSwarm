# Implementation report: Copilot integration id per `github` provider type (issue \#582)

Status: approved after three review rounds. Ready to publish.
Base: `origin/main` at `4541405a8`. The merge of the latest `origin/main` was a no-op, because `origin/main` had not moved.

## What changed and why

A model that Copilot offers only to another client, such as `mai-code-2.1`, was refused through PilotSwarm. The runtime that PilotSwarm starts reads its client id only from its process environment. The change lets a `github` provider type name that id, and starts that type's sessions on their own runtime with it.

| Area | Change |
|---|---|
| Catalog | New optional field `copilotIntegrationId` on a `github` provider type. The load refuses it on any other type and refuses a malformed value. The error names the provider. |
| Resolve output | A `github` type with the field resolves with `copilotIntegrationId` and `copilotIntegrationTypeId`. Shared and personal instances both carry them. Every other resolve output is unchanged. |
| Runtime pool | A session of the type gets a pool key with an id part and a type part. Its runtime starts with `GITHUB_COPILOT_INTEGRATION_ID` set to the id. Keys and environments without an id are unchanged. BYOK clients never take an id. |
| Other callers | Session create and resume, the image-support model lookup and the opt-in regen LLM distiller use the same id. |
| Docs | A section in the configuration reference and an entry in `CHANGELOG.md`. |

## Changes compared with the reference (`b746cc455`)

The field name `copilotIntegrationId` and its meaning are unchanged. A downstream patch of the reference retires by a plain release import.

| Change | Why |
|---|---|
| Two new helpers sit outside existing doc comments. | In the reference, they sat between an existing doc comment and its function. |
| One helper, `copilotIntegrationEnv`, sets the variable for the session manager and the distiller. | One spelling of the variable name. |
| The pool key also names the type that set the id. | Two types that name the same id shared one runtime in the reference. Requirement 2 forbids sharing across types. |
| A cold image-support lookup builds its key again when the recorded key names another id than the requested model. | A catalog change or a model switch between turns made the reference read models through the old runtime. |
| The live negative control runs next to a served session of the configured type, in the same manager. | The reference control passed without the feature. |
| Nine more unit tests. | Coverage for SDK v2 env, vision lookup, borrowing, the distiller, type isolation, rebinding and model switches. |

## Deviations from the specs

None in the final state. The specs were updated in each review round to match the code.

## Tests run

All runs were on a Linux dev box with Node 24 and a local PostgreSQL 16. No test here needs PostgreSQL.

| Command | Where | Result |
|---|---|---|
| `node --test test/unit/provider-copilot-integration-id.test.mjs` | First 10 tests, on `origin/main` code | 0 pass, 10 fail (expected: the feature is missing) |
| same | Round-2 tests, on round-1 code | 8 pass, 5 fail (expected) |
| same | Round-3 test, on round-2 code | 13 pass, 1 fail (expected) |
| same file plus 12 existing targeted files (see test-spec.md) | Final head | 307 pass, 0 fail |
| `npm run lint` | Final head | pass |
| `node scripts/check-repository-privacy.mjs` | Final head | 0 findings |
| `npm run test:unit --workspace=pilotswarm-sdk` | Final head | 3,477 tests: 3,470 pass, 6 fail, 1 skipped |
| `npm run test:unit --workspace=pilotswarm-sdk` | `origin/main` `4541405a8` | 3,463 tests: 3,456 pass, 6 fail, 1 skipped |
| `test/local/copilot-integration-id-live.test.js` | Not run here | No Copilot token with `mai-code-2.1` is available. The owner ran it on the reference, and it passed on SDK v1 and v2. |

The full unit suite adds no new failure. The 6 failing tests are the same by name on both heads, and all are MCP tool-surface checks that need the MCP package built:

| Failing test on both heads |
|---|
| MCP set_model_default refuses scope user with purpose decision, naming the purpose, before any call |
| MCP set_model_default: purpose decision on the cluster reaches the Cluster Decision Default setter; chat is the default |
| both set_model_default tools write to the purpose's registered setter, never by its model kind |
| every capability is reachable on the MCP tool surface |
| set_model_default takes scope cluster or user and an optional purpose chat or decision, on MCP and the agent tool |
| the built MCP tools are the ones the source registers |

The issue reported 7 local failures on main. This dev box shows 6 on main. The script-environment check did not fail here.

## Review rounds

| Round | Verdict | Findings | What was done |
|---|---|---|---|
| 1 | Changes required | Blocker: two types with the same id shared a runtime. Blocker: a recorded key overrode the current id on a cold image-support lookup. Blocker: the live negative control passed without the feature. Two minor spec errors. | Added the type part to the pool key and kept the type id on personal instances. Rebound the recorded key to the current id. Paired the live control with a served session. Corrected both spec statements. |
| 2 | Changes required | Blocker: after a provider switch, the cold lookup kept the old transport or v1 token. Important: the live pair skipped the SDK v1 client comparison. | The cold lookup now builds the key again from the current transport, token and SDK, and keeps the workspace. The live pair requires both keys and compares the pooled clients. |
| 3 | Approved | None. | None. |

## Compatibility

No existing test was edited or deleted. The two test files are new. No existing surface was removed or changed in meaning. No SQL migration and no orchestration version were added. Checked with:

```bash
git diff --stat origin/main...HEAD
git diff --name-status origin/main...HEAD -- packages/sdk/test packages/app
```

The second command lists only two added files: `packages/sdk/test/local/copilot-integration-id-live.test.js` and `packages/sdk/test/unit/provider-copilot-integration-id.test.mjs`.

### Rules relaxed for this change

| Rule | Why the fix needs it | What it touched | Approval |
|---|---|---|---|
| `changelog` | The owner asked for a CHANGELOG entry in this PR. | `CHANGELOG.md`: one new entry under `## Unreleased`, titled "Copilot integration id on a github provider type". No other line changed. | The owner (GitHub `affandar`), 2026-12-21, in the owner session. |

No existing test line was edited, so no rule for existing tests was used.

## Changelog entry

```markdown
### Copilot integration id on a github provider type

A `github` provider type may set `copilotIntegrationId`. Sessions of that type
run on the type's own pooled Copilot runtime process, started with
`GITHUB_COPILOT_INTEGRATION_ID` set to that value, so they can reach a model
that Copilot offers only to that client. This covers session create and resume,
the image-support model lookup and the opt-in LLM distiller. Sessions of every
other type keep the runtime's default id. The catalog load refuses the field
on a non-`github` type and refuses a malformed value. See
`docs/developer/reference/configuration.md`.
```

## Follow-ups

| Item | Note |
|---|---|
| Run the live test on this head | It needs a Copilot token with `mai-code-2.1`. The command is in test-spec.md. |
| Title summarizer | It uses the worker token and the default id. A deployment whose default model needs the id gets a utility model title instead. |
| Vision answers on SDK v2 | The issue notes weaker image answers from `mai-code-2.1` on SDK v2. That is model behaviour, not routing. |
