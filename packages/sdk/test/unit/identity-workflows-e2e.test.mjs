/**
 * Acceptance (owner): a Run-as-me session starts a small Workflow, the Workflow's agent step calls
 * a tool that declares `identityCredential: "user"`, and the call uses the owner's delegate — never the cluster identity.
 *
 * The test drives the real SessionManager and ManagedSession turn path. Only the Copilot CLI session is a fake: its
 * "model" calls the tool it is told to call through the handlers the turn registered.
 *
 * Run: node --test test/unit/identity-workflows-e2e.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../dist/session-manager.js";
import * as identitySessions from "../../dist/identity-sessions.js";
import * as userFetch from "../../dist/identity-user-fetch.js";
import * as toolPolicy from "../../dist/identity-tool-policy.js";
import { configureUserSessionSettings, parseUserSessionSettings, resetUserSessionSettingsForTests } from "../../dist/user-session-settings.js";
import { FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, fixtureKeyProviderEnv, BEARER_CREDENTIAL } from "../support/identity-token-fixture.mjs";
import { declareRunAsMeToolAccess, useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.workflow-user-canary.sig";
const USER_TOOL = "example_rest";
const ALICE = { provider: "test", subject: "alice" };
const ALICE_USER = { id: "example-alice", providerDisplayName: "Alice Owner" };
const ROOT = "ida-root";
const WORKFLOW = "ida-wf";
const AGENT_STEP = "ida-wf-agent";
const ROWS = {
    [ROOT]: { parent: null },
    [WORKFLOW]: { parent: ROOT },
    [AGENT_STEP]: { parent: WORKFLOW },
};
const identityOf = (id) => (ROWS[id]
    ? { mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: ROOT, identity: "user", binding: "owner-token-broker" }
    : { mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" });
const rowOf = (id) => (ROWS[id] ? { sessionId: id, owner: ALICE, state: "running", status: "running", isSystem: false,
    ...(ROWS[id].parent ? { parentSessionId: ROWS[id].parent } : {}) } : null);

/** The deployment lets Run-as-me sessions run Workflows, with script and agent steps, in isolated trees. */
function withUserWorkflows(t, env = {}) {
    configureUserSessionSettings(parseUserSessionSettings({
        PILOTSWARM_USER_SESSION_INTERACTION: "isolated", PILOTSWARM_USER_SESSION_WORKFLOWS: "true", ...env }));
    t.after(resetUserSessionSettingsForTests);
}

function withEnv(t, values) {
    const before = {};
    for (const [k, v] of Object.entries(values)) { before[k] = process.env[k]; process.env[k] = v; }
    t.after(() => { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

/** The application's user-credential tool: ctx.userFetch when the identity context is active, its own cluster credential otherwise. */
function stubUserTool(calls) {
    return {
        name: USER_TOOL,
        description: "Call the Example API.",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        identityCredential: "user",
        handler: async (args) => {
            const ctx = globalThis[Symbol.for("pilotswarm.identityToolContext")]?.getStore?.();
            const url = `https://${FIXTURE_RESOURCE_HOST}/${args.path}`;
            let res;
            if (ctx) {
                res = await ctx.userFetch({ audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/v1/{path}", target: "profile", readOnly: true } },
                    url, { method: "GET", headers: { Accept: "application/json" } });
            } else { calls.mi.push(url); res = new Response(JSON.stringify({ authenticatedUser: { id: "cluster-mi" } }), { status: 200 }); }
            return { url, status: res.status, ok: res.ok, body: await res.json() };
        },
    };
}

/** The worker's trusted delegation (createIdentityUserDelegation) over a test broker and a fake service. */
function ownerDelegation(calls) {
    const broker = {
        async getToken(req) { calls.broker.push(req); return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "lease-1" } }; },
        async assertCurrent() {},
    };
    const fetchImpl = async (url, init) => {
        calls.fetch.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ authenticatedUser: ALICE_USER, authorizedUser: ALICE_USER }),
            { status: 200, headers: { "content-type": "application/json" } });
    };
    const catalog = { identityTokenStore: () => ({}), recordEvents: async () => {}, getSessionIdentity: async (id) => identityOf(id) };
    const delegation = userFetch.createIdentityUserDelegation({ catalog, env: { ...fixtureKeyProviderEnv(), [FLAG]: "1" }, toolAudit: "off",
        broker, fetch: fetchImpl, log: () => {} });
    assert.ok(delegation, "the worker delegation is built");
    return delegation;
}

