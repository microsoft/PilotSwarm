#!/usr/bin/env node
// The AppHost's `sign-in` resource: the workers call GitHub Copilot as the
// user signed in on this machine, so they wait until the Copilot runtime
// finds that sign-in. It asks the runtime the workers use, with the same
// runtime home, and keeps asking, so signing in from a terminal while it
// waits is enough: there is nothing to restart.
//
// The runtime finds the GitHub CLI's sign-in from any home. It finds a
// `copilot login` only in its own home's config.json, and the workers keep a
// separate home under .tmp/aspire, so that sign-in must be made there.
import path from "node:path";
import { CopilotClient, RuntimeConnection } from "@github/copilot-sdk";

const WAIT_MS = 15 * 60_000;
const RETRY_MS = 5_000;
const stateDir = process.env.SESSION_STATE_DIR;
if (!stateDir) throw new Error("SESSION_STATE_DIR is required");
// The workers' runtime home: session-manager sets COPILOT_HOME this way.
const env = { ...process.env, COPILOT_HOME: path.dirname(stateDir) };

async function authStatus() {
    const client = new CopilotClient({ useLoggedInUser: true, logLevel: "error", env, connection: RuntimeConnection.forStdio() });
    try {
        await client.start();
        return await client.getAuthStatus();
    } finally {
        await client.stop().catch(() => {});
    }
}

const SOURCES = { "user": "copilot login", "gh-cli": "the GitHub CLI" };
const deadline = Date.now() + WAIT_MS;
let told = false;
for (;;) {
    let status;
    try {
        status = await authStatus();
    } catch (error) {
        status = { isAuthenticated: false, statusMessage: error.message };
    }
    if (status.isAuthenticated) {
        const via = SOURCES[status.authType] ?? status.authType ?? "an unknown method";
        console.log(`Signed in to GitHub Copilot as ${status.login ?? "an unnamed user"} (through ${via}).`);
        break;
    }
    if (!told) {
        console.log("Not signed in to GitHub Copilot. In a terminal on this machine, run `gh auth login`;"
            + " the workers start when the sign-in is found.");
        console.log(`To use the Copilot CLI's sign-in instead, run it with the workers' home: COPILOT_HOME="${env.COPILOT_HOME}" copilot login`);
        if (status.statusMessage) console.log(`The Copilot runtime says: ${status.statusMessage}`);
        told = true;
    }
    if (Date.now() > deadline) {
        console.error("No GitHub Copilot sign-in after 15 minutes. Sign in, then restart this resource and the workers.");
        process.exit(1);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
}
