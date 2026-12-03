# Copilot SDK 2.0.3 / runtime 1.0.116 migration

Validation date: 2026-12-02. This upgrade does not change a model catalog,
session orchestration version, database schema or Workflow controller version.
It moves to the newest stable 2.x release on the configured package feed.
`2.0.4-preview.1` is present, but no stable 2.0.4 is available.

## Packaging boundary

The SDK was renamed from `@github/copilot-sdk` to `@microsoft/copilot-sdk`.
PilotSwarm pins `@microsoft/copilot-sdk` 2.0.3 exactly in the published SDK
manifest, the HorizonDB-store manifest (dev dependency) and
`package-lock.json`. SDK 2.0.3 declares `copilotCliVersion` 1.0.116 and ships
the runtime in exact-pinned optional platform packages
(`@microsoft/copilot-sdk-<platform>` 2.0.3: `copilot-runtime` launcher plus the
native `runtime.node`). All eight platform packages stay in the lockfile.

The `@github/copilot` 1.0.112 pin is removed. SDK 2 never resolves or spawns
that package: a spawned connection runs the platform package's launcher unless
`COPILOT_CLI_PATH` overrides it. Keeping the old pin would ship a second,
unused runtime of a different version, which is the misalignment the pin used
to prevent. The SDK version alone now fixes the runtime version.

The new lockfile entries were resolved through the configured package feed and
are recorded with their public `registry.npmjs.org` tarball URLs and the same
integrity hashes, like every other entry. SDK 2.0.3 also moves its `koffi`
FFI dependency from 3.3.6 to 3.3.7; every optional Koffi platform package moves
with it.

## Runtime connection

SDK 2 hosts the native runtime inside the application process by default. A
PilotSwarm worker must not: a native crash would take the worker down, every
pooled client needs its own process environment (`COPILOT_HOME`, credentials),
and runtime-loss detection (issue 329) watches the runtime child process.
`createCopilotClient` in `src/copilot-client.ts` therefore always passes
`runtime: RuntimeConnection.forSpawnedStdio(...)`. An explicit connection also
ignores an ambient `COPILOT_SDK_DEFAULT_CONNECTION`. All production clients
(durable sessions, title summaries, the regeneration distiller and model
listing) still go through that function.

Process settings moved from the client to the spawned connection
(`runtimeProcess` in `PilotSwarmCopilotClientOptions`). A supplied `env`
replaces the inherited environment, so callers pass `{ ...process.env,
COPILOT_HOME: ... }`; this keeps `PATH`, Windows `SystemRoot` and the worker's
credentials as before. The client `mode` is now required; PilotSwarm passes
`"coding-agent"`, the SDK 1.x default capability set, so the built-in tool,
instruction and agent defaults are unchanged. `"empty"` mode is a separate
product decision.

The runtime is still started with `--headless ... --stdio`, so the
`child_process` diagnostics-channel claim in `copilot-runtime-monitor.ts`
binds it. A spawn check against the installed package reported runtime
1.0.116, protocol 4, a `pong` ping, and a `copilot-runtime` child process with
`--headless --no-auto-update --log-level error --stdio --no-auto-login`.

## Option restructuring

Client options use the nested SDK 2 groups: `github.token`,
`github.useLoggedInUser`, `observability.logLevel` and
`models.requestHandler`. Session options use `tools.definitions`,
`tools.availableTools`, `tools.excludedTools`, `tools.largeOutput`,
`permissions.onRequest`, `hooks.handlers`, `hooks.enableRepositoryHooks`,
`instructions.skipCustomInstructions`, `filesystem.additionalDirectories`,
`events.streaming`, `events.includeSubAgentStreamingEvents`,
`agents.definitions`, `agents.localDiscoveryOnly`,
`agents.excludedBuiltinAgents`, `skills.directories`, `mcp.servers`,
`state.infiniteSessions` and `inference.reasoningEffort` / `contextTier`.
SessionManager builds them typed as `SessionOptionsBase` and merges the
Workflow-tool overrides per group, so a nested group is never replaced by a
shallow spread. Resume options carry no `sessionId`; create adds it.
PilotSwarm's own `ManagedSessionConfig.hooks` and `onPermissionRequest` keep
their names and are mapped into the SDK groups.

SDK 2.0.3 also accepts the old flat names through a private compatibility
layer. PilotSwarm does not rely on it.

## Provider routing

SDK 2 rejects the singular session `provider`. `byokSessionOptions()` routes a
BYOK model through one named connection (`pilotswarm`), registers the model
under it (`wireModel` is the catalog's model name, so request bodies and the
typed-overflow policy lookup are unchanged; the provider-local id is a
collision-free Base64URL encoding prefixed with `m_`), makes the connection the
default and disables Copilot
API models (`github.capi.enabled: false`). That is the routing the old option
implied, without requiring GitHub authentication. The catalog's BYOK capability
overrides (context window, vision) move from the session `modelCapabilities` to
the registered model's `capabilities`. Native workers and adopted repository
agents name the same model id as the session.

Credentials and bearer-token callbacks are not persisted, so these options are
passed on every create and resume, as the provider was before. A session that
moves to a GitHub Copilot model gets `capiSessionOptions()` (`capi.enabled:
true`, `defaultProvider: null`) so a previously persisted BYOK routing choice
cannot survive the switch. The workload-identity `bearerTokenProvider` callback
stays on the connection; it ignores the new `{ providerName, sessionId }`
argument.

The typed tool-catalog overflow handler is unchanged and remains limited to
explicitly opted-in OpenAI/Azure Chat Completions clients; native GitHub
Copilot, Anthropic and Responses API clients receive no handler.

## Events and tools