/**
 * A fake Copilot CLI session. Each send() plays one model run: it calls `plan.tool` with `plan.args` through the
 * handlers the turn registered, records the result, then ends the run with session.idle.
 */
function fakeCopilotSession(sessionId, plans, results, config = {}) {
    const listeners = [];
    let registered = new Map();
    const emit = (event) => {
        for (const l of [...listeners]) if (!l.type || l.type === event.type) l.fn(event);
    };
    return {
        sessionId,
        registerTools(tools) { registered = new Map(tools.map(tool => [tool.name, tool])); },
        on(typeOrFn, fn) {
            const entry = typeof typeOrFn === "function" ? { fn: typeOrFn } : { type: typeOrFn, fn };
            listeners.push(entry);
            return () => { const i = listeners.indexOf(entry); if (i >= 0) listeners.splice(i, 1); };
        },
        async send() {
            const plan = plans.get(sessionId);
            setImmediate(async () => {
                if (plan) {
                    const tool = registered.get(plan.tool);
                    results.push({ sessionId, tool: plan.tool, offered: Boolean(tool),
                        result: tool ? await tool.handler(plan.args, { sessionId: `cli-${sessionId}`, toolCallId: `call-${plan.tool}` }) : undefined });
                }
                emit({ type: "assistant.message", data: { content: "done", messageId: "m1" } });
                emit({ type: "session.idle", data: {} });
            });
            return "msg-1";
        },
        abort: async () => {},
        disconnect: async () => {},
        getMessages: async () => [],
        rpc: {
            tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) },
            tools: { initializeAndValidate: async () => ({}), getCurrentMetadata: async () => ({ tools: (config.tools ?? [])
                .filter(tool => !config.availableTools || config.availableTools.includes(tool.name))
                .map(tool => ({ name: tool.name, description: tool.description ?? "", parameters: tool.parameters ?? {} })) }) },
        },
    };
}

function managerFixture(t, calls, catalogOverrides = {}) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-wf-e2e-"));
    const configs = new Map();
    const plans = new Map();
    const results = [];
    const manager = new SessionManager(undefined, null, {}, home);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    const open = (config) => {
        configs.set(config.sessionId, config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return fakeCopilotSession(config.sessionId, plans, results, config);
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
    // A Workflow store is present: this worker runs Workflows. No Workflow is ever stored for another tree.
    const workflowStore = () => ({
        readAgentToolLimit: async () => [USER_TOOL],
        readNodeExecution: async () => null,
    });
    manager.setSessionCatalog({ cmsSchema: "cms_idwfe2e", getSessionIdentity: async (id) => identityOf(id), getSession: async (id) => rowOf(id),
        getSessionCreationConfig: async () => null, workflowStore, ...catalogOverrides });
    const userTool = stubUserTool(calls);
    userFetch.attachIdentityToolDelegates([userTool], ownerDelegation(calls));
    manager.setToolRegistry(new Map([[USER_TOOL, userTool]]), { staticNames: new Set([USER_TOOL]) });
    // The deployment's explicit Run-as-me access (an omission admits the default identity only).
    declareRunAsMeToolAccess({ tools: [USER_TOOL] });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs, plans, results };
}

const text = (r) => (typeof r === "string" ? r : JSON.stringify(r));

