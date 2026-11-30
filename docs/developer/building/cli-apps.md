# Building Portal & CLI Apps

This guide is for people building layered apps on top of the shipped
`pilotswarm` application package (the browser portal + Web API server,
headless CLI, and MCP server).

If you want one concrete layered-app reference while reading this guide, use
the DevOps sample in
[examples/devops-command-center](../../../examples/devops-command-center).

If you want reusable Copilot custom agents that help scaffold this kind of app
in another repository, see [Builder Agent Templates](./builder-agents.md).

Download and verify the three matching public release assets using the
[package installation guide](../../quickstart/packages.md), then install them:

```bash
npm install --save-exact ./dist-tarballs/pilotswarm-sdk-X.Y.Z.tgz \
  ./dist-tarballs/pilotswarm-horizon-store-X.Y.Z.tgz \
  ./dist-tarballs/pilotswarm-X.Y.Z.tgz
```

The SDK supplies runtime imports such as `defineTool`. Microsoft distributes
these packages as GitHub Release assets, not registry publications.

## What The Application Package Ships

The `pilotswarm` package ships three binaries:

- `pilotswarm-web` — browser portal and versioned Web API server (`/api/v1` +
  `/api/v1/ws`), running with embedded workers (`PORTAL_MODE=local`) or
  client-only against remote Kubernetes workers (`PORTAL_MODE=remote`)
- `pilotswarm` (alias `pilotswarm-cli`) — headless CLI for Web API sign-in
  (`pilotswarm auth login|status|logout`) and agent-package management
  (`pilotswarm agents ...`)
- `pilotswarm-mcp` — stdio MCP server connecting AI coding assistants to any
  deployment's Web API

## When To Use This Path

Choose the layered portal/plugin path when:

- you want the built-in browser portal, Web API, and MCP server
- you mainly want to customize branding, agents, skills, tools, and plugins

Choose the SDK path when:

- you want a custom UI or service API
- you want to embed PilotSwarm into another product

## Extension Hooks

### 1. Plugin directory (`PLUGIN_DIRS`)

A plugin directory supplies:

- `plugin.json` — portal branding (`portal.branding.title`,
  `portal.branding.pageTitle`, `portal.branding.splashFile`, `logoFile`,
  `faviconFile`), UI loading copy, docs links, and auth settings
- `agents/*.agent.md`
- `skills/*/SKILL.md`
- `session-policy.json`
- `.mcp.json`

Minimal `plugin.json` example:

```json
{
  "name": "devops",
  "description": "DevOps Command Center",
  "version": "1.0.0",
  "portal": {
    "branding": {
      "title": "DevOps Command Center",
      "pageTitle": "DevOps Command Center Portal",
      "splashFile": "./splash.txt"
    }
  }
}
```

### 2. Worker extension modules (`PILOTSWARM_EXTENSION_MODULES`)

Custom tools and worker hooks are registered by exporting a module and passing
its path in `PILOTSWARM_EXTENSION_MODULES` (or wiring it directly into a
`PilotSwarmWorker` process):

```js
import { defineTool } from "pilotswarm-sdk";

const summarizeRepo = defineTool("summarize_repo", {
  description: "Summarize the current repository",
  parameters: {
    type: "object",
    properties: {},
  },
  handler: async () => {
    return "Repository summary goes here.";
  },
});

export default {
  tools: [summarizeRepo],
};
```

## Running Locally

From a repo checkout, launch the portal with your plugin directory:

```bash
./scripts/portal-start.sh --plugin ./plugin
```

Or run the installed binary directly:

```bash
PLUGIN_DIRS=./plugin PORTAL_MODE=local pilotswarm-web
```

In `PORTAL_MODE=local`, the portal starts embedded workers in the same process.
In `PORTAL_MODE=remote`, the portal is client-only and connects to external
workers (for example on AKS) that must carry the same plugin files and tool
code.

## Authenticating & Managing Packages With The CLI

The headless CLI talks to any deployment over its Web API (see the
[API reference](../../api/reference.md)):

```bash
npx pilotswarm auth login --api-url https://portal.example.com
npx pilotswarm auth status --api-url https://portal.example.com
npx pilotswarm auth logout --api-url https://portal.example.com
npx pilotswarm agents list --api-url https://portal.example.com
```

You can also set `PILOTSWARM_API_URL` instead of passing `--api-url`.
Entra-protected deployments open your browser for interactive sign-in
(authorization code + PKCE) and cache tokens at `~/.config/pilotswarm/auth/`;
use `--device-code` on headless hosts where the tenant permits it.
Deployments using the `dev` auth provider need no browser sign-in: set
`PILOTSWARM_DEV_USER` to a persona from the deployment's roster.

## What To Read Next

- [Building Agents For Layered Apps](./cli-agents.md)
- [Examples](./examples.md)
- [Getting Started](../../quickstart/local.md)
