/**
 * What the model of a sandboxed session reads about background commands, with the real Copilot CLI (SDK v1 and v2) and a
 * scripted model. The CLI on the Worker does not know a command that runs in the sandbox, so it sends no notification when
 * one ends and does not wait for it. The prompt says so, with the name of the tool that this session reads the command with.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionManager, formatManagedBackgroundCommandHint } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { ToolsSandboxProviderRegistry, buildToolsSandboxProfileSnapshot } from "../../src/index.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { selectFixtureBuiltIns } from "../helpers/tools-sandbox-builtin-fixtures.mjs";

const NOTE = "Background commands in this session";
const SERVERS = 'Start a server with mode "async", not with &, and stop it with stop_bash: pkill, killall and kill with a variable are refused.';
const FILES = ["create", "edit", "glob", "grep", "view"];
const LINUX = ["bash", "list_bash", "read_bash", "stop_bash"];
const WINDOWS = ["powershell", "list_powershell", "read_powershell", "stop_powershell"];
const systemOf = body => (body.messages ?? []).filter(message => message.role === "system")
    .map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
const toolsOf = body => (body.tools ?? []).map(tool => tool.function?.name ?? tool.name);

/** The model requests of one turn of a session in `kind` with the shell tools `shell`. `delegate` names a sub-agent to run first. */
async function requestsOfTurn({ sdkVersion, kind = "dedicated", shell = LINUX, supportsBackground = true, delegate, excludedTools }) {
    const home = mkdtempSync(join(tmpdir(), "ps-background-note-"));
    const workDir = join(home, "work");
    mkdirSync(workDir);
    const requests = [];
    const server = await createNativeCopilotProvider((body) => {
        requests.push(body);
        return delegate && requests.length === 1
            ? { tools: [{ name: "task", args: { agent_type: delegate, name: "one", description: "One look", prompt: "Look.", mode: "sync" } }] }
            : { content: "OK" };
    });
    const policy = await createFeaturePolicy(Boolean(delegate));
    const manager = new SessionManager(undefined, null, {
        modelProviders: new ModelProviderRegistry({ providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: ["gpt-5.6-terra"] }] }),
        turnTimeoutMs: 30_000, ...(delegate ? { nativeSubagents: "sync" } : {}),
    }, join(home, "state"));
    const profile = { profileId: "p1", revision: "r1", label: "P", accessSummary: "Workspace only", modes: ["dedicated"], available: true, programs: ["git"], supportsBackground };
    const tools = [...shell, ...FILES];
    const providers = new ToolsSandboxProviderRegistry();
    providers.register({ id: "note", listProfiles: async () => [profile], acquire: async () => { throw new Error("unused"); }, releaseSession: async () => {}, stop: async () => {}, release: async () => {} });
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
    authority.registerDedicatedSandbox({ sandboxId: "box", ownerId: "test:ana", lifetime: "dedicated", providerId: "note", profileId: "p1", profileRevision: "r1",
        profileSnapshot: buildToolsSandboxProfileSnapshot(profile, { tools, supportsScripts: false }), workspaceRef: "ws", workspaceRevision: "1" });
    authority.bindSession({ sessionId: "s-1", lifetimeId: "l-1", kind, sandboxId: kind === "null" ? null : "box" });
    const readTool = name => ({ name, description: "Reads output from a command.", inputSchema: { type: "object",
        properties: { shellId: { type: "string" }, delay: { type: "number" } }, required: ["shellId", "delay"] } });
    const shellTool = name => name.startsWith("read_") ? readTool(name)
        : { name, description: `Shell tool ${name}`, inputSchema: { type: "object", properties: { command: { type: "string" } } } };
    manager.setFeatureFlagCache(policy.cache);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({}), deleteFact: async () => ({}) });
    manager.setToolsSandboxRuntime({
        providers, authority, journal, writerLeases,
        describeWorkspace: async () => ({ workspaceRef: "ws", revision: "1", workingDirectory: { folder: "work", relativePath: "" },
            folders: [{ name: "work", sourceRef: "src", checkoutRef: "chk", readOnly: false, required: true }] }),
        resolveSessionOpenCapabilities: async () => ({ capabilities: { tools, mcpServers: [], supportsScripts: false,
            builtInTools: [...selectFixtureBuiltIns(FILES, "standard"), ...shell.map(shellTool)],
            ...(shell === WINDOWS ? { sandboxOs: "windows" } : {}) } }),
    });
    const options = { model: "fixture:gpt-5.6-terra", workingDirectory: workDir, copilotSdkVersion: sdkVersion, ignoreCopilotSdkEnvOverride: true,
        ...(excludedTools ? { excludedTools } : {}) };
    try {
        manager.setConfig("s-1", options);
        const session = await manager.getOrCreate("s-1", options, { turnIndex: 0 });
        expect((await session.runTurn("go", { turnIndex: 0 })).type).toBe("completed");
        return requests;
    } finally {
        await manager.shutdown();
        await policy.cache.stop();
        await server.close();
        rmSync(home, { recursive: true, force: true });
    }
}