test("E2E-WF-01 a Run-as-me session starts a Workflow; its agent step's user-credential tool acts as the owner, never the cluster identity", async (t) => {
    withEnv(t, { [FLAG]: "1", ...fixtureKeyProviderEnv() });
    withUserWorkflows(t);
    const calls = { mi: [], broker: [], fetch: [] };
    const { manager, configs, plans, results } = managerFixture(t, calls);

    // 1. The Run-as-me root is offered a Workflow tool, and the turn's guard lets it run (no "cannot run as you yet").
    const root = await manager.getOrCreate(ROOT, { toolNames: [] }, { turnIndex: 0 });
    const offered = configs.get(ROOT).availableTools ?? [];
    const workflowTool = ["spawn_workflow", "enable_workflows", "workflow_definition", "read_workflow"].find(name => offered.includes(name));
    assert.ok(workflowTool, `the Run-as-me root is offered a Workflow tool (offered: ${offered.join(", ")})`);
    plans.set(ROOT, { tool: workflowTool, args: {} });
    await root.runTurn("Start a small Workflow.");
    const started = results.find(r => r.sessionId === ROOT);
    assert.ok(started?.offered, `${workflowTool} has a handler in the turn`);
    assert.doesNotMatch(text(started.result), /cannot run as you yet|IDENTITY_TOOL_NOT_SUPPORTED/, `${workflowTool} is not refused`);

    // 2. The Workflow runtime opens the agent step (the createChild path) inside the Run-as-me tree.
    const step = await manager.getOrCreate(AGENT_STEP, {
        toolNames: [USER_TOOL], workflowAgentChild: true, workflowToolLimit: [USER_TOOL],
    }, { turnIndex: 0, workflowAgentTools: { workflowSessionId: WORKFLOW, nodeExecutionId: "workflow-node-1" } });
    const stepOffered = configs.get(AGENT_STEP).availableTools ?? [];
    assert.ok(stepOffered.includes(USER_TOOL), "the agent step is offered the user-credential tool");
    assert.ok(stepOffered.includes("complete_workflow_node"), "the agent step can finish its node");
    for (const name of stepOffered) {
        assert.equal(toolPolicy.isIdentityDeniedTool(name), false, `${name} is not a denied tool`);
    }
    assert.ok(!stepOffered.includes("bash") && !stepOffered.includes("write_artifact"), "no cluster-credential tool");

    // 3. The agent step's model calls the user-credential tool: the owner's delegate sends the owner's token; the cluster identity is never used.
    plans.set(AGENT_STEP, { tool: USER_TOOL, args: { path: "v1/profile/me" } });
    await step.runTurn("Read the connection data.");
    const call = results.find(r => r.sessionId === AGENT_STEP);
    assert.ok(call?.offered, "the user-credential tool has a handler in the agent step's turn");
    assert.equal(call.result?.body?.authenticatedUser?.id, ALICE_USER.id, `acts as the owner: ${text(call.result)}`);
    assert.deepEqual(calls.mi, [], "the cluster identity was never used");
    assert.equal(calls.broker.length, 1, "one owner token request");
    assert.equal(calls.fetch.length, 1);
    assert.equal(calls.fetch[0].authorization, `Bearer ${CANARY}`);
    assert.ok(!text(call.result).includes(CANARY), "the token never reaches the tool result");
});

const OTHER_ROOT = "idb-root";
const stepOptions = (workflowSessionId = WORKFLOW) => ({ turnIndex: 0, workflowAgentTools: { workflowSessionId, nodeExecutionId: "workflow-node-1" } });
const stepConfig = { toolNames: [USER_TOOL], workflowAgentChild: true, workflowToolLimit: [USER_TOOL] };

test("E2E-WF-02 an agent step whose identity lookup fails or is unknown never runs (fail closed, never regular)", async (t) => {
    withEnv(t, { [FLAG]: "1", ...fixtureKeyProviderEnv() });
    withUserWorkflows(t);
    const cases = [
        ["the Workflow's lookup throws", async (id) => { if (id === WORKFLOW) throw new Error("db down"); return identityOf(id); }],
        ["the step's lookup throws", async (id) => { if (id === AGENT_STEP) throw new Error("db down"); return identityOf(id); }],
        ["the Workflow has no row", async (id) => (id === WORKFLOW ? null : identityOf(id))],
        ["the step has no row", async (id) => (id === AGENT_STEP ? null : identityOf(id))],
        ["an unknown mode", async (id) => (id === WORKFLOW ? { mode: "weird" } : identityOf(id))],
        ["a managed step under a Run-as-me Workflow", async (id) => (id === AGENT_STEP ? { mode: "default", rootSessionId: id } : identityOf(id))],
    ];
    for (const [label, lookup] of cases) {
        const calls = { mi: [], broker: [], fetch: [] };
        const { manager, configs } = managerFixture(t, calls, { getSessionIdentity: lookup });
        await assert.rejects(manager.getOrCreate(AGENT_STEP, stepConfig, stepOptions()),
            (error) => /^IDENTITY_/.test(error?.code ?? "") && !/db down/.test(error.message), label);
        assert.equal(configs.has(AGENT_STEP), false, `${label}: no Copilot session was opened`);
        assert.deepEqual(calls.mi, [], `${label}: the cluster identity was never used`);
    }
});

