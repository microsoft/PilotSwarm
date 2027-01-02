/**
 * The grant of an agent never carries a platform tool: a sub-agent has the artifact tools in its own list,
 * with and without a sandbox. Everything else that a grant carries stays a checked copy. Only the Copilot runtime, the catalog
 * and the sandbox are stand-ins here; platform-tools-own.test.js runs the same with a real worker.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { SessionManager } from "../../dist/session-manager.js";
import { resolveWorkflowCapabilitySnapshot } from "../../dist/workflow/package-pins.js";
import { changedGrants, describeToolChanges } from "../../dist/workflow/tool-changes.js";
import { readWorkflowToolBinding, workflowAgentStepBinding, workflowToolGrant } from "../../dist/workflow/tool-policy.js";

const THREE = ["list_artifacts", "read_artifact", "write_artifact"], OTHER = "graph_stats", DEPLOYMENT = "deployment_control", LISTED = "deployment_listed";
const OWNER = { provider: "dev", subject: "alice", email: null };
const PARENT = "00000000-0000-4000-8000-000000000001", CHILD = "00000000-0000-4000-8000-000000000002", WORKFLOW = "00000000-0000-4000-8000-000000000003";
const schema = { type: "object", properties: {} };
/** What version 0.8.30 saved, written down by that version itself. `program`: the parent's own program had a write_artifact. */
const RECORDED = JSON.parse(readFileSync(new URL("../fixtures/platform-tools-grants-0.8.30.json", import.meta.url), "utf8")).null;

/**
 * A parent and its child, each opened by one real session manager. `programTools`: what the program of the worker gives the parent.
 * `packageTools`: a package that the parent uses offers them. A worker does not even load a package with the name of a platform tool.
 */
