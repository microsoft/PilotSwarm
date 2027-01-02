# pilotswarm

The PilotSwarm application package — one install gives you every user-facing
surface of a [PilotSwarm](https://github.com/microsoft/PilotSwarm) deployment:

| Bin | What it is |
|---|---|
| `pilotswarm` | Headless CLI (`pilotswarm auth ...`, `pilotswarm agents ...`, `pilotswarm sandboxes ...`, `pilotswarm sessions ...`, `pilotswarm admin ...`). `pilotswarm-cli` is an alias. |
| `pilotswarm-web` | The portal server: hosts the browser UI **and** the deployment's Web API (`/api/v1` + `/api/v1/ws`) — the single integration surface every client rides. |
| `pilotswarm-mcp` | MCP server exposing PilotSwarm sessions/facts/models to Claude Code, Claude Desktop, Copilot CLI, VS Code, Cursor, or any MCP client. |
| `pilotswarm-check-web-dist` | Checks a built portal: exits 1 when `index.html` names an `assets/` file the build lacks. With no argument it checks the installed package's `web/dist`. Also importable as `pilotswarm/web/check-dist`. |

Requires **Node 24+**. Everything below assumes you already have a deployment's
portal URL — that URL is the only thing you need to configure.

PilotSwarm packages can distribute skills, worker tools, MCP servers, and
optional authored agent workflows. In deployments with Base Agent V2 enabled,
generic sessions discover these capabilities progressively and attach only the
ones needed for the current task. Named agents remain useful for complex,
prepackaged workflows and independent durable entry points.

---

## Cross-origin REST API clients

`PORTAL_API_CORS_ALLOWED_ORIGINS` is disabled by default. Set it to a JSON
array of exact canonical serialized HTTPS origins, for example
`["https://client.example.com","https://client.example.com:8443"]`.
Unset, blank, `__PS_UNSET__`, and `[]` disable it. Invalid enabled values
stop startup with an error naming the setting. Origins must match `URL.origin`
exactly: no HTTP, default `:443`, uppercase hostname, trailing slash, path,
query, fragment, userinfo, wildcard, regular expression, or opaque `null`.
Entries must be strings and unique. Invalid entries are not normalized.

Only `/api/v1` and its segment descendants accept this policy. Static pages,
legacy RPC and WebSockets do not. Approved preflights need no token and end
before JSON parsing or authentication. Actual requests keep authentication,
roles and ownership checks, even from unlisted origins. Browser permission is
not server authorization. Allowed methods are GET, POST, PUT, PATCH and DELETE;
allowed request headers are Authorization and Content-Type; Retry-After is
exposed. Cookies and other browser credentials are never allowed:

```js
const response = await fetch("https://portal.example.com/api/v1/auth/me", {
  credentials: "omit",
  headers: { Authorization: `Bearer ${accessToken}` },
});
```

For managed Azure deployments, set this public string in the maintained
deployment input (`AZURE_DEPLOY_ENV` or the authorized local env file), not a
Secret. The scaffolder registers it through `deploy/scripts/lib/portal-config.mjs`;
staging substitutes it into every supported portal overlay. Kustomize renders
one string in the generated `portal-env-<hash>` ConfigMap in `NAMESPACE`
(`pilotswarm` by default):

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: portal-env-<generated-hash>
  namespace: pilotswarm
data:
  PORTAL_API_CORS_ALLOWED_ORIGINS: '["https://client.example.com"]'
```

This is an illustration of generated data, not a hand-managed second ConfigMap.
The Deployment uses an explicit optional ConfigMap key reference so a stale
Secret cannot override this public setting. Keep the generated name/hash
rewriting enabled. A list-only manifest update changes that name and the pod
template reference, triggering replacement pods without an image rebuild.
Environment configuration is read at startup, not hot-reloaded: existing pods
keep their current policy until replaced; invalid enabled values prevent new
pods from starting. Do not edit only an existing ConfigMap and assume running
pods reload it. Real browser acceptance also depends on TLS, reachability,
client credential mode and the deployment's authentication policy.

---

## Quickstart

### 1. Install

```bash
gh release download vX.Y.Z --repo microsoft/PilotSwarm --pattern '*.tgz' --dir dist-tarballs
npm install -g ./dist-tarballs/pilotswarm-sdk-X.Y.Z.tgz \
  ./dist-tarballs/pilotswarm-horizon-store-X.Y.Z.tgz \
  ./dist-tarballs/pilotswarm-X.Y.Z.tgz
```

Use a published version. The assets are public; see the
[package installation guide](https://github.com/microsoft/PilotSwarm/blob/main/docs/quickstart/packages.md)
for anonymous downloads and checksum verification. Microsoft distributes these
packages as GitHub Release assets, not npm registry releases.
The MCP examples below use the installed `pilotswarm-mcp` executable; ensure it
is on the MCP host's PATH, or use its absolute path.

### 2. Sign in to a deployment

```bash
pilotswarm auth login --api-url https://portal.example.com
```

This opens your browser for Entra sign-in and caches the token under
`~/.config/pilotswarm/auth/<origin>.json`. **Every surface in this package —
the CLI and the MCP server — reads that same cache**, so you sign in once per
deployment, not once per client.

If the deployment has auth disabled, the command simply tells you so and there
is nothing to do.

```bash
pilotswarm auth status --api-url https://portal.example.com   # who am I, is the token still good
pilotswarm auth logout --api-url https://portal.example.com   # drop cached tokens for that origin
```

On a headless box (no browser), add `--device-code` to use the device-code flow
instead — but note many corporate tenants block device code via Conditional
Access.

### 3. Run the Web Portal or CLI

```bash
pilotswarm-web
# or manage auth, agent packages, sandboxes, sessions, and host admin extensions via the headless CLI:
pilotswarm auth status --api-url https://portal.example.com
pilotswarm agents list --api-url https://portal.example.com
pilotswarm sandboxes profiles --api-url https://portal.example.com
pilotswarm sandboxes create --name build-box --profileId p17 --workspace git:cart --idempotencyKey k1
pilotswarm sandboxes list
pilotswarm sessions create --toolsSandbox shared:<sandboxId>
pilotswarm sessions get <sessionId>
pilotswarm admin list
```

Every `pilotswarm sandboxes`, `pilotswarm sessions`, and `pilotswarm admin`
command accepts `--json` for machine-readable output and prints the exact
service refusal code on failure. Startup-registered host administrative
extensions are also runnable as `pilotswarm admin <contribution-id> <operation>`
(use `--input '<json>'` for fields whose names match global CLI flags).
Web API mode (`--api-url`) is the standard mode; direct `--store` mode requires
explicit `PILOTSWARM_CLI_ACTOR_PROVIDER` and `PILOTSWARM_CLI_ACTOR_SUBJECT`
(plus `PILOTSWARM_CLI_SANDBOX_ADMIN=true` for admin operations) and has no
host-registered providers unless supplied by the embedding process.

Running `pilotswarm auth login` caches tokens so both `pilotswarm agents` and
the MCP server work against Entra-protected deployments without further setup.

---

## Connect your AI assistant (MCP)

`pilotswarm-mcp` is a local, stdio MCP server: your assistant spawns it as a
child process, and it calls the deployment's Web API **as you**, reusing the
token cached by `pilotswarm auth login`. Nothing extra is deployed, and no
secret goes into the config file — just the URL.

```
MCP host (Claude Code / Claude Desktop / Copilot CLI / VS Code)
   └─ spawns → pilotswarm-mcp (local, stdio)
                  └─ HTTPS → https://portal.example.com/api/v1
                             (your identity; your role decides your tool surface)
```

Your Entra app role gates the surface: admin-only tools (embedder start/stop,
`facts_admin`, `restart_system_session`, graph-namespace writes) register only
for admin credentials.

On shared deployments, sessions are owner-scoped. Owners can open a whole
session tree as read/write or grant a named teammate targeted read/write access;
management, deletion, and sharing remain owner/admin operations. The portal,
Web API, WebSocket stream, and MCP server enforce the same rules. See the
[security and sharing guide](https://github.com/microsoft/PilotSwarm/blob/main/docs/user-guide/security-and-sharing.md).

### Claude Code

```bash
claude mcp add pilotswarm -- pilotswarm-mcp \
  --api-url https://portal.example.com
```

Or check a `.mcp.json` into the project root so your whole team gets it:

```json
{
  "mcpServers": {
    "pilotswarm": {
      "type": "stdio",
      "command": "pilotswarm-mcp",
      "args": ["--api-url", "https://portal.example.com"]
    }
  }
}
```

### Claude Desktop

Edit `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS)
or `%APPDATA%\Claude\claude_desktop_config.json` (Windows), then restart the
app:

