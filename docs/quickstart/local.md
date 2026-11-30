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

You should see the portal with:

- a sessions tree
- chat and activity panes
- an inspector with sequence, logs, node map, and files tabs

Press `n` to create a new session, `p` to focus the prompt, and `Enter` to send.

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
