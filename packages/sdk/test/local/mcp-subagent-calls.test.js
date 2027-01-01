/**
 * A sub-agent's MCP call through the real worker and the real Copilot runtime. Runtime 1.0.112 names the method
 * `<server>-<method>` in its permission request, and the child's pinned permission check must still admit the
 * method that the child declares or is granted, and nothing else.
 *
 * Run: npx vitest run test/local/mcp-subagent-calls.test.js
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { testTime, useSuiteEnv } from "../helpers/local-env.js";
import { withScriptedModel } from "../helpers/scripted-workers.js";
import { capabilityRef } from "../../src/capability-catalog.ts";
import { resolveWorkflowCapabilitySnapshot } from "../../src/workflow/package-pins.ts";
import { resetIdentityRegistryForTests } from "../../src/identity-registry.ts";
import { declareMcpRows, bindPackageSources } from "../helpers/tool-rows-src.js";

const STEP = testTime.ms(60_000);
const TIMEOUT = testTime.ms(420_000);
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "mcp-subagent-calls" };
const NOTES_MCP = fileURLToPath(new URL("../helpers/native-task-mcp.mjs", import.meta.url));

/** The child calls its read_note method once and reports the call's result; the parent spawns on request. */
function childReadsNote(results, spawnArgs) {
    return (body, position) => {
        const child = /MCP_CHILD_(\w+)/.exec(position.firstUserText)?.[1];
        if (child) {
            if (position.step === 0) {
                const read = (body.tools ?? []).map(tool => tool.function?.name).find(name => name?.endsWith("read_note"));
                if (!read) {
                    results.set(child, "NO_READ_TOOL");
                    return { content: "CHILD_DONE" };
                }
                return { tools: [{ name: read, args: {} }] };
            }
            results.set(child, String(position.toolResults.at(-1)));
            return { content: "CHILD_DONE" };
        }
        if (/PARENT_SPAWN/.test(position.lastUserText) && position.step === 0) return { tools: [{ name: "spawn_agent", args: spawnArgs }] };
        return { content: "PARENT_READY" };
    };
}

function calls(path) {
    return existsSync(path) ? readFileSync(path, "utf8").trim().split(/\r?\n/).filter(Boolean) : [];
}

describe("sub-agent MCP calls through the real runtime", () => {
    afterEach(() => resetIdentityRegistryForTests());

    it("a named child calls a method of the MCP server that its agent declares", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const pluginDir = join(env.baseDir, "declared-mcp-plugin");
        const callsPath = join(env.baseDir, "declared-mcp-calls.txt");
        // IDENT-MANIFEST: an MCP method without an identity row is offered to nobody; declare it as a deployment does.
        declareMcpRows({ notes: ["read_note"] });
        mkdirSync(join(pluginDir, "agents"), { recursive: true });
        writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({ name: "declared-mcp-fixture", version: "1.0.0" }));
        writeFileSync(join(pluginDir, "agents", "note-reader.agent.md"),
            "---\nschemaVersion: 2\nversion: 1.0.0\nname: note-reader\nmcpServers: [notes]\ninheritDefaultMcpServers: false\n---\nSynthetic note reader.\n");
        writeFileSync(join(pluginDir, ".mcp.json"), JSON.stringify({
            notes: { type: "stdio", command: process.execPath, args: [NOTES_MCP, callsPath], tools: ["read_note"], default: false },
        }));
        const results = new Map();
        await withScriptedModel(env, {
            worker: { logLevel: "warning", pluginDirs: [pluginDir] },
            respond: childReadsNote(results, { agent_name: "note-reader", task: "MCP_CHILD_declared" }),
        }, async ({ client, qualifiedModel }) => {
            const parent = await client.createSession({ owner: OWNER, model: qualifiedModel });
            expect(await parent.sendAndWait("PARENT_SPAWN the declared reader.", STEP)).toBe("PARENT_READY");
            await vi.waitFor(() => expect(results.has("declared")).toBe(true), { timeout: STEP });
            expect(results.get("declared")).toContain("NOTE_READ_RESULT");
            expect(calls(callsPath)).toEqual(["read_note"]);
        });
    });

    it("an unnamed child calls the MCP method that its parent grants", { timeout: TIMEOUT }, async () => {
        const env = await getEnv();
        const callsPath = join(env.baseDir, "granted-mcp-calls.txt");
        const results = new Map();
        await withScriptedModel(env, {
            worker: { logLevel: "warning" },
            respond: childReadsNote(results, { task: "MCP_CHILD_granted", grant: ["mcp:notes"] }),
        }, async ({ client, worker, qualifiedModel }) => {
            const manager = worker.sessionManager;
            const source = {
                id: "granted-mcp-source", packageId: "granted-mcp-source", name: "granted-mcp-source",
                revision: "one", source: "published", scope: "user", owner: OWNER,
                artifacts: [{ kind: "mcp", name: "notes" }], tools: new Map(),
                mcpServers: { notes: { command: process.execPath, args: [NOTES_MCP, callsPath], tools: ["read_note"] } },
            };
            bindPackageSources(worker, source);
            const pkg = { packageId: source.id, name: source.name, scope: source.scope, owner: OWNER,
                enabled: true, active: { sha256: source.revision, semver: "1.0.0" } };
            manager.workerDefaults.getCapabilitySources = () => [source];
            manager.workerDefaults.getWorkflowCapabilitySnapshot = (binding, retained) =>
                resolveWorkflowCapabilitySnapshot(binding, retained, {
                    listAgentPackages: async () => [pkg],
                    getAgentPackage: async () => ({ ...pkg, versions: [pkg.active] }),
                }, [source]);
            const parent = await client.createSession({ owner: OWNER, model: qualifiedModel });
            expect(await parent.sendAndWait("Prepare the granted reader.", STEP)).toBe("PARENT_READY");
            await manager.sessions.get(parent.sessionId).config.capabilityServices.use({
                source_ref: capabilityRef(source.id, source.revision, "source"), tools: [], mcp_servers: ["notes"],
                expected_revision: 0, request_id: "activate-granted-notes",
            });
            expect(await parent.sendAndWait("Refresh the granted reader.", STEP)).toBe("PARENT_READY");
            expect(await parent.sendAndWait("PARENT_SPAWN the granted reader.", STEP)).toBe("PARENT_READY");
            await vi.waitFor(() => expect(results.has("granted")).toBe(true), { timeout: STEP });
            expect(results.get("granted")).toContain("NOTE_READ_RESULT");
            expect(calls(callsPath)).toEqual(["read_note"]);
        });
    });
});