test("E2E-WF-03 a Run-as-me tree's script tool session is still refused (scripts run only in the sandbox, never as an agent)", async (t) => {
    withEnv(t, { [FLAG]: "1", ...fixtureKeyProviderEnv() });
    withUserWorkflows(t);
    const { manager, configs } = managerFixture(t, { mi: [], broker: [], fetch: [] });
    await assert.rejects(manager.getOrCreate(AGENT_STEP, { toolNames: [USER_TOOL] },
        { turnIndex: 0, workflowTools: { workflowSessionId: WORKFLOW, nodeExecutionId: "workflow-node-2", tools: [USER_TOOL] } }),
    (error) => /a Workflow script cannot open a tool session in a Run-as-me session\. Scripts run only in the sandbox/.test(error?.message ?? ""));
    assert.equal(configs.has(AGENT_STEP), false);
});

test("E2E-WF-04 a regular session's Workflow tools and guard are unchanged", async (t) => {
    withEnv(t, { [FLAG]: "1", ...fixtureKeyProviderEnv() });
    const { manager, configs } = managerFixture(t, { mi: [], broker: [], fetch: [] });
    await manager.getOrCreate("regular-root", { toolNames: [] }, { turnIndex: 0 });
    const config = configs.get("regular-root");
    const offered = config.availableTools ?? null;
    // A regular session is not cut to an allowlist, so the identity Workflow flag never reaches it.
    assert.ok(offered === null || offered.includes("spawn_workflow") || offered.includes("enable_workflows"),
        `a regular session keeps its Workflow tools (offered: ${offered?.join(", ")})`);
    assert.doesNotMatch(JSON.stringify(config.systemMessage ?? ""), /Run-as-me/);
    const session = manager.sessions.get("regular-root");
    assert.equal(session.identityRestricted, false);
});

test("E2E-WF-05 the Workflow bridge reaches only the caller's own tree, and fails closed", async () => {
    const tree = (root) => ({ mode: "user", provider: "test", subject: "alice", rootSessionId: root, identity: "user", binding: "owner-token-broker" });
    const ids = { a: tree(ROOT), "a-wf": tree(ROOT), b: tree(OTHER_ROOT), "b-wf": tree(OTHER_ROOT), m: { mode: "default", rootSessionId: "m", identity: "default", binding: "ambient" } };
    const catalog = { getSessionIdentity: async (id) => { if (id === "boom") throw new Error("db down"); return ids[id] ?? null; } };
    const isolated = parseUserSessionSettings({ PILOTSWARM_USER_SESSION_INTERACTION: "isolated" });
    const open = parseUserSessionSettings({});
    // The registered rule reads the process setting (the per-call settings override went with the transitional rule).
    const check = async (caller, target, cat = catalog, settings = isolated) => {
        configureUserSessionSettings(settings);
        try { return await identitySessions.checkSessionInteraction(cat, caller, target, { action: "Workflow access", workflow: true }); }
        finally { resetUserSessionSettingsForTests(); }
    };
    await check("a", "a-wf");
    await check("a", "a");
    await check("m", "missing"); // a regular caller keeps its own not-found path
    const denied = (error) => error?.code === identitySessions.IDENTITY_SESSION_DENIED && /Nothing was read or changed/.test(error.message);
    for (const [caller, target, cat] of [["a", "b-wf"], ["a", "m"], ["m", "b-wf"], ["a", "missing"], ["a", "boom"], ["a", null],
        ["boom", "a-wf"], ["missing", "a-wf"], ["a", "a-wf", {}]]) {
        await assert.rejects(check(caller, target, cat), denied, `${caller} -> ${target}`);
    }
    // open: across trees of the same owner is allowed; a managed caller never drives a Run-as-me tree (F3); an unknown
    // caller or target still fails closed.
    await check("a", "b-wf", catalog, open);
    await assert.rejects(check("m", "b-wf", catalog, open), denied, "open m -> b-wf");
    for (const [caller, target] of [["a", "missing"], ["a", "boom"], ["boom", "a-wf"]]) {
        await assert.rejects(check(caller, target, catalog, open), denied, `open ${caller} -> ${target}`);
    }
});

