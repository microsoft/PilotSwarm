# Changelog

## Unreleased

### The New session window keeps the chosen identity

Moving to an agent or Workflow that cannot use the chosen identity no longer
switches the choice to the default. The window names the agent, the identity
and the cause, and Create stays off until the person chooses again.

### Sharing has three levels per identity, owner-bound identities included

`policy.sharing` is now `"private"`, `"read"` or `"allowed"`. An owner-bound
identity may use any of them and must name one. Its sessions still start
private, and only the owner can share them. With `"allowed"`, a person the
owner gives write access can make the session use the owner's sign-in; the
portal says so where the owner shares it. Administrators without a share, public
canvas links, sign-in approvals and the owner's call history are unchanged.
CMS migration 0130 records the level and updates the database guards. An older
build refuses a database that has this migration.

### An owner-bound session has no tool sandbox

A tool sandbox runs with the identity its provider gives it, never as the
session's owner. So a session on an owner-bound identity runs its commands on
the worker: an explicit sandbox is refused (`IDENTITY_SANDBOX_NOT_SUPPORTED`,
400), and a personal or deployment default does not apply. CMS migration 0131
makes the database refuse such a binding too. Sessions on other identities use
sandboxes as before.

### MCP can choose the identity of a Workflow's session

`create_session_for_workflow` takes `identity`, with the same checks and
refusals as `create_session`. Generic, agent and Workflow sessions now take an
identity on every surface: the portal, the Web API, the SDK and MCP.

### How an identity's sessions run is declared per identity (`policy.session`); tools are decided by exact name

`registerIdentity()` takes a complete `policy.session: { nativeSubagents, customAgents, fileHooks, teardownResume,
skills, workflowBinding, agents }` (key names exported as `IDENTITY_POLICY_SESSION_KEYS`). Every session reads these keys
from its bound identity, frozen at seal, warm resume included; the provider kind and `ownerBound` no longer decide them.
A partial, `null`, unknown or malformed block stops startup (`IDENTITY_REGISTRY_INVALID`, keys only). A registration
without the block keeps its earlier access, frozen at seal: an owner-bound identity on the owner-token broker keeps the
Run-as-me restrictions and its earlier tool refusals by exact name, also when `toolScopeOverrides` lists it; every other
identity keeps the regular session and its earlier built-ins. For a declared identity no credential class decides a call;
its rows do. Every PilotSwarm built-in and every Copilot CLI built-in is visible to every configured identity by default
and runs as the default identity; `toolScopeOverrides` replaces the whole list of a built-in by exact name, and `[]` turns
it off. Applications that opt in should set `toolScopeOverrides` for the built-ins an identity must not have, and declare
the block only when the SDK exports `IDENTITY_POLICY_SESSION_KEYS`.

### What a session may use is declared by its identity (`policy.features`); `PILOTSWARM_USER_SESSION_*` is retired

`registerIdentity()` takes `policy.features: { workflows, canvas, canvasScripts, canvasKv, canvasApps, facts }`. A key
left out takes the regular-session behaviour, except `canvasScripts`: canvas pages and HTML previews run their scripts
only with an explicit `true`, and are shown as source text otherwise. A session's features come from the identity its
stored exact name binds under its stored provider pin; a session whose identity does not resolve gets every feature off.
The features apply where the Run-as-me settings did (owner-bound trees); a restriction declared on another identity stops
startup (`IDENTITY_REGISTRY_INVALID`). With nothing registered, the implicit default keeps today's behaviour and its
configuration fingerprint. The portal bootstrap's `userSessions` now carries `canvasScriptIdentities` (the identity ids
whose pages run scripts) instead of the old flags. **Breaking:** every `PILOTSWARM_USER_SESSION_*` variable (any value,
empty included) and the `userSessionSettings` worker option stop startup (`USER_SESSION_SETTINGS_RETIRED`, naming the keys,
never their values); `parseUserSessionSettings`, `configureUserSessionSettings`, `userSessionSettings` and
`DEFAULT_USER_SESSION_SETTINGS` are no longer exported, and `WorkflowStepKindPolicy` has no `userSessionWorkflows`. Move
each setting to the owner-bound identity's `policy.features` (for example `features: { canvasKv: false, canvasApps:
false, facts: "off" }`); interaction across trees is the registered interaction rule.

### A session tree is pinned to its identity's credential provider

A new root stores the provider binding of its identity (CMS migration 0127): a non-secret key of a built-in provider,
`ambient` or `owner-token-broker` (custom provider binding is disabled). Children inherit it, Workflow runs copy it, and
it never changes. When a deployment gives the same identity id another provider, its
existing trees are refused with `503 IDENTITY_LOOKUP_UNAVAILABLE` even when the mode is unchanged (ambient to custom,
custom A to custom B): at turn start, at child or Workflow step create, before a governed Workflow step, when a tool
call's caller is resolved and at each owner-token use. Nothing is opened, written or sent. A missing, unknown or
malformed key refuses too. Storage supplies no key: a root create that names no registered identity and built-in pin
(an older writer during a rolling upgrade, for example) is refused and writes no row. New roots bind to the provider
registered at the time; there is no deployment-wide pin.

### Identity migrations in their final form, and the upgrade from main

Runtime start never creates or migrates a store: a worker, client or portal opens the session catalog, facts and
queue only at exactly its generation and refuses otherwise with a fixed `STORE_*` message, issuing no DDL. New stores
come from `initializeNewStore` (`pilotswarm-store init`, plain `CREATE SCHEMA` proves newness); existing stores change
only through the explicit migration `migrateStore` (`pilotswarm-store migrate`), which checks live exclusion on every
destination and records the transition (`store_transition`) before any change. The record moves forward only
(`open`, `blocked`, `drained`, `migrating`, `verifying`, `done`) and keeps the store closed to runtime until `done`;
every write rechecks the database lock, an optional external lease and a monotonic fencing token, and the opening step
is one transaction. `runCmsMigrations` is no longer exported.

CMS migration 0126 `reader_floor` runs first, in its own transaction: it creates `store_reader_floor` with minimum
reader generation 2, never lowered. The SDK exports `STORE_READER_GENERATION` (2) and refuses a store whose floor is
higher (`STORE_READER_FLOOR_TOO_HIGH`), before and after migrating, with nothing changed.

The identity schema is CMS migrations 0127 `logical_identities`, 0128 `identity_token_store` and 0129
`identity_eligibility`, after main's 0125 and the reader floor. Sessions store the exact identity name, the provider pin and, for an
owner-bound tree, the owner pair; there is no session mode column, sentinel name or inferred pin. On a database with
exactly main's history through 0125 (then 0126), 0127 binds the existing sessions once, in one transaction, to the registry's
default identity with the `ambient` pin, only when that default is on the ambient provider, not owner-bound,
shareable, declares no wider features or session policy, and no tool or MCP method visible to it runs as an owner-bound
or non-ambient identity (a deployment without identity configuration has `default`). Otherwise it stops with nothing changed but the reader floor
(`IDENTITY_UPGRADE_DEFAULT_INCOMPATIBLE`, or `IDENTITY_UPGRADE_UNPROVEN` for other history). Owners, shares,
visibility, groups, queues and timestamps are unchanged; nothing is rebound later. A database that recorded an interim
PR 457 build's identity migrations is refused (`IDENTITY_SCHEMA_HISTORY_MIXED`) and must be reset.

### An agent that needs a tool its identity cannot use is refused

An agent that depends on a tool which does not work with a logical identity cannot be used by that identity. This holds
for every registered identity, not only owner-bound ones: when `visibleTo` of a tool the agent names, or every method of
an MCP server it names, leaves the identity out, the create answers `400 IDENTITY_SESSION_DENIED` with the tool and the
reason, and the worker refuses the agent again when it binds a root, a child or a Workflow step. The New session window
shows the reason before Create. A tool is judged by its row, the same one that decides its calls. For an identity that is
not owner-bound, a name without a row and the servers it only inherits do not count, and a deployment with one identity
checks nothing, so existing deployments start their agents as before.

### Messages that are in flight at the upgrade

Session orchestration 1.0.91 checks a session message again before its text is used. A message that an earlier release
queued, or that an earlier execution carried, has no admission for that check. Between two sessions of the ambient
default identity it is delivered under the normal interaction rule. For any other pair it is refused, and a session that
carried one runs one fixed wake instead. Two session messages that an earlier execution merged into one item have no
single sender and are not delivered. An upgraded sender gets a refusal, not a loss, for a recipient that has not run a
turn since the upgrade.

### Fixes from the review of this change

- `pilotswarm-store` reads `PILOTSWARM_CMS_FACTS_DATABASE_URL` and `PILOTSWARM_DB_AAD_USER` as the worker and the portal
  do. A migration that stopped can continue after a database failover: the transition record names the database cluster by
  its system identifier when the role may read it.
- A STDIO MCP server that starts late, or starts again, gets a new relay ticket.
- An agent `toolCeiling` that names a CLI tool (`bash`, `view`, `edit`) also allows that tool's permission requests.
- Closing a session or the worker ends an HTTP MCP answer that still streams.
- The fleet audit shows no session ID, target or details of another owner's private session, also to admins. The owner can
  read the audit of such a session.
- The sign-in dialog's buttons answer only the request they were shown with. The canvas source view never shows the text
  of the session selected before. CORS allows the `x-pilotswarm-non-personal` header.

### Durable signals and webhooks never target a Run-as-me session

`raiseSignal`, `createSignalEndpoint` and webhook bindings (`raise_signal`, `enqueue_prompt`, created or retargeted) that
target an owner-bound (Run-as-me) session, or a session whose stored identity cannot be read, are refused with
`403 IDENTITY_SESSION_DENIED`, also for the session's owner and an administrator. Nothing is created, queued or woken.
The portal, the management client, the client and the webhook store refuse it. Webhook routing rejects a delivery
through an endpoint or binding that names such a session before it routes it (receipt `rejected`, error
`IDENTITY_SESSION_DENIED`). Default sessions are unchanged.

### Independent session creation by logical identity name (`identity`)

A new root names its identity with one free-form `identity` logical name, on dedicated named create operations:
`createSessionWithIdentity` (`POST /api/v1/sessions/with-identity`), `createSessionForAgentWithIdentity`
(`/sessions/for-agent/with-identity`) and `createSessionForWorkflowWithIdentity` (`/sessions/for-workflow/with-identity`).
The ordinary create operations carry omission only: `identity` there is refused before any write
(`400 IDENTITY_SELECTOR_INVALID`). The name is literal (`"default"` is the registration named default); omission binds
the configured default. `identityMode` is retired and refused by presence everywhere; `identityId` stays deprecated
where it was accepted. Selectors are read on the raw input (a repeated key is `400 IDENTITY_SELECTOR_CONFLICT`; owner,
credential and bind-context overrides are refused), and children (spawn_agent, spawn_workflow and every other child
path) accept no selector: they inherit. The SDK (`identity` option), the web clients, the portal and MCP `create_session`
(`identity`) send an explicit name only on the named
operation, once, and release the session only when it echoes exactly that name; an older server's refusal or any
unconfirmed outcome is `503 IDENTITY_BIND_CHECK_UNAVAILABLE` with no fallback, retry or delete. New codes:
`IDENTITY_OWNER_MISMATCH` (403) and `IDENTITY_USER_AUTHENTICATION_REQUIRED` (401/403). See
[Choosing the identity of a new session](docs/api/reference.md#choosing-the-identity-of-a-new-session).

### `list_logical_identities`: a read-only logical identity catalog

A new PilotSwarm built-in, `list_logical_identities({})`, returns `{ selectable, current }`: the logical identities the
session's owner may choose for a new session, as `[name, description]` pairs in the order the owner's identity picker
shows them (rows the picker shows disabled are left out), and the session's bound identity as `[name, description]`.
`current` is kept when the owner can no longer choose it, even when `selectable` is empty. Both come from persisted
session state on every call (the tree's owner and the session's binding), the same in sub-agents, Workflow steps and
scheduled turns; the viewer, a triggering user and the executor are never used. Only logical names and public
descriptions are returned. It is identity-free and read-only: no credential, no token request, no write, no identity
change. The owner's picker context is the one the tree's root was created in: migration 0127 stores
`{ surface, personSignedIn }` on the root (`sessions.identity_bind_context`) from the context the create boundary
verified; it never changes, and children, Workflow sessions and steps read their root's. A root without one (one bound
by the upgrade from main) refuses `LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE`; the tool never assumes a surface or a signed-in person.

As Me (any owner-bound identity) is shown only where a person signed in: a portal Entra sign-in, or MCP or the SDK in
Web API mode after `pilotswarm auth login`. It is hidden for direct-store SDK and MCP callers, the worker's
agent-created roots and shared or service bearer tokens. The portal decides from the verified token only
(`personSignedIn`): a delegated token (`scp`, not `idtyp` `app`) from a client that is not restricted, or a local `dev`
persona; an app-only token, a restricted client, a proxy sign-in and any principal without that stamp are no person.
Every picker and `list_logical_identities` use the same context (`discoveryContext(surface, personSignedIn)`), so the
tool lists exactly what the picker of the caller kind that created the root lists. A direct-store
`listBindableIdentities` never offers As Me, and an SDK or MCP caller cannot claim a person: only the portal's stamp
is stored as one.

### Why a session cannot be shared: a typed 403 and a visible reason (row 9b)

A private identity may register `policy.sharingDisabledReason` (plain text, 1-240 characters; otherwise "This session’s
identity policy does not allow sharing."). Session detail, list items, create results and `getSessionAccess` carry a
readonly `sharing` decision from the current policy of the session's stored identity. **Breaking for callers that match
the old refusal:** a shared visibility, a new or widened grant, or a new or renewed public canvas link on such a session
now answers HTTP 403 `{ ok: false, code: "SHARING_DISABLED_BY_IDENTITY_POLICY", error, identityId, identityLabel,
sharing }` (the RPC, SDK client and MCP tools keep these fields) instead of `IDENTITY_SESSION_DENIED`/`FORBIDDEN` with
prose; an unresolved identity answers `IDENTITY_UNAVAILABLE` (409). Only a viewer who may see the session gets it;
everyone else keeps the identical not-found. The owner may now narrow such a session to private, revoke grants and
remove public links through the portal. Session reads, lists, creates and sharing calls are `private, no-store`. The
portal keeps Share visible but disabled with the server's reason inline, and decides from `sharing` only, never from the
identity's mode or label. The reason is display text and is not part of the identity registry fingerprint.

### Run-as-me capability discovery and `use_package` follow the tool's identity row

A Run-as-me session's `search_capabilities` and `list_session_capabilities` no longer return a deployment or package
tool whose identity row does not admit the session's caller (before, a default-only tool such as a deployment's
infrastructure reader was listed, though it was never offered). `use_package` in a Run-as-me session decides each named
tool by the same row and the tool's Run-as-me route: a tool the caller cannot see or cannot run as itself is refused with
`TOOL_CALLER_DENIED` ("Identity 'user' cannot call '<tool>'."), nothing is attached and the selection revision does not
change, in the parent and in a Run-as-me child. Before, any tool was refused with `IDENTITY_USER_AUTH_UNAVAILABLE`,
which read as a sign-in failure. A tool the caller may run (a delegated tool, for example) now attaches as in any
session. MCP server admission and regular sessions are unchanged.

### A session's identity and owner cannot change after creation

**Breaking for Web API callers:** an update of an existing session (any non-GET session operation, through `/api/v1`
or the legacy `/api/rpc`) that carries an identity selector (`identity`, `identityId`, `identityMode`, `identityLabel`,
`logicalIdentity`, `runAs`) is refused as a whole with 409 `IDENTITY_BINDING_IMMUTABLE`
(`{ ok: false, code, error: "The session identity cannot be changed.", fix: "Create a new independent session." }`),
and one that carries an owner key (`owner`, `ownerKind`, `provider`, `subject`) with 400 `IDENTITY_SELECTOR_INVALID`
("The caller cannot set the session owner or credentials."). Both apply at the top level and inside `options`, `patch`
or `input`, by presence: a value equal to the current binding, `null` or `""` is refused too. Before, these keys were
dropped silently. Another principal still gets 404 first. Create operations keep their identity inputs. The
`IDENTITY_BINDING_IMMUTABLE` message is now "The session identity cannot be changed." with that fix on every path.

### A session without the ambient provider never uses the worker's GitHub Copilot token

**Breaking for Run-as-me owners with no stored key:** a session whose identity is owner-bound (Run-as-me, on the
owner-token broker) no longer runs on the worker's default GitHub Copilot token when its owner has no stored key, or an
empty one. Turn start refuses it with `GHCP_KEY_MISSING` (400, not retryable, nothing was run). The image (vision)
check reads model details on the same credential turn start uses: the owner's current key through the session's
lineage (an ownerless child uses its lineage owner), or the provider's own token. A key or identity that cannot be read,
or an unregistered identity, refuses the whole turn (`IDENTITY_LOOKUP_UNAVAILABLE`); it never falls back to the worker's
client or its model-catalog cache, and a model list that answers 401 is not retried on another token. A model of a
non-GitHub provider without declared vision reports no vision for such a session instead of reading the worker's Copilot
catalog. Default and ambient-identity sessions are unchanged.

### One tool identity declaration: `{ runAs, visibleTo? }`

**Breaking:** `declareToolIdentity(binding, { runAs, visibleTo? })` replaces `{ callableFrom, runAs, allowedPairs? }`.
`visibleTo` is the renamed `callableFrom` (the same ids; `[]` still admits nobody). An absent `visibleTo` means every
configured identity, expanded when the declarations are validated. `runAs` is `"inherit"` or a registered id: `"none"`,
`"exact:none"` and `"exact:inherit"` are gone, and the ids `inherit` and `none` are reserved. A listed caller runs as the
declared identity without a pair: `allowedPairs` and the implicit pairs are gone. The retired shape (`callableFrom`,
both fields mixed, `none`, `exact:`, `allowedPairs`) is refused with `IDENTITY_REGISTRY_INVALID` before anything is
installed. A binding without a declaration no longer gets a default-only row from the registry. An admitted call always
names its executor (`runAsIdentityId` is never null). The identity MCP relay no longer has
`IDENTITY_RELAY_CREDENTIAL_FREE`. Identity-free built-ins now run as the default identity.

**Breaking:** every PilotSwarm and Copilot CLI built-in is visible to every configured identity unless
`toolScopeOverrides` replaces its list; `read_agent`, `list_agents` and `write_agent` are ordinary overridable built-ins.
A deployment or package tool without a row is no longer default-only: it is offered to nobody and refused for every
caller (`TOOL_UNDECLARED`), and the worker logs it. A per-session tool (`setSessionConfig`) takes its `tool:<name>` row only for
that session: its exact objects are bound per session and per configuration, rechecked on every offer and call,
invalidated when the session's tools are replaced or removed or the session ends, and never inherited by a child. A tool whose row does not admit a session's caller is not offered to
that session. Workflow script owner-token tool calls are checked on the tool's row before consent. The Copilot CLI shell
and file tools run in Run-as-me sessions when their rows admit it.

**Breaking:** MCP identity is declared per method: `declareMcpToolIdentities({ <server>: { tools: { <exact method>:
{ runAs, visibleTo? } } } })`, the same row as any other tool, keyed by the canonical server id (`pkg:<packageId>/<name>`
for a package server). The server-level `mcp:<server>` row is gone (`declareToolIdentity("mcp:...")` is refused) and so is
the default-only fallback: a method without a row is refused for every caller (`MCP_TOOL_UNDECLARED`) and never offered.
Sessions are offered only the methods their caller's rows admit; a `<server>-<tool>` name two servers could own is
refused as ambiguous. A STDIO server whose methods declare more than one runAs stops the worker
(`MCP_STDIO_RUN_AS_CONFLICT`). The bundled app declares its three DeepWiki methods.

**Breaking:** MCP calls go through the worker. The CLI gets a local dispatch-gate endpoint for each HTTP server and a
launcher shim for each STDIO server, never their URLs, headers or launch definitions. The rows and the loaded catalog's
transport bindings are validated and published together as one MCP policy; rows naming a deployment server that is not
loaded are refused. Every `tools/call` is decided on its current row and checked again right before a credential is
used or anything is forwarded (`MCP_DISPATCH_STALE`); a transport that cannot honor the executor refuses with
`TOOL_RUN_AS_DENIED`; batches, unknown methods and legacy SSE servers are refused or not offered
(`MCP_ROUTE_UNSUPPORTED`). STDIO servers run in one worker-owned host per (server, session) with a scrubbed environment
(only a default-identity host keeps the four `AZURE_*` workload variables), started lazily and reaped with the session.
A native task's MCP servers are built by the worker from the server's canonical id and published binding, within the
servers that dispatched for its session and the task's exact `nativeTaskTools` methods: never a server definition, and
never a copy of the parent's endpoint or launch. A native task reaches an HTTP server only through its own worker gate
endpoint, limited to the task's methods. **Native tasks have no STDIO MCP for now:** a STDIO server in `nativeTaskTools`
is omitted from the task's configuration (temporary containment; native STDIO support is an open requirement).
**Breaking for relay-aware STDIO servers:** each credentialed call carries a grant in `params._meta["pilotswarm/grant"]`,
and every identity relay frame must name it and the method (`grant`, `tool`); the relay sends nothing without the
call's live grant (`IDENTITY_RELAY_GRANT_INVALID`) and adds only the executor's credential.

**Breaking:** a tool row binds to the (origin, exact name) of the tools the worker registered at its last inventory
validation (start, each package refresh). A tool registered later is undeclared until the next validation, and a package
tool needs its own `package:<packageId>/<name>` row: it never takes a deployment row by its name.

### A logical identity does not change model or provider choice

Changing only a session's logical identity (same owner, provider rows, budget and credentials) no longer changes which
models and providers it may use. The `decide` tool is a model call made at the provider's own inference boundary: in a
Run-as-me tree, only the provider's resolution and send leave the tree's credential guard; admission, the ledger claim
and settle stay in it. Its callers are still the deployment's `toolScopeOverrides` (without an entry, only the default
identity). Regeneration no longer forces the deterministic package for a Run-as-me session: every identity uses the
configured distiller, and both distiller paths first admit the distiller model for the session's owner (a provider the
owner may use; a refused candidate is skipped, never swapped; none admitted sends nothing). `read_transcript_page`
reads only the archive the worker assigned to the calling distiller, in the same tree.
`PILOTSWARM_REGEN_DETERMINISTIC_ONLY=1` now stops the in-process distiller too: with it set, no regeneration path sends
a transcript to any model (before, a deployment that also set `PILOTSWARM_REGEN_LLM_DISTILLER=1` still distilled in
process). Each regeneration activity now carries the mode of the request the session orchestration accepted
(`requestedMode`), and only an explicit `"llm"` may use a model: a regeneration requested as deterministic
(`distillMode: "deterministic"`) sends nothing to any model, and so does unmarked input (a session still on an
orchestration handler from before this release, 1.0.82–1.0.90): its spawn is refused (`fallback: "unmarked"`) and its
in-process distill returns the deterministic package. Such a session distills with a model again after its next
continue-as-new onto the current handler.

**Upgrade:** session orchestration 1.0.91. 1.0.89 and 1.0.90 are frozen exactly as their releases deployed them
(`orchestration_1_0_89/`, `orchestration_1_0_90/`), so a session regenerating on one of them when the new workers start
replays unchanged and finishes deterministically; it moves to 1.0.91 at that regeneration's flip or its next turn. No drain step is needed,
except in an environment that ran a PR 457 build before this release: drain or reset it first (its 1.0.89 sessions and
its interim CMS identity migrations are refused; `docs/developer/deploy/aks.md`).

### Workflow steps run under the tree's one identity

`PILOTSWARM_WORKFLOW_STEP_KINDS` (`default=<kind>[,<kind>...]`) is one list of the step kinds every session may run,
the same for every identity, and a Run-as-me tree runs Decision and spawn steps like any other (`PILOTSWARM_USER_SESSION_WORKFLOWS=false`
still turns its Workflows off). A script step runs there as in any other session; the tools it calls act as the owner. A logical identity does not change which Decision models or providers a Workflow can use:
every identity uses the shared Decision catalog, and Start pins the model's provider incarnation on the run; every
delivery, retry and resume calls exactly that incarnation, or refuses with no call (no other model or provider). A spawned child
Workflow inherits its parent's identity, tree and owner: its claim compares the stored run, the live parent and the
spawn's binding under the parent's lock before the child row exists, and checks the stored child row again before it
commits; a deleted, changed or missing parent refuses for good (no child, run or queued work). A Workflow's coordinating root binds its signed-in owner's identity like any root
(`identityId`; the legacy `identityMode` selector is refused on the Workflow route).

### Overlapping MCP server names in the tool identity check

The pre-tool hook named an MCP tool's server by the longest server name that prefixed the tool's name. With servers
whose names overlap (`ado` and `ado-rest`), a tool of `ado` named `rest-list` was checked on `ado-rest`'s
declaration, and a deployment tool named `geneva-report` on server `geneva`'s. The hook now takes only the server
whose `tools` list offers the rest of the name, leaves a name that several servers may offer (`"*"`) to the exact
check of the MCP call, and never matches a tool the session holds a handler for to a server.

### An expired delegated token asks for approval again

A call whose stored delegated token has expired no longer tries one silent renewal and then fails with
`IDENTITY_SIGNIN_EXPIRED`. The worker drops the expired token, and the call continues exactly as in a session that never
had one: it asks the owner for approval, waits up to two minutes, and sends once with the fresh token after Allow. A
denied, cancelled or unanswered request sends nothing, and no other credential is ever used.

### Sharing per session identity

Each registered identity's `policy.sharing` now decides sharing for its sessions, not the stored identity mode. A
`"private"` identity's sessions cannot be shared, and their existing grants and shared visibility no longer give
anyone access; an `"allowed"` identity shares normally. CMS migration 0127 adds `identity_sharing`, which each process
writes from its sealed registry at startup, and makes the database share, canvas-link and visibility guards follow it.
Nothing is revoked: a private identity's stored grants, shared visibility and public canvas links stay, give no
non-owner a read (the access check, the session lists, the agent session list and every public canvas link read follow
the current policy; the portal enforces it even with ownership enforcement off), and apply again if the identity is
allowed later. CMS migration 0127 stores a new session of a private identity's tree as private, whatever visibility its
create names. A stored identity that does not resolve is private.

### Deployment-defined identities

`default` is the only identity PilotSwarm adds itself. `registerUserIdentity()` and `TRANSITIONAL_USER_IDENTITY_ID`
were removed, with the transitional interaction rule they carried (`PILOTSWARM_USER_SESSION_INTERACTION` no longer
decides interaction). A deployment that enables Run-as-me registers its owner-bound identity
(`ownerTokenBrokerProvider()`, `ownerBound: true`, `sharing: "private"`) with `registerIdentity()`, together with its
default and its interaction rule. A literal `user` selector binds only when `user` is registered. At turn start every
session's stored identity id is resolved against the registry, and PilotSwarm rejects removed or mode-incompatible
identity ids (`IDENTITY_LOOKUP_UNAVAILABLE`) before any effect, also for default-mode sessions and Workflow agent steps:
the stored id must still be registered, with the stored mode, and with the provider the tree was pinned to (a provider
change that keeps the mode is refused too; see "A session tree is pinned to its identity's credential provider"). A
child is not created under a session whose identity id is removed or mode-incompatible. A
deployment that registers nothing keeps its configuration fingerprint.

### Cross-tree session and Workflow messaging

Messages between different session trees (send, request, response and Workflow input, including queued messages
released after a resume) now pass a cross-tree step after the owner-bound check: the optional
`registerInteractionPolicy(rule, { ..., canMessage })` predicate decides by `{ senderIdentityId, targetIdentityId }`;
without it only default to default crosses trees (`IDENTITY_CROSS_TREE_REFUSED`). Deployments with only the default
identity are unchanged. Two trees of the same non-default identity, or a transitional `user` tree with
`PILOTSWARM_USER_SESSION_INTERACTION=open`, can no longer message each other unless `canMessage` allows it. Canvas
tools reach a parent or explicit ancestor only when its trusted identity row has the writer's tree root and identity.

### Tool identity declarations replace identity scopes

The inert `identityScope` metadata (`IdentityScope`, `declareToolIdentityScopes`, `toolIdentityScope`,
`AMBIENT_DIRECT_TOOLS`) is replaced by one typed row per tool binding (`builtin:`, `tool:`, `mcp:<server>`):
`declareToolIdentity(binding, { callableFrom, runAs, allowedPairs? })`. Built-ins, now including `decide`,
`get_infrastructure_stats` and `scale_workers`, run as the default identity; the new worker option
`toolScopeOverrides` replaces their caller lists. The worker validates both at startup and refuses to start on a bad
row or override. Dispatch now enforces them before every tool handler, caller first (`TOOL_CALLER_DENIED`), then
run-as (`TOOL_RUN_AS_DENIED`), and passes the trusted `callerIdentityId` and `runAsIdentityId` to the handler.
Copilot CLI built-ins and MCP servers are checked on every call through the pre-tool hooks; an MCP server without a
declaration admits the default identity only, and a session is not offered a server its identity cannot call. The
CLI's background-agent tools (`read_agent`, `list_agents`, `write_agent`) are checked as CLI built-ins too and admit the
default identity only; `toolScopeOverrides` cannot name them.
The identity MCP relay checks every request of a credentialed server on the same `mcp:<server>` declaration before it
asks for a credential: a refused caller (`TOOL_CALLER_DENIED`, also for `callableFrom: []`), a credential-free server
(`runAs: "none"`, `IDENTITY_RELAY_CREDENTIAL_FREE`) and an executor other than the caller (`TOOL_RUN_AS_DENIED`) send
nothing; an admitted request carries the executor's own token.
Identity-free built-ins (no credential, tree-local: capability discovery, waits, agents, workflows, canvas) are
callable from every registered identity and run as none, so a non-default identity can follow the capability discovery
step the base prompt requires.

## 0.8.30 — 2026-12-31

**Upgrade: stop every process of the old version, deploy, then start the new
ones,** as 0.8.29 says for every later deploy with tool sandboxes. If you come from
0.8.29, no CMS migration runs. Session orchestration `1.0.90` and Workflow controller
`1.5.0` are the same as in 0.8.29.

If you come from 0.8.28 or an older release, read the upgrade notes of 0.8.29
too. Its migrations 0115 and 0117 to 0125 then run.

**Rollback:** first take `ownFolders` out of every profile. 0.8.29 refuses such a
profile, and then it offers no profile at all. In 0.8.29, sessions and Workflow runs
continue. A Dedicated sandbox below the top of a clone restarts once, as at the
upgrade. If you go back to 0.8.28 or an older release, follow the rollback note of
0.8.29 too.

### The chat says which call runs, and since when

A group of tool calls no longer says "Done" while one of its calls still runs.
The group and the line above the input now name this call in the agent's words, for
example "Run all tests", or with the name of the tool when there are none. The group
says since when it runs, and the line says for how long. After a Stop, a call that did
not end says "Interrupted".

### "Providers & Budgets" loads when you open it

The portal starts with less code. The first time you open the page, you can see
"Loading providers & budgets…" for a moment.

### Every button of the Workspace toolbar fits on a phone (#650)

Beside a branch, a detached commit or a stopped sandbox, the toolbar was wider than
the phone, and **Refresh** was cut off. Now the labels get shorter, and the buttons
stay. Beside a branch or "Compute stopped", a phone does not show the path of the
folder, except a Windows path. The button above the toolbar has the folder's name.

### Files that are only in the sandbox

A provider can keep files on the disk of its sandbox. With the new optional `files`, it
lets PilotSwarm read them there. It names them in two ways:

- **Folders of the sandbox itself, such as `/work`:** the profile lists them in `ownFolders`.
  An older PilotSwarm refuses such a profile.
- **The clone of a session, at its usual path:** the provider names the workspace root in
  `files.workspaceRoots`. An older PilotSwarm ignores this, and uses the clone on its own
  host.

Without `files`, nothing changes. Before, all these parts used the clone on the host of
PilotSwarm, without the work of the agent, or found no file:

| Part | Now, for files that are only in the sandbox |
|---|---|
| Workspace tab | Only the owner sees files, read-only, and with `files.git` also changes and history. A look never starts a sandbox and keeps none awake. When it sleeps, the tab has a button to wake it. When the session is over, the tab says so |
| Canvas apps | They list and read files of the clone and run their commands there, as far as the manifest allows. Such a command can change files. The file calls of an app cannot, and they cannot download a whole folder |
| `write_artifact` with `fromFile` | Reads the file there, up to 20 MB, and wakes a sandbox that sleeps |
| `read_artifact` with `toFile` | Writes the file there, up to 2 MB. This needs a Linux sandbox and a shell tool of the agent |
| `load_skill` and `load_agent` with a path | Read the file of the clone there, and again at the start of each later turn |
| The repository's skills, agents and instructions | Are read there at the start of each turn, if the workspace provider allows them |
| `set_session_workspace` | Finds a folder that the agent made in the clone, also before a commit |

At the start of a turn, a sandbox that sleeps wakes for skills, agents and instructions.
The turn waits at most 60 seconds for all of them together. Without an answer, it goes
on without them and says why. In the first turn after a move into another clone, the
repository's own files still come from the clone on the host of PilotSwarm.
`restartToolsSandbox` takes `onlyIfStopped: true` to wake a sandbox without a restart.

### A move to another folder of the same clone restarts the sandbox

After such a move, the shell stayed in the old folder until the next restart, although
the agent was told that the sandbox restarts. Now a Dedicated sandbox restarts, as the
tool says, and starts in the new folder. A sandbox that runs below the top of a clone
during the upgrade restarts once, at its next command. If a command still runs in it
then, nothing ends: new commands are refused until that one is done.

## 0.8.29 — 2026-12-30

**Upgrade: stop every process of the old version, deploy, then start the new
ones. Do not roll.** Stop every worker and every portal, management and MCP
process before the first new worker starts. Routing tags do not keep old workers
away from sandbox turns and Cleanup run steps. Every later deploy that covers
ToolsSandbox or the Cleanup run is stop-all too.

New sessions start at session orchestration `1.0.90`, and new Workflows at
Workflow controller `1.5.0`. Session versions `1.0.82`–`1.0.89` and controller
versions `1.0.0`–`1.4.0` stay registered. These CMS migrations run when the first
new worker starts. The numbers 0114 and 0116 are not used:

| Migrations | What they add |
|---|---|
| 0115, 0117 | Sandbox tables, session bindings and their triggers |
| 0118 and 0120 | Bookkeeping for Workflow runs without a step limit |
| 0119, 0121 and 0122 | The Cleanup run's marker, control record and delete guard |
| 0123 | The feature flag `sessions.tools_sandbox`, off, and a function that reads a flag for one person |
| 0124 | The entry in the Cleanup queue that tells a provider that a sandbox is released |
| 0125 | A small private storage for each sandbox provider |

If you come from 0.8.27 or an older release, read the upgrade notes of 0.8.28
too. Its migrations 0112 and 0113 then run first.

On a large database, 0115 rewrites every `sessions` row once; run
`VACUUM (ANALYZE)` on `sessions` and `session_sandbox_bindings` afterwards. Every
worker that runs Workflow steps must register the same sandbox providers and
workspace-release support. Each provider must reach the same sandboxes from every
worker, and the portal and management server register the same providers. In every
deployment, the sandbox and artifact tool names are now reserved, so a package
that declares one is refused at load. ToolsSandbox needs Linux workers and portal
hosts. On other hosts, only ordinary Worker sessions keep the earlier realpath
checks for workspace file calls; an otherwise valid file call of a sandboxed
session fails with `WORKSPACE_UNSUPPORTED`.

**Rollback:** set every managed profile to `available: false`, drain every
managed session and let the Workflow runs end first. Do not cancel the Cleanup
run: a cancel also holds it after the return. Keep migrations 0115 to 0125 in
place. An older release does not have session orchestration `1.0.90` and Workflow
controller `1.5.0`. So sessions and Workflow runs at these versions get no answer
there, also without a sandbox. After about 5 minutes, the older worker marks each
such Workflow run as failed, for good, also one that only waits. It does the same
to each such session that something woke. Older sessions and runs move to the new
versions soon after the upgrade, so this can hit them too. We measured this with
0.8.27 and 0.8.28. Both start on the migrated database. The operator guide,
`docs/sandboxes/operator-guide.md`, gives the steps for the upgrade and for
going back, and says what to prepare before.

### Tools can run in a sandbox

A session's tools can now run in an isolated tool environment, while its
conversation and model calls stay on the worker. Each session picks its mode
when it is created: Worker, the default, runs tools on the worker as before.
A Dedicated sandbox serves one session, and a Shared sandbox serves several
sessions of one owner. Both work on the same live workspace files that the
portal shows. When a profile sets an idle timeout, an idle sandbox stops its
compute, and the next tool call starts it again. In the portal, **Manage session**
restarts the sandbox of a session. PilotSwarm ships the provider
interface; a deployment registers its own provider.

The product spec, `docs/sandboxes/product-spec.md`, shows what a person gets, and
where sandboxes can run: one machine, AKS, AKS with Kata, and AKS with Windows.
Authors of a provider start with
`docs/sandboxes/provider-guide.md`.

In the portal, the create-session dialog has a tab **Sandbox**. The default is
selected already, and the first tab shows which sandbox the session gets.

A sandbox can bring its own agent tools. The provider returns their definitions
in the new optional field `agentTools`. The model then reads the text and the
input fields of the sandbox, and only an agent that lists a tool gets it. The
agent's prompt names the tools and MCP servers that the sandbox does not have. A
wrong definition affects one tool and never stops a session. Providers can check
their definitions with `checkToolsSandboxToolOffer`.

A provider can write two short texts for people for each profile: when to choose it
(`whenToChoose`), and what to expect (`whatToExpect`). A changed text needs no new revision.

Tool sandboxes are off for each person until that person, or an administrator,
turns on **Tool sandboxes** in Settings → Feature flags. While the flag is off, the
portal shows no sandbox choice, a new session uses the Worker even when the
deployment has a sandbox as default, and a request for a sandbox is refused with
`403 FEATURE_DISABLED`. Sandboxes that exist keep working. The flag shows only when the
deployment has a sandbox provider.

Each sandbox provider has one folder in a person's home: `.sandbox/<provider>`, for
example `.sandbox/aks`. A sandbox reads the whole home, but in the home it writes only in
this folder. It loads the skills and agents of the home, and also those in this folder. So
an agent can write a skill that later sandboxes of the same provider use. A session on the
Worker loads nothing below `.sandbox`, and the portal runs no Git there. In the Workspace
tab, a person can change the files of the whole home, also from a session with a sandbox. A
move out of `.sandbox` makes a new copy, which the sandbox cannot change any more.

For this, a workspace provider gets the name of the sandbox provider (`providerId`) and
returns the folder as `writableSubfolder` of the read-only home. The example provider does
so. A sandbox provider must mount this or refuse it. A workspace provider can mark other
folders that a sandbox can write with `sandboxWritable`. Stop the running sandboxes before
you change to such a provider.

When the folders of a session with its own sandbox change, PilotSwarm restarts
the sandbox with the new folders at the next command. So an agent can make a
clone and move into it. Running programs and `/tmp` end, and a running background
command holds the change back with `WORKSPACE_BUSY`. A Shared sandbox keeps its
folders, and a change there is refused with `WORKSPACE_FORBIDDEN`. A folder with
`required: false` that is away holds no turn back. The agent and the portal say which
one is missing, and the next start of the sandbox has it again.

A workspace provider can show more folders in the Workspace tab of a session with a
sandbox (`foldersToShow`), read-only. Use it when a sandbox keeps its repositories on its
own disk, and the provider has a copy of the saved work. The sandbox does not get these
folders. Git in them runs on the portal host, also while the sandbox is stopped.

A tool call in a sandbox may run without output for more than 5 minutes. The
turn waits for it, as it waits for a quiet shell on the Worker, up to the time
limit of the whole turn (20 minutes by default). No notification comes when a
background command in a sandbox ends, and the agent's instructions now say so
and how to wait for one.

The script steps of a Workflow run in the sandbox of its session, up to 16 at once.
If the sandbox cannot run scripts, the start of such a Workflow is refused with
`WORKFLOW_SCRIPTS_NOT_IN_SANDBOX`. A paused Workflow goes on only when its sandbox is
sure to run its scripts. The next step begins only when the commands of the last one
have ended.

The idle stop leaves a sandbox alone while a turn of one of its sessions runs, for at
most one hour after the last activity in the sandbox. So a model that thinks for longer
than the idle time finds its programs again. After a restart, the notice to the agent no
longer says that all files outside the mounted folders are gone: a sandbox with a disk of
its own can keep them (#647).

If a worker restarts during a turn, the turn goes on by itself. The agent first gets
a list of the sandbox calls that already ran. PilotSwarm sends each command once. A
message that arrives while the agent waits for a command moves the command to the
background, if the provider supports this. **Stop**, the time limit of a turn and the
end of a session also end the commands in the sandbox. The owner or an administrator
can stop a sandbox at any time, also while a command runs.

A sandbox provider can keep something of its own for a sandbox, for example a disk.
PilotSwarm tells it when the sandbox is released: when it is deleted, or when its session
can never run a turn again. A stop or a restart does not count. A provider needs no
timer in the Workers: the Cleanup run also calls its optional `sweep` about once a
minute, to look for compute that it lost. A workspace provider with `releaseSandbox` now
hears of the end of a Dedicated sandbox too, with `lifetime: "dedicated"`.

A session with a sandbox offers the same edit and search tools as a Worker
session with the same model. Many GPT models so get `apply_patch` and `rg`; a
profile that lists its tools should list both families. `load_skill` copies all
files of a skill into the sandbox, where the agent can run them; a skill must
never hold a secret.

A sandbox can replace or delete a file while the portal reads it from network
storage. The Workspace pane then shows the new file, or says that it is gone.
If the file keeps changing, the answer is to try again. Before, the read could
end in a server error.

In the example repository service (`packages/sdk/examples/repo-workspaces`),
named sandbox checkouts need a Linux host, a case-sensitive root and the
service credential. Creating or attaching one on unsupported storage fails
with `WORKSPACE_UNSUPPORTED`. Workers attach a named checkout at its root only
(`sandboxes/<id>/<repo>`); subfolders and link paths fail with
`WORKSPACE_PATH_INVALID`. Releasing a retained checkout deletes it only when
the service proves two things. All of its work is published, through the
mirror or a configured sandbox remote. No untracked or hidden files remain
beyond the configured transient files. Otherwise the checkout is kept as
preserved work (see `docs/sandboxes/operator-guide.md`).

### A Sandbox Manager keeps sandbox cleanup running

One locked system Workflow, the Cleanup run, stops idle sandboxes and releases
the sandboxes of sessions that have ended or were deleted. It runs one pass, waits 2 seconds if the
pass found work or 10 seconds if not, and makes no model calls. A new system
agent, the Sandbox Manager, owns the run and reports trouble. Workers create it only
when a managed sandbox provider is registered. Each worker checks every 30 seconds
that the run works, and starts or repairs it. If management agents are
off, cleanup stays off and the worker logs an error at startup. Portal
administrators can pause, resume, stop or cancel the run, and nobody can edit,
copy or rerun it. After a stop or cancel, no new run starts until an administrator
restarts the manager.

### Windows sandboxes and owner-bound plain roots

A sandbox provider can now serve a Windows sandbox from a Linux worker and
portal by declaring `sandboxOs: "windows"` and supplying tool descriptors for
the PowerShell 7 family (`powershell`, `read_powershell`, `stop_powershell` and
`list_powershell`) in its executor capabilities. Windows sandbox sessions run
PowerShell 7 and the file and search tools on live workspace folders, support
background jobs and turn cancellation, and carry a short Windows prompt note covering paths, exit codes and line
endings. Worker-side `write_artifact`, `read_artifact`, `load_skill` and
`load_agent` translate `C:\` and `C:/` paths inside declared workspace roots
back to Worker paths. Linux sessions keep byte-identical routing, tool
exclusions, prompt hints and digests.

On a Windows sandbox, `bash` family tools, `write_powershell`, PowerShell calls
outside an active Windows sandbox binding, PowerShell tools in native
sub-agents, and conflicting, unclassified, duplicate or oversized tool
descriptors are refused. A change of `sandboxOs` needs a new session. Changed
tools need a new revision of the profile, as on Linux. Worker-side path
translation refuses other drives, UNC and device paths, drive-relative and
root-relative paths, traversal (`..`), 8.3 short names, Windows reserved names,
trailing dots or spaces, overlapping or case-colliding mounts, symlinks, and
ambiguous or mismatched file case on disk.

In the example repository workspace provider and service
(`packages/sdk/examples/repo-workspaces`), `PS_PLAIN_ROOT_OWNERS` binds a plain
root to one exact relative folder per authenticated non-system owner across
Worker attach, sandbox description, portal projection, and reference minting
and resolution. Owner-bound roots require a root-owned, non-writable
`.pilotswarm-owner-bound` regular file alongside `.pilotswarm-export`; a
conforming marker without a map, or a map without a conforming marker, refuses
all access on that root while unbound roots continue to work. The parent
folder, sibling folders, symlinks, unmapped users and system sessions are
refused, and bounded async marker and folder checks keep a hung export from
stalling other roots.

A new session with a Windows sandbox starts in its owner's Windows folder:
before any message, without compute and without a model changing folders. The
Workspace pane and the first command use the same saved folder, and the pane
shows and copies its Windows path. A workspace provider receives the sandbox
profile and its operating system in `defaultFolders` (`ctx.target`). In the
example provider, `PS_WINDOWS_ROOT` names the owner-bound root for these
sessions. An owner without a mapping is refused, and refusals on owner-bound
roots name no folder and no owner. The person learns this before choosing: the
create-session dialog, the Sandboxes pane, the CLI, MCP and the agent tool show a
Windows profile as unavailable for that person, with the provider's text as the
reason (`unavailableReason`). While it is selected, **Create Session** is off.

### Workflows can run without a step limit

A Workflow can now set `limits: { maxNodeExecutions: unlimited }`, and its run
then has no step limit. Such a Workflow may use only `script`, `wait`,
`decision`, `messaging` (send and receive) and `terminal` states; other states
fail to compile. A live run keeps its newest 500 step records, each state's
latest output and 24 hours of received messages. It deletes older step records
and their events as it runs. After that, a step re-run (`rerun_from` or
`rerun_plan`) is refused with `RERUN_HISTORY_PRUNED` (Run again still works),
and the portal shows "Older visits pruned". The default
limit stays 1,000 steps, and a finite limit stays at most 10,000.

### A schedule goes on after a turn that failed for good

When one wake-up of a `cron` or `cron_at` schedule failed three times, or with a
sign-in error, the session armed no next wake-up. The schedule stood still until
somebody wrote a message. Now the next wake-up comes at its normal time, in every
session. A failed wake-up counts for `max_fires`. The session shows the error
until a turn works. A sub-agent tells its parent of such an outage once. Fixes
#614.

### A turn that fails keeps the schedule changes it made

An agent could set or cancel its `cron` or `cron_at` schedule, and then its model
failed in the same turn. The change was lost, although the tool had confirmed it.
Now it holds, as an accepted folder change already did. A wake-up of the old
schedule that still waited in the queue no longer runs under the new one.

### The first message of a system agent is tried again until it works

A system agent sets its timer in its first turn. If that turn failed three
times, for example because the model was not reachable yet, the agent stayed
silent until an administrator restarted it. Now the first message of every
system agent is tried again without an end: after 15 and 30 seconds, 1, 2 and
4 minutes, then every 5 minutes. The session shows the error and the time of
the next attempt. The first message of all other sessions keeps its three
attempts.

The same is true when somebody stops this first turn. Before, the agent then had
no timer for good. Now its first message comes again 5 minutes after the Stop.
The Stop of any other turn stays final.

### The old program of a restarted system agent no longer ends the new one

An administrator can restart a system agent. If that happened at the moment
when a turn of the agent began, or twice before a worker had started the new
agent, the new one could end as failed. Then it stayed so until the next
restart. Now a command for the old program does not reach the new one, and the
restart waits up to 2 seconds for the end of the old program.

### A message to a session that has ended is refused

A completed session that is no sub-agent accepted one more message: the portal
showed it as running, and nobody ever answered. The SDK, the Web API and the MCP
server now refuse such a message at once, with the text "is a terminal
orchestration and cannot accept new messages".

### The time limit of a turn counts from its start

The time limit of a turn now counts from the start of the turn, in every session.
Before, it counted from the start of the model run.

### The Resource Manager no longer deletes chat history (#644)

The Resource Manager had a tool, `purge_old_events`, that deleted session events of all
sessions, by default those older than 24 hours. These events are the chat history, so
open sessions lost the start of their chat. The agent's instructions told it to run this
tool by itself. The tool is gone, and no other tool of the agent deletes only the events
of a session. Events that an older release deleted do not come back.

The agent also has no automatic cleanup any more: it reports, and a person decides.
Its instructions now ask for a dry run and a yes before `purge_orphaned_blobs` deletes
files, and for a yes before `force_terminate_session` deletes a stuck session.

### Orphan cleanup keeps artifacts of live sessions (#627, #633)

`purge_orphaned_blobs` could take an artifact with a name such as `backup.tar.gz` for
the saved state of a session that no longer exists, and delete it. Now the cleanup and
`get_storage_stats` sort file names by the same rule: a file below `artifacts/` belongs
to its session, and a file in an unknown folder is left alone. A pinned artifact is no
reason for a cleanup.

### Returning phone and Safari users sign in without a tap (#622, #636)

A person who comes back to the portal on a phone or in Safari often had to tap
**Sign in**, although Microsoft Entra still knew them. Now the portal remembers the user
name. When the page loads and cannot renew the sign-in quietly, it goes to Entra by
itself. Entra can still ask for a password or a code. The page does this once and never
in a loop: if the person comes back without a sign-in, the sign-in page stays. After
**Sign out**, the page waits for a tap. A person whose sign-in has already expired at the
time of the upgrade taps **Sign in** one more time. **Sign out** on these browsers also
removes the other accounts that the portal had kept there. Other desktop browsers do not
go to Entra by themselves.

One change is for every browser. When a renewal fails because of the network, and Entra
then asks for a new sign-in, the portal tries the renewal once more before it shows the
sign-in page.

### "Put them back" waits for the new status (#647)

After a click on **Put them back** in the Workspace tab, the button could stay active
with the old status for some seconds. A second click then put back the next older saved
changes too. Now the buttons for a checkout, the return to a branch and the saved changes
wait for a status from after the action.

A read-only folder in the Workspace tab no longer offers an upload. A file that is
dropped on a folder inside it does nothing.

### Native Duroxide counters in worker telemetry (#626)

Set `PILOTSWARM_OTEL_DUROXIDE_METRICS=true` on the worker to export the native
counters of the Duroxide runtime with the worker's OTLP metrics. The default is off, and
it needs the metrics export of the worker. `docs/developer/deploy/observability.md`
lists the counters and says what they count.

### `npm ci` needs only the public registry (#647)

181 packages in `package-lock.json` pointed to a mirror, so a machine that reaches only
`registry.npmjs.org` could not install. Now all 642 downloads name the public registry.
Versions and checksums are the same.

### A Back button in the create-session dialog

To change the model or another earlier choice, a person had to cancel the dialog
and start again. Now each step after the first has **Back**. It opens the step
before, and every choice stays. The button that opens the next step now says
**Next**; before, it said "Create Session". **Switch model** has both too.

### Portal appearance: Graphite and Clay

Choose Graphite (dark) or Clay (light) under Others.
Both use Geist Mono by default and show the composer mode when active.
You can also select Geist Mono in Appearance on desktop and phone.
Workspace Dark remains the default and replaces the retired SpongeBob
theme in saved profiles. Other saved theme and font choices still apply.

## 0.8.28 — 2026-12-27

**Upgrade: stop every worker, deploy, then start them. Do not roll the
workers.** Stop every worker before any part of 0.8.28 starts: new sessions
start at session orchestration 1.0.89, and a worker of 0.8.27 does not have it.
Start the new workers, then upgrade the portal, the MCP server and other SDK
clients. Version 1.0.88 is frozen in `orchestration_1_0_88/`. Versions
1.0.82–1.0.88 stay registered for replay and upgrade at continue-as-new. New
Workflows start at Workflow controller 1.4.0. Version 1.3.0 is frozen in
`workflow/controller_1_3_0/`, and versions 1.0.0–1.3.0 stay registered for
replay. CMS migrations 0112 and 0113 run when the first process of 0.8.28
starts. Migration 0112 adds the tables, indexes and procedures for durable
signals and webhooks. Migration 0113 adds columns to `workflow_runs` and
`workflow_node_executions`. Neither changes an existing column or procedure;
keep both in place on rollback. Webhooks stay off until
`PILOTSWARM_WEBHOOKS_ENABLED=true` is set.

**Rollback:** a session at 1.0.89 and a Workflow at controller 1.4.0 do not run
on 0.8.27. That includes sessions and Workflows that started on 0.8.27 and
moved up at continue-as-new; a Workflow's stored admission version alone does
not identify them. Before you restore workers of 0.8.27, finish or stop these
sessions and Workflows, and turn webhooks off if they were on.

### Durable signals, explicit races and authenticated webhooks (#25, #535)

A session can wait for a named, typed event from outside without polling and
without model turns. The agent tool `wait_for_signal` takes the oldest matching
signal, or parks the session until one arrives or a timeout passes.
`wait_for_any` is a race with one winner, in this order: Stop or cancel, user
input, a matching signal, the timeout. Raise a signal with
`session.raiseSignal` or `mgmt.raiseSignal`, with
`POST /api/v1/sessions/:sessionId/signals/:name`, or with the MCP tool
`raise_signal`. A session buffers at most 32 signals and drops the oldest
beyond that. It ignores a `signalId` that is still buffered or among the last
128 accepted. Signals need session orchestration `1.0.89`: a session that
started on 0.8.27 answers `409 SIGNALS_UNSUPPORTED` until it moves to `1.0.89`
at continue-as-new. A Workflow session does not accept signals
(`INVALID_SIGNAL`).

Webhooks are public ingress under `/hooks/...`, off by default. Set
`PILOTSWARM_WEBHOOKS_ENABLED=true` on the portal and the workers, and set
`PILOTSWARM_WEBHOOK_PUBLIC_ORIGIN` to the public HTTPS origin. Behind a reverse
proxy, also set `PILOTSWARM_WEBHOOK_TRUSTED_PROXIES`. The agent tool
`create_signal_webhook` then mints a revocable URL for one signal name in its
session (`POST /hooks/s/:token`). Connectors take
`POST /hooks/c/:connectorId`: GitHub deliveries are checked with
`X-Hub-Signature-256`, Azure DevOps deliveries with HTTP Basic credentials.
Each binding that matches a delivery runs its one fixed action: create a
session from an approved template, raise a signal, or enqueue a prompt.
Secrets come from `PILOTSWARM_WEBHOOK_SECRET_<REF>` and are never stored in the
database. Adds additive CMS migration `0112`. See
`docs/developer/building/durable-signals.md` and
`docs/developer/building/webhooks.md`.

### Creating a session needs one database connection

`createSession` held one database connection and could wait for a second one from
the same pool. Creations without a creation config that started together, right
after the start of a process, could block each other. After 10 seconds they
failed with "timeout exceeded when trying to connect". Now `createSession` needs
one connection only. Sessions from the portal, sub-agents and Workflow steps have
a creation config and were not affected.

### Single-child lookups and bounded child reads (#533)

Single-child in-turn tools (`delete_agent`, `cancel_agent`, `complete_agent`,
`stop_agent_turn`, `message_agent`, `regenerate_agent`) now resolve their target
with a direct `getSession` lookup instead of scanning every catalog session and
sibling. Direct children of one parent are queried through
`PgSessionCatalog.listChildSessions`, explicit `wait_for_agents` IDs resolve in
one load, concurrent per-child lookups and enrichment are capped at 8 (with the
shared parent-list query coalesced separately), and parallel tool calls share
in-flight child loads.

### Portal keeps a sent prompt on screen until the transcript shows it (#590)

A sent prompt stays in the pending strip until the transcript shows it or the
user cancels it, including across stalled live streams, older history loads,
reconnects, and same-tab page reloads (saved in tab `sessionStorage` and
restored for prompts under 24 hours old; expired entries for a session are
removed lazily when that session is next listed, or when the tab closes). Five
known defects remain in `docs/botdocs/issue-590/implementation-report.md`.

### Portal keeps the workspace open while renewing Entra sign-in (#606)

Protected portal requests, downloads, admission checks, and WebSocket connects
share one quiet Entra token renewal per tab, retry once on HTTP 401 or WebSocket
4401 after forced renewal, and keep the open workspace and unsent draft in place
while showing a **Sign in again** bar when interactive sign-in is needed. Known
gap: a prompt sent while interactive sign-in is needed or while quiet renewal
fails is still lost (as on `main`), and `packages/sdk/api/index.d.ts` does not
yet list the new optional callback arguments.

### Workflows pause on incompatible tool changes and support audited readmission (#580)

Compatible tool schema edits no longer fail running Workflows. An incompatible
tool call pauses the run before the step can take a failure route, notifies the
coordinator (`tools_changed`), and lets the coordinator or owner review the
change and `readmit` the interrupted step without losing completed work. Adds
additive CMS migration `0113` and Workflow controller `1.4.0` (`1.3.0` stays
frozen). Upgrade all workers before changing a tool incompatibly or readmitting
a Workflow; re-running a Workflow after a readmission is currently refused.

### A session that was told to end always ends (#594)

Once an end command (`done`, `cancel`, or `delete`) is read, a session with busy
sub-agents blocks new turns, sends a not-delivered notice for messages it reads
and drops, and limits waiting on busy children to 60 seconds before ending in
the requested terminal state instead of stalling or being marked failed. An
active turn can delay reading the end command, and a child command started near
the 60-second wait limit may finish slightly after it. Session orchestration
`1.0.89` is updated in place (no release tag holds `1.0.89`). Known limits:
messages queued before the end command, messages right behind the last sub-agent
report, and messages still waiting when the 60-second child wait ends are not
reported as not delivered.

### Local test suite reliability and durable-signal test fixes (#595, #597)

Updates 13 local tests across five files to match durable signals expectations
(PR #596 by `@andrewkcchung`) and removes common causes of random local test
failures (#597): affected non-model tests now use a scripted model, live-model
files listed in `packages/sdk/test/real-model-files.json` run two at a time
behind a shared rate-limit gateway that flags refusals as
`MODEL REQUEST REFUSED`, and `PS_TEST_SECOND_MODEL` configures the second model
when no provider serves Claude.

### `read_agent_events` keeps a long tool record's fields and pages without gaps (#592)

`read_agent_events` cut a tool record above 4,096 characters as text, and the
cut could hide the tool name, the call ID and the success value. A shortened
tool start or completion now carries `toolCall` with the stored fields of the
record, among them the tool name, the call ID and, for a completion, the
success value. `toolCall` leaves out `result`, and `toolCall.omittedFields`
names each other field above 2,048 characters. A page above 65,536 characters
dropped its newest events, which `prevCursor` could never reach. It now keeps
the newest events that fit, and after such a cut `prevCursor` is the oldest
event returned.

### Only `set_session_model` can report a refused model switch (#605)

After a turn, a session looked for the words of a refused model switch in the
result of every tool. A session that only read a file with these words got an
extra turn with a wrong notice. On session orchestration 1.0.89, only the
results of `set_session_model` are read.

### Copilot integration id on a github provider type

A `github` provider type may set `copilotIntegrationId`. Sessions of that type
run on the type's own pooled Copilot runtime process, started with
`GITHUB_COPILOT_INTEGRATION_ID` set to that value, so they can reach a model
that Copilot offers only to that client. This covers session create and resume,
the image-support model lookup and the opt-in LLM distiller. Sessions of every
other type keep the runtime's default id. The catalog load refuses the field
on a non-`github` type and refuses a malformed value. See
`docs/developer/reference/configuration.md`.

### Portal interactions while the page still loads

On a phone, a tap on the Canvas or Workflow button is no longer lost while the
page still loads, and a pane opened then stays open. On desktop, a column
opened or closed before the first session becomes active stays as set when that
session loads without overwriting untouched stored columns or pane widths when
the profile arrives; pressing Back right after clicking another session (by
shortcut or toolbar button) records the pending click first so Back steps back
one session instead of two (deferring the redraw during that flush so clicking
a radio button label still selects the radio button); focus handoff after a
package action completes on the committed DOM removal rather than a frame
timer; and a Workflow header for a run from another day shrinks inside a narrow
pane without overflowing.

### Safari 27.3 mobile composer viewport pan and layout height

Removed `interactive-widget=resizes-content` from the portal viewport meta tag
to avoid Safari 27.3 layout-shrink and offset-caret regressions (WebKit Bug
332686), returning to standard `resizes-visual` behavior on mobile browsers.
`reconcileVisualViewport` and `readBrowserViewportSample` now use
`Math.max(window.innerHeight, document.documentElement.clientHeight)` as the
layout height so `--ps-app-top` tracks the full keyboard pan when
`window.innerHeight` dips below `documentElement.clientHeight` on iOS Safari.

## 0.8.27 — 2026-12-20

**Upgrade:** Session orchestration stays `1.0.88` (`1.0.82`–`1.0.87` remain
registered for replay) and the Workflow controller stays `1.3.0`, so workers
and the portal can roll normally without stopping workers first. CMS migration
`0111` (`cms_provider_delete_moving_sessions`) runs when the first new worker
starts, keeps the earlier `cms_provider_delete` signature callable, and makes
no table or data changes; keep it in place on rollback. Pending Workflow
revision tests admitted on `0.8.26` replay without renumbering; once a `0.8.27`
worker admits a new revision test (`#536` version-2 fixture envelope), `0.8.26`
workers refuse `workflow_definition` `test` reads of that retained test with
`WORKFLOW_STORE_CORRUPT` (live Workflow runs and `read_workflow` are
unaffected; fix forward after admitting version-2 tests).

### Canvas apps can read shared artifacts and reload live

Canvas pages can now read their own session's text artifacts through the
`canvas-artifact` bridge (`read`, `watch`) and reload automatically when an
artifact changes (`#560`, `#562`). Viewers with `session:read` access see
shared documents instead of hitting owner-only `canvas-ws` `403` refusals.
Artifact writes, copies, and deletions publish `{ [filename]: sha256 | null }`
on the unlogged `"artifacts"` live topic; `copyArtifact` supports optional
`expectedSha256` verification before upload (`409 SHA_MISMATCH`); and
`write_artifact` / `read_artifact` accept paths inside the calling session's
own folders, including extra folders attached earlier in the same turn.

### Script test fixtures can scope by state and call number

Workflow `tool.call` test fixtures now accept optional `state` and `call`
selectors (`#536`). Matching preserves `arguments` and `visit` precedence, then
prefers `state`, `call`, and list order, with call counters local to each
script visit and branch. New test admissions store a version-2 fixture
envelope, reject oversized arguments before consuming a call number, and
preserve the 64-level JSON depth budget and legacy replay behavior.

### Readable native `<select>` menus across dark themes

Portal `<select>` `<option>` elements now declare explicit theme background and
foreground colors instead of inheriting light text over the browser's default
white popup list, restoring WCAG AA contrast across all 20 dark themes while
leaving light themes unchanged (`#563`, `#564`).

### Deleting a provider moves its sessions to their default model

Deleting a provider used to leave every session that named it waiting on a
name that no longer existed. Now the delete moves each live session among
them, in the same transaction, to its first usable default:

| Session | Candidates, in order |
|---|---|
| Ordinary session | The owner's personal default, then the cluster default |
| System session | Its agent's override, the system-session default, then the cluster default |

A session that has ended (completed, failed, error or cancelled) keeps its
model and its transcript, as the waiting count already leaves it out.
A default is usable when its model names the provider stored beside it, that
provider exists, the session may run it, and the worker's model catalog lists
the model. Its reasoning effort and context tier go with it. Each moved
session shows "provider X deleted" next to the model change in its
transcript. Sessions paused on the provider's limit or hold wake and run on
the new model. A session with no usable default waits on the name as before.
The management API, MCP and agent tool answer `movedSessions` next to
`waitingSessions`. The portal confirmation says that sessions move, and the
status line reports the counts.

The delete acts on the provider instance it authorized. If that instance is
deleted and its name reused while the delete waits, the delete changes
nothing. It waits only for the provider's row and takes every other lock
without waiting, retrying the whole attempt when one is busy. So it cannot
deadlock with a session create, an admission or a limit change. After about
8.5 seconds of retries it answers `PROVIDER_CONFLICT`, names what stayed
busy, and changes nothing.

CMS migration 0111 adds `cms_provider_delete_moving_sessions` and
`ProviderStore.deleteProviderMovingSessions`, which take the model catalog
(`runnableModelsByType`). `cms_provider_delete` and
`ProviderStore.deleteProvider` keep their signatures and do the same work
without the catalog check. There is no orchestration version: a moved
session's next turn adopts the catalog model, and a later model switch
keeps the moved session's effort and tier. A child that a moved session
spawns without a model inherits the model it moved to, unless the parent
is a system session on a provider that only system sessions may use: then
the child takes its own default. The orchestration's spawn path follows the
same rule. Sessions that an earlier delete left waiting stay as they are:
switch them, or create a provider with the old name.

### Sub-agents can call their MCP servers again

PilotSwarm 0.8.12 introduced a permission check that rejected authorized MCP
calls from spawned agents and Workflow agent steps. It compared the runtime's
`<server>-<method>` with the bare method in a grant or a declared server's
tool list. Both Copilot runtimes 1.0.83 and 1.0.112 use this prefix.
Top-level sessions that attach a server with `use_package` were not affected.

PilotSwarm now reads the method from a matching prompt request or removes
one `<server>-` prefix. It uses that method to check grants, declared tools,
tool ceilings and restrictions on changing Workflow definitions. No settings,
events, public signatures or orchestration versions change.

### Mobile composer caret and visual-viewport layout on phones

On mobile Safari, keyboard pans and Dynamic Island viewport drift could leave a
blinking cursor below the composer and a black gap above the keyboard (#567).
`useVisualViewportHeight` now clamps negative pan offsets, reconciles layout
shrink under `interactive-widget=resizes-content`, and stretches to
`innerHeight` when the keyboard is closed. `body.ps-kb-takeover` runs before
paint, folds `.portal-mobile-status`, and resyncs the focused composer caret.

### Skill folder paths in `load_skill` and preloaded skills

When a skill folder ships supporting files alongside `SKILL.md` (and optional
`tools.json`), `load_skill` by name and preloaded `skills:` prompt blocks now
append `(Skill folder: <dir>. ...)` (#569). Capability `cap1.` skill loads
return the same path in `dir` with a `notice` field. Metadata-only skill
folders and sessions without worker disk-read tools omit the folder path.

### Sessions inside a Workflow can run their own Workflows

Agent step sessions and their sub-agents now receive built-in
`workflow_definition` and `update_workflow` for their own definitions and child
Workflows (#570).
`type: agent` steps can also invoke packaged agents declaring `workflows:`
(`AGENT_HAS_WORKFLOWS` lifted). Enclosing Workflows stay read-only, and depth
(`<= 2`), child-limit (`100`), approval, workspace, title, and person-route
guards stay enforced. Aborted `session: continue` visits cancel active direct
child Workflows.

## 0.8.26 — 2026-12-14

**Upgrade: stop every worker, deploy, then start them. Do not roll the
workers, and upgrade the portal and workers together.** New sessions start at
session orchestration 1.0.88, and a worker of 0.8.25 does not have it. Version
1.0.87 is frozen in `orchestration_1_0_87/`. Versions 1.0.82–1.0.87 stay
registered for replay and upgrade at continue-as-new. CMS migration 0110 runs
when the first new worker or portal starts and changes `after_seq = 0` on
`cms_get_session_events` to return the first page instead of the latest page:
an older portal or `pilotswarm-sdk` client that still sends `0` for "no cursor"
gets the first page until upgraded. Migration 0110 keeps both procedure
signatures callable and makes no table or data changes; keep it in place on
rollback if clients are already upgraded (rolling back to 0.8.25 portals or
clients requires restoring the prior `> 0` check for `after_seq = 0`). A
session that started at 1.0.88 does not run on 0.8.25. The Workflow controller
stays 1.3.0. Copilot SDK 2 stays off until `copilot.sdk_v2` is set.

### Retry exhaustion keeps the session in `error` (orchestration 1.0.88)

Froze session orchestration 1.0.87 and opened 1.0.88 (#466, Part of #402).
When a turn fails `MAX_RETRIES` times, `handleGenericRetry` now sets
`state.blockedError`, writes an error `latestResponse`, records one durable
`session.error` event that carries `clientMessageIds`, and sends the parent
session a failed `[CHILD_UPDATE]`. The session stays in `error` until the next
accepted prompt or a turn that succeeds; it no longer parks as `idle`.
`PilotSwarmClient._getSessionInfo` now uses `resolveStaleRunningRowRecovery`,
so a read no longer rewrites an active `error` row.
The parent remembers such a child as `failed`. When the child gets a prompt
and works again, the parent's next listing of its children replaces the
remembered `failed`, so a `wait_for_agents` and the parent's child count hold
the child again.

### Session delete reports a failed delete (orchestration 1.0.88)

The `deleteSession` worker activity now retries transient PostgreSQL errors
with `cmsRetryCritical` (#193). In orchestration 1.0.88, `cancelSession`
writes `"Session deleted"` only after the session's own delete step succeeds,
and skips the cancel of its own instance. When the delete still fails, the
command response is an error and the session's state is `failed`.

### One limit of 100 children for `spawn_agent` and Workflow `Start`

Raised the shared child limit of a session from 50 to 100
(`WORKFLOW_CHILD_BUDGET_MAX`, and `MAX_SUB_AGENTS` in orchestration 1.0.88)
(#515). `spawn_agent` inside a turn, the catalog's count, orchestration 1.0.88
and Workflow `Start` now apply one rule with one refusal text. Every
sub-agent that has not ended counts (`pending`, `running`, `waiting`, `idle`,
`input_required`, `error`), and so does every Workflow with an active live run
or a claimed `Start`. Before, the check inside a turn counted only `pending`
and `running` children, so idle children passed the limit. When the count at
creation refuses a spawn, orchestration 1.0.88 answers with the same refusal
text. Existing children are never stopped or deleted on
upgrade. A session that already holds 100 or more children that have not
ended is refused at its next spawn or `Start` until it closes some. The
query that lists such sessions is in `docs/botdocs/issue-515/design-spec.md`.

### The chat pane shows a session's first prompt

A session that an agent, an agent definition or a Workflow starts now records
its first prompt as a `user.message` with its real sender and the marker
`bootstrap: true` (#513). Before, the worker recorded no bootstrap prompt, and
the transcript started at the agent's first answer. The portal and the
terminal draw the first prompt as one collapsed row named after its sender,
and the session dump prints it as `First prompt (<sender>)`. The first prompt
has one record, however many attempts its turn takes, except in three cases of
a prompt that a budget or workspace gate holds. The design document
(`docs/botdocs/issue-513/design-spec.md`) names them. Orchestration 1.0.88
keeps the bootstrap flag on a retry and on the fresh attempt after a lossy
handoff, and the worker reads no transcript. One bit, `promptRecorded`, says
that a record step wrote the record: the turn activity's result sets it, and
the next attempt carries it. A budget or workspace gate that holds a kickoff
records it with its sender and the marker, and only when no record exists.
Sessions created before this release are unchanged: an opening prompt whose
retry orchestration 1.0.87 or older built can miss its row or show twice.
Runtime bootstrap prompts (`Continue on <model>.`, wake-ups) stay unrecorded.

### Copilot SDK 2 keeps image attachments on a session's own GitHub token

On Copilot SDK 2, a session that runs on a per-user or per-provider GitHub
token now reads its model list with `client.rpc.models.list({ gitHubToken })`
on the shared runtime, cached per token (#518). Before, the lookup asked the
wrong account or failed, and images were dropped as `no_vision_support`. A model-list
read that fails is logged and reported as `vision_check_failed`.

### Session snapshots: no legacy write over a versioned snapshot, no partial local folder

The eviction sweep and both session stores close four ways to lose saved
turns (Fixes #317). No setting, event or public signature changes.

- `SessionManager.sweepIdleSessions()` skips a clean unmarked session when its
  snapshot probe fails, and keeps the local folder. It no longer falls through
  to a legacy dehydrate. Each skip writes a warning trace.
- A legacy `checkpoint()` or `dehydrate()` writes only if the stored snapshot
  is still the one that it probed. `SessionBlobStore` sends `If-Match` on the
  probed ETag, or `If-None-Match: *`; `FilesystemSessionStore` checks under its
  CAS lock, and stops when it cannot read the stored head. A write that loses
  throws `stopped: the stored snapshot changed after it was probed` and keeps
  the local files. The next attempt probes again.
- Every delete or replace of a local session folder first moves the folder
  away with one rename. This covers the turn preamble's discard, `dehydrate`,
  `hydrate`, `hydrateSnapshot`, the sweep and a session reset, in both stores.
  A delete that stops part-way leaves no partial folder that a later turn
  trusts or the sweep uploads.
- The sweep's reaper takes an old hydrate temp root by the same rename, and a
  hydrate installs its temp root by one rename of the same folder entry, so
  exactly one of the two succeeds. A hydrate whose root was reaped fails with
  `temp root ... was removed while the hydrate ran` and is retried. It no
  longer puts a damaged folder in place. A hydrate takes only its own
  session's folder from an archive; an archive without that folder fails.

`docs/formal/session-orchestration/SnapshotStore.tla` models these paths
across two workers.

### A refused resume no longer replays over stored session state

When the Copilot SDK refuses to resume a session on the versioned snapshot
protocol and the store recovery fails or the second open fails, the guarded
fallback deletes nothing and fails the attempt with `Could not recover session
state. No fresh replay was attempted.` (Fixes #520). Every non-typed guard failure keeps the original error in `cause`
and worker trace and enters the generic bounded retry path: on current
orchestration `1.0.88`, 3 attempts (15 s and 30 s delays, releasing worker
affinity when durable storage is enabled), then state `error`; sessions on
older frozen orchestration versions use their own
exhaustion handler. The three typed second-open errors (`PackageToolBindingError`,
`BoundAgentPackageUnavailableError`, `SessionLockAcquireTimeoutError`) pass
through to `runTurn`'s outer catch unchanged. The lossy replay runs only when
the recovery probe answers "nothing stored". No setting, event, public
signature, store method, or orchestration code changes.

`docs/formal/session-consistency/` follows the fixed code (`F520`): the six
non-stale-lock F11 cases pass on shipped code, their `old.520-*` twins
reproduce the pre-520 loss, and F11's regression test is an ordinary test now.
The first-turn reset (F2), stale lossy delete (`wit.520-stale-lossy-delete`),
and other existing resets remain unchanged.

### Phone: the Manage session dialog opens fully in view

On a phone, the Manage session dialog could open with its title and Close
button hidden under the portal header and toolbar (#529). The Manage session
and Link copied dialogs now mount on `document.body`, above the Master of
Agents dialog layer. On phones the overlay follows the visible viewport
(`--ps-app-top` and `--ps-app-height`, now also set on `:root`) and keeps the
top safe-area inset. Tested on Chromium phone emulation. Not run on WebKit.

### Turn consistency model (TLA+)

Added `docs/formal/session-consistency/`: one TLA+ model of a session turn across runtime memory, worker disk, the
snapshot store, the CMS row and the orchestration history, under store, CMS, lock, worker and runtime failures (#507).
It ships its promises, 184 TLC cases, a code map, a plain-English version, a review log and regression tests for four
of its findings.
Covered code carries `// TLA+:` comment lines. No product behavior changes.

## 0.8.25 — 2026-12-12

**Upgrade: stop every worker, deploy, then start them. Do not roll the
workers.** New sessions start at session orchestration 1.0.87, and a worker of
0.8.24 does not have it. Versions 1.0.82–1.0.86 stay registered for replay and
upgrade at continue-as-new. CMS migrations 0106–0109 run when the first new
worker starts. They keep the earlier procedure signatures callable; keep them
in place on rollback. A session that started at 1.0.87 does not run on 0.8.24.
The Workflow controller stays 1.3.0. Copilot SDK 2 stays off until
`copilot.sdk_v2` is set.

### Session soft delete closes open turn controls (migration 0107)

`cms_soft_delete_session` now locks the `sessions` row `FOR UPDATE`, closes
open turn controls and carried steers with `terminal`, and clears
`active_turn_index` (#175).

### Worker and portal images run `tini` as PID 1

Installed `tini` in the runtime stages of `deploy/Dockerfile.worker` and
`deploy/Dockerfile.portal` and prefixed each `ENTRYPOINT` with
`"tini", "--"` so orphaned processes from cancelled shell trees are reaped
(#188).

### Non-canvas control tool refusals return structured failures

Handler-level refusals in `show_artifact`, `cron`, `set_session_model`, and
`spawn_agent` now return structured `failureToolResult` objects (#234). The
SDK emits `success: false`, chat renders `Failed`, and turn telemetry counts
them in `toolErrors`.

### Blob store snapshot probes fail closed

`SessionBlobStore.dehydrate()` and `SessionBlobStore.checkpoint()` now
rethrow snapshot probe errors and keep local files instead of uploading (Part of
#317). `SessionBlobStore.headSnapshot()` treats HTTP 404 as absent only when
the Azure error code is `BlobNotFound`.

### Refused Decision publish keeps valid drafts intact

Refused `publish` and `publish_and_start` calls no longer invalidate a valid
draft when the Cluster Decision Default is unavailable (#342). Once an eligible
default is configured, the same revision publishes without re-saving. Removed
`WorkflowStore.invalidateDraftRevision` and the companion invalidation
fallback in `startWorkflowTest`.

### Decision performance indexes, explicit summary columns, and shared credential reads (migration 0108)

Added CMS migration `0108` (`decision_performance`) with two concurrent
partial composite indexes on `provider_inference_operations` (#343). Replaced
`cms_provider_usage_summary_rows` and
`cms_provider_usage_summary_rows_cluster` with explicit 13-column
`RETURNS TABLE` definitions and indexable owner predicates. Added
`cms_provider_shared_credentials()` so Workflow Decision Start and
`getWorkflowCapabilities()` read only shared credentials once per request.

### Attempt-scoped fence on CMS turn-control writeback (migration 0109)

Added an attempt-scoped writeback fence (`sessions.active_turn_attempt`,
optional `p_attempt` on `cms_turn_start`, optional `p_attempt_id` on
`cms_complete_turn_writeback`) (#386). A cancelled attempt's delayed
writeback no longer clears the retry's `active_turn_index` or breaks Stop
and Steer at the same turn index. Also guarded `turnStart` retries with
`lockCut()`.

### Raise `update_canvas` merged live-state size cap to 64 KB

Raised the merged live canvas state size cap from `32 KB` to `64 KB`
(`65,536` bytes) through one exported constant,
`CANVAS_LIVE_STATE_MAX_BYTES` (Part of #390). Updated the `update_canvas`
and `read_canvas` descriptions, `html-visuals` skill, and canvas docs.

### Copilot SDK 2 behind the `copilot.sdk_v2` flag

- `@microsoft/copilot-sdk` 2.0.6 (runtime 1.0.119, protocol 4) ships next to
  `@github/copilot-sdk` 1.0.34 (runtime 1.0.112, protocol 3). Migration 0106
  adds the `copilot.sdk_v2` flag definition and its cluster setting (off). With
  the flag off, every session runs on SDK 1 as before.
- `copilot.sdk_v2` is off for the cluster, and each person may turn it on for
  their own sessions. The SDK is chosen again at every turn. The two runtimes
  resume each other's sessions, so turning the flag off moves a session back
  to SDK 1 at its next turn.
- A worker's `PILOTSWARM_COPILOT_SDK_V2` (`v1` or `v2`) overrides the flag on
  that worker. The deploy scripts carry it (empty by default) and refuse other
  values. For administrators, the portal's feature settings say when workers
  override the switch.
- On SDK 2, live shell output for running calls is coalesced per tool call into
  bounded `tool.execution_partial_result` events (stopping once the call
  completes, #471), and the runtime's BYOK model ids are recorded under their
  catalog names.
- `COPILOT_CLI_PATH_V1` and `COPILOT_CLI_PATH_V2` override each SDK's runtime
  binary. See `docs/proposals/copilot-sdk-v2-feature-switch.md`.

### Child updates report child lifecycle and keep the final answer

Child turn-end notices now distinguish an idle child from one with a scheduled
wake. Parents receive both the cycle summary and the beginning of the child's
answer. With `wakeOn: "material_change"`, a cron cycle that leaves the child
idle now wakes its parent even without `report_cycle`. A routine cycle with
another wake scheduled remains a heartbeat (#476).

What a parent sees changes in these ways:

- `check_agents` reports an idle child as `idle`, not `completed`.
- `wait_for_agents` keeps waiting on a child that has a `wait`, `cron` or
  `cron_at` timer armed (`state=running`); before, the child's turn-end notice
  ended the wait. A quiet watcher holds the wait open until it stops its schedule.
- The 50-child `spawn_agent` cap of the session orchestration counts every child
  that has not ended: `running`, `waiting`, `idle` and `input_required`. Before,
  it counted only children it had recorded as `running`.
- The child-update digest shows up to 600 characters of the child's answer with
  its line breaks (was 240), `(no response)` for an empty answer (was
  `(no summary)`), and `Next wake` and `Cycle summary` lines when present.
- The last cron cycle that leaves the child idle wakes the parent under
  `wakeOn: "material_change"`, even when it calls `report_cycle(status: "quiet")`
  (was a heartbeat).

Session orchestration 1.0.87 changes the order and inputs of durable calls.
Stop old workers before starting new ones: old workers do not register 1.0.87.
Versions 1.0.82–1.0.86 remain registered for replay and upgrade at continue-as-new.
No CMS migration or Workflow controller change.

### Canvas redraws ignore pre-redraw data ticks

Session canvas cold loads, re-selections, and fallback redraws now ignore
`session.canvas_data` ticks recorded before the latest `session.canvas_updated`
draw (#194). This matches the empty-state reset used by `canvas_live` and share
links.

### Portal displays `session.fifo_overflow` notices and undelivered outbox prompts

The shared UI and portal now render `session.fifo_overflow` as a red collapsible
system notice with reason and client message IDs (#210). Matching sender outbox
prompts are marked `Not delivered` with a local `Dismiss` button across portal
and line selectors.

### Agent package staging rejects symlinks and path escapes

Manifest-mode agent package staging (`stageAgentPackageDir`) now rejects
symlinks in declared paths, copied directories, `plugin.json`, and auto-staged
`CHANGELOG.md`, enforces `realpath` root containment, and copies files with
`O_NOFOLLOW` (#312).

### Workflow Decision test admission and execution docs clarified

Updated `docs/proposals/workflow-decision-node.md` and
`docs/user-guide/workflows.md` to distinguish Decision test admission from
execution (#335). Saving and admitting fresh Decision tests require an eligible,
shared, credentialed Cluster Decision Default (`WORKFLOW_DECISION_MODEL_UNAVAILABLE`
/ `DEFINITION_INVALID`), while test execution intercepts Decision states with
fixtures or `test_respond` and makes no live provider call, credential lookup,
or budget charge.

### Workflow node panel Decision facts match the shown visit

`WorkflowNodeSummary` now renders Decision facts and `decision-warning` from the
shown visit instead of always reading the latest execution (#338).

### Decision provider rejects incoherent probability distributions

`normalizeAnswer` in the Decision provider now rejects incoherent `choice`,
`score`, and explicit `noul` probability distributions with `invalid_output`
(#339). Probability sums must be within `0.01` of `1`, and explicit `noul` pairs
must match `noul` within `0.01`.

### Workflow script runner resolves symlinked temp directories

The Workflow script runner now resolves its ephemeral work directory with
`fs.realpathSync` before building script paths and `--permission` flags (#348).
This fixes `ERR_ACCESS_DENIED` startup failures on macOS (`/var` ->
`/private/var`) and hosts whose `os.tmpdir()` traverses a symlink.

### Person Workflow Start checks non-workspace refusals before default folders

`PilotSwarmManagementClient.startSessionWorkflowDefinition` now runs
non-workspace refusals before the uncaptured default-folders check (`400
WORKFLOW_COMMAND_INVALID`) (#349). Agent step-session (`403`), nesting-limit
(`409`), replay, scripts-gate (`422`), and child-limit (`429`) outcomes now take
precedence on 0-turn sessions.

### Multi-worker lost activity lock regression test

Added a real two-worker, real-lease-expiry lost activity lock test (`L1` in
`packages/sdk/test/local/turn-control-multi-worker.test.js`) verifying that
cancelled attempt A exits unpublished while attempt B commits and survives into
turn 3 (#387).

### Workflow scripts fail fast on Node 26+ without `--allow-net`

Workflow script states now fail fast with `execution_failed` before launch when
Node 26+ omits `--allow-net` from `process.allowedNodeEnvironmentFlags` (#389).
The error names the state ID, Node version, and missing flag instead of failing
broker calls with `ERR_ACCESS_DENIED`.

### Session teardown disconnects and idle-stop residuals bounded

All remaining session teardown `disconnect()` calls and `dehydrate` retries now
share one 20 s deadline with shell cancellation (#396). Cold state and epoch
resets no longer create an unused `CopilotClient` after idle stop, and cold
vision lookups resolve the workspace pool key or reuse a started same-credential
client instead of starting a throwaway runtime.

### Lost-lock and terminal-cancel cuts end background shells immediately

When a turn loses its activity lock or receives a terminal cancel outside a
worker drain, the worker aborts the model run and cancels the session's
background shells and agents immediately under a 20 s deadline with a 3 s
pid-kill reserve (#431). The activity waits for teardown before releasing the
session lock and returning `cancelled`. Worker drain cuts keep prior shutdown
behavior.

### Cut turns suppress `runtime.model_step_error` diagnostics

`ManagedSession.runTurn` no longer emits `runtime.model_step_error` diagnostics
or sends corrective continuations after a turn is cut (`mayStillSend() === false`)
or receives a held stop (#432). Direct callers skip the final error diagnostic
once cut, while activity callers continue returning `cancelled`.

### Workflow memory-loss fence covers `foreign_cancelled_winner` commits

The Workflow memory-loss fence in `session-proxy.ts` now records `session_lost`
when a decided continued-session visit ends with a `foreign_cancelled_winner`
commit instead of skipping it (#433).

### `PilotSwarmClient._syncTurnCursors` fails closed on status-read errors

`PilotSwarmClient._syncTurnCursors` now retries `getStatus` briefly (`50 ms`,
`150 ms`) with `AbortSignal` support and rethrows before enqueueing on
persistent errors instead of silently keeping stale turn cursors (#435).

## 0.8.24 — 2026-12-08

**Upgrade: rolling deploy from 0.8.23 works.** No migration and no
orchestration or Workflow controller version.

### Streamed shell output is no longer kept for the turn or written to the CMS

A shell command that keeps running after the bash tool returns streams its
output as `tool.shell_output` chunks of up to 4 KB, sometimes a million in one
turn. The worker kept every chunk in memory until the turn ended, copied the
call's arguments into each one and wrote each to the CMS `session_events`
table, so one such command could fill the worker heap and crash the worker
(#471). Now these chunks, from the session or a native sub-agent, go only to
live `onEvent` consumers, as the Copilot SDK intends. The tool's result is
still recorded as `tool.execution_complete`. `tool.execution_partial_result`
and `tool.execution_progress` are still recorded: the portal shows them for a
running call and when it loads the session's history.

### Tools called by a Workflow script learn which script called them

A worker-registered tool that a live Workflow script calls now receives
`workflowScriptInvocation` in its invocation context: the Workflow session,
run, node execution and state that made the call (#463). The runtime binds it
to that one call. Tool arguments cannot set or replace it, and it is absent for
ordinary agent calls, native tasks and test interceptions. The SDK exports its
type, `WorkflowScriptInvocation`. For these calls, `turnSignal` also aborts
when the script stops, the Copilot runtime exits, or the call settles, without
cancelling the script or sibling calls. A Workflow tool callback that arrives
after its binding was released, or as a replay, is refused before the tool's
handler runs. This identity is provenance, not permission: check the run's
current state in the catalog before an external write. It does not make
external writes exactly-once. Ordinary agent tool calls are unchanged.

## 0.8.23 — 2026-12-05

**Upgrade: rolling deploy from 0.8.22 works.** No migration and no
orchestration or Workflow controller version.

### A shell kill after a runtime loss no longer signals another session

When a Copilot runtime is lost, or the worker shuts down, the worker kills the
tool shells it listed and the daemons left in a shell's own process session or
group (#385). When that session's leader had exited, its id could pass to a
new session or group, and the kill then signalled that session's processes.
Now such a kill sweeps a session or group whose leader is gone only when it
saw that leader, with its recorded start, before it signalled anything (#453).
Otherwise it skips that sweep, though it still kills the shell's own tree, and
when live processes remain there the shell counts as not confirmed. So a
daemon is left when its session's leader ended and was reaped before the kill,
for example when an earlier kill ended it, or the shell led that session and
ended after it was last listed. An id that passes to a new leader during one
kill, whose new leader then exits before the sweep, is not covered. Cancelling
a session's shells while its runtime runs is unchanged.

### A killed Copilot runtime takes its tool shells with it

When a Copilot runtime exits, for example after an out-of-memory kill, the
worker now kills its sessions' tool shells, sync or background, and the
daemons left in a shell's own process session or group, when that session or
group could be bound (#385). Before, they kept running beside the retry,
because no runtime was left to cancel them. The worker lists each session's
shells while the runtime runs, and kills the ones still running at the last
listing. A kill counts as done only when every process it had to check was
signalled or proven gone; otherwise the session's next teardown tries again
within its own deadline, also on the processes below the shell that the first
kill could not signal. When the session is still open and the exit cannot
read the process table in full before it signals anything, it signals nothing
for the shells a later kill will try in full, and leaves them to that kill: the
session's teardown or its close. During a worker shutdown, those are only the
shells the shutdown's own list found with the handle's scope, if it has one,
and bound either to the handle's process or to no process; the exit kills the
others as far as the table shows. Except at a worker shutdown, what the last
kill cannot confirm is logged as a warning.
Not covered: a shell started just before the exit, a daemon whose shell had
already ended, a child that a kept process starts after the first kill, and a
child left out of a partial process table at the last kill. POSIX only.

### The OOM killer can prefer the Copilot runtime

New opt-in worker option `copilotRuntimeOomScoreAdj` (env
`PILOTSWARM_COPILOT_RUNTIME_OOM_SCORE_ADJ`), a whole number from -999 to 1000
(#441). On Linux, the worker writes it to each Copilot runtime's
`oom_score_adj` as the runtime starts; tools the runtime starts inherit it.
With `1000`, an out-of-memory kill usually takes a runtime, which the worker
replaces (#329), rather than the worker, which drops every session. It does
not help where the kernel kills the container's processes together, and then
a node-wide shortage can take the whole worker container. A value below the
worker's own score is not written; when the worker cannot read its own score,
only 0 or more is written. Unset changes nothing. The worker tries to kill the
tool shells it last listed for a killed runtime (#385, above), with the limits
that entry lists, and a runtime killed again and again can repeat a turn
(#384). See [configuration](docs/developer/reference/configuration.md) for the
limits.

### Shell binding keeps the teardown's deadline

A teardown's cancel and a worker shutdown's shell list now start no
process-table or process read after their deadline (#456). Before, the reads
that bind each shell and check that it still runs had none, so on a slow host
they could run past it. A shutdown list whose process table is not read in
full by its deadline uses the shells listed earlier, as when its timer fires.
A shell not bound in time is not signalled by the pid it listed, though a
shutdown can still use an identity it verified earlier; a teardown still asks
the runtime to cancel it. On Linux, the boot time and clock tick rate that
turn a process's start into a time are now read from files, once, and not
after the deadline; the tick rate no longer runs `getconf`.

## 0.8.22 — 2026-12-01

**Upgrade: rolling deploy from 0.8.21 works.** No migration and no
orchestration or Workflow controller version. Stopping every worker first
also avoids one rare upgrade case; see "Upgrades" under "A turn whose activity
lock was lost runs again".

### Idle Copilot runtimes stop

A worker now stops a pooled Copilot runtime after 30 seconds with no session
and no short-lived user, such as a model list (#331). The next session for
that key starts a fresh runtime and resumes from its saved state. Set
`copilotClientIdleStopMs` or `PILOTSWARM_COPILOT_CLIENT_IDLE_STOP_MS` to change
the period, or `0` to keep idle runtimes; see
[configuration](docs/developer/reference/configuration.md). A client the caller
supplied is never stopped for being idle.

### Session teardown ends tool shells

**Behavior change:** a background shell no longer survives its session's
eviction, complete, cancel or delete, or its worker's shutdown.
Every teardown of a warm session now cancels the session's shells. Before,
only workspace sessions, a user Stop and Workflow script tasks did, and
stopping a runtime never did. Except on Windows, the worker also kills the
processes each shell left behind, and signals a pid only while it still
belongs to the process it recorded. No cancel or kill runs after its caller's
deadline, so a Stop's cancel ends within 1.5 s. A shutdown still lets the
runtime's stop end a running turn, and kills the shells after it. Killed
orphans are reaped only when the container runs a reaping init, such as
`tini`, as PID 1. The default agent prompts say so. See
[the design](docs/architecture/orchestration/design.md#idle-copilot-runtimes-and-tool-shells).

### Title summaries are bounded

Writing a session's title summary now gives up after 60 seconds instead of
waiting forever, and always stops its Copilot client.

### A turn whose activity lock was lost runs again

Since v0.6.0, a turn with snapshots on whose activity lock was lost outside a
drain was saved with the result `cancelled`. Its retry, on any worker, took
that as the finished turn and ended without running it, so the prompt was
dropped. (0.8.16 fixed this for a drain, #367.) Now a cancelled attempt is
never saved (`session.snapshot_unpublished { reason: "cancelled" }`), and a
saved `cancelled` result is never adopted: the retry runs the turn from the
last saved snapshot. Without a session store nothing is saved, so a retry on
the same worker continues the warm session with what the cut attempt left in
it.

One exception: a Workflow agent step that has already reported its result
is not run again. If the lock is lost in the reply after the report, the
Workflow keeps the result, and the step's conversation is recorded as lost
(`session_lost`), so its next visit is told so.

- **Dropped prompts are not recovered.** To find one, look in the session's
  duroxide history for a `runTurn` that completed with `cancelled` (traced as
  `[session] turn cancelled`) for a turn nobody stopped, cancelled or deleted.
- **Side effects may repeat.** If the lock is lost after tools ran, the
  retry may repeat their side effects, as after a worker crash.
- **The activity checks for a cancel before every send.** After a lost lock,
  a cancel or a delete, it starts no model run, sends no steer or corrective
  prompt, does not reset the stored session state and reports no failure.
- **A cut session's local files are never published.** The worker treats the
  session as cut until a retry here has loaded it from the store. During a
  graceful shutdown the worker keeps a cut session's workspace and local copy;
  only an eviction the sweep started before the shutdown may still finish. On
  a running worker, the eviction sweep reclaims a cut session after its idle
  period (35 minutes by default): it cancels the session's background tasks,
  releases its workspace and deletes the local copy without publishing it.
  The sweep deletes an unfinished turn's files the same way; the store keeps
  its last commit. The mark clears when such a retry (or, without snapshots,
  any retry) starts here, when the session is cancelled or deleted, or when
  the sweep reclaims it. It stays if the retry's store read fails.
- **The `cancelled` message promises a retry only for a lost lock.** The
  activity cannot tell a lost lock from a cancel or delete.
- **Upgrades.** A `cancelled` result that an older build saved is found
  and run again, whether or not the workers were stopped. Stopping every
  worker first only keeps an older worker from saving a `cancelled` attempt
  after this release has started the same turn. If that happens, this release
  returns its own result unpublished (`session.snapshot_unpublished { reason:
  "foreign_cancelled_winner" }`) and does not mark its turn controls or
  carried steers consumed. The retry runs on top of the older commit, so the
  model may see the partial attempt and then the same prompt again. If that
  turn is a Workflow agent step that already reported its result, its lost
  conversation is not recorded as `session_lost` either, so its next visit
  is not told (#433).

## 0.8.21 — 2026-11-30

**Upgrade: rolling deploy from 0.8.20 is safe once no session older than
orchestration `1.0.82` (`v0.8.5`) remains running.** Additive CMS migration
`0105` (`idx_sessions_updated_at_id` on `sessions` plus `notify_session_event_live()`
on `session_events` for the `pilotswarm_live` `LISTEN/NOTIFY` channel) runs
automatically when the first `0.8.21` worker or portal starts; keep it in place
on rollback (`0.8.20` ignores `pilotswarm_live` notifications and benefits from
the index). Current replayed orchestrations are unchanged: session orchestration
stays `1.0.86`, the Workflow controller stays `1.3.0` and the workflow-effect
versions stay at `1.0.0` to `1.2.0`.

- **Legacy session orchestrations `1.0.26..1.0.81` retired (`#424`):** Frozen
  session orchestration handlers `1.0.26` through `1.0.81` (`v0.8.4` and older)
  are removed (`DURABLE_SESSION_COMPATIBILITY_FLOOR_VERSION = "1.0.82"`),
  shrinking the packed `pilotswarm-sdk` tarball by ~40% (`6.54 MB` to
  `3.93 MB`). Any remaining `< 1.0.82` session fails fast with
  `ORCHESTRATION_VERSION_RETIRED` (`HTTP 409`) on SDK, Web API, and MCP
  commands and terminates cleanly through a worker sentinel without blocking
  worker queues. Sessions on `1.0.82..1.0.86` replay and upgrade with no action.
  Deployments upgrading across `v0.8.4` or older with live `< 1.0.82` sessions
  can drain them first on `0.8.20` or build a temporary drain image from
  `waldemort/archive-tui-and-legacy-orchestrations` (see
  [`docs/developer/legacy-orchestration-build.md`](docs/developer/legacy-orchestration-build.md)).
- **Interactive terminal UI and starter SSH removed; host and headless CLI
  extracted (`#425`):** Removed the legacy interactive Ink terminal UI
  (`packages/app/tui`, `PORTAL_TUI_MODE`) and starter container `openssh-server`
  (`port 2222`). Shared portal/runtime configuration and plugin loaders now live
  in `packages/app/host` (`pilotswarm/host`, default plugin directory
  `/app/packages/app/host/plugins`, with automatic fallback if `PLUGIN_DIRS`
  still points at `/app/packages/app/tui/plugins`), and `pilotswarm` /
  `pilotswarm-cli` (`packages/app/cli`) provides headless `pilotswarm auth` and
  `pilotswarm agents` commands alongside `pilotswarm-web` (`PORTAL_MODE`) and
  `pilotswarm-mcp`.
- **Portal UX and live-data performance (`#426`):**
  - Built-in `node:zlib` Brotli (`q=5`) and Gzip asset compression (`ETag` and
    `Vary: Accept-Encoding`) plus SSR-safe browser lazy-chunk splitting for
    secondary surfaces (`WorkflowInspector`, `WorkflowLogsView`, `SequenceView`,
    `NodeMapView`, `CanvasViewer`, `FilesViewer`, `DatabaseBrowserModal`, and
    `SystemStatsView`), cutting cold Portal JS transfer by **82.4%**
    (`2,945 KB` to `518 KB` over Brotli; `-31.8%` raw eager JS).
  - Memoized `WeakMap` transcript block and markdown rendering, isolated leaf
    spinners, `store.batch()` multi-signal coalescing, and `O(limit)`
    `WorkflowLog` reverse windowing (`Show older (+500)`).
  - Fast page-1 cold catalog boot (`loadSessionCatalogPageOne`, `limit=200`
    with targeted ancestor backfill; **4.16×** faster on `1,000` sessions) and
    incremental `?updatedAfter=` delta catalog refresh (**9.3×** faster
    steady-state sync).
  - Sub-`20 ms` (`1.63 ms` median, **208×** faster than `500 ms` polling)
    PostgreSQL `LISTEN/NOTIFY` `SessionEventWake` hub for live WebSocket
    session streams, `TurnEventBatcher` write coalescing (`85` to `29`
    `appendEvent` calls per turn), and shared Portal PostgreSQL connection
    pools (`max 20` to `14`, `-30%`).

### A Start refused by a definition delete no longer holds a child slot

A Start of a session's Workflow definition that ran at the same moment as a
delete of that definition was already refused `DEFINITION_DELETED`
and made no run, but the Workflow session it had claimed still counted against
the session's 50 running sub-agents and Workflows (#409, #411). The same was
true of a Start interrupted before its admission whose definition was deleted
later. Such a claim can never run, and it is no longer counted.

### Workflow portal layout, timeline and dialogs (#427)

- Portal: a selected Workflow node's ring is thicker (2.5 px inside, 1 px
  outside, with a soft glow; 3 px on an end and a join bar) and its colour
  is the theme's cyan a quarter of the way to its text: brighter on a dark
  theme, darker on a light one (github-dark 10.3:1, github-light 6.2:1 on the
  graph's ground). The node does not move. The keyboard's focus has its own
  marker, a dashed line in the foreground colour, so a focused node never
  looks selected and a focused, selected node shows both; an end shows it
  around its ring, and a parallel's join shows its selection and focus on
  itself.
- Portal (phones): a long failure's open details scroll in a box measured
  from the room the tab has, maximized or restored, so the timeline stays in
  view; in a tab too short for the graph's 120 px and the timeline (a phone
  held sideways, restored), the view scrolls and the graph keeps its 120 px.
- Portal: the Workflow panel's tabs follow the WAI-ARIA tabs pattern (one
  Tab stop; the arrow keys, Home and End move along them; Enter or Space
  shows one and the focus stays on it, also when the panel opens or closes).
  Back and Forward treat Run, the Workflows list and the Definition view as
  three places. A narrowing header hides "Workflow", then "Definition" and
  "Rev", and only then the clock. The run row's Re-run of and Spawned by
  chips show the keyboard's focus. On phones, the ✕ of Link copied, Manage
  session and Share canvas is a 44 x 44 px target.
- Portal: Back and Forward keep one place per screen shown (Definition, the
  Workflows list or Run, keyed on what the Workflow tab rendered, a Run
  opened from the session list too). The current place is reconciled to what
  is shown; a deleted Workflow's Runs are dropped, while a Definition or list
  reached from it stays (under its owner); places next to each other that
  become the same are merged, keeping the newest, also after a reload. A
  place keeps the definition and revision it displayed, so Back shows it even
  if another definition has become the default since.
- Portal (phones): opening or closing the panes keeps the graph's zoom (it
  had fitted the whole graph into the room left, 10 x 3 px nodes on a 320 px
  phone) and moves the selected step, else the replay's or the latest one,
  into view; Fit still shows the whole graph. A selected end has the
  selection's 3 px ring around its own ring, set off by a gap, with a glow.
  Compare's From and To are drawn in the theme (WebKit drew them white). The
  Definition view's words give way as whole parts (who saved it, then the
  version, then the time), never cut. The Definition picker keeps one width
  in every view. Row two keeps row one's padding at 320 px. A click or tap
  on the timeline where the visits are not loaded yet loads them and shows
  the visit begun then (it showed the oldest one loaded); the view stays
  and the thumb waits at that place while they load, and a newer step (a
  second place, Full forward) wins.

- Portal (phones): Panes is an icon toggle (its name and tooltip say
  "Panes — Node, Log, Variables"); it opens the panes at the one shown last
  and closes them. The panes' bar has × at its right end instead of
  "← Graph"; Back still closes them, and closing returns the focus to Panes.
  Open panes no longer cover the graph: they share the screen with it (under
  the graph and its timeline; beside them, on the right, on a phone held
  sideways). Nothing is inert: a tap selects a node (an open Node pane shows
  it), zoom, Fit and the timeline work, and the graph keeps at least 120 px.
  Every close (×, Panes, Back) returns the focus to Panes; a long failure's
  open details scroll in their own box. A tablet's overlay panel (800 px) has
  × instead of "← Graph" too.

- Portal: the Workflow timeline is one row of five icons and the slider: Full
  rewind (the first step, loading older visits as needed), Step back, Play or
  Pause, Step forward and Full forward (the newest). The icons never move; one
  that cannot act is off. On a touch screen (a tablet too) they are 44 px. The
  words beside the slider, Latest, Load older visits and the timeline's Re-run
  from here… are gone. A status on the graph's top-left says "● Live" (a
  running Workflow following new steps), "Latest" (an ended run at its end) or
  "Replay · 19:11:51 · pr_ready visit 1". A screen reader hears it when the
  mode changes or after a step you moved to, not on each step Play shows. Fit
  keeps the graph clear of the status and of the zoom controls, even in a short
  graph. Full rewind reaches the start only when every older page is read.
  Full rewind, a Step back from the oldest step loaded and a tap on the track
  before it are one seek of older steps: the view stays where it was while
  they load (Full forward, on also from Live, ends it), a newer seek replaces
  the moment sought, and only the latest moves the view. If a page fails or
  25 pages run out, the view stays and the status adds "the start could not
  be loaded" (press again to go on). A moment older than the 20,000 steps the
  timeline keeps shows the oldest kept at once, with the same words. Step back
  shows the step just before, also one begun in the same millisecond. A node
  selected, another Workflow or leaving the view also ends a seek; pages
  arriving after it only load.
- Portal: a Workflow's Re-run split (⟳ ▾) is two icons at the end of its
  second header row, in the style of VS Code's debug toolbar: Step re-run
  ("Re-run from <node> (visit n)…") and Full re-run (Run again…, Restart in
  the success colour) at the right end. Step re-run uses the node you selected;
  only with no node selected does it use the step a replay shows. It is off
  when neither applies. The timeline no longer selects a node. The Node panel no longer has Re-run
  from here…; the failure banner keeps its own.
- Portal: selecting a node (a click, a tap, a second tap or the keyboard) only
  selects it. The Node, Log and Variables panel opens only from its tabs (Panes
  on a phone); an open Node panel shows the node selected. The panel's tabs are
  icons (Node, Log, Variables; Revisions and Test in the Definition view), each
  named by its word, with a hint in its tooltip.
- Portal: the Definition view has two header rows. Its second row holds Rev,
  YAML, Compare, Start…, Delete… and, when they apply, Make a copy and Use it
  for the next Workflow as icons; then the revision's words ("by the session ·
  23:41 · version 1.0.2 · newest"), muted. The words give way in order (who
  saved it, the version, the time; newest or older last), and the whole is the
  tooltip. The line of words under the row is gone. The stage 1 view's "Not the
  newest: show the newest" is an icon in its row.
- Portal (phones only, maximized or not): the Workflow screen gives the graph
  more room. A Workflow's controls are two rows: the Definition picker, the
  Workflow picker ("#2/2"), the view icons and maximize; then the state with
  its time, "Rev 3" only when it fits beside the whole state (for example an
  ended Workflow at 390 px, or a phone held sideways; never at 320 px), Pause,
  Stop…, Step re-run, Full re-run and Panes,
  all 44 px targets at 320 px too. The state is a
  button: a tap shows the whole state, the start, the revision and the
  Workflow's lineage (Re-run of, Re-run as, Spawned by). Each state has its own
  shape, so colour is never the only cue. Panes opens the bottom sheet at the pane shown
  last and moves the focus to its tab; Node, Log and Variables are tabs inside
  it, and the row of tabs under the graph is gone. The Definition view has the
  same two rows (Rev in the first, next to the Definition picker; YAML,
  Compare, Start…, Delete… and Panes in the second; a package's Make a copy and
  Use it for the next Workflow, when both apply, behind one Package icon), and
  the Workflows list has Start… in its header. The graph's controls are one
  strip at its bottom-right corner: Zoom out, Zoom in, Fit and ⓘ for the
  definition's notes, without the React Flow label. At 390 × 844, maximized, the graph of a running Workflow grows from
  559 px to 693 px.
- Portal (every layout: desktop, tablet and phone, maximized or not): the
  Workflow panel's header is two rows. The view icons are Definition,
  Workflows and Run, at the end of the first row in every view. Workflows
  (and "All Workflows" in the Workflow picker) always shows the list of
  Workflows, and Run opens the Workflow shown last again, as its row in the
  list does: its row is selected and Back returns to the list. Run is off
  until a Workflow is opened, and again when that Workflow is deleted. They
  replace the "Back to Workflows" line and the phone's ‹. Outside the
  phone's compact layout, the Workflow's second row has the Workflow picker,
  the state and "Rev 3 · 19:11:33 · 0:19" instead of "Saved definition
  revision 3 · …"; the full words are its tooltip and its name. Re-run sits
  at the end of that row instead of on a line of its own. The Definition
  view's Rev picker, YAML, Compare, Start… and Delete… are its second row.
  When the panel is narrow, the words "Workflow" (under 720 px), then the
  clock time (under 560 px), then "Definition" and "Rev" (under 480 px) go
  first; Rev, the time taken and the buttons stay, and the buttons do not
  move when the state changes. Back, Forward and a reload keep the
  definition a list shows. On a touch screen, Zen and Full screen in the
  panel's header are 44 px targets.
- Portal: a dialog taller than the screen scrolls again, so its main action
  stays reachable. The dialog's frame stays put and its body scrolls between
  the title and the buttons. Before, the Start and Run again dialogs of a
  Workflow with many inputs cut off Start, also on a desktop. Link copied,
  Share canvas and the budget sheets keep the same pinned frame, and
  Regenerate Context and Session Lifecycle scroll as one body. On a phone, the
  title and ✕ share one row, and the text of every dialog (Link copied,
  Manage session, Share canvas, the budget sheets, the Master of Agents
  dialogs and the Message of the day too) is 1 px smaller. On any touch
  screen, a tablet too, dialog fields are 16 px or more, so iOS does not
  zoom; before, Regenerate Context's text box was 13 px, Share canvas's access
  select about 11 px and the budget sheets' inputs 13 px. Tablet text keeps
  its size. While the phone's bottom sheet is open, the
  graph and the timeline under it are out of the Tab order, also when they
  appear after it opened; a tablet's panel leaves them working. A Re-run item
  that cannot be offered because the Workflow could not be read, or was not
  found, says so.

## 0.8.20 — 2026-11-29

**Upgrade: stop every worker, the portal and the MCP server, deploy, then start
them. Do not roll the workers.** Additive CMS migration 0104 (the re-run
columns of `workflow_runs`, `workflow_node_executions` and `workflow_inbox`)
runs when the first new worker starts; keep it in place on rollback. No
replayed code changed: session orchestration stays 1.0.86, the Workflow
controller stays 1.3.0 and the workflow-effect versions stay at 1.0.0 to 1.2.0,
with the same code as 0.8.19, so a worker replays existing histories as before.
0104 only adds nullable columns and checks that accept rows with no re-run
data, so it is not the reason to stop either. The stop is for workers of two
versions that run Workflow activities at the same time:

- A child Workflow's `WorkflowEnded@1` notice to its parent now has a new form
  (`runId`, and outputs up to 195,584 bytes). A 0.8.20 worker accepts a retry
  of a notice in either form. A 0.8.19 worker that retries a notice that a
  0.8.20 worker already stored fails with `OPERATION_CONFLICT`, because the
  stored notice differs from the one it builds. The parent has the message, but
  a parent that waits in a `receive` may not wake.
- Only 0.8.20 activities know a re-run's reused visits. A 0.8.19 worker that
  takes a step of a re-run fails it, and a 0.8.20 portal or MCP server can
  start a re-run while 0.8.19 workers still run.

**Rollback:** let every active re-run finish or cancel it, and drain child end
notices: let running child Workflows finish and keep the new workers up until
every ended child has told its parent (no child end notice pending or
retrying). Then stop every worker, deploy the older release, and start them.
See "Upgrading to whole child Workflow results" and "Upgrading to Workflow
re-run from a step" in
[`docs/developer/deploy/aks.md`](docs/developer/deploy/aks.md).

- **Workflow re-run:** Choose a different outcome for a completed decision
  step and give a reason. The re-run follows that route without calling the
  Decision model again.
- **Workflow re-run options in the Portal:** a **Re-run options** arrow next
  to **Run again…** offers the visit shown in timeline history, then the
  selected node's visit, or the failure when no node is selected. On a desktop,
  **Re-run from here…**, **Live** or **Latest** and **Load older visits** sit
  in a row above the timeline's transport, so **Step back** stays under the
  pointer. A phone keeps one compact row and has no timeline re-run button.

**Behaviour change for existing Workflow parents.** Child outputs from about
16 KiB to 195,584 bytes, which `0.8.19` left out of `WorkflowEnded@1`
(`outputTruncated: true`), now arrive whole. The notice's budget covers only
the receiving state's own input. Later limits still apply and can now be hit: a
parallel join's output (256 KiB, the parallel state fails `invalid_output`), a
collecting script's output (256 KiB), a `send` state's message (16 KiB, the
state fails `invalid_input`), and the run's output (256 KiB). Review fan-out
parents that end branches with a received `WorkflowEnded@1` or forward it with
`send`, and test them with realistic child output sizes before the upgrade.
Keep only what you need from each child (for example
`output: { outcome: "${input.outcome}" }`); a script reads the whole result
with `child_workflows` `read` `full_output: true`. Saving now warns
`WORKFLOW_ENDED_WHOLE_OUTPUT` where a child's whole output reaches one of those
limits as it arrived.

**Behaviour change for `workflow_definition`.** `workflow_definition` (and the Web API it uses) now refuses a `definition_id` together with a different `name` with `WORKFLOW_COMMAND_INVALID`; before, the id won.

- **Typed Workflow `receive` input across SDK, Web API, and MCP:** Added
  `sendWorkflowInput` on `PilotSwarmManagementClient`,
  `WebPilotSwarmManagementClient`, `HttpApiTransport`, and `NodeSdkTransport`,
  exposed `POST /api/v1/sessions/:sessionId/workflow/inputs` (`session:manage`,
  enforced even when ownership enforcement is off), advertised
  `workflows.input: true` in `GET /api/v1/bootstrap` (and fail-closed
  `workflow_tools.input` in MCP `get_capabilities`), and added the MCP
  `send_workflow_input` tool (accepting `workflow_id` or `session_id`, refusing
  conflicts with `400`, calls declaring an originating session with
  `403 FORBIDDEN`, `from:`-bound-only contracts with `409 UNSUPPORTED_CONTRACT`,
  enforcing the engine's 256 KiB / depth-64 payload and 4 KiB correlation caps,
  and adding `send_workflow_input` to `WORKFLOW_DEFINITION_MCP_TOOLS`). Reuses the single
  `workflow_inbox` table, lock order, and idempotency/rate-limit rules with
  canonical `person:*` sender IDs and zero SQL migrations.

### Workflows: the controlling session answers approvals

An approval step can now be answered for its owner by any session that may
control the Workflow, with `update_workflow` `approval_respond`. The immediate
parent may get a `[WORKFLOW_UPDATE … type=approval]` notice when the step opens
(question, a context preview of at most 1,500 characters, deadline, run id,
approval id and the exact call).
Every surface sends the same `approval_respond` (`run_id`, `approval_id`,
`context_sha256`, `decision`, `reason`, `operation_id`) to the same check: the
portal node (unchanged), the Web API and SDK `updateWorkflow`, MCP
`update_workflow` (no longer refused; `reason` may be `null`) and the agent
tool. Each approval row's `mayAnswer` (with `answerReason` when false) says
whether the reader can answer it now; it is the one field on every surface,
on overview, page and single-execution reads. The
owner checks, the first-answer-wins rule and the errors
(`APPROVAL_CONTEXT_CHANGED`, `APPROVAL_CLOSED`, `APPROVAL_EXPIRED`,
`APPROVAL_NOT_FOUND`, `OPERATION_CONFLICT`, `FORBIDDEN`,
`WORKFLOW_COMMAND_INVALID`) are unchanged. Only a session's own
`update_workflow` records `viaSessionId` in the receipt, which every surface
shows with `decidedBy` as "a person" and a name, as for pause and resume. No migration and no controller version
change; turns frozen at 1.0.82 keep their old `update_workflow` declaration.
The notice is best effort. It may reach the immediate parent session when
that parent is live, is not a Workflow, and has the same effective owner; an
ended parent is skipped. A worker lost between the admission commit and the
enqueue sends none; a parent not started yet gets no deferred notice. The approval stays readable and
answerable without it.

### Workflows: the same reads on every surface; people are not identified

- Workflow overviews include ISO UTC `createdAt` and `finishedAt` (`null`
  until the run ends) on `runs[]` and `run`. Definition list and detail
  responses, and the Workflow overview, include `number`, the Portal's 1-based
  position among the definition's started Workflows (`null` for drafts).
- Agent execution rows include `agentModel` (`{ model, reasoningEffort,
  contextTier, source }`) when a spawn recorded it. Variable history reads
  include `kv.change` (actor and timestamp) for the revision.
- Approval owners, approval answers, Workflow event actors, new answers in
  `${states.<approval>.output.decidedBy}` and answer receipts show a person as
  `{ by: "a person", name? }`, never a sign-in provider or subject. Typed-input
  events and inbox reads use `sender` instead of a person's
  `senderSessionId`. Reads also mask legacy approval identities and person
  sender IDs carried in variables, run inputs, outbox and event previews, and
  re-run recaps. The server still checks approval ownership against the
  private record; typed-input delivery and matching do not change.

### Workflows: re-run from a step

A person or agent can start a new Workflow from an ended one at a chosen step.
The steps before it are reused and do not run again; the source never changes.
Modes: `run_again` (the step runs again), `continue` (it keeps its result) and
`supply` (a top-level `script` or `agent` step does not run; the caller gives
its checked result and a note, recorded as supplied). The revision defaults to
the source's. Surfaces: agent tools (`workflow_definition` `start` with
`rerun_from`, `read_workflow` `rerun_plan`), the Web API and SDK (`rerunFrom`,
`rerunPlan`, `/bootstrap` `workflows.rerun`) and MCP (`rerun_from`,
`rerun_plan`; MCP never reuses an answered approval). Reads show
`visit.reused`, `visit.supplied`, `run.rerunOf` and `reruns`. The new
`workflow-rerun` skill has the fit rules, every refusal and the v1 limits; see
"Go on from a step that failed" in
[the Workflows guide](docs/user-guide/workflows.md).

**Upgrade: migration `0104` (stop, deploy, start).** Scale every worker, the
portal and any Web-mode MCP deployment to `0` before `0104` is applied, then
deploy and start them. **Rollback:** let every active re-run finish or cancel
it first (`SELECT count(*) FROM workflow_runs WHERE rerun_of_run_id IS NOT NULL
AND status IN ('admitted', 'running', 'paused')` must be `0`), then stop every
worker and deploy the older release. See "Upgrading to Workflow re-run from a
step" in [`docs/developer/deploy/aks.md`](docs/developer/deploy/aks.md).

### Workflows over MCP

An external LLM connected only through `pilotswarm-mcp` can now discover and
start packaged Workflows, read the deployment's packaged Workflow authoring
skills on demand, distinguish Workflow sessions in `list_sessions`, and
validate, author, save, start, copy, read, and delete session Workflow
Definitions in both direct and Web API modes — with zero SQL migrations and no
session orchestration or Workflow controller version changes:

- **SDK & Web API:** Exported `compileWorkflow`, `scriptToolRequirements`, and
  pure no-write `validateWorkflowYaml` from `pilotswarm-sdk`; added SDK
  validation warning `WORKFLOW_SCRIPT_CONTEXT_VARS` when script states read
  `context.vars` instead of `context.kv`; moved `createSessionForWorkflow`
  (preserving S2SF-F3 delete-on-attach-failure and separate `principal` vs
  `owner`) onto `PilotSwarmManagementClient` and `WebPilotSwarmManagementClient`;
  added `readWorkflowSkills` (`GET /api/v1/workflow-definitions/skills`),
  `validateWorkflowDefinition` (`POST /api/v1/workflow-definitions/validate`),
  and `readSessionWorkflowCard` (`GET /api/v1/sessions/:sessionId/workflow-definitions/card`,
  enforced `session:manage`); added name-based lookup with receipt-first
  `operation_id` replay safety across `start`, `delete` (sharing
  `resolveDeleteTarget`), `copy`, and `updateSessionWorkflowPackage`; enforced
  SF-2 (`403 WORKFLOW_DEFINITION_TOOLS_REFUSED`) on `originatingSessionId`
  inside a Workflow (and on `create_session_for_workflow` plus MCP-only A1
  tool filtering).
- **MCP Server:** Wired direct-mode `artifactStore` in `context.ts` for package
  Workflows; projected `session_kind` on `list_sessions`; added
  `list_creatable_workflows`, `create_session_for_workflow`,
  `read_workflow_skill` (with MCP adaptation `note` at the top of the reply),
  and `workflow_definition` (`validate`, `list`, `read`, `card`, `save`, `start`
  with conditional `WORKFLOW_PERSON_START_NO_TOOL_BINDING` warning when a
  script calls a non-`child_workflows` tool via `callTool`, `update: true`,
  `delete`, `copy`); typed `update_workflow.command` per operation (now taking
  only `pause`, `resume`, `stop`, `cancel`, and `set_vars`; definition
  operations `replace_definition`, `publish`, `publish_and_start`, and `start`
  are rejected — use `workflow_definition`); accepted `session_id` on
  `get_agent_tree` (keeping `root_session_id` as an alias); expanded
  `workflow_tools` capabilities and added `501 WORKFLOW_API_UNAVAILABLE`
  fallback when `pilotswarm-mcp` is upgraded ahead of an older portal.

### Workflows: `session: continue` in named parallel branches

Agent states inside named parallel `branches:` may now declare `session: continue`,
keeping one durable agent session per `(runId, stateId)` across both
intra-branch loops and outer-loop re-entries of the enclosing `parallel` state
(building on continued-session memory commits). Omitting `session:` inside a
named branch still defaults to `session: new` so existing definitions recompile
unchanged at Start; `forEach` bodies remain `session: new` only (enforced by the
compiler and a `WORKFLOW_STORE_CORRUPT` guard on non-named branch scopes in
`enter`). Continued-session store queries and Portal Agent Log / Node Summary
views now rank visits by composite `(enclosing parallel ordinal, node ordinal)`
so outer-loop re-entries that reset per-scope ordinals preserve cycle order,
replacement numbering, and graceful-stop `Q5` semantics, and the Agent Log
displays ` · cycle N` on re-entered forks. Previously saved invalid revisions
that used `session: continue` in `branches:` must be saved as a new revision to
start; worker rollouts remain stop-all.

### Workflows: single level-2 depth rule (first Workflow free)

All four session and Workflow depth checks (`spawn_agent` inline, Workflow
Start / `spawn` steps, Workflow agent-step host, and fallback
`captureSpawnToolsV1` with no session orchestration version bump) now share one
`effectiveLevel` helper over stored lineage: nothing goes past level `2`, the
first Workflow in a chain is free (`+0`), each later Workflow and sub-agent
adds `+1`, an agent step sits at its Workflow's level (`+0`), and platform
system sessions (with all-system ancestry) reset to `0`. Chains without a
Workflow are unchanged (except all-system platform chains). A child
Workflow's agent step now sits at level `1` and can spawn a level-`2`
sub-agent, and Workflows may nest up to three deep (`0 -> 1 -> 2`). Refusal
messages, `docs/user-guide/workflows.md` (*How deep can sessions and Workflows
go?*), `docs/developer/building/workflow-sessions.md`, and the
`workflow-limits` / `workflow-authoring` skills all state the same rule.

### Workflow definition cleanup

- `workflow_definition` now supports `operation: "delete"` (`definition_id` or
  `name`, optional `operation_id`) so a session can delete its own throwaway or
  unused definitions. Package definitions (`<package>/<name>`, locked) are
  refused with `DEFINITION_LOCKED`, sessions inside a Workflow keep their
  existing refusal, and definitions with active Workflows — or named by any
  `spawn` state (including inside parallel lanes) of an active Workflow of the
  owning session (including spawned child Workflows) — are refused across every
  surface (agent tool, SDK management clients, Web API, and portal) with
  `DEFINITION_IN_USE` naming the Workflows (name and number) and spawn states
  and instructing to stop or cancel them first or wait for them to end.
  Finished Workflows keep their pinned revision copies.

### Workflows: every session above a Workflow reads and controls it

`read_workflow` and `update_workflow` now work on Workflows nested below the
session's own: a grandparent reads, pauses, resumes, stops, cancels, recovers
and sets the variables of a child Workflow of its batch, through any number of
nested Workflows, when every session between is live and has the same owner.
Changing, testing and starting a definition, and controlling a test run, stay
with the session that started the Workflow. A Workflow's own agent step, and
its sub-agents, read the Workflow (its definition, variables and step outputs)
but do not control it. Each refusal names its rule. A cleaned-up Workflow's
kept outcome is readable by the same sessions above it. Owners compare exactly:
in a tree of sessions without an owner, a session above a nested Workflow may
read and cancel it; a system session is refused on the Workflows below its
direct child, as another owner is, because the sessions it spawns belong to
the System user.

### Workflows: whole child results

A child Workflow's `WorkflowEnded@1` message now carries its whole output up to
195,584 bytes (was 16 KiB), measured on the widest form a receiving state passes
on, and names the child's `runId`. `outputTruncated` is `true` only when the
output was left out; then `child_workflows` `read` with `full_output: true`
returns it whole, also after the child was cleaned up. Saving a receive of
`WorkflowEnded@1` with a non-empty `correlate:` now warns
`WORKFLOW_ENDED_CORRELATE`: the message has no correlation; match a child with
`from:`. The received value, passed on as is with a carry of up to 64 KiB,
fits the next state's 256 KiB input; the next state's own input mapping and
later limits (a join, a `send`, the run's output) are still checked as usual.
Saving warns `WORKFLOW_ENDED_WHOLE_OUTPUT` when a child's whole output reaches
a `send` or `request` message, a parallel branch's output that is joined with
others, or (two or more of them) the run's output, with no mapping in between.
The new `workflow-limits` skill lists the size limits a run meets.
`workflow-reference` now gives the message's values: `status` is `completed`
(`outcome` `succeeded` or `blocked`), `failed`, `cancelled` or `stopped`;
`outcome` is the terminal state's, else `null`.

### Workflows: an agent step remembers its earlier visits

A `session: continue` agent step now remembers what it did in earlier visits.
When the agent reports its result (`complete_workflow_node`) while the run is
active, its turn is no longer stopped: it finishes its reply and is saved, and
the next visit's prompt starts a new turn after it ("what you did in earlier
cycles is above" is now true for a visit its agent completed). A time limit, a
cancel and the run's end still stop the turn. Once the result is recorded, every
tool call of that turn is refused, the shell, file edits and sub-agents
included, and the background tasks the turn started (a shell or a sub-agent
still running, also one started in the result's own message) are cancelled, so
the reply can finish and be saved. This applies to every agent step,
`session: new` included: the refusal, the cancel and the reply limit below
(before, a `session: new` step's reply was bounded only by `turnTimeoutMs`).
`complete_workflow_node` tells the agent to call it alone and last. A reply still running
5 minutes after the result is stopped (also with `turnTimeoutMs: 0`), and the
run's end stops a reply that still runs before it ends the session. A turn whose
result is recorded is never run again: not after a lost Copilot session or a
corrupted transcript, and not when a worker retries it (also for
`session: new` steps). A turn that is stopped or lost before it is saved is not
remembered; its result is kept. While the run is active, such a visit records
it (event `workflow.agent_cycle_memory_lost`, shown by `read_workflow` as the
visit's `agent.memoryLost` with a reason), and the next visit's prompt says that
visit's conversation is not available instead of saying it is above.

Known limits, accepted: a visit that finishes before its spawn is recorded gets
no Stop either (its turn ends by itself, as any finished visit's does); the
run's end can cut the last visit's reply, and an end retried later for a
session that was not visible yet at the run's end sends no Stop (the reply
limit bounds it); and the reply limit is a fixed 5 minutes. A turn whose
activity fails for good after the result records no lost memory. Two older
cases are not recorded either, and the next cycle's prompt still says the
earlier cycles are above: a visit decided by its time limit or a cancel (its
Stop ends its turn unsaved), and a recovery that starts a fresh conversation
(a corrupted transcript, a missing snapshot).

### Portal transcript

- When queued canvas button presses are merged by the session queue with each
  other or with typed user messages in the same turn, the transcript now splits
  same-sender turns in order into canvas-action cards and ordinary user messages
  instead of rendering the raw `[canvas-action] {...}` JSON as chat text.
  Cross-sender merged turns (whether flagged with `mergedMessages` or carrying
  unattributed `[FROM:]` headers) stay unsplit.
- The chat keeps its place, on a phone and a desktop, when you open and close
  an artifact preview, the phone's maximized chat, Files, Diagnostics, the
  canvas or the Workflow tab.
- A Workflow's live Log shows new entries, failures included, without a
  reopen: the SDK's `subscribeSessionEvents(sessionId, handler)` subscribes to
  a session's durable events without resuming its conversation, and
  subscribers of one session share one event poll.
- A recorded JSON `null` output shows as `null` in the Portal.
- A session summary title no longer names the title prompt itself ("Session
  Title Generation"): the summarizer gets the transcript in a delimited block.

### Decision cleanups

- For an unanswered yes-or-no Decision call, a Workflow test report now
  suggests the fixture `{ type: "noul", noul: 1 }`, the shape the live service
  sends. It no longer adds a `probabilities` object. A fixture that gives
  `probabilities` still works.
- Migration 0098 (the Cluster Decision Default) writes the schema name with any
  double quote escaped, like the other Decision migrations. Its SQL is the same
  for every schema name without a double quote, so nothing runs again.

### Workflow child notices

- A `receive` with no `from` no longer takes the `WorkflowEnded@1` notice of a
  child Workflow started by a cut parallel branch; name the child with `from`
  or give the receive a `wait`.

## 0.8.19 — 2026-11-25

**Upgrade: stop every worker, the portal and the MCP server, deploy, then start
them. Do not roll the workers.** New Workflow runs start at Workflow controller
1.3.0 (and spawn effects at workflow-effect 1.2.0), which older workers do not
have. Session orchestration stays 1.0.86. Additive CMS migration 0103
(`workflow_child_workflows`, extending `workflow_test_interceptions` to allow
`spawn`) runs when the first new worker starts; keep it in place on rollback
and drain or stop active 1.3.0 runs before restoring older workers.

### Workflows: simpler loops

Three additions remove bookkeeping scripts and `carry` unwrapping from Workflow
loops: (1) a `receive` state accepts a list of 2 to 8 contracts (including
`WorkflowEnded@1`), routing directly on each contract name with output
`{ contract, from, payload }`; (2) `${states.<id>.output}` reads the latest
finished result of an earlier state in the same run and branch (or from root),
frozen at state entry; (3) `maxVisits` bounds visits per non-terminal state
(routing visit N+1 to `exhausted` before `carry` or `input:` with incoming input
as output) and `wait: { totalSeconds }` sets one fixed deadline across all
visits of a `receive` state from its first wait start. At acceptance, a list
receive refuses any payload whose wrapped envelope exceeds the depth or size
limit, and the `WorkflowEnded@1` 16 KiB truncation check counts the envelope.
This change adds no migration and no controller version of its own. A worker
without it ignores `maxVisits` and `wait.totalSeconds`; the upgrade rule above
(no rolling deploy) prevents that.

### Workflows: child Workflows

A Workflow can now start another saved Workflow in the background with a `spawn`
state (newest valid revision at entry, or a fixed `revision`) and continue
without blocking. When a child run finishes, the runtime delivers a built-in
`WorkflowEnded@1` message to its spawning parent run while that parent run is
active, exempt from the standard inbox cap and truncating outputs above 16 KiB.
Scripts and agent steps inside a parent Workflow can inspect and control direct
children with the `child_workflows` tool (`list`, `read`, `stop`, `cancel`);
only the parent Workflow can read a child through this tool. Ending a parent run
automatically cancels its active child Workflows, and nesting is capped at level
2 (a child Workflow cannot spawn another Workflow).

### A model step that fails without output no longer ends the turn as completed

A model step can end with `finishReason: "error"` and with neither text nor a
tool call, and the Copilot runtime reports no `session.error` (seen with Gemini
models in long tool loops). The turn then ended as completed, with
`(no response)` or with an earlier progress line, and the session stopped in
the middle of its task. The turn now sends one continuation prompt that asks
the model to go on from where it stopped and not to repeat finished tool
calls. If that step fails the same way, the turn ends with an error, which the
existing turn retry takes. Accepted workspace changes are kept.

### Workflow scripts run on Node 26

On Node 26 the permission model also limits the network, so a workflow script
could not reach its own loopback endpoint: every script node that called
`setResult` or a tool failed with `fetch failed` (`ERR_ACCESS_DENIED`), and
only scripts that reported through their final stdout line or exit code were
unaffected. The runner now passes `--allow-net` where
the worker's Node has that flag, so a script reaches the network on Node 26 as
it does on Node 24, as documented. Node 26 prints an experimental-flag warning
on the script's stderr.

### A dead Copilot runtime is not reused

When a worker's Copilot runtime process dies during a turn (an OOM kill, for
example), the turn now ends within seconds with a connection-closed error
instead of waiting for the 300 s inactivity watchdog (#329). The worker logs the
runtime's pid, exit code, signal and the warm sessions on it, counts the exit on
the new `pilotswarm.copilot_runtime.exits` metric, and removes the dead client
from its pool. The turn's warm session is dropped at once, and any other warm
session that ran on that runtime is dropped at its next turn, spawn or workflow
capture. The turn's partial local state is not committed
(`session.snapshot_unpublished { reason: "transport_loss" }`), so the existing
connection-closed retry starts a fresh runtime and, with a versioned session
store, resumes from the last committed snapshot, on any worker. A lost first
turn is retried as a fresh conversation, not as a lossy hand-off. Before, the
retry reused the dead warm session until its retries ran out and it fell back
to a lossy hand-off. The turn after a stopped first turn also starts fresh on
any worker; before, a worker without the stopped turn's local files reported a
false lossy hand-off. A turn recorded by an older worker, or a failed read of
the turn records, still takes the lossy hand-off.

A disposed or not-connected Copilot connection, and a Copilot session the SDK
marked disconnected, now take the same retry instead of the generic error retry.
A provider error that only quotes that wording is not treated as a loss.

A legacy dehydrate, checkpoint or idle eviction no longer writes local session
files that hold a turn that never committed: the store keeps its last commit.
A refused dehydrate records `session.snapshot_unpublished { reason: "dirty_turn" }`.

A tool call in flight when the runtime dies is not awaited, and the retry runs
the turn again, so tool effects are at-least-once. A worker tool's `turnSignal`
is aborted at the loss, and the inline control tools stop before their next
external step: sub-agent and agent-session management, cross-session messages,
model and context changes, the `check_agents` memo and the canvas writes. The
Workflow tools are not fenced yet.

The binding to the runtime process uses Node's experimental `child_process`
diagnostics channel. If a client start binds no runtime, the worker warns once
and counts `outcome="unclaimed"`; that client runs unwatched, as before.

### A migration's session settings end with it

CMS migrations 0036 and 0070 set a 5 s `lock_timeout` for the whole database
session, and the runner applies every pending migration on one connection. When
either ran in the same upgrade as 0088, 0088's index build failed with
"canceling statement due to lock timeout" if any older transaction was open in
the database. The connection also went back to the catalog's pool with the 5 s
limit. The runner now records the connection's settings before the first
migration and puts back any a migration changed, so a migration's settings no
longer reach later migrations or the pooled connection, nor the bookkeeping row
of a migration that runs as separate steps. Settings that the pool's own connect
hook made are kept; a setting the connection inherited (from its startup
options or the server configuration) is reset rather than pinned, so a later
configuration reload still reaches it.

### Portal: the Workflow definition delete button is on the Workflow line

In the portal's Definition view, the `Delete…` button sat on the wrapping revision
info line and could drop onto its own row at phone width. When a latest Workflow
status line is shown, `Delete…` now sits at the right end of that line; when no
Workflow exists yet, it stays inline on the revision info line with single-line
text truncation, keeping its 44 px touch target on narrow screens. No upgrade
action beyond deploying the portal.

## 0.8.18 — 2026-11-25

No CMS migration and no session orchestration or Workflow controller version change.

### System agents and session regeneration start again when an agent name has two copies

- Since 0.8.16, a session without native tasks failed at turn start on a deployment where one agent name is in two
  enabled packages, for example a shared package and a user's own copy of it:
  `Invalid customAgents: custom agent "<name>" is defined more than once; custom agent names must be unique`. The
  sessions without native tasks are the system agents and the `regen-distiller` and `agent-tuner` sessions. So no
  system agent could run a turn and no session could be regenerated. After three attempts the turn was dropped, and a
  system agent's cron did not fire again.
- Cause: these sessions got the worker's whole agent list as the Copilot SDK's `customAgents`. The list holds every
  loaded copy of a name: a deployment agent, a shared package and each user's private package. Copilot runtime 1.0.112
  refuses a list that repeats a name; runtime 1.0.83 accepted it.
- These sessions now get an empty `customAgents` list. The runtime's `task` tool is excluded for them, so the runtime
  never used the list: PilotSwarm binds a session to its agent and starts agents with its own tools. The runtime
  process of such a session also no longer receives every loaded agent's prompt and MCP server settings. Sessions with
  native tasks are unchanged.
- After the upgrade, restart a system agent whose cron stopped (`restartSystemSession`).

## 0.8.17 — 2026-11-24

No CMS migration and no session orchestration or Workflow controller version change.

### Workflows: back to the 0.8.14 rule

- Base V2 rule 11 and the paragraph a session gets while Workflows are off are back to their 0.8.14 text. Rule 11 no
  longer sends mechanical, repetitive or prescriptive work to a Workflow or asks the user to turn Workflows on. The
  paragraph again says: when the user asks for a Workflow, call `enable_workflows`; when one would suit the task,
  suggest it in one sentence and ask. This reverts the consent wording of 0.8.15 and 0.8.16 (PRs 355, 363 and 366).
  On a 0.8.16 test cluster, a real model asked the user to turn Workflows on for "a dad joke every 40s", then answered
  "no workflows" with "I can't automate this" instead of using `cron`.
- The `workflow-decision` and `workflow-schedules` skills and their pointers from 0.8.15 stay.

## 0.8.16 — 2026-11-23

No CMS migration and no session orchestration or Workflow controller version change.

### Copilot SDK 1.0.34 and runtime 1.0.112

- Pin `@github/copilot-sdk` 1.0.34 and `@github/copilot` 1.0.112 exactly in the
  published SDK and HorizonDB-store manifests and in the lockfile. The SDK starts
  its own bundled runtime; `getStatus()` reports version 1.0.112 and protocol 3.
  This is the last `@github/copilot-sdk` release; the renamed 2.0.0 package is out
  of scope.
- Remove the obsolete postinstall rewrite of `vscode-jsonrpc/node` and retire the
  `snippy` request shim. SDK 1.0.34 uses `vscode-jsonrpc` 10, whose exports no
  longer contain `node.js`, and runtime 1.0.112 no longer sends `snippy`. The
  request handler remains only for explicitly opted-in tool-catalog overflow.
- Treat stricter runtime input and session ownership as fail-closed behavior:
  reject duplicate external tool names and invalid catalog options, combine tool
  allow and deny lists, keep new runtime-only built-ins out of PilotSwarm, and
  give title-summary and context-distillation sessions no tool access. Add
  real-runtime coverage for 1.0.83 session resume, concurrent ownership and
  recovery after an unclean worker stop. Preserve pre-upgrade Workflow grants
  for the seven native tools whose schemas changed only in descriptions,
  activate Workflows from a bound agent's package declaration, and synchronize
  steering handoff before a blocked tool releases.
- Do not save the result of a turn that a worker shutdown cut. SDK 1.0.34 aborts
  each session when its client stops, and the aborted model run can return as
  completed ("(no response)"). That result was saved, so the next attempt
  adopted it instead of running the turn again: the client got the wrong answer
  or waited until its timeout, and a workspace session never got the
  partial-changes note. A model run that returns after its worker began
  shutting down now fails its attempt before the turn result is written back or
  committed. Events already recorded and tool effects remain. The
  workspace-moves test M3b reproduces the cut deterministically.
- Do not save a turn that the worker's drain cancelled either. During a
  graceful shutdown the runtime cancels a turn still running at the end of the
  drain budget; runTurn saved it as `cancelled`, the worker then released its
  workspace as idle, and the next worker adopted the saved `cancelled` result
  and never ran the turn again (the workspace-moves M4 failures: "the cut turn's
  session was not released", or a 240 s wait). A cancellation seen once the
  worker's runtime generation drains is now a cut: runTurn checks for it
  before each model send, before the CMS writeback and before the snapshot
  commit, and from that check on writes back and commits nothing; neither the
  idle release nor the eviction sweep releases that session. A model request
  or write already started when the cancellation lands is not undone. A lock
  steal outside a drain is unchanged. The workspace-moves test M4b forces the
  race.

### Workflows off: a request for a Workflow is the user's agreement

- Base V2 rule 11 and the paragraph a session gets while Workflows are off now say that a user who asks to build, save,
  start or change a Workflow has already agreed: the session calls `enable_workflows` at once. A repeated task that
  names no Workflow is not such a request: it still gets a one-sentence suggestion and a question first, which rule 11
  marks as an exception to rule 7.

### CI: the Azure runner and the release gate

- **`/test all` and Create release run live HorizonDB coverage again** (providers `all`): the complete PostgreSQL
  baseline plus the additive HorizonDB coverage, on the Azure runner. Create release signs in to Azure before its gate,
  and again after publication, before the deployment.
- **OS updates no longer cut a running job.** The runner machine's updater never restarts the runner, Docker or
  containerd, and skips the daily update while a job runs. `maintenance.sh` installs updates and reboots only while no
  job runs. The job hook waits for an update in progress, and after a job removes every container and the runner
  account's files in `/tmp`.
- **The runner identity's role grants are code.** `manage.mjs grant` applies Contributor and Role Based Access Control
  Administrator on the stamp's resource group, and Reader on the HorizonDB location when the stamp uses HorizonDB
  (`roles.bicep`, `roles-horizondb.bicep`). It prints the object ID for `AZURE_DEPLOY_PRINCIPAL_OBJECT_ID`.

## 0.8.15 — 2026-11-22

No CMS migration and no session orchestration or Workflow controller version change.

### Azure deploy: Microsoft Entra ID sign-in for the AKS cluster

- **New stamp setting `AKS_ENTRA_ID_AUTH`.** With `true`, callers of the cluster's API (kubectl, flux) sign in with
  Microsoft Entra ID, and Azure role assignments on the cluster decide what they may do. New stamps have it on. An env
  file without the key keeps its cluster as it is. In GitHub Actions the value can come from the deploy environment's
  variable of the same name.
- **Why.** Some tenants refuse to create or update an AKS cluster without it (Azure Policy). The deploy then fails at
  `base-infra bicep`, and its diagnostic line now says "Azure Policy refused a resource".
- **Upgrade note.** Turning it on is one-way: AKS cannot turn Entra ID sign-in off again on a cluster. The deployment
  principal gets the role Azure Kubernetes Service RBAC Cluster Admin from Bicep. People who use kubectl need a role on
  the cluster and `kubelogin`. Pods and service accounts in the cluster are not affected.
- **Deploy.** The `rollout` step rewrites its kubeconfig with `kubelogin` to use the Azure CLI's sign-in, and waits for
  the identity's role before it calls flux. It needs the `kubelogin` tool; the deploy Action installs it.

### CI: jobs that need Azure run on a runner in Azure

- The workflows that deploy, release, provision the CI database and run live HorizonDB tests now run on one
  self-hosted runner machine in Azure and sign in as its managed identity (`azure/login` with `auth-type: IDENTITY`).
  No workflow trades a GitHub token for an Azure sign-in any more. A job hook on the machine accepts only these
  workflow files from `main`. Setup: `deploy/providers/azure/ci/runner/README.md`; the whole picture:
  `.github/CI-TOPOLOGY.md`.
- The **Manage Azure CI runner** workflow is gone. An operator sets the machine up with
  `deploy/providers/azure/ci/runner/manage.mjs`.

### Opt-in CORS for the REST API

- **`PORTAL_API_CORS_ALLOWED_ORIGINS`** (new portal setting, off by default): a JSON array of exact HTTPS origins that
  browsers may call `/api/v1` from. Static pages, legacy RPC and WebSockets are not covered. Preflight requests need no
  token; actual requests keep authentication, roles and ownership checks. Cookies and other browser credentials are
  never allowed. An invalid value stops the portal at startup with an error that names the setting. See
  "Cross-origin REST API clients" in `packages/app/README.md`.

### Workflow skills for Decision states and schedules

- **`workflow-decision`** (new skill): when to use a `decision` state instead of an `agent` or a `script`, and when to
  call the `decide` tool instead. It covers the `choice`, `noul` and `score` routes, `confidence` and `uncertain`,
  `input` and `timeoutSeconds`, and what Save and Start need: an eligible Cluster Decision Default, which an
  administrator sets in Admin Settings or with `set_model_default` scope `cluster`, purpose `decision`. Pitfalls and two
  compiled examples: classify and route, and a `noul` guard before `approval`.
- **`workflow-schedules`** (new skill): several fire times in one Workflow. It covers offsets from Start (+1h, +1h30m,
  +24h) as a carried list and a wait whose `seconds` is a binding, and clock times with `at:` (several a day, weekly,
  monthly, time zones and daylight saving). It also covers an interval with a stop, the bounds (30 days per wait, the
  visit budget, the run deadline) and when `cron` or `cron_at` still fits. Two compiled examples.
- **Pointers.**
  - `workflow-authoring` points a `decision` state to `workflow-decision`, in place of the `workflows.decision.available`
    sentence.
  - The Workflow guidance names `workflow-decision` with the other skills and adds "Several fire or clock times:
    `workflow-schedules`." The clock-wait line now ends "(also weekly or monthly)".
  - The `cron` and `cron_at` hint names `workflow-schedules`. Its variant for sessions with Workflows off says that
    several fire times fit one Workflow too.
  - Every guidance budget is unchanged.
- **Workflows for mechanical work.**
  - Base V2 (rule 11) sends mechanical, repetitive or prescriptive work (a repeated or scheduled check, the same steps for
    each item, a fixed procedure with waits) to a Workflow. If Workflows are off, the model says so and asks the user to turn them on.
  - The paragraph a session gets while Workflows are off now says this first. It still calls `enable_workflows` only
    after the user agrees.

### Agent `decide` tool

Every agent can ask a Decision model one typed question during its turn: `decide` takes the Workflow Decision node's
`choice`, `noul` or `score` question (the same validator and reserved labels), optional JSON `context` (64 KiB at most),
an optional `minimum_probability`, `model` and `timeout_seconds` (default 30, at most 120), and returns the Decision
node's own answer object plus `model_source`, `usage` and `latency_ms`. Failures are coded
(`decision_model_unavailable`, `invalid_input`, `budget_exceeded`, `forbidden`,
`unavailable`, `timed_out`, `cancelled`, `invalid_output`, `execution_failed`) and say whether a retry can help. An
explicit `model` must be a live shared Decision model (it never falls back to the default); without one the tool uses
the Cluster Decision Default.

- The tool and the Decision node run one shared core (`executeDecisionCall`): budget admission, the provider pin, one
  provider call, the confidence policy and the inference ledger. A parity test requires byte-equal output.
- The model is resolved when the tool is called, from the CMS (cached for at most 5 s): the `model` argument if it is a
  live shared Decision model, else the Cluster Decision Default. No prompt text states availability.
- Every call is admitted against the budget and ledgered once under `decide:<session>:<tool call id>`, with the
  session's agent and purpose `Agent decide tool`; system sessions are charged as `system`. At most 20 calls per turn.
- Reach: every session with the system tool layer; a `tools` ceiling or a Workflow state's `tools:` removes it unless
  it names `decide`; never the regen distiller, native tasks or Workflow scripts; Workflow
  test runs intercept it. `decide` is a reserved tool name. Without an eligible Cluster Decision Default (and no
  `model` argument) it answers `decision_model_unavailable` and makes no Decision provider call. A worker with no CMS
  provider store has no Decision models and does not declare `decide`.
- A turn's Stop (or its end) cancels a call in flight; `timeout_seconds` bounds the whole call. A refusal before the
  claim (arguments, model, budget, cap, stop or deadline) makes no ledger row. A stop or deadline seen after the claim
  but before the request is sent skips the request; the claim is then settled with unknown usage (best effort, as
  every settlement). Stopping a request already sent cancels the wait, not the request.
- Qualified live against Microsoft Decision 1.1 (`ps-decision-1-1`) for `choice`, `noul` and `score`, through the
  tool's handler and through a real worker turn; the recorded bodies are unit-test fixtures
  (`PS_DECISION_LIVE_RECORD=1 npm run test:live:decide` re-records them).

### Fixes from the 0.8.14 CHK rollout

- **`set_model_default` takes a `purpose` on MCP and the agent tool.** The Cluster Decision Default could be set from
  the portal and the HTTP API, but not from the MCP tool or the Token Manager's in-session tool. Both now take `scope`
  (`cluster` or `user`, as before) and an optional `purpose` (`chat`, the default, or `decision`), listed in one SDK
  table (`MODEL_DEFAULT_PURPOSES`) that names each purpose's setter per scope, so a later purpose is one entry plus its
  setter, and a scope a purpose has no setter for is refused. `scope: cluster, purpose: decision` sets the
  Cluster Decision Default (administrators only) with the management client's rules: an exact shared Decision model
  `provider:model` that the provider's type declares and its credential can serve, both provider and model or neither
  to clear it, and no reasoning or context, checked in the management client's order against the provider rows at the
  time of the call. `scope: user, purpose: decision` is refused before any write. Storage, the management client, the
  HTTP API and the portal are unchanged. The provider surface parity test covers both tools.
- **The Workflow guidance no longer states Decision availability.** A session's system message carried the worker's
  cached Decision capability ("Decision nodes are unavailable ..." or "... available with default ..."), and a warm
  session is not rebuilt, so a session started before the Cluster Decision Default was set kept saying Decision was
  unavailable. A prompt built by this release carries one static line instead: "Save flags and Start refuses Decision
  states without an eligible Cluster Decision Default." Both already read availability live. The worker no longer
  passes a Decision capability to the session manager.

## 0.8.14 — 2026-11-21

**Upgrade: stop every worker, the portal and the MCP server, deploy, then start
them. Do not roll the workers.** New Workflow runs start at Workflow controller
1.2.0, and a worker of 0.8.13 does not have it. Session orchestration stays
1.0.86. CMS migrations 0097-0102 run when the first new worker starts. To upgrade:

1. Stop every worker, the portal and the MCP server, and wait until none is
   left.
2. Deploy the new images.
3. Start the workers, then the portal and the MCP server.

Never reset data. Workflow Decision stays off until an operator adds a
`decisionModels` catalog entry and an administrator sets the Cluster Decision
Default; everything else works as before without them. For rollback, see the
Decision notes below: keep migrations 0097-0102 and their data.

### Workflow Decision catalog and accounting (migrations 0097-0102)

Workflow Decision is optional and disabled unless the model catalog declares an
eligible `decisionModels` entry **and** an administrator configures a shared
Cluster Decision Default. Decision models never enter chat model pickers,
chat defaults, or first-model fallback. A catalog-only deployment remains a
normal chat/Workflow deployment; a Decision default read or model-list failure
is fail-closed for Decision only and does not remove ordinary Workflow support.
Usage reports add Decision inference operations to token totals, keep `turns`
and `sessions` chat-only, and expose `operations` plus
`unknownUsageOperations` so an omitted provider usage block is visible rather
than counted as zero-token evidence. `turnTokens` keeps portal Tok/turn chat-only
instead of dividing Decision operation tokens by chat turns.

The release applies six additive CMS migrations after the outcome-retention migration 0096: **0097** creates
`provider_inference_operations` and unifies usage reporting; **0098** adds the
Cluster Decision Default columns and setter; **0099** lets Workflow test runs
intercept the existing `decision` operation; **0100** gives provider rows an immutable ID;
**0101** adds `latency_ms`, the provider call's own duration, to each inference operation.
**0102** makes the Cluster Decision Default count as provider routing: deleting the provider it names is refused
(`PROVIDER_IN_USE`), and clearing that provider's routing also clears the Decision default (`decisionDefault`).
New live Decision runs pin the provider row ID (0100) at Start and use it for claims and settlement.
Existing runs are not backfilled by provider name. 0097-0102 run on startup before a worker is used. The catalog is deployment configuration; the runtime provider instance and Cluster Decision Default are CMS/admin configuration and therefore must be reconciled independently after the catalog rollout.

**Upgrade:** if upgrading from 0099, stop new Starts and drain live Decision runs
and outstanding claims before stopping the old workers. After 0100, a new worker
returns `invalid_input` for a live Decision without a stored provider binding.
Deploy the type catalog first so it contains the
qualified Foundry Decision provider type and separate `decisionModels`. Start
the workers to apply 0097-0102, then the portal and MCP server. In Admin
Settings, create or verify the shared runtime provider and its credential, select
an eligible Decision model as the Cluster Decision Default, and verify that the
Decision capability is available and the separate `/api/v1/models/decision`
catalog is nonempty. Live Microsoft Foundry qualification remains `NOT_RUN`;
synthetic protocol/fixture tests do not prove endpoint or RBAC behavior.

**Rollback:** stop new Starts and drain or stop live Decision runs. Keep 0097-0102
and their data in place; do not down-migrate. The 0099 worker supports controller
1.2.0, but its 12-argument claim returns false for `decision` on 0100. That worker
reports `execution_failed` ("already claimed") without sending the inference
request. This message does not prove a duplicate. Clear the Cluster Decision
Default to disable Decision authoring. Before restoring an image without Decision
support, give every catalog entry a `models` array (`"models": []` is enough) or
remove it: that release cannot load an entry without one. Rollback does not establish live provider qualification.

### Workflow controller 1.2.0

New Workflow runs start at 1.2.0, which supports Decision states. The released
1.0.0 and 1.1.0 handlers stay frozen and registered so their executions can
replay unchanged. At continue-as-new, a running Workflow moves to 1.2.0 and
keeps its stored admission version. Script effect starts keep the same input
as in earlier releases.

**Upgrade:** stop all old workers before starting the new workers.
**Rollback:** before restoring workers that lack controller 1.2.0, drain or stop
both runs awaiting a 1.2.0 start and executions already on 1.2.0. The stored
admission version alone does not identify a run that moved at continue-as-new.

### Other changes in this release

These changes came with the Decision work but also apply without a Decision.

- **Admin Settings asks no key for `foundry-wif`.** The portal's copy of the
  workload-identity rule (`providerTypeUsesWorkloadIdentity` in
  `packages/app/ui/core`) now names `foundry-wif` as well as `anthropic-wif`,
  as the SDK rule already did. Adding a `foundry-wif` provider shows "Use the
  Workload Identity configured in the worker" instead of a key field, and the
  provider offers no "Update key".
- **A repeat of the same publish, publish-and-start or start is replayed
  before the Decision catalog check.** `applyWorkflowUpdate` reads the stored
  receipt for the operation id and a hash of the request before it checks the
  revision against the Decision catalog again. When that operation id was
  stored for the same request, the call returns the original result, even if
  the Cluster Decision Default changed in between. An operation id already
  used for a different request is refused with `OPERATION_CONFLICT`. A `start`
  on a deleted Workflow that has no Decision is refused with `WORKFLOW_DELETED`
  before the receipt is read.
- **A repeated Workflow test reuses its test bench.** A repeated `test` call
  with the same operation id uses the definition, revision and `expect` that
  its bench already claimed, not the current default revision. A repeat that
  names another revision or `expect` is refused with `WORKFLOW_EXISTS`, and
  nothing is tested.
- **A runtime provider resolves only the models its type lists.**
  `resolveProviderCredential` gives no credential for a model name that the
  model-providers file does not list under the provider's type. Before, it did
  not check that the type lists the model: an unlisted model name still
  resolved when the type was known and the instance had the credential and
  endpoint that its type needs.
- **The worker keeps a cluster default model only when a shared provider can
  run it.** `buildRuntimeRegistry` keeps the configured cluster default only
  when it is a chat model that a shared provider instance resolves. Otherwise
  the worker uses the first shared runtime model. Before, any default whose
  provider name matched a runtime provider was kept.

## 0.8.13 — 2026-11-20

**Upgrade: stop every worker, the portal and the MCP server, deploy, then start
them. Do not roll the workers.** New sessions start at session orchestration
1.0.86, and a worker of 0.8.12 does not have it. Such a worker that picks up a
1.0.86 session gives it back and tries again, and after 10 tries the session
fails. To upgrade:

1. Stop every worker, the portal and the MCP server (scale them to zero; on the
   GitOps path, suspend the Flux Kustomization first) and wait until none of
   their pods runs.
2. Deploy this release.
3. Start the workers, then the portal and the MCP server.

The commands are the ones for 0.8.11 in `deploy/scripts/README.md`
("Upgrading to this release: stop, deploy, start").

CMS migrations 0095 and 0096 run when the new release starts. Migration 0095
widens the canvas slot checks to 1-10 on `session_canvases`,
`canvas_live`, `canvas_share_links` and `canvas_kv`. Existing rows are
unaffected. **Rollback:** never roll the database back below 0095 once a slot
from 6 to 10 is in use; older code refuses those slots cleanly. A session at
1.0.86 does not run on 0.8.12.

**Session orchestration 1.0.86.** New sessions start at 1.0.86, and every
session moves to it at its next continue-as-new. 1.0.85 is frozen as 0.8.12
shipped it and stays registered for histories recorded on it. 1.0.86 carries
the workspace choice of a spawned child (see "Workflow workspace inheritance"):
when the orchestration creates the child, it applies the four `workspace`
values, and a sub-agent of a Workflow agent step is told that attached
workspace folders are shared. Both change what a spawn passes to its
activities, so they have their own version: a 1.0.85 history replays with the
inputs it recorded.

### Ten canvas slots

Every session now has canvas slots 1-10 (was 1-5) for `draw_canvas`,
`update_canvas`, `show_canvas`, `read_canvas`, `canvas_kv` and
`publish_canvas_app`, in the portal's canvas picker, Master of Agents, share
links and saved views. Slot 6-10 artifacts are `canvas6.html` to
`canvas10.html`. The limit is one constant in `pilotswarm-sdk/api`
(`CANVAS_SLOT_MAX`, `canvas-slots.js`).

A slot outside 1-10 in an event, tick, live-plane row or saved layout is now
dropped instead of being shown as slot 1. Lookups of a slot's latest draw scan
60 events instead of 30.

While a rollout is in progress, a worker of 0.8.12 refuses slots 6-10 with its
own error, and a portal tab opened before the upgrade shows a slot 6-10 draw as
slot 1 until it is reloaded.

### Finished Workflow cleanup

A finished live Workflow now saves its complete terminal result under the
owning session before its run ends. The Sweeper can then clean the terminal
Workflow session after the same grace period used for completed sub-agents.
The full output, redacted error, status and pinned definition identity remain
available through the owner's child outcomes after the Workflow session is
gone. Active runs, drafts and definition test benches keep their existing
recovery and retention rules. CMS migration 0096 removes owner-owned outcome
rows when the owner itself is deleted.

### Workflow workspace inheritance

A Workflow now captures one workspace choice at Start. Omit `workspace` to
inherit the parent session's effective workspace and default folders; pass
`{ root, folder?, extra? }` to choose another workspace while keeping the
captured defaults; pass `null` for no workspace record while keeping the
captured defaults; or pass `"none"` to remove both the record and defaults.
Scripts, agent nodes, continued visits and their ordinary sub-agents use the
same pinned choice. Real-agent test runs use `"none"`. Workflow nodes cannot
change it with `set_session_workspace`; select the checkout before Start. An
older Workflow keeps its legacy workspace behavior.

**A person's Start needs the session's default folders on record.** A turn
records them when it begins, even when the session has none. So a person's
Start (the portal, the API or the MCP server) on a session that has not begun
a turn on this release is refused with `400 WORKFLOW_COMMAND_INVALID`: "Send
one turn in the session, then start it again." Nothing is started. Send one
message in the session, then start again. This also covers a session of
0.8.12 with no default folders: 0.8.12 recorded them only when there were
some. `workspace: "none"` skips the check, because it asks for no workspace
and no default folders. A Workflow that an agent starts in its own turn is
not affected.

`spawn_agent` uses the same four values: omitted inherits the parent's record
and folders; an object selects a record and keeps deployment defaults; `null`
clears only the record; and `"none"` clears the record and defaults for that
child and its descendants unless a later child explicitly passes `workspace`.

### Workflows write to the canvases of the agent that started them

**Rollout: finish rolling out the workers before you rely on this.** A worker
of an older release refuses a script's canvas calls, and that script step
fails. A Workflow started before the upgrade keeps its captured tool grant and
never gains the canvas tools; start a new one.

A Workflow script can call `draw_canvas`, `update_canvas`, `show_canvas`,
`read_canvas` and `canvas_kv` (every operation) with `callTool`. A Workflow has
no canvas of its own, so a script must name its target: `session_id: "parent"`
(the agent that started the Workflow) or the id of an agent above it. `slot`
works as it does for agents: 1-10, and slot 1 when it is left out, which is
usually the parent agent's main canvas. Agent steps and their sub-agents reach
the same canvases with `session_id: "parent"`.

- `session_id: "parent"` is a new target for every canvas tool and every
  session. Inside a Workflow (a script, an agent step or its sub-agent) it is
  the agent that started the Workflow; elsewhere it is the direct parent.
- The script context gains `parentSessionId`.
- Script writes name the Workflow session as the writer. The `canvas_kv`
  principal is `{ kind: "agent", sessionId: <workflowSessionId> }`.
- For the five canvas tools, a result whose text is a JSON object reaches the
  script as that object; other text is a string. A `canvas_kv` store error that
  a script catches starts with its code, for example `CONFLICT: ...`.
- The 100 ms minimum between ticks is now kept per target and slot for every
  writer on a worker (it was per turn). A script's tick waits for its turn; an
  agent's tick that comes too early is still refused.
- In a Workflow test, a script's canvas call takes a fixture like any tool and
  draws nothing.
- Only the system canvas tools are captured for a script. An MCP or package
  tool whose name, leaf name or `mcpToolName` is a canvas tool name is not.

New refusals (`<id8>` is the first 8 characters of the session id):

| When | Message |
|---|---|
| `"parent"` from a session with no parent | `session_id "parent": this session has no parent agent.` |
| Any writer names a Workflow session (a draw there used to succeed where nobody could see it) | `session_id <id8> is a Workflow, and a Workflow has no canvas. Use session_id "parent" to write to the agent that started it.` |
| A script call without `session_id` | `A Workflow script must name a canvas: pass session_id "parent" (the agent that started this Workflow) or the session id of an agent above it.` |
| A script calls `publish_canvas_app` or `find_canvas_app` (Save warns with `WORKFLOW_TOOL_LIVE_SESSION`, Start refuses with `WORKFLOW_TOOLS_UNAVAILABLE`; both codes are unchanged, and this replaces the "needs a live agent session" text) | `Canvas tool '<name>' cannot run in a Workflow script.` |
| Start, when the starting agent cannot use a canvas tool that a script names (code `WORKFLOW_TOOLS_UNAVAILABLE`) | `Canvas tool '<name>' is not available to this Workflow: the agent that starts it cannot use it.` |

**Agent steps do not read canvas data that a person typed.** Inside a Workflow
agent step and its sub-agents:

- `canvas_kv` `get` and `list` see only rows that agents wrote. A row that a
  person or a share link wrote, or an older row with no writer, is "not found"
  to `get` and is left out of `list`. The `list` cursor is always the key of a
  returned row. Under heavy write churn, `list` can return an error that asks
  you to call it again. If the session lineage cannot be read, `get` and `list`
  return `could not verify the session lineage: ...`.
- `read_canvas` returns a document only when it is the last `draw_canvas` on
  that slot; otherwise it asks for a redraw.

Scripts, and readers outside agent steps, are unchanged. A script may pass what
a person typed to an agent step as input.

**Behavior change for every caller: `draw_canvas({ fromArtifact })`.** A source
artifact that is not valid UTF-8 is now refused, and nothing is drawn:
`artifact <f> is not valid UTF-8 text; nothing was drawn. Save it as UTF-8 and
draw again.` Before, it was drawn with U+FFFD replacement characters.
`expectedSha256` and the result's `source.sha256` are the source artifact's own
SHA-256 (its `sha256`); for a valid UTF-8 source this is the same value as
before.
### Session list

**Workflows first; finished children under "Terminated".** In the portal and
the TUI, every list of a session's children shows its Workflows first, then
its other sub-agents. Children that have finished (completed, cancelled or
failed) move under one "Terminated" row at the end of that list, at every
level. The row says how many failed, and has the same `[+N]` badge as every
other parent row. Closed, N counts every session it holds, for example
`Terminated · 1 failed [+8]`. Open, N counts the sessions it still hides
(under a collapsed session, say); with none hidden, it has no badge.
It starts closed. Click or tap it to open or close
it (on a phone and in the Master of Agents picker too), or press `+` and `-`
in the TUI; opening it does not change the chat. Each session's row stays
open or closed as you left it, also after a reload. When you choose a session
inside a closed Terminated row (a click, the keyboard or a link), or the
session you are looking at finishes, the rows that hold it open. If you then
close such a row, it stays closed, and the chat keeps that session.

**Exact session ranges for bulk actions.** In the portal, Shift-click ranges from the last chosen visible row. Ctrl/Cmd-click sets the range anchor; keyboard, deep-link or filter navigation replaces a stale anchor with the currently highlighted row. Parent/child normalization keeps only one side of a family, so a bulk action cannot receive both an ancestor and its descendant. Synthetic "Terminated" rows are never range members or bulk targets.

**Full names in the desktop session list.** The portal's desktop list no longer cuts a name with "…": a row shows the full name, then the Workflows mark, the Workflow's state, the `[+N]` badge, the pause and timer marks and the context %, and the list scrolls sideways when a row is wider than the column (a sideways swipe never moves it up or down).

### Composer file attachments

The portal composer's paperclip and drag-and-drop now take any file, for
example a `.tar.gz`. PNG, JPEG, GIF and WebP images still upload as images,
with the same limits and thumbnails. Any other file uploads as a session
artifact, and Send or Steer puts an `artifact://<session>/<filename>`
reference for it at the start of the message.

- The composer creates artifacts create-only, on both the filesystem and Blob
  stores. If the name is taken, it retries a few times with a new name. The
  Files pane still overwrites, as before.
- A file over the server's text or binary limit is refused before the browser
  reads it.
- Drafts, the cursor, staged images and upload status survive creating,
  hydrating and switching sessions. Send, Steer and edit wait for uploads that
  are still running.
- Dropping or pasting a file while editing a message stays in the portal. The
  browser no longer opens the file.
- The file name the model sees is cleaned up. The `artifact://` reference keeps
  the exact name.

### System-session sharing

A system session tree now follows the deployment's policy. Its visibility
cannot change, and no new share can be added. Existing shares can still be
revoked. Ordinary sessions are unchanged.

- Changing visibility or adding a share on a system tree returns
  `409 SYSTEM_SESSION_PROTECTED`. The catalog, the management client, the
  portal (REST and legacy RPC) and MCP all return it. A caller who is not
  allowed, or a session that does not exist, still gets 403 or 404 first.
  Every refusal is written to the audit log.
- `getSessionAccess` has a new `systemVisibility` field: `read` or `admin` for
  a system tree, otherwise `null`.
- The portal's Access tab shows a system tree's effective policy instead of
  the visibility choices. Stored shares show as inactive, and there is no Add.
  A Remove can be undone until Apply.
- In the TUI, share and visibility actions use the root's access (a child
  follows its root). On a system tree they only allow revoking.
- MCP errors now carry `code` and `status`.

No schema, migration or orchestration change.

### CI

- `/test all` on a PR and the **Create release** gate run the complete
  PostgreSQL baseline only, while CI cannot sign in to Azure. Live HorizonDB
  coverage is paused, so this release is qualified on the baseline. The note
  in `.github/CI.md` has the undo steps.
- GitHub Actions are pinned to full commit SHAs.

## 0.8.12 — 2026-11-15

**Upgrade: stop every worker, the portal and the MCP server, deploy, then start
them. Do not roll the workers.** New sessions start at session orchestration
1.0.85 and new Workflow runs at Workflow controller 1.1.0; a worker of 0.8.11
has neither. **This is a safety requirement: stop every worker before starting
the new release.** A worker of an older release that runs alongside this one
silently ignores `grant` and `requiredTools`, and can give an agent step more
tools than its definition allows. Nothing else guards against it: the stored
Workflow format keeps its version. CMS migrations 0090, 0091, 0093 and 0094 run when
the new release starts: 0090 adds the nullable column `carry_snapshot` to
`workflow_node_executions` (no backfill), 0091 adds the `workflow_approvals`
table and lets a test run intercept an approval state, 0093 adds the function
`cms_update_session_title_if_unlocked`, and 0094 replaces the bodies of
`cms_create_session` and `cms_create_workflow_session` (no table change, no
backfill). To upgrade:

1. Stop every worker, the portal and the MCP server (scale them to zero; on the
   GitOps path, suspend the Flux Kustomization first) and wait until none of
   their pods runs.
2. Deploy this release.
3. Start the workers, then the portal and the MCP server.

The commands are the ones for 0.8.11 in `deploy/scripts/README.md`
("Upgrading to this release: stop, deploy, start").

**Rollback.** A rollback to 0.8.11 ignores `grant` and `requiredTools` on
revisions saved with them: their agent steps then run with the 0.8.11 tool set.
0.8.11 refuses to save a revision that uses them. A Workflow run that continued
as new on controller 1.1.0, like a run started at 1.1.0 and a session at
1.0.84, does not run on 0.8.11.

**Session orchestration 1.0.85.** New sessions start at 1.0.85, and every
session moves to it at its next continue-as-new; 1.0.83 and 1.0.84 are frozen
and stay registered for histories recorded on them. 1.0.84 changes
`spawn_agent` (see "Tools for children and agent steps"). 1.0.85 passes a
spawn's title lock to the child (see "Session titles").

**Workflow controller 1.1.0.** New Workflow runs start at controller 1.1.0,
which adds `carry` and `approval` states (below). 1.0.0 stays registered: a run
admitted at 1.0.0 starts there and moves to 1.1.0 at its next continue-as-new,
as a session moves to the latest orchestration. It keeps its admission version,
so it never uses carry or approval. Its controller code and deterministic helpers
are now frozen in `workflow/controller_1_0_0/`, separate from live
`workflow/controller/`, with explicit registry dispatch and replay/hash
coverage. The existing frozen session orchestration 1.0.83 is also hash-pinned.

### Workflow script tool results

**Large tool results reach Workflow scripts instead of becoming a CLI
temporary-file notice (FB-079).** Workflow script tool sessions disable the
CLI's large-output substitution; agent sessions are unchanged. Each script
tool result is limited to 1 MiB of serialized UTF-8 JSON. A larger result
fails the call with its size and the limit, rather than replacing its data.

**Artifact pages now identify the next byte offset and the end of the file.**
Inline text and base64 `read_artifact` responses add `eof` and `nextOffset`
(`null` at EOF). The existing `truncated` field is unchanged: it means the
response is not the whole artifact, so it can remain true on the last page.

### Session titles

**A title given at spawn time is kept.** `spawn_agent(title=...)` locks the
child's title by default when the title is not empty, so automatic summaries no
longer replace it. Pass `lock_title=false` to let summaries rename the child.
Named agents keep their display-name prefix. A 1.0.84 session that calls the
shared `spawn_agent` tool after the upgrade gets the new locked-title default,
because the tool runs in activity code that every version shares. Only spawns
queued through the frozen orchestration path retain the old unlocked default.

**An agent can rename its own session.** `set_session_model(title="...")` saves
and locks the session's title without ending the turn or changing the model;
`title=""` unlocks it and keeps the text. System sessions, Workflow sessions and
the sessions inside a Workflow agent step's subtree cannot rename themselves
(`SESSION_TITLE_REFUSED`).

**Automatic summaries never overwrite a locked title.** Summary titles are
written by the new database function from migration 0093, which writes only
while the session is live, not a system session and not title-locked. A
concurrent locked rename wins whichever writer goes first. During an upgrade an
older worker can still overwrite a concurrent rename once; the function is
additive and can stay in place after a rollback.

**Session creation refuses a deleted parent and never strands live children.**
Creating a session under a soft-deleted parent is refused with
`PARENT_DELETED` in the database functions too, not only in the catalog; an
absent parent is still allowed for system-agent bootstrap. Reusing the ID of a
deleted session under a different parent is refused with
`SESSION_RESURRECTION_HAS_LIVE_DESCENDANTS` when any of its descendants is still
live, and a refusal changes nothing. A live session is never reparented.
Existing children of already-deleted parents are left as they are.

### Workflow states

**Workflow states can now preserve counters and payloads across errors,
receipts and agent results with opt-in `carry`.** Carry freezes selected data
before input mapping; the successor receives `{ carry: snapshot, result:
outputOrError }`, while `runtime.error` stays unchanged. Map the successor's
input or update its input schema for the wrapper; states without carry retain
their existing result shape. Carry is limited to 64 KiB and the wrapper to 256
KiB; invalid selections or oversized values fail with `invalid_input`, so fix
the binding or reduce the payload. Snapshots survive replay but do not
preserve changes made inside a crashing script or authorize retrying an
uncertain write.

**Workflow authors can add an approval step that the owner answers directly in
the desktop or phone portal.** Use `approved`, `rejected` and `timed_out`
routes; approval deadlines can be up to 30 days but cannot exceed the run's
deadline. The owner reviews the frozen proposal; rejection needs a reason.
Agents and shared readers cannot answer, and ownership changes do not transfer
a pending approval. `APPROVAL_CONTEXT_CHANGED`: read the proposal again.
`APPROVAL_CLOSED` or `APPROVAL_EXPIRED`: inspect the run instead of retrying.
`FORBIDDEN`: the pinned owner must still own the Workflow and answer directly.
Accepted decisions are audited against the exact proposal. Pausing does not
extend the deadline, and consent does not grant permission for later actions.

**Workflow waits now support up to 30 days, while agent wake-ups must stay
inside the current visit.** A wait state's `seconds` accepts 1 through
2,592,000, including values resolved from bindings in existing runs. Agent,
request, receive and parallel timeouts remain capped at 24 hours; this does
not extend an agent visit. Direct Workflow agents refuse `wait`,
`wait_on_worker`, `cron` or `cron_at` when the next wake reaches or exceeds
the visit deadline. Use a shorter delay, or a declared sleep outcome followed
by a Workflow wait and another `session: continue` visit.
`WORKFLOW_AGENT_TIMEOUT_LOOP` warns about an agent routing `timed_out`
directly to itself; `WORKFLOW_WAIT_EXCEEDS_RUN_TIMEOUT` warns when a literal
wait exceeds the run timeout. The run deadline still applies, and pausing does
not extend admitted timers or that deadline.

**Agent states can require tool calls before successful completion with
optional `requiredTools`.** List 1-16 distinct exact offered names inside the
state's `tools` ceiling, using model-facing MCP names such as
`notes-read_note`. Each tool must be invoked by the step's own session once
per visit; errored calls count, prose and sub-agent calls do not, and
continued visits need fresh calls. Early completion returns
`REQUIRED_TOOLS_NOT_CALLED`. Call the missing tools and complete with a new
`operation_id`; the third invalid completion fails with `invalid_output`.
Start refuses certain missing tools with `WORKFLOW_TOOLS_UNAVAILABLE`; unknown
offerings warn `WORKFLOW_TOOLS_UNCHECKED`. Runtime fails a visit whose
required tool is unavailable, naming the tool and any grant-refusal reason.
`needs_input` and `execution_failed` completions are not gated. Mark
indispensable passed tools as required so a lost grant cannot silently leave
the step without them.

**Named Workflow agent steps honor the agent's `initialRequiredTool` on their
first turn**, in every Workflow, including those started before the upgrade.
The startup call requirement does not replace the Workflow task or remove it
from the agent's transcript. It applies only to the first turn, not each later
visit of a continued session. Start refuses with
`WORKFLOW_TOOLS_UNAVAILABLE` if the state's `tools` ceiling excludes the
startup tool; include it or change the requirement. Runtime also checks that
the startup tool is available.

**Continued Workflow agents no longer carry stale recurring schedules into
later visits.** A new visit clears the previous `cron` or `cron_at` schedule
before applying any new schedule. A late turn rejected because its visit has
closed also clears the old schedule, including when the turn is stopped.
Create a fresh schedule only when the current visit needs one; ordinary
sessions are unchanged.

### Tools for children and agent steps

**A parent can give a child tools with `grant` and limit them with `tools`, on
`spawn_agent` and on a Workflow agent step.** `grant` is `all`, `none`, or a
list of tool names, whole packages (`package:<name>`) and whole MCP servers
(`mcp:<name>`). A grant never gives more than the parent holds: an entry the
parent does not hold refuses the spawn or the Start, and the refusal names it.
`tools` is the ceiling, applied last to the child and every session below it.
Defaults: a child with no agent name and an inline-prompt agent step get
`grant: all`; a named agent gets `none` and keeps its declared tools. A grant
carries capability tools only, never platform, built-in, identity or workspace
tools, and never an MCP server that the deployment restricts to other agents.

**A named agent can declare tools from another package.** In 0.8.11 such an
agent failed to open; it now opens with those tools when its owner can use the
package.

**Granted tools are pinned when the child is made or the Workflow starts.** A
new package version, a rollback or the parent unloading the package does not
change them. If the pinned version is deleted, disabled or made private, or
the owner loses access, only that package's tools stop, and the error names the
package, the version and the reason. A temporary registry failure is retried
inside the call, then returns a retryable error. Workflow reads list the pins
with their state (`current`, `newer_available`, `rolled_back` or
`unavailable`), and unloading a package that this session's running Workflows
still pin lists them in `stillPinnedBy`.

**`spawn_agent`'s `tool_names` is deprecated but still works.** On 1.0.84 it
keeps its exact 0.8.11 meaning. A call that combines it with `grant` or `tools`
is refused; use `grant` to give tools and `tools` to limit them. It will be
removed in a later release.

**Existing children and Workflows keep their tools.** A spawned child keeps the
tools it was made with. A Workflow started before the upgrade keeps the tools
it captured at its Start; the new defaults apply to Workflows started after it.
A child with no agent name keeps the tool names it inherited before, and now
also sees the package tools its parent loaded, which costs context tokens:
`grant: none` keeps exactly the inherited list, a grant only adds, and only
`tools` removes. Each spawn and each Start with a grant writes one audit event
(`session.tools_granted` or `workflow.tools_delegated`).

### Save and Start

**Workflow Save reports script syntax errors before execution, including
unsupported top-level `return`.** Scripts are checked as Node ES modules
without running them, including scripts inside parallel bodies.
`WORKFLOW_SCRIPT_SYNTAX` identifies the affected state; read returns the same
errors, and Start refuses the invalid revision with `DEFINITION_INVALID`. Use
`await setResult(outcome, output)` to report a script result, fix the syntax
and save a new revision before starting.

**Workflow Save warns when a script launches tool calls concurrently.**
Recognizable patterns such as `Promise.all` and `Promise.allSettled` produce
`WORKFLOW_TOOLS_CONCURRENT`. The runtime refusal now explains how to fix the
calls rather than only reporting that concurrency is unsupported. Await each
`callTool` before the next; use a `for...of` loop for repeated calls.
Sequential behavior is unchanged.

**Workflow Start checks literal script tool calls before creating a run.**
Save and read show warnings for tools that are missing, ambiguous, excluded or
unavailable to scripts. Start refuses with `WORKFLOW_TOOLS_UNAVAILABLE` and
names the affected state and tool; nothing starts. Activate the required
package in the starting session, enable the tool, or change the script before
retrying. Dynamic tool names remain runtime-checked and show
`WORKFLOW_TOOLS_DYNAMIC`.

**Workflow scripts now reject canvas tools before a run starts.** Canvas tools
need a live agent session and are not included in script tool grants. Save
warns with `WORKFLOW_TOOL_LIVE_SESSION`; Start refuses with
`WORKFLOW_TOOLS_UNAVAILABLE`. Move the canvas update to an agent step or ask
the parent agent to perform it.

**Start refuses a revision with script states when it cannot capture the
session's tool grant.** Before, such a Start created a Workflow whose scripts
could call no tool, and the run failed later. Now Start answers
`WORKFLOW_PARENT_CONTEXT_UNAVAILABLE`, names the script states, and nothing is
started. Retry once; if it fails again, tell the user. A revision without
script states still starts. A system session cannot start a revision with
script states.

**An optional start key lets callers retry without creating a duplicate
Workflow.** `workflow_definition` with `operation: "start"` and the SDK
`startSessionWorkflowDefinition` request accept `key`, a nonblank string of
1-128 characters. Reuse the exact key in the same starting session to return
the original attempt and pinned revision, even after it ends; use a new key
for a deliberate rerun. Reusing a key with different start arguments returns
`OPERATION_CONFLICT`; a deleted attempt returns `WORKFLOW_DELETED`. Use a new
key in either case. Invalid keys return `WORKFLOW_COMMAND_INVALID`. Without a
key, a separate Start still creates another attempt.

### Runs and the portal

**Finished Workflows remain available instead of being removed by automatic
session cleanup.** Completion notices explain that a Workflow stays available
until it is explicitly deleted or its owning session is deleted. Cleanup
reports `WorkflowRetained` when it deliberately keeps a Workflow; use explicit
deletion when the record is no longer needed. Test benches still follow their
separate rule: keep the newest five ended benches per definition.

**Workflow reads and the portal show which saved definition revision a run
uses.** Authors can distinguish the owning session's saved revision from the
Workflow's own copy revision. Starting a newer saved revision does not change
an existing run.

**Started Workflows notice pause and resume promptly without waiting for the
periodic check.** Pause does not cancel work already started or stop its
timers. Pausing a run that has not begun does not send a message to a
controller that does not yet exist.

**A paused run shows “Paused” even while started work or timers remain
active.** The detail says “Started work and timers continue.” Pending steps
remain visible; this changes the status display, not timer behavior.

**Readers without permission to view YAML open a Workflow in the graph view.**
The YAML toggle is disabled with an explanation instead of opening a nearly
empty view. This does not grant access to the definition's YAML.

**A run opened through its direct link has a link back to its definition's run
list.** People can move between related runs without finding the definition
again.

### Guidance

**Workflow polling guidance now explains how to budget long observations and
stop before their limits.** Examples count every state visit, including waits,
branches and terminal states, and reserve room for an exit path. The visit
limit remains 1,000 by default and 10,000 maximum; exceeding it fails the run
with `limit_exceeded`. Use a longer polling interval or fewer checks, and end
deliberately before the cap instead of treating exhaustion as success.
Compiler errors now explain these limits and point to `workflow-polling`; this
guidance adds no unbounded execution.

**Workflow guidance now keeps uncertain external effects separate from success
and confirmed failure.** A delivery error can mean the receiver accepted the
message but its acknowledgment was lost; do not retry a write blindly.
Reconcile the external state first, using a stable operation identifier where
the destination supports one. End unresolved observations with terminal
outcome `blocked` and an output such as `{ outcome: "unknown" }`. There is no
new terminal status or exactly-once delivery guarantee.

**The CLI now lists the polling skill when Workflows are enabled.** Its
description is correctly quoted as YAML, so the CLI no longer silently skips
the skill. Workflow skills remain unavailable when Workflows are off.

### Worker telemetry and the Workflows user guide

**Opt-in worker metrics (#265).** Workers can export OpenTelemetry metrics over
OTLP/HTTP: turn attempts, token usage, tool completions, and hydration and
dehydration outcomes. Telemetry is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is
set, and `OTEL_SDK_DISABLED=true` keeps it off. With an endpoint it exports
metrics only; traces, logs and PilotSwarm duration histograms stay off. Metric
labels are a closed set of operation, result and direction values, with no
session, owner, agent, model, tool, argument, output or error text.

`pilotswarm.tokens` has `input`, `output`, `cache_read` and `cache_write`
directions. Input includes cached tokens, so total tokens are input + output.
`pilotswarm.tool.calls` counts tool completions in the parent session and in
native child sessions. The counters are process observations, not a billing
ledger.

**Telemetry for SDK consumers.** The SDK ships a supported preload,
`pilotswarm-sdk/telemetry`, with its OpenTelemetry dependencies:

```bash
node --import pilotswarm-sdk/telemetry app.mjs
```

The application owns signal handling: drain the worker, then await
`shutdownTelemetry()` from `pilotswarm-sdk/telemetry`. Give each worker a
unique `POD_NAME` or `service.instance.id`. See the SDK README and
`docs/developer/deploy/observability.md`.

**Invalid telemetry settings never stop a worker.** Following the OpenTelemetry
specification, each problem logs one `[otel]` warning that names the variable,
never its value. Unknown exporter values, bad numbers and bad booleans fall back
to their defaults. A bad endpoint, malformed headers, or a metrics- or
traces-specific endpoint, headers or TLS setting turns telemetry off for the
process. A failed final export is a warning; the worker still exits 0.

**Deployment.** The worker image and start script preload the telemetry entry
point. The worker overlay stages `OTEL_*` and `PILOTSWARM_OTEL_*` settings only
when an endpoint is configured, so workers without telemetry keep their
environment. Headers belong in a worker Secret, never the ConfigMap.

`PILOTSWARM_OTEL_HISTOGRAMS` controls only PilotSwarm's histograms. With an
endpoint set, the bundled Copilot runtime also exports its own traces and
metrics to it; a receiver that should accept only PilotSwarm counters needs an
allowlist. The observability guide has a Collector example.

**Dependencies.** The SDK depends on `@opentelemetry/sdk-metrics`,
`@opentelemetry/sdk-trace-base`, `@opentelemetry/resources` and the OTLP HTTP
exporters. The private root workspace drops `@opentelemetry/sdk-node` and
`@opentelemetry/auto-instrumentations-node`. `npm run worker` now preloads
`pilotswarm-sdk/telemetry`, so it exports metrics only and no longer
auto-instruments libraries; `scripts/otel/register.mjs` remains as a shim that
re-exports the SDK preload.

**Workflows user guide (#286).** `docs/user-guide/workflows.md` walks through
building, running, changing and sharing a Workflow in the portal, with
screenshots, and has a reference for agents that build Workflows.

## 0.8.11 — 2026-11-11

**Upgrade: stop every worker, deploy, then start them. Do not roll the
workers.** Session orchestration 1.0.83 becomes the default, and a worker of an
earlier release does not have it. Such a worker that picks up a 1.0.83 session
gives it back and tries again, and after 10 tries the session fails. To upgrade:

1. Stop every worker of the deployment (scale it to zero; on the GitOps path,
   suspend its Flux Kustomization first) and wait until no worker pod runs.
2. Deploy this release: the workers, then the portal and the MCP server. A
   portal, MCP server or terminal UI of this release starts new sessions at
   1.0.83, so do not start one while a worker of an earlier release runs.
3. Start the workers.

Existing sessions keep running on the frozen 1.0.82 and move to 1.0.83 at their
next continue-as-new, with their queued prompts, pending child updates,
notices and model. The commands are in `deploy/scripts/README.md`
("Upgrading to this release: stop, deploy, start") and
`docs/developer/deploy/aks.md` ("Upgrading to orchestration 1.0.83").

**Session orchestration 1.0.83 is the default.** New sessions start at 1.0.83 and
every continue-as-new targets it; 1.0.82 is frozen and stays registered for
sessions that are still on it. 1.0.83 adds the durable Workflow intake, and a
person's message no longer merges into one turn with a prompt from an agent
or the system (prompts of the same kind still merge).

**Workflows are always on, with everything.** Every worker serves the full
Workflow engine: agent, parallel and request states,
clock waits, revision tests, named branches, per-node models and a person's
Workflow commands, on every deployment. Every Workflow run starts at
the one Workflow controller version, 1.0.0, and the Workflow schema is CMS
migrations 0088 and 0089. The Workflow authoring skills load on every worker,
and every session can load them with `load_skill`, Base V2 sessions included.
See `docs/developer/building/workflow-sessions.md`.

**Sessions, not chats.** The session that owns Workflow Definitions, and an
agent state's own session, are called sessions everywhere: in the API
(`listSessionWorkflowDefinitions`, `saveSessionWorkflowDefinition`,
`createSessionForWorkflow`, …), the tools, the skills and the portal.
Migration 0089 renames the Workflow tables in place, in one transaction: the
definitions' tables become `session_workflow_*`, the pin columns
`session_definition_id` and `session_revision`, and the trigger that ends a
session's Workflows `workflow_owner_session_ended`. Migration 0088 is
unchanged, and a database at 0088 keeps every row. An agent state's YAML key
was already `session:`; a `chat:` key is now an unknown field.

**Workflows load per session, only when needed.** A session carries the Workflow
tools and guidance (about 2,000 tokens, trimmed from about 10,000) only when
Workflows are on in it. Every other session carries one short paragraph and the
`enable_workflows` tool; when the user asks for a Workflow, or agrees when the
model suggests one, the model calls it, and the next turn starts at once with
the Workflow tools and continues the task (one extra model call and one
prompt-cache miss). Once they are on, the session uses Workflows wherever they
fit, without asking. Workflows turn on
by themselves in a session that already has a Workflow Definition or a
Workflow, when a Workflow's message or request arrives, for a person's saved
definition and for Agent Smith. A turn that cannot read whether the session
owns one stays off. The details moved to the Workflow skills,
including the new `workflow-tools` skill. `spawn_workflow` is no longer
offered to a model; use `workflow_definition`.

**Script states run by default.** `PILOTSWARM_WORKFLOW_SCRIPTS` is now an
opt-out: unset, empty, `1`, `true` or `yes` keeps scripts on; `0`, `false`,
`no` or `off` turns them off; any other value keeps them on, with one
warning. To turn scripts off, set `PILOTSWARM_WORKFLOW_SCRIPTS=0` on every
worker, the portal and the MCP server. A script runs on the worker's Node
with the permission model: it reads and writes only its own folder, starts
no child process and gets a clean environment. The permission model does not
limit the network: a script can reach cluster services and the internet.

**Worker egress policy.** Both worker templates now ship a NetworkPolicy,
`copilot-runtime-worker-egress`, that denies worker pods the instance
metadata address `169.254.169.254` and the Azure host endpoint
`168.63.129.16` (except DNS on it) and keeps all other egress (DNS, the
cluster, Postgres, Blob, Key Vault, model endpoints, the internet). Workflow
scripts, agent shells and tools share the worker pod's network, and the
metadata address would give any of them the node's managed identity token. The
workers do not need it: GitOps workers use workload identity, and
`deploy/k8s` workers use the keys in their Secret. It is in the GitOps worker
base and in `deploy/k8s/worker-network-policy.yaml`, which
`scripts/deploy-aks.sh` applies. A deployment that does not use these
templates, or whose cluster has no network policy engine, must block worker
pods from `169.254.169.254` itself (for example, with the AKS IMDS
restriction) or set `PILOTSWARM_WORKFLOW_SCRIPTS=0`.

`PILOTSWARM_WORKFLOW_TEST_MODE` is off by default.

**Sweeper.** The Sweeper deletes a session only when its orchestration is
`NotFound` (or has ended), never after a status read that fails: such a
session is reported as unreadable and kept. A Workflow session's status is
its latest own run's controller (a test's: `wft-<run>`), so finished Workflows
and ended tests are kept until the Sweeper cleans them, like any finished
session. A Workflow with a run the store still counts as active is never
cleaned, even when its controller is gone (`update_workflow` operation
`recover` handles that run), and neither is a Workflow with no run of its own
yet. Cleaning an ended session removes all its descendants with it, and any
run still active under it ends with it.

The Sweeper's final check and its delete are one transaction. It waits for
the target session row's lock, which every run admission also takes, so
admissions are serialized with the delete. It refuses, and deletes nothing,
when the row changed in any way since it read it (a run admitted, a first
message's row update), or when the set of sessions it would delete grew
meanwhile. It also refuses when another transaction holds one of the other
sessions it would delete; it does not wait for those. A later scan tries
again. A session whose first message was accepted is never taken as ended
because its orchestration reads `NotFound` (a start that no worker has picked
up yet reads `NotFound`): only a terminal status or an ended session state
shows its end. A session is never created under a deleted parent
(`PARENT_DELETED`).

**Known limits, as on main.** The Copilot CLI keeps a finished session's
memory until the worker stops: the worker does not ask the CLI to close a
session it lets go. A session's first message reads its row, starts its
orchestration and then updates the row, so the Sweeper's cleanup can still
commit anywhere from that read to the update. The update defeats the cleanup
only if it lands before the Sweeper's final locked row-version check;
otherwise that first message is dropped.

**Completing a session now ends its running Workflows; they end cancelled
with "Parent session completing".** Completing a session that owns an active
Workflow is no longer refused (`WORKFLOW_ACTIVE` is gone), from the portal, the
management API's `completeSession`, `complete_agent`, or its parent's own
completion. The session's done reaches each Workflow it owns: an active run is
cancelled ("Parent session completing"), its agent steps end, and the Workflow
session ends cancelled. A hidden test bench is not one of the session's
children, so the done does not reach it: its active test run ends cancelled
with the owner trigger's reason ("The session that owns this Workflow ended,
so the Workflow was canceled."), not "Parent session completing". A Workflow
whose runs had already ended keeps its state. Known exceptions, filed and not
fixed in this release
([issue 290](https://github.com/microsoft/PilotSwarm/issues/290)): completing
the owner skips a Workflow whose controller had already failed, and that
Workflow's agent session stays alive (section 2); a direct `updateWorkflow`
operation `test` on a retained test bench can still start a test run after
the owner completed (section 3); and a child session that was never sent a
first message makes a live delete, cancel or complete of its parent end
failed (section 1). A message that arrives during a cancel, complete or
delete can keep the session from ever ending, as on main (section 4).
Completing or cancelling a session that never ran a turn fails (500 on the
legacy `/api/rpc` route, 409 on `/api/v1`), and any Workflow it started keeps
running; delete the session, or send it a message first (section 5).

**Any session can start a package's Workflow.** A session may start any
package Workflow Definition its owner can see, as the new-session picker shows
them (a shared package's, or the owner's own), with `workflow_definition`
`start` and its `<package>/<name>`. One the owner cannot see is refused
(`PACKAGE_WORKFLOW_NOT_FOUND`). An agent's `workflows:` list now suggests
definitions to its session (`list` shows them first, marked `suggested`); it no
longer limits what the session may start, and `PACKAGE_WORKFLOW_NOT_ALLOWED` is
gone.

**Agent Smith.** Agent Smith writes a Workflow Definition's card from an exact
template that matches the publish check (`effects` is one text string;
`outcomes` is keyed by each terminal state ID, `asks` and `sends` by each
request and send state ID). `propose_agent_patch` now runs every check publish
runs on the staged files, through the same preparation: the changelog entry,
the package's identity and reserved names, the content and its Workflow cards,
and the size limits. When one refuses the package, nothing is proposed and the
answer lists each error's code, path and message. Publish still checks the
registry (permission, an existing version) when it runs. A package with only
Workflow Definitions is verified without adding an agent: Agent Smith reads
its card and YAML at the version it just published, tests a copy, and starts
it directly with `update: true`, checking that the version it ran is that one
(an older version already attached to its session is not counted). When the
package's active version has moved since, it says so.

**Starter image (#288).** The npm registry used by the Starter image build
is configurable (`NPM_REGISTRY` build argument; default
https://registry.npmjs.org/).

**Manage dialog title (#284).** A named agent's fixed prefix sits above the
editable title and wraps, so a long prefix or title no longer pushes the
Manage dialog wider than the screen, in the phone session drawer too.

**Portal activity, canvas picker and Horizon Dawn (#278).** Activity groups
and native-task cards start collapsed and show their latest status; only the
person's toggle opens them, and later updates keep that choice. While the
chat follows the bottom, an expanded group that grows keeps it there. With
several canvases, the slot picker folds to a down-chevron when it has 88 px
or less of width; its menu keeps the full names, the selection and the
unseen markers. In Horizon Dawn a cyan dot crosses the header every 30 to 60
seconds, with a soft bell when the theme's sound is on; reduced motion and a
hidden tab stop it. The selected session keeps the theme's stronger fill when
it is pinned or hovered.

**Dependencies (#252).** The private root workspace no longer depends on the
unused `@aws-sdk/client-s3`. No published package changes.

## 0.8.10 — 2026-11-07

**Always-on feature flags.** The code registry can mark a feature flag
always on with one line. Such a flag is on everywhere before any stored
setting is read: on workers, in the management client, the Web API, MCP,
the management agents' tools, the portal and the TUI. Stored settings for it
are ignored and need no migration. Changing it, at cluster or user scope, is
refused with 409 `FEATURE_ALWAYS_ON`, and feature reads mark its row
`alwaysOn` with source `always_on`. Settings → Feature flags shows it as a
greyed, checked switch: "Always on. This switch is now always on and may be
removed in a future release."

Native Copilot tasks (`copilot.native_tasks`), Base Agent V2
(`agents.base_v2`) and Steer running turns (`sessions.steering`) are now
always on. Model event logging stays a normal flag, off by default. System,
service and tuner sessions still run without native tasks.

**Native tasks on every worker.** `PILOTSWARM_NATIVE_SUBAGENTS` now defaults
to `sync`. An explicit `off` is ignored with one warning per process
("PILOTSWARM_NATIVE_SUBAGENTS=off is ignored: native tasks are always on.");
any other value is still refused. The Azure deploy env template and the
worker overlay default to `sync`, and an older env file's `off` deploys as
`sync`.

**Code font.** Settings › Appearance has a code font choice: the theme's
default, JetBrains Mono or the system monospace. JetBrains Mono is bundled
(variable woff2, latin and latin-ext, with its SIL OFL 1.1 text in
`THIRD-PARTY-NOTICES.txt`); column probes re-measure once web fonts load.

**Phone navigation.** A two-finger sideways swipe goes back or forward on
every phone screen: chat, diagnostics, the canvas (inset or full screen) and
full-screen artifact previews. One finger, a pinch and a scroll always belong
to the page. Landscape keeps the phone layout and opens a canvas full screen;
canvas pinch zooms inside the canvas box only. The view history records the
phone screen and the full-screen preview, and older saved entries still load.

**Artifact preview full screen.** On the desktop a Full screen button in the
preview's bar makes the reader cover the workspace, as the canvas can; Escape
steps down to the column, then closes. On a phone it hides the bar and the
page header, and one corner button brings them back. A full-screen canvas's
header controls sit on a solid plate wherever a theme draws art behind the
header.

**Header.** The middle buttons (New, filter, Back, Forward, canvas,
diagnostics) sit on the centre of the screen, not of the space between the
brand and the account controls. The left side keeps at least 360 px for the
full-screen canvas controls, so Back and Forward stay at the same place on
every screen. Below 1,040 px of tools the desktop header takes two rows.

**Session rename.** A person's title keeps up to 100 characters; a named
agent's prefix is extra and is never dropped, and a title that contains `: `
or ` - ` stays whole everywhere it is shown. The rename box and the Manage
dialog show a character count. `renameSession` gains an optional
`{ agentTitles }` argument; existing callers are unchanged.

**Agent messages (#264).** A mid-turn message from a model that sends no
message phase (Claude) shows in full like one marked commentary, and a turn
that ends by waiting (ask_user, a timer, a cron, a sub-agent wait) keeps its
last message as the answer instead of an "Agent update" box.

**Base prompt V2: native tasks.** Rule 11 and the native-delegation block now
say when to hand work to a native task: test runs and triage, long logs or
diffs, multi-file searches, debug loops and screenshot checks, asking for a
verdict with evidence pointers, with independent tasks run in parallel.

**Plain HTTP portals.** Saving a feature flag and splitting or adding Master
of Agents panels no longer fail on a portal reached over plain HTTP, where
browsers have no `crypto.randomUUID`.

**Smaller portal fixes.** A dismissed "manifest is broken" canvas notice stays
dismissed; a reload no longer puts a sessionless screen in front of the saved
view history; loading older chat history keeps a running fling on the page it
was reading.

**Azure deploy: HorizonDB pool (#263).** Bicep PUTs the HorizonDB pool only
to create it. Later deploys refer to the existing pool and attach the
settings group with a PATCH, which clusters migrated from the old API need.

## 0.8.9 — 2026-11-04

**Phone session list.** The session list no longer sits in a strip above the
chat. The leftmost toolbar button (☰) slides it over the chat at full
height; picking a session, ✕, the backdrop or Escape closes it, and a dot on
☰ marks a session waiting on a question. Sub-agents fold behind a chevron in
the status dot's place, rows are two points larger, and the list scrolls
natively in both directions: up and down, and long rows sideways. The
session filter moved to the list header and to Settings › Appearance. The
toolbar's Chat button is gone; Diagnostics cycles chat, inspector, activity
and back to the chat.

**Session pickers.** The Master of Agents picker (phone and desktop) and the
phone's maximized-chat session selector use the same list as the phone
slide-over, with larger + and × buttons.

**Desktop session list width.** The session list keeps one width when you
switch between sessions with and without a canvas, beside a canvas width
remembered wider than the window, and after Settings opens and closes. A
page load no longer changes the width a frame late, which had pulled a chat
back to its bottom under a reader who had just scrolled up.

**Smaller portal fixes.** The composer fits narrow panes; zen ignores the
reading column; arrow and page keys keep the selected session on screen;
artifact cards no longer widen the phone chat; the markdown reader closes
when you leave its session.

**Azure deploy: large Azure CLI output.** The base-infra step checks each
Foundry deployment against `az cognitiveservices model list`. In some
subscriptions that list is now larger than 1 MiB, which is Node's default
output limit for `spawnSync`. The deploy then stopped with "Failed to spawn
az", and the GitHub Action reported "Azure CLI could not start". Three
changes fix this:

- The model list asks `az` for only the model format, name and version.
  This makes the output about 20 times smaller.
- Captured commands may print up to 64 MiB.
- Output above the limit is reported as "Output too large", and the Action
  prints "Azure CLI output exceeded the capture limit".

**Azure deploy: HorizonDB API 2026-10-01-preview.** HorizonDB moved compute
and the settings group from the cluster to a child pool resource. Attaching
the extension settings group through the old API (2026-01-20-preview) now
ends in `FailedToApply`, so the HorizonDB step waited ten minutes and failed.
The HorizonDB module and the CI database script now use the new API:

- Bicep creates the settings group, then the cluster, then one pool
  (`DefaultPool`), then the password login, then the firewall rule on the
  pool. Bicep PUTs the pool only to create it: HorizonDB rejects a pool
  request that changes more than one property group, which a full PUT does
  on clusters migrated from the old API. A new pool starts on the built-in
  settings group; the deploy then
  attaches the extension group with a pool PATCH and waits until the pool
  reports it as `InSync` (about two minutes, one restart). The first PATCH
  on a new pool can end without attaching anything, so the deploy resends it
  after four minutes (at most three PATCHes).
- The connection host name comes from the cluster's read-write endpoint. New
  clusters use `<cluster>.rw.<id>.<region>.horizondb.azure.com`.
- `HORIZONDB_REPLICA_COUNT` is now `HORIZONDB_NODE_COUNT`. The old name still
  works.
- The deploy Action names HorizonDB failures: settings group not `InSync` in
  time, `FailedToApply`, cluster busy (`ClusterNotReady`), and pool lookup
  failures.

## 0.8.8 — 2026-11-02

**Message of the day.** Admins can post a fleet-wide message with an optional
start and end time and optional pictures (main and mobile, 2 MB each). The
portal shows the current message as a splash, and each user can dismiss it.
Only the newest active message is shown. Dismissing it never brings back an
older one. Everyone can read the message history. Admins create and delete
messages through the portal editor, the management API, MCP tools or agent
tools. Creator identity and dismissal counts are visible to admins only.

**Phone Admin Console.** At 920 px wide and below, a cog in the phone header
opens a settings list: Packages, Message of the day, Appearance, Model
providers, Workers and Feature flags. Browser Back and Forward move through
the console's own pages.

**Portal look and package list.** The Admin Console package list scrolls in a
fixed-height area and has a Find box. Find filters by package name, agent
name, author or contributor. To support the contributor filter, the list now
also loads each package's editors and the publisher of each version. Tool and
activity cards get a left status rail. A new desktop setting controls the
chat reading column (width, alignment, inset). A new Hearth theme has an
animated fire and an optional ambient sound, with separate desktop and phone
settings. Multi-panel (MoA) headers get an accent rail, stable heights and a
wider grab area on the dividers.

**CLI sign-in with dev auth.** `pilotswarm auth login` and `pilotswarm auth
status` no longer treat a dev-auth deployment as Entra. With dev auth, they
read `PILOTSWARM_DEV_USER` and check it against the persona list the
deployment publishes at `/api/v1/auth/config`. An unknown persona fails with
the list of valid ones, also at TUI startup. Logout and other providers are
unchanged.

**Provider request headers.** A provider type in the model catalog may set
`headers`: fixed HTTP headers sent on every model request, for endpoints that
need a header besides the credential. Shared and personal instances inherit
them and cannot change them. Values are plain strings: `env:` references,
credential headers and headers the HTTP client owns are refused at catalog
load, because a personal instance may point the type at its own `baseUrl`.
Not allowed on `github` providers. Catalogs without `headers` are unchanged.

**Canvas refusal reporting.** Canvas tools return structured failures for
refusals, unavailable bridges and invalid arguments instead of successful
results containing error text. Refusal reasons and recovery guidance remain
visible; saved-app lookup guidance is included only for artifact-based draws.

**Correct native tool-error counts.** Turn telemetry now recognizes SDK
`success: false` completions across all tools, not just canvas tools. Native
failures, including rejected or denied calls reported this way, now contribute
to the calls/errors display and the `pilotswarm.tool_errors` span attribute.
Higher error counts reflect corrected reporting, not additional tool failures.

**Database upgrade note.** The first start applies CMS migrations `0084` to
`0087`. They add the `motds` and `motd_dismissals` tables and the `cms_motd_*`
functions. They do not change existing tables or rows. The orchestration
(`duroxide`) and facts schemas are unchanged. An older build runs only the
migrations it knows, so after an image rollback the new tables stay unused.

## 0.8.7 — 2026-10-28

**Adopt the PostgreSQL lock-safety fix.** The SDK pins the official npm
`duroxide` 0.2.4 wrapper and all five native platform packages, adopting
[`duroxide-pg` 0.1.38](https://github.com/microsoft/duroxide-pg/pull/44).
This fixes deadlocks between renewal and fetch, acknowledge, or abandon;
prevents renewal from reviving an expired lease or shortening a live one;
and rejects acknowledge after another worker has taken over. The published
Linux binaries retain the GLIBC_2.34 floor. Native binary digest checks,
Azure Linux 3 coverage, Copilot pins, and orchestration versions are preserved.

**Database upgrade caution.** PostgreSQL connections apply migration `0026`,
which replaces the renewal and acknowledge procedures and adds a unique index
on `instance_locks(lock_token)`. The index is not built concurrently and blocks
writes to that table while it builds. Qualify database upgrade, mixed-version,
and rollback compatibility before deployment: an older native build can reject
an unknown migration, so an image rollback alone is not a proven database
rollback.

## 0.8.6 — 2026-10-26

**Restore Azure Linux 3 native compatibility.** The SDK pins the official npm
`duroxide` 0.2.3 wrapper and all five platform packages, with exact lockfile
integrities, instead of the separately built GitHub Release artifacts. The npm
Linux binaries have a GLIBC_2.34 floor; the previously selected GitHub Linux x64
binary requires GLIBC_2.39. The wrapper APIs and native crate versions
(`duroxide` 0.1.32 and `duroxide-pg` 0.1.37) are unchanged;
the Node 24.22.1 security baseline remains in place. PR checks now exercise the
native runtime on Azure Linux 3 and verify installed binary digests, including
activity execution and persisted results across a runtime restart. No existing
release assets are replaced, and application runtime images remain unchanged.

## 0.8.5 — 2026-10-20

**Node.js security baseline.** Application images and every CI Node toolchain
now pin [Node.js 24.22.1 LTS](https://nodejs.org/en/blog/release/v24.22.1),
including the October 2026 TLS, DNS, Brotli, HTTP and dependency security fixes.
The package requirement is `^24.22.1 || >=26.12.1`, excluding unpatched
24.x/26.x releases and the end-of-life 25.x line. Trixie remains the image
base for native Duroxide compatibility. Existing installations need a Node
upgrade or full runtime-image rebuild; a UI-only image update does not replace
its inherited Node runtime.

**Duroxide fail-closed dependency update.** The SDK now pins the six npm-format
[`duroxide` 0.2.3 release artifacts](https://github.com/microsoft/duroxide-node/releases/tag/v0.2.3)
by exact GitHub Release URL and lockfile integrity, including all five native
platform packages. The release builds and packs on patched Node 24.22.1 and
smoke-tests its native packages on patched Node 22.23.4. It retains
[`duroxide-pg` 0.1.37](https://github.com/microsoft/duroxide-pg/releases/tag/v0.1.37):
migration startup rejects catalog errors and inconsistent history instead of
re-applying old migrations; malformed durable history and KV snapshots fail
closed through the runtime's poison handling. The JavaScript/type API and
PilotSwarm orchestration versions are unchanged.

**Restricted MCP activation for named agents.** Optional MCP admission now uses
the selected agent copy's authored name, raw namespace and verified package
provenance, rather than treating its qualified durable binding as a leaf name.
Both documented deployment ACL forms work for namespaced agents; shared/private
package ownership rules, default exclusions and direct authored grants remain
unchanged. Saved source IDs, revisions and references stay intact across session
continuation and worker restart. See
[restricted deployment MCP servers](docs/building-agent-packages.md).

**Configurable Foundry deployment authentication.** Azure stamps can opt into
`FOUNDRY_AUTH_MODE=entra` to disable account-key authentication, grant the worker
workload identity access, and stage Foundry providers without API keys. Account-key
authentication remains the compatibility default. See the
[deployment reference](deploy/scripts/README.md).

## 0.8.4 — 2026-10-17

**Application-owned TUI diagnostic logs.** Programmatic launchers can pass
`logFile` to `startTuiApp` to route console, stderr, warnings and native
duroxide tracing to an application-owned path. The host creates missing parent
directories and truncates only the selected file at startup. Explicit invalid
paths or initialization failures reject startup without a shared-log fallback;
omitting the option preserves the existing best-effort default. Host logging
hooks are restored on shutdown and startup failure. See
[Programmatic TUI Hosts](docs/developer/building/cli-apps.md#programmatic-tui-hosts).

**Opt-in tool-catalog overflow dispatch.** Models using supported Chat
Completions providers can explicitly configure `toolCatalog` to fit large
logical tool catalogs within an endpoint's function-declaration limit. Typed
dispatch preserves each original tool's argument schema and restores canonical
names, arguments and call IDs before ordinary permissions, hooks and handlers.
The capability remains off unless configured per model; unsupported or unsafe
catalogs fail rather than silently dropping tools. See
[Tool Catalog Overflow](docs/developer/reference/configuration.md#tool-catalog-overflow-toolcatalog)
for provider restrictions and endpoint validation requirements.

## 0.8.3 — 2026-10-14

**Stop and Steer a running turn.** A turn of orchestration 1.0.81 or later
listens for controls through the session catalog. Stop ends the turn and
reports `stopped`, or `too_late` when the model run had already finished.
Steer (new, behind the `sessions.steering` feature, off by default) adds
guidance. The model receives it at its next model call; a steer that arrives
as the turn ends runs with the next turn. Every control is a session event
with one outcome, shown in the portal and TUI transcripts.

- Management client and Web API: `steerSessionTurn`
  (`POST /management/sessions/:id/steer`, `session:write`); `stopSessionTurn`
  takes `requestId` and reports `too_late`; the detailed session view gains
  `activeTurnIndex`, `turnHigh` and `acceptsTurnControl`. The Web API stamps
  the caller from the authenticated request.
- MCP: new `steer_session_turn` tool; `stop_turn` takes `request_id` and sets
  `stopped` from the outcome.
- Portal: Steer button beside Stop, outcome badges, notices with Retry, and
  stable `data-testid` selectors. TUI: `Ctrl+T` steers from the prompt pane.
- Sessions on orchestration 1.0.80 and older keep the earlier Stop.
- Agents: `message_agent` takes `deliver: "now"` to steer a sub-agent's
  running turn (queued for its next turn when it cannot be steered), and the
  new `stop_agent_turn` stops a sub-agent's current turn without ending it.
  The child's transcript names the parent agent on those items.
- A sent message no longer stays shown as queued. The portal and TUI clear a
  queued item from its receipt also when the receipt was already loaded, came
  in a MoA panel's history or arrived during a reconnect gap; a queued item
  still waiting after 10 s gets one exact re-read; a resend the server
  suppressed as a duplicate re-checks; one failing store listener no longer
  stops the others. The retry of a failed turn keeps the prompt's client
  message ids, sender and images (orchestration 1.0.81). A second submit during an image upload
  no longer sends the message twice, and the portal's Send button shows the
  upload as busy ("Uploading…"; a spinner on phones).
- **Steer now and Cancel on queued messages.** Each queued message shows
  **Steer now** and **Cancel** in the portal (chat view, Master of Agents and
  phones); in the TUI, select it with `↑`, then `Ctrl+T` steers now and `d`
  cancels. Steer now sends the message as a steer that replaces it
  (`steerSessionTurn` `replacesClientMessageId`, MCP
  `replaces_client_message_id`, refusal `already_received`): when the model
  reads it, the queued message is dropped; otherwise it stays queued and runs
  as usual, so its text runs once. Migration 0083: the turn's prompt is
  recorded in the turn-start transaction, and the 0082 two-argument
  `cms_turn_start` is dropped (stop 0082 workers before migrating). A steer
  reads **Delivered** as soon as the model has read it, also if the turn is
  then stopped.

**Azure AI Foundry with no key.** New provider type `foundry-wif` for
Foundry's OpenAI-compatible `/openai/v1` endpoint. The worker gets an Entra
token through `DefaultAzureCredential`; nothing is stored. Its identity needs
the **Cognitive Services OpenAI User** role on the Foundry account. Models
under it accept `wireApi`. See the
[configuration reference](docs/developer/reference/configuration.md).

**Canvas git checks on Windows.** A workspace on a `subst` drive no longer
fails the canvas git checks. Git for Windows reports the backing path while
Node keeps the drive letter; the check now compares the folders themselves.

**Azure deployment.**

- Worker and portal images are built from the checked-in source, not
  installed from npm.
- New optional `FOUNDRY_LOCATION`: put the Foundry account in another Azure
  region when the stamp's region lacks the model deployments.
- New optional `NPM_REGISTRY`: the package registry used by image builds.
- Local deployment caches stay out of image builds.

## 0.8.2 — 2026-10-04

**Upgrade note: roll every worker and portal together.** This release moves
from duroxide-node 0.1.29 to 0.2.0, which brings duroxide-pg 0.1.35. Its
first start adds a database migration, and processes on the older
duroxide-pg refuse to start against the migrated schema. Do not roll workers
alone, and do not roll back one tier on its own.

**Turn results stay small (#121).** The `runTurn` activity result is stored in
the orchestration history and in `.ps-turn-commit.json`. One tool call with a
large argument used to make it 100–400 MB: thousands of
`assistant.tool_call_delta` pieces, some arriving after the tool started,
each given the call's full arguments.

- The activity result keeps only the event types the orchestration reads:
  `session.usage_info`, `assistant.usage`, `session.compaction_start`,
  `session.compaction_complete` and `tool.execution_complete`. The CMS and
  live viewers still get every event.
- A turn result still over 4 MiB is logged as a warning with its largest
  event types. Nothing is dropped.
- The `arguments` copy rule no longer copies a call's arguments into
  streaming pieces.
- Argument pieces that arrive after their call started are logged once per
  call: count, delay of the first and last piece, bytes.

**Model trace events behind a debug flag.** New feature flag
`debug.enable_model_event_logging`: off for the cluster, and users may turn it
on for their own sessions. While it is off, the session event log skips
`model.message`, `model.messages_snapshot`, `model.tool_execution` and
`model.model_call_success`. They copy the conversation (the snapshot holds
the whole message list on every turn), nothing reads them, and the same
content is in `user.message`, `assistant.message` and the `tool.execution_*`
events. Migration 0081 adds the flag.

**One CLI process per pooled Copilot client.** Concurrent first sessions on
one pooled client each started a Copilot CLI process. Every event and tool
call then reached a session once per process, and the extra processes
outlived shutdown. Sessions now share one start per client; a failed start
drops the client from the pool.

**duroxide 0.2.0 and lock settings.**

- duroxide-node 0.2.0 is installed from its GitHub release by URL until it is
  on npm.
- `ctx.race()` now throws when the winning task failed. The turn loop
  reaches the same `catch` with the same message as before, so running
  sessions replay unchanged.
- New worker options and `PILOTSWARM_*` env vars for every duroxide lock
  setting. The orchestration lock goes from duroxide's 5 s to 60 s, with a
  45 s renewal buffer: it now survives a 45 s stall instead of 2 s. An unset
  renewal buffer defaults to 75% of its lock timeout. See the
  [configuration reference](docs/developer/reference/configuration.md).

**Win95 theme.** The side pane gets the theme's look.

## 0.8.1 — 2026-10-02

**Git in the Workspace tab.** When a session folder is a git repository, or
holds repositories inside it (for example a clone in the person's own
folder), the Workspace tab shows git, as VS Code's Source Control does. It
is read-only, except for checkout.

- The toolbar shows the branch (ahead, behind, in sync, not pushed) and,
  when a folder holds several repositories, a repository picker. Git
  follows the folder or file the person picks. A file outside every
  repository shows no git.
- Three tabs: **Files**, **Changes** and **History**. The tree marks changed
  files (M A D R U C) at the right edge, and folders with changes inside.
  Changes lists staged and unstaged files, with line counts per group.
- **Changes since**: the last commit, the main branch, or a commit. Changes
  can also show one commit's files, or two commits compared.
- A read-only diff, side by side or inline (always inline under 640 px):
  HEAD ↔ Index, Index ↔ Working Tree, or a commit's files. Unchanged lines
  fold; previous and next change. A file added or deleted shows once.
- **History**: commits with their branches and tags, and a commit's message
  and files. Ctrl/⌘-click two commits to compare them.
- **Check out this commit.** Uncommitted changes, untracked files included,
  are stashed when the person agrees. **Return to <branch>** and **Put them
  back** undo it. Refused while a turn runs. The agent is told at its next
  turn.
- A folder row opens on a second click within 8 s; the first click only
  picks it. Each tab keeps its own viewer.
- Read-only editors take the keyboard focus, so keys typed there never
  reach the session shortcuts. Before, Shift+D in a diff could delete the
  session.
- Git runs on the canvas commands' local runner: no shell, settings that
  start programs refused, no network, never above the session folder.
  Diffs ignore nested repositories, whose own settings could start a
  program. The tab shows git only where the deployment runs git for canvas
  commands (`canvasCommands.allow` includes `git`).
- No new Web API operation: git is a `{ op: "git" }` call inside
  `sessionWorkspaceFiles` (status, log, show, file, compare, repos,
  checkout, restore). `listSessionWorkspaceFolders` says whether git is on
  (`git`).

**Canvas commands and git on the Azure deployment.** 0.8.0 left canvas
commands off on deployments. The Azure GitOps deployment now turns them on
when `WORKSPACES_ENABLED=true`, which also turns on git in the Workspace tab.

- `deploy/Dockerfile.portal` installs git. Before, a command failed with
  "git is not installed here".
- The workspaces portal component sets `PORTAL_CANVAS_COMMANDS_RUNNER=local`.
  Canvas apps run the git commands their manifest declares, for the
  session's owner only. The program runs as the portal's own user, so turn
  commands on only where you trust the people who sign in. To keep them
  off, remove that entry from the component.

**Workspaces (#103).**

- `getSessionWorkspace` returns `turnRevision`: the revision the last turn
  ran under. `adopted` and `defaults` describe that turn, so a change that
  waits for the next turn no longer looks applied.
- A set no longer reports the wrong path for the working folder.
- The `session.workspace_defaults` event names the defaults a turn left
  out, and why (`skipped`).
- `listSessionWorkspaceFolders` returns the names of the roots this
  deployment serves (`roots`). The Set dialog lists them.
- A workspace command to a session that has not started yet answers
  `WORKSPACE_SESSION_NOT_STARTED`.
- MCP `set_session_workspace` errors share one shape.
- Portal: a **Files** button in Manage → Workspace opens the Workspace tab.
  A cancelled clear shows as cancelled.

**System sessions (#99).**

- An admin can remove a system session whose agent no worker loads any
  more: `restartSystemSession(id, { startReplacement: false })`. It finds
  the session by session id or agent id, child system agents included,
  and starts nothing.
- The removal is refused (409 `SYSTEM_AGENT_LOADED`) while a live worker
  would create the session again, or does not report what it loads.
  Workers report the system agents they load, the session ids they create
  for them, and how often they send a heartbeat. A worker counts as live
  for 90 s, or for 3 of its heartbeats when they are further apart.
- An id that is not a system session gets the same answer as a missing id
  (`NOT_FOUND`), so an admin limited to the cluster scope cannot learn
  that a person's session exists.
- Delete, cancel, complete and rename of a system session answer 409
  `SYSTEM_SESSION_PROTECTED` and name the supported way, instead of a 500.
  This now also holds for the portal's complete call, which before sent
  the done command without the check.
- MCP `restart_system_session` takes `start_replacement`. The portal and
  the TUI offer **Remove Orphaned System Session** when **Hard Delete &
  Restart** finds no agent.

**Other fixes.**

- MCP: a 403 returns the server's own reason, with its status and code,
  instead of claiming a missing admin role (#112).
- Portal: a deep link to a session-list folder (`?session=group:<id>`) no
  longer calls `getSession`, which wrote a denied-access row and a 404.
- The portal's live-update and canvas listeners (Postgres LISTEN/NOTIFY)
  connect the way the session catalog does: its database, its TLS rules,
  and a fresh managed-identity token on each reconnect. Before, they used
  `DATABASE_URL` as is, and failed with `SELF_SIGNED_CERT_IN_CHAIN` on
  Azure. New SDK function `buildSessionCatalogPgClientConfig`.
- The canvas listener opens one new connection per dropped connection.
  Before, a drop opened two, and every canvas update went out twice.
- Model catalog: a model can set `wireApi` (`completions` or `responses`),
  as a provider already could. The model's value wins.
- Session footprint: `regenEligibility` now says whether a session can be
  regenerated, and why not. `turnsThisEpoch` counts the turns since the
  last regenerate (#111).
- Token Manager (agent version 1.2.0): it can tell new sessions from old
  ones. `list_sessions` gives each session's owner and creation time; the
  agent's instructions now say how to count, per person, the sessions
  created in a day. A live-model test checks it.
- `list_sessions` in a session: the times read "unknown" and `updated_since`
  dropped every session, because the catalog's times arrive as Date objects
  and were not read. Both work now.
- Tests: the database check no longer prints the database password when
  the database cannot be reached.

**Docs.** A proposal for letting the agent see what the person views in the
Workspace tab, and point the tab at a place:
`docs/proposals/workspace-agent-bridge.md`.

No database migration. No new orchestration version (still 1.0.80).

## 0.8.0 — 2026-09-30

**The Workspace tab.** The portal's side pane has two tabs: **Canvas** and
**Workspace**. The Workspace tab shows the session's folders to the
session's owner: the working folder, "home", "shared", and so on.

- A file tree with dotfiles. `.git` is shown but read-only.
- An editor with syntax colors (CodeMirror). Markdown has **Edit** and a
  read-only **Preview**. Images show as a picture.
- Upload (a button, or drop files), download (a file, or a folder as a
  `.zip`), drag to move, rename, delete, new file, new folder.
- A save over a file that changed on disk asks: Compare, Keep mine, Take
  theirs, or Keep both. Save over a deleted file offers Save as new.
- **Find files** above the tree: names across the folder, `.git` left out,
  up to 200 results.
- **Find in file**: Ctrl+F / ⌘F, or the search button. Find only, with a
  match count.
- Pick several with Ctrl/⌘-click, Shift-click or **Select**; then download,
  delete or drag them.
- The tree works with the keyboard: arrow keys, Home and End, one tab stop.
- New file and New folder go into the folder you picked.
- In Preview, a heading link scrolls, a link to another file opens it, and a
  web link opens a new tab. Images, remote or not, show only after **Show
  images**.
- A folder `.zip` keeps file modes, so scripts stay runnable. The toast says
  when `.git` was left out.
- The divider between the tree and the file can be dragged. On a phone the
  tree sits above the file.
- Each session's view is kept in the browser: the folder, the open folders,
  the file, Edit or Preview, and where you were in each file.
- Leaving the page with unsaved changes asks first. Text typed while a save
  is on its way stays, even if you open another file. Deleting a file drops
  its unsaved edits.
- Only UTF-8 text opens in the editor; other files are download only, so a
  save cannot change their bytes. A save keeps CRLF line ends and a
  byte-order mark.
- An SVG shows from a `data:` address, never a same-origin `blob:` one, so
  its script cannot run as the portal when opened in a new tab.
- Preview drops `class`, image maps and `usemap`, and prefixes a file's own
  ids (`user-content-`): a file cannot borrow the portal's styles or cover
  it. Any link click that is not a new tab is stopped.
- Delete acts on the focused row, or on the picked rows when the focused
  one is picked.
- The agent's next turn is told which files the owner changed. A file the
  agent is editing is marked.
- Every text color is readable in every theme (at least 4.5:1, measured in
  the browser tests). Code colors come from each theme's palette
  (`--ps-code-*`).
- The tab shows only when the portal serves the workspace roots. The
  choice between Canvas and Workspace is a pane setting, saved with your
  profile like the other panes.

**Which folders the tab serves.** Only folders a worker opened for the
session. A folder named in the session's record is not enough: nothing
checked it yet.

- A session's folders open when its first turn starts. The turn records the
  record's folders it opened, with their paths, as
  `session.workspace_opened`. It does this before the model runs, and only
  when they changed. So a folder the session was created with opens too,
  for example a sub-agent's inherited folder.
- While a turn runs and no folder is open, the tab checks every 2 seconds,
  not every 10.
- A root must hold its `.pilotswarm-export` marker. An unmounted share is an
  empty local folder. `PORTAL_WORKSPACE_REQUIRE_MARKER=false` turns the
  check off.
- At most 2 calls that carry a whole file (read, write, zip, move) and 6
  others run at once in the portal. A call that waits more than 10 s for
  its turn fails with `WORKSPACE_FILES_BUSY`, so a hung mount cannot hold
  everyone's calls. The tab runs one check at a time.
- A move to another root (another mount) keeps relative links relative.
- An extra or default folder cannot be named `work`: canvas apps call the
  working folder that.

**Web API and management client.**

- New operations `listSessionWorkspaceFolders` and `sessionWorkspaceFiles`
  (list, stat, read, find, write, mkdir, move, delete, zip).
- New access class `session:files`: the session's owner only. Admins get no
  pass. It holds even when `AUTHZ_ENFORCE_OWNERSHIP` is off.
- The portal does the file calls on its own mount (`PORTAL_WORKSPACE_ROOTS`),
  in child processes with a deadline. The file limit is
  `PORTAL_WORKSPACE_MAX_FILE_MB` (default 20).
- `/api/v1` and `/api/rpc` build error bodies the same way
  (`api/error-detail.js`). `ApiError` keeps a conflict's `etag` (null: the
  file was deleted) and a too-large file's `size`.
- A workspace timeout, a busy portal, an unserved root, or files turned off
  keep their message; other 5xx errors still say "Internal server error".

**Canvas apps can use the session's folders (canvas-ws).**

- The app's CANVAS-APP-MANIFEST declares a `workspace` block: the paths it
  may read and write, `watch`, and named commands with typed parameters.
- The page calls through the portal with the `CanvasWorkspace()` helper from
  the `canvas-apps` skill. New Web API operation `canvasWorkspace`.
- The server checks every call against the block in the drawn document. The
  session's owner only.
- Commands run only where the deployment turns them on:
  `PORTAL_CANVAS_COMMANDS_RUNNER=local`, with the programs in
  `PORTAL_CANVAS_COMMANDS_ALLOW` (default git). No shell; each parameter is
  one whole argument. Git runs without hooks, network, or repository
  settings that start programs. A command picks its repository with `in`,
  never `git -C`.
- Deployments leave commands off until a sandboxed runner exists.
- When the server refuses an app's manifest, the canvas says why. An app
  drawn with `git -C` needs to be drawn again.
- A link in a canvas opens in a new tab, never in the canvas frame. If a
  page sends the frame elsewhere, the page that loads gets nothing from the
  session (canvas-ws, canvas-kv, actions, data), and the canvas offers to
  show itself again.

**Portal.**

- The phone toolbar keeps every button in view down to 340 px wide.
- Keys pressed on a focused row of the Workspace tab no longer trigger the
  portal's single-key session commands (for example `d`, complete).
- Escape steps down out of full screen, then zen, also when nothing has
  focus. Escape in a find box, a rename, a dialog, or while typing, stays
  there.
- The main view is called "Sessions".
- The portal build writes `dist/THIRD-PARTY-NOTICES.txt`: every bundled
  component with its license text.

**Deployment and tools.**

- Azure GitOps: with `WORKSPACES_ENABLED=true` the portal pod mounts the
  node's workspace mounts at `/ws` and serves the Workspace tab
  (`PORTAL_WORKSPACE_ROOTS=a=/ws/a,shared=/ws/shared,home=/ws/home`). Its
  memory limit is 2 GiB.
- `scripts/local-pilotswarm.sh`: the whole platform on one machine
  (PostgreSQL, the portal with two workers, dev sign-in, session workspaces
  on local folders). `PS_LOCAL_WORKSPACES=on|no-defaults|no-portal|off` sets
  up each workspace case. The portal listens on 127.0.0.1 only: dev sign-in
  takes no password and agents run commands as you. The script trusts its
  repo-service PID file only while that process is the repo service.
- The reference repo service runs git directly when it already runs as the
  clone's uid (macOS has no `setpriv`). It listens where `REPO_SERVICE_HOST`
  says.
- `scripts/portal-stop.sh` stops only the process that listens on the port.
  It used to stop browsers' network processes too.
- `.gitignore` no longer hides new files under `packages/`.
- Skill descriptions fit the skills index whole (240 characters): the
  `canvas-apps` skill and three management skills were shortened. A test
  reads every bundled skill with the index's own loader.

- Validation (local): SDK unit 1,383 passed (1 skip), SDK API 40, the
  workspace suites on a real worker 112 (12 files), UI 842, web 156, TUI 22,
  MCP, deployment scripts 361, CI policy 109, browser tests 555. Each fix
  from the browser passes and the two adversarial reviews was broken on
  purpose and a test failed. A live check on the local platform opened a
  created-with folder during the first turn. The differential capture
  against v0.7.1 differs only in the `canvas-apps` skill's description. The
  all-provider run for the release candidate runs in GitHub Actions.

## 0.7.1 — 2026-09-29

- Portal: a native task that runs an agent from the person's own folder, or
  one loaded by path, is named "Loaded agent · <name>", the way repo agents
  are named "Repo agent · <name>". The worker marks such tasks.
- `get_session_workspace`: agents or skills left out for the same reason are
  grouped into one entry with their names. A repo whose agents all pin a
  model showed one line per agent. The recorded event keeps every entry.
- Docs: files that sessions add to a shared folder are not protected from
  each other when every session runs as one user; the sticky bit protects
  only another user's files. The user guide, the provider guide, the
  example's shared README and the Repo Coder's instructions now say so.
- Validation (local): SDK unit 1,296 passed (1 skip), UI 838, deployment
  scripts 357, the affected workspace suites 28 on a real worker; each new
  rule was broken on purpose and a test failed (9 of 9). The all-provider
  run for the release candidate runs in GitHub Actions.

## 0.7.0 — 2026-09-29

- Session workspaces: a session can work in a real folder — a git clone on a
  repo server, the person's own folder, or a folder shared with others —
  mounted on every worker, and keeps its files when it moves between workers.
  Set it at creation (`workspace`), from the agent (`set_session_workspace`,
  `get_session_workspace`), for a child (`spawn_agent({ workspace })`), or
  from outside (`getSessionWorkspace`, `setSessionWorkspace`,
  `retrySessionWorkspace` on the clients, Web API and MCP; a Workspace
  section in the portal and TUI). A turn whose folder cannot be reached holds
  its prompt and retries; no model call runs in the wrong folder.
  Orchestration 1.0.80; sessions without a workspace are unchanged.
- Workspace providers: a hook (`listRoots`, `ensureAttached`, `release` with
  a reason, `defaultFolders`) with a built-in provider for plain folders. Up
  to four extra folders next to the working folder. Repo agents, skills and
  instructions are adopted when the provider allows it. Default folders give
  each person their own folder and every session a shared folder;
  `load_agent` and `load_skill` load an agent or skill from a file by path.
- Prompt: the base prompt no longer tells a session its working directory may
  vanish; a session with folders is told they are durable.
- Reference deployment (`packages/sdk/examples/repo-workspaces`; the release
  test stamp with `WORKSPACES_ENABLED=true`): a repo pod with mirrors,
  per-session-tree clones, sandbox remotes and idle clone cleanup (7 days by
  default, 6 hours on the stamp), a node attacher, and shared and per-person
  folders with starter agents and skills. Deployments sign in to Azure again
  before long steps.
- Docs: [working in folders and repos](docs/user-guide/workspaces.md),
  [writing a workspace provider](docs/developer/building/workspace-providers.md),
  and the design in `docs/proposals/session-workspaces.md` (revision 8).
- Validation (local): SDK unit 1,294 passed (1 skip), UI 836, deployment
  scripts 357; the complete PostgreSQL suite 2,179 passed with 16 existing
  skips, after two test doubles gained the session manager's workspace-provider
  method; HorizonDB storage contracts 149 passed. Every new workspace rule was
  broken on purpose and a test failed. The all-provider run for the release
  candidate runs in GitHub Actions.

- Fix the `/test all` resolver's PR-comment permission and identify failed
  GitHub operations without exposing response bodies. A failed acknowledgement
  no longer leaves a pending status implying tests are still running.

- Accept maintainer `/test all` PR comments as a shortcut to the existing
  pinned-head, approval-gated all-provider Tests workflow, with an
  acknowledgement/run link and no extra GitHub App or personal token.

- Let maintainers dispatch full Tests for a reviewed, pinned PR head before
  merging, with trusted main controls, protected approval, hosted candidate
  runners and commit-specific results. Default main and release behavior remain
  unchanged; PR runs do not publish or deploy.

- Include the full MIT license and both copyright notices in every package;
  enforce packed contents before release and support additive notice repair
  for existing releases without replacing their assets or deploying.
- Align public package, builder and sample guidance with GitHub Release
  tarballs; retain a concise original-source provenance record.
- Document all 30 current high-severity dependency alerts and their upgrade
  batches. The plan does not claim those dependencies have been upgraded.

- Point active SDK/app documentation, shared UI defaults and MCP references at
  `microsoft/PilotSwarm`; use authenticated GitHub Release tarball installation.
- Move the built-in agent-package import trust prefixes to the Microsoft
  repository on GitHub's three serving hosts. Legacy personal-repository imports
  require an explicit deployment allowlist entry.
- Preserve historical migration/release references and retired starter-image
  documentation. Existing v0.6.0 release assets are not rewritten.

## 0.6.0 — 2026-09-18

- Move Microsoft repository releases to a gated GitHub Action with complete baseline and live HorizonDB testing.
- Publish the three npm-format packages and checksums as GitHub Release assets, followed by automatic deployment of the tested source commit to the Azure test environment.
- Add automatic PR builds and unit checks, dedicated CI HorizonDB provisioning, and temporary test-runner network access.
- Preserve Responses API selection for Foundry models and update release/deployment maintenance guidance.

## 0.5.79 — 2026-09-17

- Master of Agents: drag pane headers to swap contents or split the target in half at any edge. Hold Shift at a matching T-junction to extend a pane across its neighbour. Preview the resulting layout before dropping, cancel with Escape, and undo recent moves. Preserve session connections, drafts, queued prompts, scroll position, and canvas state while rearranging.
- Portal appearance: strengthen pane outlines across themes and lighten Workspace Dark activity cards. Indicate the active pane through its border and header shading without the redundant “Focused” label; keep rearrangement in header dragging rather than a separate control-panel menu.
- Session lifecycle: reset every pane bound to a deleted session to the empty **+** state, including inactive dashboards and deletions from the normal workspace or another client. Keep completed/canceled sessions and retryable connection failures in place, and preserve layout geometry when clearing a binding.
- Validation: all 468 portal browser checks passed, including 10 lifecycle regressions, drag/drop, mobile layouts, and theme coverage. Provider integration suites were intentionally skipped at the user's request for this UX release.

## 0.5.78 — 2026-09-17

- Portal navigation: focus MoA sessions immediately from cached content; keep the last ten desktop views with Back/Forward buttons and Alt/Option-plus/minus shortcuts, including the composer. Keep controls consistently positioned and available in compact Zen and hidden-chrome canvas views.
- Portal activity: let mouse, trackpad, and touch scrolling continue into the conversation at nested activity boundaries. Lightly shade tool, native-task, and Agent Update cards across all themes while retaining readable labels and plain final answers. Correct Win95 focused status contrast and preserve layout during resize.
- SDK: expose session creation and update timestamps through session-listing tools, with a new orchestration version that preserves existing histories.
- Deployment: support bring-your-own PostgreSQL without provisioning a new database; validate database URLs and selected Key Vault secret versions, isolate deployment-stage configuration, and keep secrets out of generated artifacts and logs. Support managed-identity blob storage independently of PostgreSQL authentication.
- Validation: full PostgreSQL-only release gate passed (2,076 SDK integration tests, 16 existing skips), along with 438 browser scenarios, package checks, Bicep compilation, and all four BYO manifest variants. HorizonDB integration was intentionally not run. Deployment CLI fixtures isolate ambient integration-test configuration while retaining explicit override coverage; existing assertions are unchanged.

## 0.5.77 — 2026-09-16

- Base Agent V2: include a metadata-only index of static and session-owner-authored skills and agent workflows in the session prompt. Keep other users' shared packages discoverable without automatically loading their instructions, tools, or MCP servers; use only static SDK skill directories for system-owned children without a verified human owner; preserve Base V1 behavior.
- Capability search: prefer an owner's exact-name package over equally matching shared packages from other publishers, including when the first result page is crowded.
- Portal: open saved Agent updates in a bounded preview, show a stretch-and-spinner cue while older chat history loads across retro themes, and carry queued prompts between normal chat and Master of Agents panels.
- PilotSwarm AKS: keep the deployment-specific model catalog mounted on worker, portal, and MCP deployments when their images are updated.
- Live HorizonDB validation: allow the shared durable embedder several one-minute ticks to re-embed edited facts; keep the convergence assertions and bounded deadlines.
- Validation: production build, all-provider gate, and browser regression coverage for the changed surfaces.

## 0.5.76 — 2026-09-15

- Portal transcript: render durable model commentary as ordinary visible `Agent:` messages instead of hiding milestone and progress updates behind collapsed `Agent update` disclosures. The same classification applies to live delivery and history replay.
- Streaming: retain compact `Message preview` treatment for transient deltas and preserve the existing final-answer promotion, reasoning disclosure, and stable final-response DOM.
- Validation: shared UI and complete live-turn browser suites cover commentary arriving from live events and paged history, including replacement of a transient preview by its durable transcript message.

## 0.5.75 — 2026-09-15

- Base Agent V2 discovery: require capability search before substitute tools when a user naturally names an unattached method, workflow, service, integration, agent, skill, package, tool or MCP server. Treat authored agents as reusable workflow guidance, disclose their source, and activate selected package tools or MCP servers in the current session instead of spawning an agent merely to acquire its capabilities.
- Base Agent V2 execution: report concise outcome/evidence/next-step updates after substantial milestones, continue working after each update, pursue independent paths around partial blockers, and keep driving until the requested outcome is complete or truly requires user input. The cluster default remains off, user overrides remain available, and effective Native Copilot tasks remain a prerequisite.
- Portal session catalog: load system and regular sessions independently, follow keyset cursors until every visible session is loaded, reject missing or repeated continuation cursors, and deduplicate the merged catalog. Portal requests are explicitly viewer-scoped, including for administrators, so private sessions owned by other users are not loaded.
- Management API: add compatible `systemFilter=all|only|exclude` and `viewerOnly` options to paginated session listing while preserving the existing unfiltered API default for authorized callers. Migration 0080 keeps nine-argument PostgreSQL callers compatible through the new optional system-filter argument.
- Validation: the full PostgreSQL-provider release gate passed 219 files and 2,060 tests with 16 intentional skips and zero failures; HorizonDB was intentionally not run. Live AKS checks covered natural-language DeepWiki discovery and activation, milestone updates followed by continued execution, six-page viewer-scoped catalog loading, separately paged system sessions, deduplication, and exclusion of another user's private session.

## 0.5.74 — 2026-09-15

- Base Agent V2: add an opt-in framework prompt that favors synchronous native tasks for bounded work and reserves durable agents for independent responsibility, monitoring, schedules, work beyond the turn, runtime roles, and explicit named entry points. The cluster default remains off, user overrides remain available, and V2 requires effective native tasks.
- Capability discovery: let generic and named sessions search visible static, published, and curated skills plus authored workflows, tools, and MCP servers; load selected instructions progressively; consult agent workflows as disclosed, adaptable reference material; and attach only selected permitted tools/MCP servers at a turn boundary.
- Packages: allow packages containing any combination of skills, worker tools, and MCP servers without an agent file. Preserve existing agent-package APIs while presenting these distributions as Packages in user-facing documentation and the portal.
- Discovery routing: require Base V2 sessions to search when a user names an unattached capability before substituting another tool. Match compact, spaced, and hyphenated product names, including `deepwiki`, `deep wiki`, and `deep-wiki`.
- Agent Smith and builder guidance: distinguish reusable skills and executable integrations from named agents, which remain authored workflows for complex choreography and durable entry points.
- Validation: production build and focused capability regressions passed. A live zero-agent published package supplied a skill, worker tool, and stdio MCP server to a generic Base V2 session, while V1 started without those exports attached. The HorizonDB provider gate passed 2,067 cases with three skips. The baseline gate passed 2,053 cases with 16 skips and one unchanged lease-expiry timeout under suite load; that handoff file passed in HorizonDB and in three isolated reruns without code or test-timeout changes.

## 0.5.73 — 2026-09-15

- Portal: keep pane action buttons on one row by moving status below the title in narrow panes.
- Portal: remove per-pane composers from canvases while preserving chat drafts and the optional shared composer.
- Portal: anchor visible history while older pages load and limit continued wheel/touch momentum at the page boundary to one scroll row.
- Validation: web/UI unit checks and browser UX tests only; SDK/provider integration suites were intentionally not rerun for this UX release.

## 0.5.72 — 2026-09-14

- SDK: honor runtime-only tool exclusions when binding sessions and refresh warm bindings when those exclusions change.
- Mobile: open session search in a viewport-sized overlay from the partial list, full list, or MoA picker. Keep search and sorting above scrollable results and the keyboard; selecting a session closes search.

- Validation: full baseline and HorizonDB gates exercised 2,025 SDK cases each. Baseline has 2,009 passes and 16 optional/environment skips after repairing and rerunning its stale browser contract; HorizonDB has 2,022 passes and three skips, plus all 149 live store tests. Shared unit/UI, deployment and MCP checks passed. All 314 browser UX scenarios pass after updating mobile-picker fixtures for the overlay; release builds and all three package previews passed.

## 0.5.71 — 2026-09-14

- Portal: add Saved, Recently used, and Recently updated session ordering, with accessible icon controls and explicit refresh. Keep system sessions, pinned sections, folders, and child hierarchies intact; live activity does not reorder existing rows.
- Portal: default MoA dashboards to a composer in the focused chat pane, retain independent drafts, and offer a shared composer option. Match desktop composer sizing to pane text, focus it when selecting a pane, and display activity in the pane title.
- Portal: open artifact links from MoA in the owning session's focused workspace with the artifact preview visible.
- Mobile: reserve space for sort controls in short layouts and scroll only the session list, so focusing a sort button cannot hide the top system rows.
- Deployment: set the PilotSwarm AKS worker turn timeout to 45 minutes.
- Validation: 975 unit/UI checks and 302 browser UX tests passed, with three optional skips. Production builds and all three package checks passed; live AKS checks covered desktop, the session picker, and short mobile layouts. SDK/provider integration suites were not rerun for this UX release.

## 0.5.70 — 2026-09-13

- Portal: keep session-search typing local and coalesce filtering after a 150 ms pause; apply popup query/selection props immediately instead of waiting for a controller event. Cache catalog-wide owner decoration, the expanded search tree, and normalized documents to avoid repeated scans per rendered row and keystroke.
- Search validation: 805 shared UI tests and five browser checks, including 1,500 sessions with 4× CPU throttling, paused background ticks, clearing pending edits, and composition input. A local 1,500-session selector benchmark fell from roughly 650 ms to 8–20 ms per query.

- Portal: nest native task tool calls under their owning task, with Explore/Task labels, status, and expandable arguments/results. Correlate runtime IDs across live updates and replay, remove duplicate parent disclosures, and retain normal parent calls separately.
- Portal: open active and failed tasks, collapse successful tasks unless inspected, and keep nested activity usable on mobile.
- Validation: 803 shared UI checks, 31 focused native-history checks, and 9 browser UX checks covering ownership, parallel calls, completion, failure, reload, mobile geometry, and existing tool disclosures. Portal production build passes.

- Release validation: production build, all three package checks, and 286 browser UX tests passed. The full baseline SDK gate covered 214 files / 2,014 cases (1,996 passes, 17 optional/environment skips, one lease-expiry timeout); the unchanged handoff suite passed all four cases in three consecutive sequential reruns. The clean HorizonDB gate passed all 149 provider tests and 2,010 SDK cases, with four optional/environment skips. Shared UI, deployment scripts, SDK unit, TUI/web, and MCP checks passed. The native-task browser fixture waits for completed replay and mobile remount before interacting; no production deadlines changed.

## 0.5.69 — 2026-09-12

- SDK: schemaVersion 4 agent definitions explicitly allowlist application, synchronous framework, and MCP tools per native task profile. Parent grants and existing resource permissions remain authoritative. Native tasks can perform authorized synchronous writes; durable orchestration, session control, and detached-work tools remain unavailable. Runtime attribution and duplicate-call protection cover native application callbacks.
- Portal: retain the normal desktop/mobile splash while history loads, with “Loading conversation…” beneath the artwork.
- Portal: follow Safari's visual viewport height and pan independently; remove the hidden session row during composer keyboard takeover so chat fills the available area.
- Tests: native policy, actual SDK/CLI callback/MCP integration, and Chromium/WebKit keyboard geometry coverage. Verify external-suite execution independently of compact reporter formatting. Real CLI correctness fixtures allow bounded cold-start/resume time without changing production deadlines; stale portal/API fixtures follow the current navigation and module-loading contracts.

- Validation: full baseline gate executed (214 integration files / 2,014 cases), plus all 282 browser UX tests. The initial integration run had 1,985 passes and 12 failures; corrected stale fixtures and bounded CLI fixture budgets, then reran failing cases. Unchanged delegation, recovery, state and crash cases passed repeated sequential checks after parallel-run timing failures. All 18 native SDK/CLI cases pass, including external writes, MCP narrowing, warm/cold policy changes and durable-tool denials. The baseline retained its 17 standard optional/environment-gated skips; no HorizonDB overlay was run. Production timeouts were not changed.

## 0.5.68 — 2026-09-12

Expose Agent Smith's tool bundle to the opt-in Generic Superagent identity.

- Give Generic Superagent the same diagnostic, package inspection, authoring, publication, and session-management tools as Agent Manager, using the existing per-invocation owner/admin authorization checks.
- Expose the same admin-only feature tools when its owner is an administrator.
- Existing agent identities, authorization rules, native task behavior, and default tool bundles remain unchanged.
- Includes v0.5.67's UX improvements. No additional test suites were run for this scoped follow-up; release builds and package checks were performed.

## 0.5.67 — 2026-09-12

Reliable session switching and fewer network waits on slow connections.

- Keep session selection local after navigation, reject saved-profile reads that span local edits, and track all queued preference saves.
- Prevent background refreshes and outdated navigation attempts from attaching the wrong session's live updates.
- Fetch history and details concurrently, overlap session and folder catalogs, share in-flight history reads, and avoid overlapping periodic catalog polls.
- Show explicit loading and retry messages while conversation history is unavailable.
- Include the consumer-owned external Vitest suite support already on main.
- Validation: UX coverage and focused delayed-response regressions; release build and package validation. Full integration suites were intentionally not run for this release.

## 0.5.66 — 2026-09-11

Fast browser-side session search across the workspace and Master of Agents.

- Search the sessions already loaded in the browser by title, topic, summary,
  owner, agent, group, model, status, or session ID. Rank exact and phrase
  matches ahead of prefixes, substrings, and bounded typo matches.
- Support structured filters such as `author:`, `agent:`, `group:`, `model:`,
  `status:`, `topic:`, `summary:`, and `id:` without issuing a server query.
- Keep the search control fixed below the desktop list and use a compact,
  explicit search action on mobile. Reuse the same control in the Master of
  Agents session picker, preserve collapsed state, and restore list scroll when
  search is cleared.

## 0.5.65 — 2026-09-11

Named agents retain their own instructions and tools across delegation and
restart. Parent-requested child cleanup no longer triggers a redundant model turn.

- Keep a delegated named agent's prompt, tool handlers, declarations, MCP grants,
  identity and mobile splash on its selected shared, private or deployment copy.
  Refresh the binding at turn boundaries, resuming the Copilot handle when its
  instructions or tool declarations change; fail closed when the copy disappears.
- Remove `required_tool` from `spawn_agent`; discover caller-visible static and
  published roles through `ps_list_agents` and select an exact `agent_name`.
  Align base/native prompts and selection evaluation to prefer matching specialists.
  Preserve the named definition's startup requirement and accept `task` as its assignment. Named
  children use their own extra tools and instructions plus platform defaults;
  reject caller tool/system overrides, including empty values.
- Keep unnamed children from inheriting package identity, privileged roles or
  package handlers. Drop inherited detached package tools and reject explicit
  requests for them.
- Admit `ps_list_agents` through the base tool defaults and list only selectable
  caller-visible definitions, with exact shared/namespace references and role
  metadata. Keep selected static namespaces bound through child startup and
  refresh, including their own prompt, declarations and MCP grants.
- Reserve the complete native and platform tool namespace when loading packages,
  including tools attached only to privileged sessions.
- Preserve each child's explicit contract across SDK creation and restore its
  parent/depth from the catalog when another API client sends the first message.
  Grandchildren do not inherit their parent's own child contract.
- Preserve root application-tool additions across named-definition refresh and
  persist explicit logical depth across clients. Restore the saved agent ID at
  first start so named startup requirements apply on every portal/worker.
- Record parent-requested child completion, cancellation and deletion as cleanup
  audit events instead of waking the parent model with its own acknowledgement.
  Preserve child answers during status polling and keep explicit waits working.
  Track result provenance so literal answers such as `done` or `failed` are
  preserved while orchestration exit output cannot replace a child answer.
  Genuine child updates and externally requested termination still notify parents.
- Freeze orchestrations 1.0.73 through 1.0.77; active 1.0.78 keeps capability-tagged
  handoffs and removes the spawn capability selector. Legacy activity handlers
  remain for frozen histories.
  Upgrade with a drain-first replacement of incompatible workers; see the
  [upgrade guide](docs/developer/building/agent-handoff-upgrade.md).
- Prevent Copilot CLI's GitHub-only `snippy` field from reaching OpenAI/Azure
  BYOK chat-completions requests. Keep native GitHub and Anthropic clients on
  their original transport, with separate client pools and compatibility tests.
- Bound final Copilot client cleanup after the durable runtime drains, using
  the SDK force-stop fallback for stalled detach requests. Preserve snapshots
  and session locks; ordinary session eviction retains its existing behavior.
- Stop provider polling when worker shutdown begins, settle admitted system-agent
  startup before closing storage, and restore exactly one poller on restart.
- Retry transient Windows directory rename failures during snapshot hydration
  with a bounded backoff.

## 0.5.64 — 2026-09-09

Cluster and user feature flighting, bounded native Copilot delegation, and
clearer live session activity.

- Add code-defined feature flags with cluster and user settings across the SDK,
  management API, web API, MCP, Resource Manager, Agent Smith, and admin UI.
  Workers refresh policy revisions without rebuilding agent packages; running
  sessions apply changes at safe turn boundaries.
- Ship `copilot.native_tasks` disabled by default. When policy enables it,
  eligible Copilot sessions may delegate synchronous local work to
  `swarm-explore` and `swarm-task` on the same worker. Durable agents remain the
  route for long-lived or wide fan-out work. The proposed
  `swarm-rubber-duck` profile remains disabled.
- Show abridged native-task lifecycle entries inline in chat while preserving
  detailed child activity outside the parent answer. Keep warning cards in
  transcript order as a session continues.
- Render escaped newline sequences correctly in Question cards and keep chat
  content isolated to its owning session during rapid navigation.

## 0.5.63 — 2026-09-07

Faster Master of Agents navigation, stable reading positions, and compact
mobile controls.

- Drag desktop MoA tabs to reorder them and save that order in the user profile.
  Cache visited dashboard views in browser memory for immediate display when
  switching back; refresh session content only while its dashboard is visible.
  Preserve drafts, panel state, and subscriptions across rapid switches.
- Keep the mobile session title and status on the left, with a triangle-only
  MoA picker on the right. Avoid a second tab row, overlapping icons, and mobile
  drag reordering. Restore the compact Stop control beside Send while working.
- Center the session list on the newly focused session, including navigation
  from MoA panels. Preserve the reading position when new chat activity arrives;
  follow new content only while the reader is at the bottom. Keep older-history
  loading anchored and prevent delayed requests from reclaiming focus.
- Use an X for Close panel and retain the trash can for Delete session. Closing
  a panel leaves the session available to reopen.
- Search skills when explicitly requested or when a task needs knowledge beyond
  the current context. Answer routine greetings, arithmetic, and status questions
  directly, and reuse already loaded relevant skills.
- Update the Duroxide dependency to 0.1.29 or later for compatibility with the
  deployed storage migrations. No PilotSwarm orchestration or CMS schema change
  is introduced in this release.

## 0.5.62 — 2026-09-07

Multiple personal Master of Agents dashboards, live tool activity, durable
question handling, explicit spawn context, and refined responsive controls.

- Add up to five personal MoA dashboards with responsive desktop tabs and a
  mobile picker. Preserve per-dashboard layouts, selection, session drafts,
  attachments, and pending sends when switching. Protect saved layouts from
  older clients overwriting the new format.
- Keep the proportional mobile panel map visible while its session list scrolls.
  Default touch sizing off on desktop and on on mobile, with separate saved choices.
- Use a diagonal arrow for panel focus. Show session details directly inside
  the control panel, with scrolling on smaller screens.
- Show tool and cross-agent calls in chat as collapsible first-line previews;
  keep disclosure state through progress and completion. Empty-response
  diagnostics remain in Activity rather than warning cards.
- Expose model reasoning strengths, context tiers and capacities; let spawned
  agents explicitly select a supported context tier.
- Rename the Agent Manager package display name to Agent Smith, preserving IDs
  and routing configuration.
- Stop replayed questions and old saved responses from reopening the answer
  composer. Bind answers to their observed question/iteration so a second
  writer's late answer cannot answer a later question. Render legacy generic
  question placeholders as the preserved user answer only.
- Reconcile legacy merged system-message receipts by their exact client message
  identities so acknowledged prompts do not remain in the optimistic outbox.
- Document the proposed durable scheduler operation protocol and its adversarial
  test plan without changing runtime scheduling behavior.

## 0.5.61 — 2026-09-06

Mobile focus workspaces, stable live status, provider-budget recovery, and responsive portal controls.

- Desktop toolbar groups adapt to available header space without overlapping;
  narrow session panes keep their titles above the action buttons.
- Mobile Zen now opens the shared searchable session picker from its header, including session details, canvases, and the new-session + action.
- Move mobile Zen and MoA activity and queue counts into the existing header;
  remove the reserved footer strip and keep queued prompt bodies in the transcript.
- Expose the active panel control menu in the mobile MoA header so splitting,
  replacing, and removing panels are accessible by tap.
- Align the mobile composer label and input; move Zen entry to the chat header.
  Keep the MoA session picker usable above the phone keyboard and measure
  wrapped tooltips against the visible viewport.
- Align desktop Zen restore at the right edge in a shorter strip; show panel
  title-bar controls only for the focused panel, with a brighter theme-aware ring.

- Add mobile Zen with a session dropdown, restore button, and compact composer.
- Bring the personal MoA workspace to phones: one panel at a time, a minimap
  preserving saved desktop geometry, and clockwise/reverse swipe navigation.
  Keep drafts and scroll positions while switching; protect native horizontal
  scrolling and retain a full-sized selection list for tiny map panels.
- Use a short mobile composer placeholder and matching 16px input text.
- Reject stale status snapshots in both directions, preserve status ordering
  through detail polling, and reserve the chat status baseline to prevent flicker.
- Match budget models to runtime provider pools, retain existing capped models
  without a catalog, and expose catalog errors with retry. Agent-driven budget
  changes now wake affected paused sessions to recheck admission.


## 0.5.60 — 2026-09-06

Personal desktop Master of Agents, session-navigation reliability, and chat UX.

- Replace obsolete ZIP-extractor tests with coverage of the shipped tar.gz
  extractor, including traversal, link, and unsupported-format rejection.
- Keep routine MoA autosave status hidden. Show a retry icon only if saving fails.

- Move MoA split-right/below shortcuts into panel headers, including the empty
  workspace. Center reset and zen in the header. Replace the session-picker pin
  with the standard new-session plus icon and restore its confirm checkmark.

- Make MoA one personal workspace, with no dashboard tabs, names, sharing,
  or links. Migrate the selected populated legacy layout, falling back to the
  first populated layout. Keep clear and zen icons centered in the header.
- Give MoA one bottom composer bound to the focused session; Tab/Shift+Tab
  cycles panels with automatic composer focus. Arrow keys retain native editing.
  Add Create New Session to the picker and group session/panel controls behind
  a sliders icon. Keep zoom in the panel title bar. Normal session sharing is
  unchanged; MoA omits sharing and link controls.

- Shrink the mobile composer after send acknowledgement changes its wrapped
  placeholder. Keep long drafts bounded and internally scrollable.
- Select and open newly created sessions despite stale catalogs or filters.
  Preserve drafts and prevent an older load from taking over the subscription.
- Keep warnings in chronological chat history after recovery. New messages
  appear below them without a reload; retry updates preserve the card's DOM.

- Preserve multiline tool-call disclosures as single records when integrating
  the released chat-call UI, preventing stale rows after session switches.
- Render escaped newlines as paragraphs and lines in pending and answered
  Question cards, preserving code literals, Windows paths and stored answers.
- Distinguish saved intermediate `Agent update` disclosures from live `Message
  preview` output. Streaming-disabled sessions and old history never show live
  preview labels or status; final answers retain normal chat formatting.
- Keep plain completed replies beside their timestamp and `Agent:` prefix,
  without an unnecessary line break. Preserve separate headers for code,
  tables and reasoning, and retain existing DOM through preview promotion.
- Present message previews as compact canvas-style disclosure rows instead of
  bordered cards. Expanded content still fits short replies and scrolls within
  a bounded viewport; keyboard toggling and reading position are preserved.

## 0.5.59 — 2026-09-05

Cluster-scoped administration, Azure/OpenAI request compatibility, updated
Copilot SDK/CLI, and stable chat previews and warning cards.

- Add operator-controlled `AUTHZ_ADMIN_SCOPE=cluster`: administrators retain
  health/configuration controls and every user's token accounting, but ordinary
  session/package ownership and shares apply to their direct content access.
  System-session admin access and genuine system-agent authority remain unchanged
  (the system-mediated bypass is explicitly deferred to phase 2).
- Redact private accounting labels and worker inventories, revalidate open
  session streams, clear revoked views, and recheck staged package publications.
  Additive CMS migration 0075 preserves sessions, grants and usage ledgers.
- Pin Copilot SDK 1.0.13 and CLI 1.0.83, using the SDK's bundled platform runtime
  through explicitly isolated stdio clients. Strip the leaked top-level `snippy`
  field only on OpenAI/Azure BYOK chat-completions requests; native GitHub
  Copilot and Anthropic/WIF transports remain unchanged. Apply the same boundary
  to durable sessions, titles and distillation, with provider-switch isolation.
- Add real SDK/CLI protocol tests for all BYOK provider types, streaming and
  non-streaming tool calls, usage, warm turns, cold resume and rotating WIF
  credentials, plus a separate credentialed live-provider validation runner.
- Render attributed question confirmations as one Question card plus the human
  answer, replacing the optimistic exchange without duplicating it under “You”.
- Keep API/retry warning cards stable across catalog/detail refreshes and retry
  count changes, clearing them on recovery or terminal status.
- Mobile session lists stop scrolling when the finger lifts; remove inertial
  fling while preserving axis-locked panning and tap selection.
- Ignore Copilot progress-only notifications when accumulating live text, so
  answers grow smoothly instead of resetting to individual fragments. Empty
  chunks no longer clear retained answers or reasoning or bypass pacing.
- Streaming and saved interim output use collapsed canvas-style preview cards.
  Expanded cards fit short content and scroll within a shaded maximum-height
  box for longer content; reading above the bottom
  pauses follow mode. Hidden markdown is parsed only on demand. The final answer
  becomes normal timestamp/`Agent:` prose at the successful turn boundary,
  preserving its response and reasoning DOM. History reloads follow the same rule.
- Preserve links inside bold/italic text and headings so artifact links render
  as the existing artifact viewer cards instead of raw Markdown.
- Add `gpt-6-astra` to the GitHub Copilot catalogs for local and AKS setups.
  Reasoning: low, medium (default), high, xhigh, max. Context: 272K default or
  872K extended prompt tokens inside a 1M total window. Existing GHCP provider
  instances inherit the model; defaults and credentials are unchanged, and
  Copilot entitlement/model policy still apply.

### Validation

- Full `./scripts/run-tests.sh --all-providers` passed before release preparation:
  1,597 baseline SDK tests, 1,610 HorizonDB-backed SDK tests, and 149 HorizonDB
  storage tests. Existing skips: 14 baseline and one HorizonDB SDK case.
- All 113 browser tests passed. Authorization regression suites include private
  session/package denial, staged publish revocation, exact all-user accounting,
  and stale HTTP/WebSocket response invalidation.
- An initial shared-test embedder timeout was resolved after operator-approved
  cancellation of stale test loops. Data and assertions were preserved; the
  unchanged complete combined run then passed. See the validation report.
- The operator approved reusing that full pass for this release. Build and
  package checks run again; test suites are not rerun for version metadata.

## 0.5.58 — 2026-09-04

Opt-in live chat previews, smooth reasoning-to-answer transitions, enforced
named-agent startup tools, and chromeless shared canvases.

### Added

- **Ephemeral live chat.** Set `PILOTSWARM_LIVE_TURN=1` on workers to stream
  coalesced reasoning and answer snapshots over a generic CMS live plane.
  PostgreSQL migrations 0073/0074 keep this state separate from durable
  history; both orchestration/facts provider configurations are supported.
- **Stable streaming presentation.** Delayed reveal, bounded visible dwell,
  persistent expandable reasoning, and a decoration-only completion fade.
  Fast responses skip transient chrome. Completed answers win over late
  previews; idle cleanup is scoped to its own stream.
- **Generic live-topic API.** Authorized `getLive` reads and WebSocket
  subscriptions with retained bursts, gap recovery, bounded queues,
  monotonic snapshots, and reconnect refresh.

- **Enforced named-agent startup tools.** Schema-v3 agent definitions may set
  `initialRequiredTool` to one of their declared tools. PilotSwarm verifies a
  real execution event on the initial turn, fails immediately when the handler
  is unavailable, issues one bounded same-turn correction when the model
  answers from memory, withholds that unsupported answer and its live stream
  from consumers and the durable transcript, and then fails closed without
  entering the generic retry loop.
  The turn-level contract survives provider-budget pauses and applies to
  direct starts, worker-managed system agents, Agent Manager verification
  sessions, and both inline and durable child-spawn paths. Orchestration
  `1.0.71` is frozen and new sessions use `1.0.72`.
### Fixed

- Cached rendering for unchanged transcript items; token bursts can no longer
  bypass update pacing. Oversized previews pause with an explicit label while
  durable final answers remain complete.
- Canvas share links can hide page chrome; restored canvas views and modal
  layering no longer leave the pane divider painted through dialogs.
- Shared sessions identify the owner clearly. Model-selection and
  orchestration-registry fixtures follow the current supported versions.

### Maintainer workflow

- CLI installation scripts consume all three GitHub release tarballs.
- Added adversarial coverage for streaming identity, final/idle races,
  subscriber replacement, slow consumers, reconnect recovery, and actual
  browser DOM continuity through settlement.
- The group-deletion concurrency test observes its expected rejection
  immediately, avoiding a spurious unhandled-rejection failure without
  weakening the foreign-key assertions.

## 0.5.57 — 2026-09-02

Tools get a private, durable place for state; the portal stops re-rendering
the whole app on every keystroke; a session's workspace layout follows it.

### Added

- **`invocation.facts` for worker-registered tools.** A tool registered with
  `worker.registerTools()` now receives a facts accessor on its invocation
  context, next to `durableSessionId`: `read`, `store`, `delete`, each bound
  to one of three scopes — `session` (default), `root` (the spawn tree's root
  session), or `shared` (cluster-wide). Reads are exact, by scope key, never
  a LIKE pattern. Runtime context only; never in a tool schema, never sent to
  the model. Design: `docs/proposals/tool-context-facts-accessor.md`.
- **The `tools/` fact namespace belongs to tools.** `store_fact`,
  `bulk_store_facts`, `read_facts`, `delete_fact`, `facts_search`,
  `facts_similar` and the crawl queue (`facts_read_uncrawled`) refuse it for
  EVERY agent identity, the Facts Manager included, and strip such rows from
  every result. A host reserves more prefixes with the new worker option
  `reservedFactPrefixes`. Backslash-escaped LIKE patterns (`tools\/%`) are
  unescaped before the check, which also closes that hole for the older
  reserved prefixes.
- **Per-session desktop views.** The portal remembers, per session and per
  device slot, which optional columns are open (canvas, diagnostics, zen) and
  how the right side is sized, and restores that when you return to the
  session. A session with no stored view opens as sessions plus chat.
  Stored in the profile as `sessionViews`, newest record wins across
  devices, capped at 300 sessions. Phones keep their current layout.
- **Agents budget table: select all / clear all** in the header checkbox.

### Fixed

- **The portal re-rendered the whole app on every keystroke, poll and live
  event.** `selectCanvasView` built a fresh array per call, so its
  shallow-equality check failed on every dispatch for the app root and the
  toolbar. It is memoised now (including the agent's canvas flip tick). With
  the chat pane's outbox array made stable, a keystroke re-renders the
  composer alone. Measured on a phone viewport with a 600-turn transcript:
  script per keystroke 1.9 → 0.8 ms, forced layouts 3.3 → 1.35.
- **Composer auto-grow forced two full-page layouts per character.** It only
  zeroes-and-measures when the text may have shrunk or the box resized.
- **A linked session by another user now appears in the session list.** A
  deep link to a session whose owner is outside your owner filter adds that
  owner to the filter, durably, with a notice naming them. A late profile
  read cannot drop the owner again. The transient exception remains only for
  unowned or system sessions.
- **The Warning and Question cards flickered on every poll.** The session
  detail read rewrote the catalog row to "running" while the runtime itself
  still reported "error", so the list and the detail disagreed on every
  cycle. The row is left alone when the runtime reports the error
  (`resolveStaleRunningRowRecovery`). The cards also stamped the session's
  rolling `updatedAt` as their time; they use the event that raised them.
- **Header status text ran under the toolbar buttons** at narrow widths.
- **ArrowDown on the diagnostics seam also moved the session selection.**
  The global shortcut handler now ignores keys a focused control handled.

### Tests

- Unit: facts accessor (exact reads, three scopes, delete), the `tools/`
  reservation across every fact tool for every identity, the LIKE-escape
  bypass, per-call prefix sets, the crawl queue; per-session views; canvas
  view identity; card timestamps; deep-link owner admit.
- E2E: agents budget clear-all (the stub now serves the agent pivot),
  toolbar status ellipsis. The budget toolbar test expects three tabs, as
  shipped since 0.5.53.

## 0.5.56 — 2026-08-31

A resume override becomes field-level, completing 0.5.55.

### Fixed

- **A partial `resumeSession(config)` before a session's first message no
  longer erases its creation config.** 0.5.55 made the creation config
  durable, but kept the old precedence: any in-memory map entry replaced
  the stored config wholesale. A partial resume — the realistic case being
  `{ tools }` to re-attach handlers — therefore clobbered the agent
  binding, system message and tool names with absence. The start config is
  now a field-level merge, durable under explicit: fields the caller
  actually set override; everything else inherits from the catalog row.
  An unset `waitThreshold` inherits the creation-time value rather than
  this process's default; the default applies only when neither side set
  it.

### Tests

- A fourth cross-replica integration test: create the agent session on
  client A, resume on client B with `toolNames` alone, first message via B
  — the override is honored, the binding is inherited from the row, and
  the safety net is asserted idle. Verified red with replace semantics
  restored. A sixth projection unit test pins that the no-fallback
  projection leaves `waitThreshold` unset so the merge can inherit it.

## 0.5.55 — 2026-08-31

The creation config becomes durable — the proper fix behind 0.5.54's
safety net.

### Fixed

- **A session's creation config now survives the process that created it.**
  0.5.54 diagnosed the bug: the config lived only in an in-memory map on the
  API-server process that handled the create, and the orchestration is
  started by whichever process handles the first message — behind a load
  balancer, routinely a different one, so the durable input started empty.
  0.5.54's worker-side backfill restored the agent binding from the catalog
  row; it could not restore a custom system message, tool names, or a child
  contract, and it had to re-fire (and re-announce) every turn because the
  input itself was beyond repair.

  Now the create persists the full serializable config to the session
  catalog row (migration 0072, nullable `creation_config` JSONB on
  `sessions` — additive, no proc change, no backfill), and the orchestration
  start restores it whenever the in-memory map misses. One projection
  function (`projectSerializableSessionConfig`) produces both the persisted
  shape and the start shape, so this seam cannot silently drop fields again
  — it had eaten `reasoningEffort` once before. The stored config is read
  through a dedicated narrow query, deliberately NOT joined into the shared
  `getSession` row: the web `getSession` op hands that row to any viewer
  with read access, and a stored system message is the owner's business.
  The extra query runs only when the map misses — never on the per-turn
  path.

- **The 0.5.54 backfill stays as the safety net** for sessions whose
  durable input predates the fix, and its `session.bound_agent_restored`
  event is now announced once per session per worker process instead of on
  every turn.

### Tests

- 5 unit tests for the projection (field pass-through, tool-name merge,
  round-trip identity between the persisted and start shapes). The
  integration file grows to three cross-replica tests: an agent session
  created on client A and first-messaged on client B keeps its agent
  durably — and asserts the safety net stayed idle, so a silent fall-through
  to the backfill fails the test; a custom systemMessage and toolNames —
  the fields the safety net cannot save — survive the same split; and a
  legacy row (creation_config nulled) heals through the backfill with the
  restored-event recorded exactly once across two turns. Each layer
  verified red with its mechanism disabled: no-persist fails the first two,
  no-restore fails the first, no-backfill fails the third.

## 0.5.54 — 2026-08-31

An API-created agent session now always gets its agent's instructions.

### Fixed

- **A session created through the Web API ran without its agent prompt and
  without its agent's MCP servers.** A top-level session's creation config
  lives in an in-memory map on the API server process that created it, and
  the orchestration is started lazily by whichever process handles the FIRST
  message. With more than one portal replica behind a load balancer, that is
  routinely a different process: the lookup missed and the orchestration was
  started with an empty config — `{"waitThreshold":30}` verbatim in the
  durable input, measured on a live fleet. The session still LOOKED bound
  (the CMS row's agentId drives the title, listings, and the agentIdentity
  fallback), which is why it went unnoticed: the only things keyed off the
  lost `boundAgentName` were the agent prompt layer and per-agent MCP
  grants — precisely the parts with no other fallback. The portal UI never
  hit it (it sends the initial prompt inside the create call, on the create
  process), and sub-agents never hit it (the worker stamps their binding
  itself), so every human-driven path looked healthy while every scripted
  path was silently agentless.

  The fix mirrors the existing catalog-authoritative model adoption: on
  every turn, when the orchestration input carries no `boundAgentName` and
  the session's catalog row names an agent that resolves to a loaded USER
  agent, the worker restores the binding from the row
  (`resolveBoundAgentBackfill` in `session-proxy.ts`) and records a
  `session.bound_agent_restored` CMS event. System agents are never
  backfilled — that would hand them the app default layer they deliberately
  do not get. Because the heal runs per turn, every existing broken session
  recovers on its next message with no migration.

### Tests

- 7 unit tests for the backfill guard set, and one integration test that
  fails the way production fails: client A creates the agent-bound session,
  client B — a separate client instance whose in-memory config map never saw
  the create — sends the first message. Without the fix the reply provably
  lacks the agent's instructions; with it, the binding is restored and the
  heal is observable in the event stream. Both verified red with the fix
  disabled.


## 0.5.53 — 2026-08-31

A third off the base prompt, private skills that load on demand, and a ledger
that can now answer "which agent spent this?"

### Added

- **Tokens by agent.** The usage ledger has carried `agent_id` on every
  settled turn since 0.5.48, so tokens-per-agent and tokens-per-turn were
  always one `GROUP BY` away — this release adds that pivot end to end.
  New CMS function `cms_provider_usage_agents` (migration 0071) returns
  per-agent totals, turns, sessions, the models each agent ran and a per-day
  series, plus a flat day-by-agent series; it reuses the summary's viewer
  scoping, so an admin sees the cluster and everyone else sees their own
  turns. New operation `GET /providers/usage-agents`. The Providers screen
  gains an **Agents** tab: daily tokens stacked by agent, and a table of
  agent / models / turns / sessions / total / tokens-per-turn / cache split /
  share / trend. Untick a row to drop that agent from the chart; click a
  column to sort. Turns from a session bound to no agent are reported as
  `(none)` rather than dropped — those tokens are real. The same capability
  reaches the MCP surface as `get_provider_usage_agents` and the Token
  Manager agent as a tool of the same name, so an agent that manages budgets
  can ask which agent is spending without iterating sessions.

- **A user-scope package's skills can be loaded on demand, by their owner.**
  Progressive skill discovery (0.5.45) indexes each skill as one line in the
  prompt and serves the body through `load_skill` only when a task needs it.
  That catalog was fleet-wide, and every session can call `load_skill`, so a
  user-scope package's skills — private to the person who published them —
  had to be left out of it. Their only route into a prompt was the
  `skills:` frontmatter declaration, which pastes the whole body in on every
  call whether or not it is used. The catalog is now owner aware: the worker
  keeps private skills in a second map keyed by owner
  (`_ownerScopedSkills`), and the session manager hands each session the
  shared list plus its own owner's bucket. Their names are listed in that
  session's prompt in a section of their own, so the model knows what it can
  ask for. A person's own copy wins a name collision with a shared skill.
  Nobody else can see or load them — not another person, not a system
  session, not an ownerless one — and a session whose owner cannot be read
  falls back to the shared list, because a failed identity lookup must never
  hand out somebody's private skills. This is what lets a user-scope package
  drop `skills:` and stop paying for bodies it may not use.

### Changed

- **The base agent prompt is a third smaller, with no rules lost.**
  `default.agent.md` goes 26,981 → 17,810 characters (version 1.19.0), and it
  rides on every model call of every session: measured on a live cluster, the
  system-message cost per call fell from 13,367 to 11,107 tokens on Claude
  Sonnet 5 and 12,303 to 10,424 on gpt-5.6-sol. The Critical Rules section
  had grown to thirty numbered rules with four duplicated numbers and several
  restatements of the same instruction; it is now fifteen, each said once.
  Every rule's meaning is preserved — the compression was audited sentence by
  sentence against the previous text, and the five test files that pin prompt
  phrases pass unchanged. The sub-agent spawn preamble (4,338 → 2,871 chars)
  and the `wait` tool description (765 → 611) got the same treatment.

- **The tokens-per-day chart is always linear.** It used to switch itself to
  a log axis when one day towered over the others. On a stacked bar a log
  axis is a lie: segment boundaries sit at the log of the running total, so
  equal heights mean equal ratios, not equal amounts — a segment worth 0.002%
  of the day could fill a quarter of the bar. The axis is now linear always;
  a spike is allowed to look like a spike.

### Tests

- 8 new tests for the owner-aware skill catalog in `skills-index.test.mjs`:
  the owner can load hers and her prompt lists it; another person, a system
  session and an ownerless session all get the shared list only; a thrown
  owner lookup falls back to shared; the shared list is passed through
  untouched when no user-scope package exists; collision resolution; the
  live map is re-read so a republish reaches open sessions; sort and clip
  match the fleet-wide index; and both catalogs are refilled in place on
  reload, since the session manager holds them by reference. Each verified
  red under three mutations — a catalog that ignores the owner, private
  skills leaking to every session, and the worker putting user-scope skills
  back in the shared catalog.

## 0.5.52 — 2026-08-30

Sessions stop paying for their own wake-ups. Orchestration 1.0.71.

### Fixed

- **A wake-up no longer throws away the provider's prompt cache.** Every
  wake-up (timer end, cron fire, child update) hands the model a short
  `[SYSTEM: …]` note saying why the session woke. That note was rendered
  into the SYSTEM message — the first bytes of every request — so each
  wake-up changed the prefix and the provider re-read the entire context
  behind it. Measured on a busy fleet: 12–19% cache hit on the first call
  after a wake-up, against 93–99% when the prefix is stable. The note now
  rides at the tail of the USER turn as a `<system_context>` block
  (`prompt-system-context.ts`); the system message stays byte-stable.
  Live A/B on the same prompts: gpt-5.6-sol wake-ups went from 0% cached to
  99%, Claude Sonnet from 62–65% to 99%. Transcripts keep their old shape —
  the note is still recorded as `system.message`, and `user.message` is
  persisted without the block. Orchestration ≤1.0.70 keeps the old delivery
  through the hand-off window; 1.0.70 is frozen in its own directory.

### Changed

- **A parent wakes for its children less often.** Four related changes:
  a child's bare `wait` ("I am sleeping, will check again") is now a
  heartbeat and does not wake the parent — the new `wait(material=true)`
  is the child's way to interrupt with something the parent must see, a
  verdict hint still gets through, and the QUESTION-FOR-PARENT coercion is
  untouched; a buffered child digest whose parent's own wait/cron fires
  within 60 seconds waits for that turn and rides into its prompt instead
  of causing a wake-up of its own (a failed or cancelled child still wakes
  the parent at once); the digest buffer window scales with fan-out
  (15s × children, 30s–5min); and a child's completion is never overwritten
  by its later wait inside one buffer window. Live A/B (parent + three
  waiting children + cron): 6 turns → 4, input tokens −29%, child-triggered
  wake-ups 2 → 0, same final answer.

- **`check_agents` reports what changed, not everything.** Children changed
  since the parent's last call get the full block (Output capped at 1,000
  chars, with `read_agent_events` for the rest); unchanged children are one
  roster line each; `full=true` returns everything. On a busy fleet the old
  full dump was 5–13K chars per call with 84% of lines identical to the
  previous call — and every copy stays in the transcript. The
  what-did-the-parent-last-see memo is a CMS event, so it survives worker
  moves; if it cannot be read, the report falls back to full.

- **Base agent 1.18.0** teaches both: a plain `wait` does not wake your
  parent, and `check_agents` is a delta.

### Observability

- **`session.prompt_sections` events.** The composer fingerprints each
  dynamic system-message section per turn and records an event when one
  changes, with the size delta. This is how the remaining prefix movers get
  found — it already named the next one: the RECURRING-TASK block appended
  after a session's first turn, worth exactly one cache miss per session.

### Tests

- New: 4 tests driving the real 1.0.71 generator (wake note in the user
  turn, retry-once, system-only retry), 9 child-wake tests (digest hold,
  scaled window, rank-based replace, wait suppression, material, question),
  6 classifier tests, 8 delta-report tests, 7 block round-trip tests, and
  the 1.0.71 freeze pins. Every behavioural pin verified red with its fix
  disabled.


## 0.5.51 — 2026-08-29

Sol Fast joins the model list, and a collapsed session stops hiding its own
child count.

### Added

- **`gpt-5.6-sol-fast` on the `github-copilot` provider.** GitHub Copilot
  offers it as "GPT-5.6 Sol Fast (Internal only)": the same capability tier and
  the same ~921K-token window as Sol, tuned for lower latency, at roughly twice
  Sol's per-token cost. It is declared exactly like Sol — both context tiers,
  and deliberately **no** `contextWindowSizes`. For a first-party Copilot model
  the service supplies the real window; `modelCapabilities` is sent only for
  BYOK providers (see the guard at the `sessionConfig` call site in
  `session-manager.ts`), so declaring our own numbers here would replace
  Copilot's with a guess.

- **`none` and `max` thinking levels on the GPT-5.6 models.** Sol, Sol Fast,
  Luna and Terra all accept `none, low, medium, high, xhigh, max` upstream, but
  the catalog listed only the middle four, so both ends were missing from the
  picker for no reason. Set per model against the live Copilot record rather
  than across the provider: the Claude models offer no `none`, and Grok and
  MAI-Flash offer neither.

### Fixed

- **The `[+N]` badge survives a narrow session pane.** A collapsed parent shows
  the number of hidden sub-agents as `[+4]` after its title. The portal clamps
  the title with `text-overflow: ellipsis` and the badge trailed it, so on a
  narrow pane the badge was the first thing cut — and that count appears
  nowhere else on the row, so a parent with four hidden children rendered
  exactly like a childless leaf. The badge run is now tagged
  `role: "collapseBadge"`, and the portal lifts it out of the clamped span and
  pins it beside the context column, which never shrinks. It stays inline in
  `titleRuns`, so the TUI — which does not clip — renders it exactly where it
  did before.

### Tests

- `collapse-badge-clipping.test.mjs` locks the split contract: the badge is
  tagged, splitting on the tag leaves the title intact, the badge stays
  directly after the title for non-clipping renderers, and an expanded parent
  carries no badge.
- `starter-model-config.test.js` now pins `none…max` and the `medium` default
  on all four GPT-5.6 models, so dropping either end of the range fails.

### Maintainer workflow

- `package-lock.json` tracks the release version again. 0.5.50 bumped the three
  published `package.json` files but not the lock, which had been left at
  0.5.43.


## 0.5.50 — 2026-08-29

A scheduled session's detail box is readable again.

### Fixed

- **The WAITING line is one glance, not a document.** `waitReason` carries two
  different kinds of text: `wait` asks the model "why you're waiting" and gets a
  sentence, while `cron` asks "what to do on each wake-up" and gets an
  INSTRUCTION — the real wake-up prompt, replayed on every fire and routinely
  several paragraphs. Both land in the same column, and both were printed in
  full, so a cron session's box was its entire next-turn plan under a one-word
  label. The display is now clipped to ten words, or 72 characters if ten words
  run longer than that — these instructions carry session UUIDs, and ten of
  those words measured 100 characters. Newlines are flattened first, the cut
  falls on a word boundary, and trailing punctuation is dropped so a line does
  not end "plan,…". The stored value is untouched: for a cron it is
  load-bearing state, not decoration, and the whole text is on hover.

- **A cron's text is labelled for what it is.** The box reads **On wake**
  rather than **Waiting** for a session with an armed schedule. It is not
  waiting *because of* that text — it is waiting for the next tick, and the
  text is what it will then do.


## 0.5.49 — 2026-08-28

A provider type that stores no key. `anthropic-wif` reaches the Anthropic API
with Workload Identity Federation: the worker authenticates as itself and mints
a short-lived token for each request, so there is no credential in the database
to rotate or leak.

### Added

- **`anthropic-wif` provider type** — Anthropic with no stored credential. The
  worker exchanges an identity token its own platform issues for a short-lived
  Anthropic access token, and hands `@github/copilot-sdk` a `bearerTokenProvider`
  callback rather than a key. The callback matters because the token outlives
  neither the session nor the worker: a session resumed days later on another
  node would otherwise come back with a dead credential baked into its config.
  Tokens are cached until shortly before expiry, minted once per worker however
  many sessions are running, and concurrent callers share a single exchange. No
  token is trusted for more than an hour however long it claims to be valid,
  because nothing tells a worker that a credential was revoked. On the wire the
  type is `anthropic`, the way `openai-proxy` is `openai`.

  The identity token comes from whichever the platform provides:
  `ANTHROPIC_IDENTITY_TOKEN`, or `ANTHROPIC_IDENTITY_TOKEN_FILE` (re-read on
  every exchange, so a token that rotates on disk is always current), or a
  Kubernetes-projected token at `AZURE_FEDERATED_TOKEN_FILE` which is redeemed
  at Microsoft Entra ID first. `ANTHROPIC_FEDERATION_RULE_ID`,
  `ANTHROPIC_ORGANIZATION_ID` and `ANTHROPIC_SERVICE_ACCOUNT_ID` name the rule,
  the organization and the service account the minted token acts as; a worker
  missing one of them says which at session creation rather than failing the
  first turn. See `docs/developer/reference/configuration.md`.

- **Adding one from the Admin Console** — the type appears in the Add provider
  list like any other and asks for no key: where the API key field would be it
  says *Use the Workload Identity configured in the worker*. **Update Key** is
  not offered on such a provider, and the server refuses a key update on one —
  there is no stored key to replace, and accepting the change would put a real
  secret in a row nothing reads a secret from.

### Changed

- **A workload-identity provider can only be shared, never personal.** A
  personal provider exists to run on its owner's own credentials; this type has
  none and runs on the worker's, which is the organization's. A personal one
  would spend the cluster's own Anthropic account under a name no administrator
  can cap, hold or even delete — `cms_provider_assert_manage` does not consult
  the admin flag on the personal branch — and anyone signed in may create one.
  Refused at the management layer with an explanation, and dropped by the
  runtime registry as well, so a row written by any other path still does not
  run.

- **A workload-identity provider is pinned to the endpoint its type declares**,
  and a per-instance `baseUrl` on one is ignored. Everywhere else that override
  is harmless, because the row carries its own key: aiming it elsewhere sends
  that key and nobody else's. This credential is the worker's, and
  `POST /me/providers` is open to any signed-in user and takes a `baseUrl`
  straight from the request body — so only the deployment's own config file may
  say where this credential is allowed to go.

- Everything that asked "is there a key for this provider?" now asks whether
  the type authenticates as the worker first. The registry keeps a keyless
  entry of such a type, the deployment seed writes a provider for it, and
  `credentialAvailable` reports true so the models are not greyed out or
  refused as a default. The exemption is attached to the TYPE and nothing
  else: a provider of a key type with no key is still dropped everywhere it
  was before, which is what keeps a personal provider from silently spending
  the cluster's key.


## 0.5.48 — 2026-08-27

Token accounting stops charging cached prompts twice. A turn's total is
input + output, and the cache figures are shown as what the input was made
of. Providers & Budgets gains a Cluster summary tab and a per-cell token
split; the desktop toolbar separates the workspace's own buttons from the
mode buttons; the Sequence/Activity divider, the chat↔canvas seam, long
markdown tables and Update Key on a shared provider are fixed.

### Added

- **Cluster summary** — a second tab on Providers & Budgets. Token totals
  for today, the last 7 and the last 30 UTC days (input, output, cache read,
  cache write, turns, sessions), a 14/30/90-day stacked chart, and a report
  per model — one row per model name, folded across providers, reasoning
  efforts and context tiers, with cache reads and writes as separate
  columns, its share and a sparkline. The provider count is distinct
  provider names in the ledger for the window, deleted ones included:
  accounting is keyed by name and survives a provider's deletion, its
  owner's deletion and a key rotation (tested). A provider
  picker at the top: **All**, **Shared**, **Users**, or any hand-picked set.
  Read from the usage ledger (migration 0068,
  `cms_provider_usage_summary`), so it includes system sessions — the
  Providers tab's meters count people's turns only, and the summary says how
  the total splits. Op `getProviderUsageSummary`
  (`GET /providers/usage-summary`), MCP and agent tool
  `get_provider_usage_summary`. Admins see the cluster; everyone else their
  own turns.

- **The Providers table says what each used figure is made of.** A limit is
  on the total — input + output — and every period cell showed only that
  total. Each cell now carries the parts (migration 0069; for everyone and
  for the viewer, over the meter's own window, scope and turns): input and
  output, which add up to the figure beside them, and how much of that
  input was read from and written to the cache. Shown under the figure on
  the selected row, and on hover on every cell. The daily series under a
  selected provider carries the same parts.

### Changed

- **The desktop toolbar is two clusters.** Left, the workspace's own
  buttons as one run: new session, filter, canvas, diagnostics. Right, the
  modes: Workspace, Budget, Admin console (Settings for a plain
  user) │ theme, sign-out. Budget and the Admin Console are one mode at a
  time (the controller closes one when the other opens), the Workspace
  button is the way back, and the whole left cluster exists only in
  Workspace mode — nothing on it applies to Budget or Admin. The phone
  toolbar is unchanged: its own view cycle, no admin console.

- **Budget and Admin headers lost their ✕ and their duplicates.** The
  Budget head keeps Refresh only (its gear and ✕ repeated the Mode
  cluster); the Admin Console header is the title alone (the signed-in
  person is already in the portal header). Esc still leaves Budget.

- **The default workspace is sessions + chat.** A first visit on a wide
  desktop no longer opens the canvas column by itself; a stored choice is
  honoured, and an agent drawing still brings its canvas up.

- **The system prompt notice is back to the activity feed only.** 0.5.47
  gave it a collapsed row in the chat pane, but the Copilot SDK echoes the
  prompt on every turn and the worker keeps a 120-character snippet of it,
  so the row repeated per prompt and opened to a snippet, not the prompt.

### Fixed

- **Budgets charged cached prompts twice.** A turn's total was
  input + output + cache read + cache write, but as the Copilot SDK reports
  usage the cache figures are parts *of* the input — in every recorded turn,
  on every vendor, `cache_read + cache_write ≤ input`, and equal to it when
  a turn wrote to the cache. So a cached prompt was counted once inside
  input and again as cache read: chk's last 30 days read 3.62B tokens for
  1.97B consumed, and every limit was biting at roughly half its stated
  size. Migration 0070 makes the total input + output, rewrites
  `tokens_total` on the ledger, and rebuilds the meters for their live
  windows from the corrected ledger. Every "used" figure drops by the
  cached amount; limits tuned against the old figures are looser from here.
  The cache figures are still recorded and shown — as what the input was
  made of, not as extra.

- **The Sequence/Activity divider drags again.** Its handle called a
  `clamp()` helper that v0.5.39 deleted, so every drag, arrow key and
  double-click on that seam threw `clamp is not defined` before dispatching
  — six releases with no test on the seam. One now drags it and fails on
  any uncaught page error.

- **Dragging the chat↔canvas seam moved the canvas↔diagnostics seam.** The
  right block was capped at 60% of the window, which a 640px canvas beside
  a 320px diagnostics column already reaches on a 1600px screen; past the
  cap the canvas kept its fixed pixels and the flex diagnostics column gave
  them up. The block now grows until chat is at its floor, the drag stops
  there instead of inflating the stored width, and the hairline seams sit
  above the canvas layer so both halves of their grab band are theirs.

- **A markdown table with long unbreakable tokens painted across its
  neighbour.** Fit-width tables give rigid columns a budget capped at 32
  characters of the longest cell and wrap them at spaces only; a
  60-character CamelCase test name got a 32ch column, could not break, and
  overflowed. A rigid column is now never budgeted below its longest token,
  so the table widens and the wrapper scrolls; `overflow-wrap: anywhere`
  is the fixed layout's last resort. The layout algorithm moved to
  `ui-core` (`table-layout.js`) where it is unit-tested.

- **Update Key on a shared provider did nothing.** Two gaps behind one
  button: the shared rows were rendered without the click handler (the
  click threw `onUpdate is not a function`), and the browser's
  `HttpApiTransport` had no `updateSharedProviderCredential` method, so
  even an opened sheet reported "not available on this transport". The e2e
  suite now rotates a shared key through the admin op, and the surface
  parity test requires every provider capability to be a transport method.

## 0.5.47 — 2026-08-27

Provider keys can be rotated in place — personal by their owner, shared by
an admin — and the rotation stomps nothing but the key. The agent picker is
a flat searchable list, the session detail box folds to one line, touch
scrolling on the session list commits to one axis, an agent's own opening
instructions stop appearing under the reader's name, and nine themes get
readable selected rows back.

### Added

- **Update a provider key in place.** Admin Console → Model Providers offers
  **Update Key** on every provider row you may rotate: your own personal
  providers (native TUI: `Shift+U`), and — for an admin — shared providers.
  Ops `updateMyProviderCredential` (`PUT /me/providers/:name/credential`,
  authed) and `updateSharedProviderCredential`
  (`PUT /management/providers/:name/credential`, fleet:admin);
  `manage_provider({ action: "update_credential", mine })` on the MCP and
  agent surfaces. Only the key changes: name, type, base URL, defaults,
  allowance, holds, system-session routing and usage history all stay.
  Migrations 0065 (personal), 0066 (keep a pinned `apiVersion` on rotation)
  and 0067 (shared rotation; both paths now merge the stored credential
  metadata rather than replacing it, and never carry the retired secret
  forward). A shared name reads as absent to the personal op; a personal
  name reads as absent to the shared op, even for an admin. A provider
  seeded from the deployment's model-providers file holds a pointer to an
  environment variable, not a key; rotating it is refused and the refusal
  names the variable to rotate instead.

- **A flat, searchable agent picker.** One row per agent instead of a tree of
  package headings; the package rides along as trailing text. A search box
  filters as you type (lexical, AND across terms, name-prefix first) and
  three sorts: **Most used** (per person, kept in profile settings), **Name**,
  **Package**. Other people's private packages no longer appear here — that
  is the package manager's job.

- **The session detail box folds.** It starts as one line — title, context %,
  when it last moved, and whether it is stopped — and opens to the full field
  grid on a click. The choice is a profile setting. A paused or waiting
  session keeps its reason and the way through to unstop it visible while
  folded.

- **The system prompt earns a collapsed row** in the transcript, the same
  affordance as a sub-agent response, rather than living only in the
  activity feed.

- **Download** button on an agent package's detail pane.

### Changed

- **Touch scrolling on the session list commits to one axis.** A drag scrolls
  up/down or left/right, never both, and a 45° drag no longer sits in a dead
  zone that moved nothing. Both axes are driven by the portal with its own
  momentum; a fine-pointer touchscreen keeps native scrolling so drag-to-
  reorder can have the finger.

- **Orchestration 1.0.70.** 1.0.69 is frozen. The provider-budget stash now
  stamps an agent's bootstrap kickoff as machine-authored instead of writing
  it bare, and a bootstrap prompt never merges into a person's message —
  both had let the reader's own name appear on words they never wrote, or
  hidden words they did. A message the merge pops and cannot use goes back
  to the head of the queue, not the tail: `[kickoff, "do X", "cancel X"]`
  used to run the kickoff and leave `["cancel X", "do X"]`.

- **An agent's opening instruction is attributed to the agent**, not to
  "You". Every bootstrap send in the SDK now stamps a sender (system for the
  definition's own kickoff, agent for a manager-supplied opening line); the
  portal folds a kickoff into one openable row.

- **"Admin console" is "Settings" for a plain user.** Same panel, but a
  non-admin sees only their own providers, default and packages, and the
  admin name promised more than it held.

- The share dialog no longer claims a person's grant "wins over" general
  access. A grant can only raise access above the general level.

### Fixed

- **Selected rows were unreadable in 9 of 20 themes.** The row label — and
  then its version number and scope badge — took a fill colour as text, an
  exact 1.00 contrast in cobalt2, doom, ms-dos, winamp, win95, duroxide,
  rust and spongebob. Guarded by tests that measure real WCAG ratios across
  every theme.

- **Arrowing through the session list fetched once per keypress.** The canvas
  snapshot effect keyed straight off the selection and re-armed the cost the
  navigation debounce had removed: 36 requests for 30 moves, now 6.

- The WAITING block in the detail box blinked in and out on every poll,
  under a status that was deliberately holding still.

- A failed provider change printed its error twice and left a banner behind
  after Cancel.

- Six pane settings (`canvasOpen`, `canvasZen`, `diagnosticsOpen` and three
  pane splits) never triggered a profile save; the change survived only if
  something else happened to change too.

- The agent picker's "Most used" counts were erased by the next portal save.

- Provider rows no longer crush the name under the controls beside it, or
  push Delete off the edge, in a narrow pane.

- Escape, Enter and the arrow keys work while the focus is in a modal's
  search box. The picker's own hint said "Esc close", and Escape did
  nothing; typing still types.

- A short session list that cannot scroll hands the touch straight to the
  page again; the axis lock had claimed the drag and the page stood still.

- The folded detail box keeps its title and marks on one line at any width;
  the marks ellipsize instead of wrapping under the title.

- The e2e suite is green for the first time in a while (89 passed, no
  skips); twelve tests were stale against a renderer, a theme and a default
  layout that no longer exist. One of them was concealing the fetch-per-
  keypress regression above.

### Tests

- The live HorizonDB embedder test for an oversized row (batch fails →
  oversized row marked terminal → good row retried alone) now waits six
  minutes instead of three. The service's embedder loops tick about once a
  minute whatever `intervalSeconds` asks for, so the three steps land at
  roughly 60s, 120s and 210s; the outcome asserted is unchanged, measured
  three times during this release.

### Notes

- `content-visibility` on transcript lines was tried for a re-layout win
  (8ms → 2ms per splitter frame) and **reverted**: it makes `scrollHeight`
  an estimate, and the pane's scroll-to-bottom landed 251px short. A test
  now guards that opening a session lands at the bottom.

- `AUTHZ_ENFORCE_OWNERSHIP` still defaults to `false` and the deploy
  template ships `false`. In that mode every ownership denial is computed,
  audited as `would_deny`, and allowed through — including writes — while
  the UI describes a boundary it is not enforcing. Deployed environments
  set it `true`; a new one is open until someone does.

## 0.5.46 — 2026-08-25

Shared agent packages gain editors, every signed-in user is findable in
share dialogs, the Agent Manager learns MCP, deployment-restricted MCP
servers move from a Waldemort image patch into the platform, canvas apps
gain a shared KV store that several people write at once, and skills become
discoverable on demand instead of inlined into every session.

### Added

- **Package editors.** The owner of a SHARED agent package (or an admin)
  can grant named users write access: publish new versions, republish into
  it, pin, enable/disable. Editors cannot change scope, delete, or manage
  the editor list. Demoting the package to user scope revokes every grant
  in the same transaction; a personal copy of the same name never inherits
  one. New table `agent_package_editors` (migration 0063, keyed on
  `users.user_id` like session shares), procs `cms_grant/revoke/list_agent_package_editor(s)`,
  `can_edit` on package reads, ops `grantAgentPackageEditor` /
  `revokeAgentPackageEditor` / `listAgentPackageEditors`, MCP tools
  `grant_agent_package_editor` / `revoke_agent_package_editor` /
  `list_agent_package_editors`, `pilotswarm agents editors add|remove`, and
  an Editors section in the Admin Console package detail. Grants and
  revocations are written to the authz audit log.

- **`allowedAgents` on MCP catalog entries.** A deployment `.mcp.json`
  entry can name the only agents allowed to reference it — `name` for a
  deployment agent, `namespace:name` for a plugin or package agent (shared
  copy only). Other references are dropped at load, restricted servers
  never join the default set or the every-session base map, the field is
  stripped before configs reach the Copilot CLI, and a package can neither
  restrict a server nor redefine a restricted one. Replaces Waldemort's
  version-pinned `worker.js` patch.

- **MCP validation at publish.** New package validator rules:
  `mcp_requires_schema_v2`, `mcp_default_forbidden`,
  `mcp_allowed_agents_forbidden`, `reserved_mcp_server_name`, and the
  `unknown_mcp_server` warning. The Agent Manager (1.1.0) now knows how to
  author `.mcp.json`, `plugin.json` `mcpConfig`, and the schema-2
  `mcpServers:` frontmatter.

- **The canvas KV store (interactive canvas apps, phases 1–3).** A canvas
  app now holds durable, per-key shared state that several people write at
  once: `canvas_kv` table (migration 0064) with compare-and-swap `rev`,
  tombstones, per-canvas budgets (1000 keys, 2 MB, 16 KB values) and a
  NOTIFY per write on the existing canvas plane. Three doors, one SDK
  chokepoint (`canvas-kv.ts`): the signed-in browser
  (`readCanvasKv`/`writeCanvasKv`, access classes `canvas:read`/`canvas:write`
  gated on session read), the link view (`GET /api/canvas-share/kv`, read
  only), and the agent (`canvas_kv` tool). Pages talk to the host with
  `canvas-kv` / `canvas-kv-result` / `canvas-kv-ready` / `canvas-kv-change`
  and paste the `CanvasKV()` helper from the `canvas-apps` skill. The owner
  sets who may write per canvas (`setCanvasKvAccess`: owner | readers |
  link, in the share dialog); the app declares `"kv": { "write": "viewers",
  "shared": [...] }` in its manifest; both switches are needed. Reserved
  prefixes (`cfg/`, `evt/`, `ui/<writer>`), author-bound overwrites, and the
  `req/*` status cap (collaborators suggest, the owner queues) are enforced
  server-side. Read/write links and the app catalog are not in this release.

- **The canvas app catalog (interactive canvas apps, phase 6).**
  `publish_canvas_app` copies a canvas to a pinned `app-<name>.html`
  artifact and writes its card as the shared fact `apps/<name>`;
  `find_canvas_app` ranks the catalog (hybrid search on an enhanced store, a
  term-overlap listing on a base store); `draw_canvas({fromArtifact:
  card.source})` puts a found app on screen. The manifest gained an
  `interface` block — `keys` (KV keys, writer, example value), `requests`
  (`req/*` ops, args, result), `events` — and publish refuses an app
  without one: the card is what an agent that never read the HTML drives the
  app from. The base prompt tells agents to look before building; facts
  migration 0012 buckets the `apps` namespace in stats.

- **Progressive skill discovery.** The base prompt now carries a one-line
  index of every registered skill and a `load_skill` tool returns a body on
  demand, so a session pays only for the skills it uses. The canvas guidance
  moved out of every session's context (≈15K chars → ≈1.5K) into
  `html-visuals` and a rewritten `canvas-apps` skill; the four canvas tool
  descriptions shrank to match. The stale "sub-agents have no canvas" line
  is gone (they have had canvases since 0.5.37).

### Fixed

- **A canvas button press printed its raw JSON in the transcript.** The
  chat classified the message before removing the `[FROM: …]` attribution
  prefix and the appended `[SYSTEM: …]` notice, so a press from anyone but
  the session owner failed the canvas-action test and rendered as an
  ordinary message showing `[canvas-action] {…}`. Cleaning comes first now.
  The portal no longer drops these lines either: a press is something the
  viewer did, so it renders as one collapsed row — an uppercase `CANVAS`
  tag, the action name, a one-line summary, the time — that opens to show
  the exact payload the page sent.

- **The runtime's own `[SYSTEM: …]` notice printed as prose to everyone but
  the owner.** The forged-marker neutralizer inserts a zero-width space
  after `[` so a collaborator cannot inject system guidance, and it runs
  when the queued message is consumed — after the runtime has appended its
  own timer or cron notice to that same text. The transcript's notice
  matcher only knew the clean spelling, so genuine notices leaked into the
  conversation. It now matches both spellings; the notice is hidden from
  chat and kept in the activity feed, as it always was for owners. The
  ordering itself is still wrong upstream and is worth fixing separately.

- **A canvas app's first `ready` handshake was dropped on every cold open.**
  A document runs its scripts in the staging iframe and is promoted on
  load; the host bridge accepted messages from the live frame only, so a
  page that called `CanvasKV()` at script time waited forever. The bridge
  now answers KV reads (`ready`, `list`, `get`) from the staging frame of
  the same canvas and replies to the window that asked; writes and actions
  stay live-frame only. The skill's helper also re-posts `ready` until
  answered, lists the app prefix across pages, fetches a change that
  arrived without its value, and resyncs when the live feed is quiet.

- **Canvas actions from write-shared collaborators.** The doorbell was
  creator-only; per the canvas-apps design anyone who can write the session
  may ring it (they can already send a message). Read-only viewers and link
  bearers are still refused. The stale "sub-agents have no canvas" and
  "creator only" lines are gone from the prompts and the `html-visuals`
  skill.

- **No live path under the dev auth provider.** The browser sent its
  bearer token as a WebSocket subprotocol value, and a dev token
  (`dev:<persona>`) contains a colon, which RFC 6455 forbids — the
  `WebSocket` constructor threw and no events, canvas ticks or KV changes
  ever streamed. The client now percent-encodes the token and the server
  decodes it (a JWT is unchanged). Also: the share-link socket dropped a
  `subscribeCanvas` sent on `open` about half the time (the handler was
  attached after the token was resolved); early messages are now buffered
  and replayed, and bearers are no longer told the session id.

- **Signed-in users missing from share and editor pickers.** Users are
  registered at login (since 0042), but the member directory hid every row
  whose Entra token carried no `name` claim. `cms_list_users` now shows a
  user with a display name OR an email, and the Entra normalizer falls back
  to `preferred_username` for the display name.

## 0.5.44 — 2026-08-24

### Portal

- **System spend, readable.** The Providers & Budgets pane's System spend
  block was one run-together text column (`gpt-5.6-terra77.9M · 100 turns`).
  It is now three stat tiles — tokens, turns, tokens per turn — and a
  per-model table with a share bar, so "77.9M of 94.7M on one model" reads
  without arithmetic. Share column hides at phone width.

## 0.5.44 — 2026-08-24

### Portal

- The Admin Console's Model Providers pages (My Providers, Shared Providers)
  get their missing styles: provider rows with aligned badges and actions,
  labeled Add provider buttons, proper label/control grids for the session
  default selectors, a readable System Agent Overrides table, and an apply
  row that no longer strands its hint. The section previously rendered as an
  unstyled stack.

## 0.5.43 — 2026-08-23

Runtime model providers become first-class managed resources, budgets enforce
real token policy at turn boundaries, canvas apps gain a durable artifact
lifecycle, and orchestration retry exhaustion stops hiding failed sessions.

### Added

- **Shared and personal runtime providers.** The checked-in model catalog now
  describes provider types and model capabilities; CMS owns named provider
  instances, credentials, user/cluster/system defaults, per-agent system
  overrides, and exact `provider:model` routing. Admin Console, SDK, Web API,
  MCP, portal, and native TUI expose the same management surface.

- **Provider budgets and accounting.** Day/week/month and per-model token
  limits, shared-provider allowances, administrative holds, exactly-once usage
  accounting, paused-session diagnostics, and automatic wake-up when capacity
  returns. The budget table keeps fixed meter windows; selected-provider charts
  offer 14-, 30-, and 90-day user/system history ranges.

- **Provider management agents and tools.** The Token Manager can inspect and
  manage provider policy within its caller's authority. MCP gains provider,
  default, budget, hold, usage, and paused-session operations. Ambiguous model
  references return structured candidates instead of silently picking one.

- **Reusable canvas apps.** Canvas documents can embed a normalized manifest
  and response contract, save themselves server-side as artifacts, be browsed
  cheaply by manifest, and redraw from verified artifact bytes. Transient
  whole-state and merge-patch updates remain low-latency and non-durable.

- **Full agent-package downloads.** Direct and Web management clients, the
  portal route, HTTP transport, CLI, and MCP package inspection can retrieve
  the verified package tarball, with copy selectors and provenance preserved.

### Changed

- **Orchestration `1.0.69`.** Returned errors count against the same retry
  budget as thrown errors. Returned authentication failures stop immediately
  with key-repair guidance, and retry exhaustion persists the final CMS error
  rather than leaving an idle-looking session with a lost prompt.

- **Management layering is contract-tested.** Agent-package and worker
  operations now land on `PilotSwarmManagementClient` first, with matching Web
  methods and an explicit ownership manifest for intentional non-management
  operations. CLI, portal, TUI, and MCP no longer reach through the client to
  raw catalogs.

- **Provider type/runtime semantics are explicit.** Type templates and
  viewer-usable runtime instances carry distinct `catalogKind` values; model
  discovery, creation, switching, spawning, regeneration, and Agent Manager
  verification share owner-scoped resolution.

### Fixed

- Provider deletion dependencies, invalid fractional limits, stale or missing
  provider references, legacy credential adoption, system-session accounting,
  per-user privacy, and ledger lifetime boundaries now fail closed with typed,
  actionable errors.

- Session hard deletion no longer threatens accounting history, and provider
  deletion removes current rules/meters while retaining historical usage under
  the provider name.

- Concurrent full test matrices no longer delete each other's live PostgreSQL
  schemas or session-state directories during stale-state cleanup.

- Agent Manager enforces staged package identity/version, reserved agent names,
  explicit provider choice, and actor/source provenance when publishing.

### Docs And Verification

- Updated canonical API, local setup, plugin, builder-agent, DevOps sample,
  canvas, TUI/portal, and MCP guidance for runtime providers and shipped canvas
  behavior.

- The release gate covers baseline PostgreSQL and HorizonDB provider matrices,
  Horizon-store live integration, package/API parity, responsive budget charts,
  and npm/starter-image packaging.

## 0.5.42 — 2026-08-15

The phone keyboard stops burying the conversation, share links become
individually copyable per entry point, model switches become visible, and turn
metrics finally record which agent produced them.

### Added

- **Keyboard takeover on phones.** While the on-screen keyboard is up and the
  composer summoned it, the portal header, toolbar and session list fold away
  so the conversation keeps the visible viewport, and the transcript snaps to
  the newest message. It is driven by the keyboard state itself — a
  visual-viewport shrink plus composer focus — so it reverts the moment the
  keyboard goes, including the iOS swipe-dismiss that never blurs the input.
  There is no mode that can get stuck.

- **One copyable box per entry point.** Deployments configured with several
  `PORTAL_LINK_ORIGINS` now render a labelled, independently copyable field per
  origin plus a single "Copy all", instead of one textarea holding every URL.
  A sender who knows the recipient's network copies one link; a sender who does
  not copies both.

- **The canvas share dialog is tabbed.** "Session access" and "Anyone with
  link" become tabs, matching the Manage-session dialog. Both panels occupy one
  grid cell so the dialog is sized to the taller tab and switching never
  resizes it — and the destructive Reset link no longer sits directly under the
  innocuous deep link.

### Fixed

- **Model switches are visible again.** `session.model_changed` has always
  carried the old and new model, but the sequence pane dropped the event
  entirely (its renderer had no case, and the default returns null) and the
  activity feed printed a bare grey `[session.model_changed]` with no body,
  because the event carries structured data and no message text. Both now
  render `model <old> → <new>`, with the reasoning effort when it changed.

- **Turn metrics record their agent.** `session_turn_metrics.agent_id` was
  hardcoded `null` on every row ever written. Per-agent attribution reported
  nothing, fleet rollups papered over it by coalescing back through `sessions`,
  and the hourly-bucket query's `p_agent_id` filter silently matched no rows.
  Rows now carry the session's resolved agent identity. Existing rows stay
  null — this fixes attribution going forward, not retroactively.

### Docs

- **`docs/proposals/token-ledger.md`** — usage accounting, token pools rooted
  at provider credentials, and windowed token budgets enforced at the turn
  boundary, plus the Token Manager system agent and the admin Usage console.

## 0.5.41 — 2026-08-14

A mobile follow-up to the 0.5.40 portal work. The composer's expand mode is
removed outright, the composer now shrinks back after its text is cleared on
iOS, and the canvas share button reaches the phone header.

### Fixed

- **The composer expand mode is gone.** The ⤢ toggle grew the input to half
  the viewport, hid the conversation behind it, and on mobile could not be
  reverted reliably. The composer now only auto-grows with its content.

- **The composer shrinks after send on iOS.** Height measurement resets the
  textarea to zero height before reading `scrollHeight`; `height: auto` left
  iOS Safari reporting the high-water mark, so the input stayed tall after the
  text was sent or deleted.

- **The canvas share button reaches the mobile header.** The phone-width
  canvas header (the revision strip) now carries the same share-link button as
  the desktop toolbar, so view-only canvas links can be minted from a phone.

- **The cron-contracts test pin follows the base agent.** 0.5.40 bumped
  `default.agent.md` to 1.16.0 without moving the version pin in
  `system-agent-cron-contracts.test.js`, leaving the full suite red on a
  stale assertion. The pin now matches.

## 0.5.40 — 2026-08-14

PilotSwarm gains two high-volume data paths: bulk fact ingestion with
record-level retry artifacts, and a low-latency live canvas plane that keeps
rapid dashboard updates out of durable transcript history. Canvas workspaces
also gain ancestor-authorized multi-writer targeting and constrained share
links, while the portal editor, pane sizing, and full-screen controls receive a
focused usability pass.

### Added

- **`bulk_store_facts` for large corpus imports.** Sessions can ingest up to
  50,000 records from inline JSON or an artifact in bounded chunks. Writes are
  intentionally non-atomic, failures retain per-record attribution in a
  retryable artifact, and `intake/` remains reserved for the single-record
  curation path. PostgreSQL and HorizonDB providers now report the database's
  actual stored count.

- **A transient live canvas data plane.** Migration 0047 adds a last-value
  live row per session and canvas slot with atomic sequence numbers and RFC
  7386 merge patches. PostgreSQL notifications wake a stateless portal relay;
  WebSocket clients apply contiguous patches, coalesce gap recovery, and fall
  back cleanly when the plane is unavailable. Durable draws and compatibility
  ticks remain available during rollout.

- **Multi-writer canvas targeting and share links.** Canvas tools may target an
  ancestor session under fail-closed authorization and per-target rate limits.
  The portal can generate view-only links from configured public origins,
  validates allowed origins, and preserves session access checks across the
  HTTP and WebSocket paths.

### Changed

- **The portal composer behaves like a native editor.** Cursor movement,
  selection, undo, auto-growth, expanded editing, mobile keyboard behavior,
  and per-session drafts now follow browser-native semantics. Chat and
  inspector content measure their actual pane width instead of inheriting the
  terminal layout's estimated columns.

- **Canvas guidance favors patches for rapid updates.** Built-in agents and
  the HTML visuals skill teach bulk facts, patch economy, and shared-dashboard
  workflows; their authored versions advance with the new behavior.

### Fixed

- **Canvas controls remain readable at narrow and full-screen widths.** Long
  slot names shrink with ellipsis, and full-screen mode moves normal toolbar
  actions into the left rail so canvas metadata and controls no longer collide.
- **Frontend WAF policy stays aligned with the deployed baseline.** The global
  Front Door template includes the current DRS exclusions and opt-in managed
  rule-group overrides.

### Verification

- Production builds and all three npm package dry-runs were completed for the
  release. The full test suite was explicitly skipped at release time by
  operator request.

## 0.5.39 — 2026-08-13

Agent packages become safe to shadow. One package name can exist as a shared
release and a per-user copy at the same time, and every surface — worker
sessions, the admin console, the CLI, and the MCP tools — now resolves, edits,
and rolls back the exact copy you mean instead of guessing. Two rounds of
adversarial review hardened the new paths against cross-tenant leaks and blob
loss. The release also fixes a mobile navigation bug and bounds the diagnostics
split, and ships green across the baseline and HorizonDB all-providers matrix.

### Added

- **A copy selector across the whole package lifecycle.** `{scope, owner}`
  flows through the protocol, transports, admin console, CLI, and MCP tools, so
  pin/rollback, enable/disable, delete, and file/tree reads target the intended
  copy rather than falling back to "own copy, then shared". The owner override
  is admin-only, so a non-admin can never probe another user's private package.

- **`republishAgentPackageVersion`.** Publishes an existing version's exact
  bytes into the same-named package in the other scope — the update path a
  promote cannot express, since promote only moves a row to an unused name. The
  console gains "Publish to shared" and "Copy to my user scope".

### Changed

- **Workers bind each session to its resolved package copy.** Prompts, tool
  handlers, MCP grants, and skills all follow the one copy a session's owner
  resolves to, replacing name-keyed maps that could serve one copy's prompt
  alongside another copy's tools. A single shared resolver now carries the
  privacy and shadowing rules into the spawn/create control bridge as well as
  the tuner activity.

### Fixed

- **The mobile sessions button no longer opens diagnostics.** On a phone the
  Main (sessions) button focuses the chat, which normalizes to the inspector
  because a phone has no chat focus slot; the follow-focus effect then read that
  as "open diagnostics". Focus now carries its raw intent, so only a genuine
  inspector or activity focus switches the pane.

- **Fail-closed package privacy.** A private user copy is never served as a
  fallback to another owner's session; a package agent reads only its own
  copy's MCP grants and composes only its own package's private skills; and the
  publish warning no longer enumerates other users' private packages.

- **Publish targets the right scope, and deletes are blob-safe.** Publishing to
  shared while owning a same-named user copy no longer silently no-ops, and
  staging-cleared and no-op results are announced explicitly. Content-addressed
  blobs shared by same-bytes copies survive deleting one copy: migration 0046
  returns only genuinely orphaned blobs, so a delete can no longer strand a
  sibling copy fleet-wide.

- **Diagnostics split bounds.** The desktop diagnostics column split adjuster is
  clamped to valid bounds when dragged or nudged by keyboard.

## 0.5.38 — 2026-08-11

Canvas grows from one root-only surface into a small session workspace: every
session can own five named canvases, switch among them without redrawing, and
keep each slot's revisions and live data independent. The portal adds an
identity-aware proxy auth provider and a denser, more flexible canvas and
diagnostics layout, while OpenAI-compatible BYOK sessions preserve the model
capabilities declared by operators. The release closes with a green baseline
and HorizonDB all-providers matrix.

### Added

- **Five named canvases per session.** `draw_canvas`, `update_canvas`, and
  `read_canvas` accept slots 1–5; draws may assign a friendly name; each slot
  keeps independent document and data revisions. Slot 1 remains
  `canvas.html` for compatibility, while slots 2–5 use `canvas2.html` through
  `canvas5.html`. Canvas tools are available to sub-agents as well as roots,
  and migration 0045 adds the per-slot catalog cache used by cold portal loads.

- **`show_canvas`.** Agents can bring an already-drawn slot back to the user's
  screen without replacing bytes, creating a revision, or marking content
  unseen. The durable `session.canvas_presented` event follows the same
  freshness and user-dismissal guards as a draw.

- **Identity-aware proxy authentication.** `PORTAL_AUTH_PROVIDER=proxy`
  supports signed assertions from Cloudflare Access, Google IAP, AWS ALB,
  Pomerium, oauth2-proxy, Authelia, Authentik, and similar front doors. JWT
  mode validates JWKS, issuer, and audience; unsigned forwarded-header mode
  fails startup unless the operator explicitly confirms the origin is isolated.

### Changed

- **Canvas and diagnostics workspace.** Desktop canvas and diagnostics are
  independent columns with canvas slot controls, cold-load markers, a centered
  toolbar, and per-session zen/full-screen behavior. Mobile combines Inspector
  and Activity behind one diagnostics tab while preserving a content-region
  canvas and an explicit whole-screen maximize state. The default theme for a
  new workspace is now Workspace Dark.

- **OpenAI-compatible BYOK contracts.** Provider-declared vision and context
  capabilities now reach the Copilot runtime, reasoning effort is carried on
  the proxy base URL instead of changing model identity, and unsupported
  capability blocks are omitted. Replay also strips null response-only fields
  before sending historical messages back through strict OpenAI-compatible
  endpoints.

### Fixed

- **Portal pane geometry and controls.** The diagnostics seam can collapse
  fully and remains aligned while dragging; activity loading uses the shared
  working indicator; canvas controls, right-rail actions, narrow headers, and
  theme foregrounds remain usable across desktop and mobile layouts.

- **Theme tests follow the shipped default.** New-workspace and stale-theme
  fallback assertions now track Workspace Dark instead of the retired Noctis
  Obscuro default.

## 0.5.37 — 2026-08-08

The session canvas ships — a standing, session-owned visual surface that the
agent draws, updates in place, makes interactive, and reuses as saved apps —
and the session summary retires in its favor. A large mobile/portal fix batch
rides along, closed out by a four-reviewer adversarial pass and a green
all-providers test matrix.

### Added

- **Session Canvas.** Root sessions get `draw_canvas` / `update_canvas` /
  `read_canvas`: one live HTML document per session, backed by the reserved
  pinned `canvas.html` artifact with monotonic revisions on durable
  `session.canvas_updated` events (bytes-then-event, serialized, single
  persistence path). The portal renders it beside the chat through a
  double-buffered sandboxed frame (no white flash, state preserved across
  toggles); phones get a full-screen overlay with a three-state toggle
  (empty / loaded / unseen). Documented in `docs/architecture/canvas.md`.

- **Interactive canvases.** A draw may declare a `responseContract`
  (actions × typed fields, with an optional `data` key documenting the tick
  shape). Page controls post back via `parent.postMessage`; the browser
  enforces provenance (live frame only), contract validation
  (default-closed), a rate limit, and **creator-only posting, fail-closed
  server-side** — shared writers and admins are refused. Conforming actions
  arrive as `[canvas-action]` user messages, hidden from the chat pane.

- **Live data ticks.** `update_canvas` sends ≤32 KB JSON payloads to the
  page's `applyData()` without replacing the document — dashboards redraw
  their shell once and tick content forever. The latest tick replays into
  freshly loaded pages; ticks badge the canvas unseen without stealing the
  screen.

- **Canvas apps (reuse, phase 1).** `draw_canvas({fromArtifact})` renders a
  stored HTML artifact server-side — the bytes never transit the model. Apps
  self-describe with an embedded `CANVAS-APP-MANIFEST` comment whose contract
  passes the same normalizer as the tool argument (explicit argument wins;
  broken embedded contracts fail stored-app draws closed). The draw result is
  an interface card — manifest summary plus the effective contract, never the
  HTML — and `read_canvas`/`read_artifact` gain `manifestOnly`.
  `write_artifact`'s `fromArtifact.sessionId` now defaults to the calling
  session, making save-as a one-filename call.

### Removed

- **Session summaries.** `update_session_summary`, the summary chat view, the
  summary columns in group tables, and every instruction that maintained them
  are gone — the canvas is the standing at-a-glance surface. Data-layer
  columns linger for compatibility and are not read by anything shipped here.
  Downstream deployments with agents that called `update_session_summary` or
  filtered `list_sessions` by `summary_updated_since` must drop those usages.

### Fixed

- **Mobile portal, from live iPhone use:** the sequence grid no longer builds
  for a viewport that doesn't exist (a legacy publisher derived columns from
  `innerWidth/7` — the visual viewport under pinch — and raced the font
  probe; it is gone, and the inspector self-measures as a backstop);
  inspector panes keep horizontal panning with scrollbar chrome hidden and
  sideways offsets reset on pane switch; stats cards stop wrapping every row
  when one value is long; the sequence stats box wraps inside its border at
  any width; canvas audio unlocks on `touchend` (iOS grants no activation on
  `touchstart`, and `preventDefault` there suppresses the synthetic click);
  frames may autoplay (`allow="autoplay *"` — opaque origins never match the
  default allowlist).

- **Canvas pages keep their state.** Container resizes reflow instead of
  reloading (the settle-reload now rescues only degenerate-box loads), so a
  window drag no longer resets a running game; hidden kept-alive frames are
  actually `inert` (React 19 renders `inert:""` as absent — a keyboard trap).

- **Transcript truth.** Canvas revision lines no longer retro-vanish from the
  TUI transcript (platform-minted events are exempt from the redelivery
  window); double-clicked canvas actions stay two bubbles; canvas action
  payloads that JSON cannot serialize are refused instead of thrown.

- **Draw integrity.** Canvas revision reads fail loud instead of minting
  rev 1 over a live canvas after a transient database error; the armed
  contract returned by `read_canvas` is re-validated; manifest extraction
  cannot be shadowed by prose that merely mentions the convention.

- **Keyset session paging skips no rows** (open since v0.5.31): migration
  0044 compares and orders `cms_list_sessions_page` in millisecond space, so
  the JS `Date` cursor addresses same-millisecond boundary rows exactly.

- **Group rename.** Clicking the group button with a group selected opens a
  rename dialog instead of create-new; chat history auto-loads no longer
  teleport the reader to the top of the loaded window.


## 0.5.36 — 2026-08-07

The portal workspace now reads and behaves as one coherent instrument: panes
share a single outer frame with hairline dividers, resizers stay attached to
the pointer even over rendered artifacts, and the remaining theme-specific
contrast and clipping failures are fixed. This release also records the design
for a future session-owned visual canvas.

### Changed

- **The portal workspace is one joined surface.** Sessions, chat, inspector,
  and activity panes now sit inside one outlined shell with hairline resizer
  seams instead of separate rounded cards and wide gutters. Focus uses one
  theme accent consistently, while each theme remains responsible for a
  readable border colour.

- **Session Canvas proposal.** The design specifies a standing, session-owned
  visual surface backed by artifact publication, including write-before-emit
  ordering, size limits, browser presentation, and a quiet chat transcript.
  This is a proposal only; no canvas runtime ships in this release.

### Fixed

- **Pane resizing no longer sticks over rendered artifacts.** Resize handles
  capture the active pointer and temporarily make iframes inert, so releasing
  over a cross-origin HTML artifact reliably ends the drag. The
  inspector/activity split also measures its real rendered row height instead
  of assuming a fixed pixel size, keeping the seam under the pointer.

- **Artifact-reader controls remain reachable in narrow panes.** The toolbar
  wraps when necessary, preserving the Close action instead of allowing the
  right-hand controls to overflow out of view.

- **Theme contrast and identity details are readable again.** The Win95 admin
  console uses its panel surface and stronger hint text, MS-DOS selected text
  uses the matching highlight foreground, Duroxide borders have enough
  contrast to divide joined panes, and the signed-in name and email no longer
  clip under the Duroxide display face.

## 0.5.35 — 2026-08-06

Artifacts stop being files you download and become things you look at. An agent
that builds something visual can now put it on your screen mid-turn, and the
portal renders it as a real page rather than as source. Plus a theme wearing
the Duroxide brand, and the discovery that seven of the eight built-in skills
had never been wired to anything.

### Added

- **HTML artifacts render as pages.** A `.html` artifact opens in the reader as
  the live document — charts, tables, layout, its own scripts — instead of as
  syntax-highlighted source. It runs in an iframe with `allow-scripts` and
  deliberately **no** `allow-same-origin`: blob URLs inherit the creating
  origin, so withholding that flag is what forces an opaque origin, and it is
  the only reason a page can execute its own tooltips without being able to
  reach the signed-in user's token, storage, or the parent DOM. The frame
  streams the artifact's own bytes rather than the preview text, which also
  sidesteps the 200,000-character preview truncation — a 333 KB dashboard was
  previously shown at 60% of itself, silently.

- **`show_artifact`** — an agent can display one of its own artifacts in your
  portal, live, while you watch. It rides the ordinary durable event stream
  (`session.artifact_presented`), so one mechanism covers the live push, the
  transcript record and replay. Three guards keep it from being obnoxious:
  active session only, events fresher than two minutes (a reconnect burst must
  not replay yesterday's dashboard), and the live path only — merely *opening*
  a session never auto-opens whatever it last presented.

- **Artifacts in the transcript are cards**, not underlined filenames trailing
  "(press a to download)" — a keystroke that does not exist in a browser,
  describing the wrong verb for something you want to read. Each card names the
  thing, says what kind it is, and opens the reader. HTML gets its own mark and
  an accent-tinted thumbnail, because it is the one kind that opens as a live
  page rather than as text.

- **The artifact reader takes over the right column**, replacing the inspector
  and activity panes for as long as it is open, with `‹ ›` (and arrow keys) to
  walk the conversation's artifacts and `✕` to hand the column back. If the
  column was already collapsed when the reader opened, `✕` collapses it again —
  opening a reader must not become a way to un-hide panes you dismissed.

- **Artifact deep links open the chat *and* the artifact**, side by side:
  `?session=…&artifact=…&view=full`. The transcript is the context that makes
  an artifact mean anything, so landing on the file alone loses half of what
  was shared.

- **Zoom for the rendered artifact, and nothing else.** Browser zoom scales the
  whole workspace — session list and transcript included — when the thing you
  wanted larger is one dense chart. The reader's own `− 100% +` shrinks the
  frame's layout box and scales it back, so the document *reflows* at the
  zoomed size rather than being magnified as a flat picture. Composes with
  fit-width: fit picks the base scale, zoom moves from there.

- **Fit-width for the rendered artifact**, scaling a fixed-width page down into
  a narrow pane. Only ever scales DOWN — when the pane is already wider than
  the layout there is nothing to fit, and blowing a responsive document up
  just makes it coarse. While fitting, the frame's width is pinned, so a pane
  resize changes only the scale and costs the reader no scroll position.

- **Folders can be renamed.** A folder has no model, no sharing and no
  visibility, which is why the manage surface excludes groups — but it does
  have a title, and renaming is the one manage action it supports. The Manage
  control routes groups straight to the rename modal rather than dead-ending
  on them.

- **`html-visuals` skill** — the sandbox contract, a chart-form selection
  table, dashboard structure and a self-check list, for agents that build
  visuals. Opt-in: declaring a skill inlines it into every prompt for the life
  of the session, so it is not on the base agent.

- **Duroxide theme.** Iron oxide pressed into black felt, with the project's
  own mark traced from the banner artwork rather than redrawn — one path, four
  subpaths, wound so the default nonzero fill rule punches the hexagon ring and
  the gear bore. Every colour is measured off the artwork. The catch, and the
  theme's organising rule: the exact brand oxide is 2.87:1 on its own ground
  and therefore cannot be text, so it is spent on chrome while a brightened
  sibling carries the interactive role. The banner's felt is reproduced as two
  generated noise layers rather than a bitmap — a fine grain for the paper
  tooth under a coarse weave and a slow mottle for the raking light — and the
  mark is pressed into the chat panel as a large watermark, screen-blended so
  it lifts the sheet rather than washing over the text. Dense content gets its
  own opaque ground so the grain cannot eat it: tables carry full-strength
  rules and an oxide header with an accent rule beneath, and code blocks and
  artifact cards get the same treatment.

  The chrome is set in a slab — Rockwell, falling back through Bitter to
  Georgia. Like every other face in the portal it is a system font: nothing is
  fetched, because a deployment may be air-gapped and a remote font request
  would hang or silently fall back.

### Changed

- **The type scale is one step larger.** `--ps-font-size-chat/base/dense` each
  gain 1px, in `:root`, so every theme inherits it and the whole UI — sized in
  rem against those three — moves together. The touch scale and the phone
  step-down move with it; leaving them would have quietly collapsed the touch
  boost and made a phone read two notches smaller instead of one.

- **Base agent 1.9.0** prefers a rendered visual to a wall of numbers: asked to
  *see* something, an agent builds a self-contained page and calls
  `show_artifact`. Carries the four sandbox rules that decide whether the page
  renders at all, because breaking one produces a blank frame and no error.

### Fixed

- **An artifact could execute script at the portal's origin.** The image
  preview's click-through opened the blob URL at top level, and the image
  predicate admits `.svg` — a scriptable document. Rendering an SVG in `<img>`
  is safe; navigating to it is not. It now opens the artifact deep link.

- **A rendered page laid out for the wrong width.** Agent-authored HTML
  routinely computes geometry once at load, so widening the pane reflowed the
  CSS grid but left the chart drawn for the old size. The frame now reloads
  once the width settles. Getting there needed the reload to be double-buffered
  — a blank frame paints its background, which was the white flash — and needed
  the comparison to be against the width the current document was rendered at:
  a reload changes the document's height, which toggles the scrollbar, which
  changes the width, which scheduled another reload.

- **The workspace no longer scrolls as one.** `body { overflow: hidden }` does
  not reach the viewport: overflow propagates from the ROOT, and `html` was
  `visible`, so the body clipped its own content while the document scrolled
  underneath. Zoom the browser until the panes hit their minimum widths and
  the whole workspace slid sideways.

- **A sideways swipe no longer navigates back.** A horizontal scroll that
  reaches the end of what it was scrolling is handed to the browser as
  back/forward, which in a single-page workspace discards the session you were
  reading. It bit hardest over a rendered artifact: pages usually fit their
  width, so there was no horizontal scroll to absorb the gesture and *every*
  swipe became navigation. `overscroll-behavior: none` on the root refuses it;
  `contain` on the preview keeps it from reaching the root at all.

- **The rendered artifact no longer flashes white when it reloads.** The
  replacement frame was hidden with `visibility: hidden`, which is laid out but
  may not be PAINTED — so it arrived at promotion undrawn and the frame's white
  background showed for a beat. `opacity: 0` keeps it in the paint tree, and
  promotion waits two animation frames, because `load` means finished loading,
  not finished painting.

- **The artifact reader no longer reassigns your inspector tab.** Opening an
  artifact while watching Sequence switched the tab underneath to Files, so
  `✕` handed back a file list you never opened.

### Removed

- **The `sub-agents` and `durable-timers` system skills**, which nothing has
  ever declared — not in this repo, not in the live fleet, not in the layered
  deployments. A skill only reaches a prompt when an agent names it in
  `skills:` frontmatter; there is no discovery path. Both had drifted from the
  code they described (a 20-agent cap that is 50, single-level nesting that is
  two), and `sub-agents` was additionally wrapped in a fence that stopped its
  own frontmatter parsing, so it listed with an empty description everywhere.
  Their content already lives in the base prompt every session receives.

  The documentation said otherwise — *"omitted skills remain available for
  normal SDK skill discovery"* — which is false and is why seven of the eight
  built-in skills could sit unused while looking load-bearing. Corrected, along
  with the claim that skills merge additively: the registry is keyed by name,
  so a later tier replaces an earlier skill of the same name.

## 0.5.34 — 2026-08-05

The agent picker learns what a package is *made of*, and the session list
learns to say when it is waiting on someone else. Plus a long tail of fixes
from live use, several of which were bugs in mechanisms that already existed to
prevent exactly the problem they caused.

### Added

- **The agent picker is grouped by where an agent comes from.** Three sections
  — Built-in (the deployment's own static agents), Installed · Shared, and
  Installed · Yours — with Generic Session hoisted above all of them, since it
  is not an agent but the absence of one. Everything opens collapsed, so a
  deployment with four packages costs four rows rather than sixteen, and a
  category with nothing in it is omitted rather than shown reading "0".
  `←`/`→` open and close a section on both hosts; the dialog previously named
  those keys in its own hint while nothing listened for them.

- **A package can describe its own composition.** Two additive frontmatter
  fields: `startedBy` names the agents that start this one, which nests it
  under its creator in the picker; `supportsDirectStart` says whether a person
  may start it cold. The defaults are the compatibility contract — no
  `startedBy` means entry point and startable, so every package written before
  these existed renders exactly as it did. `plugin.json` gains `title` for a
  friendly section header, falling back to the DNS-label name. Nothing to
  migrate; opting in costs a version bump, since `name@version` is immutable.

- **A session waiting on its children says so.** A parent that delegates goes
  idle the moment its own turn ends while the children it spawned keep working,
  which the list rendered as dormant. It now reads `waiting on N`. The signal
  cannot be "has children" — sub-agents deliberately stay alive and idle after
  finishing — so only running and input_required descendants count, transitively,
  so a whole delegation chain lights up rather than just its lowest link.

- **Folders can be reordered**, within the structural bands (system → pinned →
  folders → loose sessions) that placement never crosses.

- **A Mobile toggle**, in the theme picker's footer. Steps type and hit targets
  together — 44px targets — because bigger buttons around unchanged 11px labels
  reads as broken rather than as a mobile mode. Persisted to the profile.

- **The session list scrolls past its last row**, so the end of a long list is
  not jammed against the detail box below it.

- **The session-detail box shows `Updated: <time> (<status>)`**, using the same
  timestamp fallback the list sorts by, so the two cannot disagree about when a
  session last moved.

- **Themes**: Commodore 64, Rust and SpongeBob join the set; the picker groups
  themes into sections; `dark-high-contrast` and `workspace-dark-rich` are
  retired along with the rich chat renderer they existed for.

### Fixed

- **A SKILL.md `description` written as a block scalar stored the literal
  `"|"`.** Closes the known issue from 0.5.33. `skills.ts` has its *own*
  frontmatter parser, separate from `agent-loader`'s, and it had no
  block-scalar handling at all — so the indented lines under `description: |`
  were dropped on the floor and the pipe was stored as the value. The
  agent-manager package's skill listed its description as `"|"` in every
  listing, picker and manifest on the live deployment. The real defect is that
  two independent parsers read the same file format and drifted: `agent-loader`
  got this fix in 0.5.32 and `skills.ts` never did.

- **The session-detail box flipped between `idle` and `waiting` on a parked
  turn.** It printed `session.status` raw, opting out of both mechanisms that
  exist to stop this: the 5s debounce (two writers disagree mid-turn — the 4s
  catalog poll carries CMS row state, the post-event sync carries live
  orchestration status) and the cron-aware fold that makes idle and waiting one
  state for a scheduled session. A session firing every 60s flapped on every
  poll. It now shares the list row's derivation.

- **The selected session never came back into view after a reload.** The active
  session id is restored from the profile *before* the listing arrives, so the
  reveal ran once against an empty list and its dependency array deliberately
  excluded the listing — nothing re-ran when the rows landed. Fixed as a
  one-shot reveal per arming, which keeps the exclusion that stops the list
  yanking back while you are deliberately scrolled away.

- **…and fixing that introduced a worse bug, now also fixed.** Waking the
  effect on every list refresh made it move DOM focus ~4×/sec while a session
  streams. The Manage and Copy-link dialogs are local component state rather
  than `ui.modal`, so focus was pulled out of their text inputs mid-keystroke —
  and because the shortcut handler decides "am I editable?" from the event
  target, the rest of what was typed ran as global commands (`d` complete, `D`
  delete). Focus is now taken once per arming, never from a typing target.

- **A folder could never be dragged into a new position.** A folder row carries
  a `groupId` of its own — its id — and the drop-intent resolver fed that
  through the filing branches, so over another folder the gesture read as "file
  this folder into that one" and anywhere else as "take it out of the folder it
  is in". Both fire before reordering is considered.

- **Drag auto-scroll pushed an element that does not scroll.** The scroller was
  resolved from an attribute only present while the pane holds focus, and the
  pane and the list inside it both declare overflow — so it could land on the
  one whose `scrollHeight` equals its `clientHeight`, where `scrollTop +=` is
  silently a no-op.

- **New sessions were filed into whichever folder you happened to be reading.**
  Group inheritance now applies only when the selected row *is* the folder.

- **The Manage-session dialog was cut off on phones**, with its content
  unreachable. It is a separate overlay from `.ps-modal` and never inherited
  that fix; and because it sets `height` rather than `max-height`, a viewport
  clamp alone would not have moved it. The Add-package dialog had the identical
  latent bug.

- **A malformed session parent chain took the UI down** with a `RangeError`:
  the descendant-count recursion had no cycle guard.

### Known Issues

- **Deleting a system session returns 500 rather than a clean 4xx.** Carried
  from 0.5.33. `deleteSession` refuses by design, but the throw surfaces as an
  opaque internal error, and the `protectSystem` session-policy field is
  declared in types and read nowhere.
- **`listSessionsPage` can silently skip a session row** when two sessions
  share the cursor's millisecond at a page boundary. Carried from 0.5.32.

## 0.5.33 — 2026-08-03

A portal fix release. Four bugs, all reported from real use on a live
deployment, all in how the UI *presents* state rather than in the state itself.

### Fixed

- **"New build — reload" latched on forever.** The banner parsed a content hash
  out of the tab's own bundle filename with one regex, and out of `index.html`
  with a different one. They disagree when the hash contains a hyphen AND the
  tail after the LAST hyphen is six or more characters: the self-regex matches
  from the FIRST hyphen, the served-regex backtracks to the LAST. A deployment
  serving `index-B-TEKrRB.js` compared `B-TEKr` against `TEKrRB`, so the tab
  could never find itself among the served bundles and the banner never
  cleared — and reloading could not fix it, because the next load hit the same
  mismatch. Whether a given build tripped it came down to whether its hash
  happened to contain a hyphen, which is why it looked arbitrary. Whole
  filenames are compared now, so there is no hash grammar left to disagree
  about.

- **The session title was unreadable on the DOOM theme.** A pane title renders
  as terminal colour runs carrying an INLINE `style` attribute, which beats a
  plain CSS declaration — so the theme's forced title colour lost and the title
  stayed terminal-cyan on a tan header. `win95` had already hit this and
  carried `!important`; `doom`, `winamp` and `ms-dos` had not.

- **Multi-selecting sessions clipped their icons.** The selection bar was
  emitted as a prefix text run, costing a character cell — but the portal
  already draws selection three ways on the row itself, including a 3px inset
  left rail that IS the bar. Since the row truncates to a fixed width, that
  duplicate cell made selected rows truncate one character earlier than their
  neighbours, clipping the pin, folder or system glyph on any row whose icon
  landed on the boundary. The run is now tagged `role: "selection"` and the
  portal drops it, the same contract `role: "status"` and `role: "depth"`
  already use. The TUI ignores the tag and keeps its bar.

- **Admins could not manage system sessions, and nothing said why.** Two
  separate faults. The client gate was stricter than the server: it excluded
  system sessions for *everybody*, while `evaluateSessionAccess` grants an
  admin every access class and refuses a non-admin with "System sessions are
  managed by administrators." An entitled admin therefore got a dead button
  and no route to the capability. And the button did not look disabled —
  there was no `:disabled` rule for toolbar or mini buttons — while its
  tooltip described the ENABLED behaviour, so pressing it read as a broken
  dialog rather than an unavailable action. Client and server now agree, the
  server remains the enforcement point, and a disabled control dims itself and
  names its actual reason.

### Known Issues

- **A SKILL.md `description` written as a YAML block scalar is stored as the
  literal `"|"`.** Same class as the agent-description bug fixed in 0.5.32, but
  in `skills.ts`'s own frontmatter parser, which has no block-scalar handling
  at all.
- **Deleting a system session returns 500 rather than a clean 4xx.**
  `deleteSession` refuses by design (`if (session.isSystem) throw`), but the
  throw surfaces as an opaque internal error. The `protectSystem` session-policy
  field is declared in types and read nowhere; the hardcoded check is the only
  enforcement.
- **`listSessionsPage` can silently skip a session row** when two sessions share
  the cursor's millisecond at a page boundary. Carried from 0.5.32.

## 0.5.32 — 2026-08-03

### Fixed

- **The Agent Manager could not read any package.** `entriesToMap` looked up
  `path`/`content` through `as any` casts while the tar reader emits
  `name`/`body`, so every entry was skipped and the map came back empty for
  *every* package. File reads reported "not in package" with an empty
  `available` list, and — worse — `diff_agent_versions` returned
  `identical: true` for two versions with different sha256, because a diff of
  two empty maps finds nothing. A silent wrong answer, not an error. The casts
  are gone and both producer shapes are a declared union, so the compiler
  checks them.
- **`CHANGELOG.md` was silently dropped from manifest-mode packages.** Only
  declared paths were staged, so a package that did not list its changelog in
  `include` shipped without it — while `publish_agent_package` *requires* a
  changelog entry. The check passed and the artifact lost the file. It is now
  staged whenever present, and manifest strictness is otherwise unchanged.
- **A pinned session did not survive a restart, and never reached your other
  devices.** Any listing that did not happen to contain the pinned row dropped
  the pin, and because `pinnedIds` feeds the profile-save effect the emptied
  list was written back to the server as the user's preference — a one-way
  ratchet that also propagated the loss to every device. Pins now follow the
  same rule collapse state already used: a row absent from a listing has not
  been unpinned. A row that is present and genuinely no longer pinnable (moved
  into a group, became a child, is a system row) still drops.
- **An admin could list another user's package but not open it.** The database
  has gated on `p_is_admin` all along; only the reference resolver refused, so
  fleet-wide reach stopped at the first read. An owner may now be named by
  subject, email, or display name — resolved by lookup, never by trusting the
  string, and an unmatched name is an error rather than a silent fallback to
  the caller's own copy.
- **An admin repairing someone else's package forked it into their own
  namespace.** Publishing always set the caller as owner, so the real owner
  kept running the broken version with nothing reporting a problem. An edit
  seeded from another owner's package now publishes back to *that* owner.

### Added

- **`create_agent_session`** — the Agent Manager can create TOP-LEVEL sessions.
  §7 of the design specified this test loop but the tool was never built, so
  verifying a published agent meant running it as a sub-agent, with a preamble
  and parent transcript a real user session does not have. Session ids are
  derived from (manager session, agent, key) so a retried turn reuses rather
  than stranding a second root; `test_of` tags a run for sweeper reaping.
- **`message_agent_session`** — drive a session as its user. A verification run
  you cannot talk to only proves the agent boots.
- **`manage_agent_session`** — complete, cancel or delete a session. The
  sub-agent lifecycle tools only ever reached the caller's own children.
- All three are **owner-or-admin**, and lifecycle operations refuse **system
  sessions for every principal, admins included** — checked before the admin
  test, so being an admin is not a way to reach one. The decision is a pure,
  exported, unit-tested function shared with the bridge.

### Changed

- **Manager tools are gated in both halves.** The declarations were already
  restricted to manager agents, but the per-turn handlers were registered for
  every session — a registered handler is a capability even when the model
  cannot see the schema. Both now gate on one shared list.
- **The Agent Manager warns about its own blast radius.** Its splash states, on
  desktop and mobile, that it reaches every session the account can see and can
  cancel and delete them. A new prompt section requires an explicit yes before
  any destructive action, named to the specific target, asked before the call
  and not in the same turn; unattended runs report what they would have done
  rather than doing it. Reads stay unrestricted.

### Known Issues

- **`listSessionsPage` can silently skip a session row.** `updated_at` is
  stored at microsecond precision but the keyset cursor round-trips through a
  JS `Date`, which holds milliseconds, so a row sharing the cursor's
  millisecond matches neither branch of the comparison and drops out of every
  later page. Needs two sessions updated within the same millisecond at a page
  boundary, so it surfaces rarely. Pre-existing; the fix carries the cursor at
  full precision across the SDK, the Web API and the portal.

## 0.5.31 — 2026-08-02

### Security

- **A session could spawn an agent out of another user's private package.**
  Workers install every enabled agent package — user-scope ones included —
  because the install manifest is deliberately unfiltered. The Web API refused
  a foreign user-scope agent at session creation, but `spawn_agent` never went
  through that check: it reached agent resolution directly and matched purely
  on name. Any session could therefore spawn an agent from a package it did not
  own, prompt and all. Agent resolution is now owner-aware, resolved from the
  calling session rather than from the model's argument, and fails closed when
  the caller cannot be identified. The fix threads the caller through the
  orchestration proxy, so the yield sequence is unchanged and no orchestration
  version bump was required.

- **Admin reach in agent tools was inert.** The viewer spine gave inspect tools
  a principal, but `isAdmin` was hard-coded false because a worker holds a
  session owner and never sees a request — cron firings, sub-agent turns, crash
  recovery and replay all run turns with no HTTP request behind them. The
  portal now records the role it authenticated with, and the worker reads that
  observation through a shared predicate. Roles expire rather than persist: an
  observation nothing has re-confirmed within 12 hours stops conferring admin,
  which is the fail-closed direction.

### Added

- **Per-user agent package namespaces.** Package identity is now
  `(scope, owner, name)` instead of a globally unique name, so the first person
  to publish "triager" no longer owns that word for the whole deployment. Your
  own enabled copy shadows the shared one — which is also the recovery path:
  disable a broken personal copy and the shared one takes over with no other
  action. `__shared:<name>` reaches the deployment copy past your own, and the
  `__` prefix is reserved at the database so the sentinel cannot be minted by a
  user.

- **The Agent Manager: an installable agent that reads, edits and ships
  agents.** It diagnoses a misbehaving session, stages an edit seeded from the
  bytes actually running, renders the change as reviewable `.patch` artifacts,
  and publishes a new version once a human approves. It can also author a
  package from scratch. Importing from a URL reaches only origins the
  deployment has allowlisted, so a URL injected into a transcript it is reading
  cannot be fetched at all.

- **Packages carry a `CHANGELOG.md`, and the portal and TUI show it.** It lives
  inside the artifact, so it is versioned, diffable and travels with the
  package. Agent-authored versions sign their entry and name the approver,
  which is how a reader tells an agent edit from a human `agents push`.

### Changed

- `agent-tuner` and `generic-crawler` moved out of the built-in agent sets into
  `agent-packages/` as installable packages. The permanent system children are
  now `sweeper`, `resourcemgr` and `facts-manager`. The bundled crawler stays
  available to `session-policy.json` opt-in, unchanged.

- Retro themes (WinAMP, DOOM, Quake) across desktop, TUI and mobile, each with
  its own brand mark; a single SVG icon family across the three toolbars; and a
  mobile pass covering rail icons, list density and node details.

### Fixed

- **An agent `description` written as a YAML block scalar was thrown away.**
  The loader honoured `|` and `>` only for `splash`, `splashMobile` and
  `initialPrompt`, so `description: |` stored the literal `"|"` and dropped the
  indented text — silently, since the value was still a valid string. The
  Agent Manager was the one package in the repo written that way, so the
  headline feature listed itself as `|` in every picker, agent listing and
  `list_registered_agents` response. Block scalars are now recognised for
  `description` too, and collapse to a single line.
- The new-session dialog blinked off screen before the agent step.
- The filter button looked permanently on, and the tab strip looked pressed.
- The Stats glyph was a cell-signal meter rather than a chart.
- The owner chip appeared even when there was only one owner, and the owner
  tally ignored the active filter.

### Known Issues

- **`listSessionsPage` can silently skip a session row.** `updated_at` is
  stored at microsecond precision but the keyset cursor round-trips through a
  JS `Date`, which holds milliseconds — so a row sharing the cursor's
  millisecond matches neither `updated_at < cursor` nor `updated_at = cursor`
  and drops out of every later page. It needs two sessions updated within the
  same millisecond at a page boundary, so it surfaces rarely. Pre-existing
  (not new in 0.5.31) and tracked for 0.5.32; the fix carries the cursor at
  full precision and touches the SDK, the Web API and the portal together.

### Maintainer Workflow

- Migrations 0042 (sign-in role) and 0043 (package namespaces). 0043 is
  **forward-only**: it drops the five-argument package stored procedures in
  favour of eight-argument ones, so rolling a worker image back after applying
  it breaks package management until the image is rolled forward again.
- Deploy scripts name the Azure subscription explicitly instead of trusting
  ambient `~/.azure` state, and stop recording subscription ids in the repo.

## 0.5.30 — 2026-08-02

### Added

- **Drag to reorder the session list, and it stays that way.** Sessions,
  folders, and the sessions inside a folder can each be dragged into the order
  you want; the placement is a user preference, so it follows you to the TUI
  and the phone (which honour it read-only). New sessions arrive at the END of
  their list rather than jumping to the top — a row you place stays placed,
  which also means activity no longer reorders the list. Dragging near the
  list edge auto-scrolls, and an insertion line shows where the row will land,
  including a line under the last row when dropping at the end. Folders became
  draggable for the first time; the system root and sub-agents deliberately
  cannot move, because a sub-agent's position reflects the shape of the run.
- **Owner avatars.** A monogram disc, coloured per person from a stable hash,
  rendered by one component in both the session list and the agent-package
  tree, so the same person cannot look like two different people in two panes.
  The viewer's own rows take a ring rather than a different colour. The TUI
  keeps its text chip.
- **`client.ops` — the canonical Web API surface**, generated from the
  protocol table. One method per operation, so the client cannot drift from
  what the deployment actually exposes; a contract test fails if it does.
- **`createManagementClient(options)`**, an overloaded factory returning
  honestly-typed clients per mode, and `SharedManagementSurface` for code that
  may hold either.
- **`pilotswarm agents` now covers every package operation**: `enable`,
  `disable`, `tree` and `cat` join push/list/show/pin/promote/demote/rm.
- **`editorial-desk` example package** — four editor agents, a skill, seven
  worker tools and a hand-rolled MCP server, offline and credential-free.

### Changed

- **The `agents` CLI talks to the Web API by default.** It previously required
  `DATABASE_URL` and actively refused `--api-url`, so the surface an operator
  reaches for first was also the one that bypassed authentication and
  authorization. `--store` remains as break-glass and announces itself.
- **Expansion state and the last selected session are restored on reload**,
  across devices, with the system root as the fallback when a stored selection
  no longer exists.
- Owner initials are uppercase and derived from a person's name.

### Fixed

- **Agent-package owners showed the wrong initials** — the email alias rendered
  as "DA" where the same person's sessions correctly showed "AD" for "Affan
  Dar". Packages stored only an opaque directory principal; the human identity
  was always in the `users` table, which the session view has joined all
  along. Migration **0041** adds that join to the package procs, so both
  resolve the same person the same way for every existing row — no new
  columns, no backfill.
- **Three artifact operations were unreachable over the Web API.**
  `readArtifactBase64`, `copyArtifact` and `setArtifactPinned` were dispatched
  server-side and access-classified but absent from the operations table, so
  every client call threw "Unknown API operation". The MCP artifact
  read-base64, copy and pin actions had been dead in web mode since they
  shipped.
- **Collapse state ratcheted shut.** Each page load force-collapsed rows the
  listing had not delivered yet and saved that back, so one reload looked fine
  and the next collapsed everything. Defaults now apply only against a real
  previous listing.
- **A restored selection was destroyed by the reload meant to restore it** —
  the folder listing lands first, so the stored session looked "not visible"
  and was replaced by the default, which was then persisted over it.
- The profile poll adopted unsaved local state as already-persisted, so
  changes could take effect on screen and never be written.
- The web management client was 30 methods behind the direct client,
  including `grantSessionShare`, `setSessionVisibility` and `getSessionAccess`
  — the authorization primitives, previously reachable only from the client
  with no authentication.
- `packages/app/web/runtime.js` carried raw control bytes in string literals,
  which made `file` classify the whole module as binary and caused grep and
  ripgrep to silently return nothing for the portal's dispatch core.

### Maintainer Workflow

- Docker image builds accept an `NPM_REGISTRY` build arg (worker and portal),
  for networks blocked from the public npm registry. Note the mirror holds new
  versions for ~7 days, so a same-week dependency can still fail a cold build;
  `az acr build` is the escape hatch.
- Getting Started documents installing the CLI standalone, including the
  tarball fallback when npm is blocked; the agent-package guide gains a
  lifecycle section for managing a published package.

## 0.5.29 — 2026-07-28

### Changed

- **Copilot runtime upgraded: `@github/copilot` 1.0.70 → 1.0.73,
  `@github/copilot-sdk` 1.0.6 → 1.0.7.** The new SDK introduces tool search:
  past a threshold (default 30 tools), external tools are deferred out of the
  prompt behind a `tool_search_tool` the model must think to call. PilotSwarm
  sessions declare 40+ tools, so every tool is now pinned `defer: "never"` at
  the single point where declarations reach the CLI — a deferred workflow tool
  (spawn_agent, store_fact, complete_agent) would be a silent no-op until the
  model suspected it existed. An explicit `defer` on a tool definition is
  respected, so individual long-tail tools can opt back in later without
  touching the chokepoint.
- The CLI's built-in toolset gained `write_agent` between 1.0.70 and 1.0.73;
  the always-on toolset contract acknowledges it.

### Portal performance

- **Dragging a splitter no longer spends its frames building Intl date
  formatters.** `toLocaleTimeString` constructs a fresh `Intl.DateTimeFormat`
  on every call, and every session row and event line re-derives its timestamp
  on every render — profiled at 91.8% of a resize drag's self time on a fleet
  of 88 sessions. Four cached formatters replace the per-call path (311.8ms →
  4.2ms for the profiled workload), and same-day rows no longer format an
  hh:mm string only to throw it away.

### Fixed

- **Deleting an already-terminal session no longer orphans its subtree.** The
  descendant cascade lived only in the delete handler of a session's running
  orchestration, so deleting a finished session — the reaper's normal case —
  was a single-row soft delete that left every descendant unreachable (the
  descendant walk skips deleted rows at every level). Both client entry points
  now cascade explicitly, enumerating descendants before the target is
  deleted.

## 0.5.28 — 2026-07-28

### Portal performance

- **Resizing a pane no longer re-derives the transcript.** A rich message block
  carries raw markdown and the browser wraps it, so its content cannot depend on
  the pane width — yet every width step rebuilt the whole loaded transcript,
  because the selector is shared with the TUI where a column count genuinely
  does determine wrapping. Blocks are now cached on the message and returned by
  identity: 4.2ms → 0.2ms per width step at 6000 messages.
- **A resize no longer re-parses markdown for the whole transcript.** With block
  identity stable, the renderer memoizes each message, so a width change
  reconciles the container and skips the bodies. A 20-step splitter drag at 6x
  CPU throttle went from ~1250ms to ~985ms.
- **Scrolling no longer wraps the entire transcript to count its lines.**
  selectChatLines ran from every scroll action, usually only to answer "how many
  lines are there" for the scroll math: 1.6ms at 300 messages and 5.1ms at 1500,
  per scroll. Now 0.00ms when only the scroll position moved.
- **Thinking and system cards are no longer rebuilt on every poll.** These are
  genuinely width-dependent, so they still re-wrap on a resize, but a poll at an
  unchanged width now reuses them: 1.17ms → 0.30ms at 1500 messages with 10%
  cards, 5.26ms → 0.14ms at 50%.
- **Moving through the session list no longer costs a network round trip per
  keypress**, and rows are no longer rebuilt wholesale on every move (0.59ms vs
  5.16ms of work per move at 200 sessions; 61 API calls → 3 over 30 moves).

### Fixed

- **Older transcript history is reachable again on long sessions.** Scrolling to
  the top gated on a comparison between a DOM-derived offset and the TERMINAL
  wrapped-line count, which the rich renderer does not use. A session of long
  messages inflates that count far past the rich DOM's scroll extent, so the
  gate could never open — while a session of short messages worked. Both callers
  already fire only when the scroller is at the top, so the gate is gone.
- **The portal can load history past the automatic cap.** Beyond
  AUTO_HISTORY_EVENT_SOFT_CAP the transcript told the user to press `e`, a key
  bound only in the TUI, leaving older history unreachable in a browser. There
  is now a control.
- **The root system session shows the deployment's branding name.** The portal
  built a synthetic state that omitted branding, so the row fell back to
  "PilotSwarm" while other callers produced the branded name — and once rows
  were memoized on a shared key the two alternated.
- **Re-opening a session no longer re-fetches everything paged back through.**
  The loaded-history window is sticky by design but was re-requested on every
  switch-in; re-entry is now bounded to five pages.

### Added

- **Selected-session details at the foot of the Sessions panel** — title, id,
  model, context window, cron, agent, status, children, access — with a fixed
  height so scrolling the list cannot shift it, leaving rows one line each.

## 0.5.27 — 2026-07-28

### Portal performance

- **Resizing a pane no longer re-lays-out the whole transcript.** The chat
  transcript is not virtualised, so every loaded block re-wrapped on every
  frame of a splitter drag — a cost linear in DOM size (~1.55ms per 1000
  nodes), which on a long session turned resizing into a slideshow. Blocks now
  opt out of offscreen layout: measured 49.6ms → 2.9ms per re-layout at 30k
  nodes, 86.9ms → 8.2ms at 60k, 6.2ms → 0.6ms at a normal window.
- **Re-opening a session no longer re-fetches everything you had paged back
  through.** The loaded-history window is sticky by design, but it was also
  re-requested on every switch-in, so one trip through a busy session's history
  made it permanently expensive to open (10k events re-fetched, re-derived and
  re-laid-out each time). Paging back still expands freely; re-entry is bounded
  to five pages.
- **Moving through the session list is no longer a network round trip per
  keypress.** Selecting a session force-refetched its history, synced detail,
  re-attached the event stream and re-probed access — so scrolling a list fired
  two API calls per row, and on a remote deployment the highlight ran behind
  the cursor. The highlight is local state and now moves immediately; fetching
  waits for the selection to settle. A click still loads at once. Measured over
  30 moves: 61 API calls → 3.
- **The session list no longer rebuilds every row on every keypress.** Rows are
  memoized against the inputs they derive from, so moving the selection touches
  the two rows that changed: 5.16ms → 0.59ms of work per move at 200 sessions.

### Added

- **Selected-session details live at the foot of the Sessions panel.** Session
  rows are one clean line each; id, model, context window, cron, agent, status,
  children and access moved into a box with a fixed height, so scrolling the
  list cannot shift it. Mobile and the TUI are unchanged.
- **CSV and TSV artifacts render as a table.** Parsing is delegated to Papa
  Parse, so quoted commas, embedded newlines and escaped quotes survive; rows
  wider than the header keep their extra cells rather than silently losing
  them. Ctrl/Cmd+A selects the table rather than the page, dragging selects
  whole cells, and copying emits real TSV that pastes into a spreadsheet.

### Fixed

- **Windows 95 panel titles are readable on the title bar.** Titles are runs
  with inline palette colours, which beat class rules — the same defect as the
  selection bar, and it needs the same remedy.

## 0.5.26 — 2026-07-27

### Fixed

- **Pane header controls no longer wrap out of the header.** The header
  declares a fixed height, so a wrapped row escapes the box and lands on top of
  the pane content below — a narrow session pane dropped its refresh button
  onto the session list. Headers are now nowrap with a shrinkable title, which
  is the right trade: the buttons are the only route to those actions, whereas
  the title is duplicated on the selected session row and already ellipsizes.
  Narrow panes also tighten icon padding so five buttons and a title fit one
  row.

Released immediately after 0.5.25, which is otherwise identical: npm packages
are immutable once published, so a fix that lands after a tag needs its own
version rather than a re-cut.

## 0.5.25 — 2026-07-27

### Portal performance

- **Scroll and pane resize no longer dispatch on every input event.** Both
  `pointermove` and `scroll` fire far more often than the browser paints, and
  each dispatch notified every subscriber and re-rendered the transcript — so
  most of that work was discarded before it was ever displayed, and the larger
  the session the worse it got. Both paths now apply at most one dispatch per
  animation frame; the end state is identical, since the last value in a frame
  is the one actually seen.
- **Transcript lines are memoized.** Render cost is proportional to transcript
  length, so it must not repeat for state that does not change the lines —
  scroll offset and pane split both notify every subscriber.

### Desktop layout

- **The terminal chat view now matches the rich view on desktop**: the toolbar
  is centred in the portal header (reclaiming its own strip), panes rise to
  just under the header, and the duplicate chat pane title bar is gone — the
  session title, id, model and context are already on the selected session row.
  Mobile and the TUI are unchanged.
- **Pane headers are a fixed height**, so panes with action buttons no longer
  render a taller header than panes without and start their bodies at
  different heights. Long titles ellipsize rather than clipping against a
  fixed row.
- **Default type scale drops one step** (chat 13.5px), and the header toolbar
  no longer pushes the identity block onto a second row.

### Themes

- **Windows 95 contrast fixes**: code blocks and inline pills get their own
  inset white well — `.ps-md-code-pre` carries no background of its own, so
  under Win95 it was showing the desktop teal behind dark CGA syntax tokens.
  The attach and stop buttons get the raised bevel every other control has,
  and title-bar metadata takes title-bar white.
- Selection reverse-video now overrides inline run colours, which previously
  left the selected row's id, model and context unreadable.

### Testing and tooling

- **Playwright layout and theme gate.** Cascade and layout outcomes are
  invisible to reducer/selector tests and to jsdom, which has no layout
  engine. 14 hermetic tests — dist served against a stubbed API, no database,
  worker or LLM — assert that all pane headers share a height, no control
  overflows its header, the page never scrolls sideways, and, across five
  themes, that themed controls receive their theme and body text clears 4.5:1
  against its real computed surface.
- **`run-tests.sh` requires `max_connections >= 1500`.** Below that the
  parallel suite exhausts the pool and reports "sorry, too many clients
  already" in whichever tests happen to be running — which reads as product
  flakiness and passes on isolated re-runs. Measured peak on a full run is 364
  against pools that arithmetically imply 80.
- **`portal-stop.sh` sweeps the port unconditionally.** It previously did so
  only when the PID file was absent, so an instance started another way stayed
  bound; `portal-start.sh` then probed that survivor and reported "ready" for a
  server it had not started, silently serving a stale build. Start now requires
  the port to be held by the process it launched.
- **A server-render smoke test** runs every inspector tab, chat view and the
  full-screen preview, catching render-time crashes that unit tests cannot see.

## 0.5.24 — 2026-07-27

### Session regeneration — correctness

The regen pipeline shipped in 0.5.22 had defects that only surfaced on real
transcripts. All were found by adversarial review and are covered by
regression tests that were each verified to fail without their fix.

- **Oversized archives no longer abort regeneration.** A 1.8 MB transcript hit
  the 1 MiB text-artifact ceiling and threw `ARTIFACT_TOO_LARGE` at the
  `requested` stage — before the distiller, and before the deterministic
  fallback that needs no archive at all. Archives are now written as chunks
  under the cap, split only on line boundaries.
- **Transcript selection keeps user turns and the newest messages.** Two
  separate bugs: a comparator that subtracted `+Infinity` scores produced
  `NaN`, which sort treats as "equal", silently dropping the END of a
  user-dense conversation; and a head/tail split applied before reservation
  let zero-score filler outrank user messages. Selection now reserves in
  priority tiers — anchors, then users, then salience — before any positional
  split.
- **The distiller reads the archive's record shape.** It read `eventType`
  while the archive writes `type`, so every archived message was classified
  `system`, erasing the user/assistant structure selection exists to preserve.
- **An empty transcript produces a real artifact** instead of an id naming an
  artifact that was never uploaded.
- **The deterministic package carries the session's opening** — the first ten
  messages, bounded — not just the first user message. A mission is rarely
  stated in one turn.
- **Regeneration failures are surfaced inline** in the transcript with their
  stage and error, instead of appearing to do nothing.
- **Operators choose the distiller model, reasoning effort and context tier.**
- **Compaction starts with no observed completion are reported as `unknown`,
  not failed** — the previous derivation turned a metric artifact into a false
  alarm.

### Portal

- **Artifacts open in place.** References in the transcript are clickable and
  reveal the artifact with its preview loaded, rather than only offering a
  download. Previews are type-aware: images (including SVG, via an
  authenticated object URL so untrusted markup cannot execute), syntax-
  highlighted source, real diff rendering, and markdown with frontmatter
  stripped.
- **Artifact multiselect with bulk delete**, and a preview that detaches into
  its own resizable pane on desktop.
- **A full-viewport artifact viewer on mobile**, with a close button, previous
  and next controls, and a wrap toggle for code. Navigation follows the
  conversation order when opened from a chat link and the list order when
  opened from the list.
- **One type scale.** Sixty hardcoded pixel sizes ignored the base variable, so
  the chat sat at 14.5px while the rest of the UI was pinned at 9–12px. All are
  now relative to a single root.
- **Light themes get a canvas distinct from their surfaces.** Page, panes and
  modals were all `#ffffff`, so nothing had a visible edge; elevation is now
  derived from the palette and works in both polarities.
- **Pane headers are a fixed height.** They were sized by their contents, so a
  pane with action buttons rendered a taller header than one without and
  side-by-side panes started their bodies at different heights.

### Themes

- **Windows 95** and **MS-DOS 2.0**, both with authentic palettes — CGA's
  light-grey default attribute, the brown that dark yellow rendered as, the
  `#c0c0c0` button face and navy title bars. Themes can now carry chrome as
  well as colour: Win95 adds 3D bevels and buttons that press in, MS-DOS strips
  every gradient and rounded corner and uses reverse video. Both are available
  in the TUI (palette) and the portal (palette plus chrome).

### Testing

- **A render smoke test.** The UI suite exercised reducers and selectors only,
  so a crash in a component's render body could reach production untouched —
  which is how a temporal-dead-zone error blanked the Artifacts tab past a full
  green suite. Server rendering now runs every inspector tab, chat view and the
  full-screen preview.
- **Transcript selection is tested by an LLM judge with mutation controls** —
  deliberately broken selections the same judge must reject, so a judge that
  passed everything could not be mistaken for a passing algorithm.
- **`run-tests.sh` parses env files as data**, not as shell. A connection string
  containing `&` was read as a command separator, so the variable never reached
  the environment and the HorizonDB phase ran without a graph store.

## 0.5.23 — 2026-07-25

### Rich portal UI — a desktop-style chat view

- **New `rich` chat view (toolbar `Aa`), alongside the existing terminal
  transcript.** Assistant replies render as proportional-type markdown —
  headings, lists, quotes, tables, fenced code — and user turns as
  right-aligned bubbles, instead of hard-wrapped terminal lines. The terminal
  view is unchanged and remains the default; the TUI is untouched.
- **Fenced code is syntax highlighted** (js/ts, python, shell, sql, json,
  rust, go, yaml, css) by a dependency-free tokenizer whose token colors
  resolve through the active theme, so highlighting follows theme switches.
  Applies to both chat views and artifact previews.
- **```mermaid blocks render as diagrams.** mermaid is imported dynamically,
  so it splits into its own chunk fetched only when a transcript contains
  one; a diagram that fails to parse keeps its source and states why.
- **The rest of the portal chrome follows the rich view**: session rows
  become desktop list items (status dot, indentation guides, owner/child
  chips, a stable metadata line), the header and workspace toolbar merge into
  a single top bar, panels lose their per-pane accent borders, resizers slim
  to 7px, and the chat becomes a free-flowing surface with no title bar or
  frame. Speaker labels and timestamps give way to hover-revealed metadata,
  and consecutive turns from one speaker merge into continuous prose.
- **Fix (both views): owner initials chips no longer appear in single-owner
  deployments.** `shouldDecorateSessionOwners` treated any narrowed owner
  filter as a multi-user context, but the default signed-in filter already
  sets `all: false` and `includeShared: true`, so every row got a chip. This
  fixes the TUI as well.

No orchestration change — new sessions still use `1.0.68`.

## 0.5.22 — 2026-07-25

### Release pipeline — installable GitHub Release tarballs

- **Every release now attaches its npm-pack tarballs as GitHub Release assets.**
  The publish workflow packs `pilotswarm-sdk`, `pilotswarm-horizon-store`, and
  `pilotswarm` (byte-identical to the registry artifacts, same `prepack` hooks)
  and uploads them to the triggering release, so the packages can be installed
  straight from `…/releases/download/v<X>/<pkg>-<X>.tgz` on networks where the
  public npm registry isn't reachable (or that must wait out a mirror's
  quarantine window). Purely additive: the npm publish jobs are unchanged and
  public-registry consumers are unaffected. No functional changes to the
  packages; new sessions still use orchestration `1.0.68`.

## 0.5.21 — 2026-07-24

### Session regeneration — epoch rebirth (new sessions use orchestration `1.0.68`)

- **Regenerate a session in place.** A long-running session's transcript can be
  archived, distilled into a compact resume package, and its underlying Copilot
  session rebuilt fresh — same session id; facts, artifacts, sub-agents,
  sharing, schedule, and chat history are untouched. Reachable as the
  `regenerate_context` (self) and `regenerate_agent` (parent → child) in-session
  tools, the `regenerate_session` MCP tool, and the management API. The
  transcript flips to a new **epoch**; storage is epoch-scoped (epoch 0 is the
  legacy layout, zero migration). Two-event contract: `session.epoch_committed`
  (the flip) then `session.regenerated` (proven after the grounding turn).
- **The distiller is a first-class service session.** LLM distillation (the
  default) spawns a real, orchestration-modeled **service session** — a new
  tree-scoped session class (`service_kind`/`service_of`, migration 0037) — under
  the tree root, titled `Regen Distiller — <id> eN→eN+1`. It reads the WHOLE
  archived transcript map-reduce style via a purpose-built, self-gating
  `read_transcript_page` tool, emits the resume package, and self-completes so
  the sweeper reclaims it in the normal flow. It is read-only in the UI (⚗ icon,
  no prompt) and carries only that one tool. Per-regen `distill_mode`
  (`llm` default / fast `deterministic`), optional distilling `instructions`,
  and a model policy of per-call override → cluster default → fallback →
  deterministic (which never blocks the regen). Distiller input/output are dumped
  as attempt-scoped artifacts. Deployment kill switch:
  `PILOTSWARM_REGEN_DETERMINISTIC_ONLY`.
- **Footprint sensor.** `context_health` (available to every session) reports the
  current epoch, turns-this-epoch, context utilization, compaction depth,
  transcript/event sizes, and an ok/elevated/degraded assessment — so an agent
  can decide when to regenerate. Surfaced on `get_session_detail` and in the
  portal Stats panel (Epoch / Regens / Last Regen).
- **UX.** The session **Terminate** control is now **Lifecycle** (new
  circular-arrows glyph) with a Regenerate option; refused regens surface inline
  in the transcript (yellow notice) and an epoch divider marks each flip
  (magenta); a live `↻ regen:<stage>` chip shows while the pipeline runs. Shared
  ui-core, so the TUI inherits the readouts (Shift+R triggers regenerate).
- **Operator force** bypasses the soft rate limits (6h cooldown / min-age); hard
  gates (system/service session, regen in flight, shutting down, unproven flip)
  always hold.

### Models

- **Claude Opus 5.0** added to the GitHub Copilot catalog (full reasoning ladder,
  both context tiers: default 200K / long-context 936K).

### Hardening

- Adversarial pass on the regen machinery: distiller sessions are cancelled on
  every teardown path (no idle-orphan leak), untrusted distiller inputs are
  nonce-fenced against prompt-injection breakout, the spawn re-seeds on a
  crash-before-send retry, and collect tolerates a distiller that narrates after
  emitting the package.

## 0.5.20 — 2026-07-22

### SDK / Orchestration (new sessions use `1.0.66`)

- **Parents wake when children go quiet.** A spawned child that finished its
  task by simply answering (idle, no `complete_session`) was invisible: the
  `wait_for_agents` fallback poll had no mapping for `idle`, so a waiting
  parent polled a finished child forever, and the child's completion notify
  could be suppressed by its wake contract. Now: waits resolve when every
  waited child is *settled* (terminal, idle, or blocked on input) with a
  followup describing quiet/blocked children; spawns carry an `expectsReport`
  ledger and a first report delivers the child digest immediately once all
  agents settle; a child's first completion always notifies its parent
  regardless of contract.
- **`wait_for_agents` publishes `waiting` (with a reason) instead of
  `running`**, so the portal shows "waiting for N agent(s)" rather than an
  indefinite "Working…" spinner while parked on an agent wait.
- Frozen `1.0.65` handler hardcodes its own version (freeze convention;
  guards in-flight upgrade + replay behavior), with a lineage test pinning
  the rule for future freezes.

### Portal

- **Redelivered messages collapse to one bubble** marked with an amber `✓✓↻`
  and stamped with the latest delivery time. `clientMessageIds` are
  authoritative for equivalence: a duroxide activity retry re-records the
  same queue message and collapses regardless of retry latency, while a
  deliberate identical re-send stays two bubbles.
- **Day-aware chat timestamps** — same-day messages show time only; older
  messages carry their date (and year when it differs).
- **Deleted sessions are evicted on terminal 404** instead of being polled
  forever: panes unbind, the active-session latch clears, and the console
  404 stream stops. Local deletes evict proactively.

### Tests

- Temp-dir cleanup in the kill/fault-injection suites retries removal while
  a killed worker finishes flushing files (ENOTEMPTY race).

## 0.5.19 — 2026-07-22

### SDK

- **Vision gate now runs on the session's own Copilot client.** The image-attachment
  vision check (`getModelVisionInfo`) used to consult the worker-default-token
  CopilotClient; deployments whose sessions run on per-user/system GitHub Copilot
  keys (where the default `GITHUB_TOKEN` may be an unset sentinel) reported "no
  vision" even though the turn's own token could see images. The gate now resolves
  the model catalog on the same client/token that serves the session's turns, with
  per-token catalog caches so one identity's entitlements never bleed onto
  another's sessions.

### Maintainer Workflow

- **Deploys never reset data.** The DB reset step was removed from
  `scripts/deploy-aks.sh` (it previously wiped the database by default). Resets now
  live only in the new `scripts/reset-db-aks.sh`, which must be invoked explicitly
  with `--i-understand-this-deletes-all-data`. Deploy/reset skills, deployer
  agents, and the builder-agent templates document the rule: NO RESETS unless the
  user explicitly asks for a wipe.

## 0.5.18 — 2026-07-21

### Model-visible image attachments across every surface

Operators can now show images to the model: paste (Ctrl/Cmd+V), drag-drop,
or pick images in the portal composer — desktop and mobile — attach from the
TUI with Ctrl+V (OS clipboard) or Ctrl+A (file path), or send attachment refs
through the Web API, SDK, and MCP server. Images persist as session binary
artifacts (upload-first, reference-after); vision-capable models receive them
as true multimodal blob attachments with per-model capability gating. New
sessions use orchestration `1.0.65`.

### SDK

- `sendMessage`/`send` accept `attachments: [{filename}]` refs, validated at
  the API edge against the session's artifact store (png/jpeg/gif/webp, 4 MB
  per image, 4 images / 8 MB per message) and carried on the durable queue as
  resolved refs — bytes never enter orchestration history.
- Orchestration `1.0.65` threads attachment refs through drain, merge, and
  continue-as-new (`1.0.64` frozen); the runTurn activity fetches bytes from
  the artifact store, gates on the live model catalog's vision capability
  (`SessionManager.getModelVisionInfo`), and forwards blob attachments to the
  Copilot session. Drops are explicit: prompt omission notes plus
  `runtime.attachment_dropped` events.
- Attachment refs ride the `user.message` event for transcript rendering.

### Portal

- Composer image intake: clipboard paste, drag-drop (with drop highlight),
  and a paperclip picker (`accept=image/*` offers camera/photo library on
  phones); staged images render as thumbnail chips with size and remove.
- Transcript user messages render authenticated thumbnail strips; the Files
  pane previews raster image artifacts inline.
- Stale-status guard now trusts the server's monotonic `statusVersion`,
  fixing sessions wedged on "Working.." after turn completion.
- Artifact/attachment validation errors return actionable 4xx codes
  (`ARTIFACT_CONTENT_TYPE_MISMATCH`, `ARTIFACT_TOO_LARGE`,
  `INVALID_ATTACHMENT`) instead of generic 500s.
- Ingress body limit raised to 8 MB for image uploads (deploy manifest).

### TUI

- Ctrl+V pastes an image from the OS clipboard (pngpaste/osascript on macOS,
  wl-paste/xclip on Linux, PowerShell on Windows) and stages it on the next
  message; Ctrl+A path uploads auto-stage raster images the same way.

### MCP

- `send_message` and `send_and_wait` accept `attachments` (web mode);
  `get_capabilities` reports `prompt.imageAttachments`.

### Worker

- Turn timeout is deployment-configurable.

### Docs

- `docs/proposals/image-attachments-in-chat.md` rewritten to match the
  shipped architecture; new draft proposal
  `docs/proposals/durable-signals-and-webhooks.md` (`wait_for_signal`).

## 0.5.17 — 2026-07-20

### Reliable finite delegation and cleaner shared UI rendering

This release fixes finite child-result wake-ups, keeps child contracts intact
through durable session creation, and improves Markdown/chat layout in the
shared portal and terminal UI. New sessions use orchestration `1.0.64`.

### SDK

- **Finite delegated work wakes on substantive results.** The framework base
  prompt, sub-agent skill, and `spawn_agent` schema now require
  `wakeOn: "material_change"` when a parent needs a finite child's result. An
  ordinary final reply leaves the child alive and idle; after validating its
  outputs, the parent closes it explicitly with `complete_agent`.
- **Child contracts survive durable creation.** `childContract` now propagates
  through child creation, client session configuration, and the durable
  orchestration input, keeping child-side and parent-side wake policy aligned.
- `wakeOn: "completion"` is documented as an actual terminal lifecycle policy
  for explicit completion, cancellation, failure, or blocked verdicts rather
  than a synonym for a child's final assistant reply.

### Portal / TUI

- Chat cards can use the full pane width instead of retaining an unnecessary
  narrow maximum width in the portal.
- Markdown tables accept GFM short-form delimiter rows such as `|-|-|`, with
  regression coverage for compact and aligned table forms.

### Docs / Templates

- Agent contracts, SDK guidance, builder documentation, and CLI/SDK builder
  skills now teach the finite-result versus terminal-lifecycle distinction.
- The framework base agent advances from `1.7.0` to `1.8.0`; the tuning log
  records the model-independent contract correction and validation evidence.

### Tests

- Added regressions for the exact Waldemort finite-child completion payload at
  classifier and parent batching boundaries, including proof that
  `material_change` wakes the parent without a suppression event.
- Added durable-input coverage proving `childContract` reaches the child
  orchestration, plus static prompt/tool contract assertions.

## 0.5.16 — 2026-07-18

### Durable message deduplication and retry isolation

This release hardens durable message delivery, parent/child coordination, and
model configuration while preserving replay compatibility through frozen
orchestration versions `1.0.61` and `1.0.62`; new sessions use `1.0.63`.

### SDK

- **Client message ids are deduplicated durably.** Orchestrations retain a
  bounded 20-id LRU so repeated delivery of the same `clientMessageId` cannot
  enqueue duplicate user turns, including across replay and worker handoff.
- **Attempted outbox envelopes are immutable.** Retrying an earlier failed
  prompt cannot merge its acknowledgement ids into a newer queued prompt;
  retries and fresh sends resolve independently.
- **Model configuration metadata is complete.** Reasoning effort and context
  tier flow through session metadata, management views, child creation, and
  starter model-provider configuration.
- **Reactive parent/child prompts are more explicit.** Parent sessions receive
  hardened guidance for child completion, waiting, and follow-up work without
  leaking stale turn content.

### Portal / TUI

- Queued-message reconciliation now isolates each attempted outbox envelope,
  so acknowledgements clear only the matching local prompt after retries.
- Session selectors expose the expanded model metadata consistently across the
  shared terminal and portal UI core.

### Docs / Templates

- Agent contracts, builder guidance, CLI/SDK builder skills, and the maintained
  TUI skill document the new message-id, model-metadata, and parent/child
  behavior.
- Added an anonymized duplicate-client-message retry bug report capturing the
  failure mode and regression contract.

### Tests

- Added regressions for duplicate ids, immutable retry envelopes, session
  refresh reconciliation, starter model configuration, system cron/restart
  behavior, context tiers, snapshot lineage, and wait-content isolation.
- Full-load helpers now wait on status-change events instead of timing sleeps;
  the unsupported mixed PRE/WAIT/POST single-turn scenario is represented as a
  supported two-turn sequence without reducing concurrency or weakening
  assertions.

## 0.5.15 — 2026-07-16

### Session groups become private per-user organization; reliable deep links

Session groups stop being a shared property of a session and become each
user's **private organization** of the sessions they can see — sharing a
session never reveals the owner's grouping, and recipients organize shared
sessions into their own groups. Design:
`docs/proposals/private-session-groups-and-deep-links.md`.

> **Note for API consumers — wire-contract change.** Session DTOs
> (`listSessions`, `getSession`, paged management listings, `getSessionAccess`)
> now emit **`viewerGroupId`** — the caller's own placement of the session's
> tree root — and the former `groupId` field is **gone**. Clients that read
> `groupId` from session views must switch. Requires **migration 0034**
> (`user_session_group_placements`), which backfills legacy root assignments
> as owner placements; `sessions.group_id` is no longer read or written.

### SDK

- **Migration 0034 — `user_session_group_placements`.** Group membership is a
  `(viewer, tree-root) → group` placement owned by the viewer, with a composite
  FK into `session_group_owners` that makes cross-user placement structurally
  impossible. Legacy grouped roots backfill as their owner's placements;
  ownerless legacy groups adopt an owner only when all live member roots agree,
  otherwise they are quarantined to the unscoped audit listing.
- **New operation `placeSessionsInGroup`**
  (`POST /management/session-groups/place`): place session trees into one of
  the caller's groups (`groupId` null = ungroup). Requires only **read** access
  to each session and changes no shared session data. Returns one row per
  resolved tree root: `{ rootSessionId, placed, reason }` with `reason`
  `not_found` (unknown and unreadable are deliberately identical) or `system`.
  A missing or foreign target group fails with a single `403`
  ("Session group not found or not owned by you.").
- **Deprecations:** `moveSessionsToGroup` and `assignSessionsToGroup` are now
  deprecated aliases of `placeSessionsInGroup` (same behavior and result
  shape); `cancelSessionGroup` and `completeSessionGroup` are deprecated.
- **`listSessionGroups` is viewer-scoped for every caller — admins included:**
  only the caller's own groups are returned, with counts computed from the
  caller's own readable placements. `deleteSessionGroup` clears the owner's
  placements and never touches sessions, so non-empty groups delete cleanly.
- `createSession`'s `groupId` is an initial placement into one of the caller's
  groups (`403` otherwise); groups are owned by their authenticated creator and
  ownership is never inferred from member sessions.

### Portal / TUI

- **"Shared with me"** bucket in the session owner filter — sessions other
  users have shared with you.
- The move-to-group picker offers all of *your* groups for any readable
  non-system selection; mixed-owner selections are allowed, and per-root
  placement skips (`system`, `not found`) are summarized in the status bar.
- **Share / Copy-link split:** a dedicated **Copy link** toolbar button, and
  the former "Modify" modal is now **Share & settings** (rename, copy link,
  visibility, per-person grants). Copying a link to a private session with no
  grants warns "Only people with access can open this link." — a link is a
  locator, not a grant.
- **Reliable `?session=` deep links.** A deep link latches selection until it
  resolves — no more silent fallback to another session. Unknown and
  inaccessible ids show the same explicit "not found or has not been shared
  with you" error (no existence oracle); network failures show a retryable
  error; a linked session outside your current filters is shown anyway with a
  notice; the link survives redirect-based sign-in.

### MCP

- `manage_session_group` gains the **`place`** action (per-root results;
  `assign`/`move` are deprecated aliases, `cancel`/`complete` deprecated;
  `delete` clears only your grouping).
- `list_sessions` projects the caller's placement as `viewer_group_id`
  (`list_session_groups`' `include_sessions` membership derives from it);
  `get_capabilities` reports `viewerScopedGroups: true`.

### Tests

- New coverage for the 0034 placement migration and backfill, placement
  authorization (read-suffices, foreign-group 403, system/not-found rows),
  viewer-scoped group catalogs, the "Shared with me" filter, deep-link intent
  latching and error states, and a group-leak regression over session events.

### Fixes

- **`pilotswarm-horizon-store`: AGE graph bootstrap works on upgraded Azure
  HorizonDB (AGE 1.7.x).** Newer AGE builds resolve the `graphid_ops` index
  opclass through the caller's `search_path` inside `create_graph()`, so the
  `0003_age_bootstrap` migration now pins
  `SET LOCAL search_path = ag_catalog, "$user", public` for its transaction.
  Without this, graph-store initialization fails with
  `operator class "graphid_ops" does not exist for access method "btree"`.

## 0.5.14 — 2026-07-15

### Security model — per-user ownership, visibility, and sharing

A multi-user access model for deployments where more than one person shares a
fleet. Design: `docs/proposals/user-admin-security-model.md`. Dark-launch by
default (`AUTHZ_ENFORCE_OWNERSHIP=false`) — classification and audit run, but
nothing is blocked until an operator flips enforcement on.

- **Ownership is now an enforcement boundary, not just a label.** Sessions have
  a tree-root `visibility` (`private` | `shared_read` | `shared_write`) plus
  targeted per-user `session_shares` (read/write). Access resolves at the
  session-tree root, so sharing a session shares its sub-agent tree. Users see
  and act only on sessions they own or that are shared with them; admins retain
  fleet-wide visibility, with break-glass reads of private sessions recorded in
  a new `authz_audit` trail. Migration 0029 adds `sessions.visibility` /
  `sessions.root_session_id`, `session_shares`, `authz_audit`, and
  viewer-scoped list procedures.
- **Every Web API operation carries an access class** (`session:read/write/
  manage/destroy/share`, `fleet:read/admin`, …) enforced at the single runtime
  dispatch chokepoint (`packages/app/web/runtime.js`), with WebSocket subscribe
  gating and artifact-route gating. Unreadable session ids return `404` (no
  existence oracle). `session:share` and `fleet:admin` stay hard-enforced even
  during dark-launch.
- **Messages carry a server-stamped sender identity.** `user.message` events
  and the durable queue payload record who sent each message
  (`provider`/`subject`/`display`/`relation`/`origin`), stamped from the
  validated auth context — never client-supplied. In multi-writer sessions the
  agent sees a `[FROM: name (relation)]` attribution line and a one-shot
  `[SHARED SESSION]` preamble establishing owner priority (the owner's
  standing directives outrank a collaborator's). Single-writer sessions are
  byte-identical to before; forged `[FROM:]`/`[SHARED SESSION]` markers in
  user text are neutralized.
- **`dev` auth provider for local multi-user testing.** Five predefined
  personas authenticate as `Bearer dev:<persona>` with no IdP. Fail-closed:
  never inferred, requires `PORTAL_AUTH_DEV_ALLOW=true`, and refuses to start
  when any `PORTAL_AUTH_ENTRA_*` env is set. Portal sign-in becomes a persona
  picker; `sessionStorage` makes each browser tab a different user.
- **Portal + MCP surfaces.** Portal gains a visibility chip, a read-only
  composer for view-only sessions, and an owner/admin share dialog. MCP
  `get_capabilities` reports `role`/`ownership_enforced`/`default_visibility`;
  new `set_session_visibility` / `grant_session_share` /
  `revoke_session_share` / `list_session_shares` tools (server-enforced).

### SDK / Portal / TUI

- **Processed outbox prompts no longer remain stuck as queued.** Explicit
  `user.message`, system-prompt, and `session.turn_started` CMS writes now join
  the existing post-turn event-write barrier. A fast turn can no longer finish
  before its durable `user.message` acknowledgement, including the
  `clientMessageIds` the shared portal/TUI uses to remove the local queued item.
- **Durable orchestration `1.0.61`.** The published `1.0.60` schedule is frozen
  for replay safety; sender-aware shared-session prompt state and queue inputs
  run only under the new version.
- **Migration execution modes are fail-closed.** Migration definitions must
  choose exactly one non-empty transactional `sql` body or non-transactional
  idempotent `steps` list before any database connection is acquired.

## 0.5.13 — 2026-07-14

### SDK

- **Agent `skills` frontmatter now reaches the Copilot SDK.** Agent files may
  declare list or inline skill names to preload from configured plugin skill
  directories; the declarations remain visible in worker agent metadata.
- **Child result contracts now publish and normalize output references.**
  `complete_agent.result` and `cancel_agent.partial_result` expose concrete
  `factsWritten` / `artifactsWritten` schemas. Exact compatibility aliases,
  including `outputs`, `evidenceFactKeys`, and `artifactPointers`, are accepted;
  missing declarations report `missing_*_reference` instead of claiming the
  underlying fact or artifact does not exist.
- **Child sessions inherit context tier with model and reasoning effort.** Both
  inline and durable activity spawn paths now pass the complete model
  configuration into child SDK creation.
- **Reused session handles cannot return an earlier fire-and-forget response
  from `sendAndWait`.** Direct and Web SDK sessions refresh durable status,
  iteration, and response cursors immediately before enqueueing a waited turn.
- **Non-retryable GitHub credential failures are visible and recoverable.** A
  `401 Bad credentials` turn now persists CMS `error`, writes a durable error
  latest-response for chat and waiting clients, and keeps custom status in the
  error state instead of falling back to idle. After the user repairs the key in
  Admin, their next prompt clears the block and retries the live orchestration.
- **Pending-question answers no longer wait for the 30-minute affinity hold.**
  After the input grace period expired, an answer could win the durable message
  race but remain buffered behind the still-active idle timer. The orchestration
  now cancels the input hold and dispatches the answer immediately. Durable
  orchestration `1.0.59` is frozen for replay; new executions use `1.0.60`.

### App / MCP / Docs

- **The published `pilotswarm` package now has a complete remote-client
  quickstart.** Its package README documents shared Entra login, remote TUI
  attachment, local stdio MCP setup for Claude Code/Desktop, GitHub Copilot
  CLI, VS Code, and Cursor, non-interactive credentials, and the guarded HTTP
  transport. The MCP README keeps the full tool, resource, authentication, and
  security reference.
- **MCP live coverage now protects cached-handle response ordering.** The web
  smoke creates a session with an initial fire-and-forget prompt, waits for it
  to settle, then verifies `send_and_wait` returns only the second response.

## 0.5.12 — 2026-07-12

### SDK — Artifact API v2: a real data plane for agents

- **Consolidated agent artifact surface: 3 tools, strictly more capability.**
  `write_artifact` now takes exactly one byte source — inline `content`,
  `fromFile` (worker-local path, streamed server-side, path-jailed, never
  transits the model), or `fromArtifact` (server-side copy from another
  session with an optional `expectedSha256` precondition). `read_artifact`
  gains `toFile` (stream to worker disk — the binary read path), `metaOnly`
  (provenance stat), bounded inline reads (`maxBytes`/`offset`, `truncated`
  flag) and `encoding: "base64"` for small binaries. `list_artifacts` returns
  full metadata. **BREAKING: `export_artifact` is retired** — every
  write/read/stat result carries the `artifact://` link directly.
- **SHA-256 provenance everywhere.** Every upload (inline, file, copy)
  computes and persists a digest; every result returns `sha256`,
  `contentType`, `source` (`agent`/`file`/`copy`/`user`), `sourceDetail`, and
  `pinned`. Verify-without-transfer is now one `metaOnly` call.
- **Artifact pinning.** `write_artifact({pin: true})` /
  `setArtifactPinned()`; pinned artifacts survive bulk session cleanup so
  deliverables outlive a failed or deleted parent.
- **Both stores upgraded** (`SessionBlobStore`, `FilesystemArtifactStore`):
  `uploadArtifactFromFile` (streamed + hashed), `copyArtifact`,
  `statArtifact`, `setArtifactPinned`; pinned-aware `deleteArtifacts`.
- **Blob store env-flag split-brain fixed.** `createSessionBlobStore` now
  honors `PILOTSWARM_BLOB_USE_MANAGED_IDENTITY` (blob-specific; an explicit
  value wins) with the legacy shared name as fallback, and **throws instead
  of silently falling back to the filesystem store** when
  `AZURE_STORAGE_ACCOUNT_URL` is set with no credential path. The silent
  fallback previously left a portal serving "artifact not found" for every
  blob-backed worker write.
- **Base prompts teach filesystem isolation.** The framework default agent,
  sub-agent spawn prompt, and top-level session prompt now state that pods
  never share a filesystem and that binaries hand off via
  `write_artifact({fromFile})` → `read_artifact({toFile})`. The framework
  default agent also ships `list_artifacts` (it had silently dropped off the
  tool allowlist) and drops `export_artifact`.

### Portal / MCP / TUI

- MCP: new `copy_artifact` (with `expected_sha256`) and `pin_artifact`
  tools; `get_artifact` gains `include: "base64"` + `max_bytes` and returns a
  loud not-found instead of `meta: null` with a fabricated download URL.
- Portal transport: `statArtifact`-backed metadata, `copyArtifact`,
  `setArtifactPinned`, `readArtifactBase64`; TUI file uploads stream via the
  store's file path and return `sha256`.

### Docs / Templates / Sample

- Canonical docs, builder templates, and the DevOps sample updated to the
  new artifact flow (no more write→export two-step); Web API reference
  documents the new RPCs; design rationale in
  `docs/proposals/artifact-api-v2.md`.

### Tests

- `artifact-api-v2.test.mjs` (17 cases: source exclusivity, jail, SHA
  preconditions, truncation/ranging, pinning, local-overwrite-on-toFile,
  prompt contract) and `blob-store-mi-flag.test.mjs` (7 cases, red on the
  old code). Full `run-tests.sh --all-providers` matrix green on both
  storage providers (postgres 1058 tests / HorizonDB overlay 1071 tests);
  live smoke on AKS verified byte-exact binary handoff top-level↔top-level
  and parent↔child.

## 0.5.11 — 2026-07-12

### SDK

- **Zombie turns now self-settle.** When the Copilot CLI subprocess died
  mid-turn (e.g. V8 heap OOM), `session.idle` never arrived and
  `ManagedSession.runTurn` awaited forever — the durable `runTurn` activity
  stayed in-flight permanently and the session wedged while its message queue
  backed up. Two worker-side guards now settle the turn (no orchestration
  change; an explicit `0` disables either):
  - **Inactivity watchdog** (`turnInactivityTimeoutMs`, default 5 minutes): a
    live turn emits a steady event stream, so total silence means the
    subprocess is dead or wedged. Settles as a retryable transport-loss error
    whose message matches the connection-closed classifier, riding the
    existing recovery path — release affinity, retry on a fresh subprocess,
    bounded lossy-handoff fallback.
  - **Wall-clock turn cap** (`turnTimeoutMs`, default 10 minutes): the
    pre-existing timeout race was dead code — nothing ever set it. It is now
    on by default as the blunt backstop.
  - Guard timers are cleared when the turn settles and their rejections are
    pre-handled; both guards also cover the text-tool-call correction loop's
    idle waits.
- **A stale cron timer fire after `cron(action="cancel")` no longer kills the
  session.** Cancel clears the schedule, but the already-armed durable timer
  for the next tick cannot be retracted. When it fired, `processTimer`'s
  `cron` branch dereferenced the missing schedule and threw a `TypeError`
  that surfaced as a non-retryable `OrchestrationFailed` — permanently
  failing the session and orphaning its sub-agents. The stale fire is now
  ignored (traced, no `session.cron_fired`), matching the guard the `cron_at`
  branch already had.

### Tests

- `turn-inactivity-watchdog.test.js` — the incident shape (subprocess acks
  `send()` then goes silent forever) must settle as a transport-loss error
  the orchestration's connection-closed classifier accepts; steady event flow
  past the threshold must never trip the watchdog; defaults-on behavior;
  `0`-disables contract; no armed timers after a clean turn.
- `orchestration-stale-cron-timer.test.mjs` — a stale cron fire after cancel
  is a no-op (no throw, no `session.cron_fired`); an active cron fire still
  records `session.cron_fired` first.

## 0.5.10 — 2026-07-12

### SDK

- **`splashMobile` is now carried end-to-end through session creation.** The
  creatable-agent normalizer (`normalizeCreatableAgent`) forwarded `splash` but
  dropped `splashMobile`, so agent sessions persisted only the desktop banner and
  the mobile portal had no narrow-viewport variant to swap in — it fell back to
  the wide desktop art on phones. The field now flows through the normalizer (the
  single source feeding both the worker path and the portal's baked-plugin-dir
  catalog), system-agent session creation, and the inspect-tools session readout.
- **Migration 0028 — the paged session list carries the owner.**
  `cms_list_sessions_page` returned `SETOF sessions` (the raw table, which has no
  owner columns), so the portal's always-paginated session list delivered
  `owner: null` for every row and the UI rendered `?` owner initials — even though
  ownership was always persisted correctly. It's recreated (DROP + CREATE, the
  return shape changes) with the same `session_owners`/`users` LEFT JOIN that
  `cms_list_sessions` already performs; column order mirrors that function so
  `rowToSessionRow` handles both paths identically. No render-side change.

### Agents

- **Management-agent desktop splashes redesigned** (`pilotswarm`, `sweeper`,
  `agent-tuner`, `resourcemgr`, `facts-manager`) into solid ANSI-Shadow block
  logos with per-row color bands, a boxed role, a color-coded capability strip,
  and a flavor line. `splashMobile` variants unchanged.

### Tests

- Migration-shape unit test (`test:unit`) locking the paged-list `RETURNS TABLE`
  column set to the canonical `cms_list_sessions` shape — the invariant that
  would have caught the `?` owner bug — plus a DB-backed test (`test:local:cms`)
  asserting the keyset-paged list returns the persisted owner and agrees with the
  full list.

## 0.5.9 — 2026-07-10

### SDK

- **A sub-agent spawned by a system session now inherits the SYSTEM *user* as
  its owner instead of being marked `is_system`.** 0.5.7/0.5.8 fixed the Copilot
  "key not configured" failure by propagating `isSystem` to the child, but that
  made every spawned child undeletable and unmanageable ("Cannot delete system
  session") and pinned it into the system tree. Both spawn paths
  (`controlBridge.spawnAgent` and the `spawnChildSession` activity) now resolve
  the lineage's *effective owner* through a single shared
  `resolveEffectiveSpawnOwner` walk: the nearest owned ancestor's user wins, and
  a system ancestor maps to the first-class SYSTEM user principal. The child is a
  normal, deletable session that resolves the admin-stored System key through the
  ordinary per-owner credential path — with no `is_system` flag. Definition-driven
  system agents still get their protected `is_system` rows.

### Portal

- **One "System" bucket in the session owner filter.** System-agent children are
  now owned by the SYSTEM user (above), which previously minted a second,
  duplicate "System" owner entry beside the static one. The single System filter
  now covers both `is_system` agents and System-owned children; the duplicate
  bucket is gone.
- **The default view reliably shows your own sessions.** The portal's
  "no persisted filter" fallback was a mount-time snapshot of the owner filter
  (`{all:true}` before the principal resolved), which could drift a signed-in
  user's saved filter to All — or briefly hide their own sessions. The fallback
  is now derived from the resolved principal (Me + System), recomputed each
  profile-settings poll.
- **The owner-filter list stays live while open.** Its entries were snapshotted
  at open time; the periodic catalog refresh mutated owners underneath it, so a
  newly-arrived owner never appeared without reopening. The open modal now
  rebuilds its entries in place (preserving the highlighted row) on each refresh.
- **Light row dividers in the full-screen portal session list** — hairlines
  between top-level rows in the desktop portal only (not the mobile portal, and
  not the TUI).

## 0.5.8 — 2026-07-10

### SDK

- **Sub-agents of a system session are marked system in the spawn path the LLM
  actually uses.** 0.5.7 restored the parent→child `isSystem` propagation in
  `handleSubAgentAction`, but the `spawn_agent` tool routes through
  `controlBridge.spawnAgent` (session-proxy) — a separate, near-duplicate spawn
  path that never set the child's `isSystem` at all (it computed `agentIsSystem`
  from the agent definition and used it only for the title). So sub-agents of a
  working system session were still created non-system and kept failing GitHub
  Copilot turns with "key not configured". The real path now reads the parent's
  authoritative CMS row (not any in-memory flag, which a worker restart drops)
  and sets the child's `is_system` **before** its bootstrap turn is sent, so the
  child's first turn resolves the System key from its own row. The
  orchestration input also adopts `cmsRow.isSystem` in
  `_ensureOrchestrationAndSend`, so a resumed system session's flag survives
  worker restarts. Guarded by a restored end-to-end integration test that
  exercises the real path (it failed against the 0.5.7 build).

## 0.5.7 — 2026-07-10

### SDK

- **A child spawned by a system session is again a system session.** System
  sessions are ownerless, so a spawned child inherits no owner — its only route
  to a GitHub Copilot credential is the ownerless SYSTEM identity, i.e. the
  admin-stored System key (`_resolveSessionGitHubToken` falls back to
  `SYSTEM_USER_PRINCIPAL` only when the row is `isSystem` **and** has no owner).
  The modular orchestration set a child's `isSystem` only from the spawned
  agent definition's own `system` flag and dropped the parent→child propagation
  the pre-modular orchestration had, so children of a working system session
  came out ownerless **and** non-system and then failed every GitHub Copilot
  turn with "GitHub Copilot key not configured" — even though the parent ran
  fine on the System key. `handleSubAgentAction` now propagates the parent's
  `isSystem` to the child.

## 0.5.6 — 2026-07-10

### SDK / API / MCP

- **Context-window tier is now part of the Switch Model path, end to end.** The
  durable `set_model` command handler applies `contextTier` to the session
  config like reasoning effort — omitted preserves the current tier, present
  rebinds the model on the next turn (via the existing `requiresModelRebind`).
  `management-client.setSessionModel` (and the web-management client) validate
  the tier against the target model's `supportedContextTiers` and forward it,
  and the MCP `switch_model` tool gains a `context_tier` argument (Web API
  mode). The `POST /management/sessions/:id/model` body accepts `contextTier`.

### Portal / TUI

- **Switch Model offers the context-window step.** Previously the picker chain
  was model → effort → apply; for tier-capable models it is now model → effort
  → context window → apply (tier-less models still apply directly), preselecting
  the smaller window. Works in both the portal and the TUI.
- **Switch Model is reachable in the TUI.** It had no keybinding (only the
  portal button); it is now bound to `Shift+M` (sibling of `Shift+N` =
  new+model) and listed in the keybinding help.

## 0.5.5 — 2026-07-10

### Portal / TUI

- **Answers to a pending question are delivered immediately instead of being
  queued.** A question renders from the live `session.input_required_started`
  event well before the slower `customStatus` detail-sync populates
  `session.pendingQuestion`. An answer typed inside that window failed the
  `pendingQuestion` gate and fell through to the outbox queue — where, being a
  queued message rather than an orchestration answer, it sat unconsumed until
  the next send flushed it. The controller now sets `pendingQuestion` + status
  synchronously from the event (which already carries the question, choices, and
  freeform flag) so the answer takes the direct `sendAnswer` path, and guards
  that freshly-shown question against a stale same-age detail-sync that raced
  the event. Affects both the portal and the TUI.

## 0.5.4 — 2026-07-10

### SDK

- **Context-window tier selector.** Sessions can now choose a Copilot
  context-window tier via a new `contextTier` field (`"default"` |
  `"long_context"`) on the creation APIs, threaded from `model_providers.json`
  (`supportedContextTiers` / `defaultContextTier`) through `createSession`, the
  durable orchestration input, and the worker's `CopilotSession`. Tiers are
  declared per-model and **always default to the smaller ("default") window**;
  models that declare no tiers are unaffected. This closes the gap where the
  same model reported wildly different context limits depending only on the CLI
  version.
- **Upgraded to the 1.0.70 Copilot CLI and 1.0.6 Copilot SDK** (from 1.0.50 /
  1.0.0-beta.4). The newer CLI introduces the context-window tiers above and no
  longer exposes the built-in `report_intent` / `write_bash` tools.
- **Reasoning effort now survives session creation.** The durable orchestration
  input (`serializableConfig`) had been dropping `reasoningEffort`, so a fresh
  session ran at the model's default effort even though the CMS and UI showed
  the requested level (only a later *Switch Model* would take effect). The
  serialized config now carries both `reasoningEffort` and `contextTier`.
- **Model catalog refresh.** Added GPT-5.6 (`sol` / `luna` / `terra`) alongside
  Claude Opus 4.8, and retired Claude 4.6/4.7 and GPT-5.5 from the GitHub
  Copilot provider.
- **More descriptive session titles.** The title-generation prompt now asks for
  a task/topic-naming 4–8 word title (ignoring status chatter and filler)
  instead of a terse 3–5 word fragment, with defensive quote/punctuation
  stripping on the result.
- **Stop persisting `assistant.tool_call_delta` to the CMS.** The assembled
  tool call is already recorded as `tool.execution_start`; persisting the
  streaming deltas flooded the capped history buffer and evicted the milestone
  events the sequence diagram plots (leaving it blank). The delta is now
  ephemeral, like the other streaming deltas.

### Portal / TUI

- **Context-window picker.** The new-session flow gains a dedicated
  context-window step after the reasoning-effort picker, offered only for
  models that declare tiers, preselecting the smaller window. Wired into both
  the portal and the TUI.

## 0.5.3 — 2026-07-09

### SDK

- **User-stopped turns record their prompt's `clientMessageIds`.** When a turn
  is stopped mid-flight, the durable `session.turn_stopped` event now carries
  the interrupted prompt's `clientMessageIds` — on both stop paths (the
  abort-race that cancels an in-flight turn and the self-unwind where the turn
  returns "stopped"). This lets clients correlate the stop back to the exact
  prompt. Purely additive to the event payload — the durable-operation surface
  is unchanged, so no orchestration version bump.

### Portal / TUI

- **Denser session list.** The session list is now single-line rows with a
  right-aligned context-% column (green / amber ≥70 / red ≥85, `⇊` while
  compacting), owner chips that surface only in a genuine multi-user context,
  group rails, coarse relative-time buckets (`<1min · Nmin · NhMMm · NdHHh ·
  Nw`), a compact `⏱` glyph for scheduled sessions, and an id·age·model·ctx
  detail line that expands under the selected row. Untitled sessions pull
  id·age·model onto the main line instead of rendering a bare `(guid)`.
- **User-stopped prompts are marked.** A prompt whose turn you stopped now
  shows an amber ⊘ ("no-parking") marker instead of the green `✓✓` sent check
  — it was delivered, but you interrupted the turn, so it reads as stopped
  rather than fully processed. Works in both the portal and the TUI.
- **Crisp chat edge fades.** The transcript's top/bottom fades track real
  overflow (no fade when nothing is clipped), and the wasted left gutter in the
  chat/sequence panes is reclaimed.
- **TUI fixes.** Esc on an empty prompt exits to navigation instead of being
  swallowed; the live-activity strip and queued-prompt overlay are pinned to
  the chat foot (matching the portal); and queued prompts render again (the
  ChatPane selector had been dropping the outbox).

## 0.5.2 — 2026-07-08

### SDK

- **First-class System user for GitHub Copilot keys.** Ownerless system
  sessions (`owner: null`) previously could not use GitHub Copilot models on
  deployments without a worker-level `GITHUB_TOKEN` — per-user keys resolve
  only through the session owner. A new `SYSTEM_USER_PRINCIPAL`
  (`system`/`system`) lets an admin store a Copilot key on the system user;
  ownerless `isSystem` sessions resolve it through the same per-user path
  (fresh read per turn, warm-client recycling on change), and an owner's key
  always wins for owned sessions. New management APIs
  `setSystemGitHubCopilotKey` / `getSystemGitHubCopilotKeyStatus` (admin,
  key never returned; the acting admin is recorded for audit).

### Portal / TUI

- **Live-activity strip replaces the Working card.** The multi-line bordered
  card is now a single dim status line pinned in the bottom-sticky strip
  (portal) / below the transcript (TUI), so it stays put while chat scrolls
  and drops the instant the turn ends. It shows a high-level phase — including
  first-class fact-store, graph-store, and skill phases (`reading facts…`,
  `writing to the graph…`, `loading skills…`) — never raw event payloads.
  The turn timer is scoped to the current turn (no idle-gap flash on a new
  turn).
- **Admin Console "Store as System key"** — an admin-only checkbox retargets
  the key editor to the system user, with provenance in the status line.
- **Mobile pane-header fixes** — title-right meta keeps its `·` separators
  when compacted (no more `runninggpt-5.4ctx…`), descenders in the header
  meta are no longer clipped, and the chat transcript fades its top/bottom
  edges instead of shearing partial rows.

### Maintainer Workflow

- **Default plugin MCP config trimmed.** The bundled plugin dir ships zero MCP
  servers by default (context7 removed); deployments add their own via
  `PLUGIN_DIRS`.

## 0.5.1 — 2026-07-08

### SDK

- **Snapshot store-wins reconcile (orchestration 1.0.59).** The turn preamble
  now treats one snapshot-store probe as the only reconcile oracle and retires
  the `expectedVersion` fence: a store that advanced under a foreign turnKey is
  adopted (hydrated), never fenced, and `expectedVersion` no longer rides in
  the 1.0.59 `runTurn` input. New observability events:
  `session.snapshot_lineage_jump` (forward/backward lineage divergence
  witnessed by the orchestration's version mirror), `session.snapshot_regressed`
  (store below the worker's local marker), and a richer
  `session.snapshot_unpublished` carrying the winning store coordinates for
  superseded commits. User-stopped turns skip the snapshot commit entirely.
  The previous latest is frozen as `orchestration_1_0_58/`. Design doc:
  `docs/proposals/snapshot-store-wins.md`.
- **`wait_for_agents` deadlock fix.** An explicit `completed` child update is
  no longer downgraded by a concurrent `waiting` status probe — that probe
  usually observes the auto-resumed remainder of a wait timer the parent's own
  message interrupted. Previously a parent could wait forever on a child that
  had already delivered its final answer; resolution depended on the child
  volunteering a second answer at an idle moment. Deliberate continuation
  waits still arrive as updateType `wait` and keep their semantics.
- **Faster failure surfacing.** `PilotSwarmClient` turn waits throw
  immediately on terminal auth-failure statuses (`authFailure: true`) instead
  of burning the caller's full timeout in silence.

### Portal + TUI

- Live-activity "Working" card follows the session's running state instead of
  disappearing when the first assistant message lands (streamed and
  tool-interleaved replies kept the turn going after text appeared).
- Chat status, session refresh, and pending-outbox UX fixes across the portal
  and native TUI; persistent chat-header session-meta.
- Proposal doc: `docs/proposals/session-transcript-continue-as-new.md`.

### Tests

- Local-suite preflight fails fast with an actionable message when the default
  test model is GitHub Copilot-backed and `GITHUB_TOKEN` is unset, instead of
  every live test timing out opaquely.
- Deterministic harness coverage for store-wins lineage jumps, unpublished
  snapshots, and `wait_for_agents` resolution; ui-core live-activity tests.

## 0.5.0 — 2026-07-06

_Backfilled from the v0.5.0 GitHub Release notes (the entry was missed at
release time)._

### SDK

- **MCP server reaches Web API parity.** New tools — artifacts, capabilities,
  debug, facts-enhanced, graph, groups, observability, system, turn-control —
  plus artifacts/capabilities/graph resources, dispatch/registration unit
  tests, and a live parity harness.
- **Sonnet 5 model config.** `github-copilot:claude-sonnet-5` added to the
  model provider configs (example, ghcp, gitops worker base) and adopted as
  the default GitHub Copilot model.

### npm

- All packages bumped to 0.5.0 (`pilotswarm-sdk`, `pilotswarm-horizon-store`,
  `pilotswarm`) with inter-package specs raised to `^0.5.0`.

### Ops

- Portal Dockerfile, MCP k8s manifest, and `deploy-mcp.sh`; `run.sh`
  stale-path fixes.

## 0.4.1 — 2026-07-04

### SDK

- **CMS migration 0025 — typed session-event reads.** 4-arg overloads of
  `cms_get_session_events` / `cms_get_session_events_before` accept
  `p_event_types TEXT[]` (NULL = unfiltered) plus a composite
  `(session_id, event_type, seq)` index. The 3-arg procs remain for
  mixed-version rollouts; `PgSessionCatalog` falls back to them on
  Postgres 42883 against pre-0025 databases. `eventTypes` threads through
  the management clients, the operations table (`eventTypes` JSON query
  param on both event ops), the HTTP transport, the portal runtime, and
  the node transport.
- **CMS migration 0026 — `sessions.splash_mobile`.** Narrow-viewport splash
  variant: agent frontmatter `splashMobile`, a capability-probed 9-arg
  `cms_create_session` overload, a jsonb update rule for the spawn paths,
  and the fixed-column read procs recreated in lockstep
  (`cms_get_session`, `cms_list_sessions`, `cms_list_group_sessions`).
- **Worker fail-fast CMS boot.** CMS initialization failure at boot no
  longer degrades silently into a catalog-less worker (which never
  registered sweeper/resource-manager tools and made system agents run
  tool-less). Boot retries five times with backoff, then fails the pod.
- Agent frontmatter `splashMobile` (inline and block scalar), threaded
  through spawn paths, session views, and `createSessionForAgent`.
- Mgmt system agents (pilotswarm, sweeper, resourcemgr, facts-manager,
  agent-tuner) ship house-style mobile splashes.

### Portal / UI

- **Chat history pull is transcript-dense.** The pull-to-load-older path
  passes the renderable message types server-side, so noise-dominated
  sessions load pages of chat instead of raw event noise; a short filtered
  page marks the transcript complete. Old servers ignore the param and
  degrade to raw paging.
- **Touch scrolling keeps native momentum.** Programmatic scroll restores
  are suppressed while a gesture or its glide is in flight, so flicks
  accelerate naturally.
- **Explicit touch pulls always load.** A pull-down at the top of the pane
  forces the history load, bypassing the arm handshake and the
  DOM-vs-render-metrics offset gate that could silently swallow pulls on
  narrow viewports (including splash-only sessions).
- **Per-session memory.** Chat scroll offsets are saved and restored per
  session, and re-entering a session catches up the in-memory expanded
  history with a delta fetch instead of replacing it — pulled-in older
  history survives session switches. New chat still snaps to latest.
- Splash-to-chat transitions land on the latest messages.
- Splash art wider than the pane no longer produces horizontal scrollbars
  on narrow screens: it wraps, or the renderer swaps in the `splashMobile`
  variant when one exists (agents, plugin.json `splashMobileFile`, and the
  default PilotSwarm brand all ship compact colorful mobile art).
- Focus-mode overlay is fully opaque on themes with translucent surfaces,
  and session-list rows no longer flex-compress and overlap when the list
  overflows.

### Tests

- New suites: typed event-filter integration, chat-pull gating, splashMobile
  end-to-end, per-session memory. `validateSessionAfterTurn` polls for the
  post-turn CMS state instead of single-sampling (flaky under overlay load),
  and the pg-migrator routine check counts DISTINCT names (one row per
  overload since 0025).

## 0.4.0 — 2026-07-03

### Packaging — the big consolidation (9 directories → 3 packages)

- **New `pilotswarm` npm package** — the application package. One install
  ships every user-facing surface with the same bin names as before:
  `pilotswarm` (TUI; `pilotswarm-cli` alias), `pilotswarm-web` (portal server
  + Web API), `pilotswarm-mcp` (MCP server). Internal layers are subpath
  exports: `pilotswarm/ui-core`, `pilotswarm/ui-react`, `pilotswarm/host`,
  `pilotswarm/web`.
- **`pilotswarm-sdk` is self-contained** — the isomorphic Web API wire client
  (operations table, `ApiClient`, `HttpApiTransport`) now ships inside it as
  the browser-safe subpath `pilotswarm-sdk/api` (typed). A CI guard bundles
  the subpath with esbuild `platform=browser` and fails on any external or
  `node:` import.
- **Retired npm names**: `pilotswarm-cli`, `pilotswarm-web`,
  `pilotswarm-api-client`, `pilotswarm-mcp-server`. The publish workflow now
  releases exactly `pilotswarm-sdk` → `pilotswarm-horizon-store` →
  `pilotswarm`. The MCP prepack bundling hack and workspace-UI sync hacks are
  gone.
- Dockerfiles (worker/portal/starter), k8s + GitOps manifests, and deploy
  scripts rewired for the 3-package workspace; starter image verified
  end-to-end (portal + embedded-worker LLM turn) on the new layout.

### Web API / MCP

- MCP server defaults to Web API mode everywhere user-facing; live test
  suites now run the real bin over `--api-url` against an in-process portal
  (no DB credentials in the MCP process). `list_models`/`switch_model` work
  in web mode; `send_command` returns a clear direct-mode-only error.
- Unknown-model validation errors now surface as `400` with the message
  preserved (previously a generic `500`).

### Portal / TUI

- Session list: the pin column renders only when a session is actually
  pinned — no more phantom indent on every user row.
- TUI renders colorless text (agent message bodies, markdown prose) in the
  theme's foreground instead of the terminal profile's default — light
  themes are readable in dark-profile terminals.
- Themes: removed Workbench Light, Solarized Dark, Paper Trail, Nord,
  Noctis Viola, Night Shift; added three sharp light themes (Daylight,
  Paper Ink, Light High Contrast) with AA contrast on every color slot.
  Persisted ids of removed themes fall back to the default.

### Docs

- Documentation overhauled into five sections (quickstart / user guide /
  architecture / API / developer), ~45 code-verified staleness fixes, new
  `docs/architecture/layering.md`, `docs/api/building-a-custom-ux.md`, and
  `docs/api/clients.md`. Builder-agent templates teach the Web API topology.

## 0.3.3 — 2026-07-01

### SDK / Runtime

- Added mid-flight turn Stop. `PilotSwarmManagementClient.stopSessionTurn(sessionId)`
  aborts the session's in-flight LLM turn without completing, cancelling, or
  deleting the session; the session returns to `idle` and accepts the next
  prompt normally. Outcomes: `stopped`, `stop_forced`, `no_active_turn`,
  `timeout`. Applies to system sessions too.
- New durable-session orchestration `v1.0.56` (`v1.0.55` frozen): `processPrompt`
  races the `runTurn` activity against a turn-scoped stop queue
  (`stopTurn.<turnIndex>`), so a stale stop event can never kill a later turn.
  When the stop wins, duroxide's dropped-future cancellation is the guaranteed
  backstop interrupt and a same-affinity `abortTurn` activity delivers the
  sub-second fast path (requires a stable `workerNodeId` and a free worker
  slot; the worker now warns at startup when `workerNodeId` is unset).
- `ManagedSession` gained active-turn tracking and a stop marker: a user stop
  classifies the unwind as the new `stopped` turn result (never `completed` or
  a retryable `error`), wins over a racing `wait()`/`ask_user` control-tool
  abort, and `forceSettleTurn()` force-unwinds turns whose SDK never fires
  `session.idle` (`stop_forced`, with warm-session invalidation).
- Stopped turns keep recurring sessions alive: cron / wall-clock schedules
  re-arm and interrupted waits resume exactly like a completed turn; the
  parent `CHILD_UPDATE` notification and latest-response write are skipped.
- CMS migration `0024`: `sessions.active_turn_index` is published by the
  pre-turn writeback and cleared on turn end and on any state transition away
  from `running`; `cms_get_session` returns it for stop-queue targeting.
- New durable events: `session.turn_stopped` (with an `interrupt` delivery
  annotation) plus a visible `Turn stopped by user.` system message;
  `session.turn_completed` carries `resultType: "stopped"` on the fast path.
- Worked around a duroxide-node select limitation (filed
  microsoft/duroxide-node#9): a raced activity failure resolves as its raw
  error string instead of throwing, so raced `runTurn` failures are detected
  and re-thrown into the existing retry machinery.

### Portal / TUI

- Stop button in the portal prompt bar: a red `■` appears next to Send while
  the active session is running a turn (pulses while stopping); Send is now an
  icon button (`❯`, `+` when queueing, `⇪` for batch sends).
- Six new UI themes: night-shift, paper-trail, solarized-ops, terminal-green,
  workbench-light, and high-contrast-mono.
- Refined portal session chrome: the chat header shows the session title and
  short id; model, reasoning effort, and context usage now live on the session
  list rows and the Stats tab.

### Tests / Docs

- New stop-turn suites: deterministic unit coverage (stop classification,
  lock-bypass contract, wrong-turn guard, hang escalation, management API) and
  a live integration suite (mid-flight stop with a blocking tool, idempotent
  no-op, stale-stop immunity).
- Orchestration test harnesses updated for the new turn race envelope; UI
  contract tests updated to the refreshed portal chrome.
- Stop-turn design doc moved to `docs/proposals-impl/`; portal user guide
  documents the Stop control.

## 0.3.2 — 2026-07-01

### SDK / Runtime

- Added model-facing current-runtime-model visibility to `list_available_models`.
  The tool now reports the session's configured provider, model, qualified model
  id, and reasoning effort for the current turn before listing the available
  model catalog.
- Hardened mid-session model switching. Model changes continue to flow through
  the durable `set_model` command path, write through to CMS, and rebind warm
  SDK sessions at the next turn boundary.
- Added sticky session title support through `update_session_summary(title=...)`,
  so agents and clients can intentionally rename sessions without later automatic
  summarization overwriting the title.
- Tightened Sweeper cleanup semantics: sessions are cleanup-eligible only when
  their own orchestration is terminal (`Completed`, `Failed`, `Terminated`, or
  `NotFound`). Idle, zombie, orphaned, or otherwise live child sessions are no
  longer swept.
- Added runtime protection for malformed assistant text that looks like a tool
  call. Literal `<invoke ...>` / `<parameter>` markup is now treated as a tool
  protocol error instead of being silently accepted as normal assistant content.

### Portal / TUI

- Updated the shared session UI and portal runtime around model-aware session
  state, sticky titles, and session metadata so the browser and terminal surfaces
  stay aligned with the SDK runtime behavior.
- Extended portal/browser transport contracts for session model and title state.

### Observability / Agent Tuning

- Expanded agent-tuner inspection guidance and management surfaces for
  investigating model switches, title updates, turn metrics, and model-specific
  token attribution.

### Tests / Docs

- Added focused coverage for summary/title updates, inline control-tool model
  metadata, terminal-only Sweeper cleanup, model-selection behavior, portal
  browser contracts, and restart/session metric paths.
- Updated system reference, portal user guide, model-switch proposal notes,
  agent-tuning log, TUI maintenance guidance, and contributor instructions.

## 0.3.1 — 2026-06-28

### SDK / Runtime

- Hardened the Sweeper Agent's `cleanup_session` tool so every requested target
  is independently re-verified before deletion. The tool now refuses system
  sessions, live root sessions, and any target that is not terminal, idle, or
  orphaned, preventing stale child clusters from being collapsed into unsafe
  parent/root cleanup.
- Added `cleanup_session({ sessionIds: [...] })` batch mode. The batch form saves
  Sweeper LLM tool-call turns by accepting many scan-returned session IDs at
  once, while still gating and cleaning each target independently and reporting
  refused IDs.
- Updated `scan_completed_sessions` guidance and Sweeper prompt/skill text to
  make `parentSessionId` context-only: stale children must be cleaned by their
  own `sessionId`, never by inferring the parent/root is stale.

### Tests / Docs

- Added `test/local/sweeper-cleanup-guard.test.js` with deterministic coverage
  for live-root refusal, terminal cleanup, child cleanup, batch mixed outcomes,
  and batch de-duplication.
- Updated the default-agent design doc to describe Sweeper cleanup guardrails and
  batch cleanup semantics.

## 0.3.0 — 2026-06-26

### Crawler Role + Bundled Default-Agent Tier

- Renamed the privileged crawl-queue role from "harvester" to **crawler**. Agents
  declare it with `crawler: true` frontmatter; legacy `harvester: true` is still
  accepted as an alias. The runtime derives the role authoritatively from the
  bound agent every turn (`resolveCrawlerRole` / `isCrawler`), with
  `resolveHarvesterRole` / `isHarvester` retained as deprecated aliases.
- Added an opt-in **bundled default-agent tier**: optional SDK-bundled named
  agents (shipped under `plugins/default-agents/`, e.g. `generic-crawler`) stay
  hidden unless an app opts in through `session-policy.json` with
  `creation.bundledAgents`. Added the `bundledAgents` field to
  `SessionPolicy.creation`; the worker and the CLI transport expand opted-in
  bundled agents into the creatable-agent picker and fail closed on an unknown or
  un-opted `defaultAgent`.
- Added prefix-scoped crawl controls for deliberate recrawl of a key prefix.

### Generic Crawler

- Formalized a 10-stage **consultative lifecycle** (scope the source & mining
  strategy → elicit the questions → understand the domain & propose → design the
  fact/graph schema → tune the schema to intent → pick per-stage models → present
  the plan → pilot → run the full crawl → keep the corpus fresh). (agent v1.2.0)
- The crawler now **advertises each knowledge base it builds**: it writes a
  `proposed_skill` intake under `intake/knowledge-base/<corpus>` that documents
  the graph-query recipe with concrete examples (`facts_search` →
  `graph_search_nodes` via `EVIDENCED_BY` → `graph_neighbourhood` → `read_facts`),
  and the Facts Manager promotes it into `skills/knowledge-base/<corpus>`.

### Facts Manager

- Recognizes knowledge-base advertisement intakes as a corpus's authoritative
  self-description and promotes them immediately (independent of the
  corroboration threshold), preserving the provided name/description/tools and the
  query examples verbatim. (agent v1.8.0)

### SDK / Runtime

- Live session orchestration advances to `1.0.54`, with `1.0.53` frozen for warm
  resume compatibility.
- `openNewSessionFlow` respects `creation.allowGeneric`: when generic sessions are
  disabled it falls back to the model picker / agent picker, threading session
  options through the model and reasoning-effort pickers.
- Fixed Horizon migration version assertions.

### Tests

- Added session-policy guard and behavior suites, a CLI session-creation-metadata
  test, a ui-core new-session-flow test, and a deterministic generic-crawler
  lifecycle prompt guard (now also pinning the knowledge-base advertisement
  section).

### Docs / Proposals

- Added the crawler-authority + default-agent-tier proposal and a proposal for a
  sticky, fixed-format crawler session-summary table.

## 0.2.2 — 2026-06-23

### HorizonDB Enhanced Facts + Graph

- Added the HorizonDB-backed enhanced facts and graph provider package under
  `packages/horizon-store`, including lexical/semantic/hybrid fact search,
  durable in-DB embedding support, Apache AGE graph storage, graph namespace
  registry support, crawl receipts, and graph evidence reconciliation.
- Added the Horizon Harvester worked example with harvester and reader agents,
  graph export tooling, cleanup scripts, and end-to-end wiring for stock
  PostgreSQL runtime storage plus HorizonDB facts/graph providers.
- Added canonical docs and proposal material for enhanced facts, graph search,
  retrieval usage metrics, soft-delete reconciliation, provider cleanup, and
  harvester deployment.

### SDK / Runtime

- Added cycle-aware child watcher notifications for cron and `cron_at` turns.
  Quiet child cycles are treated as heartbeats, while `report_cycle` lets
  material or blocked watcher cycles wake the parent without suspending the
  child turn. The live orchestration advances to `1.0.53`, with `1.0.52` frozen
  for warm resume compatibility.

### Builder Agents

- Added the `pilotswarm-hybrid-datastore` builder skill to explain the hybrid
  store topology: stock PostgreSQL remains the runtime `DATABASE_URL`, while
  HorizonDB is added through `HORIZON_DATABASE_URL` / `HORIZON_GRAPH_DATABASE_URL`
  for enhanced facts/search/graph.
- Updated the SDK builder, knowledge harvester, and Azure deployer templates so
  app builders can scaffold harvester agents and deploy hybrid store configs
  without changing the default stock-PostgreSQL Docker image.

### Packages / Release

- Added `pilotswarm-horizon-store` to the public npm release workflow alongside
  `pilotswarm-sdk`, `pilotswarm-cli`, and `pilotswarm-web`.
- The starter Docker image continues to default to stock PostgreSQL; hybrid
  HorizonDB mode is selected by environment/provider configuration.

### HorizonDB Test Stability

- Narrowed the HorizonDB facts migrator's global DDL advisory lock so only
  database-global migration statements take it, and use transaction-scoped
  acquisition for those sections. Ordinary per-schema facts migrations now keep
  their per-schema lock but no longer serialize every fresh test schema behind a
  suite-wide session-level global lock.
- Added bounded HorizonDB migration lock acquisition with holder diagnostics so
  stale advisory locks fail clearly instead of cascading into unrelated SDK test
  timeouts.
- Preserved HorizonDB test throughput by restoring concurrent provider-level
  test execution and raising the provider client pool default to 16.
- Extended `scripts/cleanup-test-schemas.js` to clean HorizonDB-side
  `ps_test_facts_*` schemas, cancelling test embedder loops before dropping
  those schemas.

### AKS Deployments

- `.env.remote` is a standalone deployment config, not layered with local
  `.env` or `.env.horizondb`. Any value required by the corp AKS worker or
  portal must be present there and propagated into `copilot-runtime-secrets`.
  For no-reset rollouts against the long-lived corp database, keep
  `PILOTSWARM_DUROXIDE_SCHEMA=duroxide` pinned until an explicit
  orchestration-schema migration/reset window; otherwise new workers default to
  `ps_duroxide` and will refuse to start while the legacy `duroxide` schema is
  still present.

## 0.2.0 — 2026-06-19

### Deploy — Azure VPN Gateway P2S Ingress (Entra ID auth)

Adds an optional Azure VPN Gateway Point-to-Site ingress to the node-based
deployment orchestrator. Coexists with the existing AFD edge mode as a
"trusted-bypass" path: off-network employees with valid Entra ID credentials
can reach the portal without being caught by AFD WAF service-tag allow-lists.

**Bicep / infra (Phase 1)**
- New `deploy/services/base-infra/bicep/vpn-gateway.bicep` — VPN Gateway with
  Microsoft Entra ID P2S auth, supporting both the current
  (`c632b3df-…`) and legacy (`41b23e61-…`) Azure VPN Client audience GUIDs.
- `frontDoorId` threading in `global-infra` so the AppGw WAF can distinguish
  AFD vs. VPN traffic at the custom-rules level.
- New `deploy/services/base-infra/bicep/dns-resolver.bicep` — Azure Private DNS
  Resolver inbound endpoint (`10.20.19.4`) on a dedicated subnet
  (`10.20.19.0/28`). The VNet carries the resolver IP via `dhcpOptions.dnsServers`
  so P2S clients inherit it automatically at connect time — zero-touch DNS for
  end users. Cost delta: **+$170/mo**; total VPN+resolver footprint **+$450/mo**.
- `private-dns-portal.bicep` now threads `PORTAL_RESOURCE_NAME` so the private
  DNS A record label matches the AppGw HTTPS listener / AKV cert subject
  (fixes a `NET::ERR_CERT_COMMON_NAME_INVALID` regression on AFD+VPN stamps).

**Orchestrator wiring (Phase 2)**
- `deploy.mjs` env threading for `VPN_GATEWAY_ENABLED`, `VPN_CLIENT_ADDRESS_POOL`,
  `PORTAL_HOSTNAME`, `PORTAL_RESOURCE_NAME`, and `VPN_GATEWAY_ID`.
- AppGw WAF custom-rules file wiring and `tenantId` resolution via env threading
  (no implicit `az account` dependency in the hot path).
- `resolveAppgwWafCustomRulesFile()` now runs on the deploy path; `deploy-bicep.mjs`
  parses and structurally validates `APPGW_WAF_CUSTOM_RULES_FILE` (fail-closed,
  named error) before invoking `az`.
- VPN combo-error hints in `overlay-contracts.mjs` point to the canonical
  `docs/deploying-to-aks.md`.

**Scaffolder UX (Phase 3)**
- `new-env.mjs` VPN UX prompts: `VPN_GATEWAY_ENABLED`, address-pool CIDR,
  `VPN_GATEWAY_AUDIENCE_GUID` (default or legacy), and CA policy guidance.
- Pool-overlap validation on both interactive and non-interactive paths.
- Latent `foundryEnabled` truthy-string bug fixed.

**Docs (Phase 4)**
- `docs/deploying-to-aks.md`: AFD+VPN row in topology matrix; new
  "Optional: VPN Gateway P2S" section covering architecture, preconditions,
  env vars, CA policy, client-profile distribution, the auto-seeded WAF guards
  (rules 90/91/92), and the `APPGW_WAF_CUSTOM_RULES_FILE` operator hook.
- `.github/skills/pilotswarm-new-env-deploy/SKILL.md` and
  `.github/skills/pilotswarm-aks-deploy/SKILL.md` updated with topology tables,
  VPN combo-error matrix, and 45+ min / ~$140/mo cost notes.

**Portal app registration — dual redirect URIs**
- `Setup-PortalAuth.ps1` accepts `-RedirectUri` as `[string[]]`.
- `Resolve-RedirectUriFromEnv` returns both the AFD endpoint AND
  `PORTAL_HOSTNAME` on AFD+VPN stamps, registered idempotently.
- `.github/skills/pilotswarm-portal-app-reg/SKILL.md` documents the dual-URI
  behavior.

**VPN client-profile helper**
- New `deploy/scripts/auth/Get-VpnClientProfile.ps1` — wraps
  `az network vnet-gateway vpn-client generate --authentication-method EAPTLS`,
  downloads the gateway-issued zip, and extracts `azurevpnconfig.xml` under
  `deploy/envs/local/<stamp>/vpn-client/` (gitignored).
- New `.github/skills/pilotswarm-vpn-client-profile/SKILL.md` with usage
  guidance, sensitivity notes, and end-user import instructions.
- `pilotswarm-npm-deployer` agent updated to offer the helper automatically
  after a successful VPN-enabled deploy.
- "Distributing the VPN client profile" sections in docs and the deploy skill
  now point at the helper (corrects stale `vpn-client generate-url` reference
  to `vpn-client generate --authentication-method EAPTLS`).

**VPN access management — proposal doc**
- `docs/proposals/vpn-access-management.md`: forward-looking proposal to fold
  VPN access management into the deployer-owned model (per-stamp custom audience
  app, `Setup-VpnAuth.ps1`, `Set-VpnAccess.ps1`, optional `-MirrorToVpn` flag).
  Proposal only — no code changes.

### Tests

**248 / 248** deploy-scripts tests pass (was 238 before Phase 2/3 guards; +2 new
regression guards for VPN combo-error pointer and AppGw WAF rules wiring). The
live SDK integration suite requires a PostgreSQL + Copilot token environment and
was last run prior to merging PR #53 at 238 / 238 pass. No SDK source changed
in this release.

## 0.1.35 — 2026-05-29

### SDK — Hotfix: declare `@opentelemetry/api` as a dependency

- `packages/sdk/src/session-proxy.ts` hard-imports
  `@opentelemetry/api` (added in v0.1.33 alongside the SigNoz
  observability work) but the package was not declared in
  `packages/sdk/package.json` dependencies. Any consumer that
  installed `pilotswarm-sdk@0.1.33` or `0.1.34` standalone
  (i.e. not inside this monorepo) would crash on first import
  with `ERR_MODULE_NOT_FOUND: Cannot find package
  '@opentelemetry/api'`. Adds `^1.9.0` as a direct dep so
  fresh installs are self-contained.
- No behavior change. No API change. SDK consumers that already
  worked around this by adding `@opentelemetry/api` to their own
  `package.json` can keep that pin or drop it — either resolves
  to the same version.

## 0.1.34 — 2026-05-29

### Portal — Deny-by-default authz

- **Breaking-ish: `PORTAL_AUTHZ_DEFAULT_ROLE` now defaults to `none`
  (deny).** Pre-v0.1.34, a signed-in principal that carried no `roles`
  claim AND matched no email allowlist was silently admitted as `user`.
  That left every `entra`-provider portal stamp without an explicit
  allowlist open to the entire tenant unless
  `appRoleAssignmentRequired=true` was flipped on the Enterprise
  Application. The engine is now secure-by-default: such principals
  are denied at the portal layer with the reason
  `"No email allowlists configured and PORTAL_AUTHZ_DEFAULT_ROLE is not
  set (deny by default)"`.
- **To restore the legacy open posture** (any tenant user gets `user`),
  set `PORTAL_AUTHZ_DEFAULT_ROLE=user` explicitly in the stamp's `.env`.
  Recommended only for sandbox stamps.
- **For production stamps**, the recommended lockdown is now
  `Setup-PortalAuth.ps1 -CreateAppRoles` plus role assignments in Entra
  (`Set-PortalAuthAssignments.ps1` or "Enterprise applications > Users
  and groups"). The role assignment list **is** the allowlist — no env
  var needed. The deny-by-default engine rejects any signed-in
  principal whose token has no admin/user role claim.
- `PORTAL_AUTHZ_ADMIN_GROUPS` / `PORTAL_AUTHZ_USER_GROUPS` remain the
  **legacy** mechanism for stamps not using app roles. The engine's
  role-authoritative branch (see `packages/portal/auth/authz/engine.js`)
  bypasses these allowlists entirely when the JWT carries any `roles[]`
  claim, so populating them alongside `-CreateAppRoles` is redundant —
  pick one mechanism per stamp.
- `-AssignmentRequired` is now an advanced opt-in — in tenants with
  restricted user-consent policies it triggers an AADSTS90094
  admin-consent prompt on the first sign-in of every assigned
  principal. See
  [`docs/portal-entra-app-roles.md`](docs/portal-entra-app-roles.md)
  Step 2b for the caveat and workaround.
- Updated skills, deployer agent, and operator docs to reflect the new
  default posture. `Setup-PortalAuth.ps1` already defaulted
  `-AssignmentRequired` to `$false`; doc copy is now consistent.

## 0.1.33 — 2026-05-26

### SDK / Runtime

- Updated `pilotswarm-sdk` to consume the published `duroxide` `0.1.27`
  package, keeping PilotSwarm aligned with the latest released Duroxide native
  package set and PostgreSQL provider compatibility work.
- Added bounded management reads for session listing, paged session-event
  history, and top event-emitter diagnostics. The public management client now
  exposes `listSessionsPage()`, `getSessionEventsBefore()`, and
  `getTopEventEmitters()` for UI and operator paths that should not rely on
  unbounded reads.
- Added hydration and dehydration lifecycle tracing around session proxy
  activities so lossy handoff and blob-state behavior can be correlated with
  worker/runtime traces.

### Observability

- Added the Node OpenTelemetry bootstrap used by the worker entry point,
  including OTLP trace and metric exporters, Node auto-instrumentation,
  resource detection, a startup span, debug logging, and graceful SDK shutdown.
- Documented the current SigNoZ architecture, implemented spans, required
  metric dimensions, and remaining deployment/dashboard work in the new
  SigNoZ observability guide. The stuck-activities queue metric remains
  deferred to Duroxide so PilotSwarm does not ship a duplicate runtime signal.

### Portal / TUI / Shared UI

- Wired the node SDK transport, portal runtime RPC bridge, browser transport,
  and shared UI controller to use the bounded session/event read surfaces for
  refresh and polling flows.
- Tightened portal RPC validation for bounded-read parameters, including page
  cursors, event sequence bounds, and time-windowed event-emitter diagnostics.

### Docs / Configuration

- Added the SigNoZ observability guide to the documentation index and refreshed
  the sample model-provider catalog used by new local configurations.

### Packages / Docker

- Bumped published workspace packages to `0.1.33` and advanced internal
  workspace dependency ranges together (`pilotswarm-cli` → `pilotswarm-sdk`,
  `pilotswarm-web` → `pilotswarm-cli`).
- Refreshed the Docker quickstart's pinned starter-image references to
  `0.1.33`. The starter Docker image is intended to be rebuilt and republished
  alongside this release as `v0.1.33`, `0.1.33`, and `latest`.

### Tests

- Added coverage for bounded CMS session pages, top event-emitter diagnostics,
  portal/browser bounded-read contracts, and shared UI session refresh behavior.
- Updated hydration lifecycle tests, Context7 MCP streamable HTTP session-id
  coverage, and shared UI session-group tests for the current no-chrome
  markdown group-details and summary rendering contract.

## 0.1.32 — 2026-05-22

### Packages / Docker

- Bumped published workspace packages to `0.1.32` and refreshed the Docker
  quickstart's pinned starter-image references to `0.1.32`. The starter
  Docker image is rebuilt and republished alongside this release.

### Portal

- **App-role claims are now authoritative when present.** The portal
  authorization engine now decides admission from the JWT `roles` claim when
  it is non-empty, using case-insensitive equality against the canonical
  values `admin` and `user`. Admin-before-user precedence is preserved.
  The email-allowlist path (`PORTAL_AUTHZ_ADMIN_GROUPS` /
  `PORTAL_AUTHZ_USER_GROUPS`) is unchanged for principals whose token
  carries no `roles` claim. Tokens that carry only non-matching role
  values are denied — they do not fall through to the allowlist.
- **Role values are fixed.** The roles-mode design assumes exactly two
  canonical roles per app registration with `value: "admin"` and
  `value: "user"`. There is no override env var. If you need additional
  gate-keeping, define a new app role and check the JWT `roles` claim
  for it explicitly in code — do not alias it onto the built-in
  admin/user buckets. `Setup-PortalAuth.ps1 -CreateAppRoles` creates
  exactly these two roles.
- **Operator runbook**: see [`docs/portal-entra-app-roles.md`](docs/portal-entra-app-roles.md)
  for the recommended end-state setup (define roles → enable
  `appRoleAssignmentRequired=true` → assign → align Conditional Access).
- **Portal app registration no longer declares any API permissions.** The
  SPA requests only OIDC standard scopes (`openid`, `profile`) at sign-in,
  which require no user or admin consent. Dead-weight `User.Read` and
  `GroupMember.Read.All` (the portal never called Graph at runtime) have
  been removed. This makes `appRoleAssignmentRequired=true` work cleanly
  without any tenant-admin consent step. Future downstream API access
  (e.g. ADO via OBO) belongs on per-purpose worker apps with their own
  consent posture — see
  [`docs/proposals/portal-auth-provider-and-authz.md`](docs/proposals/portal-auth-provider-and-authz.md).
- **Migration note**: deployments running with both an email allowlist **and**
  Entra-issued tokens that carry app-role claims will see role-driven
  decisions take precedence over the allowlist on upgrade. Tokens without
  a `roles` claim are unaffected; tokens whose `roles` claim contains
  values other than `admin` / `user` will now be denied. To preserve the
  legacy behavior, remove the app-role assignments (or definitions) so the
  `roles` claim is absent again, or migrate the allowlist entries into
  `admin` / `user` role assignments. See
  [`docs/portal-entra-app-roles.md`](docs/portal-entra-app-roles.md).

## 0.1.31 — 2026-05-20

### Docker

- Fixed the starter Docker image runtime by moving it to the same Debian trixie
  base used by the portal/worker images so the current duroxide native module
  can load against glibc 2.41. The starter now uses trixie's default embedded
  PostgreSQL 17; existing `pilotswarm-data` volumes initialized by PostgreSQL 15
  must be recreated or migrated before reuse.

### CI / Release

- Switched npm publishing to GitHub Actions Trusted Publisher/OIDC so future
  releases publish without an `NPM_TOKEN` repository secret.

### Packages / Docker

- Bumped published workspace packages to `0.1.31` and refreshed the Docker
  quickstart's pinned starter-image references to `0.1.31`.

## 0.1.30 — 2026-05-20

### SDK / Runtime

- **Base infrastructure state** — added durable CMS support and management APIs
  for session summary state, profile settings, session groups, pinned sessions,
  collapsed-session ids, owner-aware grouping, and management views. The CMS
  migration set now includes reviewable diffs through `0020_diff.md`, and the
  client/runtime surfaces round-trip the new state through public management
  APIs instead of portal-local caches.
- **Wall-clock scheduling** — added `cron_at` support for IANA-timezone wall
  clock schedules alongside interval cron, including stored-procedure state,
  orchestration dispatch, worker/tool wiring, and tests for scheduled wake-ups.
- **Cross-session coordination** — added durable `send_session_message` /
  `reply_session_message` flows, session-message events, transcript rendering,
  and child-notification policy handling so parent/child and peer sessions can
  exchange request/reply cards without relying on ad-hoc transcript text.
- **Prompt and agent layering** — added prompt-layer loading/version metadata,
  agent-versioning guidance, builder-template version expectations, and prompt
  hardening for durable timers, child contracts, facts, and summary table
  parity.
- **Copilot SDK refresh** — bumped the runtime to `@github/copilot` `^1.0.50`
  and `@github/copilot-sdk` `^1.0.0-beta.4`; the tool-name collision regression
  continues to pass with the updated built-in tool surface.

### Portal / TUI / Shared UI

- **Session groups, restore, and pinning polish** — the shared UI now restores
  active nested/grouped sessions across refreshes, auto-expands ancestors of the
  restored active session, prunes non-pinnable pins, ignores stale pins in row
  ordering, and keeps portal/native behavior aligned for top-level-only pins and
  move-to-group workflows.
- **Mobile portal fixes** — the top toolbar stays to two rows with live status on
  the right side of row two, focus-mode session lists are horizontally pannable
  for long titles, and summary/group views remain read-only without prompt
  chrome.
- **Summary/table rendering** — session summaries and group details render
  markdown tables as web-native tables, including summary text that arrives with
  escaped newline sequences, while preserving wrapped chat/table behavior in
  narrow panes.
- **Portal runtime preferences** — profile settings now round-trip through the
  portal runtime and transport so theme, filters, pins, collapsed rows, active
  session, pane splits, and chat/summary mode persist across browser/mobile
  clients.

### Docs / Templates

- Updated canonical docs for session creation policy, system reference,
  keybindings, portal/TUI user guides, SDK agent building, facts, and agent
  contracts.
- Added proposal and bug-report docs for agent-layer versioning, wall-clock
  cron, child-contract notification policy, blank assistant replay handling,
  no-op child updates, and wait-boundary leakage.
- Updated builder-agent templates and skills so generated agent prompts include
  explicit versioning expectations and current PilotSwarm coordination behavior.

### Packages / Docker

- Published `pilotswarm-sdk`, `pilotswarm-cli`, and `pilotswarm-web` to npm at
  `0.1.30`, with workspace dependency ranges and lockfile entries updated
  together.
- Published the starter Docker image as `affandar/pilotswarm-starter:v0.1.30`,
  `affandar/pilotswarm-starter:0.1.30`, and `affandar/pilotswarm-starter:latest`;
  the Docker quickstart now points its pinned pull command at `0.1.30`.

### Tests

- Added and updated local coverage for base infrastructure state, cron-at
  scheduling, cross-session messaging, child notifications, prompt layers,
  system session restart, inline control tools, portal browser contracts,
  confirmation modals, session refresh behavior, history-pane UI, grouped
  sessions, and Copilot SDK tool-name collisions.
- Full-suite testing was run outside this release-agent turn by the user; this
  release pass ran build, npm package dry-runs, npm registry verification, and
  Docker image tag verification.

## 0.1.29 — 2026-05-12

### SDK / Runtime

- Bumped `duroxide` dependency from `^0.1.25` to `^0.1.26`. Duroxide 0.1.26
  picks up `duroxide-pg` 0.1.33 / `duroxide-pg-opt` 0.1.29, which switch
  `reqwest` to `default-features = false` + `native-tls`. Without this, the
  AAD token-acquisition HTTPS call inside the orchestration store failed with
  a TLS handshake error in containers using musl/OpenSSL, making the
  `useManagedIdentity: true` path below unusable in practice.
- **Passwordless duroxide orchestration store** — when configured with
  `useManagedIdentity: true`, the worker, client, and management client now all
  route the duroxide Postgres store through `PostgresProvider.connectWithSchemaAndEntra`
  (added in duroxide-node 0.1.25) instead of `connectWithSchema`.CMS, facts,
  **and** the orchestration store now authenticate via Microsoft Entra ID — no
  password URL gap. The legacy password-in-URL path (`useManagedIdentity` unset
  or `false`) is unchanged, so the existing `deploy-aks.sh` flow continues to
  work without changes. URL parsing and AAD user resolution are shared with the
  CMS/facts pg-pool factory via the new `parsePostgresUrl` /
  `resolveAadPostgresUser` helpers. This closes the last gap blocking
  pure-Entra cutover on AKS — the password store argument,
  `passwordAuth: 'Enabled'` Bicep flag, and `postgres-admin-password` Key
  Vault secret can now be dropped by downstream deployers.

### Docs

- Updated `README.md`, `deploy/scripts/README.md`, `deploy/envs/template.env`,
  the worker + portal overlay `.env` files, the `postgres.bicep` auth comment,
  and the `compose-env.mjs` rationale to reflect that the duroxide store now
  honours the MI switch (no more "no token-callback hook upstream" caveat).

### Tests

- Added unit coverage for the new `duroxide-provider-factory` (legacy vs MI
  routing, URL parsing defaults, missing-user error path) and refactored
  `pg-pool-factory` to share parsing with it (existing tests unchanged).

## 0.1.28 — 2026-05-09

### SDK / Runtime

- **Duroxide 0.1.25** — bumps the SDK dependency to the release that adds
  `PostgresProvider.connectWithEntra` and `PostgresProvider.connectWithSchemaAndEntra`
  for passwordless Azure AD / Entra ID authentication, along with the duroxide
  core 0.1.29 / duroxide-pg 0.1.32 / duroxide-pg-opt 0.1.28 provider stack.

## 0.1.27 — 2026-05-06

### Deploy / Ops

- **AKS GitOps deployment kit** — adds environment templates, Flux/Kustomize
  bases and overlays, Azure Bicep service definitions, and an OSS Node.js
  deploy orchestrator under `deploy/scripts/` for provisioning infrastructure,
  publishing manifests, seeding secrets, and rolling out worker/portal services.
- **Deployment-ready runtime wiring** — adds shared PostgreSQL pool creation,
  blob/session-store connection option handling, and worker/client plumbing used
  by managed AKS deployments.

### TUI / Shared UI

- **Markdown table sentinel handling** — chat line grouping now keeps markdown
  table sentinel blocks out of visible transcript text while preserving the
  rendered table structure, preventing stray marker lines from leaking into TUI
  and portal chat output.

### Tests

- Added deploy-script, Bicep/rendering helper, PostgreSQL pool factory, and blob
  store coverage for the new AKS deployment path.
- Added a focused regression test for markdown table sentinel blocks in chat
  line rendering.

## 0.1.26 — 2026-05-03

### TUI / Shared UI

- **Cleaner markdown table rendering** — native TUI markdown tables now size
  columns from rendered display text instead of raw markdown links, render link
  cells as readable labels, and keep only the header divider rather than drawing
  a full divider between every body row.

### Docker / Docs

- **Starter SSH first-run guidance aligned** — the Docker quickstart now uses
  `StrictHostKeyChecking=accept-new` consistently for the optional SSH TUI path,
  matching the first-run flow for recreated starter containers and fresh
  `known_hosts` state.

## 0.1.25 — 2026-05-03

### SDK / Runtime

- **Duroxide 0.1.24** — bumps the SDK dependency to the release that publishes
  `duroxide-linux-arm64-gnu`, allowing PilotSwarm to load its durable runtime
  natively in Linux ARM64 Node.js containers.

### Docker

- **Multi-arch starter image restored** — the starter image publish workflow now
  builds `linux/amd64,linux/arm64` by default on release, so Apple Silicon users
  can run the starter appliance without forcing Docker Desktop amd64 emulation.

### Docs

- **Docker quickstart refreshed** — removes the temporary `--platform
  linux/amd64` workaround and points versioned pulls at `0.1.25`.

## 0.1.24 — 2026-05-03

### SDK / Runtime

- **Orchestration v1.0.52 — directory refactor** — the durable session orchestration moves from a single 2148-line file to an eight-module layout under `packages/sdk/src/orchestration/`: `index.ts` (entrypoint), `runtime.ts` (createRuntime + runLoop), `state.ts` (DurableSessionRuntime + DurableSessionState + constants), `lifecycle.ts` (status, persistence, commands, dehydrate, child digest, continueAsNew), `queue.ts` (KV FIFO + drain + decide), `turn.ts` (processPrompt + handleTurnResult + processTimer), `agents.ts` (sub-agent tracking + tool actions + shutdown cascade), `utils.ts` (pure helpers). Helpers take a single `runtime` object and mutate `runtime.state.*` directly. Adapter interfaces and the closure-and-getters bridges are gone. Yield order unchanged. Frozen prior versions (`1.0.47` … `1.0.51`) remain as sibling files registered in the orchestration registry.
- **Comprehensive orchestration design doc** — new [`docs/orchestration-design.md`](docs/orchestration-design.md) is the canonical reference for module layout, runtime/state model, drain/decide pseudocode, TurnResult dispatch, sub-agents, shutdown cascade, continueAsNew, hydration, replay invariants, and determinism rules. The shorter [`docs/orchestration-loop.md`](docs/orchestration-loop.md) is a stub that links into it; `architecture.md` §7.1 / §9.1 were rewritten to match the folder layout.
- **CMS retry hardening** — new `cms-retry.ts` provides `cmsRetryCritical` (1s/5s/15s/90s, throws on exhaustion) and `cmsRetryBestEffort` (1 retry @ 3s, swallows on exhaustion). Both retry only on transient PG signals — connection-family SQLSTATEs, serialization/deadlock, query-canceled — and trust the structured error code as the verdict when present so non-transient errors propagate immediately. 26 catalog call sites across 8 activities (`updateCmsState`, `cancelSession`, `getDescendantSessionIds`, `spawnChildSession`, `hydrateSession`, `checkpointSession`, `recordSessionEvent`, `runTurn`) are now wrapped, with the four critical state-mutating sites in `cmsRetryCritical` and the rest preserving their existing fire-and-forget contract under `cmsRetryBestEffort`.
- **Context7 MCP default** — the bundled CLI plugin now points at the official `https://mcp.context7.com/mcp` endpoint, AKS workers load `/app/packages/cli/plugins` by default, and the worker Docker entrypoint auto-detects the bundled plugin directory when `PLUGIN_DIRS` is unset.

### Portal / TUI / Shared UI

- **Reasoning-effort picker visible in the native TUI** — the shared terminal React app now renders the reasoning-effort picker overlay after model selection, matching the portal path and keeping `model:effort` session creation usable from `./run.sh remote`.

### Repository

- **Open-source readiness pass** — added `SECURITY.md` and `CONTRIBUTING.md`; removed the deployment-specific AKS topology doc, internal squad/Ralph automation workflows and proposals, and the committed perf-report history; rewrote committed docs to use relative paths.

### SDK / Runtime

- **Orchestration v1.0.50** — freezes `1.0.49` and makes the latest orchestration idempotent around repeated dehydrate paths, skips stale child-update digests for untracked sub-agents, and preserves the v1.0.49 sub-agent lifecycle where non-system children settle into the normal idle/dehydrate flow instead of auto-terminating after the first final response.
- **Spawn-tree fact visibility** — session-scoped facts are now visible across the whole spawn tree, including ancestors, descendants, siblings, and cousins under the same root. Fact tool descriptions, docs, and worker lookup logic now describe that broader tree visibility instead of only parent/child lineage.
- **Per-session runtime locking** — session creation/resume, run turns, hydration/dehydration, checkpoints, resets, and warm-session invalidation now share a worker-local per-session mutex so duplicate activity attempts cannot exercise the same Copilot `session.db` concurrently. Contended run turns back off at 5s, 10s, then 20s until the 2-minute acquisition timeout reports `can't acquire session lock for session <id>`.
- **Default agent prompt tuning** — the built-in default agent prompt now emphasizes facts as durable planning/state memory for long-running work.

### Portal / TUI / Shared UI

- **Session pinning and multi-select actions** — sessions can be pinned, persisted in local TUI config, selected in bulk, and cancelled/completed/deleted as a group while system sessions remain protected. Keybinding docs, TUI skill notes, and contributor instructions were updated with the new `P`, `V`, `Space`, and `Esc` session-pane behavior.
- **GitHub Light theme and theme-token cleanup** — the shared theme registry now includes GitHub Light, user chat tinting uses semantic theme tokens, and contrast tests cover the new light palette.
- **Portal table responsiveness** — compact fit-width markdown/chat tables get explicit minimum-width handling and mobile flex-column rendering so dense key/value tables fit narrower panes without horizontal spill.
- **Chat notice cleanup** — sub-agent completion notices now collapse to a single expandable system notice instead of pasting the full child response into the main transcript, and answered pending questions no longer reappear after stale session refreshes.

### Tests

- Added coverage for spawn-tree fact visibility, session-lock contention/timeout behavior, child-update batching, light-theme contrast/registry behavior, session pinning and multi-select state, collapsed sub-agent notices, and stale answered-question refresh suppression.

## 0.1.23 — 2026-04-27

### SDK / Runtime

- **Orchestration v1.0.48** — froze `1.0.47` and added a new latest orchestration version that introduces interactive FIFO dispatch priority so user prompts and answers are processed ahead of queued timer fires when both are pending.

### Portal / TUI / Shared UI

- **Portal layout overflow hardening** — workspace grid, columns, pane slots, chat focus shell/body/overlay, mobile workspace/chat panes, panel headers/bodies, action lists, session row content, and markdown links now apply consistent `min-width: 0`, `max-width: 100%`, and `overflow` clamps so narrow widths and long unbroken strings no longer push panes past the viewport.
- **Named-agent session titles** — session rows and chat pane headers now lead with the user-assigned title or uniquifier, then the agent type, then the agent/persona metadata (e.g. `M61 Conductor · R2D Train Watcher · Mad-Eye Moody`), keeping the useful title visible first on narrow/mobile views. The TUI maintainer skill and contributor instructions document this ordering.

## 0.1.22 — 2026-04-23

### SDK / Runtime

- **Env-configurable runtime sizing** — worker/runtime sizing is now controlled by environment variables: `DUROXIDE_PG_POOL_MAX`, `PILOTSWARM_CMS_PG_POOL_MAX`, `PILOTSWARM_FACTS_PG_POOL_MAX`, `PILOTSWARM_ORCHESTRATION_CONCURRENCY`, and `PILOTSWARM_WORKER_CONCURRENCY`.
- **Conservative local defaults restored** — when those env vars are unset, PilotSwarm falls back to the pre-sizing defaults (`duroxide-pg` `10`, CMS `3`, facts `3`, orchestration concurrency `2`, worker concurrency `2`) to avoid exhausting smaller PostgreSQL deployments during local and CI parallel runs.
- **Orchestration v1.0.46** — froze `1.0.45` and moved the live sub-agent cap increase into a new latest orchestration version.
- **Live sub-agent cap raised to 50** — current enforcement in the orchestration and `runTurn` bridge now allows up to 50 running sub-agents per parent session.

### Portal / TUI / Shared UI

- **Session/chat divider cap** — the shared layout now caps the session pane at 50% of the full window height, and the resize controller clamps to that limit in both portal and TUI surfaces.
- **Portal table fit-width fix** — small fit-width markdown/chat tables no longer get forced to span the entire pane width.
- **Resize affordance copy cleanup** — the browser row-resize handle now describes resizing the sessions/chat panes instead of only the session list.

### Deploy / Ops

- **AKS secret wiring for worker sizing** — deploy scripts and docs now pass the runtime/pool env vars through `copilot-runtime-secrets` so production scaling can be tuned at deploy time instead of hard-coded in the SDK.
- **Worker startup diagnostics** — the headless worker example logs resolved runtime and pool env settings at startup for easier incident triage.

### Docs

- **Configuration docs refreshed** — canonical docs now describe the env-only runtime/database sizing model, the restored conservative defaults, and the AKS secret wiring needed to scale those values safely in deployment.

### Tests

- **Shared UI regression coverage** — tests now cover the 50%-cap session/chat layout behavior and the portal fit-width table contract.
- **Parallel local validation** — the heavy `multi-worker` + `reliability` suite pair was rerun in parallel against the restored defaults and passed, confirming the default rollback eliminated the earlier PostgreSQL client exhaustion.

## 0.1.21 — 2026-04-22

### SDK / Artifact Storage

- **Binary-safe artifact pipeline** — `uploadArtifact`, `downloadArtifact`, and `listArtifacts` now carry metadata (`contentType`, `isBinary`, `sizeBytes`, `uploadedAt`, `source`) and preserve raw bytes for binary artifacts instead of forcing UTF-8 text conversion.
- **`write_artifact` binary support** — agents can now write binary artifacts by supplying `encoding: "base64"` with `contentType`; the handler also accepts `content_type` as a compatibility alias.
- **Artifact validation and limits** — binary uploads are validated with `file-type` magic-byte sniffing, reject declared-vs-detected MIME mismatches, and enforce a separate binary size cap via `PILOTSWARM_ARTIFACT_BINARY_MAX_BYTES`.

### Portal / TUI / Shared UI

- **Binary artifact downloads** — the portal download route now returns raw bytes with the stored content type, and the shared browser/runtime transport exposes artifact metadata without forcing binary payloads through text-only preview RPCs.
- **Metadata-aware files inspector** — the shared files browser now stores artifact metadata records, short-circuits binary previews, renders a download-only binary placeholder in the portal, and keeps native download/open flows intact.
- **Files actions and linked items** — the files inspector now supports deleting the selected artifact, and the linked-item picker can open visible `http(s)` URLs alongside artifact downloads.
- **Pane-title cleanup** — shared pane title data stays plain so the portal can paint a compact header strip while the native TUI keeps unhighlighted pane borders; narrow panes now drop low-priority title metadata first.

### System Agents / Management

- **Longer default cron cadences** — `sweeper` now defaults to 30 minutes, `resourcemgr` to 10 minutes, `pilotswarm` supervision to 10 minutes, and `facts-manager` curation to 180 seconds by default.
- **Owner-filter guardrails for system sessions** — autonomous system-session discovery now avoids applying owner filters unless explicitly requested, reducing false "missing system agent" conclusions.

### Docs / Builders / Samples

- **Canonical artifact docs refreshed** — the SDK guide, system reference, builder-template docs, and package READMEs now describe binary artifact handling and the download-only browser contract for non-text files.
- **DevOps sample docs refreshed** — the sample now documents that the same artifact handoff flows can carry binary outputs through `write_artifact` using `contentType` plus base64 encoding.

### Tests

- **Artifact regression coverage** — added focused local tests for binary artifact stores, tool handlers, portal download/meta routes, shared file-browser state, and browser/runtime contract checks.

## 0.1.20 — 2026-04-18

### SDK / Inspection Toolset

- **Agent inspection toolset** — new tools for cross-session inspection by descendant agents and the agent-tuner: `read_agent_events` (lineage-gated descendant transcripts), `read_session_metric_summary`, `read_session_tree_stats`, `read_fleet_stats`, `read_session_skill_usage`, `read_fleet_skill_usage`, `read_session_facts_stats`, `read_fleet_facts_stats`, `read_orchestration_stats`, `read_execution_history`. Tools are registered only on tuner sessions or on descendants with a verified lineage to the requested target.
- **`agent-tuner` system agent** — new auto-spawned permanent child under PilotSwarm with a read-only diagnostic toolset for incident investigation, prompt drift analysis, and reliability/cost/performance forensics. Ships with the new `orchestration-session-lifecycle` skill.
- **Tuner-only `read_facts` lineage bypass** — the agent-tuner can read facts across the fleet without lineage gating; all other callers remain lineage-restricted.

### SDK / Stats Observability

- **Per-session and fleet stats expose** skill usage (static + learned), cache observability (input / output / cache_read / cache_write / hit_ratio), and facts stats (per-session, tree, and shared).
- **Surfaced via `PilotSwarmManagementClient`** as typed read methods, and via the inspect-tools toolset as `read_*` tools so the agent-tuner can reason about the same signals operators see in the stats pane.
- **CMS migrations 0005–0007 and Facts migrations 0003–0004** — stored-procedure–backed reads/writes for the new metric-summary, skill-usage, and facts-stats surfaces. Companion `*_diff.md` files cover the SQL deltas.

### TUI / Portal

- **Stats pane cards** — Tokens, Persistence, Tree, Tokens-By-Model, Skills, Fleet Skills, and Facts cards now render as aligned key/value tables instead of mixed multi-column hand-padded text.
- **Fleet-skills sort** — S (static skill) rows before L (learned skill) rows; named-agent rows before unscoped (`./`); alphabetical within each tier.
- **Fix: scroll resets on stats refresh** — the inspector pane no longer jumps back to the top during a stats refresh. Browser auto-clamp during the transient loading state was overwriting the saved scroll offset; `onScroll` now ignores events that fire while the pane has no scrollable content.
- **System messages routed to activity, not chat** — the per-turn system prompt sent to the LLM is no longer rendered in the chat pane (it was noisy and identical turn-to-turn). It remains recorded in CMS as `system.message` events; the agent-tuner reads them via `read_agent_events` filtered to `event_types: ["system.message"]`.

### Other

- **Bump duroxide** to ^0.1.21.
- **CI workflows** — added `tests.yml` and `copilot-setup-steps.yml`.

## 0.1.19 — 2026-04-16

### SDK / Storage

- **Stored-procedure-backed CMS and Facts access** — the PostgreSQL CMS and Facts providers now route reads and writes through schema-owned stored procedures instead of inline SQL.
- **Shared migration runner** — extracted a reusable advisory-lock migration runner for CMS and Facts, added versioned Facts migrations, and added review diff docs for stored-procedure changes.

### Maintainer Workflow

- **Schema migration maintainer guidance** — contributor instructions now document the stored-procedure migration rules and the repo includes a `schema-migration` skill for future CMS/Facts schema work.

### Tests

- **GitHub Copilot GPT-5.4 test default** — the checked-in test provider fixture now defaults generic test runs to `github-copilot:gpt-5.4`.
- **Contract and wait-affinity hardening** — release test surfaces were updated for the current tool alias set and the orchestration-owned wait resume path.

## 0.1.18 — 2026-04-14

### Portal / Management

- **Sequence stats show orchestration version** — the shared portal/TUI sequence stats panel now renders the duroxide orchestration version when it is available.
- **Management stats are partial-success tolerant** — `PilotSwarmManagementClient.getOrchestrationStats()` now fetches runtime stats and instance info in parallel, includes `orchestrationVersion`, and still returns partial data if either underlying duroxide management call fails.
- **Session views expose orchestration version** — `PilotSwarmManagementClient.getSession()` now carries `orchestrationVersion` on the broader session view and preserves available duroxide data even if one management call fails.

### Tests

- **Management and sequence stats coverage** — updated local tests cover orchestration-version display in sequence stats and the broader management session view.

## 0.1.15 — 2026-04-10

### Portal Auth & Authorization

- **Provider-based auth architecture** — refactored portal auth into a modular provider system (`packages/portal/auth/`). Auth providers, token normalization, and authorization policy are cleanly separated. New files: `auth/index.js`, `auth/config.js`, `auth/providers/`, `auth/normalize/`, `auth/authz/engine.js`.
- **Authorization engine** — group-based allow/deny with email allowlists (Phase 1). Configuration via `PORTAL_AUTHZ_*` env vars and `plugin.json.portal.auth`.
- **Client-side auth providers** — browser-side auth modules (`src/auth/providers/entra.js`, `src/auth/providers/none.js`) and `usePortalAuth()` hook for React integration.
- **Canonical env vars** — all portal auth config uses `PORTAL_AUTH_*` / `PORTAL_AUTHZ_*` prefixes. Legacy `ENTRA_*` aliases are removed.

### SDK / Orchestration

- **Orchestration v1.0.40** — frozen v1.0.39, current v1.0.40. Continued hardening of the durable event loop, session-proxy, session-manager, and blob-store.
- **Code cleanup** — removed ~19K lines of dead code: pruned frozen orchestration versions 1.0.36–1.0.38, removed unused test fixtures, deleted stale proposals and bug reports, and cleaned up legacy theme/controller code across ui-core and ui-react.

### Shared UI

- **Theme refresh** — added Catppuccin Latte, GitHub Light High Contrast, and Solarized Light themes. Removed stale Hacker X and Noctis variants.
- **Selector and controller cleanup** — streamlined ui-core selectors, controller, and reducer for the shared layout.

### Deploy / Ops

- **Deploy script updates** — `deploy-aks.sh` and `deploy-portal.sh` updated for the refactored portal auth architecture.
- **Builder template updates** — portal-builder and azure-deployer agent templates updated for auth/authz architecture.

### npm

- **First npm publish of `pilotswarm-web` (0.1.0)** — the browser portal ships as a standalone npm package.
- **`pilotswarm-ui-core` and `pilotswarm-ui-react` are now bundled** into `pilotswarm-cli` and `pilotswarm-web` via `bundledDependencies` instead of being published separately. Both are marked `"private": true`.
- **Publish pipeline simplified** — workflow publishes 3 packages: sdk → cli → web.

### Tests

- **Portal authz contract tests** — new `portal-authz.test.js` covering authz engine and config.
- **System agent cron contract tests** — new `system-agent-cron-contracts.test.js`.
- **History pane UI tests** — updated `history-pane-ui.test.js`.

## 0.1.14 — 2026-04-06

### Web Portal

- **Browser-native web portal** — replaced the xterm.js PTY-based terminal emulator with a full React SPA. Each browser tab now connects over RPC + WebSocket instead of spawning a separate TUI process.
- **React workspace UI** — new `PilotSwarmWebApp` component with responsive desktop (3-column resizable grid) and mobile (tabbed navigation) layouts. Includes all inspector tabs (sequence, logs, nodes, history, files), modals, prompt composer, and keyboard shortcuts.
- **Entra ID authentication** — optional MSAL-based auth gate with PKCE flow and mobile redirect support. Enable by setting `PORTAL_AUTH_PROVIDER=entra`, `PORTAL_AUTH_ENTRA_TENANT_ID`, and `PORTAL_AUTH_ENTRA_CLIENT_ID`; omit them to run without auth.
- **Browser transport** — `BrowserPortalTransport` class handles RPC dispatch over `/api/rpc` and live session/log subscriptions over WebSocket (`/portal-ws`).
- **Portal server rewrite** — Express server now serves the Vite-built SPA, dispatches RPC calls to `PortalRuntime`, and bridges WebSocket subscriptions for session events and logs.
- **Artifact downloads** — portal supports file artifact downloads through a dedicated endpoint.

### SDK / Runtime

- **Duroxide 0.1.19** — bumped from 0.1.18; includes duroxide-pg 0.1.29 with advisory lock for concurrent migration safety. Eliminates the startup race where multiple workers crash on `duplicate key value violates unique constraint "_duroxide_migrations_pkey"` during fresh DB initialization.

### Shared UI

- **File browser selection** — added `selectFileBrowserItem()` click handler for artifact preview in the files inspector.
- **Programmatic tab switch** — added `selectInspectorTab()` to the controller for navigating inspector panes with data prefetch.
- **Responsive stats** — compact orchestration stats rendering for narrow viewports with abbreviated prefixes.
- **Wide column mode** — `buildSequenceViewForSession()` and `buildNodeMapLines()` accept `allowWideColumns` to avoid truncating node labels on tablet/mobile.
- **History inspector** — now displayed with wrapping enabled, bottom-anchored scroll, and smaller footer strip.
- **Keybinding updates** — replaced `T themes` hint with `[/] side pane` for show/hide side panels on desktop.

### Deploy / Ops

- **Portal k8s manifests** — new `portal-deployment.yaml` and `portal-ingress.yaml` with AKS app-routing nginx, Let's Encrypt TLS via cert-manager, and Entra auth env injection from `copilot-runtime-secrets`.
- **Portal Dockerfile** — Vite build runs in-image; serves `dist/` as static SPA root. No PTY native dependencies.
- **Portal deploy script** — new `scripts/deploy-portal.sh` for building, pushing, and rolling out the portal image.
- **AKS region move** — portal ingress updated from `westus2` to `westus3` domain; LB IP `4.249.58.118`.
- **AKS deployer docs** — updated agent and skill to cover portal deployment, ACR secret refresh procedure, duroxide migration advisory, and portal TLS model.
- **Corp-specific deployer files gitignored** — corp AKS deployer agent and skills are local-only and excluded from checked-in code.

### Fixes

- **Shift+T keybind** — theme picker no longer activates when focus is on the prompt input.

## 0.1.13 — 2026-04-04

### Terminal UI

- **Single TUI cutover** — removed the old blessed implementation and the temporary split between terminal UI stacks. PilotSwarm now ships one terminal UI built from [`packages/cli/`](packages/cli), [`packages/ui-core/`](packages/ui-core), and [`packages/ui-react/`](packages/ui-react).
- **Shared UI architecture** — session tree, chat, activity, sequence, node map, files inspector, prompt editor, and modal flows now live in shared layers instead of a monolithic host file. This includes artifact upload/open/filter flows, rename dialogs, multiline prompt editing, mouse copy, sticky inspector headers, and terminal rendering cleanup.
- **TUI performance pass** — session-list rendering now slices visible rows before building view models, and the React host subscribes to narrower state slices so typing latency and large session-list scrolling stay snappy.
- **Word-level text wrapping** — message cards, question cards, and all rich-text rendering now wrap at word boundaries instead of breaking mid-word.
- **DevOps sample migration** — the layered DevOps sample now runs on the shipped terminal UI rather than the removed blessed-only path.

### SDK / Orchestration

- **Orchestration v1.0.33** — the flat durable event loop matured with inline control tools, explicit turn boundaries, context usage reporting, improved prompt layering, child-session status handling, and frozen replay versions `1.0.31` and `1.0.32`.
- **Session recovery hardening** — `runTurn` now treats Copilot-side `Session not found` as a recovery path: invalidate warm state, resume or hydrate once, inject a recovery notice, and fail unrecoverably instead of retrying forever when state is truly gone.
- **Autonomy and cron hardening** — default/system prompts now explicitly tell autonomous agents to use durable waits/cron for ambiguous long-running work, ask the user when intent is unclear, and avoid wasting tokens in in-turn polling loops.
- **Session/tooling fixes** — generic sessions now inherit default tool layers correctly, manual title locking prevents later auto-retitling, and cascading cancel/done plus terminal child status handling are more consistent.
- **Monitoring compatibility fix** — resource-manager monitoring now uses Duroxide management APIs for system metrics and queue depths instead of querying Duroxide internal tables directly.
- **Orchestration stats API** — new `getOrchestrationStats(sessionId)` on `PilotSwarmManagementClient` exposes duroxide history size, queue depth, and KV usage per session. Wired through the CLI transport and visible in the TUI sequence pane.

### Tests / Ops

- **Recovery and control contracts** — added regression coverage for inline control tools, session recovery/failures, terminal child states, resource-manager monitoring, and orchestration prompt/tool contracts.
- **Test hygiene** — [`scripts/run-tests.sh`](scripts/run-tests.sh) now cleans stale local test schemas and temp session layouts before and after runs to reduce environmental contamination.
- **Reset/deploy cleanup** — stale legacy queue-table assumptions were removed from reset helpers and resource monitoring paths.
- **Deploy script hardening** — `deploy-aks.sh` now waits for all worker pods to fully terminate before dropping schemas during destructive resets, preventing `cached plan must not change result type` errors. ACR pull-secret refresh is now part of the deploy workflow.

### Recommended Reading

- **TUI architecture** — [`docs/tui-architecture.md`](docs/tui-architecture.md)
- **TUI implementor guide** — [`docs/tui-implementor-guide.md`](docs/tui-implementor-guide.md)
- **Main orchestration loop** — [`docs/orchestration-loop.md`](docs/orchestration-loop.md)
- **Inline control / explicit turn boundaries proposal** — [`docs/proposals/inline-sub-agent-tools-and-explicit-turn-boundaries.md`](docs/proposals/inline-sub-agent-tools-and-explicit-turn-boundaries.md)
- **TUI design spec** — [`docs/proposals/tui-design-spec.md`](docs/proposals/tui-design-spec.md)
- **Session-store-driven durability proposal** — [`docs/proposals/session-store-driven-durability.md`](docs/proposals/session-store-driven-durability.md)
- **Session-loss bug report and recovery context** — [`docs/bugreports/runTurn-session-not-found-infinite-retry.md`](docs/bugreports/runTurn-session-not-found-infinite-retry.md)

## 0.1.12 — 2026-03-28

### SDK

- **Durable cron scheduling** — new `cron` tool for recurring agent wakeups. Agents call `cron(seconds=N, reason="...")` to start durable recurring schedules that survive process restarts, `cron(action="cancel")` to stop. CMS events: `session.cron_started`, `session.cron_fired`, `session.cron_cancelled`.
- **Context visibility** — token usage tracking via `contextUsage` field (currentTokens, tokenLimit). Compaction events surfaced in CMS. TUI status bar shows context usage percentage.
- **Orchestration v1.0.31** — cron loop integration, context usage tracking, `ensureWarmResumeCheckpoint` for crash-safe continueAsNew, improved spawn_agent follow-up queueing.
- **Orchestration versioning cleanup** — pruned 19 legacy frozen versions (v1.0.0–v1.0.25), retained v1.0.26–v1.0.30 for in-flight replay compatibility.
- **KV response transport** — response payloads stored via durable key-value instead of inline customStatus, reducing orchestration history bloat.

### CLI / TUI

- **CMS-backed sequence diagram** — sequence view now driven by CMS events with worker-node tracking, replacing log-line parsing.
- **Node Map view** — new visualization showing which worker pod runs each session. Lazy-loads CMS timelines for all sessions.
- **Context usage display** — status bar shows token count and percentage for the active session.
- **Preview→final in-place replacement** — assistant message transitions no longer cause scroll jumps or focus resets.
- **Null guards** — `safeSlice`, `safeTail`, `normalizePodName` protect against null worker/session IDs in all render paths.

### Tests

- 7 new test suites: `cron-tool`, `context-usage` (3 suites), `cms-seq-nodemap`, `tui-null-guards`, `orchestration-warm-resume`, `system-agent-cron-contracts`, `temp-session-cleanup`.
- Test stability fixes for parallel execution and model provider config.

### Docs & Templates

- CMS-derived sequence diagram & node map spec (`docs/proposals/`).
- Cron tool implementation spec (`docs/proposals-impl/cron-tool.md`).
- System reference updated with cron and context usage.
- Builder template skills updated with cron/context-usage guidance.
- New AKS deploy and reset skills.

## 0.1.10 — 2026-03-24

### SDK

- **Knowledge pipeline** — new durable facts system with namespace-controlled knowledge sharing across agent sessions. Facts Manager system agent curates intake evidence into shared skills and asks. Orchestration v1.0.24.
- **Facts Manager agent** — new system agent (`facts-manager.agent.md`) that reads intake observations from task agents, curates them into shared `skills/` and `asks/` namespaces, and maintains the knowledge index.
- **Namespace access control** — fact tools enforce per-agent write restrictions: task agents write to `intake/`, Facts Manager writes to `skills/`, `asks/`, `config/`. Prevents cross-contamination.
- **Knowledge index injection** — orchestration injects curated skills and active asks into agent prompts before each turn (skipped for facts-manager to avoid circular injection).
- **Anthropic BYOK fix** — corrected `baseUrl` for Anthropic provider (no `/v1` suffix — SDK handles path internally). Direct Anthropic API now works for all Claude models.
- **Model example updates** — spawn_agent tool description now uses valid model examples instead of removed `azure-openai:gpt-4.1-mini`.

### Docs

- **Model evaluation report** — comprehensive 6-model eval across 14 test suites (2,160 test executions). Results in `docs/models/eval-2026-03-24.md`.
- **Agent tuning log** — updated model compatibility matrix with eval pass rates, resolved open questions about Kimi-K2.5 and model-router behavior.

### Infrastructure

- **Orchestration v1.0.24** — added agent identity injection and knowledge pipeline context loading to the main turn loop.
- **Frozen orchestration v1.0.23** — previous version preserved in `orchestration_1_0_23.ts` for in-flight replay compatibility.

## 0.1.9 — 2026-03-23

### Web Portal (New)

- **React-based web UI** — new `packages/portal/` with session management, chat, inspector panes (activity, logs, sequence diagram, node map), markdown viewer, agent/model pickers, and a WebSocket bridge. Start with `./scripts/portal-start.sh`.

### SDK

- **BYOK model providers** — removed hard dependency on GitHub Copilot token. Workers can now run entirely on Azure AI Foundry (or any OpenAI-compatible endpoint) without a `GITHUB_TOKEN`. Deploy script no longer auto-discovers `gh auth token`.
- **Model provider filtering** — `model-providers.ts` now filters out providers with missing API keys at startup instead of failing at call time.
- **English-only prompt hardening** — default agent prompt now instructs models to respond exclusively in English, preventing non-English output from multilingual models (e.g. GLM).
- **Orchestration determinism fix** — orchestration v1.0.23 patched for tighter replay safety on session-proxy activity dispatch.

### CLI / TUI

- **Prompt editor keybindings** — Ctrl+J inserts newline, Ctrl+W deletes word backward, cursor up/down navigates multiline input. Fixed Alt+Backspace/Left/Right being swallowed by the escape handler.
- **Context-sensitive status bar** — keybinding hints update dynamically based on focused pane (sessions, chat, prompt, log views, markdown viewer).
- **File attach (Ctrl+A)** — modal dialog to attach a local file: uploads to artifact store, registers for `a` picker and `v` viewer, shows 3-line preview in chat, inserts `📎 filename` token in prompt.
- **Artifact picker improvements** — `a` key now gathers artifacts from the active session and all descendants, adds "Download All" option for multi-file sessions, toggle open/close with `a`.
- **Log view alignment fix** — pressing `m` or `v` to cycle views now triggers `scheduleLightRefresh` to fix layout alignment without needing a manual `r` refresh.

### Infrastructure

- **Deploy script cleanup** — `deploy-aks.sh` no longer injects `GITHUB_TOKEN` from `gh auth token` into K8s secrets. Token is only included if explicitly set in the environment.
- **Reset script** — `reset-local.sh` updated for remote-mode support and improved cleanup.
- **Portal scripts** — new `portal-start.sh` and `portal-stop.sh` for managing the web portal process.

### Docs

- **Agent tuning log** — new `docs/agent-tuning-log.md` with model compatibility matrix and prompt hardening notes.
- **Configuration docs** — updated for BYOK provider setup and model provider filtering.

## 0.1.8 — 2026-03-21

### SDK

- **Facts table descendants scope** — new `scope="descendants"` on `read_facts` for reading all sub-agent session-scoped facts at once. Parent agents can also pass `session_id=<child>` to read a specific descendant's private facts (lineage verified via CMS). orchId format (`session-<uuid>`) is auto-normalized.
- **Facts row limit uncapped** — removed the 200-row hard cap on `read_facts`. Default remains 50; callers can raise `limit` as needed.
- **Default agent prompt** — updated with descendants facts guidance and sub-agent fact retrieval rules.

### CLI

- **TUI inline spinner** — animated braille spinner (`⠋ Thinking…`) appears in the chat window when the agent is processing. Automatically removed when the response arrives.

### Tests

- **Facts descendants tests** — new tests for `scope="descendants"`, lineage-aware `session_id`, orchId normalization, multi-level hierarchy access, and `key_pattern` combos.

### Docs

- **Facts table design spec** — new `docs/facts-table.md` covering schema, tool API, scoping, and lifecycle.
- **Facts table test spec** — new `docs/facts-table-tests.md` covering existing and recommended test coverage.

## 0.1.7 — 2026-03-20

### SDK

- **Wait-affinity for durable timers** — new `wait-affinity.ts` module and orchestration support for preserving worker affinity across `wait` calls. Long waits can optionally keep the session pinned to the same worker instead of rotating. Orchestration bumped to 1.0.23 with frozen versions 1.0.21 and 1.0.22.
- **Managed session improvements** — enhanced `runTurn` logic in `managed-session.ts` with better tool merge handling and agent tool resolution.
- **Default agent prompt** — updated system prompt with improved tool usage directives.
- **Durable timers skill** — updated guidance for wait-affinity behavior.

### CLI

- **TUI history recovery** — improved `loadCmsHistory` with better recovery from corrupted or incomplete CMS state.
- **Remote-mode agent loading** — TUI now uses `loadAgentFiles` import from SDK for consistent agent file parsing.

### DevOps Sample

- **New `builder` agent** — added `builder.agent.md` to the DevOps Command Center sample.
- **Expanded tools** — additional mock tools added to `tools.js`.
- **SDK app improvements** — enhanced `sdk-app.js` and updated test suite with new test cases.
- **README** — updated with new agent and tool documentation.

### Builder Templates

- **Azure deployer skills split** — new `pilotswarm-aks-identity/SKILL.md` and `pilotswarm-azure-lessons/SKILL.md` extracted from the monolithic Azure deployer skill for better modularity.
- **CLI builder** — launcher script guidance updated; `run.sh` replaces `run-local.js` pattern.
- **SDK builder** — launcher script guidance added; `run.sh` included in preferred structure.

### Tests

- **Wait-affinity tests** — new `wait-affinity.test.js` suite verifying affinity rotation and preservation.
- **Tool merge contracts** — new contract tests for agent tool merge behavior.
- **No-tools override** — new sub-agent test for agents with no explicit tools.

### Docs

- **Wait-affinity proposal** — new design doc at `docs/proposals/wait-preserve-worker-affinity.md`.
- **Agent contracts** — updated with tool merge contract documentation.

## 0.1.6 — 2026-03-19

### SDK

- **Reject `default` as session agent** — `createSession` with `agentId: "default"` now throws immediately. The `default` agent is a prompt overlay, not a selectable session agent.

### CLI

- **Filesystem artifact fallback in TUI** — artifact downloads now use `FilesystemArtifactStore` when Azure Blob is not configured, so `artifact://` links work in local mode.
- **Remote-mode session policy** — TUI loads `session-policy.json` and agent definitions from the plugin directory even when there are no embedded workers, ensuring policy enforcement in remote mode.

### Builder Templates

- **`default.agent.md` semantics** — CLI and SDK builder skills now document that `default` is reserved as a prompt overlay and must not be used as a session agent name.
- **Launcher script standardized** — CLI and SDK builders now generate `scripts/run.sh` supporting both local and remote modes (`.env` / `.env.remote`).
- **Session policy in remote mode** — builder skills note that policy is enforced in both local and remote modes.
- **Azure deployer** — new constraint: never reuse or modify existing Azure resources without explicit user approval. Added "Lessons Learned" section covering RBAC with corporate conditional access, PostgreSQL region restrictions, and Azure Key Vault with Secrets Store CSI.

## 0.1.5 — 2026-03-18

### SDK

- **Filesystem artifact store** — `write_artifact`, `read_artifact`, `export_artifact`, and `list_artifacts` now work without Azure Blob Storage. In local mode a `FilesystemArtifactStore` stores artifacts under `~/.copilot/artifacts/<sessionId>/`. New `ArtifactStore` interface lets both backends be used interchangeably.
- **Exclude Copilot SDK's built-in `task` tool** — added `excludedTools: ["task"]` to `createSession` config so the LLM uses PilotSwarm's durable `spawn_agent` instead of the SDK's in-process sub-agent mechanism.
- **Default agent prompt** — added critical rule #6 reinforcing `spawn_agent` over any built-in `task` tool.

### CLI

- **`loadCmsHistory` concurrency fix** — refactored to deduplicate concurrent loads via a promise cache and added a `force` reload option.

### Scripts & Tooling

- **`reset-local.sh`** — new step deletes local artifact directories (`~/.copilot/artifacts/<sessionId>/`) for CMS sessions being cleaned up.
- **Release skill** — full test suite (`./scripts/run-tests.sh`) is now mandatory before any official release, no partial runs.

### DevOps Sample

- **`scripts/cleanup-local-db.js`** — new cleanup script that queries CMS session IDs, removes artifact dirs, session state dirs, and session store archives before dropping schemas.
- **README** — added "Resetting Local State" section and updated directory structure.

### Builder Templates

- **CLI builder** — cleanup scripts must now also purge local artifact files and session state.
- **SDK builder** — output shape includes `scripts/cleanup-local-db.js`; new "Local Cleanup Guidance" section; workflow step added.

### Docs

- **`writing-agents.md`** — artifact tool availability updated from "Blob storage configured" to "Always (local filesystem or blob)".

## 2026-03-01

### CLI (`bin/tui.js`)

- **New CLI entry point** — `npx pilotswarm-tui` with full arg parsing via `node:util.parseArgs`.
  Two modes: `local` (embedded workers) and `remote` (client-only, kubectl log streaming).
- **Env file loading** — `.env` / `.env.remote` parsed automatically; CLI flags take precedence.
- **All flags have env var equivalents** — `--store`→`DATABASE_URL`, `--plugin`→`PLUGIN_DIRS`,
  `--worker`→`WORKER_MODULE`, `--workers`→`WORKERS`, `--model`→`COPILOT_MODEL`,
  `--system`→`SYSTEM_MESSAGE`, `--namespace`→`K8S_NAMESPACE`, `--label`→`K8S_POD_LABEL`,
  `--log-level`→`LOG_LEVEL`. Zero-flag operation possible with everything in `.env`.

### TUI

- **Moved from the old standalone example into the shipped TUI package** — the terminal UI became a maintained product surface instead of a one-off example.
- **Parameterized hardcoded values** — system message, K8s namespace, K8s pod label, and worker
  module path all read from env vars set by the CLI.
- **Emoji rendering fix** — terminal width handling was corrected so wide emoji render predictably instead of corrupting layout.
- **Session switch repaint fix** — switching sessions now triggers the same full
  `screen.realloc()` + `relayoutAll()` cycle as pressing 'r', plus a deferred
  repaint on next tick. Fixes stale content bleeding through on first switch.
- **Log mode switch repaint fix** — pressing 'm' to change log view mode now also
  triggers the full 'r'-equivalent repaint.
- **Clean exit** — shutdown now suppresses terminal junk and restores the screen cleanly on exit.
- **Startup terminal cleanup** — noisy terminal capability output on startup is suppressed.

### `run.sh`

- Updated to use `node bin/tui.js local|remote` instead of setting env vars and calling
  the old example launcher directly.

### `package.json`

- Added `bin` field for `pilotswarm-tui` → `bin/tui.js`.
- TUI runtime dependencies moved from `devDependencies` to `dependencies`.
- `files` includes the terminal UI binary and shipped assets.
- NPM scripts updated to use new CLI.

### Docs

- **`building-apps.md`** — deployment topology diagrams updated to reference
  `npx pilotswarm-tui` / `node bin/tui.js`. CLI reference shows env var
  equivalents for all flags. Intro updated to remove stale `tui-apps.md` cross-ref.
- **`README.md`** — TUI docs updated to point at the shipped terminal UI entrypoint.
- **`examples.md`** — example docs updated to point at the shipped terminal UI entrypoint.
