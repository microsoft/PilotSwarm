// Set PS_TEST_DATABASE_URL to disposable local PostgreSQL. Pass SDK outputs A, B and a pre-upgrade baseline.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import pg from "pg";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { copilotSessionOptionsForTest } from "../helpers/copilot-sdk-test-options.mjs";

const paths = process.argv.slice(2).map(dir => resolve(dir));
assert.equal(paths.length, 3);
assert.equal(new Set(paths).size, 3);
const root = await mkdtemp(join(tmpdir(), "workflow-upgrade-"));
const provider = await createNativeCopilotProvider(() => { throw new Error("Unexpected inference"); });
const builds = [];
const owner = { provider: "test", subject: "operator" };
let binding;
try {
    for (const [index, path] of paths.entries()) {
        const load = name => import(pathToFileURL(join(path, `${name}.js`)).href);
        const { PilotSwarmWorker } = await load("worker");
        const policy = await load("workflow/tool-policy");
        const { createWorkflowToolExecutor } = await load("workflow/tool-executor");
        const { createCopilotClient } = await load("copilot-client");
        const { WORKFLOW_CONTROLLER_VERSION } = await load("workflow/controller-version");
        assert.equal(WORKFLOW_CONTROLLER_VERSION, index === 2 ? "1.3.0" : "1.4.0");
        const home = join(root, String(index));
        const worker = new PilotSwarmWorker({ sessionStateDir: join(home, "sessions"), disableManagementAgents: true });
        const client = createCopilotClient({ env: { ...process.env, COPILOT_HOME: home }, logLevel: "error" });
        const updated = index !== 0;
        const tools = ["lookup_order", "store_note", ...(updated ? ["new_tool"] : [])].map(name => ({
            name, description: "Lookup fixture", skipPermission: true,
            parameters: { type: "object", properties: {
                value: { type: updated && name === "store_note" ? "number" : "string", description: updated ? "New words" : "Old words" },
                ...(updated && name === "lookup_order" ? { note: { type: "string" } } : {}),
            } },
            handler: async () => `served by ${index}`,
        }));
        worker.registerTools(tools);
        const catalog = {
            getSession: async id => ({ sessionId: id, parentSessionId: id === "job" ? "parent" : null, owner, state: "idle",
                sessionKind: id === "job" ? "workflow" : "agent" }),
            getSessionCreationConfig: async () => ({ workflowToolBinding: binding }),
            listAgentPackages: async () => [], getAgentPackage: async () => null,
        };
        worker._catalog = catalog;
        const manager = worker.sessionManager;
        manager.setSessionCatalog(catalog);
        const names = tools.map(tool => tool.name);
        manager.workerDefaults.agentPromptLookup = { reader: { toolNames: names, prompt: updated ? "After" : "Before" } };
        const session = await client.createSession(copilotSessionOptionsForTest({ model: "gpt-test",
            provider: { type: "openai", baseUrl: provider.baseUrl, apiKey: "fixture" }, tools }));
        builds.push({ client, session, manager, worker, policy, createWorkflowToolExecutor, load, names });
        await session.rpc.tools.initializeAndValidate();
        if (!binding) {
            const metadata = await session.rpc.tools.getCurrentMetadata();
            const config = { boundAgentName: "reader", boundAgentSource: "deployment", toolNames: names };
            const source = worker._getCapabilitySources().find(item => item.id === "static:registered-tools");
            binding = { policy: policy.WORKFLOW_TOOL_POLICY, config, owner, parentSessionId: "parent",
                capabilities: { revision: 0, selections: [] }, excludedTools: [],
                boundAgentFingerprint: manager.workflowAgentFingerprint(config, owner),
                packagePins: {}, sourceRevisions: { [source.id]: source.revision },
                toolSources: Object.fromEntries(names.map(name => [name, source.id])),
                tools: policy.captureWorkflowTools(metadata.tools).filter(tool => names.includes(tool.name)) };
            assert.equal(binding.tools.length, 2);
        }
    }
    const [a, b, legacy] = builds;
    const revision = build => build.worker._getCapabilitySources().find(source => source.id === "static:registered-tools").revision;
    assert.notEqual(revision(a), revision(b));
    const call = async (build, name, grant = binding, spawned = false) => {
        const executor = await build.createWorkflowToolExecutor({
            session: build.session, grants: grant.tools, invocationPrefix: "upgrade", dispose: async () => {},
            authorize: tool => build.manager.authorizeWorkflowTools("job", grant, tool, true, spawned),
        });
        try { return await executor.call(name, { value: "west" }); }
        finally { await executor.close(); }
    };
    assert.match(await call(a, "lookup_order"), /served by 0/);
    assert.match(await call(b, "lookup_order"), /served by 1/);
    assert.match(await call(a, "lookup_order"), /served by 0/);
    await assert.rejects(call(b, "new_tool"), /not uniquely admitted/);
    await assert.rejects(call(b, "store_note"), error => error.code === "WORKFLOW_TOOL_CHANGED" && error.changes[0].kind === "incompatible");
    await assert.rejects(call(legacy, "lookup_order"), error => !error.code && /deployment agent tool names changed/.test(error.message));
    const old = { ...binding, tools: binding.tools.map(({ name, schemaHash }) => ({ name, schemaHash })) };
    binding = old;
    b.manager.workflowBindingRecords.clear();
    await assert.rejects(call(b, "lookup_order"), error => error.code === "WORKFLOW_TOOL_CHANGED" && error.changes[0].kind === "unknown");
    assert.equal(provider.requests.length, 0);
    console.log("Two worker builds: A/B/A compatible calls served; addition refused; incompatible paused at authority; old worker and legacy grant distinguished.");
    // The approval is a durable boundary. Stop A there and let B resume the same controller and persisted grant.
    async function handoff(a, b) {
        const url = process.env.PS_TEST_DATABASE_URL;
        assert.ok(url && ["127.0.0.1", "localhost"].includes(new URL(url).hostname), "Set PS_TEST_DATABASE_URL to a disposable local PostgreSQL database");
        const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");
        const id = randomUUID().replaceAll("-", "");
        const cms = `ps_test_upgrade_${id}`, history = `ps_test_history_${id}`, facts = `ps_test_facts_${id}`;
        const sql = new pg.Client({ connectionString: url });
        await sql.connect();
        const parent = randomUUID(), workflowId = randomUUID();
        const approvals = Promise.withResolvers(), changed = Promise.withResolvers();
        const notices = [], served = [];
        const providerUrl = provider.baseUrl;
        const capture = async build => {
            const config = { model: "gpt-test", boundAgentName: "reader", boundAgentSource: "deployment", toolNames: build.names };
            const source = build.worker._getCapabilitySources().find(item => item.id === "static:registered-tools");
            const metadata = await build.session.rpc.tools.getCurrentMetadata();
            return { ...binding, config, parentSessionId: parent,
                boundAgentFingerprint: build.manager.workflowAgentFingerprint(config, owner),
                tools: build.policy.captureWorkflowTools(metadata.tools).filter(tool => build.names.includes(tool.name)),
                toolSources: Object.fromEntries(build.names.map(name => [name, source.id])),
                sourceRevisions: { [source.id]: source.revision }, agentStepTools: "selections" };
        };
        const serve = async (build, work) => {
            const { PgSessionCatalog } = await build.load("cms");
            const { PgFactStore } = await build.load("facts-store");
            const { WORKFLOW_REQUEST_CAPABILITY } = await build.load("activity-routing");
            const { registerWorkflow, sessionQueueTransport } = await build.load("workflow/runtime");
            const catalog = await PgSessionCatalog.create(url, cms);
            const factStore = await PgFactStore.create(url, facts);
            const provider = await PostgresProvider.connectWithSchema(url, history);
            const client = new Client(provider);
            const runtime = new Runtime(provider, { dispatcherPollIntervalMs: 10, logLevel: "error",
                workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] } });
            try {
                await catalog.initialize();
                await factStore.initialize();
                build.manager.setFactStore(factStore);
                const store = catalog.workflowStore();
                build.manager.setSessionCatalog(catalog);
                build.worker._catalog = catalog;
                const options = config => copilotSessionOptionsForTest({ ...config, model: "gpt-test",
                    provider: { type: "openai", baseUrl: providerUrl, apiKey: "fixture" } });
                build.manager.ensureClient = async () => ({
                    createSession: config => build.client.createSession(options(config)),
                    resumeSession: (key, config) => build.client.resumeSession(key, options(config)),
                    deleteSession: key => build.client.deleteSession(key),
                });
                registerWorkflow(runtime, { catalog, store, enabled: () => true, wakeBackstopMs: 1000,
                    resolveToolBinding: async key => {
                        const config = await catalog.getSessionCreationConfig(key);
                        return build.policy.readWorkflowToolBinding(config.workflowReadmissionBinding ?? config.workflowToolBinding);
                    },
                    openToolExecutor: async (...params) => {
                        const executor = await build.manager.openWorkflowToolExecutor(...params);
                        return { close: executor.close, call: async (...args) => {
                            const result = await executor.call(...args);
                            served.push([args[0], result]);
                            return result;
                        } };
                    },
                    authorizeParentNotification: async (child, recipient) => child === workflowId && recipient === parent,
                    notifyParent: async (_id, text, sender, key) => {
                        if (key.startsWith("workflow-approval:")) approvals.resolve(key.slice("workflow-approval:".length));
                        if (key.startsWith("workflow-tools:")) {
                            notices.push({ text, sender, key });
                            changed.resolve(JSON.parse(text.split("\n").at(-1)));
                        }
                    },
                    deleteSession: key => catalog.softDeleteSession(key), sessionQueue: sessionQueueTransport(client),
                });
                await runtime.start();
                await work({ catalog, store, duroxideClient: client, captureReadmission: () => capture(build) });
            } finally {
                await runtime.shutdown(100);
                await catalog.close();
                await factStore.close();
            }
        };
        let runId, controllerInstanceId;
        const noticeBeforeEnd = async (host, notice) => {
            const received = await Promise.race([notice.promise,
                host.duroxideClient.waitForOrchestration(controllerInstanceId, 60_000).then(() => null)]);
            if (received !== null) return received;
            const rows = await host.store.listNodeExecutions(runId);
            assert.fail(JSON.stringify(rows.map(({ nodeId, outcome, error }) => ({ nodeId, outcome, error }))));
        };
        try {
            await serve(a, async host => {
                await host.catalog.createSession(parent, { owner });
                const { createWorkflow } = await a.load("workflow/service");
                const yaml = JSON.stringify({
                    apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "upgrade", version: "1.0.0" }, initial: "prefix",
                    states: {
                        prefix: { type: "script", source: `await callTool("lookup_order", { value: "west" }); await setResult("ok", {});`,
                            transition: { next: { ok: "gate", failure: "failed" } } },
                        gate: { type: "approval", question: "Continue on the next worker?", timeoutSeconds: 120,
                            transition: { next: { approved: "send", rejected: "failed", timed_out: "failed", failure: "failed" } } },
                        send: { type: "script", maxVisits: 1, source: `
                            await callTool("lookup_order", { value: "west" });
                            await callTool("store_note", { value: 42 });
                            await setResult("ok", { cursor: context.kv.cursor });`,
                        transition: { next: { ok: "done", failure: "failed", exhausted: "failed" } } },
                        done: { type: "terminal", outcome: "succeeded", output: "${input}" },
                        failed: { type: "terminal", outcome: "failed" },
                    },
                });
                // Seed the released controller version before dispatch, as in workflow-controller-versions.test.js.
                const admitting = { ...host, duroxideClient: { startOrchestrationVersioned: async (instance, name, input) => {
                    await sql.query(`UPDATE "${cms}".workflow_runs SET controller_version='1.3.0' WHERE run_id=$1`, [input.runId]);
                    await host.duroxideClient.startOrchestrationVersioned(instance, name, input, "1.3.0");
                } } };
                const { receipt } = await createWorkflow(admitting, { workflowSessionId: workflowId, parentSessionId: parent, owner,
                    binding: await capture(a), yaml, actor: { kind: "agent", sessionId: parent }, publish: true, operationId: "start",
                    start: { inputs: {}, vars: { cursor: 42 } } });
                ({ runId, controllerInstanceId } = receipt.run);
                await noticeBeforeEnd(host, approvals);
                assert.equal((await host.duroxideClient.getInstanceInfo(controllerInstanceId)).orchestrationVersion, "1.3.0");
                assert.deepEqual(served, [["lookup_order", "served by 0"]]);
                console.log("Build A: controller 1.3.0 committed prefix; approval pending. Stopping A.");
            });
            await serve(b, async host => {
                const { updateWorkflowFromTool } = await b.load("workflow/tools");
                const update = async fields => {
                    const result = JSON.parse(await updateWorkflowFromTool({ workflow_id: workflowId, run_id: runId,
                        operation_id: randomUUID(), ...fields }, { host, callerSessionId: parent }));
                    assert.equal(result.ok, true, JSON.stringify(result.error));
                    return result;
                };
                const approval_id = await approvals.promise;
                const approval = (await host.store.approvals.readMany([approval_id])).get(approval_id);
                await update({ operation: "approval_respond", approval_id, context_sha256: approval.contextSha256, decision: "approved" });
                const notice = await noticeBeforeEnd(host, changed);
                const paused = await host.store.readRun(runId);
                assert.equal(paused.status, "paused");
                assert.equal((await host.duroxideClient.getInstanceInfo(controllerInstanceId)).orchestrationVersion, "1.3.0");
                assert.equal(paused.toolPause.reason, "tool_changed");
                assert.equal(paused.toolPause.pauseId, notice.pauseId);
                assert.equal(notices[0].key, `workflow-tools:${notice.pauseId}`);
                assert.deepEqual(notice.changes[0].steps, ["send"]);
                assert.equal(notice.changes[0].tool, "store_note");
                assert.equal(notice.changes[0].kind, "incompatible");
                assert.equal((await host.store.readNodeExecution(notice.pauseId)).winner, "tool_changed");
                assert.equal(served.length, 2);
                console.log("Build B: compatible lookup served. Changed store_note paused before dispatch; tools_changed received.");
                await update({ operation: "readmit", pause_id: notice.pauseId, reason: "Accept the numeric input" });
                assert.equal((await host.duroxideClient.waitForOrchestration(controllerInstanceId, 60_000)).status, "Completed");
                assert.equal((await host.duroxideClient.getInstanceInfo(controllerInstanceId)).orchestrationVersion, "1.4.0");
                const ended = await host.store.readRun(runId);
                assert.equal(ended.terminalOutcome, "succeeded");
                assert.deepEqual(ended.terminalOutput, { cursor: 42 });
                assert.deepEqual(ended.toolAudit.filter(item => item.kind === "readmit").map(item => item.pauseId), [notice.pauseId]);
                assert.equal(notices.length, 1);
                assert.deepEqual(served, [["lookup_order", "served by 0"], ["lookup_order", "served by 1"],
                    ["lookup_order", "served by 1"], ["store_note", "served by 1"]]);
                console.log("Build B: one notice and audit, handoff to 1.4.0, prefix once, interrupted lookup twice, store_note once, cursor 42, succeeded.");
            });
        } finally {
            await sql.query(`DROP SCHEMA IF EXISTS "${cms}" CASCADE`);
            await sql.query(`DROP SCHEMA IF EXISTS "${history}" CASCADE`);
            await sql.query(`DROP SCHEMA IF EXISTS "${facts}" CASCADE`);
            await sql.end();
        }
    }
    await handoff(a, b);
    assert.equal(provider.requests.length, 0);
} finally {
    for (const build of builds) {
        await build.session.disconnect();
        await build.client.stop();
        await build.manager.shutdown();
    }
    await provider.close();
    await rm(root, { recursive: true, force: true });
}
