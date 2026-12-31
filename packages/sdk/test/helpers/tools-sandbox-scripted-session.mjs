/**
 * One SessionManager with a sandbox provider, on the real Copilot CLI and a
 * scripted model endpoint. For vitest: it imports the SDK's TypeScript sources.
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { ToolsSandboxProviderRegistry } from "../../src/index.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { createFeaturePolicy } from "./feature-policy.mjs";
import { computeFixtureFamiliesDigest, selectFixtureBuiltIns } from "./tools-sandbox-builtin-fixtures.mjs";
import { SupervisedProcessToolsSandboxProvider } from "./supervised-process-tools-sandbox.mjs";

export const EXECUTOR_BUILTINS = Object.freeze(["bash", "list_bash", "read_bash", "stop_bash", "view", "edit", "create", "glob", "grep", "apply_patch", "rg"]);

/**
 * A model endpoint for both OpenAI request formats. `next(body, index)` answers
 * the tool call of a request, { name, args }, or nothing for the text "DONE".
 */
async function modelEndpoint(next, cleanups) {
    const requests = [];
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        requests.push({ url: req.url, body });
        const tool = next?.(body, requests.length) ?? null;
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (type, data) => res.write(`${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
        const id = `r-${requests.length}`;
        if (req.url.endsWith("/responses")) {
            const item = tool
                ? { type: "function_call", id: `fc-${id}`, call_id: `call-${id}`, name: tool.name, arguments: JSON.stringify(tool.args), status: "completed" }
                : { type: "message", id: `m-${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "DONE", annotations: [] }] };
            const response = { id, object: "response", created_at: 1, status: "in_progress", model: body.model, output: [] };
            send("response.created", { type: "response.created", sequence_number: 0, response });
            send("response.output_item.added", { type: "response.output_item.added", sequence_number: 1, output_index: 0, item });
            send("response.output_item.done", { type: "response.output_item.done", sequence_number: 2, output_index: 0, item });
            send("response.completed", { type: "response.completed", sequence_number: 3, response: { ...response, status: "completed", output: [item],
                usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
            res.end();
            return;
        }
        const delta = tool
            ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call-${id}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
            : { role: "assistant", content: "DONE" };
        const chunk = (part, finish) => send("", { id, object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: part, finish_reason: finish }],
            ...(finish ? { usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } } : {}) });
        chunk(delta, null);
        chunk({}, tool ? "tool_calls" : "stop");
        res.end("data: [DONE]\n\n");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
    return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests };
}

/**
 * `next`: see modelEndpoint. `execute(call, workDir)` answers a call in the sandbox; by default its
 * name. `tools`: the built-in tools of the sandbox. `workerDefaults`: more of the worker's
 * settings, such as skills. `cleanups` gets what must run after the test.
 */
