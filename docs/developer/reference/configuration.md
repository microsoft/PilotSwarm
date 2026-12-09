# Configuration Guide

> **New here?** See the [Getting Started](../../quickstart/local.md) guide for a full walkthrough from zero to running.

## Prerequisites

- **Node.js 24.22.1+ within 24.x, or 26.12.1+** (patched security baseline; CI uses 24.22.1 LTS)
- **PostgreSQL** (local or managed — Azure Database for PostgreSQL, AWS RDS, etc.)
- **LLM provider credentials** — at least one of:
  - `GITHUB_TOKEN` (easiest — gives access to Claude, GPT, etc. via GitHub Copilot)
  - Azure OpenAI, Azure AI Services, or any OpenAI-compatible API key

Optional:
- **Azure Blob Storage** — for session dehydration/hydration across nodes

## Environment Variables

Start from the template:

```bash
cp .env.example .env
cp .model_providers.example.json .model_providers.json
# review/edit the local model catalog (keys stay in env files)
$EDITOR .model_providers.json
```

Then edit `.env` with the database and optional compatibility credentials:

```bash
# Required
DATABASE_URL=postgresql://user:password@localhost:5432/pilotswarm

# Optional legacy bootstrap keys. New deployments add runtime providers in
# Admin Console → Model Providers or through PilotSwarmManagementClient.
# GITHUB_TOKEN=github_pat_xxxxxxxxxxxx
# AZURE_OAI_KEY=your-key

# Optional — session dehydration to blob storage
AZURE_STORAGE_CONNECTION_STRING=DefaultEndpointsProtocol=https;AccountName=...
AZURE_STORAGE_CONTAINER=copilot-sessions

# Optional — env-only PostgreSQL/runtime scaling knobs
# DUROXIDE_PG_POOL_MAX=10
# PILOTSWARM_CMS_PG_POOL_MAX=3
# PILOTSWARM_FACTS_PG_POOL_MAX=3
# PILOTSWARM_ORCHESTRATION_CONCURRENCY=2
# PILOTSWARM_WORKER_CONCURRENCY=2
# PILOTSWARM_TURN_TIMEOUT_MS=1200000
# PILOTSWARM_COPILOT_CLIENT_IDLE_STOP_MS=30000
# PILOTSWARM_COPILOT_RUNTIME_OOM_SCORE_ADJ=1000
```

> **Provider types and models** are declared in `.model_providers.json`, usually
> copied from the checked-in type-only `.model_providers.example.json`. Runtime
> provider instances carry credentials and are created in **Admin Console →
> Model Providers** or through `PilotSwarmManagementClient.createProvider()` /
> `createMyProvider()`. `setModelDefault()` controls future ordinary sessions;
> `setSystemModelDefault()` independently controls system machinery. With no
> configured default, PilotSwarm deterministically selects the first model of
> the first eligible runtime provider and stamps that exact `provider:model`
> before orchestration starts.

Credential references and `defaultModel` in a catalog remain supported only as
a one-time legacy bootstrap path. New catalogs should contain neither.

### Optional Workflow Decision catalog

Workflow Decision is not enabled by merely installing this release. Its model
catalog is separate from chat:

```json
{
  "providers": [{
    "id": "foundry-decision",
    "type": "foundry-wif",
    "baseUrl": "https://<resource>.services.ai.azure.com/openai/v1",
    "models": [],
    "decisionModels": [
      { "name": "<deployment>", "description": "Workflow decisions" }
    ]
  }]
}
```

A key-backed OpenAI-shaped Foundry catalog may use the same `decisionModels`
entry with a configured instance key. `decisionModels` is a type declaration,
not a credential and not a chat model. The concrete runtime provider instance
must be shared, resolve its credential and endpoint, and be usable by the
worker. Personal providers and ordinary `models` entries are never substituted.
The eligible runtime list is exposed separately by `/api/v1/models/decision`.

TypeSafe's System One models (for example Jev) use the Decision-only provider
type `typesafe`. Its `models` is an empty array (keep the key: a release
before Decision support cannot load an entry without it), it has at least one
`decisionModels` entry, and an HTTPS `baseUrl` ending in `/v1`:

```json
{
  "id": "typesafe",
  "type": "typesafe",
  "baseUrl": "https://api.typesafe.ai/v1",
  "models": [],
  "decisionModels": [
    { "name": "jev-1.13.0", "description": "TypeSafe Jev, pinned release" }
  ]
}
```

Create a shared provider instance of this type with the TypeSafe API key. The
worker sends it as `Authorization: Bearer <key>`; workload identity is not
supported. Pin a release name rather than `jev-latest`, so a new TypeSafe
release does not change a running Workflow's behavior. TypeSafe accepts at most
255 `choice` options and 10 `score` levels; a larger question fails with
`invalid_input` before any provider call. TypeSafe runs outside Azure, so a
Decision state's input goes to TypeSafe: adding this type to the catalog is the
operator's decision to allow that.

After deploying the catalog, open **Admin Console → Model Providers** and choose
an eligible model as the **Cluster Decision Default**. That default is the
capability gate: without it (or if it becomes stale), save and Start fail closed
for a Decision node while chat sessions and Workflows without Decision remain
available. The portal forwards explicit per-node `decisionModels`; chat
`agentModels` have a different schema and never authorize a Decision fallback.
Malformed `decisionModels` metadata rejects the complete candidate type catalog; a worker keeps the last validated registry until the file is corrected. Chat availability then depends on that last-good registry, not on partial use of the malformed file.
The MCP `list_models` tool exposes `decision_models` and
`decision_default_model` separately from chat models.

Operator upgrade order for this feature:

1. If upgrading from 0099, stop new Starts and drain live Decision runs and
   outstanding inference claims before stopping the old workers. A live run
   without a stored provider binding returns `invalid_input` on a new worker;
   the worker does not infer a provider from its name. A pre-0100 claim settled
   after upgrade retains its reported usage but does not update live meters.
   Reconcile any such usage by an operator-approved procedure. Stop the old
   workers and deploy a catalog containing the separate
   `decisionModels`; do not delete or rename the provider type while old
   instances still reference it.
2. Start the new release. CMS migrations **0097** (inference-operation
   accounting), **0098** (Cluster Decision Default), **0099** (Decision test
   interception), and **0100** (immutable provider incarnation) must finish in order before serving traffic.
   The migrator skips recorded versions. If a database already ran an earlier
   development copy of 0100, stop here: a restart will not replace its functions.
3. Create or reconcile the shared runtime provider and its credential, then set
   the Cluster Decision Default. If either read is temporarily unavailable,
   Decision stays unavailable; ordinary chat/default/model-list reads continue.
4. Start the portal/MCP clients and verify the separate Decision catalog,
   capability advertisement, a synthetic test fixture, and usage operation
   counts. Usage reports retain chat-only turns/sessions and `turnTokens`; the
   settled non-chat rows are visible as `operations` and
   `unknownUsageOperations`, including rows with no complete provider usage. Do
   not call synthetic fixtures a live Microsoft qualification.

For rollback, stop new Starts, drain or stop live Decision runs, and clear the
Cluster Decision Default to disable Decision authoring. The 0099 worker still
supports controller 1.2.0. On 0100 its 12-argument claim remains callable for
generic inference but returns false for `decision`. The worker reports
`execution_failed` ("already claimed"); it may already have checked the budget
and resolved the provider, but it does not send the inference request or settle
that attempt. Do not treat this message as proof of a duplicate.

If the target worker lacks controller 1.2.0, also drain or stop every run
awaiting a 1.2.0 start or currently executing on 1.2.0. Keep 0097-0102 and
their data in place. A release without Decision support cannot load a catalog
entry that has no `models` array: before you roll back the images, give every
entry `"models": []` at least, or remove a Decision-only entry such as
`typesafe`. Remove other Decision catalog entries only after no new worker needs
them. The workload-identity (`foundry-wif`) Decision path has not been run
against the live service.

### Portal Auth Add-Ons

The shipped browser portal supports provider-based auth.

- default: `none`
- built-in optional providers: `entra`, `proxy`

Enable Entra for portal deployments with:

```bash
PORTAL_AUTH_PROVIDER=entra
PORTAL_AUTH_ENTRA_TENANT_ID=<tenant-id>
PORTAL_AUTH_ENTRA_CLIENT_ID=<client-id>
PORTAL_AUTHZ_ADMIN_GROUPS=admin1@contoso.com,admin2@contoso.com
PORTAL_AUTHZ_USER_GROUPS=user1@contoso.com,user2@contoso.com

# Per-user session ownership and sharing posture
AUTHZ_ENFORCE_OWNERSHIP=true
SESSIONS_DEFAULT_VISIBILITY=private
SESSIONS_SYSTEM_VISIBILITY=read
```

For now, `PORTAL_AUTHZ_ADMIN_GROUPS` and `PORTAL_AUTHZ_USER_GROUPS` are interpreted
as comma-delimited user email allowlists, not Entra group IDs.

For tenants that prefer to drive admission from Entra **app roles** instead of
an email allowlist, see the operator runbook at
[`docs/portal-entra-app-roles.md`](../deploy/entra-app-roles.md). The portal
matches the JWT `roles` claim by case-insensitive equality against exactly
two canonical values: `admin` and `user`. There is no override env var —
the setup script creates exactly these two roles, and extra granularity
belongs in new app roles checked explicitly in code.

