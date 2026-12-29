# Access, sharing & security

This page explains who can see and act on a session, how to share your work
with teammates, and the rules PilotSwarm enforces. It applies across the
browser portal, CLI, and MCP server — they share one runtime and one set of
rules.

> **When these rules are active.** Ownership enforcement is a per-deployment
> setting (`AUTHZ_ENFORCE_OWNERSHIP`). On a single-user or no-auth deployment
> there is nothing to isolate and everything below is inert — you are always
> effectively the admin. On a shared, authenticated deployment the rules apply
> as written.

## Who you are: identity and roles

You sign in through your deployment's identity provider (Microsoft Entra in
production; a [dev-auth roster](./mcp-local-setup.md) for local testing). PilotSwarm
derives a stable identity — a `(provider, subject)` pair — plus one **role**:

| Role | Who | What it grants |
|---|---|---|
| **user** | A person doing their own work | Full control of their own sessions; collaboration on sessions shared with them; read of the shared knowledge stores |
| **admin** | A fleet operator | Everything a user can do, **plus** fleet-wide visibility, any-session management, system sessions, and operational tooling |
| **anonymous** | No-auth deployments only | Equivalent to admin (nothing to isolate) |

Your role comes from your identity provider (an Entra app-role assignment, or
the dev persona's role). PilotSwarm never issues its own tokens, and access is
decided fresh from your live token on every request — so **revoking access is
done at the identity provider**: remove the assignment and access ends when the
current token expires (typically within an hour).

## Ownership

Every session has exactly one **owner** — the identity that created it. Ownership
is stamped durably and inherited by any sub-agents the session spawns. You always
have full control over sessions you own.

System sessions (Sweeper, Resource Manager, etc.) are owned by the system, not by
any person.

## Visibility: sharing with everyone

Each session tree has a **visibility** that its owner controls:

| Visibility | Who can read | Who can send / act |
|---|---|---|
| **private** (default) | Owner + admins | Owner + admins |
| **shared_read** | Everyone signed in | Owner + admins |
| **shared_write** | Everyone signed in | Everyone signed in |

`shared_read` and `shared_write` are **deployment-wide** — they open the session
to every authenticated user of that deployment. `shared_write` implies read.

The default for new sessions is set per-deployment (`SESSIONS_DEFAULT_VISIBILITY`,
usually `private`).

## Targeted shares: sharing with specific people

On top of visibility, an owner can grant **specific people** access to a session,
at **read** or **write** level. Use this to collaborate with a named teammate
without opening the session to the whole deployment. Visibility and targeted
grants stack — your effective access is the most permissive of: being the owner,
the visibility level, any targeted grant to you, or being an admin.

Only the **owner** (or an admin) can change visibility or manage grants.

## The rules, in one table

For a given session, your access resolves to:

| You want to… | Allowed if you are… |
|---|---|
| **Read** (view transcript, events, history, metrics, artifacts, live updates — and place the session in one of *your own* groups) | owner · admin · visibility is shared_read/shared_write · granted read or write |
| **Write** (send a message, answer a question, stop a turn, upload an artifact) | owner · admin · visibility is shared_write · granted write |
| **Manage** (rename, switch model, cancel, complete, delete artifacts) | owner · admin |
| **Destroy** (delete the session) | owner · admin |
| **Share** (change visibility, grant/revoke access) | owner · admin |

Read/write can be delegated by sharing; manage, destroy, and share stay
**owner-only** (admins can always do everything).

### The unit of sharing is the whole session tree

Sharing applies to a session **and all of its sub-agents** — the entire tree,
rooted at the top-level session. This is deliberate: a run and the sub-agents it
spawns are one piece of work.

- You cannot share a single sub-agent, or open part of a tree while keeping the
  rest private — it is all-or-nothing per tree.
- There is **no per-node override**: a child never has different access from its
  root. Setting visibility or a grant on any node in the tree applies to the
  whole tree.

### Groups are private, and don't affect access

A **session group** is *your* private way of organizing the sessions you can
see — like folders in a mail client. Groups carry **no sharing semantics**, and
your grouping is **never visible to anyone else**:

- Everyone sees **only their own groups** — in the sessions list, in
  `listSessionGroups`, everywhere. That includes admins.
- **Sharing a session never reveals the owner's group.** The recipient sees the
  session ungrouped and can place it into one of **their own** groups; neither
  side's organization affects the other.
- **Read access is enough to place** a session in one of your groups —
  organizing something you can see is your business, not a management action on
  the session.
- Putting sessions in a group does not share them, and **sharing one session in
  a group shares only that session's tree** — not the group and not the other
  sessions in it. To share several grouped sessions, share each one.
- **Deleting a group only deletes your organization** — the sessions themselves
  are untouched.

### Sessions you can't see simply aren't there

If you don't have access to a session, it doesn't appear in your lists, and
looking it up by id returns **not-found** — not "forbidden." PilotSwarm won't
confirm that a session you can't see even exists (no existence oracle). A session
you can *read* but not *write* returns a clear "write access required — ask the
owner" message when you try to act.

### Links are locators, not grants

The portal's **Copy link** puts a `?session=<id>` deep link on your clipboard.
The link only *points at* the session — opening it never grants access. If the
session is private with no grants, only the owner and admins can open the link
(the portal warns you when you copy a link in that state); share the session
first if you want a teammate to be able to follow it. Someone without access
who opens a deep link gets an explicit error — *"This session was not found or
has not been shared with you"* — deliberately the same message whether the id
is wrong or the session simply isn't shared — instead of being silently
dropped onto a different session.

## When a session's identity does not allow sharing

A session runs as one identity for good, and a deployment can register an identity whose sessions are never shared (for
example sessions that run with your own sign-in). On such a session the portal keeps the Share controls visible but
disabled, and shows why, in the deployment's words, right beside them and in the session details — never only as a
tooltip. Nothing is sent when you click a disabled control. If the policy changed after the page loaded, the refused
request shows the current reason and the session is read again; the change is not retried. You can still make the
session private, remove existing grants and remove an existing public canvas link. Someone without access to the session
sees the same "not found" as for a session that does not exist, never the reason.

An identity can also allow sharing to read only. Then the write choices are off, with the reason beside them, and an
existing write share counts as read.

## Sharing a session that uses your sign-in

A deployment can let you share a session that runs with your own sign-in. The session starts private, and only you can
share it. An administrator sees it only if you share it with them.

- A person with **read** access sees the conversation, including what the session read with your sign-in.
- A person with **write** access can make the session act with your sign-in, also where you already pressed Allow.
  Access says so where you give it. Give write access only to people you would let act for you.
- New sign-in requests still come to you alone. Your connected sessions, the **Your sign-in** tab, settings, files,
  deletion and sharing stay yours. Public canvas links are not available.

To end this, remove the share or make the session private. To stop the sign-in itself, open **Connected sessions**.

If sharing becomes unavailable while Access is open, the dialog clears draft changes that would widen access.
After a rejected visibility change, pending grant removals remain available to apply.
Opening Access when sharing is already unavailable does not mark existing grants for removal.
Review the displayed grants before applying cleanup; a failed grant operation can refresh them from the server.

## System sessions

System sessions are readable (metadata + transcript) by everyone by default, but
only admins can interact with or restart them. A deployment can hide them from
users entirely (`SESSIONS_SYSTEM_VISIBILITY=admin`).

System-session trees follow deployment policy, not user sharing settings, so
this rule also applies to their sub-agents. The portal do not offer
visibility or new-grant actions for these trees. Administrators can still remove
existing individual grants. REST, Web, MCP, portal, and direct SDK attempts to
change visibility or add a grant return `409 SYSTEM_SESSION_PROTECTED` after
normal authorization. Stored individual grants are inactive while a tree is a
system session; removing one is allowed but cannot be undone by adding it back
until the tree is no longer a system session.

## Admins and break-glass

Admins can see and act on any session in the fleet. This is intentional — admins
are operators — but it is **not invisible**: an admin reading a private session
they don't own is recorded as a **break-glass** access in the audit log. Share
grants, visibility changes, and denied operations are audited too. Owners can see
audit entries about their own sessions ("who accessed my session"); admins can
see the full audit surface.

## Identity in messages, and how agents weigh it

When more than one person can write to a session, every message carries a
server-stamped **sender** (who sent it, and their relation to the owner —
`owner`, `collaborator`, or `admin`). You'll see this in the transcript as a
speaker label; your own messages read as **"You"**.

In a shared session the agent is told that **the owner's directives are
authoritative**: it helps collaborators when their requests fit the owner's
goals, but if a collaborator's request conflicts with or would redirect the
owner's mission, it won't silently comply — it says so, and defers to the owner.

**Session-to-session (agent) messaging** is a separate channel: one session's
agent can message another session. A message from a session owned by a **different
user** is delivered but framed as **advisory** — the receiving agent's own task
takes precedence, and it declines anything that distracts from or contradicts its
mission. Messages within your own session tree (same owner) and to/from system
sessions are unaffected.

Two things identity is **never** used for:

- **It is not the security boundary.** Every action is authorized at the server
  before it reaches the agent. The agent never decides whether an action is
  allowed — a message from someone without access is rejected before delivery,
  not handed to the agent to judge.
- **It does not select credentials.** A session always runs on its **owner's**
  credentials. A collaborator writing to your session does not run on your key
  for their own work, and cannot swap the session onto theirs. One session, one
  credential owner. "Share" means share, not delegate your credentials.

## Choosing a new session's identity

The model-and-agent creation flow offers an Identity section even when the deployment lists no agents or Workflows.
Choose an available identity, then select **Create Session**. Each new picker starts with the deployment's default identity selected.
If identity discovery is loading or fails, creation stays disabled. Use **Retry** after a failure; retrying does not create a session.

## Deployment settings

Operators control the posture with these environment variables:

| Variable | Values | Meaning |
|---|---|---|
| `AUTHZ_ENFORCE_OWNERSHIP` | `true` / `false` | Enforce the rules above. `false` = legacy everyone-sees-everything, but still records would-be denials for a safe dark-launch. |
| `SESSIONS_DEFAULT_VISIBILITY` | `private` / `shared_read` / `shared_write` | Visibility for newly created sessions. `shared_write` reproduces the old trusted-team behavior. |
| `SESSIONS_SYSTEM_VISIBILITY` | `read` / `admin` | Whether users can see system sessions at all. |
| `PILOTSWARM_USER_SESSION_*` | retired | Any such variable stops startup (`USER_SESSION_SETTINGS_RETIRED`, by name). What a session may use is declared by its identity's registration. |

What an owner-bound session may use (Workflows, canvases, canvas page scripts,
canvas KV, canvas apps, and facts, graph and skill search) is declared per
identity in its registration, `policy.features`; see
[Identity feature policy](../developer/reference/configuration.md#identity-feature-policy).
Undeclared, each is on as for regular sessions, except canvas page scripts,
which need an explicit `canvasScripts: true`, and page actions on an
owner-bound identity's canvases, which need an explicit `canvasActions: true`. A session whose identity does not
resolve gets none of them. Whether sessions with different identity bindings
may message, control, inspect or read each other is the deployment's
registered interaction rule.

Facts are not user-scoped yet: the fact store, graph and skill search are
deployment-wide. Warnings:

- `facts: "on"` is unsafe until the server scopes fact reads, writes and
  searches to the signed-in user's session tree.
- `canvasKv: true` is safe only with per-caller permission checks. Every
  viewer of a canvas can change its KV.
- `canvasApps: true`: finding app templates is safe, but publishing a live
  canvas is not. The one feature turns on both.

To keep owner-bound sessions isolated, register an interaction rule that refuses
other trees, and declare on the owner-bound identity:

```js
policy: { ownerBound: true, sharing: "private", features: { canvasKv: false, canvasApps: false, facts: "off" } }
```

`SESSIONS_DEFAULT_VISIBILITY` affects only sessions created after the setting
is deployed. Migration `0029` stamps existing sessions as `private`; changing
the default does not reopen them. Before enabling ownership enforcement on an
existing collaborative stamp, explicitly share/update the session trees that
should remain collaborative, or leave enforcement disabled while owners make
that transition.

## Audit of calls made as you

In an owner-bound session, a tool that acts as you (one that declares
`identityCredential: "user"`) sends your delegated token to the service. The deployment decides whether
PilotSwarm also keeps its own record of each such call, with the worker setting
`PILOTSWARM_IDENTITY_TOOL_AUDIT`:

| Value | Meaning |
|---|---|
| unset or `off` | No internal per-call audit. No row is written for any call: chat, agent step or Workflow script step. The only records are the services' own audit logs (under your name) and the worker's `[identity] ...` log line. |
| `on` | One row per call in the `identity_tool_calls` table. |

Any other value, a blank one included, stops the worker at startup with
`IDENTITY_TOOL_AUDIT_INVALID`, naming the setting.

With the audit on, each row names:

- you (provider and subject) and the root of your session tree;
- the session whose tool ran: your chat session, an agent step's session, or
  the Workflow's session for a script step;
- for a Workflow script step, also its run, node execution and step;
- the tool, the service (the resource key from `PILOTSWARM_IDENTITY_TOKEN_RESOURCES`), the start and end time;
- the outcome: `attempt` while the call runs, then `ok`, `HTTP_<status>`, an
  error code, or `IDENTITY_OUTCOME_UNKNOWN` when the request left and no answer
  came back. A call refused before it is sent gets one row with the refusal's
  code.

Each row also holds the call's base URL (scheme, host and path, at most 512
characters). A row never holds a token, a header, the
query string, the request body or the result. The row is written before the call is sent; if it
cannot be written, nothing is sent. If the audit is on and the deployment has
no audit table, calls made as you are refused rather than run unaudited.

Row-level security limits reads to the owner's own rows, and lets a row change
only from `attempt` to its final outcome, once. The portal's read also names the
owner in its own query, so a database login that bypasses row security still
reads only that owner's rows.

### Seeing the calls made as you

In the portal, an owner-bound session's Inspector has an **As you** tab. It lists
the calls made as you anywhere in that session's tree (the session, its agent
steps and its Workflow script steps), newest first, at most 200. Each line shows:

- when the call started and ended (in your own time zone; "Running" while it is still out);
- the tool;
- the target host only, never the path or query of the address;
- the service (the resource key);
- the outcome;
- the Workflow step, for a script step's call.

It never shows arguments, request or response bodies, tokens, URL paths, call
ids or owner fields. Only you see the tab: anyone else, admins included, gets
"not found" for the session, and a session that does not run as you has no such
list. The tab reads the API operation `listIdentityToolCalls`
(`GET /api/v1/sessions/:sessionId/identity-tool-calls`), which answers the same
fields with the same rules.

With `PILOTSWARM_IDENTITY_TOOL_AUDIT` unset or `off`, no row is written, so the
list stays empty: "No calls made as you in this session yet."

## Delegated tools and credentials

An owner-bound tree never mixes identities. Every outbound authenticated call uses
your token, through the token broker. A tool with no user-token path is refused
with `IDENTITY_USER_AUTH_UNAVAILABLE`. Tree-local tools (canvas, tree facts,
Workflows, spawn, messaging inside the tree) make no authenticated outbound call,
so they run as in any other session. Inside an identity tree, the worker's own
credential sources (`DefaultAzureCredential`, workload-identity token reads)
throw `IDENTITY_STAMP_CREDENTIAL_REFUSED`.