describe.each(["v1", "v2"])("the note about background commands (SDK %s)", { timeout: 120_000 }, (sdkVersion) => {
    it.each([["Linux", LINUX, "read_bash"], ["Windows", WINDOWS, "read_powershell"]])("a %s sandbox: the note names the tool that the session has", async (_os, shell, read) => {
        const [request] = await requestsOfTurn({ sdkVersion, shell });
        expect(toolsOf(request)).toContain(read);
        const prompt = systemOf(request);
        expect(prompt.split(NOTE), "one note").toHaveLength(2);
        for (const text of [
            "you get no notification when one ends, and your turn does not wait for it.",
            `call ${read} with a long delay (up to 600 seconds); it returns as soon as the command ends.`,
            "Always start a command that can take more than 10 minutes, or whose result can be needed after this turn, so that it writes its output and its exit code to a new file in your working folder, not in a temporary or session folder",
            `output that you have not read is then lost. Use the wait tool only when one ${read} call is not long enough, and only for a command that writes such a file.`,
            "Do not end your turn while the user still expects the result: nothing wakes you later unless you use the wait tool.",
            "you will not report its end on your own: they can ask you for the result later.",
        ]) expect(prompt).toContain(text);
        expect(prompt.includes(SERVERS), "how to start and stop a server").toBe(shell === LINUX);
    });

    it.each([
        ["a Worker session", { kind: "null" }],
        ["a profile without background support", { supportsBackground: false }],
        ["a sandbox without a tool that reads a background command", { shell: ["bash"] }],
    ])("%s has no note", async (_name, options) => {
        const [request] = await requestsOfTurn({ sdkVersion, ...options });
        expect(systemOf(request).length).toBeGreaterThan(0);
        expect(systemOf(request)).not.toContain(NOTE);
        expect(systemOf(request)).not.toContain(SERVERS);
    });

    it("a sub-agent has the note only if it has a shell", async () => {
        // The read-only sub-agent runs only in a sandbox without a shell.
        for (const [delegate, shell] of [["swarm-task", LINUX], ["swarm-explore", []]]) {
            const [, child] = await requestsOfTurn({ sdkVersion, shell, delegate });
            expect(toolsOf(child)).toContain("view");
            expect(toolsOf(child), "the sub-agent's request").not.toContain("task");
            expect([toolsOf(child).includes("read_bash"), systemOf(child).includes(NOTE)], delegate).toEqual(Array(2).fill(shell.length > 0));
            // It must wait for its commands, so mode "async" is refused.
            expect(systemOf(child)).not.toContain(SERVERS);
        }
    });

    it("a sub-agent whose read tool is excluded has no note", async () => {
        const [, child] = await requestsOfTurn({ sdkVersion, delegate: "swarm-task", excludedTools: ["custom:read_bash"] });
        expect([toolsOf(child).includes("bash"), toolsOf(child).includes("read_bash")]).toEqual([true, false]);
        expect(systemOf(child)).not.toContain(NOTE);
    });
});

it("without the wait tool, the note says to read again", () => {
    const note = formatManagedBackgroundCommandHint(["bash", "read_bash"], { supportsBackground: true });
    expect(note).toContain("Then call read_bash again until it ends.");
    expect(note).toContain("nothing wakes you later.");
    expect(note).not.toContain("wait tool");
    expect(note, "no stop_bash, no advice to use it").not.toContain("stop_bash");
});
