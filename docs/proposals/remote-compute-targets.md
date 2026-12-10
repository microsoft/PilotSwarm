# Remote compute targets and store-owned session state

**Status:** Proposed. Implemented by a stack of three pull requests: the
compute abstraction, the opaque-archive store contract, and the store-owned
state policy.

## 1. Summary

A **compute target** is a named kind of remote compute that a deployment
offers, such as "an isolated sandbox pool". It is not a particular machine or
container. The deployment that runs the workers defines its targets in the
worker configuration and chooses each target's id. A **compute provider** is
code that the deployment supplies, outside PilotSwarm, for one `kind` of
target. For each turn, the provider creates or reuses a sandbox and starts a
Copilot runtime on it, and the worker drives that runtime over the Copilot SDK.
A session chooses one target by its id when it is created and keeps that
target for its whole life. The sandbox can change from turn to turn; the
target cannot. The only state policy so far is **store-owned**: the session store
owns the session's state, and the remote sandbox is a disposable warm cache.
After each turn that was not stopped, cancelled or cut off by a lost
connection, the sandbox hands the worker one archive, which the worker stores
as opaque bytes under a conditional write and never unpacks. The agent's shell
and file edits work on the sandbox's own disk. Session workspaces are not
available on a compute target, and a file survives into a later turn only if
the provider keeps it in the archive. A session without a compute target
behaves exactly as before.

> **The core rule.** An untrusted remote runtime never sees worker credentials
> or worker files. The worker keeps every model key, the CMS, the orchestration
> and the tool handlers. The remote runtime gets placeholders instead of keys,
> and every model request it makes comes back through the worker.

| Term | Meaning |
|---|---|
| Compute target | A named kind of remote compute, defined in the worker configuration by the deployment, such as a sandbox pool. Not a single sandbox. |
| Target id | The name the deployment gives a target. A session stores only this id. |
| Compute provider | Code the deployment supplies, outside PilotSwarm, for one `kind` of target. It opens a sandbox for each turn. |
| Sandbox, remote runtime | A host the provider creates or reuses for a turn, and the Copilot runtime that runs on it. Turns of one session may use different sandboxes of the same target. |
| Lease | One turn's connection to a sandbox, which the provider opens |
| Binding, grant | A remote client attached to one session for one turn; what that turn's model requests may do |
| Head | The archive the store holds for a session now, named by `(version, contentHash)` |
| Hydrate, dehydrate | Restore a sandbox from the stored archive; pack its state into one archive |
| Turn key | A key per turn, so a repeated turn finds the result already stored for it |
| Transcript epoch | A counter that each transcript regenerate bumps; epoch 0 is the first |

## 2. Problem, goals and non-goals

**The problem.** Today a session's Copilot runtime and its native tools (the
shell, file edits, the processes they start) run on the worker. The worker also
holds the model keys, the CMS and orchestration connections, the session store
and the directories of every session it serves. An agent that a prompt misleads
runs next to all of that.

**Goals.**

- Run a session's runtime and native tools on a host a provider manages, while
  credentials, the CMS, the orchestration, tool handlers and policy stay on the
  worker.
- Keep sessions durable: any worker can run the next turn, and losing a
  sandbox loses no committed state.
- Stay provider neutral and opt in. Fail closed: a combination the code cannot
  serve safely is refused, never run on the worker instead.

**Non-goals.**

- Containing what the agent can reach from the sandbox, such as the network.
  That is the provider's job (section 9).
- A new data-access model. A session on a compute target reaches PilotSwarm
  data (artifacts, facts, Canvas, shared sessions) through the same
  worker-side tools and permission checks as any session, and whatever those
  tools return enters the sandbox. Narrowing that access, for example with
  per-session scopes, data labels or egress rules, needs a separate
  capability design.
- Exactly-once external effects. A retried turn may repeat tool side effects,
  as it can after a worker crash today.
- Sandboxing worker code (packages, application tools, hooks), or keeping
  sandbox processes alive between turns.

## 3. Trust boundary and threat model

### 3.1 What runs where

| Part | Where it runs | Trust | What it holds |
|---|---|---|---|
| Worker | The worker process | Trusted | Model credentials, CMS and orchestration connections, session store access, tool handlers, policies |
| Compute provider | Inside the worker process (registered code) | Trusted worker code | What it needs to manage sandboxes, from the target's `config` |
| Remote runtime | A sandbox the provider manages | Untrusted | The conversation, native tools and their files, credential placeholders |
| Session store | Object store or file system | Trusted; only the worker reaches it | The opaque archive chain and the turn records |
| Model provider | Outside | External | Receives only requests the worker checked and sent |

The provider is trusted code, but the sandbox it manages is not. Everything that
comes back from the sandbox is untrusted input: tool arguments, model requests,
error text, task lists, archive bytes and the heads it reports.

### 3.2 The boundary

```mermaid
flowchart LR
  subgraph Trusted["Trusted: the worker"]
    W["Worker and SDK client"]
    B["Model broker"]
    H["Tool handlers and hooks"]
    P["Compute provider"]
  end
  subgraph Stores["Trusted stores"]
    C[("CMS and orchestration")]
    S[("Session store")]
  end
  subgraph Sandbox["Untrusted: the sandbox"]
    R["Copilot runtime"]
    T["Native tools and files"]
  end
  M["Model provider"]
  W --> C
  W --> S
  W --> P
  P -->|"lease, hydrate, dehydrate"| Sandbox
  W <-->|"SDK connection"| R
  R -->|"tool calls"| H
  R -->|"requests with placeholders"| B
  B -->|"checked request with real key"| M
  R --> T
```

One invariant holds the design together: **an agent never runs where the CMS,
the orchestration or the session store is reachable.** The worker keeps its
side (sections 5 and 6), and the provider must keep the sandbox's (section 9).

### 3.3 Threats and mitigations

| Threat | Mitigation |
|---|---|
| The remote runtime steals a model credential | It never gets one. The provider config crosses with per-session placeholders. The worker swaps a placeholder for the real value only in the header it is pinned to, and only on a request that passes every check (section 5). |
| A request switches the model, route, deployment or account | The grant pins the origin, the path, the model endpoints, the query and the model in the body. Only allow-listed headers pass. The worker sends the body it checked, and refuses redirects and WebSockets. |
| The agent reads or writes worker files | No workspace, default folders, working directory, skill directory or MCP server reaches the remote. Tool arguments that name a worker path are not declared and are refused (section 6). The worker never unpacks the archive. |
| The agent misuses worker tools | Tools that start worker processes, Workflow tools and the workspace tools are never declared. Workflow starts and tool captures for the session are refused. |
| Host output is untrusted | Remote errors become fixed-text errors that keep the remote text only as their cause, so remote text never selects a local recovery. Archives are capped, hashed and stored as opaque bytes. The worker checks the head the sandbox reports and the shape of every lease. |
| A stale or late handle acts for a newer turn | Each binding has a token. A model handler serves one binding and checks its grant again just before the send. A handle that opens after its deadline, or after its binding ended, is disconnected and never published (section 7). |
| The remote names a worker process | A remote session's process host reads, lists and signals nothing on the worker. Cancels still reach the remote runtime. |
| One client serves two sessions | A client is bound to one session at a time. A model handler refuses a request that names another session. |
| A mixed fleet runs a target session locally | Older workers never read the opaque names, and the local snapshot path refuses an opaque object. The release that first enables targets is deployed by stop, deploy, start (section 10). |
| A session escapes its placement | Placement is checked before any write, stored in the catalog and never changed. Children inherit it. The web client refuses it rather than dropping it. |

