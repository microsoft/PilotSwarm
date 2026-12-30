# Writing a ToolsSandbox provider

This page is the contract for a sandbox provider: every rule that your code must follow. If this is your first provider, read the [provider guide](./provider-guide.md) first. It explains the ideas with drawings, and this page then gives the exact rules.

A **ToolsSandbox provider** is the code that starts, connects and ends the machines in which agents run their commands. PilotSwarm decides which session uses which sandbox, records each call, and orders the clean-up. Your provider does the work on your platform, so PilotSwarm itself knows no cloud and no cluster.

Other pages explain [what users see](./user-guide.md), [how to operate sandboxes](./operator-guide.md), and [how folders reach a sandbox](../developer/building/workspace-providers.md).

## How it works

### The words on this page

- A **sandbox** belongs to one session (**Dedicated**) or to several sessions of one person (**Shared**). Its `sandboxId` stays the same for its whole life.
- An **allocation** is one start of its compute, for example one pod. Each start gets a new `allocationId`, and an old one never comes back.
- A **member** is one session in a sandbox. `sessionId` and `lifetimeId` name it together, because a deleted and restored session gets a new `lifetimeId`.
- A **channel** is the connection of a member to the compute. Each member has two: the role `agent` for its turns, and the role `control` for the portal.
- The **`leaseEpoch`** is the number of a channel. It starts at 1 and rises when another process takes the channel, so you can refuse the old process.
- The **executor** is your program in the sandbox that runs the tools. Its **`startId`** changes each time this program starts.
- The **job tree** of a call is all its processes, also those that go on in the background.
- A **clone lock** lets only one member write in a clone. Your provider never sees it. PilotSwarm frees it when you prove that a command has ended.

### Who does what

```mermaid
sequenceDiagram
    participant P as PilotSwarm
    participant V as Your provider
    participant S as Compute
    P->>V: acquire (intent invoke)
    V->>S: start it, or connect to it
    V-->>P: handle with startId
    P->>P: record the call
    P->>V: sandbox.invoke(call)
    V->>S: run the tool
    V-->>P: result, exitCode, jobTreeState
    Note over P,V: after a lost answer or a new Worker
    P->>V: acquire (intent reconcile)
    P->>V: sandbox.lookup or sandbox.cancel
    V-->>P: how the call ended
    Note over P,V: idle, stopped, restarted or lost
    P->>V: stop
    V->>S: end the compute, keep the disk
    Note over P,V: the sandbox is not needed any more
    P->>V: release
    V->>S: delete the disk
```

**PilotSwarm sends each recorded call once.** If the answer is lost, it asks with `lookup` and does not send the call again. Your answers about old calls must therefore be true, because the agent decides with them whether to run a command again.

**A provider has no timer and no loop of its own in a Worker.** A turn or the portal calls it for commands, and the Cleanup run calls it for everything else. The Cleanup run is the PilotSwarm Workflow that stops and releases sandboxes.

## The `ToolsSandboxProvider` contract

All types are in `packages/sdk/src/tools-sandbox.ts`, and `pilotswarm-sdk` exports them.

```ts
interface ToolsSandboxProvider {
    readonly id: string;
    init?(context: { storage: ExtensionStorage; signal: AbortSignal }): Promise<void>;
    readonly allocationLossVisibleFromAnyWorker?: boolean;
    listProfiles(): Promise<readonly ToolsSandboxProfile[]>;
    getExecutorCapabilities?(request: ToolsSandboxCapabilitiesRequest): Promise<ToolsSandboxExecutorCapabilities>;
    acquire(request: ToolsSandboxAcquireRequest): Promise<ToolsSandboxAcquired>;
    sessionDehydrated?(binding: ToolsSandboxBinding, member: ToolsSandboxMember): Promise<void>;
    sessionRehydrated?(binding: ToolsSandboxBinding, member: ToolsSandboxMember): Promise<void>;
    releaseSession(request: ToolsSandboxReleaseSessionRequest): Promise<void>;
    stop(request: ToolsSandboxStopRequest): Promise<void>;
    release(request: ToolsSandboxReleaseRequest): Promise<void>;
    sweep?(request: ToolsSandboxSweepRequest): Promise<void>;
}
```

| Method | When PilotSwarm calls it | What you do |
|---|---|---|
| `init` | A Worker, a portal or a client starts (optional) | Keep `storage`, and load what you need |
| `listProfiles` | Somebody chooses a sandbox, or a session starts | Return the kinds of sandboxes that you offer |
| `getExecutorCapabilities` | Profiles are listed, or a session opens (optional) | Say which tools a profile has, without starting compute |
| `acquire` | A command needs the sandbox, or PilotSwarm asks about an old call | Start the compute, or connect to it |
| `releaseSession` | One session leaves a Shared sandbox | End what runs for this session only |
| `stop` | The compute must end, and the sandbox stays | End the compute, and keep what belongs to the sandbox |
| `release` | Nobody can use the sandbox any more | Delete what belongs to it |
| `sweep` | About once a minute (optional) | Look for compute that you lost |

PilotSwarm refuses to register a provider without `listProfiles`, `acquire`, `releaseSession`, `stop` or `release`.

**Four calls end something, and each one ends a different part.** Mixing them up ends work that somebody still needs:

- `sandbox.cancel(ref)` ends one call. The compute and the other calls go on.
- `releaseSession` ends everything of one member of a Shared sandbox.
- `stop` ends the whole compute. The disk stays.
- `release` deletes the disk, after the last confirmed `stop`.

### 0. `init({ storage, signal })`: a small private storage

A provider needs records that all Workers and portals see. Examples are which pod belongs to which allocation, which disk belongs to which sandbox, and who is starting a pod. PilotSwarm gives you a small storage in its PostgreSQL database for this, so you need no database of your own.

**When it runs.** PilotSwarm first updates its tables, then calls `init`, and waits for it before every other call to your provider.

- **If `init` throws or takes more than 30 seconds,** the process starts anyway. Calls to your provider fail with `PROVIDER_UNAVAILABLE`. After 5 seconds, the next call tries `init` again, and calls at the same time share this attempt.
- **When `signal` aborts,** stop at once and keep nothing of this attempt, because the next one can already run.
- **`init` can run more than once in one process,** for example for a Worker and a portal together. Every `storage` that you got stays valid.
- **Without `init`,** a provider registers as usual.

```ts
interface ExtensionStorage {
    get(key): Promise<{ key, value, version } | null>;
    getMany(keys): Promise<{ key, value, version }[]>;                    // only those that exist
    list(prefix, { after?, limit? }?): Promise<{ key, value, version }[]>; // fewer than limit: this was the last page
    commit({ check?, put?, delete?, extend? }): Promise<{ ok: true, version } | { ok: false, failed: string[] }>;
}
```

A `commit` first checks and then writes, and it writes everything or nothing:

| Part | Form | Meaning |
|---|---|---|
| `check` | `[{ key, version }]` | The entry has this version. `null` means that no such entry exists. The entry keeps its version |
| `put` | `[{ key, value, expiresInMs? }]` | Write the entry. Without `expiresInMs`, it never expires |
| `delete` | `[key]` | Delete the entry. A missing key is no error |
| `extend` | `[{ key, expiresInMs }]` | Move the end of the entry. Its value and version stay. The entry must exist |

- **`{ ok: true, version }`:** each entry in `put` now has this version. Compare versions only for equality. A key never gets the same version twice, even after a delete.
- **`{ ok: false, failed }`:** nothing was written. `failed` names the keys whose `check` or `extend` did not hold.
- **`INVALID_INPUT`:** the form of the call is wrong, for example an unknown field, `commit([])` or `list(prefix, [])`. Nothing was written.
- **`PROVIDER_UNAVAILABLE`:** the database gave no answer in 10 seconds. A commit can still arrive later, so a read that finds nothing proves nothing. Send the same commit with the same checks again. If a check now fails, the first one may have been written, so read the entry. You may also pass this error on.
- **Expired entries** do not exist for any of the four calls. Only the clock of the database counts.

**A lock and a record.** This pattern lets one Worker start a pod, and stops a Worker that lost its lock from writing:

```js
const lock = `lock/${allocationId}`, record = `pod/${allocationId}`;
const taken = await storage.commit({ check: [{ key: lock, version: null }], put: [{ key: lock, value: { worker }, expiresInMs: 60_000 }] });
if (!taken.ok) return tryAgainLater();
const held = { key: lock, version: taken.version };

// Every 20 seconds, while the start goes on:
const kept = await storage.commit({ check: [held], extend: [{ key: lock, expiresInMs: 60_000 }] });
if (!kept.ok) return stopHere();                       // another Worker has the lock now

// Each write checks the lock and the record that it changes, because an earlier commit can still arrive late:
const written = await storage.commit({ check: [held, { key: record, version: null }], put: [{ key: record, value: { format: 1, podName, state: "running" } }] });
if (!written.ok) return stopHere();

const freed = await storage.commit({ check: [held], delete: [lock] });
if (!freed.ok) return stopHere();                      // the lock was lost before: another Worker may already work
```