**Models.** Your identity does not change which models or model providers you
can use. An owner-bound session lists, picks and switches models, starts sub-agents
and Workflows, and regenerates its context with the same models and providers
as a regular session of yours: the providers you may use. The `decide` tool and
the regeneration distiller call the provider through its own inference boundary:
only the provider's resolution and send run there, with the provider's own
credential; admission, budget and the usage ledger stay in your tree, and a
failure never falls back to another model or provider. Who may call `decide`
is still the deployment's choice (`toolScopeOverrides`); without an entry, only
the default identity may call it.

Whether a transcript may go to a model at all during regeneration is the
deployment's choice, the same for every identity:
`PILOTSWARM_REGEN_DETERMINISTIC_ONLY=1` sends nothing by either distiller path
(the deterministic package only), and the in-process distiller sends only with
`PILOTSWARM_REGEN_LLM_DISTILLER=1`. A regeneration you request as deterministic
(`distillMode: "deterministic"`) sends nothing to any model, by either path, and
so does a regeneration started before this release: only a regeneration the
current runtime accepted as an llm request may use a model.
When a path may send, it sends only to a provider your session may use.

**Resources.** The deployment names every service a tool may ask your token
for in `PILOTSWARM_IDENTITY_TOKEN_RESOURCES` (JSON
`{key: {displayName, resource, audiences?}}`); there are no built-in
resources. The Allow prompt and Connected sessions show the resource's
`displayName`. The browser asks Entra for `<resource>/.default` only.

