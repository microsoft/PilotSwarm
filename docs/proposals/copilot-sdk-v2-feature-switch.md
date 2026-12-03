# PilotSwarm Dual-SDK Feature Switch: Copilot SDK 2.0 Side-by-Side

**Status:** **IMPLEMENTED** (2026-12-03) · **Date:** 2026-12-03 12:15 PST · **Base SHA:** `3ebb5ce34`

PilotSwarm adds a runtime feature flag named `copilot.sdk_v2` that runs `@microsoft/copilot-sdk@2.0.6` alongside `@github/copilot-sdk@1.0.34`. When the flag is off, workers execute the unmodified `1.0.34` code path. When the flag is on, workers run protocol `4` (`1.0.119`) and enable nine SDK 2.0 capabilities with lossless rollback.

---

## 1. Problem Before vs After

Operators need per-user opt-in, full-suite qualification, and instant rollback before retiring `@github/copilot-sdk@1.0.34`.

| Area | Hard Cutover Only | Side-by-Side `copilot.sdk_v2` Switch |
|---|---|---|
| **Default production path** | Replaces `1.0.34` for every user at deploy time. | Keeps `1.0.34` (`1.0.112`, protocol `3`) untouched by default. |
| **Per-user & cluster opt-in** | Requires separate stamp deployments. | Toggles per user or cluster in Admin Console via CMS migration `0106`. |
| **Rollback (`v2 -> v1`)** | Requires image rollback across pods. | Flips flag off; next turn recycles onto `1.0.34` over existing `events.jsonl`. |
| **SDK 2.0 enhancements** | Minimal compatibility shim only. | Activates all nine Bucket-1 capabilities only on `v2` sessions. |
| **Test qualification** | Runs only one SDK per branch. | Runs default `v1`, `--copilot-sdk-v2` full suite, SDK-agnostic smoke, and `v2` suite. |

### Goals and Non-Goals

- **Goals:** Keep `1.0.34` behavior identical when off, activate nine Bucket-1 `2.0.6` features when on, and add `--copilot-sdk-v2` test support.
- **Non-Goals:** Defer `SessionFsProvider`, `events.jsonl` rotation, `SkillProvider`, and `CopilotDecisions` to post-cutover iterations so `v2 -> v1` rollback stays lossless.

---

## 2. Core Model & Architecture Diagram

A thin backend selector routes client pooling, session options, tool metadata, hooks, and structured prompts by resolved SDK version.

| Term | Definition |
|---|---|
| **`copilot.sdk_v2`** | Code-owned CMS feature flag (`defaultEnabled: false`, `defaultAllowUserOverride: true`, `requiredCapability: null`). |
| **`PILOTSWARM_COPILOT_SDK_V2`** | Runner override (`1` or `true`) exported by `./scripts/run-tests.sh --copilot-sdk-v2` to force `v2` across suites. |
| **`V1Backend`** | Untouched `@github/copilot-sdk@1.0.34` (`@github/copilot@1.0.112`) stdio transport and flat `SessionConfig` path. |
| **`V2Backend`** | `@microsoft/copilot-sdk@2.0.6` (`1.0.119`) spawned-stdio path with all nine Bucket-1 capabilities enabled. |
| **Client Pool Prefix** | Pool key prefix (`v1:` vs `v2:`) that separates warm runtimes and recycles handles across flag toggles. |