> **Provisioning the Entra app registration.** PilotSwarm ships
> `deploy/scripts/auth/Setup-PortalAuth.ps1` to create (or append a
> redirect URI to) the Entra application backing the portal. It
> requires a `-ServiceTreeId` (operator-supplied) and supports two
> optional switches that align with the role-driven authz engine:
> `-CreateAppRoles` defines `admin` and `user` app roles on the
> application object (recommended for production stamps), and
> `-AssignmentRequired` flips the service principal to require explicit
> user/group assignment before any token is issued. `-AssignmentRequired`
> is OFF by default — in restricted tenants it can trip an AADSTS90094
> admin-consent prompt; the recommended production lockdown is
> `-CreateAppRoles` plus role assignments in Entra (the role
> assignment **is** the allowlist), with the portal engine's
> deny-by-default behavior. See
> `deploy/scripts/auth/README.md`,
> [`docs/portal-entra-app-roles.md`](../deploy/entra-app-roles.md), and
> the `pilotswarm-portal-app-reg` skill for full usage. For
> npm-orchestrator stamps, this is wired into the new-env flow by the
> `pilotswarm-npm-deployer` agent.

For deployments already protected by an identity-aware reverse proxy, use the
request-authenticated `proxy` provider. The default `jwt` mode verifies the
proxy's signed assertion, including issuer and audience:

```bash
PORTAL_AUTH_PROVIDER=proxy
PORTAL_AUTH_PROXY_MODE=jwt
PORTAL_AUTH_PROXY_JWKS_URL=https://access.example.com/cdn-cgi/access/certs
PORTAL_AUTH_PROXY_ISSUER=https://access.example.com
PORTAL_AUTH_PROXY_AUDIENCE=<application-audience>
# Optional; defaults to Cloudflare Access's assertion header.
# PORTAL_AUTH_PROXY_JWT_HEADER=cf-access-jwt-assertion
```

Claim names are configurable with `PORTAL_AUTH_PROXY_SUBJECT_CLAIM`,
`PORTAL_AUTH_PROXY_EMAIL_CLAIM`, `PORTAL_AUTH_PROXY_NAME_CLAIM`,
`PORTAL_AUTH_PROXY_ROLES_CLAIM`, and `PORTAL_AUTH_PROXY_GROUPS_CLAIM`.
Authorization still flows through the ordinary `PORTAL_AUTHZ_*` policy.

Unsigned header mode is only safe when the portal origin cannot be reached
except through the trusted proxy. It deliberately refuses startup without the
explicit acknowledgement:

```bash
PORTAL_AUTH_PROVIDER=proxy
PORTAL_AUTH_PROXY_MODE=header
PORTAL_AUTH_PROXY_TRUST_HEADERS=true
# Defaults: x-forwarded-user, x-forwarded-email,
# x-forwarded-preferred-username, x-forwarded-groups
```

Override those names with `PORTAL_AUTH_PROXY_SUBJECT_HEADER`,
`PORTAL_AUTH_PROXY_EMAIL_HEADER`, `PORTAL_AUTH_PROXY_NAME_HEADER`, and
`PORTAL_AUTH_PROXY_GROUPS_HEADER`. The proxy completes sign-in before the SPA
loads, so this provider has no browser-side PKCE flow or token cache.

Portal branding and sign-in copy come from `plugin.json.portal`, with
`plugin.json.portal.branding` used as a fallback when the portal plugin metadata does not
provide an override. Preferred portal metadata shape is nested under
`portal.branding`, `portal.ui`, and `portal.auth`; browser logo assets can be
supplied with `portal.branding.logoFile` and optional
`portal.branding.faviconFile`.

The provider can also be selected in plugin metadata:

```json
{
  "portal": {
    "auth": {
      "provider": "entra"
    }
  }
}
```

Selection precedence is:

1. `PORTAL_AUTH_PROVIDER`
2. `plugin.json.portal.auth.provider`
3. provider inference from provider-specific env vars
4. `none`

When the resolved provider is `none`, the portal still assigns a stable shared
identity to browser users: `provider=none`, `subject=unknown`, display name
`Unknown User`. All unauthenticated browser users in that no-auth deployment
therefore share the same Admin Console profile, GitHub Copilot key override,
profile settings, and session owner identity.

When `AUTHZ_ENFORCE_OWNERSHIP=true`, every session request is checked against
the authenticated principal's owner/share relationship. `private` sessions are
owner/admin only; `shared_read` and targeted read grants allow reads;
`shared_write` and targeted write grants allow reads and messages. Manage,
destroy, and share operations remain owner/admin only. Set
`SESSIONS_SYSTEM_VISIBILITY=admin` to hide system sessions from ordinary users.

`SESSIONS_DEFAULT_VISIBILITY` applies only to newly-created sessions. Migration
`0029` stamps existing sessions as `private`; before enabling enforcement on an
existing collaborative deployment, explicitly share the sessions that should
remain visible or keep enforcement disabled during the transition. See
[Access, sharing & security](../../user-guide/security-and-sharing.md).

## PostgreSQL Setup

### Worker Runtime Tuning

PilotSwarm deployments use environment variables for PostgreSQL pool sizing,
Duroxide runtime concurrency, and process-wide worker limits.

- `DUROXIDE_PG_POOL_MAX`
  Sets the `duroxide-pg` provider pool size. Default: `10`.
- `PILOTSWARM_CMS_PG_POOL_MAX`
  Sets the session catalog (`pg.Pool`) max size. Default: `3`.
- `PILOTSWARM_FACTS_PG_POOL_MAX`
  Sets the facts store (`pg.Pool`) max size. Default: `3`.
- `PILOTSWARM_ORCHESTRATION_CONCURRENCY`
  Sets Duroxide orchestration concurrency. Default: `2`.
- `PILOTSWARM_WORKER_CONCURRENCY`
  Sets Duroxide activity/worker concurrency. Default: `2`.
- `PILOTSWARM_TURN_TIMEOUT_MS`
  Sets the wall-clock cap for one Copilot turn across the worker deployment.
  Default: `1200000` (20 minutes). Set `0` to disable the cap. An explicit
  `PilotSwarmWorker({ turnTimeoutMs })` option takes precedence over the env var.
- `PILOTSWARM_COPILOT_CLIENT_IDLE_STOP_MS`
  Stops a pooled Copilot runtime (one `copilot` process per credential,
  transport and workspace root) after it has had no session and no
  short-lived user, such as a model list, for this many ms. The next session
  for that key starts a fresh runtime. Default: `30000`. `0` keeps idle
  runtimes. The value must be a whole number of milliseconds; anything else
  (`30s`, `1e3`, `-1`) logs a warning and uses the default. Values above
  `2147483647` (about 24.8 days) are capped there. The
  `PilotSwarmWorker({ copilotClientIdleStopMs })` option takes precedence. It
  is parsed the same way, except that a number is rounded down, and an
  invalid option falls back to the default, not to the env var.