```json
{
  "mcpServers": {
    "pilotswarm": {
      "command": "pilotswarm-mcp",
      "args": ["--api-url", "https://portal.example.com"]
    }
  }
}
```

### GitHub Copilot CLI

Write `.copilot/mcp-config.json` in the repo (or `~/.copilot/mcp-config.json`
to have it everywhere):

```json
{
  "mcpServers": {
    "pilotswarm": {
      "type": "stdio",
      "command": "pilotswarm-mcp",
      "args": ["--api-url", "https://portal.example.com"]
    }
  }
}
```

### VS Code (Copilot)

Add `.vscode/mcp.json` to the workspace — note the key is `servers`, not
`mcpServers`. The server then shows up in agent mode's tool picker:

```json
{
  "servers": {
    "pilotswarm": {
      "type": "stdio",
      "command": "pilotswarm-mcp",
      "args": ["--api-url", "https://portal.example.com"]
    }
  }
}
```

### Cursor

Same shape as Claude Desktop, in `~/.cursor/mcp.json` (or **Settings → MCP**).

### Check that it worked

Ask your assistant to call `get_capabilities`. You should get back
`mode: "web"`, your `admin` flag, and the deployment's facts/graph flags. Then
`list_sessions` for a fleet view, and `create_session` → `send_and_wait` to
drive one.