## 4. Concepts

### 4.1 Compute target

A compute target describes a kind of remote compute and its settings, not a
particular sandbox. The deployment that runs the workers defines its targets
and passes them to each worker as `computeTargets`. PilotSwarm does not create
or discover targets, and a provider does not define them: the provider only
implements the target's `kind` and reads its `config`.

```ts
computeTargets: [{
    id: "isolated-pool",       // chosen by the deployment; sessions store it
    kind: "example-sandbox",   // which provider serves it
    statePolicy: "store-owned",
    enabled: true,
    config: { /* read by the provider: which pool, image or region to use */ },
}]
```

A session stores only the target id. Each turn resolves that id on the worker
that runs the turn, so every worker that may serve the session must define the
target with the same id. Changing a target's settings under the same id
changes them for every session that uses it.

| Field | Meaning |
|---|---|
| `id` | The name the deployment chooses. Sessions store it to route their turns, so do not reuse an id for a different kind of compute. 1 to 128 letters, digits and `._:-`, starting with a letter or digit (`COMPUTE_TARGET_ID_PATTERN`). |
| `kind` | Which provider serves it. 1 to 64 lowercase letters, digits and `-`, starting with a letter or digit (`COMPUTE_KIND_PATTERN`). |
| `statePolicy` | How state survives between turns. One of `COMPUTE_STATE_POLICIES`, which holds only `"store-owned"`. |
| `displayName` | An optional label for people. |
| `enabled` | A boolean. |
| `storeOwned` | Optional settings of the store-owned policy (section 8.4). A target carries only its own policy's block, named in `COMPUTE_POLICY_SETTINGS_KEYS`. |
| `config` | Plain JSON that only the provider reads, for example which pool, image or region its sandboxes use. |

`parseComputeTarget` refuses any other top-level key, so a misspelt key is never
dropped unseen, and anything that is not plain JSON. It deep-freezes a copy of
the target. Its errors are `ComputeTargetError` (`COMPUTE_TARGET_INVALID`).

### 4.2 Compute provider and registry

A provider implements one `kind` and declares the state policies it supports.
It is code that the deployment supplies, outside PilotSwarm. PilotSwarm does
not choose or track sandboxes: for each turn the provider opens a lease on a
sandbox it creates or reuses, and reports that sandbox's `hostId`.
Each state policy adds its own method; store-owned adds `openStoreOwned`.

```ts
interface ComputeProvider {
    readonly kind: string;
    readonly supportedStatePolicies: readonly ComputeStatePolicy[];
    openStoreOwned?(request: RemoteStoreOwnedOpenRequest): Promise<RemoteStoreOwnedLease>;
    releaseSession?(request: ComputeSessionReleaseRequest): Promise<void> | void;
    dispose?(): Promise<void> | void;
}
```

1. **Registration** through `computeProviders`, or `registerComputeProvider()`
   before `start()`. One provider per kind.
2. **Start validation and sealing.** Before the durable runtime starts,
   `start()` checks every enabled target. A `store-owned` target needs a
   provider of its kind that declares the policy and implements
   `openStoreOwned`, valid `storeOwned` settings, and a session store that
   keeps opaque archives; any other policy is refused. Then the registry is
   sealed. A failed start keeps its providers, so it can be retried.
3. **`releaseSession`, best effort.** Called only for a deleted session
   (`reason: "deleted"`), never for one that completed, failed or was
   cancelled. Each call waits at most 5 s and may be repeated. Some deletes
   send nothing: a delete through `PilotSwarmClient.deleteSession`, or of a
   session with no live orchestration, runs no worker activity.
4. **`dispose`, once.** `stop()` disposes the providers once, waiting at most
   10 s. That worker refuses to start again.

The worker's internal `ComputeRegistry` resolves a session's target id to a
target, then its `kind` to a provider. An unknown or disabled target resolves
to nothing.

### 4.3 Session placement

A session chooses its target by id, as `computeTarget: { targetId }`, on
`createSession`, `createSessionForAgent` or `resumeSession`. `null` or absent
means none. The placement is the target, not a sandbox: the provider picks the
sandbox for each turn.

- **Checked before any write** (`parseSessionComputeTargetRef`), and refused
  together with a workspace, non-null default folders or a working directory.
- **Durable.** The target lives only in the stored creation config. If the
  read-back after the create does not show it, the client soft-deletes the row
  it wrote and throws.
- **Immutable.** A session's target id cannot be added, changed or removed
  after the session is created. To run the same work elsewhere, create a new
  session. The catalog refuses a create that would add, change or remove
  a target on an existing row (`createChangesComputePlacement`). A create that
  names a target first takes a per-id advisory lock. A resume and the config
  merge before each send refuse a different target too.
- **Inherited.** `spawn_agent`, `create_agent_session` and the child-session
  activity pass placement through `inheritedPlacementOptions`: the target
  alone, without worker folders.
- **Direct mode only.** The web client refuses a non-null `computeTarget`
  (`WEB_MODE_UNSUPPORTED`) rather than dropping it.

### 4.4 Where a turn runs

| The worker | The session's target | What happens |
|---|---|---|
| Has no compute targets | Any | Refused for a retry (`REMOTE_RUNTIME_UNAVAILABLE`): another worker may have it |
| Has compute targets | Unknown or disabled here | Refused for good (`COMPUTE_TARGET_INVALID`) |
| Has compute targets | An enabled `store-owned` target | A store-owned turn (section 8) |
| Any | None | Runs on the worker, unchanged |

**With no compute target, nothing changes.** Every new path needs a
`computeTarget` in the session's config, or compute options on the worker. Two
small effects reach every session: the workspace check and each Workflow start
read the creation config once more, and a delete also removes any opaque chain.

## 5. The model credential broker

The remote runtime calls the model, but the worker holds the key. Every model
request the runtime makes comes back to the worker's
`RemoteRuntimeRequestHandler`. The handler checks it against the session's
**grant**, swaps placeholders for real credentials and sends it. A request
outside the grant is refused and never sent.