test("E2E-WF-06 the Run-as-me prompt says Workflows are available, with their limits; without them it says they are not", () => {
    const base = "# Agent\n\n## Workflows\n\nWorkflows are off in this session.\n\n## Other\n\nkept";
    const on = identitySessions.identitySessionBasePrompt(base, null, { workflows: true });
    assert.match(on, /## Workflows\n\nWorkflows are off/, "the Workflows section is kept");
    assert.match(on, /Workflows are available in this Run-as-me session/);
    assert.match(on, /IDENTITY_SCRIPT_SANDBOX_UNAVAILABLE/);
    assert.match(on, /IDENTITY_USER_AUTH_UNAVAILABLE/);
    assert.doesNotMatch(on, /scriptTools/, "a script needs no tool declaration");
    assert.match(on, /Scripts can call tools that act as the user/);
    assert.match(on, /same Allow prompt/, "script tool calls use the session's one approval");
    assert.doesNotMatch(on, /IDENTITY_GRANT_REQUIRED|granted it/, "no per-step or per-tool grant");
    assert.doesNotMatch(on, /Workflows? (are|is) not available/);
    const off = identitySessions.identitySessionBasePrompt(base, null, {});
    assert.doesNotMatch(off, /## Workflows\n/);
    assert.match(off, /Workflows and facts are not available|Canvas, Workflows and facts are not available/);
});

test("E2E-WF-07 an inline agent step with a captured per-step tool binding gets the delegated user-credential tool, run as the owner", async (t) => {
    withEnv(t, { [FLAG]: "1", ...fixtureKeyProviderEnv() });
    withUserWorkflows(t);
    const calls = { mi: [], broker: [], fetch: [] };
    const creations = new Map();
    const { manager, configs, plans, results } = managerFixture(t, calls, {
        // Stored as JSON, as the catalog stores it.
        getSessionCreationConfig: async (id) => JSON.parse(JSON.stringify(creations.get(id) ?? null)),
        getSession: async (id) => (id === WORKFLOW ? { ...rowOf(id), sessionKind: "workflow" } : rowOf(id)),
        workflowStore: () => ({
            readAgentToolLimit: async () => [USER_TOOL],
            readAgentInvocation: async () => ({ childSessionId: AGENT_STEP, workflowSessionId: WORKFLOW }),
            readNodeExecution: async () => ({ nodeId: "query_recent", state: "pending" }),
        }),
    });

    // The Run-as-me root starts a Workflow: its tool binding is captured the production way, then pinned per agent state.
    await manager.getOrCreate(ROOT, { toolNames: [] }, { turnIndex: 0 });
    const { agentStepStateId, ...binding } = await manager.captureWorkflowToolBinding(ROOT);
    assert.ok(binding.tools.some(tool => tool.name === USER_TOOL), "the captured binding delegates the user-credential tool");
    creations.set(WORKFLOW, { workflowToolBinding: { ...binding, agentStepBindings: { query_recent: {
        capabilities: binding.capabilities, tools: binding.tools, sourceRevisions: binding.sourceRevisions,
        toolSources: binding.toolSources, packagePins: binding.packagePins, mcpSources: binding.mcpSources,
    } } } });

    const step = await manager.getOrCreate(AGENT_STEP, stepConfig, stepOptions());
    const registered = (configs.get(AGENT_STEP).tools ?? []).map(tool => tool.name);
    assert.ok(registered.includes(USER_TOOL), `the inline agent step registers the delegated user-credential tool (registered: ${registered.join(", ")})`);

    plans.set(AGENT_STEP, { tool: USER_TOOL, args: { path: "v1/profile/me" } });
    await step.runTurn("Query recent items.");
    const call = results.find(r => r.sessionId === AGENT_STEP);
    assert.ok(call?.offered, "the user-credential tool has a handler in the agent step's turn");
    assert.equal(call.result?.body?.authenticatedUser?.id, ALICE_USER.id, `acts as the owner: ${text(call.result)}`);
    assert.deepEqual(calls.mi, [], "the cluster identity was never used");
    assert.equal(calls.fetch.length, 1);
    assert.equal(calls.fetch[0].authorization, `Bearer ${CANARY}`);
    assert.ok(!text(call.result).includes(CANARY), "the token never reaches the tool result");
});