In **Settings > Connected sessions**, a successful revoke removes the affected tree's rows.
An older pending refresh cannot restore those rows or replace newer information with an obsolete error.
Fresh reads can show a later approval. Revocation does not recall credentials already issued to a provider.

**How a tool declares its credential.** Each tool the application registers
declares one of:

| `identityCredential` | In an owner-bound session |
|---|---|
| `"user"` | Acts as you. Its handler gets `ctx.userFetch` and calls the service only through it. |
| `"stamp"` | Uses the deployment's own credential, so it is refused with `IDENTITY_USER_AUTH_UNAVAILABLE`. |
| none | Treated as stamp (fail closed), unless it is a tree-local platform tool or a platform tool that the identity's `policy.features` turn on. |

Regular sessions are unchanged. A tool cannot claim `"user"` through its
description, and a platform or stamp tool never becomes a user tool.

**Agent packages.** No agent package is published, imported or changed
from an owner-bound session. The package tools (`stage_agent_package_edit`,
`propose_agent_patch`, `publish_agent_package`, `import_agent_package`,
`set_agent_package_enabled`, `pin_agent_package_version`) are not offered, and
each handler refuses a call with `IDENTITY_TOOL_NOT_SUPPORTED` before it reads
or writes anything (a failed identity lookup refuses too). No setting changes
this. The portal's package operations are your own signed-in calls, not a
session's. Use a regular session or the portal to publish.