<svg viewBox="0 0 880 300" xmlns="http://www.w3.org/2000/svg">
  <rect width="880" height="300" rx="10" fill="#0d1117" stroke="#30363d"/>
  <rect x="24" y="96" width="210" height="108" rx="8" fill="#161b22" stroke="#79c0ff" stroke-width="1.5"/>
  <text x="129" y="128" fill="#e6edf3" font-family="monospace" font-size="13" text-anchor="middle" font-weight="bold">resolveCopilotSdkVersion</text>
  <text x="129" y="152" fill="#8b949e" font-family="monospace" font-size="11" text-anchor="middle">1. Explicit call override</text>
  <text x="129" y="170" fill="#8b949e" font-family="monospace" font-size="11" text-anchor="middle">2. PILOTSWARM_COPILOT_SDK_V2</text>
  <text x="129" y="188" fill="#8b949e" font-family="monospace" font-size="11" text-anchor="middle">3. FeatureFlagCache(owner)</text>

  <line x1="234" y1="130" x2="310" y2="78" stroke="#8b949e" stroke-width="1.5"/>
  <line x1="234" y1="170" x2="310" y2="222" stroke="#56d364" stroke-width="2"/>

  <rect x="310" y="28" width="265" height="100" rx="8" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
  <text x="442" y="54" fill="#e6edf3" font-family="monospace" font-size="13" text-anchor="middle" font-weight="bold">V1Backend (Default Off)</text>
  <text x="442" y="76" fill="#8b949e" font-family="monospace" font-size="11" text-anchor="middle">@github/copilot-sdk@1.0.34</text>
  <text x="442" y="94" fill="#8b949e" font-family="monospace" font-size="11" text-anchor="middle">Runtime 1.0.112 · Protocol 3</text>
  <text x="442" y="112" fill="#ffa657" font-family="monospace" font-size="11" text-anchor="middle">Exact origin/main options</text>

  <rect x="310" y="162" width="265" height="114" rx="8" fill="#161b22" stroke="#56d364" stroke-width="1.5"/>
  <text x="442" y="188" fill="#56d364" font-family="monospace" font-size="13" text-anchor="middle" font-weight="bold">V2Backend (Flag On / Runner)</text>
  <text x="442" y="210" fill="#e6edf3" font-family="monospace" font-size="11" text-anchor="middle">@microsoft/copilot-sdk@2.0.6</text>
  <text x="442" y="228" fill="#8b949e" font-family="monospace" font-size="11" text-anchor="middle">Runtime 1.0.119 · Protocol 4</text>
  <text x="442" y="246" fill="#79c0ff" font-family="monospace" font-size="11" text-anchor="middle">9 Bucket-1 v2 capabilities</text>
  <text x="442" y="264" fill="#8b949e" font-family="monospace" font-size="11" text-anchor="middle">Per-session token · Shared proc</text>

  <line x1="575" y1="78" x2="640" y2="140" stroke="#8b949e" stroke-width="1.5"/>
  <line x1="575" y1="218" x2="640" y2="162" stroke="#56d364" stroke-width="1.5"/>

  <rect x="640" y="96" width="216" height="108" rx="8" fill="#161b22" stroke="#79c0ff" stroke-width="1.5"/>
  <text x="748" y="126" fill="#e6edf3" font-family="monospace" font-size="13" text-anchor="middle" font-weight="bold">Shared Session State</text>
  <text x="748" y="150" fill="#8b949e" font-family="monospace" font-size="11" text-anchor="middle">COPILOT_HOME/session-state</text>
  <text x="748" y="168" fill="#8b949e" font-family="monospace" font-size="11" text-anchor="middle">events.jsonl + snapshots</text>
  <text x="748" y="186" fill="#56d364" font-family="monospace" font-size="11" text-anchor="middle">Lossless v1 &lt;-&gt; v2 resume</text>
</svg>

---

## 3. Exact Contracts & Bucket-1 Capabilities on `V2Backend`

### 3.1 SDK Resolution Precedence

| Condition | Resolved SDK | Reason |
|---|---|---|
| Explicit `options.sdkVersion` is `"v1"` or `"v2"` | `options.sdkVersion` | Allows unit and dual-SDK switch tests to pin either version deterministically. |
| `PILOTSWARM_COPILOT_SDK_V2` is `"1"` or `"true"` | `"v2"` | Enables `./scripts/run-tests.sh --copilot-sdk-v2` across CMS and non-CMS suites. |
| `PILOTSWARM_COPILOT_SDK_V2` is `"0"` or `"false"` | `"v1"` | Forces `v1` baseline regardless of stored settings. |
| Env unset and `featureFlagCache` resolves `true` | `"v2"` | Honors cluster or per-user `copilot.sdk_v2` setting in production. |
| Env unset and cache absent or resolves `false` | `"v1"` | Preserves `1.0.34` as the safe default. |

