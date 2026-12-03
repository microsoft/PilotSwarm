#!/usr/bin/env node

import { PILOTSWARM_CLI_VERSION } from "../src/version.js";

const USAGE = `
pilotswarm v${PILOTSWARM_CLI_VERSION} — PilotSwarm command-line interface

USAGE
  pilotswarm auth <login|status|logout> [options]   Manage Web API sign-in
  pilotswarm agents <command> [options]             Manage registry agent packages
  pilotswarm identity rotate-facts-store --facts-schema <schema> [--store <url>]
                                                    Rotate the facts store identity (owner-only;
                                                    run after every clone or restore)
  pilotswarm --version | -v                         Print version
  pilotswarm --help | -h                            Show this help

OTHER BINARIES
  pilotswarm-web    Start the PilotSwarm Web Portal + Web API server
  pilotswarm-mcp    Start the PilotSwarm MCP server

Run \`pilotswarm auth --help\` or \`pilotswarm agents --help\` for command details.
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
} else if (cmd === "identity") {
    const { runIdentityCommand } = await import("../src/identity-cli.js");
    process.exitCode = await runIdentityCommand(argv.slice(1)).catch((error) => {
        console.error(`[pilotswarm] ${error?.message || error}`);
        return 1;
    });
} else {
    console.error(`[pilotswarm] Unknown command: ${cmd}\n`);
    console.error(USAGE);
    process.exitCode = 1;
}
