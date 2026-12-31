import { describe, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgentFiles } from "../../src/agent-loader.ts";
import { assert, assertEqual, assertIncludes } from "../helpers/assertions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const MGMT_AGENTS_DIR = path.join(REPO_ROOT, "packages/sdk/plugins/mgmt/agents");
const AGENT_FILE = path.join(MGMT_AGENTS_DIR, "sandbox-manager.agent.md");

describe("sandbox-manager agent contract", () => {
    it("exists in plugins/mgmt/agents with system: true, parent pilotswarm, requires, and exactly its tools", () => {
        assert(fs.existsSync(AGENT_FILE), "sandbox-manager.agent.md should exist");
        const raw = fs.readFileSync(AGENT_FILE, "utf8");
        assertIncludes(
            raw,
            "\nrequires: tools-sandbox-provider\n",
            "frontmatter should declare requires: tools-sandbox-provider",
        );

        const agents = loadAgentFiles(MGMT_AGENTS_DIR);
        const agent = agents.find((entry) => entry.id === "sandbox-manager");
        assert(agent, "loadAgentFiles should load sandbox-manager");

        assertEqual(agent.name, "sandbox-manager", "name should be sandbox-manager");
        assertEqual(agent.id, "sandbox-manager", "id should be sandbox-manager");
        assertEqual(agent.title, "Sandbox Manager", "title should be Sandbox Manager");
        assertEqual(agent.system, true, "system should be true");
        assertEqual(agent.parent, "pilotswarm", "parent should be pilotswarm");
        assertEqual(agent.schemaVersion, 3, "schemaVersion should be 3");
        assertEqual(agent.version, "1.0.0", "version should be 1.0.0");
        assertEqual(
            agent.initialPrompt,
            "Start up. Call tools_sandbox_cleanup_ensure once, then set your cron.",
            "initialPrompt should match the design",
        );

        assertEqual(agent.initialRequiredTool, "cron", "the first turn is not done without the timer");
        assert(Array.isArray(agent.tools), "tools should be an array");
        assertEqual(agent.tools.length, 3, "sandbox-manager should declare its two cleanup tools and cron");
        assertEqual(agent.tools[0], "tools_sandbox_cleanup_ensure", "first tool should be tools_sandbox_cleanup_ensure");
        assertEqual(agent.tools[1], "tools_sandbox_cleanup_status", "second tool should be tools_sandbox_cleanup_status");
        assertEqual(agent.tools[2], "cron", "third tool should be cron");
    });

    it("documents the 900 s cron schedule and revision 3 instructions", () => {
        const agents = loadAgentFiles(MGMT_AGENTS_DIR);
        const agent = agents.find((entry) => entry.id === "sandbox-manager");
        assert(agent, "loadAgentFiles should load sandbox-manager");

        assertIncludes(
            agent.prompt,
            'cron(seconds=900, reason="check the ToolsSandbox Cleanup run")',
            "prompt should establish the 900 s cron schedule",
        );
        assertIncludes(
            agent.prompt,
            "1. At startup, on every wake, and when a notice says that a run ended, call tools_sandbox_cleanup_ensure once.",
            "instruction 1 should call tools_sandbox_cleanup_ensure on startup, on every wake and after a run-ended notice",
        );
        assertIncludes(
            agent.prompt,
            "6. Call no other tool. You cannot pause, stop, change or delete the run. Admins do that in the portal.",
            "instruction 6 should forbid calling any other tool or admin controls",
        );
    });
});
