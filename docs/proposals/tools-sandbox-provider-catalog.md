# Provider-Owned Built-In Tool Discovery for ToolsSandbox

Status: **Implemented in SDK** (Dec 2026).

The sandbox provider decides which built-in tools a managed sandbox offers.
PilotSwarm can remove tools for a session, but it cannot add a missing tool.
A new sandbox image can expose a new built-in tool without a PilotSwarm release or per-tool approval.

| Term | Meaning |
|---|---|
| **Executor Offer** | Profile-filtered `CatalogToolDescriptor[]` returned by `getExecutorCapabilities` for one Tool Family. |
| **Tool Family** | Active CLI schema set (`"standard"` or `"codex"`) selected from Worker CLI built-in names. |
| **Families Digest** | Provider-wide SHA-256 hex digest (`caps.builtInToolsDigest`, stored in `snapshot.builtInFamiliesDigest`). |
| **Catalog Digest** | Per-turn RFC 8785 SHA-256 over sorted `{ name, inputSchema }` of admitted session tools. |
| **Authorized Built-Ins** | `Executor Offer` narrowed by session grants and pinned ceilings, minus system and protected tools. |

## 1. Background

Managed `ToolsSandbox` sessions execute file, search, and shell tools in an isolated sandbox rather than on the Worker.
`SessionManager` declares proxy tools (`custom:<name>`, `overridesBuiltInTool: true`) routed through `ToolsSandboxDispatcher`.
Write calls hold `checkout_writer_leases`; only SDK-verified read-only names without a write override skip that lock.

Previously, PilotSwarm imported built-in schemas from the Worker CLI and gated provider-supplied descriptors to Windows PowerShell names.
That prevented a sandbox image from offering unfamiliar tools without updating PilotSwarm.

## 2. What changes

### Scenario A: Unfamiliar Image Tool Included by the Profile

A sandbox image adds `symbol_index` alongside `view` and `bash`; the Worker CLI does not know `symbol_index`.

| Step | Before | After |
|---|---|---|
| 1. Open | Worker CLI omits `symbol_index`; routing withholds unclassified tools. | **Worker CLI names select `toolFamily: "standard"`; provider returns `symbol_index`.** |
| 2. Route | Refuses `symbol_index` outside hardcoded SDK write lists. | **Grants admit `symbol_index`; unknown names default to `managed_write`.** |
| 3. Invoke | Never offered to the model. | **The Worker proxies the call under `checkout_writer_leases` to the sandbox.** |

### Scenario B: Explicit Empty List or Minimal Provider

A profile configures `builtInTools: []` (for example, an MCP-only sandbox) or omits `getExecutorCapabilities`.

| Step | Before | After |
|---|---|---|
| 1. Open | Falls back to Worker CLI schemas or derives names from `programs`. | **Admits zero built-in proxies (`[]`). No Worker schema supplies a tool.** |
| 2. Route | May expose Worker-known built-ins. | **Excludes and refuses all native built-ins; trusted controls remain separate.** |

## 3. Architecture and Layering

PilotSwarm owns session grants, writer leases, call journaling, and native-task exclusions.
The provider owns image tool discovery, profile narrowing, allocation snapshots, and sandbox execution.