SDK 2 replaces `tool.execution_partial_result` with append-only
`tool.shell_output` chunks, hundreds per second for a chatty command (one
2,000-line PowerShell call produced 646 chunks of 69–1,152 bytes). Recording
each chunk would be one CMS insert per chunk. ManagedSession coalesces them
per tool call (`shell-output-coalescer.ts`): one
`tool.execution_partial_result` (or `native.tool.execution_partial_result`
for a native child) at most every 250 ms or as soon as 8 KB are waiting, with
a call's remainder flushed before its `tool.execution_complete` and every
remainder flushed when the turn ends, including an abort, error or timeout.
An event carries only `toolCallId`, `partialOutput` and `durableSessionId`
(plus `nativeAgentId` for a child): no copied tool name or arguments
(issue #121). Partial output stays out of the turn's collected events, which
nothing reads it from. The runTurn activity writes these records one at a
time, so their CMS `seq` follows the output order the transcript and activity
views join them in. Sub-agent attribution
uses the envelope `agentId`, which PilotSwarm already read first.

The runtime reports a registered BYOK model by its canonical selection id
(`pilotswarm/<id>`) in event fields such as `assistant.usage.model` and
`subagent.started.model`. ManagedSession maps those back to the catalog model
name (`catalogModelName`), so turn metrics, per-model token statistics and
native task rows keep the names they had with SDK 1.x.

The runtime's default tool catalog is unchanged from 1.0.112 (on Windows the
shell family is `powershell`, as before). The tool-collision list adds the SDK
2 `BuiltInTools.Isolated` names `task_complete`, `exit_plan_mode`, `send_inbox`
and `context_board`; no PilotSwarm tool uses them. PilotSwarm's durable
`ask_user` still overrides the built-in deliberately.

## Validation

Run from the repository root after `npm install` (Node 24):

```sh
npm run build
npm run lint --workspace=packages/sdk
npm run test:unit --workspace=packages/sdk
npm exec --workspace=packages/sdk -- vitest run \
  test/local/copilot-provider-compatibility.test.js \
  test/local/copilot-runtime-migration.test.js \
  test/local/runtime-loss.test.js \
  test/local/session-manager-shutdown.test.js \
  test/local/tool-name-collisions.test.js
./scripts/run-tests.sh --all-providers
node --env-file=.env packages/sdk/test/live-copilot-providers.mjs \
  --config .model_providers.json \
  --models <available-qualified-model-list> \
  --require-types <available-provider-types>
node packages/sdk/test/manual/copilot-runtime-long-tool.test.mjs
npm run check:privacy
```

Evidence for this change, on Windows x64 (Node 24.22.3) with a disposable
PostgreSQL 16 (`max_connections=1500`, as CI uses). Every failure below was
compared with the same files at the base commit (SDK 1.0.34 / runtime 1.0.112)
in a separate worktree on the same machine:

- `npm run build` and `npm run lint --workspace=packages/sdk` pass.
- `npm run test:unit --workspace=packages/sdk`: 3,132 tests, 3,095 passed,
  20 failed, 8 cancelled, 9 skipped. The 20 failures and 8 cancellations are
  the base commit's, in the same seven files (POSIX shell tools, bash-based
  scripts, git fixtures); none touches the SDK.
- Real runtime, synthetic model endpoints: `copilot-provider-compatibility`
  (all five provider wire paths, streaming and non-streaming, tool call,
  usage, warm turn and cold resume across a new process), `runtime-loss` and
  `session-manager-shutdown` pass. `copilot-runtime-migration` passes 9 of
  12; the other three fail identically at the base commit on Windows: the two
  1.0.83 fixtures embed an unescaped Windows path into JSON, and the
  default-catalog assertion lists the Linux `bash` family.
- The worker-registry half of `tool-name-collisions` passes; its live-model
  half needs a real GitHub token.
- Every local test file that needs no model or GitHub token (360 files,
  4,087 tests): 3,947 passed, 69 failed, 71 skipped. One failure was a real
  regression, fixed by `catalogModelName` (a native worker's
  `subagent.started` reported `pilotswarm/<model>`); its file was rerun and
  now fails only in the base commit's cases. The remaining failures are the
  base commit's on this machine (`bash`, `pgrep`, POSIX paths, Windows line
  endings in a file-hash check).

Not validated here, and owed before release: the Linux suite
(`./scripts/run-tests.sh --all-providers`, including the three Windows-only
migration cases, the real-CLI Workflow tool tests and
`native-reserved-tool-names`), any test that needs a real model or GitHub
token, the credentialed live-provider gate, the 30-minute long-tool probe and a
worker image build with the Linux platform package. Saved-session resume was
checked only with the synthetic 1.0.83 fixtures and sessions written by
runtime 1.0.116 itself, not with sessions written by runtime 1.0.112.

Incremental 2.0.3 verification on 2026-12-02: the repository build passed,
the Copilot client unit file passed 79/79 tests, and
`copilot-provider-compatibility` passed all 19 cases. A direct spawned
connection reported runtime 1.0.116, protocol 4. The migration file passed
9/12 cases; its three failures are the previously observed Windows-only
fixture path and default-shell assertions. `runtime-loss` could not run because
PostgreSQL was stopped, and the live half of `tool-name-collisions` needs a
GitHub Copilot token. These remain release-gate evidence to collect.

## Rollout boundary

No session data is rewritten; the option restructuring does not change the
persisted session format. Sessions that ran with the old singular provider
resume with an explicit model and the registered connection. Frozen session
orchestration versions and Workflow controller trees are unchanged. A rollback
to SDK 1.0.34 needs the old `@github/copilot-sdk` and `@github/copilot` pins
back; sessions written by runtime 1.0.116 are not validated on runtime 1.0.112.