- `PILOTSWARM_COPILOT_RUNTIME_OOM_SCORE_ADJ`
  Linux only. Gives each Copilot runtime the worker starts this
  `oom_score_adj`, a whole number from -999 to 1000. Unset by default: nothing
  is written. When memory runs out, the kernel's OOM killer kills the process
  with the highest memory use plus `oom_score_adj`/1000 of the memory limit.
  `1000` is the useful value: a killed runtime is replaced and its turns
  retry, while a killed worker drops every session. The score is written as
  the runtime starts, so the tools it starts afterwards inherit it. The
  worker's own score never changes. Limits:
  - It is a preference, not a guarantee.
  - Where the kernel kills a container's processes together
    (`memory.oom.group=1`, which Kubernetes 1.28+ sets on cgroup v2 unless the
    kubelet's `singleProcessOOMKill` is true), it does not help when the
    container reaches its own limit. When the whole node runs out, a runtime
    at `1000` can make the kernel pick the worker's container and kill all of
    it.
  - `-1000` (never kill) is refused. A value below the worker's own score is
    not written; when the worker cannot read its own score, only 0 or more is
    written. At startup the worker warns when the value is not above its own
    score, if it can read that score.
  - A killed runtime's turn is retried. A runtime killed again and again can
    repeat a turn and its side effects. The worker tries to kill the tool
    shells it last listed for a killed runtime, and the daemons in a shell's
    own process session or group when it can bind them. Some can still
    outlive it and run alongside the retry, for example a shell started just
    before the exit; see
    [the design](../../architecture/orchestration/design.md).
  - It does not cover the short runtimes that list models or write title
    summaries, tool handlers that run in the worker, workflow scripts the
    worker starts, or the optional regen distiller: they keep the worker's
    score. Only processes a runtime starts after the write inherit it. So a
    handler or workflow script that uses a lot of memory can make the kernel
    kill runtimes, again and again, instead of it. A tool a runtime started
    that uses a lot of memory is itself the likelier victim, which is a tool
    failure, not a runtime loss.
  - The worker writes only when `/proc` shows its own PID namespace. A failed
    write logs a warning (repeats are counted, not logged each time) and the
    runtime keeps its score.

  The `PilotSwarmWorker({ copilotRuntimeOomScoreAdj })` option takes
  precedence; `null` there means unset, without reading the env var.
  An invalid value logs a warning and sets nothing.
- Duroxide lock settings. Each has a matching `PilotSwarmWorker` option
  (`workerLockTimeoutMs`, `workerLockRenewalBufferMs`, `orchestratorLockTimeoutMs`,
  `orchestratorLockRenewalBufferMs`, `sessionLockTimeoutMs`,
  `sessionLockRenewalBufferMs`), which takes precedence over the env var.
  A running item renews its lock this many ms before the lock expires, so the
  renewal buffer is the longest stall (a blocked event loop, a paused
  database) it survives without losing the lock. An unset buffer defaults to
  75% of its lock timeout. Locks under 15 s renew at half their timeout and
  ignore the buffer.
  - `PILOTSWARM_WORKER_LOCK_TIMEOUT_MS`: activity lock timeout. Default: `10000`.
  - `PILOTSWARM_WORKER_LOCK_RENEWAL_BUFFER_MS`: activity lock renewal buffer.
  - `PILOTSWARM_ORCHESTRATOR_LOCK_TIMEOUT_MS`: orchestration lock timeout. Default: `60000`.
  - `PILOTSWARM_ORCHESTRATOR_LOCK_RENEWAL_BUFFER_MS`: orchestration lock renewal buffer. Default: `45000`.
  - `PILOTSWARM_SESSION_LOCK_TIMEOUT_MS`: session lock timeout. Default: duroxide's.
  - `PILOTSWARM_SESSION_LOCK_RENEWAL_BUFFER_MS`: session lock renewal buffer.

Example:

```bash
DUROXIDE_PG_POOL_MAX=10
PILOTSWARM_CMS_PG_POOL_MAX=3
PILOTSWARM_FACTS_PG_POOL_MAX=3
PILOTSWARM_ORCHESTRATION_CONCURRENCY=2
PILOTSWARM_WORKER_CONCURRENCY=2
PILOTSWARM_TURN_TIMEOUT_MS=1200000
PILOTSWARM_COPILOT_CLIENT_IDLE_STOP_MS=30000
PILOTSWARM_COPILOT_RUNTIME_OOM_SCORE_ADJ=1000
PILOTSWARM_WORKER_LOCK_TIMEOUT_MS=10000
PILOTSWARM_ORCHESTRATOR_LOCK_TIMEOUT_MS=60000
PILOTSWARM_ORCHESTRATOR_LOCK_RENEWAL_BUFFER_MS=45000
```

### Local Development

```bash
# Create database
createdb pilotswarm

# Connection string
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/pilotswarm
```

### Azure Database for PostgreSQL

```bash
DATABASE_URL=postgresql://user:password@myserver.postgres.database.azure.com:5432/postgres?sslmode=require
```

The runtime automatically handles SSL certificate validation for Azure-managed PostgreSQL (strips `sslmode` from the URL and configures `rejectUnauthorized: false`).

### Schema Initialization

Both the duroxide runtime and the session catalog (CMS) create their schemas automatically on first connection:

- **`duroxide`** schema — orchestration state, execution history, queues
- **`copilot_sessions`** schema — session records, event log

No manual migration needed.

### Database Reset

To wipe all state and start fresh:

```bash
npm run db:reset
# or
node --env-file=.env scripts/db-reset.js
```

## Single-Process Mode

The simplest setup — client and worker in the same process:

```typescript
import { PilotSwarmClient, PilotSwarmWorker, defineTool } from "pilotswarm-sdk";

const store = process.env.DATABASE_URL;

const worker = new PilotSwarmWorker({
    store,
});
await worker.start();

const client = new PilotSwarmClient({ store });
await client.start();

const session = await client.createSession({
    systemMessage: "You are a helpful assistant.",
});

// Must forward tools to co-located worker
worker.setSessionConfig(session.sessionId, { tools: [myTool] });

const response = await session.sendAndWait("Hello!");
```

This is great for development and testing. The worker runs LLM turns in-process.

> **Note:** the direct `{ store }` client construction shown here is appropriate only because client and worker are co-located in one trusted process. It is internal (worker/portal-host embedding and testing). Standalone client apps should use web mode — `new PilotSwarmClient({ apiUrl })` — as shown below.

## Separate Worker Process

For production, run workers as separate processes:

### Worker Process

```javascript
// worker.js
import { PilotSwarmWorker } from "pilotswarm-sdk";

const worker = new PilotSwarmWorker({
    store: process.env.DATABASE_URL,
    blobConnectionString: process.env.AZURE_STORAGE_CONNECTION_STRING,
    blobContainer: process.env.AZURE_STORAGE_CONTAINER || "copilot-sessions",
});

await worker.start();
console.log("Worker started, polling for orchestrations...");

// Graceful shutdown
process.on("SIGTERM", async () => {
    await worker.stop();
    process.exit(0);
});

// Block forever
await new Promise(() => {});
```

### Client Process

Client apps connect over the deployment's Web API (hosted by the portal server) — no database or storage credentials needed:

```javascript
// app.js
import { PilotSwarmClient } from "pilotswarm-sdk";

const client = new PilotSwarmClient({
    apiUrl: "https://portal.example.com",  // your deployment's portal URL
    // getAccessToken: async () => token,  // for auth-protected deployments
});
await client.start();

const session = await client.createSession();
await session.send("Monitor the API every 10 minutes");

// Client can exit — the worker will continue processing
console.log(`Session ${session.sessionId} is running on the worker`);
```

The client talks to the portal's [Web API](../../api/reference.md); the portal enqueues work into PostgreSQL, and workers poll and execute. Direct `{ store }` client construction (connecting straight to the database) still exists but is internal — for worker/portal-host embedding and internal testing only.

## Worker Options

```typescript
new PilotSwarmWorker({
    // Required
    store: string,           // PostgreSQL connection string
    githubToken: string,     // GitHub Copilot token

    // Optional
    logLevel: "info",        // "none" | "error" | "warning" | "info" | "debug" | "all"
    waitThreshold: 30,       // seconds — waits above this become durable timers
    workerNodeId: "pod-1",   // identifier for this worker (default: hostname)
    turnTimeoutMs: 1_200_000, // explicit override; 0 disables the cap
    copilotClientIdleStopMs: 30_000, // stop an unused pooled Copilot runtime after this long; 0 keeps it
    copilotRuntimeOomScoreAdj: 1000, // Linux: prefer Copilot runtimes over the worker as OOM victims; unset by default
    workflowScripts: { enabled: true },  // run workflow script states; on by default (env PILOTSWARM_WORKFLOW_SCRIPTS=0 turns them off)
    workflowStepKinds: "managed=agent,script,decision,spawn", // step kinds regular sessions may run; unset allows all (env PILOTSWARM_WORKFLOW_STEP_KINDS)
    userSessionSettings: { interaction: "isolated", stepKinds: "script" }, // restrict Run-as-me sessions; defaults match regular sessions (env PILOTSWARM_USER_SESSION_*)

    // Blob storage for session dehydration
    blobConnectionString: string,   // Azure Storage connection string
    blobContainer: string,          // container name (default: "copilot-sessions")

    // Schema isolation (for multi-tenant on same database)
    duroxideSchema: "ps_duroxide",      // orchestration schema (default: "ps_duroxide")
    cmsSchema: "copilot_sessions",       // session catalog schema (default: "copilot_sessions")
});
```

  PostgreSQL pool sizing and Duroxide concurrency are intentionally **not** part
  of `PilotSwarmWorkerOptions`; configure them with the env vars above. Turn
  timeout supports both layers: the explicit constructor option wins, then
  `PILOTSWARM_TURN_TIMEOUT_MS`, then the 20-minute SDK default. The idle
  runtime stop works the same way: `copilotClientIdleStopMs`, then
  `PILOTSWARM_COPILOT_CLIENT_IDLE_STOP_MS`, then 30 seconds.
  `copilotRuntimeOomScoreAdj` wins over
  `PILOTSWARM_COPILOT_RUNTIME_OOM_SCORE_ADJ`; with neither, nothing is written.

## Enhanced Facts & Knowledge Graph (optional)

By default the facts store is plain Postgres (`PgFactStore`) — every session gets
the `store_fact` / `read_facts` / `delete_fact` tools. Two **optional, independently
injected** providers extend this without changing the default:

- **EnhancedFactStore** — multi-signal retrieval (lexical + semantic + hybrid) plus
  a durable in-DB embedder, backed by a HorizonDB (preview) cluster with
  `pgvector` + `pg_textsearch` + `pg_durable`. Lights up `facts_search`,
  `facts_similar`, and an on-demand `search_skills` tool.
- **GraphStore** — an open knowledge graph (Apache AGE) for entities/edges with
  fact-`scopeKey` evidence anchors. Lights up the graph read tools
  (`graph_search_nodes` / `graph_search_edges` / `graph_neighbourhood`) plus a
  harvester-only crawl-queue + graph-write surface.

The two axes are orthogonal: enhanced-facts works without a graph, and a graph
works over a base fact store (you get graph tools but no search tools). Graph
tools key off **graph presence alone** (`graphDatabaseUrl` set), never the facts
capability.

```typescript
new PilotSwarmWorker({
    store: process.env.DATABASE_URL,

    // ── EnhancedFactStore (optional) ──
    // Setting enhancedFactsDatabaseUrl alone constructs the enhanced provider
    // (factsProvider inferred "horizon"). Resolution for the facts URL is
    // enhancedFactsDatabaseUrl ?? cmsFactsDatabaseUrl ?? store.
    enhancedFactsDatabaseUrl: process.env.HORIZON_DATABASE_URL,
    factsProvider: "horizon",            // optional; inferred when the URL is set
    enhancedFactsSchema: "horizon_facts", // default: "horizon_facts"
    horizonEmbed: {                       // optional; omit ⇒ lexical-only search
        url: process.env.HORIZON_EMBED_URL,
        model: process.env.HORIZON_EMBED_MODEL,
        dim: Number(process.env.HORIZON_EMBED_DIM),
        apiKey: process.env.HORIZON_EMBED_API_KEY,
    },

    // ── GraphStore (optional, opt-in) ──
    // Unset ⇒ no graph, no graph tools. May reuse the enhanced facts URL.
    graphDatabaseUrl: process.env.HORIZON_GRAPH_DATABASE_URL,
    graphSchema: "horizon_graph",         // AGE graph name; default: "horizon_graph"
    graphRegistrySchema: "horizon_graph_registry", // sidecar schema; default: `${graphSchema}_registry`
    graphNamespaceCacheTtlMs: 60000,       // namespace-list cache; 0 disables
});
```

> **Schema-collision guard.** Apache AGE creates a Postgres schema named after the
> graph. When `graphDatabaseUrl` is the **same** database as the facts store, the
> `graphSchema` MUST differ from the facts schema — the worker fails fast at start
> if they collide. The defaults (`horizon_facts` vs `horizon_graph`) are already
  > distinct. The graph namespace registry is a separate relational sidecar schema
  > (`graphRegistrySchema` / `HORIZON_GRAPH_REGISTRY_SCHEMA`) and must also differ
  > from the AGE graph name. By default it is `${graphSchema}_registry`.

> **Env shortcut.** The shipped worker entrypoints (the CLI/portal embedded worker
> and the standalone K8s worker) wire all of the above from the canonical
> `HORIZON_*` env vars via the SDK helper `horizonConfigFromEnv()`. Custom apps can
> use the same one-liner — it returns `{}` when `HORIZON_DATABASE_URL` is unset, so
> default deployments are unaffected:
>
> ```typescript
> import { PilotSwarmWorker, horizonConfigFromEnv } from "pilotswarm-sdk";
>
> const worker = new PilotSwarmWorker({
>     store: process.env.DATABASE_URL,
>     githubToken: process.env.GITHUB_TOKEN,
>     ...horizonConfigFromEnv(), // HORIZON_DATABASE_URL / _GRAPH_DATABASE_URL / _EMBED_* / _*_SCHEMA
> });
> ```
>
> See [`.env.horizondb.example`](../../../.env.horizondb.example) for the full list of `HORIZON_*` vars.

**Direct-mode (internal) clients** and management clients embedded next to the
worker must resolve the **same** facts target as the worker, or session cleanup
hits the wrong database. Pass the matching fields (web-mode `{ apiUrl }` clients
need none of this — the portal host resolves it server-side):

```typescript
new PilotSwarmClient({
    store: process.env.DATABASE_URL,
    enhancedFactsDatabaseUrl: process.env.HORIZON_DATABASE_URL, // match the worker
    factsProvider: "horizon",
    enhancedFactsSchema: "horizon_facts",
});
```

To run a `crawler: true` ingestion agent continuously as its own service over a
shared HorizonDB, see [Deploying a Knowledge Harvester](../deploy/harvester.md).

### Role-based tool exposure

Which enhanced/graph tools a session sees is the cross product of capability,
graph presence, and **session role** (`agentIdentity`):

| Tool group | Who gets it | Gated on |
|------------|-------------|----------|
| `store_fact` / `read_facts` / `delete_fact` | every session | always |
| `facts_search` / `facts_similar` | every reader (incl. `agent-tuner`) | enhanced + `capabilities.search` |
| `search_skills` | every reader **except `facts-manager`** (it owns the namespace) | enhanced + `capabilities.search` |
| `graph_search_nodes` / `graph_search_edges` / `graph_neighbourhood` | every reader | `graphDatabaseUrl` set |
| `graph_stats` (read-only) | `facts-manager` + `agent-tuner` | `graphDatabaseUrl` set |
| crawl queue + `graph_remove_evidence` + namespace archive | app **crawler role** + `facts-manager` (dormant) | `graphDatabaseUrl` set |
| `graph_upsert_*` / `graph_merge_nodes` / `graph_delete_*` | every non-tuner session | `graphDatabaseUrl` set |

`agent-tuner` is **strictly read-only**: it gets every read tool (including
`graph_stats`) but never a write, delete, crawl, or mutating control tool — even
if a stale config sets the crawler/legacy harvester flag. See [Facts Table](../../architecture/facts.md) for
the full capability/role model and the crawler crawl protocol.

## Client Options

### Web Mode (supported)

Client applications connect to a deployment's [Web API](../../api/reference.md)
(hosted by the portal server) and need no database or storage credentials:

```typescript
new PilotSwarmClient({
    // Required
    apiUrl: "https://portal.example.com",  // portal Web API base URL

    // Optional
    getAccessToken: async () => token,     // bearer-token supplier for authenticated deployments
});
```

`PilotSwarmManagementClient` accepts the same options. Session handles keep the
same programming model (`send` / `wait` / `sendAndWait` / `on` / `getMessages` /
`getInfo` / `destroy`); model-listing methods are async in web mode, so always
`await` them.

### Direct Mode (internal)

Direct `{ store }` construction connects straight to PostgreSQL. It is internal —
for worker/portal-host embedding and internal testing only, not for client apps:

```typescript
new PilotSwarmClient({
    // Required
    store: string,            // PostgreSQL connection string

    // Optional
    blobEnabled: false,       // enable session dehydration across nodes
    waitThreshold: 30,        // seconds — passed to orchestration
    dehydrateThreshold: 10,   // seconds — waits above this trigger dehydration
    dehydrateOnIdle: 120,     // seconds to wait before dehydrating idle sessions
    dehydrateOnInputRequired: 60, // seconds to wait before dehydrating on user input

    // Schema isolation (must match worker)
    duroxideSchema: "ps_duroxide",      // default: "ps_duroxide"
    cmsSchema: "copilot_sessions",       // default: "copilot_sessions"
});
```

## Azure Blob Storage

Session dehydration stores the full LLM conversation history in blob storage, allowing sessions to move between worker nodes. Without it, sessions are pinned to a single worker.

### Setup

1. Create an Azure Storage Account
2. Create a container (e.g., `copilot-sessions`)
3. Get the connection string from the Azure Portal

```bash
AZURE_STORAGE_CONNECTION_STRING="DefaultEndpointsProtocol=https;AccountName=mystorageaccount;AccountKey=...;EndpointSuffix=core.windows.net"
AZURE_STORAGE_CONTAINER=copilot-sessions
```

### How It Works

When a session needs to wait (durable timer) or goes idle:

1. **Dehydrate** — serialize the full conversation to a blob
2. **Release** — the worker drops the in-memory session
3. **Timer fires** — any available worker picks up the job
4. **Hydrate** — download the blob, reconstruct the session
5. **Continue** — resume the LLM turn with full context

This enables true multi-node scaling — sessions can migrate between workers transparently.

## LLM Provider Configuration

The model catalog describes provider types, models, and capabilities. Runtime
provider instances hold credentials and are created through management APIs or
**Admin Console → Model Providers**. New configuration should not put runtime
credentials or session defaults in the static catalog; credential-bearing
catalog entries are accepted only as a legacy bootstrap source during the
transition.

For a personal GitHub Copilot credential, open the Admin Console and choose
**Add GitHub Copilot provider**. The provider is private to its
owner. An administrator may separately allow system sessions to use their own
personal provider, but that machinery grant never makes it available to other
users. Administrators can also create shared providers for ordinary cluster
use.

When a personal provider credential expires, use **Update Key** on that
provider instead of deleting or replacing it. The update changes only the
write-only credential; the provider identity, defaults, routing references,
and usage ledger remain unchanged.

The same page owns independent routing settings:

- **My Session Default**: shared providers plus the current user's own.
- **Cluster Session Default**: shared providers only; administrator-managed.
- **System Session Default**: shared providers plus the current administrator's
  system-enabled personal providers.
- **System Agent Overrides**: persistent per-agent choices; changing one uses a
  durable model switch, while restart remains a separate session action.

Changing ordinary defaults affects future sessions only. Changing the system
default can optionally Complete, Terminate, or Hard Delete & Restart existing
inheriting system sessions; per-agent overrides are excluded.

```bash
# Get a GitHub token (easiest path)
gh auth token
```

Credentials are write-only: provider reads, defaults reads, logs, and selector
view models never return them. Browser and terminal password drafts are cleared
on save and cancel; the native UI also removes its draft before awaiting the
provider create or credential-update request.

### Request Format (`wireApi`)

`wireApi` picks the request format for an OpenAI-shaped endpoint:
`"completions"` (Chat Completions) or `"responses"` (the Responses API). Set
it on a provider entry, on a model entry, or both. Only `openai`,
`openai-proxy`, `azure`, and `foundry-wif` types accept it.

Which value a model gets:

```
1. The model's own wireApi, if set
2. Else the provider's wireApi, if set
3. Else none is sent, and the Copilot SDK uses Chat Completions
```

Example: Azure GPT-5.6 needs Responses when a turn has tools and reasoning
together. GPT-5.4 models under the same provider stay on Chat Completions:

```json
{
  "id": "azure-openai",
  "type": "azure",
  "baseUrl": "https://my-resource.openai.azure.com/openai",
  "models": [
    { "name": "gpt-5.6", "wireApi": "responses" },
    { "name": "gpt-5.4" }
  ]
}
```

The value follows shared and personal provider instances of the type. The
catalog is checked when it loads. A `wireApi` other than `"completions"` or
`"responses"`, or one on a `github`, `anthropic` or `anthropic-wif` model,
fails the load with an error that names the `provider:model`. A hot reload
that fails this way keeps the previous catalog.

### Request Headers (`headers`)

`headers` adds fixed HTTP headers to every model request a provider sends.
Use it for an endpoint that needs a header besides the credential, such as an
integration id or an API-gateway routing header:

```json
{
  "id": "gateway",
  "type": "openai",
  "baseUrl": "https://gateway.example.com/v1",
  "wireApi": "completions",
  "headers": { "X-Gateway-Route": "inference" },
  "models": [{ "name": "example-model" }]
}
```

Set it on the provider entry only. Every shared and personal instance of the
type sends the same headers, and an instance cannot add or change them.

Header values are sent exactly as written. They are not for secrets:

```
1. A personal instance may set its own baseUrl
2. The type's headers go to that baseUrl with every request
3. So a secret in a header would reach a host the instance owner chose
```

For the same reason the catalog load refuses:

- an `env:` reference as a value
- a credential header: `Authorization`, `Proxy-Authorization`, `api-key`,
  `x-api-key`. The credential comes from `apiKey`, the instance, or workload
  identity.
- a header the HTTP client sets: `Host`, `Content-Length`, `Content-Type`,
  `Transfer-Encoding`, `Connection`
- an invalid header name, the same name twice in a different case, or a value
  that is not a single-line string
- `headers` on a `github` provider. The native Copilot transport takes no
  provider config.

The error names the provider. A hot reload that fails this way keeps the
previous catalog.

`openai`, `openai-proxy`, `azure`, `foundry-wif`, `anthropic` and
`anthropic-wif` providers all accept `headers`.

### Tool Catalog Overflow (`toolCatalog`)

Overflow dispatch is **off by default**. A cluster operator can opt a model
entry into typed dispatch after validating that endpoint's protocol and schema
support. This is independent of model routing and deployment naming:

```json
{
  "name": "gpt-5.4",
  "wireApi": "completions",
  "toolCatalog": {
    "maxDeclarations": 128,
    "overflowStrategy": "typed-dispatch"
  }
}
```

Omit `toolCatalog` to disable dispatch. The checked-in example explicitly opts
one sample model in; it does not change a deployment's private runtime catalog.
This capability belongs on a model in the provider-type catalog, not in an
environment flag, session prompt, or hard-coded model allowlist. Shared and
personal instances inherit the type's model settings. Use separate catalog
types when endpoints need different validated policies.

Only `openai`, `openai-proxy`, `azure`, and `foundry-wif` Chat Completions paths
support this strategy. Native GitHub/Anthropic paths and models resolving to Responses
reject the opt-in at catalog load. `maxDeclarations` must be a positive safe
integer and `overflowStrategy` must be `typed-dispatch`; invalid objects and
unknown keys fail the catalog load. No provider-level default is inferred.

The adapter checks the selected model and endpoint for each session request.
It groups eligible function tools only when the outgoing declarations, including
runtime-added tools, exceed the configured limit. At or below the limit there
is no grouping or response buffering. Canonical tool names, arguments and call
IDs are restored before ordinary permissions, hooks, telemetry and handlers.
Strict or unsupported schemas are retained directly; if the catalog cannot
fit safely, the request fails before transport rather than dropping tools.

Grouping adds no model call or agent hop, but it does not reduce the schema's
token footprint and streamed tool-call fragments wait until complete. Enable
only after provider acceptance/quality validation. Model switches and cold
resume re-resolve the policy; a missing session/model match leaves dispatch off.
Reload/rebuild the registry after changing the catalog, using the deployment's
existing reload or rollout path. No new database migration or runtime provider
row rewrite is required by this field.

### GPT-6 Astra through GitHub Copilot

The shared `github-copilot` type includes `gpt-6-astra`. Existing personal and
shared instances inherit its models without rewriting provider rows, rotating
credentials, or changing session defaults. Each user's Copilot entitlement and
organization model policy still apply; a catalog entry does not grant access.

Capabilities verified against the authenticated Copilot model catalog and CLI
on 2026-09-04:

- Reasoning: `low`, `medium` (default), `high`, `xhigh`, `max`.
- Context tiers: `default` (272,000 prompt tokens) and `long_context` (872,000).
- Maximum total window: 1,000,000 tokens, with up to 128,000 output tokens.

`contextWindowSizes` contains the usable prompt budgets reported by
`session.usage_info.tokenLimit`, not the full input-plus-output window.
Both default/medium and extended/max completed a real inference check.
Copilot's picker-only `supportedReasoningEfforts` field omitted `max`, but its
capability record and an actual inference confirmed support. No additional
Astra variant was advertised. Availability announcement:
[GitHub Copilot changelog](https://github.blog/changelog/2026-09-04-gpt-6-astra-is-generally-available-in-github-copilot/).

### Providers With No Key: Workload Identity

Provider types declared `anthropic-wif` or `foundry-wif` store no credential.
The worker authenticates as itself using workload identity. Nothing is stored
in the database, so there is no key to rotate and none to leak.

For Azure AI Foundry's OpenAI-compatible endpoint, declare `foundry-wif` with
the account's `/openai/v1` data-plane URL:

```json
{
  "id": "azure-foundry-wif",
  "type": "foundry-wif",
  "baseUrl": "https://example-foundry.cognitiveservices.azure.com/openai/v1",
  "models": [
    { "name": "gpt-5.6", "wireApi": "responses" },
    { "name": "gpt-5.4" }
  ]
}
```

The worker obtains an Entra token for
`https://cognitiveservices.azure.com/.default` through
`DefaultAzureCredential`. Grant its managed identity the **Cognitive Services
OpenAI User** role on the Foundry account. In AKS workload-identity
deployments, add the normal Azure workload-identity pod label and service
account annotation, and configure the managed identity's federated credential.

For Anthropic, the worker exchanges an identity token its platform issues for
a short-lived Anthropic access token:

Declare the type in the model catalog with no `apiKey`:

```json
{
  "id": "anthropic-wif",
  "type": "anthropic-wif",
  "baseUrl": "https://api.anthropic.com",
  "models": [{ "name": "claude-opus-5" }]
}
```

In **Admin Console → Model Providers** the type appears in the Add provider
list like any other. It asks for no key: where the API key field would be, it
says *Use the Workload Identity configured in the worker*. **Update Key** is
not offered on such a provider, and the server refuses a key update on one —
there is no stored key to replace, so what changes instead is the worker's own
identity configuration.

Such a provider is always **shared**, and a personal one is refused. A personal
provider exists to run on its owner's own credentials; this type has none and
runs on the worker's, which belongs to the organization. A personal one would
spend the cluster's own account under a name no administrator can cap, hold or
delete, because a personal provider answers only to its owner.

The worker reads that configuration from its environment. These name the
federation rule, the organization, and the service account the minted token
acts as:

| Variable | Meaning |
|---|---|
| `ANTHROPIC_FEDERATION_RULE_ID` | The federation rule to evaluate (`fdrl_…`) |
| `ANTHROPIC_ORGANIZATION_ID` | The Anthropic organization (UUID) |
| `ANTHROPIC_SERVICE_ACCOUNT_ID` | The service account the token acts as (`svac_…`) |
| `ANTHROPIC_WORKSPACE_ID` | Required only when the rule spans several workspaces |

The identity token itself comes from whichever of these the platform provides,
in this order:

1. `ANTHROPIC_IDENTITY_TOKEN` — the JWT itself.
2. `ANTHROPIC_IDENTITY_TOKEN_FILE` — a file holding it, re-read on every
   exchange so a token that rotates on disk is always current.
3. `AZURE_FEDERATED_TOKEN_FILE` with `AZURE_TENANT_ID` — a Kubernetes-projected
   token, which Microsoft Entra ID does not accept as an assertion for anyone
   but itself. The worker redeems it at Entra first and presents the result.
   The identity claimed defaults to the injected `AZURE_CLIENT_ID`, and the
   audience to that identity's own id; override either with
   `ANTHROPIC_WIF_AZURE_CLIENT_ID` or `ANTHROPIC_WIF_AZURE_SCOPE` when the rule
   names a different identity or a separate audience registration.

A token is cached until shortly before it expires and minted once per worker
however many sessions are running, because the callback that supplies it is
invoked before every outbound request. No token is trusted for more than an
hour however long it claims to be valid: nothing tells a worker that a
credential was revoked, and the only symptom would be requests failing until
the token aged out on its own. A worker missing any required variable says
which one at session creation, rather than failing the first turn with an
authentication error.

The exchange itself goes to `https://api.anthropic.com` unless
`ANTHROPIC_WIF_TOKEN_URL` (or, failing that, `ANTHROPIC_BASE_URL`) says
otherwise. The assertion posted there is a signed identity token, so a
deployment that repoints `ANTHROPIC_BASE_URL` at a gateway for unrelated
reasons should pin the exchange back with `ANTHROPIC_WIF_TOKEN_URL`.

### Legacy Per-User GitHub Copilot Key

The profile-key management APIs remain during the migration window for rollback
and adoption tooling. They are not the current Admin Console experience and new
deployments should create personal runtime providers instead. A deployment may
still consume `GITHUB_TOKEN` or legacy key material through its compatibility
bootstrap path, but it should translate that material into provider/default
desired state rather than maintain a second long-lived configuration source.

## npm Scripts

| Script | Description |
|--------|-------------|
| `npm run build` | Compile TypeScript |
| `npm run dev` | Watch mode compilation |
| `npm test` | Run test suite |
| `npm run chat` | Interactive chat (single-process) |
| `npm run portal:start` | Full portal with embedded workers |
| `./scripts/portal-start.sh remote` | Client-only portal against a remote deployment (`.env.remote`) |
| `npm run worker` | Headless worker process |
| `npm run db:reset` | Reset database schemas |

## Workflow scripts

Workflows are always on, on the portal, every worker and the MCP server; they
need no setting. Script nodes are on by default: a workflow's script states
run as processes on the worker, on its Node with the permission model (file
access limited to the script's own folder, no child processes; the network is
not limited, and on Node 26 the runner grants it with `--allow-net`). See
[Durable workflows](../building/workflow-sessions.md). A script can reach
whatever the worker can, so anyone who can save and start a Workflow
Definition can run such code. Leave scripts on only where everyone who can do
that is trusted with the worker's network, or where script execution is
isolated by other means; otherwise set `PILOTSWARM_WORKFLOW_SCRIPTS=0` on the
workers, the portal and the MCP server. Blocking the metadata address alone
is not enough.

| Variable | Default | Effect |
|---|---|---|
| `PILOTSWARM_WORKFLOW_SCRIPTS` | on | An opt-out. Unset or empty: script states run on this worker. `0`, `false`, `no` or `off` turns them off; `1`, `true` or `yes` keeps them on; any other value keeps them on, with one startup warning. The `workflowScripts.enabled` option wins. Off, a definition with a script node is refused at save and Start (`WORKFLOW_SCRIPTS_DISABLED`). Set the same value on the portal and the MCP server, so a person's save or Start is checked there. |
| `PILOTSWARM_WORKFLOW_STEP_KINDS` | unset (every kind) | The Workflow step kinds regular sessions may run. Format: `managed=kind,kind`. Kinds: `agent`, `script`, `decision`, `spawn`; control states (choice, parallel, request, wait, terminal) are never limited. Example: `managed=agent,script,decision,spawn`. The Run-as-me mode is not set here: naming `user` stops startup; use `PILOTSWARM_USER_SESSION_WORKFLOWS` and `PILOTSWARM_USER_SESSION_STEP_KINDS`. A step kind the policy forbids is refused when a session saves, tests or starts a definition, and again before the step starts (`WORKFLOW_STEP_KIND_NOT_ALLOWED`, naming the kind and the mode), so an older definition cannot bypass it. Other gates, such as `PILOTSWARM_WORKFLOW_SCRIPTS`, still apply. A malformed value, a blank or whitespace-only one included, stops the worker, portal or MCP server at startup (`WORKFLOW_STEP_KINDS_INVALID`). Each worker checks the current value again before a step's effect starts and on each retry. Drain every worker that does not enforce it (an older image) before you rely on a tighter value. The `workflowStepKinds` option wins. Set the same value on the workers, the portal and the MCP server. |
| `PILOTSWARM_USER_SESSION_INTERACTION` | `open` | Whether a session may interact with a session whose identity binding differs (a regular session and a Run-as-me session, or two different people's Run-as-me sessions): messages and replies, agent messages, control, inspection, artifacts, canvases and the Workflow bridge. `isolated` refuses them (`IDENTITY_SESSION_DENIED`); `open` allows them. A session whose identity cannot be read is always refused. Owner-only rules, token isolation, binding inheritance and the rule against mixed trees do not change. |
| `PILOTSWARM_USER_SESSION_WORKFLOWS` | `true` | `true` lets Run-as-me sessions use Workflows. `false` removes the Workflow tools and prompt section from them. |
| `PILOTSWARM_USER_SESSION_STEP_KINDS` | `script,agent` | The Workflow step kinds a Run-as-me session may run, as a comma list of `script` and `agent`. Decision and spawn steps never run in a Run-as-me session. Applies only when `PILOTSWARM_USER_SESSION_WORKFLOWS=true`. |
| `PILOTSWARM_USER_SESSION_CANVAS` | `true` | `false` removes the canvas tools from Run-as-me sessions. |
| `PILOTSWARM_USER_SESSION_CANVAS_SCRIPTS` | `true` | `true` lets a Run-as-me tree's canvas pages run their own scripts in the portal. `false` renders them as static pages. |
| `PILOTSWARM_WORKFLOW_TEST_MODE` | off | Exactly `on` turns test mode on: the `update_workflow` operations `test`, `test_respond` and `test_advance`, test runs in reads, and test controls in the portal. Unset, empty or any other value: off. A session's Workflow Definition tests (`workflow_definition` `test`) run on every deployment without it. See [Durable workflows](../building/workflow-sessions.md). |
| `PILOTSWARM_IDENTITY_SESSIONS` | off | `1` or `true` lets an authenticated person create identity sessions (`createSession` with `identityMode: "user"`): bound to the creator's identity for good, always private, never shared, reachable only by their owner and from their own session tree. Off: creating one is refused (`IDENTITY_SESSIONS_DISABLED`) and existing identity sessions do not run; their isolation applies either way. In an identity session tree, `store_fact`, `read_facts` and `delete_fact` work inside the tree when the fact store keeps the tree's facts private (PostgreSQL); otherwise they, the graph tools and `search_skills` refuse with `IDENTITY_FACTS_DISABLED`. Upgrading: see [Run-as-me facts upgrade](#run-as-me-facts-upgrade). |
| `PILOTSWARM_IDENTITY_TOKEN_TENANT_ID` | none (required for user tokens) | The Entra tenant whose access tokens an identity session's owner may hand over, as a lowercase GUID (for example `00000000-0000-0000-0000-000000000000`). Read by the portal's token validator. Missing or malformed: every token route answers `503 IDENTITY_TOKEN_PROFILE_UNCONFIGURED` ("User tokens are not configured."). |
| `PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID` | none (required for user tokens) | The full client ID of the app registration that requests the owner's token, as a lowercase GUID. A token issued to any other client is refused. Missing or malformed: as for the tenant. |
| `PILOTSWARM_IDENTITY_TOKEN_RESOURCES` | none (required for user tokens) | JSON `{key: {displayName, resource, audiences?}}`: every resource a tool may ask the owner's token for. There are no built-in resources. `key` is lowercase (`[a-z][a-z0-9_-]{0,31}`); `resource` is the Entra resource (for example `api://example-api`); `audiences` lists the token audiences accepted for it (default: the resource itself); `displayName` is what the Allow prompt and Connected sessions show (default: the key). The scope is always `<resource>/.default` and cannot be named. A tool names a resource by its audience; an audience no resource lists refuses with `IDENTITY_TOKEN_RESOURCE_UNKNOWN`. Malformed JSON or an invalid entry refuses with `IDENTITY_TOKEN_RESOURCE_INVALID`. Example: `{"example-api":{"displayName":"Example API","resource":"api://example-api"}}`. Set the same value on the portal and the workers. |
| `PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER` | none | The data-key wrapper for user tokens. Only `key-vault` is accepted; any other value refuses with `IDENTITY_TOKEN_KEY_PROVIDER_REFUSED`. Unset: no key provider, so no token is stored or handed over. |
| `PILOTSWARM_IDENTITY_TOKEN_LIVE` | off | The live switch. Only exactly `1` lets the `key-vault` provider seal or open a token; otherwise it refuses with `IDENTITY_TOKEN_LIVE_DISABLED`. Leave it unset until the deployment is approved for live user tokens. |
| `PILOTSWARM_IDENTITY_TOKEN_KEY_VAULT_HOST` | none (required for `key-vault`) | The Key Vault host of the wrapping key, for example `<vault-name>.vault.azure.net`. |
| `PILOTSWARM_IDENTITY_TOKEN_KEY_NAME` | none (required for `key-vault`) | The wrapping key's name in that vault, for example `<key-name>`. |
| `PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS` | none (required for `key-vault`) | A comma-separated allowlist of the key versions (32 lowercase hex characters each) that may wrap or unwrap. Every entry must be a valid version: an empty entry (for example a trailing comma) or any other malformed entry refuses the whole setting. Keep a retired version listed until no stored token uses it. |
| `PILOTSWARM_IDENTITY_TOKEN_KEY_ID` | none (required for `key-vault`) | The active key, as `https://<vault-name>.vault.azure.net/keys/<key-name>/<version>`. Its host, name and version must match the three settings above. An unwrap answer for another key is refused. |
| `PILOTSWARM_IDENTITY_PORTAL_VAULT_CLIENT_ID` | none (required for `key-vault`) | The client ID (lowercase GUID) of the portal's dedicated vault identity. Set it on the portal and the workers. |
| `PILOTSWARM_IDENTITY_WORKER_VAULT_CLIENT_ID` | none (required for `key-vault`) | The client ID (lowercase GUID) of the workers' dedicated vault identity. Set it on the portal and the workers. |
| `PILOTSWARM_IDENTITY_VAULT_CLIENT_ID` | none (required for `key-vault`) | This process's own vault identity: the portal's or the worker's client ID from the two settings above. It must equal the projected workload identity (`AZURE_CLIENT_ID`); the provider never falls back to another identity. The projected tenant (`AZURE_TENANT_ID`) must be a canonical GUID (`8-4-4-4-12` hex). |
| `PILOTSWARM_IDENTITY_TOOL_AUDIT` | `off` | `on` writes one `identity_tool_calls` row (migration 0121) for every tool call made as the user in a Run-as-me session (every tool that declares `identityCredential: "user"`): chat calls, agent-step sessions and Workflow script steps. The trusted delegate writes it: an `attempt` row before the send (if it cannot be written, nothing is sent), settled after; a refused call gets one row with its code. No token, header, argument or result is stored. `on` with no audit table in the catalog gives no user-token delegation (`IDENTITY_AUDIT_UNAVAILABLE`), so such calls refuse. Unset or `off`: no row for any source; only the services' own logs and the worker's `[identity] ...` log line remain. Any other value, a blank one included, stops the worker at startup (`IDENTITY_TOOL_AUDIT_INVALID`). The `identityToolAudit` worker option wins. |
| `PILOTSWARM_WORKER_SHUTDOWN_GRACE_MS` | `15000` | A worker's shutdown waits for its runtime to drain (`PILOTSWARM_WORKER_SHUTDOWN_TIMEOUT_MS`, 60 s by default), then this long for the release of its sessions and the closes; a step still waiting then is left behind and the process exits. |
| `PILOTSWARM_PORTAL_SHUTDOWN_TIMEOUT_MS` | `20000` | The portal's whole shutdown ends within this. Unset with embedded workers: their own budget (`PILOTSWARM_WORKER_SHUTDOWN_TIMEOUT_MS` plus `PILOTSWARM_WORKER_SHUTDOWN_GRACE_MS`) plus 5 s. |

The `PILOTSWARM_USER_SESSION_*` settings apply only to Run-as-me sessions; regular sessions are not affected. The defaults match regular sessions; set them to restrict Run-as-me sessions. Facts are not a setting: they stay off in Run-as-me trees. Each setting has a matching `userSessionSettings` option on the worker and the portal, which wins over the variable. Any other variable name that starts with `PILOTSWARM_USER_SESSION_`, an unknown option key, or a bad value stops startup (`USER_SESSION_SETTINGS_INVALID`). Set the same values on the workers, the portal and the MCP server.

The user-token settings are checked as one profile wherever a token is used:
the live switch, the key provider, the tenant and client, the key pins and
this process's vault identity. The portal checks them on every token submit,
before it reads the request, calls the vault or writes a handoff. The worker
checks them when it sets up user-token delegation, on every `userFetch` call,
and on every broker request, also when a stored token would answer it. Any
missing or invalid setting refuses with no seal, unwrap or call to the
resource. The portal also requires its Entra sign-in
tenant (`PORTAL_AUTH_ENTRA_TENANT_ID`) to equal
`PILOTSWARM_IDENTITY_TOKEN_TENANT_ID`; otherwise a submit refuses with
`503 IDENTITY_TOKEN_PORTAL_TENANT_MISMATCH` ("User tokens are not
configured.").

The owner's browser asks Entra for a token for one resource, with the scope
`<resource>/.default`; the resource is the one in `PILOTSWARM_IDENTITY_TOKEN_RESOURCES`
whose audience the tool named. The
token carries whatever delegated permissions the app registration's tenant
consent grants, write permissions included: that consent is the only scope
gate. The server keeps no scope allow-list or deny-list and does not narrow
scopes. It checks that the token is for the signed-in owner, issued to the
configured client in the configured tenant, and that its audience is the
configured resource; it refuses an application token (any `roles` claim, or
`idtyp` `app`).

Where the token may be sent is the hosting application's policy, not the
SDK's. A tool that declares `identityCredential: "user"` calls
`ctx.userFetch({ audience, describe }, url, init)`; the tool itself checks
its host allow-list and request rules before that call. The SDK applies only
transport hygiene: https only, no user name, password or port in the URL,
redirects refused (the token is never forwarded), no `Authorization`,
`Proxy-Authorization`, `Cookie` or method-override header from the tool, a
response size cap (16 MiB) and a timeout (60 s), and an optional per-session
rate limit (`init.rateLimit`, refused with `IDENTITY_RATE_LIMITED` and a
retry-after time). A tool that declares `identityCredential: "stamp"` uses
the deployment's own credential and is refused in a Run-as-me session.

User-token storage migrations are forward-only. Every token write and every
revoke or eviction locks the tree's generation row first (migration 0114).
Migration 0115 refuses a request, handoff or token row from a writer built
before that order: the insert fails at once with
`IDENTITY_TOKEN_WRITER_OUTDATED` and its transaction rolls back, so an older
writer's token insert does not go on to take locks in the old order. A worker from this release treats
`IDENTITY_TOKEN_WRITER_OUTDATED` as final: it returns no token, not even a
stored one.

Migration 0117 fences the token rows to this release. Request, handoff,
token and waiting rows are under forced row security: a connection sees or
writes them only after it sets `pilotswarm.identity_epoch` to this release's
value, which the session catalog does on every connection before the pool
hands it out. A process built before 0117 sets nothing, so during a rollout
overlap or after a binary rollback it finds no stored token, request or
handoff, and every token write it tries is refused: its Run-as-me requests fail
closed. 0117 also moves every tree to a new generation once, so a lease taken
before the upgrade is never current again; each Run-as-me session asks its
owner to approve once more after the upgrade. A revoke from an older process
still invalidates the tree, and a session delete from an older process also
removes the tree's token rows.

An older process's revoke sweep cannot see the fenced rows, so it removes
none. Migration 0118 keeps the owner's sweep marker unchanged for a writer
that lacks the epoch and is subject to row security, so the revoke status
stays `revoking` instead of reporting `revoked` while encrypted rows remain.
Those rows are never served, because the revoke moved a generation; the next
sweep from this release (the owner's next revoke-status request) or expiry
removes them, and only then does the status become `revoked`.

The portal and worker Deployments use the `Recreate` strategy: each stops its
old pods before it starts new ones, so an old and a new pod of the same
Deployment never run together. Expect a short outage of that component on
every rollout. Migrations run when the catalog starts. 0114, 0115, 0117 and
0118 lock the token tables `NOWAIT`: while live token traffic holds one, the
migration fails at once instead of queueing behind it, and the migrator rolls
it back and retries it every 500 ms for up to one minute before start-up
fails. `NOWAIT` covers only these migrations' table locks against online token
traffic (token writes, revokes, evictions and soft deletes); it is not general
deadlock freedom. The tests for it exercise the store and migrator against a
database, not a full rollout. Hard deletes of session rows stay offline, as
below.

Limits of the fence: it is a release check, not an authorization boundary. A
superuser or a role with `BYPASSRLS` bypasses row security, so the database
login of the portal and worker must not have either attribute. With
`PILOTSWARM_IDENTITY_TOKEN_LIVE=1`, the catalog's token store checks its
current role before its first token read or write and refuses every token
operation with `503 IDENTITY_TOKEN_LOGIN_BYPASSES_RLS` ("User tokens are not
configured.") while that role is a superuser or has `BYPASSRLS`; it repeats the
check until one passes. The default deployment connects as the Entra or
HorizonDB administrator login; if that login has either attribute, give the
portal and worker an ordinary CMS login before turning live user tokens on.
The check covers only processes from this release: an older binary still
connecting as such a login is not fenced.
Any connection that sets the epoch itself is treated as this release. The portal and worker
are separate Deployments, so an older portal can still run beside a newer
worker (or the reverse) during a rollout; its token traffic fails closed as
above. The catalog sets the epoch through the `onConnect` hook of `pg-pool`
3.13 or later; with an older `pg-pool` no connection carries the epoch and
every Run-as-me token operation fails closed. Do not revert the schema below
0117. Sessions are only soft-deleted online; deleting session rows outright is
an offline operation, with every portal and worker stopped.

Rollback floor: a worker or portal built before Run-as-me has no identity
guard. It would serve user-mode sessions with the cluster identity, and its
migrator does not reject a schema newer than its own migration list. The
floor is the first release that contains `deploy/identity-rollback-floor`.
`deploy/scripts/deploy.mjs` proves the floor from the registry image, never
from the tag name or a local build:

- The worker and portal manifests name the image by its registry digest
  (`<repo>:<tag>@sha256:...`), so the cluster runs the image that was checked.
- An image built in a run must also be pushed in that run, and the tag must
  still resolve to the digest that push reported. A build followed by
  manifests with no push is refused.
- The registry image must be one single-platform image manifest whose body
  matches its descriptor media type. An image index or manifest list, nested
  or not, is refused: a node could select a child image that was never
  checked. The deploy script's build turns off provenance and SBOM
  attestations for this reason; rebuild an older tag that is an index.
- The image config must carry the `org.opencontainers.image.revision` label,
  which this deploy script's build sets to the source commit, and that commit
  must contain the marker. An image with no label is refused. To roll back,
  build and push a commit at or above the floor.
- The push step, in push-only runs too, uploads the archive to a unique
  `staging-<random>` tag, never to the requested tag. It runs the same
  registry check on the staging digest and only then tags that verified
  digest with the requested tag. A refused image leaves the requested tag
  unchanged, so a deployment that still names the tag without a digest cannot
  pull it. The staging tag is then removed; if that removal fails, the deploy
  prints a warning and the tag must be removed by hand.

Once the database has the identity migrations, never roll the worker or
portal back below the floor by another path either: a deploy script from an
older checkout, a GitOps revert or a manual image edit is not checked.

### Run-as-me facts upgrade

The fact store records each session that writes facts as managed or private
(Run-as-me). The database functions open a session's rows to cross-session
paths only when the session is recorded managed and not private. Rows of any
session that is not classified yet are private: cross-session reads, the
crawl queue, crawl flags, counts, stats, operator purges and bulk deletes
skip them, and targeted changes to them refuse. Shared facts written by a
session that is not classified yet are hidden in the same way. Facts with no
session are not affected.

The upgrade is a drained cutover, and the store enforces the fence itself
(fact schema 0024):

- Every fact table has forced row-level security. A row is visible or
  writable only on a connection that carries the current facts epoch. The
  new store sets it on every connection it opens, and the publisher routine
  sets it for its own call. Direct SQL from an older build reads and changes
  nothing, even with the owner credential. The owner can set the epoch or
  turn row security off, so this is a version fence, not a boundary against
  the owner (see the trusted-service rule below).
- Before it migrates, and again before it serves, the store checks the
  effective access of every other login, and of every role with an open
  backend even when its `LOGIN` was removed, and refuses to start
  (`FACTS_ACCESS_FENCE`) while one can reach the fact tables or a
  `SECURITY DEFINER` fact routine. The check follows every role a login can
  become, and counts table and column grants, predefined roles such as
  `pg_read_all_data`, schema ownership, membership of the owner and
  `BYPASSRLS`. Only the owner, superusers, and a publisher with `EXECUTE` on
  `facts_publish_skill_v2(text, jsonb, text[])` alone (matched by exact
  signature) pass. A view, materialized view or SQL-body function outside
  the facts schema that depends on a fact table also refuses the start. The
  0024 migration refuses (`55000`) in the same case.
- With `PILOTSWARM_IDENTITY_SESSIONS` on, the store also checks the drain,
  before it migrates and before it serves. It refuses to start while the
  runtime login is a superuser or has `BYPASSRLS`, or while any open backend
  on the facts database belongs to another role that is a superuser or has
  access in the check above. Backends of the runtime login itself are fenced
  by the epoch: a release that changes what the store checks before it
  trusts a session mark moves the epoch in a migration (fact schema 0027
  moved it from `24` to `27`), so an undrained backend of the preceding
  release on the same login reads and changes nothing once that migration
  commits, even after a credential rotation left its connection open. On a managed server whose platform keeps superuser
  monitoring sessions on the database, the start is refused until they end.
- Fact schema 0018 renamed every fact function, and the old names refuse with
  `55000`. Fact schema 0020 locks both old registry tables before it copies
  them, so a private mark written during the copy is kept.

Cutover:

1. Before the upgrade, run `node scripts/facts-access-preflight.mjs` with the
   owner's `DATABASE_URL` and `PILOTSWARM_IDENTITY_SESSIONS=1`. It is
   read-only, lists every role with access, outside dependents and open
   backends, and exits 1 while any role other than those above has access or
   an undrained backend is open. Revoke that access.
2. Block older clients from connecting (stop them, or revoke their `CONNECT`
   or `LOGIN`), then end each of their backends with
   `pg_terminate_backend(<pid>)`. Do this before the migration.
3. Rotate the owner's credential and give it only to the new release.
4. Start the new release. It runs the migrations and refuses to serve while
   the check fails.
5. Run the preflight script again, and `SELECT * FROM
   facts_access_inventory_v2()` as the owner. Reopen only when no violation
   is listed and every backend belongs to the new release.

Use a login for the migration and the runtime that is not a superuser and has
no `BYPASSRLS`; such a role skips row security. A logical dump of the fact
tables needs a superuser.

The runtime role owns the fact store and is trusted-service only. It is also
the migration role; a separate non-login owner is not required. This is an
accepted residual: a `plpgsql` wrapper the owner creates outside the facts
schema is not visible as a dependency, so the check cannot find it. Its holders
are the workers, the portal and management server, and the migration runner.
No user, session, agent tool or other untrusted SQL can reach it. A holder
can set the epoch and bypass the functions with direct SQL, so do not give the role or its
connection string to anything else, including scripts.

Scripts that publish skills use a separate least-privilege role that can only
call the publisher routine (fact schema 0022):

```sql
CREATE ROLE facts_publisher LOGIN PASSWORD '...';
GRANT USAGE ON SCHEMA pilotswarm_facts TO facts_publisher;
GRANT EXECUTE ON FUNCTION pilotswarm_facts.facts_publish_skill_v2(text, jsonb, text[])
  TO facts_publisher;
```

Run `scripts/publish-skill-as-fact.mjs` with that role's `DATABASE_URL`. The
routine accepts keys under `skills/` only. It sets the scope, sharing and
attribution itself: a shared fact with no session and no agent. It refuses to
replace a row that a session owns, a non-shared row or a deleted row. The
role cannot read or write the table, call the general store or delete
functions, classify sessions, reset marks or read the inventory. Do not grant
it the guarded store function. Use the schema name of your deployment.

The fact store keeps one classification row per session (fact schema 0020,
bound in 0023): `managed`, `pending` or `private`, plus the session's
incarnation. Every session catalog row has an immutable random incarnation
(catalog migration 0119); a session that is removed and created again with the
same ID gets a new one. Only `managed` opens a session's rows to other
readers. A private answer always replaces a managed one, a managed answer
never reopens a private row, and the row's session ID and incarnation cannot
change. Only the bind function writes these rows; the old classifier function
refuses, and the old registry names are read-only views.

Every write, read and delete that names a session binds it to the catalog
first: the store looks up the session's mode and incarnation and binds them.
A managed session whose incarnation matches stays managed. A different
incarnation for a session that already has facts or a tombstone marks the
row private for good and refuses the call with `IDENTITY_SESSION_DENIED`, so
a reused ID never reads, overwrites or deletes the facts of the earlier
session. A session ID with no facts left rebinds to the new incarnation. A
session the catalog does not know turns a managed mark into `pending`
(closed), and a failed lookup refuses the call. Rows classified before 0023
carry no incarnation; they adopt only the `legacy:` incarnation that 0119
gives to sessions that existed before it, so a session created after the
upgrade never adopts an older row.

Reads and changes that are not limited to one named session check every
other session they touch against the catalog in the same call: global and
shared reads, unrestricted reads, the crawler's uncrawled read, writes to an
existing key, and pattern or exact deletes. The check uses the current
incarnation, so it does not depend on an earlier read or on the periodic
pass. A read drops the rows of a session the catalog does not confirm as
managed with the same incarnation. A change refuses with
`IDENTITY_SESSION_DENIED` when the lookup fails or a session's incarnation
changed. In identity mode a store with no session classifier opens no session
rows at all and refuses calls that name a session.

A scoped read's reader and granted session IDs open session rows only when
the catalog answers positively for each one: a known mode with a non-empty
incarnation that matches. An ID the catalog omits or reports as unknown is
dropped from the read, so it opens no rows. Session fact cleanup by a trusted
caller is separate and still removes rows of unknown IDs.

A periodic pass (every 5 min, and once at start) binds the rest, deleted
sessions included, from the session catalog, and then checks every managed
mark against the catalog again. A session that is not `managed` in the
catalog, or whose incarnation changed, is closed. A failed pass retries after
5 s, 30 s, 2 min, then every 5 min. Upgrading to 0020 drops every managed mark
from earlier schemas and keeps the private marks, so no older mark is trusted
until a pass confirms it.

Restore, import or ID reuse: the catalog and the fact store must come from
the same point in time. Restore them together with every process stopped,
then withdraw all managed marks (`resetIdentityManagedSessions` in the SDK,
or SQL `SELECT facts_reset_classification_v2()` from any session of the
fact-owner role; the routine sets the fact epoch itself; marks become
`pending`), start the new
release, and reopen only after the checks below pass. Limits:

- ID reuse before the upgrade to 0119 cannot be detected; the catalog and
  fact store must be paired.
- A session whose ID once belonged to another incarnation with retained facts
  stays private, and its own fact tools refuse. This fails closed.
- A writer with no session classifier (for example the MCP server's direct
  mode) cannot bind sessions; their rows stay private, and in identity mode
  it opens no session rows.
- Per-session and tree fact statistics, and session fact cleanup, check the
  session's current incarnation first. A reused ID returns no statistics and
  deletes nothing; a failed catalog lookup, or identity mode with no
  classifier, refuses. Rows left by the earlier incarnation need an operator
  purge. Admin aggregate counts (shared statistics) do not bind; they count
  rows and never disclose them.

Check the classifier with `getIdentityRegistryStatus`
(`GET /api/v1/management/facts/identity-registry`, fleet read). `pending`
shows `attempts`, `lastError` and `nextRetryAt`; an admin can run a pass now
with `retryIdentityRegistryBackfill`. `unsupported` means the fact store
cannot classify sessions (not PostgreSQL), so identity sessions keep their
facts off.

The Horizon facts provider (`factsProvider: "horizon"`) has no SQL
protection for private session rows, so it keeps no Run-as-me facts. Its
fact tools stay off in identity sessions, and the store refuses with
`IDENTITY_SESSION_DENIED` every write that carries a session id the catalog
does not classify as managed: Run-as-me, unknown, or unclassifiable. Such a
write is also refused when the store has no session classifier, for example
in the MCP server's direct mode; shared facts with no session id still
work there. The store also refuses to initialize when it already holds
rows of a session the catalog does not confirm as managed, when that check
fails. In identity mode (`PILOTSWARM_IDENTITY_SESSIONS` on) the store keeps
no session facts at all: it records no incarnation, so a restored Run-as-me
row whose ID now belongs to a managed session would look managed. It refuses
to initialize when it holds any session rows, and it refuses every write
that carries a session id. Only facts with no session id, such as published
skills, work there; use the PostgreSQL fact store for session facts in
identity deployments. A store with no session rows still starts. Remove such rows, or move them to the PostgreSQL fact store,
before starting. Reads and searches go straight to the provider, so the
management API filters Run-as-me rows from every facts read that is not
scoped to one session, for administrators and other callers alike. Do not
import or restore identity session facts into a Horizon fact store.

Before the cutover, inventory and rehearse:

1. On a copy of the production fact store, run the upgrade with the new
   release and read `getSharedFactsVisibility` after the first pass. This
   shows how many shared facts stay hidden and how many fall in `private`.
2. List the sessions behind `private` that you expect to be managed (for
   example, sessions the catalog no longer has). Their shared facts stay
   hidden after the cutover; plan to publish that content again (see
   Recovery below) before you start.

After the upgrade, shared facts written by a session stay hidden, and writes
to their keys from other sessions refuse, until that session is classified.
Count them with `getSharedFactsVisibility`
(`GET /api/v1/management/facts/shared-visibility`). It needs the admin role
in every ownership mode, including dark launch, and returns counts only:
`visible`, `private`, `unclassified` and `unclassifiedSessions`. `private`
counts the facts of Run-as-me sessions and of sessions the catalog does not
know; both stay hidden for good. The 5 min interval is the schedule of the
pass, not a bound on recovery: a pass that keeps failing keeps the rows
hidden.

Before you reopen the fleet after the cutover, check all of these:

1. `getIdentityRegistryStatus` shows `ready` with `lastError` null.
2. `getSharedFactsVisibility` shows `unclassified` at zero, apart from writes
   that land between passes.
3. `private` matches the rehearsal, or every difference is explained.

`unclassified` at zero alone does not prove recovery: a session the catalog
does not know moves to `private`, not to `visible`.

Recovery, when `unclassified` stays above zero:

1. Read `getIdentityRegistryStatus`. If it is `pending`, fix the cause in
   `lastError` (usually the session catalog), then run
   `retryIdentityRegistryBackfill`.
2. A session whose catalog row says `managed` is opened by the next pass.
   There is no manual way to mark a session managed, and none must be added.
3. A session that the catalog does not know (for example, purged) is marked
   private for good, because its owner cannot be confirmed. Its shared facts
   stay hidden and its keys stay taken. To keep such content, read it through
   the owning session if it still exists, then publish it again from a
   managed session or an operator script under a new key.

The status field `unclassified` reports the end of the last pass; use
`getSharedFactsVisibility` for the current count.

Supported versions: only SDK releases that include fact schema 0024 can
serve after the upgrade. Earlier releases see no rows: their function calls
refuse with `55000`, and their direct SQL is fenced by row security.

Rollback: roll forward to a build that includes 0024, or keep the services
offline. Fact migrations are forward-only and have no down path. Never give
an older build a new credential against retained identity data: an older
build that runs as a superuser or with `BYPASSRLS` skips the fence. An older build's registry writes target read-only views and fail.
Turning Run-as-me off does not make a schema downgrade safe: it does not drain
sessions or remove the private and unclassified rows the older functions would
expose. Restoring a database backup from before 0016 is unsupported unless
every process is stopped and all private and unclassified rows and their
tombstones are first removed or moved out of the facts table.
