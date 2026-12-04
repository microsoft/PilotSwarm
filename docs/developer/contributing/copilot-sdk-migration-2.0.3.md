# Copilot SDK 2.0.3 / runtime 1.0.116 migration

Validation date: 2026-12-02. This upgrade does not change a model catalog,
session orchestration version or Workflow controller version. Its only
database change is migration 0106: two `sessions` columns for the SDK claim
(below) and the `copilot.sdk_v2` flag.
It moves to the newest stable 2.x release on the configured package feed.
`2.0.4-preview.1` is present, but no stable 2.0.4 is available.

## Side by side behind `copilot.sdk_v2`

SDK 2 is a major version, so it rolls out behind a feature flag, like native
Copilot tasks did. Both SDKs are installed, and each session runs on one:

| Setting | New sessions | Existing sessions |
|---|---|---|
| `PILOTSWARM_COPILOT_SDK_V2=off` (default) | SDK 1.0.34 / runtime 1.0.112, whatever the flag says | Their own SDK |
| `=flag`, `copilot.sdk_v2` off for the owner | SDK 1 | Their own SDK |
| `=flag`, `copilot.sdk_v2` on for the owner | SDK 2.0.3 / runtime 1.0.116 | Their own SDK |
| `=force` | SDK 2 whatever the flag says | Their own SDK |
| A registered worker without this build | SDK 1 whatever the flag or setting says | Their own SDK |

- The worker setting `PILOTSWARM_COPILOT_SDK_V2` (`copilotSdkV2` on
  `PilotSwarmWorker`) is the operator's switch, and it is `off` by default:
  deploying this build changes nothing until an operator sets `flag` (or
  `force`). One worker set to `flag` already admits SDK 2 for new sessions,
  so set it only after every worker runs this build (see the fleet check).
  Workers report it as `copilotSdkV2Capability` in their feature-flag state.
- The flag is a normal feature flag: off for the cluster, and each person may
  turn it on for their own sessions. It has an effect only under `flag`.
- **A transcript keeps its SDK.** A session's transcript generation (the
  original, or one made by context regeneration) runs on one SDK for its
  life. Runtime 1.0.112 is not validated on state that runtime 1.0.116 wrote,
  and SDK 2 is not tested on the reverse.
  - A new generation (turn 0, or the first turn of a regeneration) decides
    from the worker setting, the owner's flag and the fleet check below, then
    **claims** the SDK in the catalog (`sessions.copilot_sdk`,
    `copilot_sdk_epoch`; `claimSessionCopilotSdk`). The first claim for a
    generation wins; every attempt, on any worker, runs on the winner, even
    one that wanted the other SDK. A claim never replaces a newer
    generation's.
  - Every turn reads the claim from the catalog row it already reads; no
    worker caches a session's SDK. A turn that does not name its generation
    (the recovery paths) reads the claim of the catalog row's live
    generation. A generation with no claim, or only an older generation's,
    was made before the upgrade or by a worker without this build: SDK 1.
  - If a claim's answer is lost and cannot be read back, the turn fails and
    retries. A resume whose catalog read fails runs the state it has on disk
    on the SDK that wrote it (its marker below), and with no local state fails
    and retries. It never guesses.
  - The claim has its own columns, so no writer of `creation_config`, old or
    new, can erase it.
  - An SDK 2 create first writes `.ps-copilot-sdk` (SDK and generation)
    into the session's state, which travels with its snapshots, so no SDK 2
    state exists without its marker. SDK 1 state is not marked: with SDK 2
    off, a session's files, snapshots and recovery are exactly as before.
    Each resume refuses state whose marker names another SDK or generation,
    and unmarked state for an SDK 2 session; an unreadable marker fails the
    turn. A create never stamps over another SDK's or generation's marker.
    An SDK 2 session is created only at the start of a generation (turn 0
    or an epoch start, which reset the directory first), never by the
    fallback of a call without a turn index, and a failed SDK 2 create
    removes its marker when nothing else was written. Only workers with
    this build check the marker.
  - This change does not alter which snapshot chain a call reads, resets or
    writes. The recovery paths (lossy replay, a lost live session,
    transcript corruption) pass no generation and use the generation-0
    chain, as they did before; that is a separate, existing issue.
  - Without a claiming catalog (a standalone `SessionManager`), the marker is
    the record; such a manager uses SDK 2 only when it has no session store,
    and a resume that names no generation takes the marker's.
- **Fleet check.** A worker without this build would resume an SDK 2
  session on SDK 1, and a rollout or a rollback mixes builds. So no new
  generation is put on SDK 2, under the flag or `force`, while any worker
  row in the registry, however old its heartbeat, does not report
  `copilotSdkV2Capability`. Workers recheck at every configuration poll
  (20 s by default) and log when the answer changes.
  A worker with this build counts as able whatever its own setting, `off`
  included.
  **The check is a guard, not a routing fence.** A worker without this build
  that starts later, or whose row was pruned, can still take an SDK 2
  session's turn, and it does not know the marker: it would run SDK 2 state
  on SDK 1. The `off` default is the barrier. **Before any worker is set to
  `flag` or `force`, drain every worker without this build and keep them
  out; never start one while SDK 2 transcripts can still resume.** Then set
  `flag` on every worker, so all of them admit new sessions the same way.
  Roll back with the setting, not by redeploying an older image. A real
  fence would route SDK 2 turns by an activity tag, which needs a new
  session orchestration version; this change does not add one.