If it fails to start, run the same command by hand — the error is much easier
to read outside the MCP host:

```bash
pilotswarm-mcp --api-url https://portal.example.com --log-level info
```

The usual cause is a missing or expired token: re-run
`pilotswarm auth login --api-url <url>`.

### Non-interactive credentials (CI, service principals, containers)

There is no browser to sign in with, so hand the server a bearer token
directly:

```bash
PILOTSWARM_API_TOKEN=<token> pilotswarm-mcp \
  --api-url https://portal.example.com
```

### Remote / shared MCP over HTTP

For a shared endpoint rather than a per-user child process, run the server with
the HTTP transport and a bearer key clients must present:

```bash
PILOTSWARM_MCP_KEY=your-secret-key pilotswarm-mcp \
  --transport http --port 3100 --api-url https://portal.example.com
```

Clients then point at `http://your-host:3100/mcp` with an
`Authorization: Bearer ${PILOTSWARM_MCP_KEY}` header. Read the
[security model](https://github.com/microsoft/PilotSwarm/blob/main/packages/app/mcp/README.md#security-model)
before exposing this beyond localhost: the key is shared, and every client
behind it has the full scope of the deployment.

Full tool catalog, resources, and every flag:
[MCP server README](https://github.com/microsoft/PilotSwarm/blob/main/packages/app/mcp/README.md).

---

## Other surfaces

**Run everything locally** (embedded workers, no deployment, no auth) — the fast
way to try PilotSwarm or develop a plugin:

```bash
PORTAL_MODE=local pilotswarm-web
PLUGIN_DIRS=./plugin WORKERS=4 PORTAL_MODE=local pilotswarm-web
```

**Host a portal** — serves the browser UI and the Web API that every client
above rides on. Needs worker-side env (`DATABASE_URL`, model providers, …):

```bash
pilotswarm-web --plugin ./plugin
```

**Library surfaces** (used by the browser portal; importable for custom hosts):

- `pilotswarm/ui-core` — framework-free UI controller/state/selectors
- `pilotswarm/ui-react` — the shared browser React UI composition
- `pilotswarm/host` — node-host layer (SDK transport, plugin/config resolution)
- `pilotswarm/web` — the portal server entry (`startServer`)

Building an app or service instead of a UI? You want
[`pilotswarm-sdk`](https://github.com/microsoft/PilotSwarm/tree/main/packages/sdk) — including
its zero-dependency wire client at `pilotswarm-sdk/api`.

---

Docs: [Quick Start](https://github.com/microsoft/PilotSwarm/blob/main/docs/quickstart/local.md) ·
[User Guide](https://github.com/microsoft/PilotSwarm/blob/main/docs/user-guide/README.md) ·
[MCP Setup](https://github.com/microsoft/PilotSwarm/blob/main/docs/user-guide/mcp-local-setup.md) ·
[Web API Reference](https://github.com/microsoft/PilotSwarm/blob/main/docs/api/reference.md) ·
[Architecture / Layering](https://github.com/microsoft/PilotSwarm/blob/main/docs/architecture/layering.md)

## Master of Agents

The portal includes a personal multi-session workspace with resizable desktop
chat/canvas panels, one focused composer, and zen mode. Phones show one panel
at a time with a layout minimap and swipe navigation. Layouts save automatically.
See the [MoA guide](https://github.com/microsoft/PilotSwarm/blob/main/docs/user-guide/master-of-agents.md).
