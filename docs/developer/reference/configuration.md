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

With an owner-bound identity registered, Entra sign-in also needs
`PORTAL_AUTH_RESTRICTED_CLIENT_IDS`: a comma-separated list of the client IDs (the
verified token's `azp`, or `appid` for v1 tokens) that may never act as the signed-in
person, such as a separate app registration for the MCP server or a CLI. Other bearer
clients can hold tokens for the same audience and user as the browser portal, so only
the client claim tells them apart. A listed client, or a token with no `azp` or `appid`,
never sees, binds or creates an owner-bound identity: discovery omits those identities
without a trace, and bind and create, an omitted selector that resolves to an
owner-bound default included, answer the same `403 IDENTITY_NOT_BINDABLE` as an unknown
identity, also on the Workflow route before its own refusals. A scope never matches the
list and never lifts the restriction. Client IDs compare as GUIDs, in any casing; a
claim that is not a GUID counts as no client. A request from any other sign-in (proxy,
none) carries no verified client and is restricted the same way; only the local `dev`
provider's personas are treated as an interactive portal client. With identity sessions
on and the list unset, empty or holding an entry that is not a GUID, the portal does not
start, and the error names the setting; with identity sessions off nothing changes.

Pickers show an owner-bound identity only where a person signed in: a delegated
token (it carries `scp` and is not `idtyp` `app`) from a client the list does not name,
such as the browser portal or MCP and the SDK in Web API mode after
`pilotswarm auth login`, or a local `dev` persona. An app-only token (a service principal,
for example a static `PILOTSWARM_API_TOKEN`) is no person, whatever its client, and sees
what a restricted client sees. Direct-store SDK and MCP callers are never a person. A
person's own delegated token used as a static bearer cannot be told apart from that
person signing in.

```bash
PORTAL_AUTH_RESTRICTED_CLIENT_IDS=<mcp-client-id>,<cli-client-id>
```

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

## Logical identities

A session runs under one registered identity, bound when its root is created and never changed. Children, Workflow runs
and resumed sessions keep their root's identity. The deployment's trusted startup code registers its identities before
the worker, the portal or the MCP server starts; each of those processes seals the registry before it loads plugins or
MCP servers or serves a request, and a later registration throws (`IDENTITY_REGISTRY_SEALED`).

```js
import {
    registerIdentity, declareNoInteractionPolicy, ambientProvider, PilotSwarmWorker,
} from "pilotswarm-sdk";

// Startup code, before the worker or portal is created.
registerIdentity({
    id: "service",                  // 1-40 characters of [a-z0-9-]
    label: "As Service",            // shown in the identity picker
    description: "Tools use the deployment's own credentials.", // optional helper line under the label
    provider: ambientProvider(),    // the worker's own credentials, as tools use them today
    default: true,                  // exactly one identity is the default
    policy: { sharing: "allowed" }, // "private": created private, never shared or widened
});
declareNoInteractionPolicy();       // or registerInteractionPolicy(rule, { refusalCodes: [...], version: "..." })

const worker = new PilotSwarmWorker({
    // ...
    // Built-ins run as the default identity. A present key replaces the whole caller list ([] admits nobody);
    // an absent key keeps the default identity only.
    toolScopeOverrides: { bash: ["service", "reader"], write_artifact: ["service", "reader"], web_fetch: [] },
}); // seals the registry, then validates tool identity declarations
```

`toolScopeOverrides` keys are built-in names (PilotSwarm's tools and `COPILOT_CLI_BUILTIN_TOOL_NAMES`); each value must
be an array of registered identity ids. A key that is not a built-in, a non-array value (including `undefined`, `null`,
an object or a string) or an unregistered or repeated id stops the worker. Deployment tools declare their visibleTo and
runAs with `declareToolIdentity()`, and MCP servers declare one row per method with `declareMcpToolIdentities()`, in the
form `mcpServers[canonicalServerId].tools[exactWireName]`:

```js
import { declareMcpToolIdentities, declareToolIdentity } from "pilotswarm-sdk";

declareToolIdentity("tool:example_lookup", { runAs: "inherit", visibleTo: ["service", "reader"] });
declareMcpToolIdentities({
    "example-docs": { tools: {
        search: { runAs: "inherit" },                          // visibleTo omitted: every configured identity
        publish: { runAs: "writer", visibleTo: ["reader"] },   // reader runs it as writer
    } },
});
```

| Rule | Behaviour |
|------|-----------|
| Nothing registered | The implicit `default` identity on `ambientProvider()` only: no owner-bound identity. `default` is the only identity PilotSwarm adds itself; every other id, `user` included, exists only when the deployment registers it. `registerUserIdentity()` was removed: a deployment that wants owner-bound sessions registers its owner-bound identity (`ownerTokenBrokerProvider()`, `ownerBound: true`, an explicit `sharing`) with `registerIdentity()`, next to its default and its interaction rule. |
| Any identity registered | Exactly one default; the interaction rule must be named (`registerInteractionPolicy` or `declareNoInteractionPolicy`), otherwise the process does not start. A failed or inconsistent registration is a startup error, also when the caller caught it, never a fallback to the implicit identity. |
| Stored identity at turn start | Every turn start, Workflow agent steps included, resolves the session's stored identity id against the sealed registry. PilotSwarm rejects removed or mode-incompatible identity ids: the id must still be registered, and its registered mode must be the stored mode. Such a turn is refused with `IDENTITY_LOOKUP_UNAVAILABLE` (503) before any effect, and no child is created under such a session. **Provider pin:** a session tree is pinned at root creation to the provider binding of its identity (CMS migration 0115, a non-secret key of a built-in provider: `ambient` or `owner-token-broker`; custom provider binding is disabled, and label, sharing and policy are not part of the key). The writer names the identity and its pin for exactly the root it creates; storage supplies no default, so a root without a registered name and built-in pin is refused (`IDENTITY_BINDING_REQUIRED`) and no row is written; so is a child of a row without a valid pair and a Workflow run whose session has none. Children inherit the name, the key and the owner pair, and Workflow runs copy them; they never change. A process whose sealed registry gives the identity another provider refuses the tree the same way (`IDENTITY_LOOKUP_UNAVAILABLE`, 503), even when the mode is unchanged: at turn start, at child create, before a Workflow step, a tool call's caller resolution and an owner-token use. Each tree is pinned on its own; there is no deployment-wide pin, so new roots bind to the provider registered at the time. Rows of a main database that predate identities are bound once by the upgrade (see Upgrading from a release without identities). |
| Configuration fingerprint | Each process seals a fingerprint of its identities, their policy data and callables, and the pair rule with its `version` (name the configuration the rule's code captures there). A Workflow message is delivered only by a process with the fingerprint that admitted it. `policy.sharingDisabledReason` is display text and is not part of the fingerprint: changing only the wording strands no queued work. |
| `label`, `description` | `label` is required, 1-80 characters. `description` is optional display text for the picker's helper line: trimmed, 1-200 characters, no control characters. Anything else is a startup error (`IDENTITY_REGISTRY_INVALID`). PilotSwarm shows no helper line when it is absent. The label is part of the configuration fingerprint; the description is display text only and is not, so changing it never refuses a queued Workflow message. |
| `provider` | `ambientProvider()` (worker credentials, recognised only as that exact object) or `ownerTokenBrokerProvider()` (the owner's own tokens; the identity must be `ownerBound` and must name its `sharing`). An identity on any other provider is listed but not bindable in this version (`BIND_SETUP_REQUIRED`): credentials are never taken from another provider. |
| `policy.sharing` | `"private"`, `"read"` or `"allowed"` (the default), per identity. An owner-bound identity must name one; there is no default for it. `"read"`: its sessions can be shared to read only. A write grant or `shared_write` is refused with the reason below, existing ones count as read, and a new session asked for `shared_write` is stored `shared_read`. `"allowed"`: read and write shares, as in an ordinary session. **On an owner-bound identity:** each session starts private and only its owner can share it. A person with a write share can make the agent act with the owner's sign-in, approvals the owner has already given included, so review this before you set `"allowed"`. New sign-in approvals, connected sessions, the list of calls made as the owner, session settings, files, deletion and sharing stay the owner's. An administrator without a share gets not-found. Public canvas links stay refused. `"private"`: its sessions cannot be shared (grants, visibility changes and public canvas links are refused, the owner included), and existing grants, shared visibility and public canvas links give nobody a view, a read or a write. Each process records its sealed settings in the CMS at startup (migrations 0115 and 0118, `identity_sharing`), and the database share, canvas-link and visibility guards follow them. Nothing is revoked: stored grants, shared visibility and public canvas links stay and apply again if the identity is later allowed. Every non-owner read checks the current policy: the access check, the session lists, the agent session list and each public canvas link read; the portal enforces it even with ownership enforcement off. A new session of a private identity's tree is stored private whatever visibility its create names (migration 0115). A stored identity that the registry does not establish is private. The owner and the owner's tree keep their access. |
| `policy.sharingDisabledReason` | Optional, `sharing: "private"` or `"read"`. The plain text a viewer who may see the session is shown when a share is refused: 1-240 characters after trimming, no control characters and no interpolation markers (`${`, `{{`, `}}`, printf `%s`-style, `$NAME`); anything else is a startup error (`IDENTITY_REGISTRY_INVALID`). Omitted on a private identity: "This session’s identity policy does not allow sharing."; on a read-only one: "This session’s identity policy allows sharing to read only." It reaches three places, from one decision on the current policy of the session's stored identity: the readonly `sharing` field of the session detail, each list item and the create result (`{ allowed: true }` — the policy permits the ordinary checks, which is neither a share nor permission, with `access: "read"` and the `reason` on a read-only identity and `usesOwnerSignIn: true` on an owner-bound one — or `{ allowed: false, reasonCode: "SHARING_DISABLED_BY_IDENTITY_POLICY", reason }`; absent when the identity cannot be resolved); `getSessionAccess`'s `sharing`; and the typed refusal of a shared visibility, a new or widened grant, or a new or renewed public canvas link: HTTP 403 `{ ok: false, code: "SHARING_DISABLED_BY_IDENTITY_POLICY", error: <reason>, identityId, identityLabel, sharing }`, the same body on the legacy RPC, `ApiError.sharing`/`identityId`/`identityLabel` in the SDK client, and `sharing`, `identity_id` and `identity_label` in the MCP sharing tools' error. Only a caller who may see the session and its identity (its owner, or an admin) gets it; everyone else gets the unchanged not-found, with no identity or policy field. A stored identity that cannot be resolved gets `IDENTITY_UNAVAILABLE` (409), never a reason. Narrowing to private, revoking a grant, removing a public link and listing grants stay open to the owner on a private tree. Session reads, lists, creates and sharing calls answer `Cache-Control: private, no-store`. |
| `policy.canBind(principal, ctx)` | Optional. Who may bind a new root to the identity; `principal` is the verified caller. Must return a boolean; a throw or any other result refuses every create and discovery with `503 IDENTITY_BIND_CHECK_UNAVAILABLE`. |
| `policy.bindPrerequisite(principal, ctx)` | Optional. A local check of something without which the binding cannot be stored: `{ ok: true }` or `{ ok: false, code: "BIND_SETUP_REQUIRED" }`. It never reads tokens or grant state. |
| Interaction | Every session-to-session check (see, send, request, response, input, spawn, resume, control) first refuses an unregistered identity on either side, then refuses anyone but the owner driving an owner-bound tree, then applies the registered rule. A rule that throws or returns anything but `"allow"` or `{ refuse: <listed code> }` refuses. |
| Cross-tree messages | A send, request, response or Workflow input between two different session trees (a party with no tree root counts as another tree) next needs the cross-tree rule: `registerInteractionPolicy(rule, { ..., canMessage })` with `canMessage({ senderIdentityId, targetIdentityId })` returning a boolean. Without `canMessage` only default to default crosses trees. A refusal is `IDENTITY_CROSS_TREE_REFUSED`; a `canMessage` that throws or returns a non-boolean refuses with `IDENTITY_INTERACTION_UNAVAILABLE`. Both identities come from the trusted session records (a Workflow is its run session), never from tool arguments, and queued messages are checked again when they are released after a resume. Before any rule is asked, a message from one session to another (same tree or not) needs both sessions' stored identities to resolve to registered identities (a legacy row through its recorded pin): an existing session with a missing or unknown identity, a failed lookup, or a catalog that cannot report identities (`IDENTITY_LOOKUP_UNAVAILABLE`) refuses it, and nothing is queued and no session is woken. A caller with no session at all (the host or the system) keeps its own path. `canMessage` is part of the configuration fingerprint. It never grants canvas access: a canvas tool reaches only a verified ancestor with the same tree root and identity. |
| Restricted clients | A create or discovery request whose verified calling client is restricted (`PORTAL_AUTH_RESTRICTED_CLIENT_IDS`, see Portal Auth Add-Ons) never reaches an owner-bound identity. The service decides from the verified token only and passes the decision to the writer, which checks again; no request header or body sets it. |
| Tool identity declarations | Each tool binding has one row, keyed by origin: `builtin:<name>` (PilotSwarm and Copilot CLI built-ins), `tool:<name>` (deployment tools), and one row per MCP method, `mcpServers[canonicalServerId].tools[exactWireName]` (the canonical id is the deployment catalog name, or `pkg:<packageId>/<name>` for an agent package's server, which never takes a deployment row). Trusted startup code declares deployment rows with `declareToolIdentity(binding, { runAs, visibleTo? })` and MCP rows with `declareMcpToolIdentities({ <server>: { tools: { <method>: { runAs, visibleTo? } } } })` (all or nothing; a server declared again with other rows, a wildcard method or a server-level key is refused; `declareToolIdentity("mcp:...")` points to it): `runAs` is `"inherit"` (the caller's identity) or a registered id; `visibleTo` lists the registered identity ids that see and may call it. An absent `visibleTo` means every configured identity, expanded when the declarations are validated; `[]` admits nobody, the default identity included, and stays `[]`. The ids `inherit` and `none` are reserved. The retired shape is refused (`IDENTITY_REGISTRY_INVALID`): `callableFrom` (renamed `visibleTo`, same ids), the two mixed, `runAs: "none"` or `"exact:..."`, `allowedPairs`, and the server-level `mcp:<server>` row. A binding without a row has no declaration (it is not an omitted `visibleTo`). PilotSwarm synthesizes the rows of its own registered built-ins only (its tools and the Copilot CLI built-ins, `read_agent`, `list_agents` and `write_agent` included): they always run as the default identity and are visible to every configured identity unless the worker's `toolScopeOverrides` replaces their list; every other gate still applies. A deployment or package tool without a row is offered to nobody and refused for every caller, the default identity included (`TOOL_UNDECLARED`); the worker logs such tools, and rows that name no registered tool, when tools are registered, at each package refresh and at start. "Default" means the registry's default identity. |
| Startup validation | The worker checks every row and `toolScopeOverrides` right after it seals the registry: every `visibleTo` id and exact target must be registered (also on `[]` rows); an unknown binding, a malformed, duplicate or retired `identityScope`-shaped row, or a bad override stops it with `IDENTITY_REGISTRY_INVALID` naming the binding and the reason. No token is requested. Every PilotSwarm built-in counts, including tools it defines only at start or per session (`PILOTSWARM_BUILTIN_TOOL_NAMES`), so a bad override stops the worker before it serves. MCP rows are checked against the loaded catalog (`validateMcpToolIdentities`): a row for a deployment server the catalog does not load, or a STDIO server whose methods declare more than one runAs (inherit mixed with an id, or two ids, `[]` rows included), stops the worker (`IDENTITY_REGISTRY_INVALID`, `MCP_STDIO_RUN_AS_CONFLICT`); an exact runAs that is not a caller is valid on any transport. After a package refresh a server whose rows fail is logged and offered no methods until they validate again. |
| Dispatch | Before every tool handler, in every session, the call is checked against its binding (chosen by the tool's actual origin: a PilotSwarm-defined tool is `builtin:<name>`, any other handler `tool:<name>`). The caller is the session's stored identity, never a tool argument; with no identity lookup it is the default identity only when that is the only registered identity, otherwise the call fails with `IDENTITY_LOOKUP_UNAVAILABLE`. First the caller must be in `visibleTo`, else `TOOL_CALLER_DENIED` ("Identity 'reader' cannot call 'example'."); then `runAs` is resolved once (`inherit`: the caller; else the declared id, which must be registered). Admission is caller membership only: a listed caller runs as the declared identity even when that identity is not listed itself. A refusal is a failed tool result with that code and message; no handler, delegation, approval or credential runs. An admitted handler receives `callerIdentityId` and `runAsIdentityId` in its invocation. Existing checks (owner-bound allowlist, agent tool ceiling, Workflow binding, native task guard) still apply after it. Every session alike, owner-bound sessions included: a built-in without an override admits every configured identity, and a deployment tool without a row admits nobody (`TOOL_UNDECLARED`). A tool whose current row does not admit the session's caller is not offered either (it is left out of the session's tools and `availableTools` and listed in `excludedTools`); a call named anyway is still refused. In an owner-bound session, capability discovery follows the same rule: `search_capabilities` and `list_session_capabilities` never return a deployment or package tool whose row does not admit the caller (its name, its description, or its name in an agent's tool list). `use_package` decides each named tool the same way, and also needs a route that runs it as the caller (not a stamp tool, not on the deny list, its setting on): any other tool, a name the source does not export included, is refused with `TOOL_CALLER_DENIED` ("Identity 'user' cannot call 'example'."), nothing is attached and the selection revision does not change, in the parent and in an owner-bound child; an admitted tool attaches as in any session. Its MCP servers keep their own owner-bound admission. Regular sessions are unchanged. A Workflow script's owner-token tool call is decided on the tool's row the same way, before any consent, token read or send. The Copilot CLI shell and file tools (`bash`, `view`, `edit`, `grep` and the like) are ordinary built-ins: an owner-bound session is offered them and they run when their rows admit it; on the legacy session contract, the owner-bound service-credential refusal still keeps the other CLI built-ins (such as `task` and `web_fetch`) and the stamp tools from it (see [Identity session policy](#identity-session-policy)). Copilot CLI built-ins (`builtin:<name>`) and MCP methods (each on the row of its exact pair: a `<server>-<tool>` name is matched against the session's servers and their declared methods with no longest-prefix tie-break, so a name that two servers could own, such as `ado-rest-get` with servers `ado` and `ado-rest`, is refused as ambiguous, and the pre-MCP hook decides the reported server and method again; a tool the session holds a handler for is never matched to a server, whatever its name) are checked on every call through the pre-tool hooks (`onPreToolUse` denies with `<code>: <message>`, `onPreMcpToolCall` throws it), before any other hook and for native tasks too, by the root session's identity (the CLI's background-agent tools `read_agent`, `list_agents` and `write_agent` too, ordinary built-ins whose lists `toolScopeOverrides` may replace); an MCP method without a row is refused for every caller, the default identity included (`MCP_TOOL_UNDECLARED`). A session is offered, per server, only the methods whose rows admit its caller, within the server's configured `tools`; a server with none is not offered. The rows are part of one published MCP policy: the worker validates the rows together with the loaded catalog's transport bindings (an HTTP server's URL, configured headers and credential target; a STDIO server's launch definition) and installs them at once under a new generation, at startup (a failure stops the worker) and after each reload or package merge (a failure installs nothing: the last valid policy keeps serving, and a server whose definition changed is offered no methods until a later publication). Rows for a deployment server that is not in the loaded catalog are refused (`IDENTITY_REGISTRY_INVALID`). Ordinary tool rows bind to the (origin, exact name) of the tools the worker registered when it last validated its inventory (at start and at each package refresh); a tool registered later, and a package tool named like a deployment row, take no row until a validation lists them (`TOOL_UNDECLARED`), and a package tool needs its own `package:<packageId>/<name>` row. **HTTP servers.** The CLI never holds an HTTP server's URL or headers: each session gets a local endpoint of the worker's dispatch gate, bound to the server's published binding. The gate decides every `tools/call` on the current row of its exact (canonical server, method) pair and, immediately before it uses a credential or forwards, checks again that the policy generation, the binding, the decision and the executor Y are unchanged (`MCP_DISPATCH_STALE` otherwise, nothing sent, never another credential). Y's credential is: none for a public binding (no headers, no credential target; Y is still resolved and no `Authorization` is sent); the configured headers when Y is the default identity; the owner's token for the credential target when Y is owner-bound; Y's own provider token for a custom Y; a transport that cannot honor Y refuses with `TOOL_RUN_AS_DENIED` and sends nothing. Protocol traffic (`initialize`, `tools/list` and the like) needs at least one admitted method and carries a credential only when every admitted method has the same Y; `tools/list` answers are narrowed to the admitted methods. A batch, an unknown method or an unparseable body is refused (`MCP_ROUTE_UNSUPPORTED`); `GET` and `DELETE` answer 405. A legacy SSE server is not offered. **STDIO servers.** The CLI gets a launcher shim with a single-use ticket; the worker owns one host per (canonical server, session), never shared across sessions, bound at its first claim to the session's identity and owner. The server process starts lazily on the first authorized `tools/call` (concurrent first calls join one start, one process), runs as the common runAs of the server's enabled rows, and is revoked and reaped on cancellation, deletion, replacement, policy publication or shutdown. Its environment is scrubbed: PATH, LANG, LC_ALL, TZ, its own HOME and temp folder, the server's declared non-credential env, the relay's socket and ticket, and, only for a host that runs as the default identity, the worker's `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_FEDERATED_TOKEN_FILE` and `AZURE_AUTHORITY_HOST`. Every call is decided again right before it is written to the process; a refusal writes nothing. **Native tasks.** A native task's MCP servers are built by the worker from the server's canonical id and published binding, intersected with the servers that dispatched for the session and the task's exact `nativeTaskTools` methods; never a server definition (URL, headers, command or env) and never a copy of the parent's endpoint or launch. An HTTP server is reached only through the task's own gate endpoint, which forwards only the task's methods (any other `tools/call` is `TOOL_CALLER_DENIED`, nothing sent). Native tasks have no STDIO MCP for now: a STDIO server in `nativeTaskTools` is omitted from the task's configuration (temporary containment; native STDIO support is an open requirement). A server that does not dispatch is not offered to it. **Call grants.** For an admitted call to a server with a credential target, the host issues a grant for that one call (session, server, method, credential target, owner, executor Y, policy generation) and passes its id in the call's `params._meta["pilotswarm/grant"]`; it ends when the call answers, is cancelled, its client closes, the host rebinds or tears down, or a policy is published. A relay-aware server echoes the grant and the method on each identity relay frame (`{ id, method, url, headers, body, grant, tool }`). The relay sends only under the frame's live grant of this session and server, for the frame's method, with the session's owner, when the caller's current row still resolves the grant's Y; it then adds only Y's credential (the owner's token, or Y's own provider token), right before the send after checking the grant is still live. Otherwise (`IDENTITY_RELAY_GRANT_INVALID`, `TOOL_CALLER_DENIED`, `MCP_TOOL_UNDECLARED`, `IDENTITY_RELAY_EXECUTOR_UNAVAILABLE`) nothing is sent. A request frame cannot name an identity or carry its own `Authorization`. |

`GET /api/v1/identities/bindable` (portal RPC `listBindableIdentities`, MCP `list_bindable_identities`) lists the
identities the caller may bind, default first: `{ identities: [{ id, label, default, description? }] }`. `description`
is present only when the registration gave one. A row whose bind prerequisite fails adds `available: false`,
`unavailableReason: "BIND_SETUP_REQUIRED"` and the fixed `fix` text. A create names its identity with one
`identity` logical name on the named create operations (below); an unknown or unauthorized name is the same
`403 IDENTITY_NOT_BINDABLE`. Session views carry `identityId`, `identityLabel`
and `identityImmutable: true`. Every stored session names its exact registered identity (CMS migration 0115); there is
no legacy name. If that identity is later removed or changes provider, its sessions refuse instead of rebinding.

#### Upgrading from a release without identities

Runtime start does not upgrade such a database: it refuses with `STORE_MIGRATION_PENDING`. The operator runs the
explicit migration (`migrateStore` / `pilotswarm-store migrate`, see "Store lifecycle" below) after the old workloads are
stopped and excluded.

CMS migration 0114 (`reader_floor`) runs first, in its own transaction, and creates `store_reader_floor` with minimum
reader generation 2 (this SDK's exported `STORE_READER_GENERATION`). The floor is never lowered or removed. A reader of
generation 1 (a release without identities) must not open a store that has it. The SDK refuses a store whose floor is
above its own generation, before any migration and again after them, with `STORE_READER_FLOOR_TOO_HIGH`, and changes
nothing. Because the floor commits first, a store keeps it also when the identity migration below stops.

CMS migration 0115 runs once on a database whose recorded history is exactly main's migrations through `0113`
(versions and names) followed by `0114` `reader_floor`, and that has no identity object of an interim build. In its own transaction, under the
migrator's lock and an exclusive lock on `sessions` and `workflow_runs`, it binds the rows present at that moment, and
only those, to the compatibility default of the process that runs it, with the `ambient` pin and no owner pair. The
compatibility default is the registry's default identity, and only when it cannot give those rows more than they had:
on `ambientProvider()`, not owner-bound and `sharing: "allowed"`; its features and session policy each the prior value
or a narrower one; and no declared tool or MCP method visible to it runs as an owner-bound or non-ambient identity. A deployment without identity configuration has the
implicit `default`, which qualifies; another identity is never chosen. Workflow runs take their session's identity; a run
whose session row is gone stays unbound and is refused. Owners, shares, visibility, groups, placements, queues and
timestamps are not changed, and the migration grants no credential, permission, queue admission or wake. The record is
in `identity_main_upgrade`.

- If the default is missing, owner-bound, on a custom provider, not on the ambient provider or private, a populated
  database stops with `IDENTITY_UPGRADE_DEFAULT_INCOMPATIBLE`: no session, run or identity record is changed (only the
  reader floor of 0114 stays) and the process does not serve. Fix the configuration and start again.
- Any other history (a renamed or extra main version, or identity objects already present) stops with
  `IDENTITY_UPGRADE_UNPROVEN`, also with nothing changed except the reader floor.
- A database that recorded an interim build's identity migrations (PR 457 builds: 0114 `identity_sessions` and later)
  is refused before any migration runs (`IDENTITY_SCHEMA_HISTORY_MIXED`). Such a database is rebuilt, never converted.
- The binding happens once. A retry after a failure starts again from nothing; a restart or a later change of the
  default rebinds nothing: the rows keep their name and pin and resolve only while that pair is registered.
- After the migration, a root create from an older binary (one that names no identity) is refused at storage; its
  children still inherit. Replace older workers and portals before they create roots.

### Migrating to `identity` on create

Use the named operation instead of adding `identity` to the old route: `createSessionWithIdentity`
(`POST /api/v1/sessions/with-identity`), `createSessionForAgentWithIdentity` (`/sessions/for-agent/with-identity`) and
`createSessionForWorkflowWithIdentity` (`/sessions/for-workflow/with-identity`); see
[Choosing the identity of a new session](../../api/reference.md#choosing-the-identity-of-a-new-session). New servers
reject `identity` on the ordinary route and reject missing or invalid `identity` on the named route
(`400 IDENTITY_SELECTOR_INVALID`). Do not send `identityMode`. Legacy `identityId` remains deprecated only where
previously accepted; never combine selectors. Children inherit and do not accept selectors. Success returns the same
session view with `identityId`. An explicit `"default"` requests that literal name, not the configured default.

The SDK clients take the same `identity` option (`createSession({ identity: "personal" })`, `createSessionForAgent`,
`createSessionForWorkflow`) and MCP `create_session` takes `identity`. Every sender reads the selector on the raw input before it chooses an operation: a repeated, retired,
mixed, malformed or override selector is refused locally with no request (MCP reads `create_session`'s raw arguments at
its stdio and HTTP boundaries, before the message is parsed). A personal MCP login whose pinned account is not confirmed
gets `401 IDENTITY_USER_AUTHENTICATION_REQUIRED` on every create, with nothing created. A Workflow create's result
carries the identity stored on its root (`identityId`), read back before the definition is attached or the kickoff sent. Older servers may return `404` for the named REST route or `400` for the
unknown RPC method. The updated client reports unsupported or unconfirmed creation as
`503 IDENTITY_BIND_CHECK_UNAVAILABLE`. This does not prove no write occurred. Do not retry, switch to the ordinary route,
or delete a session. Preserve authentication challenges and documented selection errors.

### Default identity label

A deployment that registers no identities of its own can give the implicit `default` identity its picker label:

```js
import { configureDefaultIdentity } from "pilotswarm-sdk";

configureDefaultIdentity({ label: "Shared" }); // startup code, before the worker, portal or MCP server starts
```

The label is display text only: it confers no authority and changes no bind, visibility or interaction decision. It is
trimmed and must be 1-80 characters without control characters; anything else, or a second call, is
`IDENTITY_REGISTRY_INVALID` and stops startup. A call after the registry sealed is `IDENTITY_REGISTRY_SEALED`. It
applies only to the implicit default: a deployment that registers its own identities with `registerIdentity()` labels
its default there, and calling `configureDefaultIdentity()` as well is `IDENTITY_REGISTRY_INVALID`. Like a registered
label, it is part of the configuration fingerprint, so roll it out like any other identity configuration change.
Without it the label is `Default`.

### Service credential

PilotSwarm's own Azure service sites, the managed-identity artifact blob store (`PILOTSWARM_BLOB_USE_MANAGED_IDENTITY`),
the PostgreSQL AAD password callback (`PILOTSWARM_USE_MANAGED_IDENTITY`) and Azure AI Foundry (`foundry-wif`)
providers, use `DefaultAzureCredential` unless startup code hands them a credential:

```js
import { WorkloadIdentityCredential } from "@azure/identity";
import { configureServiceCredential } from "pilotswarm-sdk";

configureServiceCredential(new WorkloadIdentityCredential({ tenantId, clientId, tokenFilePath }));
```

The argument must be a `TokenCredential` (an object with a `getToken` function), else `SERVICE_CREDENTIAL_INVALID`;
a second call is also `SERVICE_CREDENTIAL_INVALID`. It is startup only: once any of the three sites has obtained its
credential (a managed-identity pool or blob store is built, or Foundry requests its first token), a call is
`SERVICE_CREDENTIAL_SEALED`. The user-tree guard (`assertNoStampCredentialInIdentityTree`) runs before every read of
the credential and before each PostgreSQL and Foundry token request: from an owner-bound tool call it refuses with
`IDENTITY_STAMP_CREDENTIAL_REFUSED` and the credential is never asked for a token. The duroxide orchestration store's
Entra path uses duroxide's own credential chain and is not covered by this setting.

### Store lifecycle: new stores, explicit migration, verify-only runtime

Runtime start (worker, client, portal) never creates or migrates a store. It opens the session catalog, the PostgreSQL
facts store and the duroxide queue only when each has exactly this build's recorded history, the reader floor is not
above `STORE_READER_GENERATION` and no store transition is incomplete. Otherwise it refuses with a fixed message and
issues no DDL:

| Code | When |
|---|---|
| `STORE_NOT_INITIALIZED` | the schema is absent or its history is empty |
| `STORE_MIGRATION_PENDING` | the history is a prefix of this build's (names the pending versions and the target) |
| `STORE_HISTORY_INVALID` | an unknown, renamed or out-of-order version (an interim build's history included) |
| `STORE_HISTORY_UNREADABLE` | the history cannot be read |
| `STORE_TRANSITION_INCOMPLETE` | a store transition record is not `done` (an interrupted initialization or migration) |
| `STORE_READER_FLOOR_TOO_HIGH` | the store was written by a newer reader generation |

Two operator entry points change a store, each an SDK export and a command of the `pilotswarm-store` CLI (it reads
the same storage settings as a worker, so it runs as a Kubernetes Job from the worker image and secrets):

- `initializeNewStore({ cms, facts, queue })` / `pilotswarm-store init`: creates a **new** store. It proves newness
  with a plain `CREATE SCHEMA` (no `IF NOT EXISTS`) for each schema and stops if any exists (the schemas it created
  are removed again), then installs the current generation, writes the reader floor and records a `done` transition.
  An interrupted initialization stays refused everywhere: drop its schemas and run it again.
- `migrateStore({ cms, facts, queue, approvedRoles, checks?, deniedRoles?, lease?, registry? })` /
  `pilotswarm-store migrate --approved-roles <roles> [--denied-roles <roles>] [--fencing-token <n>] [--identities <module>] [--dry-run]`:
  the explicit migration of an **existing** store. Under the session catalog's migration lock it first writes the
  transition record `store_transition` (target, destinations read back from the connections, approved roles, fencing
  token, holder) in one transaction. From then on the store is closed to runtime until the record is `done`.

  The record moves forward only: `open` → `blocked` → `drained` → `migrating` → `verifying` → `done`. Any state but
  `done` keeps the store closed (`STORE_TRANSITION_INCOMPLETE`), whatever locks are held.

  | State | Reached when |
  | --- | --- |
  | `open` | the record is written (before any change) |
  | `blocked` | the checks of phase `blocked` pass on every destination (the old generation is denied) |
  | `drained` | the checks of phase `drained` pass on every destination (nothing of it is left) |
  | `migrating` | the pending migrations start |
  | `verifying` | every destination's history is complete |
  | `done` | the opening step: one transaction that runs the checks of phase `opening` (effective permissions), rechecks every history and sets `done` |

  A failed check stops the run with `STORE_EXCLUSION_FAILED` at that state, with its evidence recorded; the store stays
  closed. Every write of the record, and every session catalog migration inside its own transaction, rechecks the
  database lock, the caller's external lock (`lease.assertHeld`, for example a rollout job's cluster Lease) and the
  fencing token under a row lock. The loss of either lock stops the writes at once (`STORE_TRANSITION_LOCK_LOST`); a
  holder whose token is no longer the recorded one writes nothing more (`STORE_TRANSITION_FENCED`).

  A resume reacquires both locks and needs a newer fencing token: the caller's lease generation (`lease.token`,
  `--fencing-token`), or without a lease the recorded token plus one. It recollects the `blocked` and `drained`
  evidence on every destination, compares the record (another target, destination set or set of approved roles is
  refused, `STORE_TRANSITION_MISMATCH`) and continues from the recorded state. An older or equal token is refused
  (`STORE_TRANSITION_FENCED`).

The default check, `liveExclusionCheck({ deniedRoles })`, refuses in phase `blocked` when a denied role can still log
in or has `CONNECT`, and in phase `drained` when a client backend of a role outside the approved roles is connected to
the destination's database (two samples), a prepared transaction exists, or the queue holds an unexpired lease (a
lease carries no role, so any unexpired lease refuses). It checks nothing in phase `opening`. PilotSwarm checks the
roles the operator supplies; it provisions none. Pass `checks` to add or replace checks; each check receives the
phase. The migrating process's identity configuration decides the compatibility default of the main-0113 upgrade, so
load the same identities as the runtime (`--identities`, a module whose default export registers them).

A HorizonDB facts store manages its own schema and is not part of this lifecycle yet.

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
- `PILOTSWARM_COPILOT_SDK_V2`
  Forces the Copilot SDK for every session on the worker. Unset or empty
  (default): the `copilot.sdk_v2` feature flag decides for each session owner
  at every turn. `v2` (or `true`, `1`) runs every session on
  `@microsoft/copilot-sdk` 2.x; `v1` (or `false`, `0`) on
  `@github/copilot-sdk` 1.x, whatever the flag says. The two runtimes resume
  each other's sessions, so a change takes effect at a session's next turn.
  `COPILOT_CLI_PATH_V1` and `COPILOT_CLI_PATH_V2` override each SDK's runtime
  binary; SDK 2 ignores a plain `COPILOT_CLI_PATH`. See
  `docs/proposals/copilot-sdk-v2-feature-switch.md`.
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
import { PilotSwarmClient, PilotSwarmWorker, declareToolIdentity, defineTool } from "pilotswarm-sdk";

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

// myTool is named "my_tool": declare its identity row (once per deployment)
declareToolIdentity("tool:my_tool", { runAs: "inherit" });

// Must forward tools to co-located worker
worker.setSessionConfig(session.sessionId, { tools: [myTool] });

const response = await session.sendAndWait("Hello!");
```

A per-session tool needs a `tool:<name>` identity row, like any deployment tool: without one it is offered to nobody
and every call is refused (`TOOL_UNDECLARED`). `setSessionConfig` binds the exact tool objects it is given to that one
session. The binding is replaced as a whole by the next `setSessionConfig` (a removed tool loses it at once, cached
handlers included) and is dropped when the session ends. It is never shared with another session that uses the same
tool object or name, and a child session does not inherit it. Every offer and every call is checked against the
session's current binding and the row's `visibleTo` and `runAs`. A built-in or agent package tool passed here keeps its
own row; a name given twice binds neither copy.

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
    workflowStepKinds: "default=agent,script,decision,spawn", // step kinds every session may run, whatever its identity; unset allows all (env PILOTSWARM_WORKFLOW_STEP_KINDS)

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

### Copilot Integration Id (`copilotIntegrationId`)

The GitHub Copilot API decides which models a caller sees by the integration
id the client declares. The Copilot runtime that the SDK starts declares its
own id. A model that Copilot offers only to another client, such as an
early-access model offered only to the Copilot CLI, is "not available"
through it.

`copilotIntegrationId` on a `github` provider sets the id for that type's
sessions:

```json
{
  "id": "github-copilot-cli",
  "type": "github",
  "copilotIntegrationId": "copilot-developer-cli",
  "models": [{ "name": "example-early-model" }]
}
```

How it works:

```
1. A session on the type gets its own pooled runtime process
2. That process starts with GITHUB_COPILOT_INTEGRATION_ID=<the id>
3. Sessions of every other type keep the runtime's default id
4. The model-catalog lookup for image support and the opt-in LLM
   distiller of context regeneration use the same id for such a session
```

Every shared and personal instance of the type uses the type's value. A user
with a personal instance of this type and of a plain `github` type, on the
same GitHub token, gets two runtime processes, one per id. Two types that
name the same id also get one runtime process each.

The catalog load refuses `copilotIntegrationId` on a provider that is not
`github`, and a value that is not 1 to 64 letters, digits, `.`, `_` or `-`
starting with a letter or digit. The error names the provider.

The id says which client is calling. Use the id of a client whose use you are
allowed to claim, and keep the type to the models that need it.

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
| `PILOTSWARM_WORKFLOW_STEP_KINDS` | unset (every kind) | The Workflow step kinds every session may run, whatever identity it runs as: one list, the same for every identity. Format: `default=kind,kind`. Kinds: `agent`, `script`, `decision`, `spawn`; control states (choice, parallel, request, wait, terminal) are never limited. Example: `default=agent,script,decision,spawn`. The retired mode names `managed` and `user` stop startup. Whether an owner-bound tree runs Workflows at all is its identity's `policy.features.workflows`. A step kind the list forbids is refused when a session saves, tests or starts a definition, and again before the step starts (`WORKFLOW_STEP_KIND_NOT_ALLOWED`, naming the kind and the setting), so an older definition cannot bypass it. Other gates, such as `PILOTSWARM_WORKFLOW_SCRIPTS`, still apply. A malformed value, a blank or whitespace-only one included, stops the worker, portal or MCP server at startup (`WORKFLOW_STEP_KINDS_INVALID`). Each worker checks the current value again before a step's effect starts and on each retry. Drain every worker that does not enforce it (an older image) before you rely on a tighter value. The `workflowStepKinds` option wins. Set the same value on the workers, the portal and the MCP server. |
| `PILOTSWARM_USER_SESSION_*` | (retired) | Retired. Any variable whose name starts with `PILOTSWARM_USER_SESSION_`, whatever its value (empty included), stops the worker, portal, MCP server or SDK client at startup (`USER_SESSION_SETTINGS_RETIRED`, naming the variables, never their values). What a session may use is declared per identity in its registration (`policy.features`, see [Identity feature policy](#identity-feature-policy)); interaction across trees is the registered interaction rule. |
| `PILOTSWARM_WORKFLOW_TEST_MODE` | off | Exactly `on` turns test mode on: the `update_workflow` operations `test`, `test_respond` and `test_advance`, test runs in reads, and test controls in the portal. Unset, empty or any other value: off. A session's Workflow Definition tests (`workflow_definition` `test`) run on every deployment without it. See [Durable workflows](../building/workflow-sessions.md). |
| `PILOTSWARM_IDENTITY_SESSIONS` | (not read) | No longer read. An owner-bound identity exists only when the deployment registers an owner-token-broker identity (with `registerIdentity()`, see the identity registry above). With one registered, an authenticated person can create identity sessions (`createSessionWithIdentity` naming the owner-bound identity): bound to the creator's identity for good, created private, and reachable only by their owner, by people the owner shares them with when `policy.sharing` allows it, and from their own session tree. Without one: creating one is refused (the generic `403 IDENTITY_NOT_BINDABLE`) and existing identity sessions do not run; their isolation applies either way. Facts, graph tools and skill search refuse with `IDENTITY_FACTS_DISABLED` throughout the tree when its identity declares `features.facts: "off"`. MCP cannot create or contact identity sessions on any transport. A named agent may run as you (`createSessionForAgentWithIdentity` naming the owner-bound identity, or a named child spawned in an owner-bound tree) only if every tool and MCP server it declares is supported as you: a tool the owner-bound guard runs in the tree or as the user, and an MCP server whose `identityContexts` (exact registered identity ids, with `identityContextsVersion: 2`; the retired `default`/`user` context form is refused at startup) list the identity and whose `allowedAgents` admit the agent. Workers publish each agent copy's answer (migration 0117, `identity_eligibility`) at start and after every agent-package refresh; the portal shows it in the new-session picker and refuses an ineligible agent with `IDENTITY_SESSION_DENIED` (400) naming what is off as you, failing closed when nothing is published; each worker checks again when it binds the agent. A Workflow's coordinating session (`createSessionForWorkflow`) runs as you on the same terms as a Generic session when the identity declares Workflows (the default); its Workflows and their steps inherit its identity. The identity schema (CMS migrations 0114-0118) is always present: every deployment applies it whether or not an owner-bound identity is registered, and it is inert until it is. Every session stores its exact identity name and provider pin (no session mode); without identity configuration that is `default` with the `ambient` pin and no owner pair, the session-group listings return the default-identity sessions they returned before, and the token, handoff, waiting, audit, stop and eligibility tables stay empty, under forced row security. The registry gates behaviour, never the schema, so registering an owner-bound identity later applies no migration. |
| `PILOTSWARM_IDENTITY_TOKEN_TENANT_ID` | none (required for user tokens) | The Entra tenant whose access tokens an identity session's owner may hand over, as a lowercase GUID (for example `00000000-0000-0000-0000-000000000000`). Read by the portal's token validator. Missing or malformed: every token route answers `503 IDENTITY_TOKEN_PROFILE_UNCONFIGURED` ("User tokens are not configured."). |
| `PILOTSWARM_IDENTITY_TOKEN_CLIENT_ID` | none (required for user tokens) | The full client ID of the app registration that requests the owner's token, as a lowercase GUID. A token issued to any other client is refused. Missing or malformed: as for the tenant. |
| `PILOTSWARM_IDENTITY_CREDENTIAL_PROVIDERS` | unset (no providers) | Comma-separated delegated credential provider IDs to load. An unset variable registers no built-in provider; an explicit empty or unknown selection refuses with `IDENTITY_TOKEN_PROVIDER_UNKNOWN`. Every resource in `PILOTSWARM_IDENTITY_TOKEN_RESOURCES` must name one registered provider. Set the same value on the portal and workers. See [Delegated credential provider extensions](../../identity-credential-providers.md). |
| `PILOTSWARM_IDENTITY_TOKEN_RESOURCES` | none (required for user tokens) | JSON `{key: {provider, displayName?, ...providerFields}}`: every resource a tool may ask the owner's credential for. There are no built-in resources. `key` is lowercase (`[a-z][a-z0-9_-]{0,31}`); `provider` is a registered credential provider ID; `displayName` is what the Allow prompt and Connected sessions show (default: the key). The remaining fields are resolved and validated by that provider. A tool names a resource by a provider-resolved audience; an audience no resource lists refuses with `IDENTITY_TOKEN_RESOURCE_UNKNOWN`. Malformed JSON or an invalid entry refuses with `IDENTITY_TOKEN_RESOURCE_INVALID`. Example for the built-in Entra provider: `{"example-api":{"provider":"entra","displayName":"Example API","resource":"api://example-api"}}`. That provider resolves the browser scope as `<resource>/.default` and accepts `audiences` (default: the resource). Set the same value on the portal and workers. See [Delegated credential provider extensions](../../identity-credential-providers.md). |
| `PILOTSWARM_IDENTITY_TOKEN_KEY_PROVIDER` | none | The data-key wrapper for user tokens. Only `key-vault` is accepted; any other value refuses with `IDENTITY_TOKEN_KEY_PROVIDER_REFUSED`. Unset: no key provider, so no token is stored or handed over. |
| `PILOTSWARM_IDENTITY_TOKEN_LIVE` | off | The live switch. Only exactly `1` lets the `key-vault` provider seal or open a token; otherwise it refuses with `IDENTITY_TOKEN_LIVE_DISABLED`. Leave it unset until the deployment is approved for live user tokens. |
| `PILOTSWARM_IDENTITY_TOKEN_KEY_VAULT_HOST` | none (required for `key-vault`) | The Key Vault host of the wrapping key, for example `<vault-name>.vault.azure.net`. |
| `PILOTSWARM_IDENTITY_TOKEN_KEY_NAME` | none (required for `key-vault`) | The wrapping key's name in that vault, for example `<key-name>`. |
| `PILOTSWARM_IDENTITY_TOKEN_KEY_VERSIONS` | none (required for `key-vault`) | A comma-separated allowlist of the key versions (32 lowercase hex characters each) that may wrap or unwrap. Every entry must be a valid version: an empty entry (for example a trailing comma) or any other malformed entry refuses the whole setting. Keep a retired version listed until no stored token uses it. |
| `PILOTSWARM_IDENTITY_TOKEN_KEY_ID` | none (required for `key-vault`) | The active key, as `https://<vault-name>.vault.azure.net/keys/<key-name>/<version>`. Its host, name and version must match the three settings above. An unwrap answer for another key is refused. |
| `PILOTSWARM_IDENTITY_PORTAL_VAULT_CLIENT_ID` | none (required for `key-vault`) | The client ID (lowercase GUID) of the portal's dedicated vault identity. Set it on the portal and the workers. |
| `PILOTSWARM_IDENTITY_WORKER_VAULT_CLIENT_ID` | none (required for `key-vault`) | The client ID (lowercase GUID) of the workers' dedicated vault identity. Set it on the portal and the workers. |
| `PILOTSWARM_IDENTITY_VAULT_CLIENT_ID` | none (required for `key-vault`) | This process's own vault identity: the portal's or the worker's client ID from the two settings above. It must equal the projected workload identity (`AZURE_CLIENT_ID`); the provider never falls back to another identity. The projected tenant (`AZURE_TENANT_ID`) must be a canonical GUID (`8-4-4-4-12` hex). |
| `PILOTSWARM_IDENTITY_TOOL_AUDIT` | `off` | `on` writes one `identity_tool_calls` row (migration 0116) for every tool call made as the user in an owner-bound session (every tool that declares `identityCredential: "user"`): chat calls, agent-step sessions and Workflow script steps. The trusted delegate writes it: an `attempt` row before the send (if it cannot be written, nothing is sent), settled after; a refused call gets one row with its code. No token, header, argument or result is stored. `on` with no audit table in the catalog gives no user-token delegation (`IDENTITY_AUDIT_UNAVAILABLE`), so such calls refuse. Unset or `off`: no row for any source; only the services' own logs and the worker's `[identity] ...` log line remain. Any other value, a blank one included, stops the worker at startup (`IDENTITY_TOOL_AUDIT_INVALID`). The `identityToolAudit` worker option wins. |
| `PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS` | `15000` | How often each worker with user-token delegation reads the operator's emergency stop (migration 0116), in milliseconds; at least `1000`. Unset or not a whole number: 15 s. When it reads a new stop, the worker aborts its calls made as users and its waits for an owner's approval, and closes its MCP relays. Every call also checks the stop itself before a token is handed out or sent, so this only bounds how fast calls already in flight end. See [Emergency stop of user tokens](#emergency-stop-of-user-tokens). |
| `PILOTSWARM_IDENTITY_TOKEN_STOP_UNVERIFIED_MS` | three polls (`45000` with the default poll) | How long a worker with user-token delegation lets its calls made as users go on while it cannot verify the operator's emergency stop, in milliseconds; at least one poll (`PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS`). Unset or not a whole number: three polls. Each read of the stop gives up after one poll, and never later than 10 s; a read that fails or gives up does not count as verified. Once no read has succeeded for this long, the worker aborts its calls made as users and its waits for an approval with `IDENTITY_TOKEN_STOP_UNAVAILABLE` and closes its MCP relays, and keeps doing so at each poll until a read succeeds again. It logs one line when this starts and one when it ends. See [Emergency stop of user tokens](#emergency-stop-of-user-tokens). |
| `PILOTSWARM_WORKER_SHUTDOWN_GRACE_MS` | `15000` | A worker's shutdown waits for its runtime to drain (`PILOTSWARM_WORKER_SHUTDOWN_TIMEOUT_MS`, 60 s by default), then this long for the release of its sessions and the closes; a step still waiting then is left behind and the process exits. |
| `PILOTSWARM_PORTAL_SHUTDOWN_TIMEOUT_MS` | `20000` | The portal's whole shutdown ends within this. Unset with embedded workers: their own budget (`PILOTSWARM_WORKER_SHUTDOWN_TIMEOUT_MS` plus `PILOTSWARM_WORKER_SHUTDOWN_GRACE_MS`) plus 5 s. |

### Identity feature policy

What a session may use is declared by its identity's registration, in `policy.features`. The retired
`PILOTSWARM_USER_SESSION_*` variables and the `userSessionSettings` option are refused at startup.

```js
registerIdentity({
    id: "personal", label: "Personal", provider: ownerTokenBrokerProvider(),
    // Optional: lines the picker shows when this identity is chosen (1-6 lines). PilotSwarm adds none of its own.
    notice: ["Personal sessions are in beta.", "- When your sign-in expires, the session asks you to allow it again."],
    policy: { ownerBound: true, sharing: "private", features: { canvasKv: false, canvasApps: false, facts: "off" } },
});
```

The names, labels, descriptions and notices are the deployment's; PilotSwarm assumes none of them.

| Feature | Default | Effect |
|---|---|---|
| `workflows` | `true` | `true` lets the identity's owner-bound sessions use Workflows, a Workflow's coordinating session created as you included; their steps follow the one `PILOTSWARM_WORKFLOW_STEP_KINDS` list like every other session's. `false` removes the Workflow tools and prompt section from them, refuses a Workflow create as that identity (`IDENTITY_SESSION_DENIED`), and refuses every Workflow step of its trees (`WORKFLOW_STEP_KIND_NOT_ALLOWED`, naming `policy.features.workflows`). |
| `canvas` | `true` | `false` removes the canvas tools from the identity's owner-bound sessions. |
| `canvasScripts` | `false` | Only an explicit `true` lets the identity's canvas pages and HTML previews run their own scripts in the portal. Otherwise they are shown as page source text, with no frame, so the browser never parses them. |
| `canvasActions` | `true`; `false` for an owner-bound identity | Whether the identity's canvases take page actions (`responseContract`, `[canvas-action]` messages) and reach session files and declared commands. An owner-bound identity needs an explicit `true`: a page there acts with the owner's sign-in. Otherwise its canvases are display-only and such a draw, page action or file call is refused. It does not cover a scripted page's read of the session's own text artifacts, which comes with `canvasScripts`. |
| `canvasKv` | `true` | `true` lets the identity's owner-bound sessions use `canvas_kv`, and lets the portal read and write their canvas KV. `false` refuses them with `IDENTITY_TOOL_NOT_SUPPORTED`. Warning: canvas KV is shared by every viewer of a canvas. `true` is safe only with per-caller permission checks. |
| `canvasApps` | `true` | `true` lets the identity's owner-bound sessions use `find_canvas_app` and `publish_canvas_app`. `false` refuses them with `IDENTITY_TOOL_NOT_SUPPORTED`. Warning: finding app templates is safe, but publishing a live canvas is not. One feature covers both. |
| `facts` | `"on"` | `"on"` lets the identity's owner-bound sessions use facts, graph and skill search (`store_fact`, `read_facts`, `delete_fact`, `bulk_store_facts`, `facts_*`, `graph_*`, `search_skills`, `manage_embedder`), and lets the portal show their facts to the owner. `"off"` refuses them with `IDENTITY_FACTS_DISABLED`. `"on"` is not user-scoped yet: the fact store, graph and skill search are deployment-wide. |

A session's features come from the identity its stored exact name binds under its stored provider pin. A session whose
identity does not resolve (an unregistered name, a legacy or missing pin, or a pin of another provider) gets the most
restrictive policy: every feature off. Today the features apply to owner-bound identities; a restriction
declared on an identity that is not owner-bound stops startup (`IDENTITY_REGISTRY_INVALID`), because it would not be
enforced. An unknown feature key or a bad value stops the registration (`IDENTITY_REGISTRY_INVALID`). The features are part
of the identity configuration fingerprint. With nothing registered, the implicit default identity keeps today's regular
sessions, canvas scripts included, and its fingerprint is unchanged.

To keep an owner-bound identity isolated, register an interaction rule that refuses other trees and declare
`features: { canvasKv: false, canvasApps: false, facts: "off" }`. A Workflow script step never runs these tools, whatever
the features. The agent-package tools (`publish_agent_package`, `import_agent_package` and the rest) are never available to
an identity on the legacy session contract (below); no feature changes that. A declared identity gets them only when
`toolScopeOverrides` lists it by exact name.

### Identity session policy

How an identity's sessions run is declared in its registration, in `policy.session`. The block is complete or absent:

```js
registerIdentity({
    id: "personal", label: "Personal", provider: ownerTokenBrokerProvider(),
    policy: { ownerBound: true, sharing: "private", session: {
        nativeSubagents: false, customAgents: false, fileHooks: false, teardownResume: false,
        skills: "byName", workflowBinding: false, agents: "eligible",
    } },
});
```

| Key | Values | Effect |
|---|---|---|
| `nativeSubagents` | `true`, `false` | Native tasks (`task`), when the worker runs them. |
| `customAgents` | `true`, `false` | The worker's custom agents. They exist only where native tasks run. |
| `fileHooks` | `true`, `false` | File hooks. |
| `teardownResume` | `true`, `false` | The retry of a turn after the session's process ended. |
| `skills` | `"any"`, `"byName"` | `"byName"`: `load_skill` loads static and published skills by name only (no path, no unload). |
| `workflowBinding` | `true`, `false` | `false`: no Workflow binds the session, and its children carry none. |
| `agents` | `"any"`, `"eligible"` | `"eligible"`: a named agent runs only when it lists the identity. |

The key names are exported as `IDENTITY_POLICY_SESSION_KEYS`; an application declares the block only when the SDK it runs
with exports them. A partial block, `null`, an unknown key or a bad value stops startup (`IDENTITY_REGISTRY_INVALID`,
naming the identity and the keys, never values). An explicit block is taken as declared, regular values on an
owner-bound identity included. The block is frozen at seal; every session reads it from its bound identity, warm resume
included, never from the provider kind or `ownerBound`.

**Legacy contract.** A registration without the block keeps the access it had before the block existed, frozen when the
registry is sealed and the tools are validated. An owner-bound identity on the owner-token broker gets the values above
(`REGULAR_SESSION_POLICY` and `LEGACY_RESTRICTED_SESSION_POLICY` are exported), and its tools are compiled into exact-name
sets: what it ran before still runs; a stamp-class or denied tool stays refused (`IDENTITY_USER_AUTH_UNAVAILABLE`,
`IDENTITY_TOOL_NOT_SUPPORTED`) even when `toolScopeOverrides` lists the identity, deployment tools included; a name the
validation did not see is refused. Every other identity gets the regular session and keeps every built-in it saw before.

**Declared contract.** For an identity with the block, no credential class decides a call: its rows do. A built-in that
the legacy route refused (stamp class or deny list) is listed by default for the default identity and the legacy
identities only; a declared identity gets it only when `toolScopeOverrides` lists it. When you opt an identity in,
correct its `toolScopeOverrides` so that it lists only what the identity may run.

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

When a call finds the stored token for its tree, owner and resource expired,
the worker drops that token and the call continues exactly as in a session that
never had one: it asks the owner for approval and waits up to two minutes. When
the owner clicks Allow, the same call sends once with the fresh token. Without
an answer it fails with `IDENTITY_TOKEN_APPROVAL_TIMEOUT`, and the session shows
that it is waiting on the owner's approval. A denied or cancelled request stays
refused. The expired token is never sent, and no other credential is used. An
MCP server call that acts as the owner waits less, because the MCP client has
its own time limit: it answers `IDENTITY_SIGNIN_PENDING`, and the request stays
open for 12 hours for the next call.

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
the deployment's own credential and is refused in an owner-bound session.

A tool that sends its own request instead calls
`ctx.getToken({ audience, describe }, { method, url })`. It gets the owner's
bearer token (`{ token, expiresOnTimestamp }`, the `@azure/identity`
`AccessToken` shape) after the same checks `userFetch` makes before it sends:
the owner's own owner-bound session, a registered owner-bound identity, and the
broker's dispatch check. A refusal throws the same coded errors; nothing falls
back to another identity. `ctx.identity` names the tree's registered logical
identity, so the tool can select its credential by identity.

User-token storage is created by migration 0116, which every deployment applies
(see `PILOTSWARM_IDENTITY_SESSIONS`), and is forward-only. Every
token write and every revoke or eviction locks the tree's generation row
first. An insert trigger refuses a request, handoff or token row that lacks
this release's writer epoch: the insert fails at once with
`IDENTITY_TOKEN_WRITER_OUTDATED` and its transaction rolls back, so a writer
that does not follow that lock order does not go on to take locks. A worker
from this release treats `IDENTITY_TOKEN_WRITER_OUTDATED` as final: it returns
no token, not even a stored one.

The token rows are also fenced to this release. Request, handoff, token and
waiting rows are under forced row security: a connection sees or writes them
only after it sets `pilotswarm.identity_epoch` to this release's value, which
the session catalog does on every connection before the pool hands it out. A
process that sets nothing (for example a binary from before owner-bound identities during a
rollout overlap or after a rollback) finds no stored token, request or
handoff, and every token write it tries is refused: its owner-bound requests
fail closed. A revoke from such a process still invalidates the tree, and a
session delete from it also removes the tree's token rows.

A revoke sweep from a process without the epoch cannot see the fenced rows,
so it removes none. The sweep keeps the owner's sweep marker unchanged for a
writer that lacks the epoch and is subject to row security, so the revoke
status stays `revoking` instead of reporting `revoked` while encrypted rows
remain. Those rows are never served, because the revoke moved a generation;
the next sweep from this release (the owner's next revoke-status request) or
expiry removes them, and only then does the status become `revoked`.

The portal and worker Deployments use the `Recreate` strategy: each stops its
old pods before it starts new ones, so an old and a new pod of the same
Deployment never run together. Expect a short outage of that component on
every rollout. Migrations run when the catalog starts. Hard deletes of
session rows stay offline, as below.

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
every owner-bound token operation fails closed. Do not revert the schema below
0115. Sessions are only soft-deleted online; deleting session rows outright is
an offline operation, with every portal and worker stopped.

Rollback: a worker or portal built before owner-bound identities has no identity guard. It
would serve user-mode sessions with the deployment's own credentials, and its migrator does
not reject a schema newer than its own migration list. A deployment that turns
identity sessions on should block rollback of the worker and portal below the
first release that has the identity schema; PilotSwarm's deploy scripts do not
enforce this. During a rollout the portal refuses every new owner-bound session
(Generic or named) while any live worker in the registry does not advertise the
owner-bound agent check (`runAsMeAgentCheck`); drain older workers to open it.
Sessions an older worker already serves are not fenced by this: drain those
workers before turning on named agents as you.

### Emergency stop of user tokens

An admin can stop every use of user tokens at once, with no restart, through
the API operation `setIdentityTokenStop`
(`PUT /api/v1/identity-sessions/stop`, body `{ "stopped": true, "reason": "..." }`;
`reason` is optional, at most 200 characters). `getIdentityTokenStop`
(`GET /api/v1/identity-sessions/stop`) reads the state: `stopped`,
`generation`, `changedAtUtc`, `changedBy` and `reason`. Both need a
signed-in admin, for reading and for changing, whatever
`AUTHZ_ENFORCE_OWNERSHIP` says. Anyone else gets `403 FORBIDDEN`, and the
refusal is audited. That includes every visitor of a portal without sign-in
(auth provider `none`), even though such a portal treats them as admins for
other operations. The changer recorded is the signed-in admin from the
portal's authentication, never a field of the request. Every change is
audited as `identity_token_stop`. The flag is one row in the catalog
(migration 0116), which every deployment applies.

While the stop is on:

- the portal refuses every token submit before it reads the request, seals or
  writes a handoff; a deny is still taken;
- the token store reads the stop again in the transaction that writes an
  approval, and that read is serialized with the stop itself (the approval
  holds the stop row with `FOR SHARE`; `setStop` updates it). A stop that
  commits while a token is being checked and sealed refuses the approval:
  no handoff is stored and the request stays pending. A stop issued while an
  approval is being written waits until that write commits; the approval
  is then never delivered, because every later check sees the stop. A deny
  does not read the stop;
- the worker's token broker refuses every request for a token, a stored token
  included, and a wait for the owner's approval ends at its next poll (every
  second), so an approval that arrives late is never delivered;
- the last check before a call is sent refuses it (the same query as the
  revoke check);
- each worker with user-token delegation reads the flag every
  `PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS` (default 15 s) and then aborts its
  calls made as users that are in flight, its token requests and waits for an
  approval (also one that is waiting on a store read: what that read returns
  is neither delivered nor stored), and its MCP relays, whose requests go
  through the same calls. The flag keeps the generation of the last stop
  (`last_stop_generation`), and a resume keeps it, so a worker that misses a
  stop and resume between two reads still aborts the work it had admitted
  before the stop.

A worker admits no call made as a user before its first read of the flag: at
start-up it reads the flag once (bounded like every read, at most 10 s) before
it turns on delegation. Until a read succeeds, every such call is refused with
`IDENTITY_TOKEN_STOP_UNAVAILABLE` before anything is read or sent, and no MCP
relay opens. Each call is also bound to the last stop it was admitted under
(read when its token is requested): the last check before it is sent refuses
it with `IDENTITY_TOKEN_STOPPED` when a stop came since, even one that was
already lifted again. One registration covers the call from its admission,
through the token request, to the end of the response, so the worker's abort
reaches it at every step.

Those calls answer `IDENTITY_TOKEN_STOPPED` (503, "Calls made as users are
stopped by an administrator."). A flag that cannot be read refuses the call
(`IDENTITY_TOKEN_STORE_UNAVAILABLE` in the worker,
`IDENTITY_TOKEN_STOP_UNAVAILABLE` on the portal). A worker that cannot verify
the flag, because its reads fail or do not answer in time, ends its active
work too: once no read has succeeded for
`PILOTSWARM_IDENTITY_TOKEN_STOP_UNVERIFIED_MS` (three polls, 45 s by default),
it aborts its calls made as users, its token requests and waits, and its MCP
relays with `IDENTITY_TOKEN_STOP_UNAVAILABLE` ("The stop state of user tokens
is unavailable."), at every poll until a read succeeds again. Shorter outages
abort nothing; each call still checks the flag itself. A request that was
already sent when the abort came may still have reached the service.

The stop is required, not optional. Delegation and token intake refuse when
the flag cannot be checked:

- the worker's token broker refuses every token request, and every
  dispatch check, when its token store has no stop reader, the row is
  missing or the read fails (`IDENTITY_TOKEN_STORE_UNAVAILABLE`);
- a worker whose catalog token store cannot read the stop does not enable
  user-token delegation. It logs `[identity] user-token delegation not
  enabled: IDENTITY_TOKEN_STOP_UNAVAILABLE`, and its owner-token tools refuse as
  they do without delegation;
- the portal refuses a token submit when its transport cannot read the stop
  (`IDENTITY_TOKEN_STOP_UNAVAILABLE`). A deny is still taken.

Rollout: workers and portals from before the stop ignore it. Upgrade or drain
both before you rely on the stop. `PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS`
(15 s by default) is how often each worker reads the flag. It is not a
guaranteed time by which calls in flight are aborted.

Resume with `setIdentityTokenStop` and `{ "stopped": false }`. The stop deletes
and revokes nothing: stored tokens stay as they were and are used again after
the resume, until they expire or their owner revokes them. To also end the
stored tokens, owners revoke them (Connected sessions). `PILOTSWARM_IDENTITY_TOKEN_LIVE`
stays the startup switch and is not changed by the stop.