<svg viewBox="0 0 740 150" width="100%" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="SDK and provider layering">
<style>.p{fill:#161b22;stroke:#30363d}.b{fill:#0d1117;stroke:#30363d}.t{font:11px sans-serif;fill:#e6edf3}.h{font:bold 12px sans-serif}</style>
<rect width="740" height="150" rx="8" fill="#0d1117"/>
<rect class="p" x="8" y="8" width="340" height="134" rx="6"/><text class="h" x="16" y="24" fill="#79c0ff">PilotSwarm SDK (Provider-Neutral Worker)</text>
<rect class="b" x="16" y="30" width="324" height="22" rx="4"/><text class="t" x="24" y="45">1. Worker CLI names -&gt; toolFamily + builtin:* deny</text>
<rect class="b" x="16" y="56" width="324" height="22" rx="4"/><text class="t" x="24" y="71" fill="#56d364">2. Offer ∩ Grants ∩ Ceiling: unknown -&gt; write</text>
<rect class="b" x="16" y="82" width="324" height="22" rx="4"/><text class="t" x="24" y="97">3. custom:&lt;name&gt; + getCurrentMetadata + onPreToolUse</text>
<text class="t" x="16" y="128" fill="#ffa657">Removed: Worker schemas, OS lists, PowerShell gate</text>
<rect class="p" x="392" y="8" width="340" height="134" rx="6"/><text class="h" x="400" y="24" fill="#56d364">ToolsSandboxProvider (Host Implementation)</text>
<rect class="b" x="400" y="30" width="324" height="22" rx="4"/><text class="t" x="408" y="45">1. Validate image families + stable digest</text>
<rect class="b" x="400" y="56" width="324" height="22" rx="4"/><text class="t" x="408" y="71" fill="#79c0ff">2. getExecutorCapabilities(toolFamily) -&gt; 1 family</text>
<rect class="b" x="400" y="82" width="324" height="22" rx="4"/><text class="t" x="408" y="97">3. acquire("invoke") -&gt; lazy compute + catalogDigest</text>
<text class="t" x="400" y="128" fill="#ffa657">Zero compute on discovery or reconcile</text>
<path d="M348 67H392" stroke="#79c0ff" stroke-width="2"/><path d="M348 93H392" stroke="#56d364" stroke-width="2"/>
</svg>

## 4. Exact Contract, Family Selection, and Limits

`ToolsSandboxProvider` formalizes optional `getExecutorCapabilities?`.
Only the runtime uses this hook. It adds no REST, web, MCP, or command-line operations.

```ts
export type ToolsSandboxOs = "linux" | "windows";
export type ToolsSandboxToolFamily = "standard" | "codex";

export interface CatalogToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly parameters?: unknown;
  readonly executionClass?: ToolsSandboxExecutionClass;
}

export interface ToolsSandboxCapabilitiesRequest {
  readonly providerId: string;
  readonly profileId: string;
  readonly profileRevision: string;
  readonly allocationId?: string | null;
  readonly toolFamily?: ToolsSandboxToolFamily;
  readonly signal?: AbortSignal;
  readonly sandboxId?: string | null;
  readonly ownerId?: string | null;
  readonly lifetime?: ToolsSandboxMode | null;
}

export interface ToolsSandboxExecutorCapabilities {
  readonly tools: readonly string[];
  readonly builtInTools?: readonly CatalogToolDescriptor[];
  readonly builtInToolsDigest?: string | null;
  readonly legacyBuiltInToolsDigest?: string | null;
  readonly builtInToolsVersion?: string | null;
  readonly sandboxOs?: ToolsSandboxOs;
  readonly mcpServers?: readonly string[];
  readonly mcpTools?: Readonly<Record<string, readonly CatalogToolDescriptor[]>>;
  readonly supportsScripts?: boolean;
  readonly maxCatalogBytes?: number;
}
```

| Discovery return | Meaning | PilotSwarm action |
|---|---|---|
| `builtInTools: [d1, ...]` | Authoritative offer for `toolFamily`. | Narrows by grants and pinned ceilings; never adds Worker tools. |
| `builtInTools: []` | Authoritative empty offer. | Admits zero built-ins; excludes and refuses all native built-ins. |
| `getExecutorCapabilities` or `builtInTools` `undefined` | Minimal or program-only provider. | Admits zero built-ins (`[]`); never reads Worker schemas or `programs`. |
| Throws, timeout (`> 10 s`), `null`, or malformed descriptor | Error or contract breach. | Fails closed (`PROVIDER_UNAVAILABLE`, `PROFILE_UNAVAILABLE`, or `INVALID_INPUT`). |

1. **Worker CLI names:** `SessionManager` reads names only from `rpc.tools.list`. It never imports Worker schemas or descriptions.
2. **Family selector:** Select `"codex"` when Worker names contain `apply_patch` or `rg` without `edit`, `create`, or `grep`. Select `"standard"` otherwise. Fail closed if the Worker list is unreadable. `rpc.tools.list` answers the standard family for several GPT models whose sessions get `apply_patch` and `rg`. So when that list names `edit`, PilotSwarm opens an empty CLI session with the model, reads its tool names (`rpc.tools.getCurrentMetadata`) and deletes it. It does this once per CLI process, model and provider. Each step has 10 seconds. If a step fails, or the names have no edit or search tool, this opening keeps the standard family with a warning, and a later opening asks again. While the CLI still opens an earlier empty session, no opening starts another one. If the profile permits only the edit tool of the other family (`tools` names it, `builtInTools` does not have the wanted one), PilotSwarm asks for that family and uses it, with a warning.
3. **Single-family offer:** Reject any `builtInTools` response mixing `edit`/`create`/`grep` with `apply_patch`/`rg` on both Linux and Windows.
4. **Write default:** Only names in `VERIFIED_READ_ONLY_BUILT_IN_TOOLS` without `executionClass: "write"` run as `managed_read`. Unfamiliar names always run as `managed_write`, even if marked `"read"`.
5. **Collisions and bounds:** Reject collisions with system tools or protected client built-ins (`task`, `skill`, `read_agent`, `write_agent`, `list_agents`). Every descriptor name must appear in `caps.tools`, match the identifier rule, supply a plain object `inputSchema`, and fit within `16 KiB`.
6. **Digests:** Store provider-wide `caps.builtInToolsDigest` in `ToolsSandboxProfileSnapshot.builtInFamiliesDigest`. Never compute a profile digest from a single-family `builtInTools` selection. Keep wire `catalogDigest` over sorted `{ name, inputSchema }` and include resolved execution classes in the local routing fingerprint.

## 5. Sessions, Subagents, and Compatibility

| Area | Behavior |
|---|---|
| **Lazy compute** | `getExecutorCapabilities` reads stored metadata only. Compute starts lazily on `acquire("invoke")`; `reconcile`, lookup, cancel, and release never call discovery. |
| **Model switch** | Switching models selects the new `toolFamily` and computes a new `catalogDigest` while keeping `builtInFamiliesDigest` fixed. |
| **Hooks** | Admitted built-ins declare `custom:<name>` (`overridesBuiltInTool: true`). `getCurrentMetadata()` checks RFC 8785 schemas; `onPreToolUse` denies refused routes. |
| **Native subagents** | `swarm-explore` and `swarm-task` intersect `NATIVE_SUBAGENT_TOOLS` with `parentRoutingTable`. Unfamiliar tools stay off. `swarm-explore` refuses writes. Windows children can neither receive nor invoke Bash or PowerShell tools. |
| **Legacy sessions** | Direct (`null`) sessions do not change. Linux upgrades require the same mode, OS, isolation, programs, background support, script support and exact tool names. If the new revision offers tools, it must supply a valid family digest. On the same revision, a saved tool list can shrink but never grow. |
| **Windows upgrades** | A revision change requires a saved family digest or matching legacy PowerShell evidence. PilotSwarm stores `caps.legacyBuiltInToolsDigest`, when supplied, in `builtInToolsDigest` alongside `builtInFamiliesDigest` for rollback. |

## 6. Source References

| Area | File |
|---|---|
| Provider contract, snapshots, and shared repin verifier | `packages/sdk/src/tools-sandbox.ts` |
| Family selector, descriptor validation, and routing table | `packages/sdk/src/tools-sandbox-routing.ts` |
| Names-only Worker CLI lookup, session open, and hooks | `packages/sdk/src/session-manager.ts` |
| Session-open capability resolution and registry timeout proxy | `packages/sdk/src/worker.ts`, `packages/sdk/src/null-tools-sandbox.ts` |
| Dispatcher repin, management snapshots, control, and cleanup | `packages/sdk/src/tools-sandbox-journal.ts`, `packages/sdk/src/tools-sandbox-management.ts`, `packages/sdk/src/tools-sandbox-control.ts`, `packages/sdk/src/tools-sandbox-cleanup.ts` |