**Canvas apps.** `publish_canvas_app` and `find_canvas_app` follow the
identity's `policy.features.canvasApps` (default `true`). Off, each refuses with
`IDENTITY_TOOL_NOT_SUPPORTED` before it reads or writes anything. On, an
owner-bound session may find app templates and publish a canvas of its own tree.
A published app is visible to the whole deployment.

**`ctx.userFetch({ audience, describe }, url, init)`.** `audience` must be the
`resource` or one of the `audiences` of a configured resource; anything else
refuses with `IDENTITY_TOKEN_RESOURCE_UNKNOWN`. `describe` is
`{ routeTemplate, target, readOnly, action? }`: the route template (for example
`/{project}/items/{id}`) and short target the Allow prompt shows. The prompt
never shows prompt text, a query string or a body. `init` takes `method`,
`headers`, `body`, `timeoutMs`, `signal`, `maxResponseBytes` and an optional
`rateLimit: { key, calls, windowMs }`. The SDK attaches your token as a bearer
header, sends one request and returns the `Response`; the token never reaches
the tool, its result, an event or a log.

**What the SDK enforces: transport hygiene only.**

- https only; no user name, password or port in the URL
  (`IDENTITY_DELEGATED_URL_INVALID`);
- redirects are refused, so the token is never forwarded
  (`IDENTITY_DELEGATED_REQUEST_FAILED`);