The lock protects your records, but not your platform. A Worker that hangs can still send a late order to the cluster. So give each pod a name that is made from its `allocationId`, and look at the platform before you change it.

- **Limits.** A key has 1 to 400 printable ASCII characters without spaces. A value has at most 2 MiB of JSON, and a commit at most 100 keys and 8 MiB. `list` returns 100 entries, or up to 1,000 with `limit`.
- **Access.** Only your provider can reach its entries, through its `id`. No tool, API, script or admin page shows them. **Never store secrets there,** because every provider is code in the same process.
- **Retired providers.** Entries stay in the table after a provider is removed. Never give a new provider an old `id`.
- **The form of your records.** PilotSwarm never changes your values. Put a format number into each one from the first day. The guide shows [how to change the form later](./provider-guide.md#change-your-provider-later).
- **A restored database.** After a restore to an older state, versions can repeat. Stop all Workers and portals before, and compare your records with your platform afterwards.
- **Scripts and tests.** `openToolsSandboxProviderStorage({ databaseUrl, providerId, cmsSchema? })` returns `{ storage, close }` for a script. It creates no table. In unit tests, use `new InMemoryExtensionStorages().open("my-provider")` from `pilotswarm-sdk/testing`. `runExtensionStorageConformanceSuite` checks a storage that you write yourself.

### 1. `id` and `listProfiles()`

**The `id`** matches `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/`. On this page, a text of this form is called a **valid identifier**. The `id` must not be `"null"`, which stands for the Worker. Your provider can be an object or an instance of a class, and it may be frozen.

The `id` is also a folder name: `.sandbox/<id>` in the home of each person, with `%3A` for a `:`. So choose a short one, and keep it. With a new `id`, people no longer find the skills and results of their sandboxes in the new folder. PilotSwarm refuses two providers whose `id` differs only in upper and lower case, because some disks would give them the same folder.

A **profile** describes one kind of sandbox that a person can choose. `listProfiles()` returns at least one, and it must answer within 10 seconds. If one profile breaks a rule of this table, the whole list fails with `INVALID_INPUT`. Unknown fields break it too.

| Field | Rule |
|---|---|
| `profileId`, `revision` | Valid identifiers. A `profileId` is unique over all providers |
| `label` | A name for people, not empty |
| `accessSummary` | One text that says what the sandbox can reach |
| `modes` | `["dedicated"]`, `["shared"]` or both |
| `available` | `true` or `false` |
| `programs` | A list of texts, for display only. It offers no tool |
| `supportsBackground` | `true` if commands can go on in the background |
| `idleTimeoutSeconds` | Optional. A whole number of at least 60. Without it or with `null`, the compute never stops because it is idle |
| `agentInstructions` | Optional. A text for the model, at most 2,000 characters, without the character NUL |
| `whenToChoose` | Optional. One line for people, at most 300 characters |
| `whatToExpect` | Optional. At most 8 lines for people, each at most 200 characters |
| `ownFolders` | Optional. At most 4 folders that are only in the sandbox: `{ name, path }`. Do not put one inside a folder of the workspace: PilotSwarm can then take the file of its own host. The Workspace tab shows them if the provider has [`files`](#7a-files-the-own-folders-of-a-sandbox). A change needs no new `revision` |

**Change `revision` whenever the tools, the capabilities or `agentInstructions` change.** PilotSwarm keeps the revision of a running allocation. After a stop or a loss, the sandbox takes the current revision, if `modes`, `sandboxOs` and `accessSummary` still fit. If tools change without a new revision, no saved sandbox of this profile starts until it gets one. The [operator page](./operator-guide.md#profiles) has the details.

**`agentInstructions`** tell the model what is special in this sandbox, for example its network limits, programs and paths. Only sessions in a sandbox get them, and Workflow scripts do not. The API never shows them, but the model can repeat them. **Never put a secret into them.**

**`whenToChoose` and `whatToExpect`** help a person to choose. PilotSwarm shows them as plain text in the Web API, the command line and MCP, and the model of the session never reads them. Line breaks and control characters are refused. A changed text needs no new `revision`.

A good text names the work, the time to the first command, what stays, and what the sandbox cannot reach:

```js
whenToChoose: "For builds, tests and work in a repository.",
whatToExpect: [
    "The first command takes about 5 seconds. Later ones start at once.",
    "Your folders stay. Everything else, such as /tmp, is gone after a stop.",
    "It reaches package registries, but no cluster and no database.",
],
```

A text about the technology does not help with the choice:

```js
whenToChoose: "Best-in-class isolation for every workload.",
whatToExpect: ["Kubernetes pod with gVisor, image dev-tools:1.4.2"],
```

### 1a. `getExecutorCapabilities?(request)` — provider-owned built-in tool discovery

The model can only use tools that your executor has. So your provider says what it has, and PilotSwarm removes what the session may not use. PilotSwarm never adds a tool from the Worker or from `programs`.

```ts
interface ToolsSandboxCapabilitiesRequest {
    readonly providerId: string; readonly profileId: string; readonly profileRevision: string;
    readonly allocationId?: string | null; readonly toolFamily?: "standard" | "codex";
    readonly signal?: AbortSignal; readonly sandboxId?: string | null;
    readonly ownerId?: string | null; readonly lifetime?: "dedicated" | "shared" | null;
}
interface ToolsSandboxExecutorCapabilities {
    readonly tools: readonly string[];                          // names of the permitted built-in tools
    readonly builtInTools?: readonly CatalogToolDescriptor[];   // their definitions, for one family
    readonly builtInToolsDigest?: string | null; readonly legacyBuiltInToolsDigest?: string | null;
    readonly builtInToolsVersion?: string | null; readonly sandboxOs?: "linux" | "windows";
    readonly mcpServers?: readonly string[];
    readonly mcpTools?: Readonly<Record<string, readonly CatalogToolDescriptor[]>>;
    readonly agentTools?: readonly CatalogToolDescriptor[];
    readonly supportsScripts?: boolean; readonly maxCatalogBytes?: number;
}
```

**Without `builtInTools`, a session has no built-in tools at all.** This is also true for an empty list, and for a provider without this method. The names in `tools` alone define no tool.

- **Never start compute here.** Read stored data only. The call has 10 seconds. A list of profiles waits only 2 seconds for `sandboxOs`, which tells PilotSwarm which profiles need a Windows folder.
- **Answer for the running allocation.** If `allocationId` names a running one, return the tools of its image. Otherwise return those of `profileRevision`.
- **Report a failure.** If you cannot read the tools, throw. An empty list would tell the model that there are none.

**Two families of tools.** Some models edit files with `edit`, `create` and `grep` (`standard`), and others with `apply_patch` and `rg` (`codex`). PilotSwarm asks for the family of the session's model in `toolFamily`:

1. `tools` always has the permitted names of **both** families, whatever `toolFamily` says.
2. `builtInTools` has only the definitions of the requested family. Never mix them. Without `toolFamily`, select no family.
3. If the profile permits no tool of the requested family, return an empty `builtInTools`. PilotSwarm then finds the other family through `tools`, uses it, and logs a warning.

An example is a profile that permits only `edit`. The two answers differ only in `builtInTools`:

```js
// common has sandboxOs and the digests. edit is the definition from your executor.
const standard = { ...common, tools: ["edit"], builtInTools: [edit] };
const codex = { ...common, tools: ["edit"], builtInTools: [] };
```

An executor that knows only one family may return it for both.

**A definition** (`CatalogToolDescriptor`) follows these rules:

- Its name is a valid identifier, is unique, and stands in `tools`.
- `inputSchema` (or `parameters`) is a plain JSON Schema object.
- The whole definition has at most 16 KiB of canonical JSON.
- Names of PilotSwarm and of the Copilot CLI, such as `task` and `skill`, are reserved.
- PilotSwarm treats a built-in tool as a write unless it knows the name as read-only. Marking an unknown name as `"read"` does not change this.

**The digest shows a change of the tools.** Return the same `builtInToolsDigest` with and without `toolFamily`. A revision that offers tools must have one, and a malformed digest is refused. Build it in this way:

1. Take the definitions of both families as `{ standard, codex }`.
2. Reduce each one to `{ name, description, inputSchema, executionClass }`. Use `null` for a missing description or class.
3. Sort each family by `name`, in the order of UTF-16 code units.
4. Hash the RFC 8785 canonical JSON of it with SHA-256, and write 64 lowercase hexadecimal characters.

**Older Windows sandboxes** need one more digest. Return `legacyBuiltInToolsDigest` on every call, made with `computeToolsSandboxBuiltInToolsDigest` over the permitted tools `powershell`, `read_powershell`, `stop_powershell` and `list_powershell`. PilotSwarm keeps it for a rollback. Never put the digest of both families there.

The [catalog proposal](../proposals/tools-sandbox-provider-catalog.md#4-exact-contract-family-selection-and-limits) has the full reasoning.

### 1b. Image-defined agent tools and MCP servers

Your image can bring tools of its own, such as a ticket lookup, and MCP servers. Return their definitions here, so that the text for the model always belongs to the code that runs:

```js
return {
    ...common,
    agentTools: [{
        name: "ticket_lookup",
        description: "Read one ticket.",
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        executionClass: "read",
    }],
    mcpServers: ["tickets"],
    mcpTools: { tickets: [/* definitions in the same form */] },
};
```

- **Return everything that the image has.** PilotSwarm offers an agent tool only to agents that list it. It also names missing tools in the instructions of the agent, so do not repeat this in `agentInstructions`.
- **Use `"read"` only for a tool that never changes a file in the workspace.** Every other tool counts as a write. A wrong `"read"` lets two writers into a locked clone.
- **Keep these names out of `tools` and out of `builtInToolsDigest`.** For a running allocation, return the definitions of its own image.
- **Change `revision` when a definition or a class changes.** If the sandbox starts with another revision than the turn began with, PilotSwarm reads the definitions again before the call. A tool that is gone or takes other input then does not run.
- **Reserved names.** An image can never replace a tool of PilotSwarm or a built-in tool of the Copilot CLI.

**Limits.** PilotSwarm leaves out a single wrong definition and tells the agent. A definition is wrong if one of these is true:

- Its name is used twice or is reserved.
- Its input schema is not a valid JSON Schema of type `object`, or is nested deeper than 126 levels.
- Its description has more than 8 KiB, or the whole definition more than 16 KiB.

The whole answer fails with `INVALID_INPUT` if it has more than 256 agent and MCP tools, or more than 512 KiB of definitions. Call `checkToolsSandboxToolOffer(capabilities)` when an administrator saves a profile, to find these faults early.

**`maxCatalogBytes`** limits the names and input fields of all tools that one session uses. The default is 12 KiB, so raise it for an image with many tools.

**Tools from other places.** Some tools are registered on the Worker or come from a published package. In a sandbox session, these rules decide:

| Tool | What happens |
|---|---|
| Has `sandboxExecutionClass`, and its name is in `tools` | It runs in the sandbox, with the definition of the Worker or package |
| Comes from a published package, and `agentTools` has the same name | The package counts, if it has that mark and `tools` has the name. Otherwise it is refused |
| Belongs to the deployment and is also in `agentTools` | The definition in `agentTools` counts. A mark `"write"` on the Worker still counts too |
| Belongs to the deployment and has `sandboxTrustedControl: true` | It runs on the Worker. A package cannot use this mark |
| Every other tool, and every MCP server of the Worker | It is refused, and the agent is told |

A tool that an agent adds later with `use_package` follows the same rules.

**A limit for Workflows:** the check at the start of a Workflow does not know the tools of an image yet. An agent step whose `requiredTools` only the image has is refused with `WORKFLOW_TOOLS_UNAVAILABLE`.

### 2. `acquire(request)` — `intent: "invoke"` vs `intent: "reconcile"`

`acquire` connects one member to the compute of one allocation. PilotSwarm needs it for two purposes. With `"invoke"`, a command wants to run. With `"reconcile"`, PilotSwarm only asks about calls that already began, for example after a Worker died. Such a question must not start a pod, and must not fail because the tools have changed.

The request has these fields:

- **`binding`**: `sandboxId`, `allocationId`, `providerId`, `profileId`, `profileRevision`, `ownerId` and `lifetime`. If it is `null`, throw a `ToolsSandboxError` with the code `SANDBOX_BINDING_MISSING`.
- **`member`**: `sessionId`, `lifetimeId`, `role` (`"agent"` or `"control"`) and `leaseEpoch`.
- **`workspace`** (optional): `workspaceRef`, `revision`, `folders`, `workingDirectory` and `transientEntryPatterns`.
- **`catalog`**: `ref`, `digest` and `tools`, the tools that this session wants to use.
- **`intent`** (`"invoke"` if it is missing) and **`signal`**.

| Rule | `"invoke"` | `"reconcile"` |
|---|---|---|
| Check `binding`, `ownerId` and `member` | Yes | Yes |
| Refuse a lower `leaseEpoch` with `STALE_EPOCH`, and take a higher one | Yes | Yes |
| Start compute | If none runs yet | **Never.** For an allocation that does not exist, throw `ALLOCATION_LOST` |
| Check and switch the tools ([section 4](#4-catalog-negotiation-intent-invoke-only)) | Yes | **Never.** Ignore `catalog`, even if it is malformed |
| Check `workspace.revision` | Yes. If it differs, throw `WORKSPACE_UNAVAILABLE` | No |
| Methods of the handle | All | `lookup`, `cancel` and `readOutput`. `invoke` throws `INVALID_INPUT` |

**The answer** is `{ kind: "managed", sandbox, startId, workspaceRevision, catalogDigest }`, and nothing else. PilotSwarm refuses unknown fields.

- `startId` is a valid identifier.
- For `"invoke"`, `workspaceRevision` is the requested `workspace.revision`, or `null` without a workspace. `catalogDigest` is the requested digest.
- For `"reconcile"`, both are the current values of the channel, or `null`. Never return the digest from the request, because you did not check it.

These rules hold too:

- **Two calls at the same time** for one allocation start one compute. Both get the same `startId`.
- **A closed allocation stays closed.** After a `stop`, every `acquire` for this `allocationId` throws `ALLOCATION_LOST`, also if the `stop` came first.
- **The same `leaseEpoch` can come again,** because a Worker connects again without a new number.
- **New folders.** If the folders of a Dedicated session change, PilotSwarm stops the allocation and asks for a new one. You need no code for this. Keep your check of the revision as a safety net.
- **Idle time.** PilotSwarm measures it and calls `stop`. Do not measure it yourself.
- **`retryAfterMs`.** If you throw `SANDBOX_BUSY`, PilotSwarm waits this time and asks again, at most twice. Without the field it waits 250 ms. It waits at most 2 seconds each time and 5 seconds in all. For other codes, version 1 ignores the field.
- **`ownerId` is opaque.** It has the form `<provider>:<subject>`, and the subject has up to 256 characters. It can contain `|`, `@`, `'` and `\`, as in `auth0|user` or `ad:DOMAIN\alice`. Encode it for labels and paths, and never refuse it.
- **One deployment for each namespace.** Two PilotSwarm deployments in one Kubernetes namespace could clean up each other's pods.

### 3. Epochs, fencing, and `startId`

A Worker can look dead and still send a request. Two numbers protect you from such late requests: `leaseEpoch` for the channel, and `startId` for the executor.

**Each channel is separate.** `(sandboxId, lifetimeId, role)` names it. A new epoch of `agent` must never end the channel `control` of the same session, and the reverse. Members of a Shared sandbox must never see, read or cancel the calls of another member. This also holds if both use the same `callId`.

**Check the `ref` of every request.** A `ref` names the call, its member, its allocation and its `startId`. `assertCallRefMatchesHandle` makes these checks for you, with the mode `"invoke"`, `"lookup"` or `"cancel"`:

| What does not match | `invoke` | `lookup` | `cancel` |
|---|---|---|---|
| Session, lifetime, role or allocation | `STALE_EPOCH` | `STALE_EPOCH` | `STALE_EPOCH` |
| The epoch is higher than that of the handle | `STALE_EPOCH` | `STALE_EPOCH` | `STALE_EPOCH` |
| The epoch is lower than that of the handle | `STALE_EPOCH` | Allowed | Allowed |
| Another `startId` | `START_CHANGED` | Allowed | `START_CHANGED` |

A new Worker must be able to ask about calls of the old one, so `lookup` and `cancel` accept a lower epoch in the `ref`. The **handle** itself must be current. If a newer epoch has taken the channel, all methods of the old handle throw `STALE_EPOCH`.

**The `startId` changes with every start of the executor.** After such a restart, the next `acquire` returns a new `startId`, also for the same `leaseEpoch`, and calls run on it.

The new executor does not know the old calls. Follow these rules, because the agent could otherwise run a command twice:

- For a call of an earlier `startId`, `lookup` answers `{ status: "unknown", jobTreeState }`. The test suite expects `unknown` here. PilotSwarm also accepts `completed` and `running`, if a record that survived the restart proves them.
- Say `jobTreeState: "exited"` only with proof: you ended the process groups and checked it, or the container or machine was replaced. Otherwise say `"unknown"`.
- Never say `"running"` for processes that you cannot end any more. End them, or answer `"unknown"`. A running command holds the idle stop back, so the compute would run until a person stops it.

### 4. Catalog negotiation (`intent: "invoke"` only)

The model works with the tool definitions that PilotSwarm showed it. If your executor has other ones, the model would send wrong input. So compare them before a command runs, and only for `"invoke"`:

1. `catalog.ref` and `catalog.digest` are valid identifiers. If not, throw `INVALID_INPUT`.
2. If `catalog.tools` is there, `catalog.digest` equals `computeToolsSandboxCatalogDigest(catalog.tools)`. If not, throw `INVALID_INPUT`. `validateToolsSandboxCatalog` makes both checks.
3. Your executor has every tool in the list for this `role`. The roles `agent` and `control` have different tools, and neither may use those of the other.
4. Each input schema is the same as yours, compared as RFC 8785 canonical JSON (`canonicalizeJsonRfc8785`).

If check 3 or 4 fails, throw `CATALOG_MISMATCH` and name the tools in the message. Never invent a missing tool, and never take another profile instead.

**Changing the tools of a channel.** A request with a higher `leaseEpoch` may bring another catalog, and the channel then takes it. With the same epoch, another catalog is a `CATALOG_MISMATCH`. If running shells prevent the change, throw `SANDBOX_BUSY`.

Use the same schemas for `getExecutorCapabilities` and for this check. PilotSwarm compares the tools that it registered with those that the session has.

### 5. `invoke`, `lookup`, `cancel`, and `readOutput`

```ts
interface ToolsSandboxManaged {
    invoke(call: ToolsSandboxManagedCall, signal: AbortSignal): Promise<ToolsSandboxManagedResult>;
    lookup(ref: ToolsSandboxCallRef, signal: AbortSignal): Promise<ToolsSandboxLookup>;
    cancel(ref: ToolsSandboxCallRef, signal: AbortSignal): Promise<void>;
    readOutput(handle: string, offset: number, limit: number, signal: AbortSignal): Promise<Uint8Array>;
    exchangeScript?(message, signal: AbortSignal): Promise<ToolsSandboxScriptReply>;   // see Workflow scripts
    moveToBackground?(callIds: readonly string[], signal: AbortSignal): Promise<void>;  // a message reached the running turn
}
```

**One rule for `signal` in all methods:** settle soon after it aborts, and never leave an unhandled rejection. If it is aborted already, reject and do nothing. PilotSwarm also stops such calls before they reach you.

#### `invoke(call, signal)`

`invoke` runs one tool and returns its result.

**Check the call first.**

- `call.callId` equals `call.ref.callId`, and `call.ref` matches the handle ([section 3](#3-epochs-fencing-and-startid)).
- `call.ref.inputHash` equals `computeToolsSandboxInputHash(call.name, call.arguments)`. The arguments can be nested at most 128 levels deep. If a check of the form fails, throw `INVALID_INPUT`.
- The tool belongs to the catalog. If not, throw `CATALOG_MISMATCH`.
- The channel has a free place. If not, throw `SANDBOX_BUSY`.

**A repeated `callId` runs nothing again.** Within one channel, the same `callId` with the same `inputHash` returns the stored result. With another `inputHash`, throw `CALL_CONFLICT`.

**The result** has these fields:

- `callId` and `ref`, exactly as in the call. PilotSwarm refuses a result with another `ref`.
- `result`, the answer of the tool.
- `exitCode` of the command, unchanged.
- `jobTreeState`: `"exited"` if no process of the call is left, or `"running"` if one goes on in the background. A process still counts when the command that started it has ended.
- `outputHandle`, if the output was too long. Then `result` has only its beginning, and `readOutput` gives the rest.

**Some errors say that nothing ran.** PilotSwarm takes these codes from `invoke` as proof. It frees the clone lock, and tells the agent that it can run the command again:

> `INVALID_INPUT`, `SANDBOX_BUSY`, `CATALOG_MISMATCH`, `PROFILE_UNAVAILABLE`, `WORKSPACE_UNAVAILABLE`, `CALL_CONFLICT`, `START_CHANGED`

**Throw them only before the tool begins.** A `lookup` for the call must then not say that it ran. After an `INVALID_INPUT`, it answers `notStarted`.

**If something breaks after the tool began, throw `PROVIDER_UNAVAILABLE`.** PilotSwarm then asks `lookup` how the call ended. This also holds if the executor restarts during the call: never throw `START_CHANGED` or `ALLOCATION_LOST` for it. Throw `ALLOCATION_LOST` only if the whole compute is gone ([section 8](#8-loss-reports-allocation_lost)). `RELEASE_UNCONFIRMED` is never an answer to `invoke`.

**A tool that fails is not an error of your provider.** Return a normal result with its exit code. The same holds if `rpc.tools.execute` of the Copilot runtime answers a file or search tool with an RPC error, for example for wrong arguments. Return `resultType: "failure"`, the text of the error, and `jobTreeState: "exited"`.

For an RPC error of `bash`, throw instead, because a command may already run. The number in `error.code` does not separate the cases, because a closed connection has one too. So check the form of the arguments before you call the runtime.

**Long commands.** `invoke` may take as long as the turn, which is 20 minutes by default (`turnTimeoutMs`). Reject at once if the sandbox or the connection is lost, because a promise that never settles holds the whole turn.

**An abort of `signal` ends only the wait.** The command goes on, so that the next Worker can take its result with `lookup`. Reject with an `AbortError`, or with a message that contains "abort". To end the command, PilotSwarm calls `cancel`.

**`apply_patch` takes a text.** For this tool, `call.arguments` is the whole patch as a string. For every other tool, it is an object. Define `apply_patch` without input fields, as the Copilot CLI does, and pass the string on unchanged.

**What the model reads.** `result` can be a text or a result object of the Copilot CLI: a text in `textResultForLlm` and a known `resultType`. From such an object, PilotSwarm passes on these two and `error`, `sessionLog` and `binaryResultsForLlm`, and drops all other fields. Any other `result` reaches the model as JSON. PilotSwarm adds a line that begins with `[sandbox]` for what the text does not say, such as the exit code.

**Keep the text short yourself.** PilotSwarm does not shorten a sandbox result. If your executor writes long output to a file, write it inside the sandbox, because the agent cannot read files on the Worker.

**Calls of a Workflow script** have `resultForm: "script"`. Give the complete result with `structuredContent`, `contents` and `binaryResultsForLlm`, because a program reads it. If it is too long, return `{ truncated: true, totalBytes, preview }` as `result`. Serve the whole JSON as UTF-8 under `outputHandle`, with exactly `totalBytes` bytes. PilotSwarm reads up to 16 MiB of it. Without an `outputHandle`, the script gets an error.

#### `lookup(ref, signal)` and cross-`startId` reconciliation

`lookup` says how a call ended. It decides what the agent does next, so say only what you can prove.

| Answer | Say it when |
|---|---|
| `{ status: "completed", outcome }` | The tool has returned. `outcome` is the stored result, and its `jobTreeState` says what is true now |
| `{ status: "running" }` | The tool has not returned yet |
| `{ status: "notStarted" }` | The tool never began, and this is still the same `startId` |
| `{ status: "unknown", jobTreeState }` | You cannot know the result. `jobTreeState` is `"exited"`, `"running"` or `"unknown"` |

**`notStarted` is a promise.** After this answer, the call must never run. A late `invoke` with the same `callId` throws `CALL_CONFLICT`, each time. If the agent still wants the command, PilotSwarm sends a new `callId`.

**Never say `notStarted`** for a tool that began and then failed, or for a finished call whose processes still run.

**What PilotSwarm does with an answer after a restart.** The next table is for calls of an earlier `startId`. **Cut** means that the call closes without a result. The agent then reads that it must check what the command did.

| Your answer | A call without a result yet | A finished call with a process in the background |
|---|---|---|
| `completed` | Closes with `outcome`. The lock ends if `jobTreeState` is `"exited"` | Takes the new `jobTreeState`. The lock ends if it is `"exited"` |
| `running` | Stays open, and the lock stays | Stays running, and the lock stays |
| `notStarted` | Counts as `unknown`, because a new executor cannot prove it | The same |
| `unknown` with `"exited"` | Cut. The lock ends | The process has ended. The lock ends |
| `unknown` with `"running"` | Cut, and the lock stays. If its end was ordered, it stays open | Stays running, and the lock stays |
| `unknown` with `"unknown"` | PilotSwarm asks once more. Then cut, and the lock stays | PilotSwarm asks once more. The lock stays |
| Error `START_CHANGED` | PilotSwarm asks once more. Then as `unknown` | The same |
| Error `ALLOCATION_LOST` | The stop begins. The call is cut, and the lock stays until your confirmed `stop` | The stop begins. The lock stays until your confirmed `stop` |
| Error `STALE_EPOCH` | Nothing changes. A turn that is starting ends and runs again | Nothing changes |
| Another error with `retryable: false` | Counts as `unknown`, without a second question | The same |
| An error with `retryable: true` | A turn asks again until its own write has an answer. It gives up its own read after 10 seconds | Nothing changes. The Cleanup run asks again later |

#### `cancel`, `moveToBackground`, and `readOutput`

**`cancel(ref, signal)`** ends one call with all its processes. This includes processes that separated themselves from the command, if the profile has `supportsBackground: true`. Return only when no process is left. Otherwise throw `RELEASE_UNCONFIRMED`.

- PilotSwarm asks `lookup` after each `cancel`, and only that answer changes the call.
- It repeats `cancel` until the last process has ended, so a repeated `cancel` must do no harm.
- For another `startId`, throw `START_CHANGED`. The Cleanup run can send such a request.

**`moveToBackground(callIds, signal)`** is optional. A person can write a message while a command runs, and the agent should answer without waiting for its end. PilotSwarm names the calls that the turn waits for:

- `invoke` of each such command returns now, as after the end of `initial_wait`: `jobTreeState: "running"`, the output so far, and the ID of the shell. The command goes on.
- If the command ends at the same moment, `invoke` returns its normal result.
- Ignore IDs that you do not know, that have ended, or that have not arrived yet. Touch no other call.
- PilotSwarm does not wait for your answer, and a second request must do no harm.

**`readOutput(handle, offset, limit, signal)`** returns the bytes from `offset`, at most `limit`. Fewer bytes than `limit` mean that the output ends there. A handle is valid only on the channel that got it. For another member or role, for an unknown handle and for an expired one, throw `OUTPUT_EXPIRED`.

### 6. `releaseSession`, `stop`, `release`, `sweep`, and lifecycle hooks

PilotSwarm believes these calls. When `stop` returns, it frees the clone locks and may start the next pod in the same folders. So one rule stands above all others: **return only with proof, and otherwise throw `RELEASE_UNCONFIRMED`.** PilotSwarm then asks again with growing pauses, until it works. The next call can come while the last one still runs.

**`releaseSession({ binding, member })`** comes when one session leaves a Shared sandbox.

- End both channels and all processes of this member. The compute and the other members go on, also if this was the last member.
- The member never comes back. Refuse every later `acquire` for this `lifetimeId` with `STALE_EPOCH`, also if it never connected before.
- A `stop` can come before you have confirmed this call. After the `stop`, PilotSwarm does not ask for the members of this allocation any more.
- A provider with only Dedicated profiles leaves this method empty.

**`stop({ binding })`** ends the compute of one allocation for good. Keep what belongs to the sandbox.

- Return only when the compute and all its processes are gone.
- **If your platform puts a machine to sleep, close first.** Take no new command, end all processes, and close your channel. Only then order the sleep. On one platform we sent a command and the order to sleep at the same moment, 40 times. 15 commands were answered with success, but after the wake they were gone.
- The allocation stays closed, so a late `acquire` throws `ALLOCATION_LOST`. Record this also for an `allocationId` that you have never seen. The `stop` can overtake the `acquire`, and a pod that nobody knows would otherwise start.
- `stop` also comes after a start that you refused, and after a start whose Worker died.
- A repeated `stop` succeeds.

**`release({ sandbox })`** comes when nobody can use the sandbox any more. Delete what you keep for it. If you keep nothing between two starts, leave it empty. The next part has the rules for a disk.

**`sweep({ signal })`** is optional. Use it to find compute that you lost, or that nobody owns.

- It runs at most once a minute, on one Worker, and has 60 seconds. Two calls can overlap if a Worker hangs.
- It must not touch a sandbox that is in use.
- It never replaces `stop`. PilotSwarm still waits for your confirmed one.

**`sessionDehydrated` and `sessionRehydrated`** are optional, and PilotSwarm does not call them in version 1. If you write them, the compute and the `startId` must stay the same.

#### Per-sandbox persistent storage

A provider can keep something for a sandbox between its starts, for example a disk with installed packages. The danger is an empty or a wrong disk that nobody notices. So give each disk a mark, and check it at every start.

| When | Call | What you do |
|---|---|---|
| First start | `acquire` | Record the name, the place and a random mark of the disk. Then create the disk with this mark, and record its unique ID |
| Each later start | `acquire` | Compare the mark and the ID with your record. Then mount the disk |
| The compute ends | `stop` | **Keep the disk** |
| The sandbox is released | `release` | Compare the disk with your record. Then **delete it** |

- **Use `sandboxId` as the key,** because each start has a new `allocationId`.
- **Never mount a new empty disk without a word.** If the disk is missing or is another one, throw `PROFILE_UNAVAILABLE` and say why. Do the same if a disk with this name but another mark exists at the first start.
- **`release` comes after the last confirmed `stop`.** It has `sandboxId`, `ownerId`, `providerId`, `profileId`, `profileRevision` and `lifetime`, but no `allocationId`. A late `acquire` can still arrive. Its allocation is closed, so refuse it.
- **`release` can come more than once,** and also for a sandbox that never started. Succeed if nothing is left to delete. If you throw, it comes again. After 5 minutes, operators see it as late.

**Tell the agent what stays.** After a restart, PilotSwarm tells the agent that other files are gone, if `agentInstructions` say nothing about it. PilotSwarm does not know your disk, so name there what stays, for example: "All files in /work stay when the sandbox stops. Programs end."

If your platform supports fast snapshots, you can snapshot at `stop`, resume only the files at `acquire`, and delete the snapshot at `release`. Never bring old processes back.

**When is a sandbox released?** A Dedicated sandbox is released when its session is deleted or can never run a turn again, for example a finished sub-agent or Workflow. A Shared sandbox is released only when its owner deletes it or an administrator retires it. The person sees it as deleted at once and does not wait for you.

**After a restore,** a session with a Dedicated sandbox gets a new `sandboxId` and so a new disk. A session with a Shared sandbox joins the old one again, if it still exists.

### 7. Workspace extensions and `folderSpecs` verification

The folders of a session come from a **`WorkspaceProvider`**, which is a second contract. This section has the parts that concern sandboxes. The types are in `packages/sdk/src/types.ts` and `packages/sdk/src/tools-sandbox.ts`.

#### What the sandbox provider does with the folders

- **Mount what `workspace.folders` says.** `sourceRef` is an opaque name from the workspace provider. Your provider and that provider must agree how to turn it into a mount.
- **Use the path of the Worker.** PilotSwarm tells the model the path that a folder has on the Worker, so mount it at the same path. On Windows, `/ws/a/shop` becomes `C:\ws\a\shop`.
- **A folder with `readOnly: true` is mounted read-only.** A home can name one `writableSubfolder`. It is always `sandboxHomeFolder(id)` with the `id` of your provider, for example `.sandbox/acme-aks`. Mount this one on top, writable. It exists before the pod starts. Refuse any other name.
- **If you cannot do this, refuse the workspace.** Never mount the whole folder writable.
- **The working directory.** If it is the top of such a folder, the sandbox starts in the writable subfolder.

#### What the workspace provider implements

**`describeForSandbox(req)`** is needed for every sandbox. It returns the folders as `ToolsSandboxWorkspace`.

- `sourceRef` and `checkoutRef` are opaque names. Never return a real path of a server. `checkoutRef: null` means that the clone has [no lock](./provider-guide.md#one-writer-per-clone).
- Change `revision` whenever a mount or its write access changes, and only then, because each change restarts the pod.
- `req.providerId` names the sandbox provider. Return the home of the person with `readOnly: true` and `writableSubfolder: sandboxHomeFolder(req.providerId)`, for example `.sandbox/acme-aks`. PilotSwarm accepts no other name. Create `.sandbox` and the folder in it, and refuse them if one is a link or a file. The field is part of `revision`. `retainForSandbox` gets the same `providerId`.
- PilotSwarm loads skills and agents of a home and of this folder by itself. It loads those of the folder only if `ensureAttached` lets it adopt skills and agents from the home.
- For a **Shared** sandbox, also return a `folderSpecs` list that is not empty. The type marks it as optional, but without it the turn fails with `WORKSPACE_UNAVAILABLE` and is not tried again.
- For a **Dedicated** sandbox, `workspace.heldBy` can name who holds folders for it, as `[{ workspaceRef, root }]`. PilotSwarm gives each one back when the sandbox is released. `combineWorkspaceProviders` fills this field, and a sandbox provider never gets it.

**`retainForSandbox(req)`** is needed for Shared sandboxes. It reserves the folders when the sandbox is created, and returns `{ ok: true, workspaceRef, workspace, folderSpecs, root }`.

- Store only a **hash** of `req.reservationKey`. If the creation is interrupted, PilotSwarm shows this key again to clean up.
- Store every entry of `folderSpecs`, also an optional folder that is away now, and the field `mayBeAway`.
- `root` names the place that keeps the folders. PilotSwarm then sends the release only to a Worker that can reach it.

**`releaseSandbox(req)`** is needed for Shared sandboxes and for held folders of Dedicated ones. It comes only after the compute is gone. It also comes with `reconcile: true` and the `reservationKey`, to clean up an interrupted creation.

- Keep a checkout with unsaved work, and return `{ ok: true, preserved: true, preservation }`.
- With `req.root`, ask only the service of this root. Without it, ask every service that you have.
- If this Worker cannot reach the service, return `WORKSPACE_UNAVAILABLE` with `retryable: true`. Never return `ok`, because nobody would ask again.

**`foldersToShow(req)`** is optional. It names more folders that the portal's Workspace tab shows to the person, beside the folders of the sandbox. Use it when a sandbox keeps its repositories on its own disk. The saved work must then have a copy on a root of the portal.

- Return `[{ name, root, folder, note?, unavailable? }]`. `note` is a few words for the person, such as "saved by the agent". `unavailable` says why the folder cannot be opened now.
- The sandbox does not get these folders, and nobody can change them in the tab. The agent and canvas apps do not see them.
- Git runs on the portal host, also while the sandbox is stopped. "Since main" uses `origin/HEAD` of the repository.
- Git needs the whole repository inside the folder, with all of its `.git` data. If a part is outside, the tab shows only the files. The repository may borrow objects from another one (`objects/info/alternates`). The agent must not be able to write into this `.git` folder, or into a repository from which it borrows objects. Git on the portal host follows what is written there.
- Return only folders of `req.rootSessionId`. PilotSwarm has checked that the caller can read the files of `req.sessionId`.
- Answer within 3 seconds. The tab asks again after some seconds. If you fail, it keeps the folders of your last answer for about a minute.

**`release(req)`** also comes when a member leaves a Shared sandbox, or when its session is deleted. No Worker holds the folder then, so accept `workerNodeId: ""`, `turnIndex: -1` and `revision: 1`.

**Optional folders.** `combineWorkspaceProviders` leaves out a folder with `required: false` if it is refused, fails, or does not answer in 10 seconds. It names the folder in `missing`. If an optional home is the only folder and is away, the answer is `workspace: null` with `missingHome`, and the sandbox runs without folders. A Shared sandbox cannot be created while its home is away.

#### Check every folder yourself

**Never trust incoming `folderSpecs`.** An entry has `name`, `root`, `folder`, `required`, `isWorking` and `home`, and it can come from another provider or from a request. For each entry, check the root, the rights of the owner, and the read-only rule. Refuse links, the folder that holds the homes of all people, and the folder that holds all clones. Never list a folder that your provider uses only for itself.

**Never start Git in a folder that a sandbox can write.** This holds for the Worker and for every service. A sandbox can change the Git settings of its clone, and Git then starts programs that they name (`core.sshCommand`, `core.fsmonitor`, filters, hooks). Even `git status` does this. If you need a fact from Git, use a private Git directory with your own settings, as `withPrivateGitDir` does in `packages/sdk/examples/repo-workspaces/repo-service.mjs`.

### 7a. `files?`: the own folders of a sandbox

With `files`, the Workspace tab shows the `ownFolders` of the profile to the owner of the sandbox, read-only. Without it, the tab shows none of them. Nobody else sees them: no reader of the chat, no administrator and no canvas app. In a Shared sandbox the folder belongs to all sessions in it, and the tab says so.

**A clone on the disk of the sandbox.** Your provider can keep the files of a session's clone on its own disk and show them to the agent at the usual path. Then set `files.workspaceRoots`, for example `["git"]`, with the names of at most 4 workspace roots. It counts for all your profiles. The tab then shows the session's folder as usual, but its files and its Git come from the sandbox, read-only. For such a folder, `folder.path` is the usual path, and `folder.name` is `working` or the name of the extra folder. The folder of the same name on the portal host never shows, also when your provider does not answer, because the agent does not work there. The folder of a session can also be a folder inside the clone. A canvas app of the owner gets this folder too, as far as its manifest allows: it can list and read files and run its commands there, but not change files or download a whole folder.

**Artifacts.** The agent's `write_artifact` with `fromFile` reads such a file with your `read` too, in the clone and in the `ownFolders`. It asks for up to 20 MB and waits up to 2 minutes. If your platform can send less, answer `too_large`. PilotSwarm starts a sandbox that sleeps first, and never takes the file of the same name on its own host. For a path outside of the session's folders, PilotSwarm asks `listProfiles` for the `ownFolders`. Without an answer, the tool fails. `read_artifact` with `toFile` writes up to 2 MB there, with commands of the agent's shell tool. In a Windows sandbox, or without a shell tool, it refuses.

**Skills and agents loaded by path.** `load_skill` and `load_agent` with a path read the file in the sandbox too, and so does the start of each later turn. So an edit of the agent counts at once. If the sandbox sleeps, the start of the turn wakes it and waits up to 60 seconds. If the file cannot be read there, the turn goes on without it, and `get_session_workspace` gives the reason.

**The repository's own skills, agents and instructions.** When the clones of a repository may bring them (`adopt`), the start of each turn reads them from the sandbox as well: `.github/skills`, `.github/agents`, `.github/instructions`, and files such as `AGENTS.md`. PilotSwarm uses your `list`, `stat` and `read`, with at most 8 questions at the same time, and no file above 64 KB. For a session in a folder of the clone, `folder.path` is then the top of the clone. The rules and limits are the same as for a clone on the Worker. Each turn waits for these answers, so fast ones matter: 62 questions of 30 ms each take 0.3 seconds. After 10 seconds, or if the sandbox does not start within 60 seconds, the turn goes on without them, and `get_session_workspace` gives the reason.

**A new folder as the working folder.** `set_session_workspace` asks your `stat` if a folder in the clone exists. When it does, PilotSwarm makes the same folder in the shared clone, empty, so that its checks and your workspace provider find it. Git shows no empty folder. The sandbox then restarts and starts in the new folder. So keep the files on its disk, also those without a commit.

| Call | Answer |
|---|---|
| `list({ binding, folder, path, signal })` | `{ entries: [{ name, kind, size, modifiedAt }] }`, without what is deeper |
| `stat({ binding, folder, path, signal })` | `{ kind, size, modifiedAt }` |
| `read({ binding, folder, path, maxBytes, signal })` | `{ bytes, modifiedAt }` |
| `git?({ binding, folder, path, args, maxOutputBytes, signal })` | `{ exitCode, stdout, stderr, truncated }`, or with `refused` a text for the owner. Without this call, the tab shows no changes and no history |

`kind` is `file`, `folder`, `link` or `other`, and `modifiedAt` is in milliseconds. `path` is relative to the folder and never has a `..`. PilotSwarm sends only Git commands that read.

If there is no answer, return `{ problem }`:

| `problem` | Meaning |
|---|---|
| `not_found`, `not_a_file`, `not_a_folder` | As they say |
| `bad_name` | A name in the folder cannot be shown, for example because it is not UTF-8 |
| `link` | The path is a link, or a part of it is one |
| `too_large` | The file is larger than `maxBytes`, or than your platform can send |
| `changing` | The file changed while you read it, also at the second try |
| `not_running` | The compute does not run |
| `not_supported` | This sandbox cannot do it, for example because its image is too old |

For an outage, throw `PROVIDER_UNAVAILABLE`. PilotSwarm never shows the text of this error to the person.

**A look is not a call.** PilotSwarm does not record it, takes no lease for it, and does not count it as activity. So it does not keep a sandbox awake. All calls for one click have 30 seconds together. PilotSwarm withholds an answer if the session, the sandbox or its start changed while you read. PilotSwarm asks only while the compute runs, with the binding of now, but the compute can stop at any moment. Never start it, and never report it as lost because of a look.

### 8. Loss reports (`ALLOCATION_LOST`)

Machines disappear. If you say so too early, PilotSwarm stops a sandbox that still works. So throw `ALLOCATION_LOST` **only if the compute is gone for good and you have proof,** for example because the pod was deleted.

- **A problem that can pass is no loss.** For a network error, a timeout, or a pod that is still starting, throw `PROVIDER_UNAVAILABLE`.
- **A loss report starts a `stop`, and proves no end.** PilotSwarm waits for your `stop` before it closes the calls and starts new compute. A waiting write waits at most 45 seconds for it. After that, the agent reads that the command may still run.
- **Confirm this `stop` only if no process can still write.** The next command then starts new compute with the same folders.

**`allocationLossVisibleFromAnyWorker`** tells PilotSwarm whether every Worker sees the same truth. Set it to `true` only if your answer comes from shared state, such as the cluster, and not from a process list of one Worker. This must hold for `acquire` with `"reconcile"`, for `lookup`, and for a new `acquire` after `START_CHANGED`. Then the Cleanup run can report a loss too. The default is `false`. With `true`, a `"reconcile"` after a `stop` must throw `ALLOCATION_LOST`.

## Workflow scripts

A Workflow can run its scripts in the sandbox. The script process runs in your sandbox, but its tool calls and its result go through the Worker, which checks them. The two sides exchange messages with `exchangeScript`. A provider with `supportsScripts: true` must have this method.

```ts
interface ToolsSandboxScriptMessage {
    readonly start?: { readonly code: string; readonly stdin: string; readonly env: Readonly<Record<string, string>> };
    readonly answer?: { readonly id: number; readonly status: number; readonly body: string };
    readonly waitMs?: number;
}
interface ToolsSandboxScriptReply {
    readonly state: "unknown" | "reserved" | "running" | "ended";
    readonly request?: { readonly id: number; readonly route: string; readonly body: string };
}
```

| Step | The Worker | Your sandbox |
|---|---|---|
| 1 | Calls `invoke` for the tool `workflow_script`, with no arguments and the class `"read"`. It does not wait for the result | Reserves a place, or throws `SANDBOX_BUSY`. Starts nothing |
| 2 | Calls `exchangeScript` until the state is `reserved` | Says `reserved` |
| 3 | Lets the database admit this attempt, then sends `start` | Starts `code` with Node, as its own process group |
| 4 | Sends one message after the other, and answers each request | Gives out each request of the script once |
| 5 | Stops at the state `ended` | Returns from `invoke` when no process of the script is left |

**The states**

- `unknown`: there is no such call.
- `reserved`: the call has its place, and nothing runs.
- `running`: the script runs, or still has requests that you have not given out.
- `ended`: the script has ended, and you have given out all its requests.

**The script process**

- Its standard input is one line with a new random token, and then `stdin`.
- It reaches you through `POST /tool` and `POST /result` on a local address. Accept only requests with the token, and pass them on as `request`.
- Set the address in `PILOTSWARM_WORKFLOW_ENDPOINT` yourself. Never put the token into the environment, because every child process could read it there.
- `env` has only names that begin with `PILOTSWARM_WORKFLOW_`, with at most 1,024 characters each. Refuse names that end with `_ENDPOINT` or `_TOKEN`.
- Start Node with `--max-old-space-size=256`. PilotSwarm explains this limit to the user when a script runs out of memory.

**Messages**

- `code`, `stdin` and every `body` are base64. `code` and `stdin` together have at most 2,228,224 bytes.
- A request has at most 1 MiB, and an answer 1 MiB and 4 KiB. The `status` of an answer is between 200 and 599.
- `waitMs` is a whole number from 0 to 10,000. Wait only in the state `running` and only without a request. A new message for the same script ends the last wait.
- A second `start`, or a `ref` that is not that of the call, is a `CALL_CONFLICT`.
- The name `workflow_script` is reserved, so offer no tool with it.

**Places.** Allow 16 scripts at the same time, and do not count them in the limit for tool calls. Otherwise 16 scripts leave no place for the tools that they call.

**The end**

- End the script after a `cancel`, after 60 seconds without a message, and when a higher `leaseEpoch` takes the channel. The 60 seconds also count in the state `reserved`. The old Worker gets `STALE_EPOCH`.
- `cancel` returns only when no process of the script is left. Otherwise throw `RELEASE_UNCONFIRMED`.
- `invoke` returns `{ ended, exitCode, stdoutTail, stderrTail, stderrCut, failurePipe }`. `ended` is `exit`, `cancel`, `silence` or `not_started`. The two tails have the last 16 KiB, and `failurePipe` has the last 4 KiB of file descriptor 3.

`packages/sdk/test/fixtures/script-messages.examples.json` has examples of all messages. `packages/sdk/test/helpers/script-sandbox.mjs` is a small sandbox that follows these rules.

## Provider error codes and retryable flags

PilotSwarm and the agent decide by the code what to do next, so the code matters more than the text. Create an error with `new ToolsSandboxProviderError({ code, message, retryable, retryAfterMs? })`. Each code has a fixed `retryable`, and the constructor refuses another value:

| Code | `retryable` | When to throw it |
|---|---|---|
| `PROFILE_UNAVAILABLE` | `false` | The profile or revision is unknown, switched off or does not fit, or the disk is missing |
| `PROVIDER_UNAVAILABLE` | `true` | The platform or the connection does not answer now |
| `ALLOCATION_LOST` | `false` | The compute is gone for good, or this allocation is closed |
| `START_CHANGED` | `false` | The executor started again, and the request names the old `startId` |
| `STALE_EPOCH` | `false` | The epoch is too old, the member has left, or the `ref` belongs to another channel |
| `CATALOG_MISMATCH` | `false` | Your executor does not have a requested tool, or has another schema |
| `WORKSPACE_UNAVAILABLE` | `true` | A folder cannot be mounted now, or its revision differs |
| `SANDBOX_BUSY` | `true` | No place is free, or running shells prevent a change of the tools |
| `CALL_CONFLICT` | `false` | The same `callId` came with other input, or after the answer `notStarted` |
| `OUTPUT_EXPIRED` | `false` | The `outputHandle` is unknown here, or its output is gone |
| `RELEASE_UNCONFIRMED` | `true` | You cannot prove yet that the processes or the compute have ended |

**For a malformed request,** throw `new ToolsSandboxError({ code: "INVALID_INPUT", retryable: false, message })`. It is another class of `pilotswarm-sdk`, because `ToolsSandboxProviderError` does not accept this code.

**From `invoke`, seven codes mean that nothing ran.** [The rules for `invoke`](#invokecall-signal) name them. Never throw one of them after the tool began.

Agents and people read the message. Say what they can do next, and keep secrets and internal addresses out of it.

## Running the contract conformance suite

PilotSwarm has a test suite for providers. It uses no local files or processes, so a provider for a remote cluster runs the same tests as the example here. Your test gives it the provider, and some helpers for your platform:

```js
import { runToolsSandboxProviderContractSuite } from "pilotswarm-sdk/testing";

runToolsSandboxProviderContractSuite("MySandboxProvider", {
    mode: "managed",
    async createContext() {
        return {
            mode: "managed", provider, catalog, mismatchedCatalog,
            catalogTools: { agent: agentTools, control: controlTools },
            caps: { maxConcurrentPerChannel: 2, inlineMaxBytes: 128 },
            workspace,      // { descriptor, writeFromControl, readFromControl }
            tools,          // calls that the suite runs: ToolsSandboxSuiteToolAdapters
            observe,        // { jobStarted, jobTreeAlive }
            faults,         // { restartExecutor, loseAllocation, mismatchWorkspace, blockTermination }
            async cleanup() { /* remove what the test created */ },
        };
    },
});
```

```bash
node --test path/to/my-provider-conformance.test.mjs
```

If a helper is missing, the suite fails and names it. It skips no check. With `supportsBackground: true`, you also need `tools.detachedDescendant`. The suite checks these areas:

1. **Profiles:** the `id`, the fields of each profile, and unique profile IDs.
2. **Starting:** no start without a binding, one start for two calls at the same time, and a refused workspace.
3. **Catalog form:** a malformed `ref` or `digest` is `INVALID_INPUT`.
4. **Catalog content:** the digest, exact schemas, and separate tools for `agent` and `control`. The error names the tool.
5. **`"reconcile"`:** it starts no compute, ignores the catalog, refuses `invoke`, and checks the epoch. A new catalog needs a higher epoch.
6. **Owners:** unusual characters in `ownerId` work in every call.
7. **Calls:** the exit code, a repeated `callId`, `CALL_CONFLICT`, an unknown tool, and `lookup` after a failed tool. After `notStarted`, the call stays refused.
8. **Channels:** a wrong member, role, allocation, epoch or `startId` is refused. Files are the same inside and outside the sandbox.
9. **Output and limits:** pages of long output, `SANDBOX_BUSY`, and an aborted `invoke`.
10. **Processes:** background processes count and end with `cancel`. `stop` says `RELEASE_UNCONFIRMED` until they are gone. A Shared sandbox stays after its last member has left.
11. **A new start:** the same sandbox starts again with a new allocation. Repeated and unknown releases and a `sweep` harm no other sandbox.
12. **Faults:** a restarted executor, a lost allocation, and aborts before and during each call. Every call settles within 5 seconds.

A thirteenth area, the mode `"direct"`, is only for the built-in provider of the Worker.

The suite does not check Workflow scripts, `moveToBackground`, `init`, disks, `getExecutorCapabilities`, workspace providers and [a new version of your provider](./provider-guide.md#change-your-provider-later). Test these parts yourself. The guide has [twelve cases for a real cluster](./provider-guide.md#how-to-prove-it).

## Upgrading a provider from an earlier ToolsSandbox contract

A provider from an early draft of this contract must follow these rules, which are newer:

1. **`acquire` with `"reconcile"`** never starts compute and never checks the catalog. It throws `ALLOCATION_LOST` for an unknown allocation. Its handle refuses `invoke` with `INVALID_INPUT`, and still checks the epoch.
2. **`catalog.tools`** is checked for `"invoke"`. A digest that does not fit the list is `INVALID_INPUT`. A missing tool or another schema is `CATALOG_MISMATCH`, with the name of the tool.
3. **`ownerId`** can have special characters. After an `INVALID_INPUT` from `invoke`, `lookup` answers `notStarted`.
4. **A workspace provider** returns checked `folderSpecs` for Shared sandboxes. Its `release` accepts `workerNodeId: ""`, `turnIndex: -1` and `revision: 1`.

## Reference provider example

- **`packages/sdk/test/helpers/supervised-process-tools-sandbox.mjs`** and **`supervised-process-tools-sandbox-holder.mjs`** are a complete small provider. Each allocation is a local process. It is for tests only, because local processes are no wall between people.
- **`packages/sdk/test/unit/tools-sandbox-conformance.test.mjs`** shows how to connect a provider to the test suite.
- **`packages/sdk/examples/repo-workspaces/provider.mjs`** and **`repo-service.mjs`** are an example of a workspace provider. They show opaque names, the reservation key, private Git directories, and how to keep unsaved work.

## Third-party `SessionCatalog` methods

You need this part only if you replace `PgSessionCatalog` (`packages/sdk/src/cms.ts`), the class that stores sessions in PostgreSQL. A provider does not need it. Your catalog must then have the methods below. Migration `0115` shows the tables behind them.

The column **Declared on** says where a method is defined. Some methods are part of the interface `SessionCatalog`, and others exist only on `PgSessionCatalog`. PilotSwarm calls both kinds, so implement both.

### Sandbox & binding lifecycle

| Method | Declared on | Required? | Purpose |
|---|---|---|---|
| `hasSessionRow(sessionId)` / `getSessionBasicForDelete(sessionId)` | `SessionCatalog` | Required | Session existence and delete preflight checks |
| `getToolsSandbox(sandboxId)` | `SessionCatalog` | Required | Fetch `ToolsSandboxRow` by ID |
| `hasOtherWriter(sessionId)` | `SessionCatalog` | Required | Whether somebody besides the owner can write in the session. If so, a management agent changes no sandbox of it |
| `getSessionSandboxBinding(sessionId, lifetimeId?)` | `SessionCatalog` | Required | Fetch nullable session sandbox binding row |
| `requireSessionSandboxBinding(sessionId, lifetimeId?)` | `SessionCatalog` | Required | Fetch binding row or throw `SANDBOX_BINDING_MISSING` |
| `getToolsSandboxCreationReceipt(ownerId, requestKey)` | `SessionCatalog` | Required | Idempotency lookup for `createToolsSandbox` |
| `resolveEffectiveToolsSandboxSelection({ explicit, ownerId })` | `SessionCatalog` | Required | Use the explicit choice, then the default of the user, then that of the deployment, then the Worker. Without `ownerId`, no default applies |
| `verifyToolsSandboxBackfill?()` | `SessionCatalog` | Optional | Verify migration `0115` binding backfill at Worker startup |
| `listToolsSandboxes?(ownerId)` | `SessionCatalog` | Optional (managed) | List sandboxes owned by `ownerId` |
| `listToolsSandboxMembers(sandboxId)` / `listToolsSandboxOpenCalls(sandboxId)` / `listToolsSandboxPendingCleanup(sandboxId)` | `PgSessionCatalog` only | Portal inspect | Query active members, open calls, and pending cleanup |
| `reserveSharedToolsSandbox?` / `completeSharedToolsSandboxRetention?` / `abortSharedToolsSandboxPreparation?` | `SessionCatalog` | Optional (Shared) | Reserve, finish or give up the creation of a Shared sandbox |
| `joinToolsSandbox?` / `detachToolsSandboxSession?` / `deleteToolsSandbox?` / `retireToolsSandbox?` | `SessionCatalog` | Optional (Shared) | A session joins or leaves, the owner deletes, an administrator retires |
| `beginToolsSandboxAcquire?` / `completeToolsSandboxAcquire?` | `SessionCatalog` | Optional (managed) | Write the new `allocationId` and `leaseEpoch` before `acquire`, and the handle after it |
| `reportToolsSandboxAllocationLost?` / `reportToolsSandboxAllocationLostByMember?` | `SessionCatalog` | Optional (managed) | Start the stop after a loss. It changes no call |
| `setToolsSandboxDefault?` / `getToolsSandboxDefault?` | `SessionCatalog` | Optional (managed) | Read and write user or deployment sandbox defaults |
| `clearUserToolsSandboxDefault` | `PgSessionCatalog` only | Clear user default | Delete a user's personal sandbox default |
| `isToolsSandboxEnabled?(owner)` | `SessionCatalog` | Optional | Evaluate `sessions.tools_sandbox` feature flag for `owner` |
| `openExtensionStorage(extension)` | `PgSessionCatalog` only | Providers with `init` | Open the private storage of a provider. Without it, a provider with `init` does not start |
| `consumeToolsSandboxStoppedNotice(sessionId, lifetimeId, allocationId)` | `PgSessionCatalog` only | Restart notice | Remove the note about a restart when a saved conversation has it |

### Checkout writer leases

These rows implement the **clone lock**, used only if the host asks for [one writer per clone](./provider-guide.md#one-writer-per-clone).

| Method | Declared on | Purpose |
|---|---|---|
| `reserveCheckoutWriterLeases?` / `transitionCheckoutWriterLeaseState?` | `SessionCatalog` | Reserve `checkout_writer_leases` rows and transition state (`active` / `job_running`) |
| `settleMemberCheckoutWriterLeases` | `PgSessionCatalog` only | Atomically settle checkout writer leases for a member |
| `releaseCheckoutWriterLeasesForCall?` / `releaseCheckoutWriterLeasesForMember?` / `releaseCheckoutWriterLeasesForAllocation?` / `listCheckoutWriterLeases?` / `asCheckoutWriterLeaseStore?` | `SessionCatalog` | Free leases after proof, list them, and give them as a store |
| `withTransaction?` | `SessionCatalog` (optional) | Run call-journal and writer-lease updates in one transaction |

### Call journal (`ManagedToolCallJournalStore`) & cleanup queue

| Method | Declared on | Purpose |
|---|---|---|
| `recordManagedToolCall` / `recordManagedToolCallAndReserveWriters` | `PgSessionCatalog` only | Record a call before it is sent, in one transaction with its leases |
| `completeManagedToolCall` / `updateManagedToolCallJobTreeState` / `markManagedToolCallCancelRequested` | `PgSessionCatalog` only | Close a call in one transaction with its leases, record the state of its processes, and record the order to end it |
| `getManagedToolCall` / `listOutstandingManagedToolCalls` / `listRunningManagedJobCalls` | `PgSessionCatalog` only | Read one call, the open calls, and the calls that still run. Without `listRunningManagedJobCalls`, stopping a shell fails |
| `hasManagedToolCallOutputHandle` / `hasActiveToolsSandboxMember` | `PgSessionCatalog` only | Verify `outputHandle` ownership and active sandbox membership |
| `claimToolsSandboxCleanupBatch?` / `renewToolsSandboxCleanupLease?` / `hasPendingToolsSandboxCleanupForSandbox?` / `completeToolsSandboxCleanupItem?` / `failToolsSandboxCleanupItem?` / `listToolsSandboxCleanupItems?` / `getToolsSandboxCleanupSummary?` | `SessionCatalog` | Work on the clean-up queue. Completing a `session` or `resource` row also closes its open calls and frees their leases |
| `sweepStoppableToolsSandboxes` / `listToolsSandboxesToAskFor` / `endCommandsOfSession` / `endToolsSandbox` / `recordEndOfProgram` | `PgSessionCatalog` only | Find idle sandboxes and those of ended sessions. Without them, neither is stopped or released |
| `claimObservableRunningManagedJobCalls` / `readToolsSandboxObserveHandleTarget` | `PgSessionCatalog` only | Let the Cleanup run ask about commands in the background |
| `listToolsSandboxBackgroundCommands?` | `SessionCatalog` | List active background sandbox commands for a session |
| `claimToolsSandboxSweep` / `recordToolsSandboxSweep` | `PgSessionCatalog` only | Call `sweep` once a minute for each provider, and count the failures |
| `readToolsSandboxCleanupHealth?` / `readToolsSandboxWorkerFleetStatus?` | `SessionCatalog` | Report cleanup lag and registered providers across live Workers |