**Why the broker checks requests.** The worker attaches the real key to what
the runtime sends. Without checks, the worker would be an open proxy for the
key: anything in the sandbox could use it for any model, endpoint, deployment
or account the key opens, without ever seeing the key. The sandbox is
untrusted: the agent runs shells and arbitrary code there, and that code can
tamper with the runtime or speak to the worker over the same connection. The
checks keep the channel to one use: this session's model, on this provider,
for this turn. They do not limit cost. Other body fields, such as an output
token limit, pass through, and the worker does not meter usage yet.

**Placeholders.** The provider config crosses through a fixed field list (type,
base URL, wire format, API-version option, API key, bearer token, bearer token
function, fixed headers); any other field is refused (`REMOTE_RUNTIME_REFUSED`).
Each credential and fixed header value becomes a placeholder with the session id
and a random nonce, pinned to the headers that may carry it: an API key to
`authorization`, `api-key` or `x-api-key`, a bearer token to `authorization`, a
fixed header to its own name. A bearer token function hands the runtime the
placeholder, and the worker fetches a real token for each request.

**The grant.** `grantModel` makes one grant for one binding (section 7). It
records the base URL's origin and path prefix, the only query allowed, and the
model name the worker resolved for the turn. The turn is refused for good, with
no grant, when the session names no model, its model has no provider the
worker can broker (a model of the built-in Copilot catalog has none), or the
base URL is not `https` (plain `http` only for `localhost`, `127.0.0.0/8` and
`[::1]`) or carries a user name, password, query or fragment.

| Check | Rule |
|---|---|
| Session | The handler serves one session. A request whose context names another session is refused. |
| Binding | The handler serves the binding of the first grant it uses, so a client from an earlier turn cannot use a later turn's grant. |
| Origin and path | The grant's origin, under its path prefix. Dot segments, backslashes, encoded dots, slashes and backslashes, and any `%25` are refused. |
| Endpoint | POST `chat/completions`, `responses`, `messages` or `messages/count_tokens`, or GET `models`, each optionally after `v1/`. Nothing else. |
| Query | Exactly the provider's own API-version parameter, or none. It is sent from the grant, in canonical form. |
| Model | A POST body must be a JSON object whose `model` is the grant's model. The worker sends the parsed body serialized again, so a key written twice goes out once, as checked. |
| Body size | Counted while read. Past `REMOTE_MODEL_REQUEST_MAX_BODY_BYTES` (32 MiB) the request is refused and reading stops. |
| Headers | Forwarded: content type, accept, user agent, request id, the messages API's version header, and the telemetry headers of model client libraries (one name prefix). The grant's credential and fixed headers must hold exactly their placeholder (or `Bearer <placeholder>` in `authorization`); any other value refuses the request. Routing, connection and cookie headers are always dropped, and a provider config that sets one is refused. Every other header is dropped. |
| Transport | Redirects and WebSocket transports are refused. |

**Why the broker checks again at the send.** Before the send, the handler
awaits the body, a token and the tool-catalog adaptation (it extends the
worker's `ByokRequestCompatibility`, so remote requests get the same one).
Meanwhile the turn can end, a shutdown can clear the binding, or a new turn can
make a new grant. So a hook that runs after the last await checks that the
current grant is still the one it checked, with nothing awaited before the send.

## 6. The remote tool policy

A remote session's tool handlers run on the worker, with arguments an untrusted
host chose. So no argument may name a worker path, and a tool whose work
belongs to the worker is never offered. One table, `REMOTE_TOOL_POLICY`, says
what changes; every other PilotSwarm tool runs as for any session.

| Rule | Tools and arguments | Why |
|---|---|---|
| Never declared, and refused if called | `set_session_workspace`, `get_session_workspace` | They attach worker folders and answer with worker paths. |
| | `load_agent` | It reads an agent file on the worker. |
| | The Workflow tools: `workflow_definition`, `spawn_workflow`, `update_workflow`, `read_workflow`, `send_workflow_input`, `enable_workflows`, `respond_session_request`, `complete_workflow_node`, `child_workflows` | A Workflow's steps run on the worker. Workflows are out of scope for now (section 12). |
| | `get_infrastructure_stats`, `scale_workers` | Each starts a process on the worker, with the worker's credentials. |
| Declared without the argument; a call with it is refused | `write_artifact.fromFile`, `read_artifact.toFile` | A worker file read into an artifact, or written from one. |
| | `load_skill.path`, `load_skill.unload` | A skill loaded from, or dropped from, a worker folder. `load_skill` by name still works. |
| | `spawn_agent.workspace`, `spawn_agent.grant`, `spawn_agent.tools` | A child's workspace is a worker folder. A grant or tool list needs a capture of this session's tools. |

The worker applies the table twice: the declarations leave out what it refuses,
on a copy of each schema (`remoteSessionTools`), and every handler of the turn
is guarded (`guardRemoteToolHandlers`), so a refused call never runs.

**Spawning.** A child runs on its parent's target (section 4.3). The tools of a
session on a compute target are never captured for a child
(`REMOTE_CAPTURE_REFUSAL`) or a Workflow (`REMOTE_WORKFLOW_REFUSAL`), because
the capture would trust the tool list the remote runtime reports. In a lineage with an owner, `spawn_agent` takes the
ceiling-only path: the child keeps the parent's tool ceiling and is owned by
the lineage's owner. A named agent is refused there, in words that name the
form that works, a custom child with `task` (`REMOTE_NAMED_AGENT_REFUSAL`).

**Files go inline.** A note in the system message (`REMOTE_FILES_NOTE`) tells
the session to pass files to artifacts as inline content.

**What never reaches the remote runtime.** Before the native session is created
or resumed, the worker removes the working directory, extra directories, skill
directories and every MCP server, including those of custom agents. It turns
off file hooks and custom instruction files. The session gets no Workflow
context, and the worker resolves no Copilot user token for it.

**Files in a remote session.** The runtime's native tools (the shell, file
edits and the processes they start) work on the sandbox's own disk. Session
workspaces (git clones, shared folders, a folder per person, default folders
and a working directory) are not available on a compute target: they are
worker folders, so placement refuses them and the workspace tools are not
declared. An agent that needs a repository fetches it inside the sandbox, if
the provider allows network access. Files pass to and from PilotSwarm only as
inline artifact content.

Files still survive from turn to turn, through the session store. After each
turn, the provider packs the sandbox's state into one archive, which can
include the agent's work folder. The worker saves that archive in the
session's store (blob storage in a standard deployment) and gives it back to
the next sandbox, on any worker. The worker never unpacks the archive, so it
never handles the remote's files as files (section 8.1).

Until session workspaces reach compute targets (section 12), a provider gives
each remote session a private **work folder**. It starts the runtime in the
same folder path on every turn and always includes that folder in the
archive. To the agent, this behaves like a working folder that persists
across turns and workers. Unlike a session workspace, it is private to the
session, is not shared with other sessions or people, and counts toward the
archive cap.

