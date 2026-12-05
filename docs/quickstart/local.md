# Getting Started — From Zero to Running

This guide walks through setting up a fully working PilotSwarm environment
from scratch — the durable execution runtime for GitHub Copilot SDK agents.

This guide runs PilotSwarm from source. Package tarballs for released versions
are attached to [GitHub Releases](https://github.com/microsoft/PilotSwarm/releases).

By the end you'll have:

- A PostgreSQL database (local or Azure)
- LLM access via model providers (GitHub Copilot, Azure OpenAI, or any OpenAI-compatible endpoint)
- A working `.env` and local `.model_providers.json` copied from `.model_providers.example.json`
- The portal running with embedded workers (local mode)
- Optionally: AKS workers + Azure Blob Storage for production

---

## Prerequisites

| Tool | Version | Check |
|------|---------|-------|
| Node.js | **≥ 24** | `node --version` |
| npm | ≥ 10 | `npm --version` |
| PostgreSQL | ≥ 14 | `psql --version` |
| GitHub CLI | any | `gh --version` |

Optional (for AKS deployment): see [Deploying to AKS](../developer/deploy/aks.md).

---

## Step 1: Clone and Install

```bash
git clone https://github.com/microsoft/PilotSwarm.git
cd PilotSwarm
npm ci
npm run build
```

### Run the local portal with the Aspire dashboard

For local sessions, worker traces, metrics and console logs, use the optional
TypeScript AppHost (`tools/PilotSwarm.AppHost/apphost.mts`). PilotSwarm still
builds with npm; there is no C# project or MSBuild step. Aspire runs PostgreSQL
with a persistent data volume, the portal (UI and Web API only, `WORKERS=0`),
and two standalone worker resources, `worker-1` and `worker-2`
(`packages/sdk/examples/worker.js`). Each worker appears separately in the
dashboard with its own logs and traces. They share the database and the local
session-state folder, so a session can move between them, as in production.
For this optional profile, install Aspire CLI 17.0.1 with its runtime
prerequisites, Docker with Linux containers, and a supported Node version
(`^24.22.1` or `>=26.12.1`). Run `npm ci` at the repository root first.

The workers call GitHub Copilot as you: there is no token to create or paste.
Sign in once with the GitHub CLI, using an account that has Copilot:

```sh
gh auth login
```

From the repository root:

```sh
npm ci --prefix tools/PilotSwarm.AppHost
aspire run --apphost tools/PilotSwarm.AppHost/apphost.mts
```

Everything else goes through Aspire. The AppHost's `build` resource runs
`npm run build` when the build outputs are missing or a package source changed
since its last build; otherwise it finishes at once and logs
`The build is current.` A finished `build` is normal. The `sign-in` resource
checks that the Copilot runtime finds your sign-in and logs who you are
signed in as; the workers start after both. If you are not signed in, `sign-in`
says so and keeps checking: run `gh auth login` and the workers start, with no
restart. Remote mode asks for its settings on the first run: the dashboard
shows **Unresolved parameters**; select **Enter values**, fill in the form, and
tick **Save to user secret** so later runs ask nothing. Saved values live in
this AppHost's user secrets, outside the repository. Change one with
`aspire secret set <key> <value>` or the parameter's actions in the dashboard.

The AppHost blanks `GITHUB_TOKEN`, `GH_TOKEN` and `COPILOT_GITHUB_TOKEN` for
the workers and portal, so a token left in your shell never replaces your
sign-in. The setting behind this, `PILOTSWARM_COPILOT_SIGNED_IN_USER=true`,
lets only the deployment's own GitHub Copilot provider run without a token,
and only on that machine: every session it runs spends the signed-in user's
Copilot requests. A per-user key saved in the portal still wins. Do not set it
on a shared or hosted worker. The workers keep a separate Copilot runtime home
(`.tmp/aspire/`), so a plain `copilot login` does not reach them; to use the
Copilot CLI's sign-in instead of the GitHub CLI's, run
`COPILOT_HOME=<repository>/.tmp/aspire copilot login`. A database that first
started with neither a token nor this setting has no shared GitHub Copilot
provider (providers are seeded once per database, and only the seeded one may
run as the signed-in user); start with a new database.

The mode decides which resources exist, so the AppHost reads it before it
builds them. Save it once with the Aspire CLI; the default is `local`:

```sh
aspire secret set PilotSwarm:Mode remote --apphost tools/PilotSwarm.AppHost/apphost.mts
```

| `PilotSwarm:Mode` | Database | Workers | Sign-in | Dashboard asks for |
|---|---|---|---|---|
| `local` (default) | PostgreSQL in an Aspire container, with pgweb | This machine | Container password, managed by Aspire | Nothing |
| `remote` | An existing development PostgreSQL database (including a HorizonDB PostgreSQL endpoint) | This machine | Entra by default; password also supported | `machine-name`, `remote-database-url` |

`machine-name` is initially filled from the host name. Give each devbox a distinct
name. The remote `settings` resource checks that the name and connection URLs
are valid before the workers start. If it fails, fix the parameter and restart.
To switch back, set `PilotSwarm:Mode` to `local` and restart the AppHost.

**Fully local without Docker:** set `ConnectionStrings__pilotswarm` in the
launching shell to a dedicated, UTF-8 local PostgreSQL database URI, shaped like
`postgresql://user:password@127.0.0.1:5432/pilotswarm_dev` (URL-encode
credentials). Aspire then uses it instead of a container. Only loopback
addresses are accepted. The shell's `DATABASE_URL` never selects the database.

#### Remote PostgreSQL with workers on several development machines

Use a dedicated database reachable from the devbox; workers migrate it on
startup. Aspire creates **no** remote server, firewall rule or role assignment.
Even on HorizonDB the AppHost uses the PostgreSQL provider, not enhanced facts
or graphs. In the AppHost directory, choose how the local processes sign in:

* **Entra (default):** run `az login` on the devbox. The PostgreSQL role
  must match your Azure CLI user and be allowed to create schemas. Enter
  `postgresql://<host>:5432/<database>?sslmode=require` with no credentials.
  If only duroxide needs password auth, set
  `aspire secret set PilotSwarm:DuroxideAuth password` and provide the separate
  `duroxide-database-url` secret when prompted.
* **Password:** set `aspire secret set PilotSwarm:RemoteAuth password` and
  enter a TLS PostgreSQL URL with URL-encoded user and password in the
  `remote-database-url` secret field. No Azure CLI or Azure identity is needed.
  Use a trusted development endpoint. The current SDK's CMS/facts pools
  request encryption but do not verify the server certificate, even when a
  stricter `sslmode` is present. Do not rely on this profile for verified TLS.
* **Each machine keeps its own sessions.** Each machine uses its own schemas,
  `ps_<machine>_cms`, `ps_<machine>_duroxide` and `ps_<machine>_facts`, from
  `machine-name`. A session stays with the workers
  that hold its local session files, and each machine's portal shows that
  machine's sessions. Moving sessions between machines needs shared session
  storage, such as a share mounted on every machine; that is not set up yet.

#### Verify logs, metrics and traces

Open the dashboard URL printed by Aspire, then the **portal** resource's
endpoint. Pick a dev persona, create a session and send a prompt. A healthy
portal endpoint means the UI is serving, not that a model call has succeeded.
Then follow that one prompt in Aspire:

1. **Which worker ran it:** open **Traces**, type the session's short ID (shown
   in the portal's session list) in the filter. Each trace is named after the
   resource that sent it, for example `worker-1: session.turn`.
2. **The turn:** the `session.turn` trace spans the whole turn. Its attributes
   carry `pilotswarm.worker_node_id`, `pilotswarm.model` and the token counts
   (`pilotswarm.tokens_input`, `pilotswarm.tokens_output`, cache read and write).
3. **The model call:** the `invoke_agent` trace from the same worker holds the
   `chat <model>` span, with `gen_ai.usage.*` token counts, time to first chunk
   and the server duration. It is a separate trace from `session.turn`; the
   session ID is on both (`gen_ai.conversation.id` on the model spans).
4. **Its console logs:** open **Console logs** and select that worker; filter
   for the session ID to see the `runTurn` lines.
5. **Metrics:** select the worker in **Metrics**. The `pilotswarm-runtime`
   meter has `pilotswarm.turns` (by `result`), `pilotswarm.tokens` (by
   `direction`) and `pilotswarm.turn.duration`; the `github.copilot` meter has
   the runtime's own `gen_ai.client.*` model-call metrics.

* **Console logs** shows stdout/stderr per resource. These are not structured
  OTLP logs. Metrics and traces are exported over OTLP/HTTP to Aspire.
* **Traces** shows `portal.listen` even before the first prompt. Prompt and
  response text are not captured: `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`
  is `false`.
* The system agents (in the portal's System group) also run turns at startup,
  so the charts and traces show their activity next to yours.
* A model offered by the catalog may not be enabled for your Copilot account;
  the turn then fails with `Model "<name>" is not available.` Pick another
  model.
* Stop the AppHost to stop the stack. The database survives restarts. After
  source changes, restart the AppHost: the `build` resource rebuilds them.
* **pgweb** is a browser SQL client. In container-backed `local` mode, Aspire
  hides the `pgweb` resource from the default list and shows its HTTP link on
  the `postgres` row; open that link and pick the `pilotswarm` bookmark. The schemas are `copilot_sessions`
  (session catalog), `ps_duroxide` (orchestration) and `pilotswarm_facts`. `remote`
  mode does not expose a browser SQL client for the remote server. pgweb
  can change data, so treat it as a debugging tool.
* **Session workspaces** are optional. Set `aspire secret set PilotSwarm:Workspaces on`
  in the AppHost directory and restart to enable them, as in `scripts/local-pilotswarm.sh`.
  Install full Git (2.46 or later) with `git http-backend` on `PATH`; minimal
  Git distributions without that subcommand cannot serve the sandbox remotes.
  The `repo-service` resource mirrors repos into the gitignored
  `.tmp/aspire/ws/` folder (`a` for mirrors and session clones, plus `shared`
  and `home`), and the workers start once every repo is mirrored. An agent
  calls `create_session_clone` and `set_session_workspace` (or you start the
  `repo-coder` agent). A session working in a clone then adopts the repo's
  `.github/skills`, `.github/agents` and instructions (`AGENTS.md`,
  `.github/copilot-instructions.md`). Each person also gets a home folder, and
  every session gets the `shared` folder. The portal's Workspace tab serves the
  same folders, and canvas apps may run their declared git commands as you.
  The default repos are `microsoft/duroxide` and `tfutils/tfenv`. To load
  skills from your own repos, save their list (a git URL or a local path for
  each; `sandbox` is required, so clones push only to a local sandbox remote,
  never upstream):

  ```sh
  aspire secret set PilotSwarm:WorkspaceRepos '{"myrepo": {"upstream": "https://github.com/<org>/<repo>.git", "sandbox": true, "adopt": {"agents": true, "skills": true, "instructions": true}}}' --apphost tools/PilotSwarm.AppHost/apphost.mts
  ```

  `aspire secret set PilotSwarm:Workspaces off` turns workspaces off. The
  repo service runs git as you; on Windows it works without the release
  environment's NFS mounts and `setpriv`. System sessions never get
  workspaces, and clones stay on this machine.
* Session state and artifacts go to the gitignored `.tmp/aspire/` folder
  (`.tmp/aspire/remote-<machine>/` in remote mode), not your own `~/.copilot`.
  The AppHost clears inherited settings that would send the workers to another
  database, Entra sign-in or Azure Blob storage, so a sourced deployment or
  HorizonDB env file cannot redirect them.

Keep the passwordless dev portal on loopback.

### Installing the CLI on its own

Install all three matching npm-format tarballs from a public GitHub Release;
no repository membership is required. See [package installation](packages.md)
for anonymous downloads and checksum verification. The `pilotswarm` tarball
provides four binaries: `pilotswarm` (portal + subcommands), `pilotswarm-cli`
(alias), `pilotswarm-web` (portal server), and `pilotswarm-mcp` (MCP server).

```bash
scripts/install-from-release.sh X.Y.Z
pilotswarm --help
pilotswarm auth login --api-url https://<your-portal>
pilotswarm agents list
```

Omit the version to install the latest GitHub Release. The script downloads
`pilotswarm-sdk`, `pilotswarm-horizon-store`, and `pilotswarm` from that
Release, verifies their package names and versions, then installs them in one
command. Use `--registry <url>` for transitive dependencies from a configured
mirror, `--prefix <dir>` for a different install location, `--keep` to save the
tarballs, or `--dry-run` to inspect the download without installing.

You can also download the assets with `gh release download` and install the
three local `.tgz` files together. GitHub Release tarballs contain the
PilotSwarm packages; npm still resolves their other dependencies through your
configured registry.

#### Running from a clone (unreleased changes)

A global install gives you a released build. To use changes that
have not shipped yet — including subcommands added since that release — run
the repo's entry point directly:

```bash
node /path/to/pilotswarm/packages/app/cli/bin/cli.js agents list
```

An alias makes this painless:

```bash
alias psw='node /path/to/pilotswarm/packages/app/cli/bin/cli.js'
```

If you have both a global install and a clone, the global binary may win on
`PATH`. `npm uninstall -g pilotswarm` removes it (and all four binaries).

### Using as a dependency in another project

Download the `pilotswarm-sdk` tarball from a GitHub Release, then install it
from a local path in your application:

```bash
cd your-project
npm install /path/to/pilotswarm-sdk-X.Y.Z.tgz
```

For local development against a checkout, use a file reference or `npm link`:

```bash
npm install ../path/to/PilotSwarm/packages/sdk
# or:
cd /path/to/PilotSwarm && npm link
cd /path/to/your-project && npm link pilotswarm-sdk
```

Import from `pilotswarm-sdk`:

```typescript
import { PilotSwarmClient, PilotSwarmWorker } from "pilotswarm-sdk";
```

Inside this repo, start the local browser portal with
`npm run portal:start` (or `scripts/local-pilotswarm.sh up`). For headless
Web API auth and agent-package commands, use
[`packages/app/cli/bin/cli.js`](../../packages/app/cli/bin/cli.js).

---

## Step 2: Set Up PostgreSQL

The runtime needs a PostgreSQL database. Both the duroxide runtime and the session
catalog create their schemas **automatically** on first connection — no migrations needed.

### Option A: Local PostgreSQL

```bash
# macOS (Homebrew)
brew install postgresql@16
brew services start postgresql@16

# Create the database
createdb pilotswarm
```

Your connection string:

```
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/pilotswarm
```

### Option B: Azure Database for PostgreSQL (Flexible Server)

```bash
# Create resource group
az group create --name rg-copilot-runtime --location eastus

# Create PostgreSQL server
az postgres flexible-server create \
    --resource-group rg-copilot-runtime \
    --name my-copilot-pg \
    --admin-user copilotadmin \
    --admin-password '<strong-password>' \
    --sku-name Standard_B1ms \
    --tier Burstable \
    --version 16 \
    --public-access 0.0.0.0

# Allow your IP
az postgres flexible-server firewall-rule create \
    --resource-group rg-copilot-runtime \
    --name my-copilot-pg \
    --rule-name allow-me \
    --start-ip-address $(curl -s ifconfig.me) \
    --end-ip-address $(curl -s ifconfig.me)
```

Your connection string:

```
DATABASE_URL=postgresql://copilotadmin:<password>@my-copilot-pg.postgres.database.azure.com:5432/postgres?sslmode=require
```

> The runtime auto-handles Azure SSL (`rejectUnauthorized: false`).

### Verify connectivity

```bash
psql "$DATABASE_URL" -c "SELECT 1"
```

---

## Step 3: Get a GitHub Token

The worker needs a GitHub Copilot token to call the LLM API.

```bash
# Login if not already
gh auth login

# Get your token
gh auth token
```

This prints a `ghu_...` token. The runtime refreshes it automatically via `gh auth token`
in `run.sh`, so you don't need to worry about expiry for local dev.

---

## Step 4: Create Your `.env` File

PilotSwarm uses `.model_providers.json` as a **provider-type catalog**: model
names, capabilities, and provider-specific endpoint shape. Shared and personal
provider instances, credentials, defaults, and budgets live in the runtime CMS
and are managed through Admin Console → Model Providers (or the management
API/MCP tools). `.env` still carries bootstrap/local-development secrets and
the database URL.

> **Easiest way to get started:** Set `GITHUB_TOKEN` — this gives you access to all models available through GitHub Copilot (Claude, GPT-4.1, etc.) with no additional setup. You can add BYOK providers later.

### For local PostgreSQL

Copy the example files:

```bash
cp .env.example .env
cp .model_providers.example.json .model_providers.json
# review/edit the provider-type catalog (no live credentials)
$EDITOR .model_providers.json
```

Then edit `.env` with your credentials:

```bash
# Required
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/pilotswarm

# Optional bootstrap credential for first local startup. After the portal is
# running, create shared/personal providers in Admin Console instead.
GITHUB_TOKEN=ghu_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# Azure OpenAI / BYOK credentials are entered on the runtime provider instance,
# not checked into `.model_providers.json`.
```

> **Note:** Model selection uses exact runtime names such as
> `team-azure:gpt-5.4`. A type in `.model_providers.json` is only a template;
> it becomes selectable after a usable shared or personal provider instance is
> created. Set user/cluster/system defaults in Admin Console → Model Providers.

### For Azure PostgreSQL

Create `.env.remote`:

```bash
cat > .env.remote << 'EOF'
# Required
DATABASE_URL=postgresql://copilotadmin:<password>@my-copilot-pg.postgres.database.azure.com:5432/pilotswarm?sslmode=require

# LLM provider keys (at least one required)
GITHUB_TOKEN=ghu_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# AZURE_OPENAI_KEY=your-azure-openai-key

# Optional — Azure Blob Storage for session dehydration (multi-node)
# AZURE_STORAGE_CONNECTION_STRING=DefaultEndpointsProtocol=https;AccountName=...
# AZURE_STORAGE_CONTAINER=copilot-sessions

# Optional — defaults shown
# WORKERS=4
# COPILOT_MODEL=gpt-4.1
# LOG_LEVEL=info
EOF
```

---

## Step 5: Run It

### Quick test (simple CLI chat)

```bash
npm run chat
```

This runs one worker + one client in a single process (via
`packages/sdk/examples/chat.js`). Type a message and get a response.

### The whole platform in the browser (portal, workers, workspaces)

```bash
scripts/local-pilotswarm.sh up      # then open http://localhost:3001
scripts/local-pilotswarm.sh down    # stop
```

This starts the web portal with two workers inside it, dev sign-in (pick one
of five test people, so the per-person rules can be tried), and session
workspaces on local folders under `~/pilotswarm-local` (a repo service with two
public repos, a shared folder, and each person's own folder). It needs
`DATABASE_URL` and `GITHUB_TOKEN` in `.env`. After a code change, run
`scripts/local-pilotswarm.sh restart`. The script's header lists the rest.

### Browser portal (embedded workers, local PG)

```bash
npm run portal:start
```

### Browser portal (remote PG or remote AKS workers)

```bash
./scripts/portal-start.sh local --remote-db   # embedded workers, .env.remote
./scripts/portal-start.sh remote              # client-only portal, AKS workers
```

### Headless CLI (connect to a deployed runtime)

If someone has already deployed PilotSwarm for you (see
[Deploying to AKS](../developer/deploy/aks.md)), you only need one value — the
portal URL. No `DATABASE_URL` or `kubectl` required:

```bash
node packages/app/cli/bin/cli.js auth login --api-url https://portal.example.com
node packages/app/cli/bin/cli.js agents list --api-url https://portal.example.com
```

Auth is discovered from the deployment: no-auth deployments work
immediately, and Entra-protected deployments open your browser for an interactive sign-in
(tokens are cached at `~/.config/pilotswarm/auth/`). You can
also sign in ahead of time:

```bash
node packages/app/cli/bin/cli.js auth login --api-url https://portal.example.com
```

`PILOTSWARM_API_URL` in the environment (or in `.env.remote`) works instead
of the flag. Direct break-glass database access (`pilotswarm agents --store "$DATABASE_URL"`)
still exists, but it's for operators/internal use. See the
[Web API reference](../api/reference.md) for the underlying API.

### What happens on first run

1. The duroxide runtime connects to PostgreSQL and creates the `ps_duroxide` schema
   (orchestration state, execution history, task queues).
2. The CMS creates the `copilot_sessions` schema (session records, titles, event log).
3. The facts store creates the `pilotswarm_facts` schema.
4. Embedded workers start polling for orchestrations.
5. You're ready to chat.

---

## Step 6 (Optional): Production Deployment

For multi-node production deployments — running workers on Kubernetes with a
remote PostgreSQL and Azure Blob Storage for session dehydration — see the
dedicated guide:

→ [Deploying to AKS](../developer/deploy/aks.md)

It covers Azure Blob Storage setup, AKS cluster + ACR provisioning, the
worker deployment manifest, connecting the portal to the deployment
(`pilotswarm auth login --api-url <portal-url>` — the portal URL is the only
value users need), sharing one cluster across multiple teams, scaling,
rolling updates, and troubleshooting.

---

## Database Schemas

Both schemas are created automatically. No manual migration.

| Schema | Created By | Contains |
|--------|-----------|----------|
| `ps_duroxide` | duroxide runtime | Orchestration instances, execution history, task hub queues |
| `copilot_sessions` | CMS (`src/cms.ts`) | Session records, append-only event log |

### Custom Schema Names

By default, the runtime uses `ps_duroxide` and `copilot_sessions` as schema names (the pre-0.2 `duroxide` schema is treated as legacy and auto-migrated). To run
multiple independent deployments on the **same database**, set custom schema names:

```typescript
// Worker
const worker = new PilotSwarmWorker({
    store: process.env.DATABASE_URL,
    duroxideSchema: "team_alpha_duroxide",
    cmsSchema: "team_alpha_sessions",
});

// Direct-mode client (internal/testing) — must match worker's schema names
const client = new PilotSwarmClient({
    store: process.env.DATABASE_URL,
    duroxideSchema: "team_alpha_duroxide",
    cmsSchema: "team_alpha_sessions",
});
```

Each deployment gets its own schemas, fully isolated from others on the same database.

> **Note:** Schema names are a worker/deployment concern. Client apps should
> connect through the deployed portal with `{ apiUrl }` (no schema config
> needed) — direct `{ store }` client construction is for internal embedding
> and testing only. See [Building SDK Apps](../developer/building/sdk-apps.md).

### Reset

To wipe everything and start fresh:

```bash
# Local
node --env-file=.env scripts/db-reset.js --yes

# Remote
node --env-file=.env.remote scripts/db-reset.js --yes
```

This drops both schemas. They'll be recreated on next startup.

---

## `.env` Reference

```bash
# ─── Required ─────────────────────────────────────────────────────
DATABASE_URL=postgresql://user:pass@host:5432/dbname

# ─── LLM Provider Keys (at least one required) ───────────────────
GITHUB_TOKEN=ghu_...                    # GitHub Copilot (easiest to get started)
AZURE_OPENAI_KEY=...                    # Azure OpenAI
AZURE_MODEL_ROUTER_KEY=...              # Azure Model Router
AZURE_FW_GLM5_KEY=...                   # Azure AI Services (GLM-5, etc.)
AZURE_KIMI_K25_KEY=...                  # Azure AI Services (Kimi-K2.5, etc.)
# Only set keys for providers you use. Others are auto-hidden.

# ─── Optional: Blob Storage (multi-node) ──────────────────────────
AZURE_STORAGE_CONNECTION_STRING=...     # enables session dehydration
AZURE_STORAGE_CONTAINER=copilot-sessions

# ─── Optional: Workers ────────────────────────────────────────────
WORKERS=4                               # embedded workers in portal (0 = client-only)
SYSTEM_MESSAGE="You are a helpful assistant."  # or path to .md file

# ─── Optional: Plugin ─────────────────────────────────────────────
PLUGIN_DIRS=./plugin                    # skills, agents, MCP config

# ─── Optional: Remote access (portal → deployed portal) ─────────────
PILOTSWARM_API_URL=https://portal.example.com   # same as `--api-url` on CLI commands

# ─── Optional: AKS / K8s (direct --store remote mode only) ───────
K8S_NAMESPACE=copilot-runtime               # for kubectl log streaming
K8S_POD_LABEL=app.kubernetes.io/component=worker

# ─── Optional: Debugging ──────────────────────────────────────────
LOG_LEVEL=info                          # none|error|warning|info|debug|all
```

---

## Next Steps

- [Building SDK Apps](../developer/building/sdk-apps.md) — recommended path for custom apps and services
- [Building CLI Apps](../developer/building/cli-apps.md) — recommended path for the shipped portal
- [Examples](../developer/building/examples.md) — includes the DevOps Command Center layered-app sample
- [Web API Reference](../api/reference.md) — HTTP/WebSocket control plane (`/api/v1`)
- [Configuration](../developer/reference/configuration.md) — all worker/client constructor options
- [Deploying to AKS](../developer/deploy/aks.md) — production deployment details
- [Architecture](../architecture/system.md) — orchestration internals