### 3.2 Nine Bucket-1 Capabilities Enabled When `sdkVersion === "v2"`

| # | Capability | `V1Backend` Behavior | `V2Backend` Contract (`2.0.6`) |
|---|---|---|---|
| **1** | **Multi-tenant state isolation** | Unchanged CLI defaults. | Sets `state: { infiniteSessions, skipEmbeddingRetrieval: true, embeddingCacheStorage: "in-memory", enableCrossSessionStore: false }`. |
| **2** | **Per-session `github.token`** | One `CopilotClient` per user token. | Shares one `v2` runtime pool key across tokens and passes `github: { token, capi }` per session. |
| **3** | **`MessageOptions.source` & `displayPrompt`** | Sends `{ prompt, attachments }`. | Sets `source` (`"automation-cron"`, `"agent-<id>"`, `"system"`) and clean `displayPrompt` when `<system_context>` trails. |
| **4** | **`responseSchema` & Utility models** | Regex JSON parse on text reply. | Uses Zod `responseSchema` in `regen-worker` and `summarizeSession` (with safe text fallback) plus utility-model helper. |
| **5** | **`Tool.isTerminal: true`** | Extra LLM round after `regenerate_context`. | Marks `regenerate_context` (and user `isTerminal` tools) `isTerminal: true`; returns failure object on validation refusal. |
| **6** | **`Tool.idempotent: true`** | Omitted on wire. | Stamps `idempotent: true` onto read-only system, fact, graph, artifact, workflow-read, and inspect tools. |
| **7** | **`Tool.exposure: "explicit"`** | `guardNativeExternalTools` only. | Marks subagent-only external tools `exposure: "explicit"` while keeping hook guards as defense in depth. |
| **8** | **`Tool.onlyOverridesBuiltInTool`** | Static `overridesBuiltInTool` only. | Forwards `onlyOverridesBuiltInTool: true` on `v2` tools and strips `v2`-only fields when serializing for `v1`. |
| **9** | **v2 Hooks & `TranscriptRecovery`** | `onPreToolUse` and `onPreMcpToolCall`. | Wires `onPostToolUseFailure`, `onSubagentStart`, `onSubagentStop`, Workflow `onAgentStop` guard, and `session.transcript_recovered` event. |

---

## 4. Worked Turn & Rollback Traces

### 4.1 Live `v1 -> v2 -> v1` Toggle Trace

1. User starts session `S` with `copilot.sdk_v2 = false`; `SessionManager` pools key `v1:` (`1.0.112`) and writes `events.jsonl`.
2. User enables `copilot.sdk_v2 = true` in Admin Console; `FeatureFlagCache` refreshes within one poll cycle.
3. On turn 2, `SessionManager` computes `desiredClientKey = "v2:"`, recycles warm `v1` handle, and resumes `S` on `2.0.6` (`1.0.119`).
4. Turn 2 runs `bash` (`tool.shell_output`), `task(swarm-explore)` (`parentToolCallId` backfilled, bare `sdkModelName` preserved), and commits snapshot `v2`.
5. User flips `copilot.sdk_v2 = false`; turn 3 recycles onto `v1:` (`1.0.112`), resumes `events.jsonl`, and sees turn 2 tool outputs.

### 4.2 Binary Path & Unclean Stop Recovery Trace

1. If `COPILOT_CLI_PATH` is set globally, `V1Backend` reads `COPILOT_CLI_PATH_V1 ?? COPILOT_CLI_PATH`, while `V2Backend` reads `COPILOT_CLI_PATH_V2` only.
2. If a worker crashes mid-append (`SIGKILL`), `V2Backend` `resumeSession` inspects `copilotSession.transcriptRecovery`.
3. If `invalidLineNumbers.length > 0` or `sessionStartMoved` is true, `ManagedSession` emits `session.transcript_recovered` with recovery counts.

---

## 5. File Ownership & Quality Gates