**Application hooks and tools.** The policy covers PilotSwarm's own tools only.
An application's hooks and permission callback go into the remote native
session unchanged and run on the worker only when the remote runtime calls
them, so an untrusted runtime can skip them. Application tools are declared as
usual; their handlers must treat their arguments as untrusted.

## 7. Runtime binding and lifecycle

A **binding** connects one started remote Copilot client to one session for one
turn. The state policy opens the client and binds it; the session manager then
creates or resumes the native session on it.

- `bindRemoteRuntime(sessionId, { client }, { targetId, resume })` returns an
  opaque token. Only that token releases the binding, so a late release cannot
  end a newer turn's binding. A model grant lives no longer than its binding.
- A session has one binding at most, and a client serves one session at a time
  (`REMOTE_RUNTIME_BOUND`, retried). A binding for another target is refused.
- `resume` is a required boolean: does the remote already hold the
  conversation? Without it the binding is refused (`REMOTE_RUNTIME_INVALID`).

| Case | What the worker does |
|---|---|
| Turn 0, or the first turn of a transcript epoch | Creates a new conversation. If the binding says the remote holds an old one, the worker deletes it first. A delete that fails within 5 s goes on to the create. A delete with no answer in 5 s fails the turn for a retry and sends no create, so a late delete cannot remove the new conversation. |
| A later turn, `resume: true` | Resumes the conversation. |
| A later turn, `resume: false` | The remote lost the conversation. The turn is retried before anything opens, so the state policy can restore the remote. |

**Deadlines and late handles.** The native create or resume may take 60 s, half
of the 120 s a caller waits for the session lock, so a retry queued behind a
hung open still gets the lock. Past it, the turn is retried and its grant
dropped. A handle that opens later is disconnected and never published. Just
before it publishes a handle, the open checks that its binding is still
current; a release or shutdown may have ended it.

**Releasing.** A release forgets the warm handle before it awaits anything. A
release, destroy or invalidation waits at most 5 s for the disconnect. A
shutdown clears every binding, grant and bound client, and lists no shells of
remote sessions.

**A remote failure never takes local recovery.** The lossy replay, the failure
for missing state, the live-session recovery, the transcript reset and the
retry of a lost local connection all assume local state, so a session on a
compute target takes none of them. A failed remote create or resume becomes
`REMOTE_RUNTIME_UNAVAILABLE` in fixed words, with the remote's error kept only
as its cause, so a "Session not found" from the remote never reaches the local
checks. A result that reports a lost transport, a lost live session or a broken
tool-call transcript, or uses the connection-closed words, is retried the same
way. A state reset only forgets the warm handle, and the image check starts no
local runtime. A cancelled attempt (a lost activity lock, a cancel or a delete)
returns cancelled, as for a local session.

| Code | Error | Retried | Meaning |
|---|---|---|---|
| `COMPUTE_TARGET_INVALID` | `ComputeTargetError` | No | A bad target or placement, or a target this worker does not have enabled |
| `REMOTE_RUNTIME_INVALID` | `RemoteRuntimeError` | No | A malformed binding |
| `REMOTE_RUNTIME_BOUND` | `RemoteRuntimeError` | Yes | The session or the client is already bound |
| `REMOTE_RUNTIME_UNAVAILABLE` | `RemoteRuntimeError` | Yes | The remote failed, lost the conversation or is not bound, or this worker has no targets |
| `REMOTE_RUNTIME_REFUSED` | `RemoteRuntimeError` | No | Cannot be served remotely: no brokerable model provider, a disallowed provider field, a workspace, or a binding for another target |

A refusal that is not retried settles the turn as an error with
`retryable: false`. A retried one fails the activity, and the orchestration's
usual turn retry applies.

## 8. Store-owned state

> **Scope.** This design covers one state policy: store-owned, where the
> session store keeps the state. Snapshot-owned (platform-managed) state, where
> the provider's platform keeps the state and the store keeps only a reference,
> is considered separately. It is out of scope here and left open: the policy
> extension point allows it to be added later (section 12).

### 8.1 Why

A sandbox can be lost or replaced at any time, and a turn may run on any
worker, so the sandbox cannot own the session's state. The session store owns
it, under store-wins, as for local sessions
([snapshot-store-wins.md](snapshot-store-wins.md)). The sandbox is a disposable
warm cache: one that still holds the stored head skips the download, and any
other hydrates from the stored archive. The worker never unpacks, parses or
lists the archive, so no file the remote produced lands on its disk.