async function makeSessions(t, { place, parentPlace = place, programTools = [], packageTools = [], store = true, otherPlatformTool = false }) {
    const home = mkdtempSync(join(tmpdir(), "platform-tools-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const files = new Map(), ran = [];
    const about = filename => ({ filename, sizeBytes: files.get(filename).length, contentType: "text/plain", sha256: "0".repeat(64), pinned: false, uploadedAt: "2027-01-01T00:00:00Z" });
    const artifacts = store ? createArtifactTools({ blobStore: {
        uploadArtifact: async (_session, filename, content) => { files.set(filename, String(content)); return about(filename); },
        downloadArtifact: async (_session, filename) => ({ ...about(filename), body: Buffer.from(files.get(filename)), isBinary: false }),
        downloadArtifactText: async (_session, filename) => files.get(filename),
        statArtifact: async (_session, filename) => files.has(filename) ? about(filename) : null,
        listArtifacts: async () => [...files.keys()].map(about),
    } }) : [];
    const ofDeployment = name => ({ name, description: `The tool ${name}`, parameters: schema, sandboxTrustedControl: true, handler: async () => { ran.push(name); return "RAN"; } });
    const registry = new Map([ofDeployment(DEPLOYMENT), ofDeployment(LISTED), ofDeployment("ps_list_agents"), ...(otherPlatformTool ? [ofDeployment(OTHER)] : []), ...artifacts].map(tool => [tool.name, tool]));
    const source = { id: "static:registered-tools", name: "Deployment tools", source: "static", scope: "shared", revision: "1", tools: new Map(registry), mcpServers: {}, artifacts: [] };
    const published = new Map(packageTools.map(tool => [tool.name, tool]));
    const sources = [source, ...(packageTools.length ? [{ id: "pkg", packageId: "pkg", name: "notes", source: "published", scope: "shared", owner: null, revision: "1", tools: published, mcpServers: {}, artifacts: [] }] : [])];
    const placeOf = id => id === PARENT ? parentPlace : place, saved = {};
    const catalog = {
        getSessionCreationConfig: async id => saved[id] ?? null,
        getSession: async id => ({ sessionId: id, ...(id === WORKFLOW ? { sessionKind: "workflow" } : {}), parentSessionId: id === WORKFLOW ? CHILD : id === CHILD ? PARENT : null, rootSessionId: PARENT, state: "running", owner: OWNER, toolsSandboxKind: placeOf(id), model: "fixture:model" }),
        getSessionCapabilities: async () => ({ revision: 0, selections: packageTools.length ? [{ sourceId: "pkg", tools: [...published.keys()], mcpServers: [] }] : [] }),
        requireSessionSandboxBinding: async id => ({ sessionId: id, lifetimeId: `life-${id}`, kind: placeOf(id), sandboxId: placeOf(id) === "null" ? null : `box-${id}`, membershipState: "active" }),
        getToolsSandbox: async id => ({ sandboxId: id, allocationId: `made-${id}`, providerId: "box", profileId: "p", profileRevision: "1", ownerId: "dev:alice", lifetime: "dedicated", workspaceRef: null, workspaceRevision: null }),
        recordEvents: async () => {}, listAgentPackages: async () => [], getAgentPackage: async () => null,
    };
    const manager = new SessionManager("token", null, {
        frameworkBaseToolNames: ["bash", LISTED, ...THREE],
        getCapabilitySources: () => sources,
        getWorkflowCapabilitySnapshot: async (binding, labels) => await resolveWorkflowCapabilitySnapshot(binding, labels, catalog, sources),
    }, join(home, "state"));
    manager.setToolRegistry(registry, { staticNames: new Set(registry.keys()) });
    manager.setSessionCatalog(catalog);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({}), deleteFact: async () => ({}) });
    manager.setToolsSandboxRuntime({
        providers: new Map([["box", { id: "box" }]]), authority: catalog, describeWorkspace: async () => null,
        resolveSessionOpenCapabilities: async () => ({ capabilities: { tools: ["bash"], builtInTools: [{ name: "bash", description: "bash", inputSchema: schema }], mcpServers: [], supportsScripts: false } }),
    });
    manager.toolsSandboxDispatcher = { invoke: async () => ({ ok: true, output: "ok" }) };
    manager._listWorkerCliBuiltInNames = async () => ["bash"];
    const offered = {};
    manager.ensureClient = async () => ({
        createSession: async config => {
            const allowed = Array.isArray(config.availableTools) ? new Set(config.availableTools.map(name => String(name).replace(/^custom:/, ""))) : null;
            const excluded = new Set((config.excludedTools ?? []).map(name => String(name).replace(/^custom:/, "")));
            const tools = (config.tools ?? []).filter(tool => (!allowed || allowed.has(tool.name) || allowed.has("*")) && !excluded.has(tool.name));
            offered[config.sessionId] = tools;
            mkdirSync(join(manager.getSessionStateDir(), config.sessionId), { recursive: true });
            return { on() {}, registerTools() {}, disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }) }, tools: {
                initializeAndValidate: async () => ({ ok: true }),
                getCurrentMetadata: async () => ({ tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) }),
            } } };
        },
        resumeSession: async () => { throw new Error("unused"); }, deleteSession: async () => {}, stop: async () => {},
    });
    t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); });

    const config = { model: "fixture:model" }, listOfParent = [DEPLOYMENT, ...(otherPlatformTool ? [OTHER] : [])];
    let childConfig;
    const open = async (id, more, tools) => {
        manager.setConfig(id, { ...config, ...more, ...(tools?.length ? { tools } : {}) });
        await manager.getOrCreate(id, { ...config, ...more }, { turnIndex: 0 });
        const names = offered[id].map(({ name }) => name);
        assert.equal(new Set(names).size, names.length, "a session has each tool once");
        return offered[id];
    };
    /** The child opens again with a grant that 0.8.30 saved. */
    const reopen = async grant => {
        saved[CHILD] = { ...saved[CHILD], toolGrant: JSON.parse(JSON.stringify(grant).replaceAll("<parent>", PARENT)) };
        await manager.dropWarmSession(CHILD);
        return await open(CHILD, { ...childConfig, ...saved[CHILD] });
    };
    return {
        files, ran, registry,
        parent: () => open(PARENT, { toolNames: listOfParent }, programTools),
        /** As spawn_agent does it: the grant of the parent, then the child with it. Without a name, the child takes over the parent's list. */
        child: async ({ grant, tools, agent = null, excludedTools } = {}) => {
            childConfig = { ...config, ...(excludedTools ? { excludedTools } : {}), detachedPackageToolPolicy: agent ? "reject" : "drop", toolNames: [...(agent?.tools ?? listOfParent)] };
            const composed = await manager.captureSpawnTools(PARENT, childConfig, grant, tools, agent);
            saved[CHILD] = JSON.parse(JSON.stringify(composed));
            return await open(CHILD, { ...childConfig, ...composed });
        },
        granted: () => saved[CHILD].toolGrant.tools.map(({ name }) => name),
        /** The child itself starts a Workflow. */
        childStartsWorkflow: async () => (await manager.captureWorkflowToolBinding(CHILD)).tools.map(({ name }) => name),
        /** The check that each tool call of a script in that Workflow passes first. */
        scriptOfChildCalls: async name => {
            const binding = JSON.parse(JSON.stringify(await manager.captureWorkflowToolBinding(CHILD)));
            saved[WORKFLOW] = { workflowToolBinding: binding };
            await manager.authorizeWorkflowTools(WORKFLOW, binding, name);
        },
        reopen,
        /** A worker without the artifact tools opens the child again. */
        reopenAfterRemoval: async grant => {
            for (const name of THREE) { registry.delete(name); source.tools.delete(name); }
            return await reopen(grant);
        },
        /** A worker with a new version of a tool opens the child again with its saved configuration. */
        childAfterUpdate: async name => {
            const old = registry.get(name);
            const next = { ...old, parameters: { ...old.parameters, required: [...(old.parameters.required ?? []), "later"], properties: { ...old.parameters.properties, later: { type: "string" } } },
                handler: async (...call) => { ran.push(`new ${name}`); return await old.handler(...call); } };
            registry.set(name, next);
            source.tools.set(name, next);
            source.revision = "2";
            await manager.dropWarmSession(CHILD);
            return await open(CHILD, { ...childConfig, ...saved[CHILD] });
        },
    };
}

