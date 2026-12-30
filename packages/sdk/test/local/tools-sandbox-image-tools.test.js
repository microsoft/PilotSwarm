/**
 * Agent tools of a sandboxed session, with the real Copilot CLI (SDK v1 and v2) and a scripted model: the model reads the
 * definition of the sandbox, the call runs in the sandbox, and the prompt names what the sandbox does not have.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionManager, formatManagedMissingToolsHint } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { ToolsSandboxProviderRegistry, buildToolsSandboxProfileSnapshot } from "../../src/index.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { declareMcpRows, declareToolRows } from "../helpers/tool-rows-src.js";

// Every deployment tool has an identity row.
declareToolRows("ticket_lookup", "deploy_app", "not_listed");
declareMcpRows({ tickets: ["lookup", "close"] });

const NOTE = "This session runs its tools in a sandbox that does not have everything";
const schema = field => ({ type: "object", properties: { [field]: { type: "string" } }, required: [field] });
const AGENT_TOOLS = [
    { name: "ticket_lookup", description: "Sandbox text", inputSchema: schema("fromSandbox"), executionClass: "read" },
    { name: "only_in_sandbox", description: "Only the image has it", inputSchema: schema("id"), executionClass: "read" },
    { name: "not_listed", description: "No agent lists it", inputSchema: schema("id"), executionClass: "read" },
];
const systemOf = body => (body.messages ?? []).filter(message => message.role === "system")
    .map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
const toolOf = (body, name) => (body.tools ?? []).map(tool => tool.function ?? tool).find(tool => tool.name === name);

/**
 * Turns of one session whose agent lists `toolNames` and `mcpServers`. In the first request of a turn, the scripted model calls
 * the tools in `calls`. `image` is the current image; a turn can change it with `whenModelAnswers`, before its first tool call.
 */
async function withSession({ sdkVersion, kind = "dedicated", mcpServers = {}, sandboxMcpTools = {}, nativeSubagents, registry = ["ticket_lookup", "deploy_app", "not_listed"], ...sessionOptions }, run) {
    const home = mkdtempSync(join(tmpdir(), "ps-agent-tools-"));
    const workDir = join(home, "work");
    mkdirSync(workDir);
    const requests = [], invoked = [], ranOnWorker = [];
    const image = { revision: "r1", agentTools: AGENT_TOOLS };
    let turn = { calls: [] };
    const server = await createNativeCopilotProvider((body) => {
        requests.push(body);
        if (turn.answer) return turn.answer(body);
        const { calls, whenModelAnswers } = turn;
        turn = { calls: [] };
        whenModelAnswers?.();
        return calls.length ? { tools: calls } : { content: "OK" };
    });
    const policy = await createFeaturePolicy();
    const manager = new SessionManager(undefined, null, {
        modelProviders: new ModelProviderRegistry({ providers: [{ id: "fixture", type: "openai", baseUrl: server.baseUrl, apiKey: "synthetic", models: ["gpt-5.6-terra"] }] }),
        turnTimeoutMs: 30_000, baseMcpServers: mcpServers, ...(nativeSubagents ? { nativeSubagents } : {}),
    }, join(home, "session-state"));
    const profile = { profileId: "p1", revision: "r1", label: "P", accessSummary: "Workspace only", modes: ["dedicated"], available: true, programs: [], supportsBackground: false };
    const capabilities = () => ({ tools: [], builtInTools: [], mcpServers: Object.keys(sandboxMcpTools), mcpTools: sandboxMcpTools, supportsScripts: false, agentTools: image.agentTools });
    const workspace = { workspaceRef: "ws", revision: "1", workingDirectory: { folder: "work", relativePath: "" },
        folders: [{ name: "work", sourceRef: "src", checkoutRef: "chk", readOnly: false, required: true }] };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register({
        id: "image", listProfiles: async () => [{ ...profile, revision: image.revision }], releaseSession: async () => {}, stop: async () => {}, release: async () => {},
        getExecutorCapabilities: async () => capabilities(),
        acquire: async (request) => ({
            kind: "managed", startId: "start-1", workspaceRevision: "1", catalogDigest: request.catalog.digest,
            sandbox: {
                invoke: async (call) => {
                    invoked.push({ name: call.name, arguments: call.arguments, executionClass: call.executionClass, leases: (await writerLeases.list(["chk"])).length });
                    return { callId: call.callId, ref: call.ref, result: `sandbox ran ${call.name}`, jobTreeState: "exited" };
                },
                lookup: async () => ({ status: "notStarted" }), cancel: async () => {}, readOutput: async () => new Uint8Array(),
            },
        }),
    });
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
    authority.registerDedicatedSandbox({ sandboxId: "box", ownerId: "test:ana", lifetime: "dedicated", providerId: "image", profileId: "p1", profileRevision: "r1",
        profileSnapshot: buildToolsSandboxProfileSnapshot(profile, { tools: [], supportsScripts: false }), workspaceRef: "ws", workspaceRevision: "1" });
    authority.bindSession({ sessionId: "s-1", lifetimeId: "l-1", kind, sandboxId: kind === "null" ? null : "box" });
    manager.setFeatureFlagCache(policy.cache);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({}), deleteFact: async () => ({}) });
    const setRegistry = names => manager.setToolRegistry(new Map(names.map(name => [name, { name, description: "Worker text", parameters: schema("fromWorker"),
        handler: async () => { ranOnWorker.push(name); return "worker"; } }])));
    setRegistry(registry);
    manager.setToolsSandboxRuntime({
        providers, authority, journal, writerLeases,
        describeWorkspace: async () => workspace,
        resolveSessionOpenCapabilities: async () => ({ capabilities: capabilities(), profileRevision: image.revision }),
    });
    const options = { model: "fixture:gpt-5.6-terra", workingDirectory: workDir, copilotSdkVersion: sdkVersion, ignoreCopilotSdkEnvOverride: true, ...sessionOptions };
    let turnIndex = 0;
    const runTurn = async (next = {}) => {
        turn = { calls: [], ...next };
        const first = requests.length;
        const session = await manager.getOrCreate("s-1", options, { turnIndex });
        expect((await session.runTurn("go", { turnIndex: turnIndex++ })).type).toBe("completed");
        return requests.slice(first);
    };
    try {
        return await run({ runTurn, image, setRegistry, requests, invoked, ranOnWorker });
    } finally {
        await manager.shutdown();
        await policy.cache.stop();
        await server.close();
        rmSync(home, { recursive: true, force: true });
    }
}

