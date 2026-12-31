#!/usr/bin/env node

import { PILOTSWARM_CLI_VERSION } from "../src/version.js";

const USAGE = `
pilotswarm v${PILOTSWARM_CLI_VERSION} — PilotSwarm command-line interface

USAGE
  pilotswarm auth <login|status|logout> [options]   Manage Web API sign-in
  pilotswarm agents <command> [options]             Manage registry agent packages
  pilotswarm sandboxes <command> [options]          Manage ToolsSandbox profiles, defaults, and sandboxes
  pilotswarm sessions <command> [options]           Create and inspect sessions with ToolsSandbox placement
  pilotswarm admin <command> [options]              Inspect and run host administrative extensions
  pilotswarm --version | -v                         Print version
  pilotswarm --help | -h                            Show this help

OTHER BINARIES
  pilotswarm-web    Start the PilotSwarm Web Portal + Web API server
  pilotswarm-mcp    Start the PilotSwarm MCP server

Run \`pilotswarm <command> --help\` for command details.
`.trim();

const argv = process.argv.slice(2);
const cmd = argv[0];

if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    process.exitCode = 0;
} else if (cmd === "--version" || cmd === "-v") {
    console.log(PILOTSWARM_CLI_VERSION);
    process.exitCode = 0;
} else if (cmd === "auth") {
    const { runAuthCommand } = await import("../src/auth/cli.js");
    process.exitCode = await runAuthCommand(argv.slice(1)).catch((error) => {
        console.error(`[pilotswarm] ${error?.message || error}`);
        return 1;
    });
} else if (cmd === "agents") {
    const { runAgentsCommand } = await import("../src/agents-cli.js");
    process.exitCode = await runAgentsCommand(argv.slice(1)).catch((error) => {
        console.error(`[pilotswarm] ${error?.message || error}`);
        return 1;
    });
} else if (cmd === "sandboxes") {
    const { runSandboxesCommand } = await import("../src/sandboxes-cli.js");
    process.exitCode = await runSandboxesCommand(argv.slice(1)).catch((error) => {
        console.error(`[pilotswarm] ${error?.message || error}`);
        return 1;
    });
} else if (cmd === "sessions") {
    const { runSessionsCommand } = await import("../src/sandboxes-cli.js");
    process.exitCode = await runSessionsCommand(argv.slice(1)).catch((error) => {
        console.error(`[pilotswarm] ${error?.message || error}`);
        return 1;
    });
} else if (cmd === "admin") {
    const { runAdminCommand } = await import("../src/sandboxes-cli.js");
    process.exitCode = await runAdminCommand(argv.slice(1)).catch((error) => {
        console.error(`[pilotswarm] ${error?.message || error}`);
        return 1;
    });
} else {
    console.error(`[pilotswarm] Unknown command: ${cmd}\n`);
    console.error(USAGE);
    process.exitCode = 1;
}