**What the archive holds.** The archive is how a remote session's files
survive: the worker saves it in the session's store after each turn and gives
it back to the next sandbox, which may run on another worker. The provider
decides what goes in; the worker never looks inside. The archive must hold what the runtime needs to resume the
conversation (the runtime's session state). It may also hold a work folder,
so the files the agent made are there in the next turn. Anything left out is
lost when the sandbox is replaced, or when the next turn runs on another
sandbox. A warm sandbox may still hold it, but nothing guarantees that.

The archive must stay within the target's cap, at most 16 MiB. An archive over
the cap is not stored and the turn is settled as an error. A session whose
state outgrows the cap therefore cannot commit further turns until the
provider packs a smaller archive. Keep large or rebuildable data, such as a
repository or build output, out of the archive.

### 8.2 The opaque archive contract

`VersionedSnapshotStore` gains four optional methods, which
`FilesystemSessionStore` and `SessionBlobStore` implement: `probeSnapshotArchive`,
`commitSnapshotArchive`, `readSnapshotArchive` and `readTrustedTurnCommit`.

| Rule | Detail |
|---|---|
| Own names | The head is `<session>.sandbox.bin`, or `<session>.e<N>.sandbox.bin` in a later epoch. The filesystem store uses versioned `.sandbox.v<N>.bin` files and its own meta file. In the blob store, no opaque name ends in `.tar.gz` or `.meta.json`. |
| Ids | A session id on these methods is 1 to 128 letters, digits, `-` or `_`, so one session's names never match another's. The epoch is a whole number and the turn key is printable ASCII. Anything else is refused before any storage access (`ARCHIVE_INVALID`). |
| Integrity | SHA-256 over the bytes, recorded on the head and checked again on read (`ARCHIVE_CORRUPT`). The codec (`gzip` or `brotli`) is declared, never sniffed; a head without a known codec is `ARCHIVE_CORRUPT`. |
| Size | `REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES` is a 16 MiB hard cap. A target may set a lower one. Reads stop at the cap (`ARCHIVE_TOO_LARGE`). Every input check runs before any storage access. |
| Store-wins CAS | A commit writes version `base + 1` only if the head is still at `base`. The same turn key already at `base + 1` is answered as already committed. Anything else is a `SnapshotConflictError`. A chain with no head starts only at version 0. |
| Exact head | `expectedEtag` pins the exact head object the turn probed (its ETag, or its content hash in the filesystem store). It is required for a base above 0. A head deleted and recreated at the same version is a conflict. |
| Turn record first | The worker-owned record `{ turnKey, result }` is written before the head, create-only. Its name holds a hash of the turn key and the record's own SHA-256, so a record is never replaced: two attempts of one turn write different names, or the same bytes. It names its head, and the head stamps the record's SHA-256. `readTrustedTurnCommit` trusts a record only for the head that stamped it. An attempt that loses removes its own record. A crash between the two leaves an orphan record that no head stamps. A superseded record is removed after the head moves. |
| Compact records | A record holds at most `REMOTE_TURN_COMMIT_MAX_BYTES` (64 KiB). `fitTurnCommit` keeps the result, or drops its `events`, or also cuts its display text (`content`, and `message` unless it is `message_agent`'s argument), marked `truncated`. Every other field is kept, so a retry that answers from the record returns the same action. A result that still does not fit is refused (`ARCHIVE_TOO_LARGE`). A result that is not JSON data gets a bounded compact record. |
| Mixed-fleet guard | A worker without this contract never reads the opaque names. The local tar commit and hydrate refuse an object that carries the opaque marker (`ARCHIVE_REPRESENTATION_CONFLICT`). A store-owned turn refuses a session that also has a local tar chain (`STORE_OWNED_CHAIN_CONFLICT`). |
| Deletion | `delete` and `deleteAllEpochs` also remove the opaque chain, including orphan records. They remove only names that the fail-closed parser accepts. The filesystem store deletes under the commit lock. In the blob store, a first commit that was paused across a delete can bring the head back; the resource manager's orphan purge removes the opaque objects of every session that is no longer in the catalog. |

A store-owned session's ordinary snapshot lifecycle gets `REMOTE_NO_STORE`,
which refuses every call (`STORE_OWNED_UNSUPPORTED`), and no store recovery.

### 8.3 One turn

```mermaid
sequenceDiagram
  participant O as Orchestration
  participant W as Worker
  participant S as Session store
  participant P as Provider and its lease
  participant X as Remote runtime
  participant M as Model provider
  O->>W: runTurn
  W->>S: probeSnapshot (no local chain)
  W->>S: probeSnapshotArchive
  alt the head carries this turn key
    W->>S: readTrustedTurnCommit
    W-->>O: the stored result
  else not committed
    Note over W: deleted-session, budget and workspace gates
    W->>S: probeSnapshotArchive
    W->>P: openStoreOwned(expectedHead, readArchive, requestHandler)
    opt the sandbox does not hold expectedHead
      P->>W: readArchive()
      W->>S: readSnapshotArchive
      W-->>P: bytes, size and hash checked
      Note over P,X: the provider hydrates the sandbox
    end
    P-->>W: lease with client and hydratedHead
    Note over W: hydratedHead must equal expectedHead, then bind
    W->>X: createSession or resumeSession
    W->>X: send the prompt
    X->>W: model requests with placeholders
    W->>M: checked requests with real keys
    X->>W: tool calls for worker handlers
    W->>X: disconnect the native session
    alt stopped, cancelled or connection lost
      W->>P: invalidateWarmCache, close
    else any other result, an error included
      W->>P: dehydrateArchive()
      P-->>W: one archive and its codec
      W->>S: commitSnapshotArchive(base, turnKey, expectedEtag, record)
      Note over S: record first, then the conditional head
      alt committed
        W->>P: acknowledgeCommit(head), close
      else conflict
        W->>P: invalidateWarmCache, close
      end
    end
    W-->>O: the turn result
  end
```

Details the diagram leaves out: `readArchive()` reads at most once per turn,
and refuses the bytes if the stored head is no longer the one the turn probed.
The binding says `resume: true` exactly when the store holds a head in this
epoch. Each turn gets its own model handler, pinned to the binding the turn
makes, so it never serves another turn's grant. It refuses every request
before that bind and after the turn ends, so the client of an open that
failed, was abandoned or never bound serves nothing. If a racing attempt of the
same turn committed first, the worker drops its warm cache and returns the
winner's stored result. The lease is always closed, and every path that does
not commit drops the warm cache.

### 8.4 Deadlines

Each phase has its own deadline. A target may change the first four in
`storeOwned.deadlinesMs`, each an integer from 1 ms to 1 h, and may lower the
archive cap in `storeOwned.maxArchiveBytes` (1 byte to 16 MiB).

| Phase | Default | Covers |
|---|---|---|
| `open` | 60 s | The provider's `openStoreOwned`, with any hydrate read it makes |
| `read` | 60 s | Each store read: the probes and turn-record reads at the turn's start, the archive read, and the record read of a racing winner |
| `dehydrate` | 120 s | `dehydrateArchive` |
| `commit` | 60 s | `commitSnapshotArchive` |
| Native create or resume | 60 s, fixed | The session manager's open on the lease's client (section 7) |
| Disconnect, or delete before a fresh create | 5 s, fixed | Section 7 |
| Each lease call | 5 s, or `open` when lower; fixed | `invalidateWarmCache`, `acknowledgeCommit` and `close` (`STORE_OWNED_LEASE_CALL_MAX_MS`) |

The defaults are `STORE_OWNED_DEFAULT_DEADLINES_MS`. A phase past its deadline
is abandoned (`STORE_OWNED_DEADLINE`, retried). The turn's cancellation (a lost
activity lock, a cancel, a delete or a worker drain) reaches every phase; in
the open and dehydrate phases, the provider's `signal` is aborted on the
deadline or the cancellation. `readArchive()` runs under the open's signal and
is refused once the open has settled. A lease returned after the open's
deadline is closed in the background, under the lease-call bound, and traced.
Just before the conditional write the turn reads its cancellation again: a cut
that the signal has not seen yet (its poll had not run) issues no write, and
the turn is unpublished as `cancelled`. A store call may still land after its
deadline, and the turn key then makes a repeat answer from the stored record.

A lease call past its bound is abandoned and traced. It never replaces the
turn's outcome; a late `close` is reported as a failed close. So a provider
call that hangs cannot hold the session's run-turn lock, during a hydrate
mismatch either.

### 8.5 Unpublished turns

These turns commit nothing, drop the warm cache, close the lease and return the
turn's result. A `session.snapshot_unpublished` event records the reason.

| Reason | When | Next turn |
|---|---|---|
| `conflict` | Another writer advanced the head | Hydrates whatever won. The session is not stuck. |
| `stopped` | A person stopped the turn | Starts from the stored head. |
| `cancelled` | A lost activity lock, a cancel or a delete, as for a local session, also one read just before the conditional write | After a lost lock, the retry runs the turn again from the stored head. A cancelled or deleted session does not run it again. |

A lost runtime connection (by flag or in the connection-closed words) is not
one of these. The turn fails for a retry (`REMOTE_RUNTIME_UNAVAILABLE`), the
warm cache is dropped and the lease closed, and the retry starts from the
stored head (section 8.6).

**A chain with no head yet.** A turn whose epoch has no stored head may end
without storing one: turn 0 stopped, an error returned before the turn began
(a provider admission failure, for example), or a settled refusal. The
orchestration still counts that turn. Its `session.snapshot_unpublished`
record then says `freshChain: true` and `storeOwned: true`, as a local fresh
chain's does. The next turn finds no head and that record for the turn before
it, so it creates the conversation (`resume: false`) instead of refusing. A
head that existed and is gone leaves no such record, and the turn is still
refused (`STORE_OWNED_STATE_MISSING`).

- Only a turn that may start the conversation writes the record: turn 0, the
  first turn of an epoch, or a turn whose previous turn left the record. Every
  result such a turn returns while its epoch has no head goes through one
  step that writes it, except a gate's `wait` (the orchestration does not
  count it) and a cancelled attempt. A turn refused before it read the store
  (a workspace, for example) first probes the head, under the `read` deadline.