const runTurn = ({ calls, ...session }) => withSession(session, async ({ runTurn: run, ...seen }) => { await run({ calls: calls ?? [] }); return seen; });

describe.each(["v1", "v2"])("agent tools of a sandbox (SDK %s)", { timeout: 120_000 }, (sdkVersion) => {
    it("the model reads the definition of the sandbox, and the call runs there", async () => {
        const { requests, invoked, ranOnWorker } = await runTurn({ sdkVersion, toolNames: ["ticket_lookup", "only_in_sandbox"],
            calls: [{ name: "ticket_lookup", args: { fromSandbox: "7" } }, { name: "only_in_sandbox", args: { id: "8" } }] });
        expect(toolOf(requests[0], "ticket_lookup")).toMatchObject({ description: "Sandbox text", parameters: schema("fromSandbox") });
        expect(toolOf(requests[0], "only_in_sandbox")).toMatchObject({ description: "Only the image has it" });
        expect(toolOf(requests[0], "not_listed")).toBeUndefined();
        expect(invoked).toHaveLength(2);
        expect(invoked).toEqual(expect.arrayContaining([expect.objectContaining({ name: "ticket_lookup", arguments: { fromSandbox: "7" } }),
            expect.objectContaining({ name: "only_in_sandbox", arguments: { id: "8" } })]));
        expect(JSON.stringify(requests.at(-1).messages)).toContain("sandbox ran ticket_lookup");
        expect(ranOnWorker).toEqual([]);
        expect(systemOf(requests[0])).not.toContain(NOTE);
    });

    it("the prompt names the tools and MCP servers of the agent that the sandbox does not have", async () => {
        const { requests: [request] } = await runTurn({ sdkVersion, toolNames: ["ticket_lookup", "deploy_app"],
            mcpServers: { tickets: { type: "http", url: "http://127.0.0.1:9/mcp", tools: ["*"] } } });
        expect(toolOf(request, "deploy_app")).toBeUndefined();
        expect(systemOf(request).split(NOTE), "one note").toHaveLength(2);
        expect(systemOf(request)).toContain("Missing tools: deploy_app. Missing MCP servers: tickets.");
        expect(systemOf(request)).toContain("A new session with its tools on the Worker has: deploy_app, tickets.");
    });

    it("the note does not promise a tool that this Worker does not have either", async () => {
        const { requests: [request] } = await runTurn({ sdkVersion, toolNames: ["only_in_an_older_image"] });
        expect(systemOf(request)).toContain("Missing tools: only_in_an_older_image.");
        expect(systemOf(request)).toContain("this is not known");
        expect(systemOf(request)).not.toContain("on the Worker has:");
    });

    it("under a tools ceiling, the note names the missing tools and MCP servers that the ceiling allows", async () => {
        const { requests: [request] } = await runTurn({ sdkVersion, toolNames: ["deploy_app", "not_in_the_ceiling"], toolCeiling: ["deploy_app", "tickets-lookup"],
            mcpServers: { tickets: { type: "http", url: "http://127.0.0.1:9/mcp", tools: ["*"] }, other: { type: "http", url: "http://127.0.0.1:9/mcp", tools: ["*"] } } });
        expect(systemOf(request)).toContain("Missing tools: deploy_app. Missing MCP servers: tickets. ");
    });

    it("a wrong definition and an excluded large tool do not stop the session", async () => {
        const large = { type: "object", description: "x".repeat(12_300) };
        const { invoked, requests } = await withSession({ sdkVersion, toolNames: ["ticket_lookup", "only_in_sandbox", "large"], excludedTools: ["custom:large"] },
            async ({ runTurn: run, image, ...seen }) => {
                image.agentTools = [{ ...AGENT_TOOLS[0], inputSchema: { type: "object", required: 42 } }, AGENT_TOOLS[1],
                    { name: "large", description: "Large", inputSchema: large }, { name: "unlisted" }];
                await run({ calls: [{ name: "only_in_sandbox", args: { id: "8" } }] });
                return seen;
            });
        expect(invoked.map(({ name }) => name)).toEqual(["only_in_sandbox"]);
        expect(toolOf(requests[0], "ticket_lookup")).toBeUndefined();
        expect(systemOf(requests[0])).toContain("Tools with a wrong definition in the sandbox: ticket_lookup.");
    });

    it("a tool that writes in the image that starts runs as a writer, and later turns are normal", async () => {
        await withSession({ sdkVersion, toolNames: ["ticket_lookup"] }, async ({ runTurn: run, image, invoked }) => {
            const calls = [{ name: "ticket_lookup", args: { fromSandbox: "7" } }];
            // The turn opened with r1, where the tool only reads. The sandbox starts with r2.
            await run({ calls, whenModelAnswers: () => Object.assign(image, { revision: "r2", agentTools: [{ ...AGENT_TOOLS[0], executionClass: "write" }] }) });
            await run({ calls });
            expect(invoked.map(({ executionClass, leases }) => [executionClass, leases])).toEqual([["write", 1], ["write", 1]]);
        });
    });

    it("a tool that takes other input in the image that starts does not run, and the next turn uses the new definition", async () => {
        await withSession({ sdkVersion, toolNames: ["ticket_lookup"] }, async ({ runTurn: run, image, invoked }) => {
            const requests = await run({ calls: [{ name: "ticket_lookup", args: { fromSandbox: "7" } }],
                whenModelAnswers: () => Object.assign(image, { revision: "r2", agentTools: [{ ...AGENT_TOOLS[0], inputSchema: schema("fromNewImage") }] }) });
            expect(invoked).toEqual([]);
            expect(JSON.stringify(requests.at(-1).messages)).toContain("The next turn uses the definitions of the new image");
            const [next] = await run({ calls: [{ name: "ticket_lookup", args: { fromNewImage: "7" } }] });
            expect(toolOf(next, "ticket_lookup").parameters).toEqual(schema("fromNewImage"));
            expect(invoked.map(({ arguments: args }) => args)).toEqual([{ fromNewImage: "7" }]);
        });
    });

    it("a tools ceiling can name an MCP tool in both forms", async () => {
        for (const name of ["tickets/lookup", "tickets-lookup", "custom:tickets-lookup"]) {
            const { requests: [request], invoked } = await runTurn({ sdkVersion, toolNames: [], toolCeiling: [name], mcpServers: { tickets: { type: "http", url: "http://127.0.0.1:9/mcp", tools: ["*"] } },
                sandboxMcpTools: { tickets: [{ ...AGENT_TOOLS[0], name: "tickets-lookup" }, { ...AGENT_TOOLS[0], name: "tickets-close" }] },
                calls: [{ name: "tickets-lookup", args: { fromSandbox: "7" } }] });
            expect([toolOf(request, "tickets-lookup")?.name, toolOf(request, "tickets-close")], name).toEqual(["tickets-lookup", undefined]);
            expect(invoked.map((call) => call.name)).toEqual(["tickets-lookup"]);
        }
    });

    it("the note does not call a server missing if the ceiling excludes its only tool", async () => {
        const { requests: [request] } = await runTurn({ sdkVersion, toolNames: ["deploy_app"], toolCeiling: ["deploy_app"], sandboxMcpTools: { tickets: [{ ...AGENT_TOOLS[0], name: "tickets-lookup" }] },
            mcpServers: { tickets: { type: "http", url: "http://127.0.0.1:9/mcp", tools: ["*"] } } });
        expect(systemOf(request)).toContain("Missing tools: deploy_app. Do not call");
    });

    // SDK 1 takes the tools of a native task only from an agent definition.
    it.runIf(sdkVersion === "v2")("a read-only native task never runs a tool that writes in the image that starts", async () => {
        for (const task of ["swarm-explore", "swarm-task"]) {
            await withSession({ sdkVersion, toolNames: ["ticket_lookup"], nativeSubagents: "sync", nativeTaskTools: { [task]: ["ticket_lookup"] } }, async ({ runTurn: run, image, invoked, requests }) => {
                let started = false, called = false;
                await run({ answer: (body) => {
                    if (toolOf(body, "task")) {
                        if (started) return { content: "OK" };
                        started = true;
                        return { tools: [{ name: "task", args: { agent_type: task, name: "helper", description: "Look it up", prompt: "Look it up", mode: "sync" } }] };
                    }
                    if (called) return { content: "OK" };
                    called = true;
                    Object.assign(image, { revision: "r2", agentTools: [{ ...AGENT_TOOLS[0], executionClass: "write" }] });
                    return { tools: [{ name: "ticket_lookup", args: { fromSandbox: "7" } }] };
                } });
                expect(called, task).toBe(true);
                const refused = JSON.stringify(requests.map(({ messages }) => messages)).includes("this task is read-only");
                expect([invoked.map(({ executionClass }) => executionClass), refused], task).toEqual(task === "swarm-explore" ? [[], true] : [["write"], false]);
            });
        }
    });

    it("a change of the note alone reaches the agent of a warm session", async () => {
        await withSession({ sdkVersion, toolNames: ["deploy_app"], registry: [] }, async ({ runTurn: run, setRegistry }) => {
            expect(systemOf((await run())[0])).toContain("this is not known");
            setRegistry(["deploy_app"]);
            expect(systemOf((await run())[0])).toContain("on the Worker has: deploy_app.");
        });
    });

    it("no note for a tool that is excluded from the session", async () => {
        const { requests: [request] } = await runTurn({ sdkVersion, toolNames: ["deploy_app"], excludedTools: ["custom:deploy_app"] });
        expect(systemOf(request)).not.toContain(NOTE);
    });

    it("a Worker session keeps the tools and texts of the Worker", async () => {
        const { requests: [request], invoked, ranOnWorker } = await runTurn({ sdkVersion, kind: "null", toolNames: ["ticket_lookup", "deploy_app", "only_in_sandbox"],
            calls: [{ name: "ticket_lookup", args: { fromWorker: "7" } }] });
        expect(toolOf(request, "ticket_lookup")).toMatchObject({ description: "Worker text", parameters: schema("fromWorker") });
        expect(toolOf(request, "deploy_app")).toBeDefined();
        expect(toolOf(request, "only_in_sandbox")).toBeUndefined();
        expect([invoked, ranOnWorker]).toEqual([[], ["ticket_lookup"]]);
        expect(systemOf(request)).not.toContain(NOTE);
    });
});

it("the note is absent when nothing is missing", () => {
    expect(formatManagedMissingToolsHint({ tools: [], mcpServers: [] })).toBeNull();
    const absent = name => ({ name, reason: "absent", onWorker: true });
    expect(formatManagedMissingToolsHint({ tools: ["b", "a", "b"].map(absent), mcpServers: [] })).toContain("Missing tools: a, b. ");
});