export async function createScriptedSandboxSessions({
    cleanups, models, wireApi = "completions", next, tools = EXECUTOR_BUILTINS, workerDefaults = {}, features,
    execute = async (call) => ({ result: `SANDBOX_RAN:${call.name}`, exitCode: 0 }),
}) {
    const home = mkdtempSync(join(tmpdir(), "ps-sandbox-session-"));
    cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
    const workDir = join(home, "work");
    mkdirSync(workDir);
    writeFileSync(join(workDir, "note.txt"), "worker-original\n");
    const endpoint = await modelEndpoint(next, cleanups);
    const base = new SupervisedProcessToolsSandboxProvider({ workspaceDirs: { "src:work": workDir } });
    const calls = [];
    const provider = {
        id: base.id,
        listProfiles: () => base.listProfiles(),
        releaseSession: (req) => base.releaseSession(req), stop: (req) => base.stop(req), release: (req) => base.release(req),
        // What a started sandbox is recorded with: the names of both families.
        getExecutorCapabilities: async (req) => ({
            ...await base.getExecutorCapabilities(req), tools: [...tools],
            ...(req?.toolFamily ? { builtInTools: selectFixtureBuiltIns(tools, req.toolFamily) } : {}),
            builtInToolsDigest: computeFixtureFamiliesDigest(selectFixtureBuiltIns(tools, "standard"), selectFixtureBuiltIns(tools, "codex")),
        }),
        async acquire(req) {
            const handle = await base.acquire(req);
            return { ...handle, sandbox: { ...handle.sandbox, async invoke(call) {
                calls.push({ name: call.name, arguments: call.arguments });
                return { callId: call.callId, ref: call.ref, jobTreeState: "exited", ...await execute(call, workDir) };
            } } };
        },
    };
    const providers = new ToolsSandboxProviderRegistry();
    providers.register(provider);
    const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
    const policy = await createFeaturePolicy(features);
    const stateDir = join(home, "session-state");
    const manager = new SessionManager(undefined, null, {
        modelProviders: new ModelProviderRegistry({ providers: [{ id: "fixture", type: "openai", baseUrl: endpoint.baseUrl, apiKey: "synthetic", wireApi, models }] }),
        turnTimeoutMs: 30_000,
        ...workerDefaults,
    }, stateDir);
    cleanups.push(async () => { await manager.shutdown(); await policy.cache.stop(); });
    manager.setFeatureFlagCache(policy.cache);
    manager.setFactStore({ readFacts: async () => [], storeFact: async () => {}, deleteFact: async () => {}, listFacts: async () => [], close: async () => {} });
    const families = [];
    manager.setToolsSandboxRuntime({
        providers, authority,
        journal,
        writerLeases,
        describeWorkspace: async (sessionId) => ({
            workspaceRef: `wsref:sb-${sessionId}`, revision: "wrev-1",
            folders: [{ name: "work", sourceRef: "src:work", checkoutRef: `chk:${sessionId}`, readOnly: false, required: true }],
            workingDirectory: { folder: "work", relativePath: "" },
        }),
        resolveSessionOpenCapabilities: async (_sessionId, _binding, openOpts) => {
            families.push(openOpts?.toolFamily);
            return { capabilities: {
                tools: [...tools], builtInTools: selectFixtureBuiltIns(tools, openOpts?.toolFamily), mcpServers: [], supportsScripts: false,
            } };
        },
    });
    const created = [];
    const create = manager._createCopilotSession.bind(manager);
    manager._createCopilotSession = async (client, config) => {
        created.push(config.sessionId);
        return create(client, config);
    };
    /** `sessionId`: open a session of an earlier call again. `options`: more options of getOrCreate. */
    const open = async ({ sandbox, model, sdkVersion, config = {}, sessionId: existing, turnIndex = 0, options = {} }) => {
        const sessionId = existing ?? randomUUID();
        const sandboxId = `sb-${sessionId}`;
        if (sandbox && !existing) {
            authority.registerDedicatedSandbox({
                sandboxId, ownerId: "entra:ana", providerId: provider.id, profileId: "proc-runtime24", profileRevision: "r1",
                workspaceRef: `wsref:${sandboxId}`, workspaceRevision: "wrev-1",
            });
        }
        if (!existing) authority.bindSession(sandbox
            ? { sessionId, lifetimeId: `life-${sessionId}`, kind: "dedicated", sandboxId }
            : { sessionId, lifetimeId: `life-${sessionId}`, kind: "null", sandboxId: null });
        const opts = { model: `fixture:${model}`, workingDirectory: workDir, copilotSdkVersion: sdkVersion, ignoreCopilotSdkEnvOverride: true, ...config };
        manager.setConfig(sessionId, opts);
        const session = await manager.getOrCreate(sessionId, opts, { turnIndex, ...options });
        await session.copilotSession.rpc.tools.initializeAndValidate();
        const metadata = await session.copilotSession.rpc.tools.getCurrentMetadata();
        return { sessionId, session, toolNames: metadata.tools.map((tool) => tool.name) };
    };
    return { open, authority, calls, journal, created, families, endpoint, workDir, stateDir, manager };
}