- A read of the previous turn's record that fails is retried as the CMS
  retries, and then fails the turn for a retry
  (`STORE_OWNED_CATALOG_UNAVAILABLE`). So does a head probe that fails. A
  failed read is never taken for no record.
- A turn that cannot get the session lock fails for a retry of the same turn
  (`STORE_OWNED_LOCK_TIMEOUT`, with fixed text). The orchestration does not
  count a turn whose activity threw: the retry keeps its turn index and turn
  key. A lock timeout says nothing about the store, so it writes no record
  that the chain never saved and no snapshot. The ordinary error telemetry (a
  `session.error` event and the session's error state) is still written.
- The record is the next turn's only proof, and a returned result advances
  the turn index, so the record is written before the result is returned. The
  write is retried as the CMS retries. If it still fails, the turn fails for a
  retry of the same turn (`STORE_OWNED_CATALOG_UNAVAILABLE`) and nothing
  advances. The retry runs the turn again from control cursor 0 and either
  records the proof or fails for a retry again. The orchestration's retry
  limit bounds this (3 attempts). After the last one the session waits for
  input at the same turn index, so the next prompt may still start the
  conversation.
- Every other `session.snapshot_unpublished` record (a chain that has a head,
  a conflict, a cancelled attempt) is telemetry and stays best effort, as a
  local session's does.
- Without a session catalog no record can be written. The next turn then
  finds no head and no record and is refused (`STORE_OWNED_STATE_MISSING`),
  and so is every later turn of that epoch. `PilotSwarmWorker` requires a
  catalog to start, so only embedded or catalog-less uses of the turn
  activity carry this risk. The session's state is not lost: the store never
  held any.

### 8.6 Failures and recovery

"Retried" means the turn fails for a retry and the next attempt starts from the
stored head. "Settled" means the turn ends as an error that is not retried.

| Failure | What happens | Code |
|---|---|---|
| The session id is not 1 to 128 letters, digits, `-` or `_` | Settled before the store is read or a sandbox opened | `STORE_OWNED_SESSION_ID_UNSUPPORTED` |
| No provider with `openStoreOwned` here, or the open throws | Retried; nothing runs on the worker | `STORE_OWNED_EXECUTOR_UNAVAILABLE`, `STORE_OWNED_OPEN_FAILED` |
| The provider returns an unusable lease, or a warm one without `invalidateWarmCache` | Settled; the lease is closed | `STORE_OWNED_LEASE_INVALID` |
| The sandbox holds another head, or is warm when the store has none | Cache dropped; the turn does not run. Retried, or settled when the lease cannot drop its cache | `STORE_OWNED_HYDRATE_MISMATCH` |
| The head moved while the turn opened | `readArchive()` refuses; retried | `STORE_OWNED_HYDRATE_MISMATCH` |
| A later turn finds no stored head | Settled; no empty conversation replaces a lost head. Unless the turn before it recorded that the chain never stored one: then it creates the conversation (section 8.5) | `STORE_OWNED_STATE_MISSING` |
| The previous turn's record cannot be read (a turn with no stored head past turn 0) | Retried after the CMS retries; nothing opened or recorded | `STORE_OWNED_CATALOG_UNAVAILABLE` |
| A turn that stored nothing in an epoch with no head cannot record that (section 8.5) | Retried after the CMS retries as the same turn; no result returned | `STORE_OWNED_CATALOG_UNAVAILABLE` |
| The session lock cannot be acquired | Retried as the same turn; no record of an empty chain and no snapshot (the `session.error` telemetry is still written) | `STORE_OWNED_LOCK_TIMEOUT` |
| The head carries the turn key but its record is missing | Settled; the turn is not run again | `STORE_OWNED_RESULT_UNAVAILABLE` |
| The lease's client is still bound to another session | Retried; the lease is closed | `REMOTE_RUNTIME_BOUND` |
| The native create or resume fails | Cache dropped; retried | `REMOTE_RUNTIME_UNAVAILABLE` |
| The broker refused a request of the runtime | Settled: the model provider configuration cannot be served remotely. A refusal because the turn's binding or grant ended is retried | `STORE_OWNED_BROKER_REFUSED` |
| The runtime refused the tool declarations as duplicates | Settled: the tool configuration must change | `STORE_OWNED_SESSION_UNAVAILABLE` |
| The connection to the runtime is lost | Nothing committed; cache dropped; retried | `REMOTE_RUNTIME_UNAVAILABLE` |
| Cancel, stop or conflict | Nothing committed (section 8.5) | Unpublished `cancelled`, `stopped` or `conflict` |
| The session was deleted | The turn returns `stopped`; no sandbox opens | None |
| A lease call (`invalidateWarmCache`, `acknowledgeCommit`, `close`) fails or passes its bound | Traced; the turn keeps its outcome | None |
| Crash between the record and the head | An orphan record that no head stamps; the turn's retry writes its own, and the orphan goes when the session is deleted or purged | None |
| Crash after the head, before the activity finished | The retry finds the turn key on the head and answers from the record, with no sandbox contacted | None |
| A phase deadline passes | Retried | `STORE_OWNED_DEADLINE` |
| The sandbox will not pack more than the cap: `dehydrateArchive` throws an error with code `ARCHIVE_TOO_LARGE` | Nothing stored; cache dropped; settled, as for a returned archive over the cap | `ARCHIVE_TOO_LARGE` |
| The sandbox cannot produce its archive (any other error) | Cache dropped; retried | `STORE_OWNED_DEHYDRATE_FAILED` |
| The archive is empty or over the cap, or the turn's result is too large for its record (section 8.2) | Nothing stored; settled | `ARCHIVE_INVALID`, `ARCHIVE_TOO_LARGE` |
| A stored archive does not match its SHA-256 | Refused on read; never handed to the provider | `ARCHIVE_CORRUPT` |
| A workspace, or an orchestration older than the lifecycle protocol (1.0.57) | Settled | `STORE_OWNED_UNSUPPORTED`, `STORE_OWNED_PROTOCOL_REQUIRED` |

The worker reads the broker and tool refusals from the error's text. That
text comes back through the runtime, which can echo it; a runtime that does
so only ends or retries its own turn.

## 9. Provider requirements and qualification

The core checks what it can see: the lease, the reported head, the archive's
size and hash, and every model request and tool call. The provider must
guarantee the rest.

**Isolation.** The sandbox must not reach the CMS, the orchestration database,
the session store, the worker's identity endpoints or any worker credential.
Put no long-lived credential in it; the model key is never needed there. The
core adds no handshake or encryption of its own, so the provider's client
transport must authenticate the sandbox and protect the traffic (section 9.1).

**The lease.**

- Return a started client created for this turn of this session, with the
  request's `requestHandler` unchanged. Reuse a warm sandbox, never a client:
  an earlier turn's client holds that turn's handler. Never share one client
  between leases of different sessions.
- Serve at most one open lease per sandbox. A second `openStoreOwned` for a
  session whose sandbox is leased gets a fresh sandbox, or fails (the worker
  retries).
- Clear the sandbox's head label when a lease opens, and set it again only in
  `acknowledgeCommit`. Then a sandbox that a stopped, failed, cancelled or
  still-running attempt changed is never reported warm.
- Hydrate exactly the given head: compare `(version, contentHash)` with
  `expectedHead`, call `readArchive()` only to hydrate, and fail the open if it
  refuses. Report `hydratedHead` truthfully: `expectedHead` after a cache hit
  or a hydrate, `null` only for a fresh sandbox when the store has no head.
- Honour each `signal`. Return one archive within the target's cap; a lease
  that will not pack more than `maxArchiveBytes` throws an error with code
  `ARCHIVE_TOO_LARGE` from `dehydrateArchive`, and the turn settles without a
  retry (section 8.6). Implement `invalidateWarmCache`: a lease that reports
  `reusedWarm` without it is refused, and without it a hydrate mismatch
  settles the turn.
- Answer `invalidateWarmCache`, `acknowledgeCommit` and `close` within their
  bound (section 8.4).
- A lease call the worker stopped waiting for must never affect a later
  lease. The worker abandons `acknowledgeCommit`, `invalidateWarmCache` or
  `close` past its bound, and the call may still settle later. Fence each
  call's effect by lease generation: a number the provider changes on every
  open of the sandbox and checks where the call takes effect, so a late
  `acknowledgeCommit` never labels bytes that a later lease left. Or keep the
  sandbox out of reuse until every call of the old lease has settled. Reuse
  needs the old lease to be fully finished, not only `close()` called.
- A lease's `invalidateWarmCache` also fences that lease's own later
  `acknowledgeCommit`. When the acknowledgement does not answer within its
  bound, the worker invalidates and closes the same lease, and the abandoned
  call may still settle in that lease's generation. Once a lease has
  invalidated, a late acknowledgement of that lease must not label the
  sandbox, so the next lease hydrates from the store.
- `close()` ends the worker's connection and the lease for the turn. It does
  not destroy the sandbox.

**What to archive.** Pack the runtime's session state and the session's work
folder. Start the runtime in the same work folder path on every turn, and
always archive that folder: a changed path can miss the model's prompt cache
and breaks paths the agent remembers. Leave out caches, dependencies and
anything the agent can fetch again. Compress the archive and watch its size: a session
whose archive outgrows the cap stops committing turns (section 8.1).

**Archive hardening.** The sandbox unpacks an archive that an earlier untrusted
sandbox produced. Extract it inside the sandbox only, as an unprivileged user,
into an empty staging directory. Limit the entry count, each entry's size, the
total unpacked size and the compression ratio. Refuse absolute paths, `..`
segments, links that leave the staging directory and special files.

**Cleanup.** `releaseSession` is a hint, not proof of termination, and some
deletes never send it. A provider must expire idle sandboxes and orphaned
resources on its own.

**Qualification.** The core's tests use the filesystem store, an in-memory
stand-in for the blob container, and fake providers and leases; they prove
control flow, not containment. On its real platform a provider should
show cold, warm and replaced sandboxes, a hydrate mismatch, every deadline, a
worker killed mid-turn, crafted archives refused, orphan cleanup, and that the
sandbox cannot reach the CMS, the store or the worker's identity.

### 9.1 Transport between the worker and the sandbox

The core does not define a transport. The provider's lease hands the worker a
started `CopilotClient`, and the provider decides how that client reaches the
runtime in the sandbox. The connection carries everything a turn needs:

- the Copilot SDK messages between the worker and the runtime: prompts, tool
  calls and their results, and streamed replies;
- every model request of the runtime, which comes back to the worker's broker
  (section 5), and the streamed model responses;
- the archive, which the provider moves between the worker and the sandbox in
  its own way (at most 16 MiB each way).

How the bytes travel depends on where the sandbox runs. A sandbox inside the
operator's network can take a direct private connection that only the worker
may open. When neither side accepts inbound connections, for example a private
worker and a sandbox platform that allows only outbound traffic, both sides can
dial out to a rendezvous point: a relay service, or a gateway that the
operator runs. A platform may also offer its own tunnel. Whatever the path,
treat it as untrusted, and run authentication and encryption end to end,
between the worker and the sandbox.

Every transport must meet five requirements:

| Requirement | Why |
|---|---|
| A long-lived, two-way, low-latency stream for the whole turn | A turn can take minutes and streams messages and model traffic both ways. HTTP request timeouts must not cut it. |
| It connects the worker that opened the lease to this turn's sandbox, and nothing else | The turn's binding and model grant live on that worker. A stale sandbox, an earlier turn or another worker must never be connected. |
| No network path into the worker's systems | The sandbox must not reach the CMS, the orchestration database, the session store, secrets or the worker's identity through the transport. |
| End-to-end authentication that does not trust the path | A relay, gateway or proxy in between must be unable to read or change prompts, model traffic or archives. |
| Clean fencing and low setup cost | The connection ends when the turn's lease closes or the worker stops. Setting it up is fast and needs no new cloud resource for each sandbox. |

## 10. Rollout and compatibility

There is no CMS migration and no orchestration version change. The first two
changes could each roll out on their own: before the store-owned policy, no
worker starts with an enabled target, and nothing writes opaque objects.

**The release that first lets workers enable a target is deployed by stop,
deploy, start.** During a rolling update, a worker of an earlier release can
take a turn of a target session and run it locally, without the broker or the
tool policy. Nothing routes the turn away from it.

1. Stop every worker and wait until none runs.
2. Deploy the new release, and start the workers.
3. Enable compute targets only after every worker runs the new release.

**Rollback.** First end or delete every session placed on a compute target; the
deployment guide has a query that lists them. Then stop every worker, deploy
the older release, and start them. A worker without the store contract leaves
opaque objects in place when it deletes a session.

**Why a capability tag cannot fence older workers.** The tag would be chosen
inside the orchestration, which an older worker runs too, so it would choose no
tag and run the turn itself. A real fence needs a new orchestration version that
only capable workers run. That is future work.

## 11. Feature behaviour on a compute target

| Feature | Behaviour |
|---|---|
| Artifacts | The artifact tools run on the worker against the artifact store, with inline content only. `fromFile` and `toFile` are not offered. |
| Facts | `store_fact`, `read_facts` and `delete_fact` are declared and run on the worker as for any session. |
| Canvas | The Canvas tools are declared and run on the worker as for any session. |
| Timers and waits | `wait` and `cron` are declared. Timers stay in the orchestration. The turn after a wake-up opens a new lease, maybe on another sandbox. |
| Child agents | `spawn_agent` and `create_agent_session` create children on the same target. A child workspace is refused. In a lineage with an owner, a child keeps the parent's tool ceiling, and a named agent is refused. |
| Workflows | Not available. The tools are not declared, the turn's bridge refuses them, and a person's start through the management client, Web API or MCP is refused. Out of scope for now (section 12). |
| Workspaces and folders | Refused on create, resume and send; the workspace tools are not declared. The workspace check refuses the session (`COMPUTE_TARGET_INVALID`). No default folders or working directory. The agent works in a private work folder on the sandbox's own disk, which persists through the archive (section 6). Session workspaces on compute targets are planned (section 12). |
| Skills | No skill directories reach the remote. `load_skill` by name returns the session's skills from the worker. Loading by path and unloading are refused. |
| MCP | No MCP server reaches the remote, including those of custom agents. |
| Images | Sent only to a model whose entry in the worker's model providers declares vision. The Copilot model list is not asked. |
| Native shells and tasks | Run in the sandbox, on its own disk. Their files last into a later turn only if the provider archives them (section 8.1). The worker never reads or signals their process ids. Cancels reach the remote runtime. |
| Token usage | Taken from the remote runtime's own reports. The worker does not meter it. |
| Sharing and visibility | Unchanged. The web client cannot create a session on a target, but can open one by id. |

## 12. Not supported yet, and future work

**Future state policies.**

- **Snapshot-owned (platform-managed) state.** The provider's platform keeps
  the state, for example as a sandbox snapshot, and the store keeps a
  reference. It would be a second entry in `COMPUTE_STATE_POLICIES`, with its
  own settings key and provider method next to `openStoreOwned`.
- **Native-state capture.** A PilotSwarm host process in the sandbox exports
  the native session files at a verified barrier, for the worker to check.

**Session workspaces on a compute target (planned direction).** Session
workspaces do not change for local sessions. For remote sessions, the aim is
to keep the same workspace API and session record (`workspace` on create, the
workspace tools, `{ root, folder }`), and to change only where a folder is
attached:

- A workspace provider describes one folder for remote use, instead of
  returning a worker path. The compute provider mounts exactly that folder
  into the sandbox, at the same path a worker would use. Files stay on the
  same file server as today, so they persist across turns and workers, and the
  portal's Workspace tab keeps working. Nothing passes through the archive.
- Git roots can instead go through a git broker on the worker, like the model
  broker: the sandbox clones and pushes one repository, only to the session's
  branch, and the credentials stay on the worker.
- The safety rules carry over. The sandbox reaches one folder only, enforced
  by the file server rather than the worker's path check. Agents, skills and
  instructions are never adopted from a folder that a sandbox can write.

**Workflows (out of scope for now).** A session on a compute target cannot
define, start, read or drive a Workflow. This is deliberate for this design.

Why it is complicated:

- A Workflow runs on the worker. Its script states run JavaScript there, in a
  separate process with restricted permissions, and its controller starts the
  sessions for its agent and parallel steps.
- A remote session is untrusted. If it could write or start a Workflow, it
  would choose code and prompts that run on the worker side, which the core
  rule forbids.
- Placement is undefined. A Workflow's agent steps could run on the worker, on
  the session's target or on another target, and each choice changes what the
  steps can reach.

What it would take, at a high level:

- Treat a Workflow definition that a remote session writes or starts as
  untrusted input.
- A placement rule for steps: agent steps inherit the session's target, and
  script states are refused or run in a sandbox instead of on the worker.
- Keep the controller and its state on the worker, and apply the same broker
  and tool policy to every step that runs remotely.

**Not yet served on a compute target:** workspaces and repositories inside the
sandbox; durable files larger than the archive cap; skills and MCP servers
delivered into it; file artifacts through a transfer path; usage metering of
remote model requests on the worker; other model-authentication modes, such as
a platform-managed identity or credentials scoped to the session inside the
runtime; and a fence against older workers through a new orchestration version.

**Known limits.**

- Application hooks and permission callbacks run only when the remote runtime
  calls them. The policy does not check application tool arguments.
- A delayed `releaseSession` can reach a session recreated with the same id.
- The artifact tool descriptions still name `fromFile` and `toFile`; the remote
  files note overrides them.
- A worker with no compute configuration keeps the existing fail-open workspace
  check when it cannot read a session's placement.

**Open questions.** Should a provider keep a sandbox per session, per lineage
or per pool, and for how long? Which model-access setups come after the worker
broker? When does the fleet need the orchestration-version fence?

## 13. Alternatives considered

| Approach | Why not, for now |
|---|---|
| A durable generation authority with a termination barrier: one admitted executor generation per session, and verified termination before any export | An untrusted host cannot prove termination. Store-wins makes a stale sandbox harmless instead: it cannot publish over a newer head, because only the worker writes, pinned to the head it probed. This holds only while the provider keeps one open lease per sandbox, labels a sandbox only on a commit, and fences the late calls of an earlier lease and the late acknowledgement of a lease that invalidated (section 9): the commit is pinned to the head, not to the bytes, so a retry served a sandbox that a stale attempt still changes, or one a late `acknowledgeCommit` labelled, would commit work that is not the head. No new catalog table or migration is needed. |
| Native-state capture through a host process in the sandbox, with completion receipts in the catalog | It needs trusted code inside the untrusted host, a writer barrier and a migration. The opaque archive keeps the worker out of the bytes. It may return as a later policy. |
| A per-logical-session executor, with targets kept in a catalog table | Allocation is the provider's business. The placement lives in the creation config, which is already durable and immutable. |
| A worker-backed remote file system for the runtime's session files | The remote would read and write through the worker, so worker storage would hold files the remote chose, and every file call would cross the boundary. |
| Run the whole worker remotely, or move only some tools | The first leaves the worker's authority next to the agent. The second leaves the runtime next to it. |

## 14. Related documents

- [snapshot-store-wins.md](snapshot-store-wins.md): the store-wins protocol.
- [session-store-driven-durability.md](session-store-driven-durability.md):
  durability through the worker's session store.
- [session-workspaces.md](session-workspaces.md): session workspaces.
- [The deployment guide](../developer/deploy/aks.md): "Enabling compute
  targets (stop, deploy, start)".
- [compute-providers.md](../developer/building/compute-providers.md): the
  provider guide.