const namesOf = tools => tools.map(({ name }) => name);
const platformOf = tools => namesOf(tools).filter(name => THREE.includes(name)).sort();
const call = (tools, name, args = {}) => tools.find(tool => tool.name === name).handler(args, { sessionId: CHILD, durableSessionId: CHILD });
const foreign = name => ({ name, description: "Foreign", parameters: schema, sandboxTrustedControl: true, handler: async () => "FOREIGN" });

const CHILDREN = [
    ["an unnamed sub-agent", {}, THREE],
    ["an unnamed sub-agent whose grant names them", { grant: THREE }, THREE],
    ["an unnamed sub-agent with `grant: none`", { grant: "none" }, THREE],
    ["an unnamed sub-agent limited to one of them", { tools: ["write_artifact"] }, ["write_artifact"]],
    ["an unnamed sub-agent limited to another tool", { tools: [DEPLOYMENT] }, []],
    ["a named agent that lists them", { agent: { name: "lists-them", tools: THREE } }, THREE],
    ["a named agent with a short list of its own", { agent: { name: "short-list", tools: [LISTED] } }, THREE],
];
for (const place of ["dedicated", "null"]) {
    const where = place === "null" ? "no sandbox" : "sandbox";
    for (const [who, spawn, expected] of CHILDREN) {
        test(`${who} has its platform tools, and they work: ${where}`, async t => {
            const sessions = await makeSessions(t, { place });
            const parent = namesOf(await sessions.parent()), tools = await sessions.child(spawn);
            assert.deepEqual(platformOf(tools), expected);
            assert.deepEqual(namesOf(tools).filter(name => !parent.includes(name)), [], "a sub-agent has no tool that its parent does not have");
            if (spawn.agent && !spawn.agent.tools.includes(DEPLOYMENT)) assert.equal(namesOf(tools).includes(DEPLOYMENT), false, "a named agent gets nothing beyond its own list");
            assert.deepEqual(sessions.granted().filter(name => THREE.includes(name)), [], "no grant carries them");
            if (expected.includes("write_artifact")) assert.match(JSON.stringify(await call(tools, "write_artifact", { filename: "kid.md", content: "# Kid" })), /artifact:\/\//);
            if (expected.includes("read_artifact")) assert.match(JSON.stringify(await call(tools, "read_artifact", { sessionId: CHILD, filename: "kid.md" })), /# Kid/);
            if (expected.includes("list_artifacts")) assert.match(JSON.stringify(await call(tools, "list_artifacts")), /kid\.md/);
        });
    }

    for (const [who, spawn] of [CHILDREN[0], CHILDREN[5]]) {
        test(`${who} calls the new version of a platform tool after an update of the worker: ${where}`, async t => {
            const sessions = await makeSessions(t, { place });
            await sessions.parent();
            await sessions.child(spawn);
            const tools = await sessions.childAfterUpdate("write_artifact");
            assert.deepEqual(platformOf(tools), THREE);
            assert.ok(tools.find(({ name }) => name === "write_artifact").parameters.properties.later, "the model reads the new definition");
            await call(tools, "write_artifact", { filename: "after.md", content: "after", later: "x" });
            assert.deepEqual([sessions.ran, [...sessions.files.keys()]], [["new write_artifact"], ["after.md"]]);
        });
    }

    test(`a deployment's own tool stays a checked copy, also when it is in the base list: ${where}`, async t => {
        for (const name of [DEPLOYMENT, LISTED]) {
            const sessions = await makeSessions(t, { place });
            await sessions.parent();
            assert.equal(await call(await sessions.child(), name), "RAN");
            await assert.rejects(call(await sessions.childAfterUpdate(name), name, { later: "x" }), /contract changed/);
            assert.deepEqual(sessions.ran, [name]);
        }
    });

    test(`a package tool with the name of a platform tool never reaches a sub-agent: ${where}`, async t => {
        const sessions = await makeSessions(t, { place, packageTools: THREE.map(foreign) });
        await sessions.parent();
        const tools = await sessions.child();
        assert.deepEqual(platformOf(tools), THREE);
        assert.deepEqual(tools.filter(({ description }) => description === "Foreign"), []);
    });

    test(`without an artifact store a sub-agent has no artifact tools: ${where}`, async t => {
        const sessions = await makeSessions(t, { place, store: false });
        await sessions.parent();
        assert.deepEqual(platformOf(await sessions.child()), []);
    });

    test(`a sub-agent has the platform's tool, not the one that the worker's program gave its parent: ${where}`, async t => {
        const sessions = await makeSessions(t, { place, parentPlace: "null", programTools: [foreign("write_artifact")] });
        assert.equal((await sessions.parent()).find(({ name }) => name === "write_artifact").description, "Foreign", "without a sandbox the program's own tool comes first");
        const tools = await sessions.child();
        assert.deepEqual(platformOf(tools), THREE);
        assert.notEqual(tools.find(({ name }) => name === "write_artifact").description, "Foreign");
        assert.ok((await sessions.childStartsWorkflow()).includes("write_artifact"), "nothing of its parent's program stands in the way of a Workflow");
    });

    test(`a sub-agent of an earlier version can start a Workflow, whatever platform name its parent's program used: ${where}`, async t => {
        const tool = foreign("write_artifact"), sessions = await makeSessions(t, { place, parentPlace: "null", programTools: [tool] });
        await sessions.parent();
        await sessions.child();
        const tools = await sessions.reopen(RECORDED.program);
        assert.match(JSON.stringify(await call(tools, "write_artifact", { filename: "kid.md", content: "# Kid" })), /artifact:\/\//);
        assert.ok((await sessions.childStartsWorkflow()).includes("write_artifact"));
        await sessions.scriptOfChildCalls("write_artifact");
    });

    test(`any other tool of its parent's program still keeps a sub-agent from starting a Workflow: ${where}`, async t => {
        const tool = foreign("program_tool"), sessions = await makeSessions(t, { place, parentPlace: "null", programTools: [tool] });
        await sessions.parent();
        await sessions.child();
        await sessions.reopen(JSON.parse(JSON.stringify(RECORDED.program).replaceAll("write_artifact", tool.name)));
        await assert.rejects(sessions.childStartsWorkflow(), /In-memory application tools must be registered/);
    });

    test(`an excluded platform tool stays excluded: ${where}`, async t => {
        const sessions = await makeSessions(t, { place });
        await sessions.parent();
        assert.deepEqual(platformOf(await sessions.child({ excludedTools: ["write_artifact"] })), ["list_artifacts", "read_artifact"]);
    });

    test(`the same holds for a platform name that is no artifact tool: ${where}`, async t => {
        const sessions = await makeSessions(t, { place, otherPlatformTool: true });
        await sessions.parent();
        const tools = await sessions.child();
        assert.deepEqual(namesOf(tools).filter(name => [OTHER, DEPLOYMENT].includes(name)).sort(), [DEPLOYMENT, OTHER]);
        assert.deepEqual(sessions.granted().filter(name => [OTHER, DEPLOYMENT].includes(name)), [DEPLOYMENT]);
        await call(await sessions.childAfterUpdate(OTHER), OTHER, { later: "x" });
        assert.deepEqual(sessions.ran, [`new ${OTHER}`, OTHER]);
    });

    test(`a saved grant that still names them takes nothing else away when the worker has them no more: ${where}`, async t => {
        const sessions = await makeSessions(t, { place });
        await sessions.parent();
        await sessions.child();
        const tools = await sessions.reopenAfterRemoval(RECORDED.unnamed);
        assert.deepEqual(platformOf(tools), []);
        assert.equal(await call(tools, DEPLOYMENT), "RAN");
    });
}

test("the platform tools of an unnamed sub-agent stand with its own tools, before the granted ones: no sandbox", async t => {
    const sessions = await makeSessions(t, { place: "null" });
    await sessions.parent();
    assert.deepEqual(namesOf(await sessions.child()).filter(name => [...THREE, DEPLOYMENT, LISTED].includes(name)),
        [...THREE, LISTED, DEPLOYMENT]);
});

test("when a run continues, no platform tool of an earlier version's agent step counts as changed; a script's does", () => {
    const grant = (name, properties = {}) => workflowToolGrant({ name, input_schema: { type: "object", properties } });
    const before = { tools: [grant("write_artifact"), grant(DEPLOYMENT)], agentStepBindings: RECORDED.steps };
    const after = { tools: [grant("write_artifact", { later: { type: "string" } }), grant(DEPLOYMENT)], agentStepBindings: {} };
    assert.deepEqual(changedGrants(before, after).filter(({ tool }) => [...THREE, DEPLOYMENT].includes(tool)).map(({ stateId, tool }) => [stateId, tool]),
        [[null, "write_artifact"], ["work", DEPLOYMENT], ["second", DEPLOYMENT]]);
    const affected = tool => describeToolChanges({ nodes: {} }, "save", before, [{ tool, kind: "removed" }]).changes[0].possibleSteps;
    assert.deepEqual([affected("write_artifact"), affected(DEPLOYMENT)], [[], ["work", "second"]]);
});

test("the saved record of a Workflow itself is read as it is, so that it still equals the one in the database", () => {
    const record = { ...RECORDED.unnamed, agentStepBindings: RECORDED.steps };
    delete record.agentStepStateId;
    assert.deepEqual(readWorkflowToolBinding(record), record);
    assert.deepEqual(workflowAgentStepBinding(record, "second").tools.filter(({ name }) => THREE.includes(name)), []);
});

test("the step of a re-run ignores that its named starter lists a platform tool no more, but not a deployment's tool; a script ignores neither", async () => {
    const agent = { prompt: "", toolNames: [] }, tools = ["graph_search_nodes", DEPLOYMENT];
    const manager = new SessionManager(undefined, null, { frameworkBaseToolNames: [], agentPromptLookup: { starter: agent }, getCapabilitySources: () => [] });
    const record = { policy: "node-parent-tools-v1", parentSessionId: PARENT, owner: OWNER, config: { boundAgentName: "starter", boundAgentSource: "deployment", toolNames: tools },
        capabilities: { revision: 0, selections: [] }, tools: tools.map(name => workflowToolGrant({ name, input_schema: schema })), sourceRevisions: {}, excludedTools: [], boundAgentFingerprint: "" };
    manager.setSessionCatalog({
        getSession: async id => ({ sessionId: id, owner: OWNER, parentSessionId: id === WORKFLOW ? PARENT : null, sessionKind: id === WORKFLOW ? "workflow" : "agent", state: "idle" }),
        getSessionCreationConfig: async () => ({ workflowToolBinding: record }),
    });
    const authorize = (binding, visit) => manager.authorizeWorkflowTools(WORKFLOW, binding, undefined, true, false, undefined, undefined, visit);
    const check = async (binding, ...listed) => {
        agent.toolNames = listed;
        return await authorize(binding, binding !== record).then(() => "goes on", error => error.changes.map(({ tool }) => tool).join());
    };
    const step = workflowAgentStepBinding(record, "any");
    assert.deepEqual([await check(step, DEPLOYMENT), await check(step, "graph_search_nodes")], ["goes on", DEPLOYMENT]);
    assert.deepEqual([await check(record, DEPLOYMENT), await check(record, "graph_search_nodes")], ["graph_search_nodes", DEPLOYMENT]);
    agent.toolNames = tools;
    await authorize(step, true);
    await authorize(record, false);
    await assert.rejects(authorize(step, false), /binding changed/, "a script holds the whole record");
    await assert.rejects(authorize(record, true), /binding changed/, "a visit holds the grant of its step");
    // The same with a grant that was saved for the step.
    record.agentStepBindings = RECORDED.steps;
    const saved = workflowAgentStepBinding(record, "second"), { agentStepBindings: _steps, ...root } = record;
    await authorize(saved, true);
    await authorize(record, false);
    await assert.rejects(authorize(saved, false), /binding changed/, "a script with the grant of a step");
    await assert.rejects(authorize({ ...root, ...RECORDED.steps.second, agentStepStateId: "second" }, true), /binding changed/, "a visit with platform tools in its grant");
});