- A session's title and its context distillation run on the SDK a resume
  would use; when it cannot be read in time, they use their deterministic
  fallback.
  Model listing, which belongs to no session, runs on SDK 2 only under `force`.
- Each SDK has its own pooled clients (`SessionManager` keys SDK 2 clients
  with a `copilot-sdk-2` prefix), so one runtime process never serves both.
- PilotSwarm builds every client and session option in the SDK 2 shape.
  `createCopilotClient({ copilotSdk: 1, ... })` returns an SDK 1 client
  (`src/copilot-sdk-legacy.ts`) that translates those options back to the
  flat SDK 1 names with SDK 2's own option-compatibility table, and turns the
  `byokSessionOptions` routing back into SDK 1's singular `provider`, the
  catalog model name and `modelCapabilities`. An SDK 1 session therefore sends
  the runtime the same options it did before the upgrade. An option SDK 1 has
  no name for fails loudly instead of being dropped. An SDK 1 client an
  embedder builds directly and gives `SessionManager` is adopted the same way
  (`adoptCopilotSdk1Client`), keeping its own transport and settings.
- On SDK 1 a BYOK session's runtime model is its catalog name, as before;
  on SDK 2 it is the encoded provider-local id (see below). Native workers and
  adopted agents are pinned to the matching id.

The real-runtime suites (`copilot-runtime-migration`,
`copilot-provider-compatibility`) run every case on both SDKs.
`live-copilot-providers.mjs --copilot-sdk 1` runs the live gate on SDK 1.

To finish the rollout, mark `copilot.sdk_v2` `alwaysOn`, then remove
`src/copilot-sdk-legacy.ts`, the 1.x packages and the worker setting.

## Packaging boundary

The SDK was renamed from `@github/copilot-sdk` to `@microsoft/copilot-sdk`.
PilotSwarm pins `@microsoft/copilot-sdk` 2.0.3 exactly in the published SDK
manifest, the HorizonDB-store manifest (dev dependency) and
`package-lock.json`. SDK 2.0.3 declares `copilotCliVersion` 1.0.116 and ships
the runtime in exact-pinned optional platform packages
(`@microsoft/copilot-sdk-<platform>` 2.0.3: `copilot-runtime` launcher plus the
native `runtime.node`). All eight platform packages stay in the lockfile.

While both SDKs run side by side, the SDK manifest also keeps
`@github/copilot-sdk` 1.0.34 and its `@github/copilot` 1.0.112 runtime pin.
SDK 2 never resolves or spawns `@github/copilot`: a spawned connection runs
the platform package's launcher unless `COPILOT_CLI_PATH` overrides it. Do not
set `COPILOT_CLI_PATH` on a worker that runs both SDKs: SDK 1 honors it too,
so it would point both at one runtime.

The new lockfile entries were resolved through the configured package feed and
are recorded with their public `registry.npmjs.org` tarball URLs and the same
integrity hashes, like every other entry. SDK 2.0.3 also moves its `koffi`
FFI dependency from 3.3.6 to 3.3.7. While SDK 1 stays installed, npm nests
its `koffi` 3.3.6 (and Koffi platform packages) under `@github/copilot-sdk`.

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
uses the envelope `agentId`, which PilotSwarm already read first. While the
durable event writes of an SDK 2 turn are backlogged, at most 4 MiB of
partial output waits; beyond that one notice replaces it. An SDK 1 turn
records its partial results as before.

The runtime reports a registered BYOK model by its canonical selection id
(`pilotswarm/<id>`) in event fields such as `assistant.usage.model` and
`subagent.started.model`. ManagedSession maps those back to the catalog model
name (`catalogModelName`), so turn metrics, per-model token statistics and
native task rows keep the names they had with SDK 1.x. Only ids an SDK 2
session registered are mapped; with SDK 2 off no name is rewritten.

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
orchestration versions and Workflow controller trees are unchanged.

Deploying this build alone puts no session on SDK 2: the worker setting is
`off` until an operator sets `flag`. To stop new SDK 2 sessions later, set
`PILOTSWARM_COPILOT_SDK_V2=off` on every worker. That is the only switch that also overrides people who turned the
flag on for themselves. Turning the cluster setting of `copilot.sdk_v2` off
is not enough while user overrides are allowed: also turn user overrides
off, and remove `force`. Workers adopt a flag change within one poll
interval. Transcripts already on SDK 2 stay on it, so keep running workers
with this build (both SDKs) until those sessions end. Never redeploy an older
image while SDK 2 sessions exist.