- the tool may not set `Authorization`, `Proxy-Authorization`, `Cookie` or a
  method-override header (`IDENTITY_TOOL_NOT_SUPPORTED`);
- the response is capped at 16 MiB (`IDENTITY_DELEGATED_RESPONSE_TOO_LARGE`)
  and the call times out after 60 s by default;
- an optional per-session rate limit refuses with `IDENTITY_RATE_LIMITED`,
  naming the seconds to wait before a retry;
- an expired token is never sent, a revoke seen by the last check before the
  send stops the call (best effort), and an abort before the send sends
  nothing.

**What the hosting application owns.** Which hosts, paths, methods and
parameters a tool may use (its host allow-list and request rules) is the
application's policy. The tool checks it before it calls `userFetch`. The SDK
keeps no host allow-list.

### Emergency stop

An admin can stop all calls made as users at once, with no restart, with the
admin operation `setIdentityTokenStop` (`{ "stopped": true, "reason": "..." }`,
reason at most 200 characters); `getIdentityTokenStop` shows the state, who
changed it and why. Only a signed-in admin can read or change the stop. A
portal without sign-in refuses both operations to every visitor. The changer
recorded is the admin who signed in. While the stop is on, the portal takes no token you hand
over (Deny still works); an Allow that is still being processed when the stop
takes effect is refused too, and your request stays pending. No token is
released for a call, a wait for your
approval ends, and each worker aborts the calls made as you that are in flight
within `PILOTSWARM_IDENTITY_TOKEN_STOP_POLL_MS` (15 s by default). Those calls
fail with `IDENTITY_TOKEN_STOPPED`. A worker still aborts them if the stop was
lifted again before it next looked, and a call that started before a stop is
refused before it is sent even if the stop was lifted meanwhile: ask again. A
worker that has just started makes no call as you until it has read the stop
once. A request that had already been sent may still have reached the service.

A worker that cannot check the stop, because the catalog does not answer, ends
the calls made as you that it is running once it has gone
`PILOTSWARM_IDENTITY_TOKEN_STOP_UNVERIFIED_MS` (45 s by default) without a good
read. Those calls fail with `IDENTITY_TOKEN_STOP_UNAVAILABLE`; ask again a
little later.

The stop is required. If a worker or the portal cannot read it, the worker
releases no token for calls made as you and the portal takes no token you hand
over (Deny still works). A worker whose token store has no stop flag does not
turn on calls made as users. Workers and portals from before the stop ignore
it, so administrators should upgrade or drain both before relying on it. The
15 s is how often each worker reads the stop, not a promise that calls in
flight end within that time.

The admin resumes with `{ "stopped": false }`. The stop does not delete or
revoke your stored tokens: after the resume your sessions use them again until
they expire or you revoke them. See
[Configuration](../developer/reference/configuration.md#emergency-stop-of-user-tokens).

## A note on prompt-injection blast radius

Private-by-default isn't only about privacy — it **shrinks what a compromised or
prompt-injected agent can reach**. An agent driving the API with your token has
exactly your access: with ownership enforcement on and sessions private, that is
your own sessions, not the entire fleet.

## Try it locally

The [dev auth provider](./mcp-local-setup.md) lets you exercise the whole model
on a laptop with predefined personas (an admin plus several users). Sign in as
different personas in separate browser profiles (or `PILOTSWARM_DEV_USER=<persona>`
for the portal), create a private session as one user, share it read/write with
another, and watch access change.

---

**See also:** [Browser portal](./portal.md) ·
[Local MCP setup & dev auth](./mcp-local-setup.md) ·
[Web API reference](../api/reference.md). The full design rationale lives in
[docs/proposals/user-admin-security-model.md](../proposals/user-admin-security-model.md).