| File Path | Ownership & Change Summary |
|---|---|
| `packages/sdk/package.json`, `packages/horizon-store/package.json` | Keep `@github/copilot-sdk@1.0.34` + `@github/copilot@1.0.112` AND add `@microsoft/copilot-sdk@2.0.6`. |
| `packages/sdk/src/feature-flags.ts`, `api/src/admin-diagnostics.js` | Register `copilot.sdk_v2` (`defaultEnabled: false`, `defaultAllowUserOverride: true`) and allowlist in `PUBLIC_FEATURE_KEYS`. |
| `packages/sdk/src/migrations/copilot-sdk-v2-flag-0106.ts`, `src/cms-migrations.ts` | Publish `copilot.sdk_v2` in CMS migration `0106` with quote-escaped schema identifier. |
| `packages/sdk/src/copilot-sdk-version.ts`, `src/copilot-client.ts` | Implement `resolveCopilotSdkVersion`, dual `createCopilotClient` (`v1` vs `v2`), BYOK/CAPI v2 builder, and v2 tool-field sanitizer. |
| `packages/sdk/src/session-manager.ts`, `src/managed-session.ts`, `src/native-subagents.ts` | Pool `v1:` vs `v2:` clients, per-session token, state isolation, `isTerminal`/`idempotent`/`exposure`/`onlyOverridesBuiltInTool`, v2 hooks, `source`/`displayPrompt`, `transcriptRecovery`. |
| `packages/sdk/src/regen-worker.ts`, `src/session-proxy.ts` | Route distiller and title summarizer through resolved SDK version, using Zod `responseSchema` on `v2`. |
| `packages/app/ui/core/src/{chat-activity,history,selectors}.js` | Render live `tool.shell_output` (`v2`) alongside `tool.execution_partial_result` (`v1`). |
| `scripts/run-tests.sh` | Add `--copilot-sdk-v2` (and `--copilot-sdk=v1\|v2`) exporting `PILOTSWARM_COPILOT_SDK_V2`. |
| `packages/sdk/test/local/copilot-sdk-smoke.test.js`, `test/local/copilot-sdk-v2.test.js` | Add SDK-agnostic smoke suite and comprehensive `v2` feature + `v1 <-> v2` switch suite. |

**Applicable `bf-quality-gates`:**
- **Gate 2 (Database & Migrations):** CMS migration `0106` shape check + `--copilot-sdk-v2 --all-providers` across PG16 and live HorizonDB (`wdmchk-pse-hdb1`).
- **Gate 3 (Model Provider / SDK Adapter):** Live unmocked turns on both `v1` and `v2` against Azure Foundry (`gpt-5.6-terra`, `gpt-6.1-sol`).
- **Gate 5 (Portal & Admin UX):** Unit/UI/Web/TUI/MCP + Playwright E2E + live `pse-dec11-c675-preview` toggle verification with `daraffan@microsoft.com` write access.

---

## 6. Source References

| Source | Path / Symbol | Verified Ref |
|---|---|---|
| Feature flag registry & migration pattern | `packages/sdk/src/feature-flags.ts:11-55`, `src/migrations/model-event-logging-flag-0081.ts:1-20`, `api/src/admin-diagnostics.js:33` | `microsoft/PilotSwarm` `3ebb5ce34` |
| Client & session lifecycle | `packages/sdk/src/copilot-client.ts:251-270`, `src/session-manager.ts:1880-2090,3030-4050`, `src/managed-session.ts:2910-3050,4350-4650` | `microsoft/PilotSwarm` `3ebb5ce34` |
| Distiller, title summary & prompt tail | `packages/sdk/src/regen-worker.ts:625-690`, `src/session-proxy.ts:4925-5110,6840-6885`, `src/prompt-system-context.ts:30-56` | `microsoft/PilotSwarm` `3ebb5ce34` |
| Copilot SDK 2.0.6 contracts | `@microsoft/copilot-sdk/dist/{index,types,client,session}.d.ts` | `@microsoft/copilot-sdk@2.0.6` (`1.0.119`) |
