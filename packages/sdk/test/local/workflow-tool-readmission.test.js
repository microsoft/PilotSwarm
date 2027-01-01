import { it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { useSuiteEnv } from "../helpers/local-env.js";
import { openWorkflowStore } from "../helpers/workflow-request-fixture.js";
import { toolBindingHarness } from "../helpers/tool-binding-harness.mjs";
import { rootBinding } from "../helpers/identity-root-src.js";
import { WORKFLOW_REQUEST_CAPABILITY } from "../../src/activity-routing.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { saveSessionWorkflowDefinition, startSessionWorkflowDefinition } from "../../src/workflow/session-definitions.ts";
import { registerWorkflow, sessionQueueTransport, workflowAgentChildSessionId, WORKFLOW_CONTROLLER_NAME } from "../../src/workflow/runtime.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";
import { readWorkflowFromTool, updateWorkflowFromTool } from "../../src/workflow/tools.ts";
import { processOwnerReadmission } from "../../src/workflow/service.ts";
import { controlWorkflowRun } from "../../src/workflow/service.ts";
import { workflowCommandsForPerson, updateWorkflowForPerson } from "../../src/workflow/human-commands.ts";
import { workflowToolGrant, resolveWorkflowTool, WorkflowToolChangedError } from "../../src/workflow/tool-policy.ts";
import { runScriptNode } from "../../src/workflow/runner.ts";
import { workflowToolReadmissionMigration } from "../../src/migrations/workflow-tool-readmission-0113.ts";

const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");
const getEnv = useSuiteEnv(import.meta.url);
const owner = { provider: "test", subject: "job-owner" };
const timeout = 90_000;

it("the additive migration is repeatable and preserves active rows and their clocks", { timeout }, async () => {
    const env = getEnv();
    const h = await openWorkflowStore(env);
    try {
        const j = await job(h, script());
        await h.store.beginRun(j.runId, { sessionId: j.workflowId }, { deadlineSeconds: 120 });
        const before = await h.store.readRun(j.runId);
        await h.q(workflowToolReadmissionMigration(env.cmsSchema));
        expect(await h.store.readRun(j.runId)).toEqual(before);
    } finally { await h.stop(); }
});
const deliver = (key, type = "string") => ({ name: "deliver", input_schema: { type: "object",
    properties: { [key]: { type } }, required: [key] } });
const record = { name: "record", input_schema: { type: "object" } };
const grant = (parentSessionId, definition = deliver("address")) => ({
    parentSessionId, policy: "node-parent-tools-v1", owner, config: {}, capabilities: { revision: 0, selections: [] },
    sourceRevisions: {}, excludedTools: [], boundAgentFingerprint: "base", agentStepTools: "selections",
    tools: [record, definition].map(workflowToolGrant),
});
const script = (key = "address") => ({
    apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "send-notes", version: "1.0.0" },
    initial: "prepare", limits: { timeoutSeconds: 120 },
    states: {
        prepare: { type: "script", source: `await setResult("next", { value: context.kv.cursor });`,
            transition: { next: { next: "send", failure: "failed" } } },
        send: { type: "script", maxVisits: 1, source: `
            await callTool("record", {});
            try { await callTool("deliver", { ${key}: "east" }); }
            catch (error) { await setResult("caught", error.code); }
            await setResult("sent", context.input);`,
        transition: { next: { sent: "done", caught: "failed", exhausted: "failed", failure: "failed" } } },
        done: { type: "terminal", outcome: "succeeded", output: "${input}" },
        failed: { type: "terminal", outcome: "failed" },
    },
});

async function job(h, doc, client, bindingOf = grant) {
    const parent = randomUUID();
    await h.catalog.createSession(parent, { ...rootBinding(), owner });
    const queued = [];
    const host = { store: h.store, catalog: h.catalog, duroxideClient: client ?? {
        startOrchestrationVersioned: async () => {}, getStatus: async () => ({ status: "Running" }),
        enqueueEvent: async (...entry) => queued.push(entry),
    }, captureReadmission: async () => grant(parent, deliver("destination")) };
    const save = async (source, expected = null) => (await saveSessionWorkflowDefinition(host, {
        ownerSessionId: parent, name: doc.metadata.name, yaml: JSON.stringify(source), expected,
        actor: { kind: "session", sessionId: parent }, operationId: randomUUID(), by: "session",
    })).receipt;
    const saved = await save(doc);
    expect(saved.valid, JSON.stringify(saved.diagnostics)).toBe(true);
    const binding = bindingOf(parent);
    const { workflowId, runId } = await startSessionWorkflowDefinition(host, {
        ownerSessionId: parent, definition: { definitionId: saved.definitionId }, binding, inputs: {}, vars: { cursor: 42 },
        actor: { kind: "agent", sessionId: parent }, operationId: randomUUID(), owner,
    });
    const context = { host, callerSessionId: parent };
    return { host, runId, workflowId, parent, binding, queued,
        edit: source => save(source, { definitionId: saved.definitionId, revision: 1 }),
        read: async (fields = {}) => JSON.parse(await readWorkflowFromTool({ workflow_id: workflowId, ...fields }, context)),
        update: async fields => JSON.parse(await updateWorkflowFromTool({ workflow_id: workflowId, operation: "readmit",
            operation_id: randomUUID(), reason: "Same destination", ...fields }, context)) };
}

it.each([false, true])("a caught refusal retries only the interrupted step with its new revision (old controller: %s)", { timeout }, async legacy => {
    const env = getEnv();
    const h = await openWorkflowStore(env);
    const provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
    const client = new Client(provider);
    const runtime = new Runtime(provider, { dispatcherPollIntervalMs: 10, logLevel: "error",
        workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] } });
    const notices = [], effects = [];
    const current = deliver("destination");
    if (legacy) current.input_schema.properties.note = { enum: ["界".repeat(28_000)] };
    let accepting = !legacy;
    registerWorkflow(runtime, {
        store: h.store, catalog: h.catalog, enabled: () => true, wakeBackstopMs: legacy ? 1000 : 100,
        resolveToolBinding: async id => {
            const config = await h.catalog.getSessionCreationConfig(id);
            return config.workflowReadmissionBinding ?? config.workflowToolBinding;
        },
        openToolExecutor: async (_id, binding) => ({
            async call(name, args) {
                resolveWorkflowTool(name, binding.tools, [record, current]);
                effects.push([name, args]);
                return true;
            },
            close: async () => {},
        }),
        authorizeParentNotification: async () => accepting,
        notifyParent: async (_parent, text, sender, id) => { if (text.includes("type=tools_changed")) notices.push({ text, sender, id }); },
        deleteSession: id => h.catalog.softDeleteSession(id), sessionQueue: sessionQueueTransport(client),
    });
    await runtime.start();
    try {
        const j = await job(h, script(), legacy ? null : client, parent => {
            const held = grant(parent);
            if (legacy) held.tools = held.tools.map(({ name, schemaHash }) => ({ name, schemaHash }));
            return held;
        });
        j.host.captureReadmission = async () => grant(j.parent, current);
        if (legacy) {
            await h.q("UPDATE SCHEMA.workflow_runs SET controller_version='1.3.0' WHERE run_id=$1", [j.runId]);
            const run = await h.store.readRun(j.runId);
            j.host.duroxideClient = client;
            await client.startOrchestrationVersioned(run.controllerInstanceId, WORKFLOW_CONTROLLER_NAME,
                { v: 1, workflowSessionId: j.workflowId, runId: j.runId }, "1.3.0");
            await vi.waitFor(async () => expect((await j.read()).run.pauseReason).toBe("tool_changed"), { timeout: 20_000 });
            expect(notices).toEqual([]);
            accepting = true;
        }
        await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 20_000 });
        const paused = (await j.read()).run;
        expect(paused).toMatchObject({ status: "paused", pauseReason: "tool_changed", toolPause: { stateId: "send" } });
        const pause_id = paused.toolPause.pauseId;
        expect(effects).toEqual([["record", {}]]);
        const data = JSON.parse(notices[0].text.split("\n").at(-1));
        if (legacy) {
            expect(data.read).toEqual({ workflow_id: j.workflowId, run_id: j.runId, execution_id: pause_id });
            expect(data.changes).toBeUndefined();
            expect(notices[0].text).toMatch(/side effects.*read_workflow/);
        } else {
            expect(data.changes[0]).toMatchObject({ tool: "deliver", steps: ["send"],
                admitted: { required: ["address"] }, current: { required: ["destination"] } });
        }
        expect(await j.update({ operation: "resume" })).toMatchObject({ ok: false, error: { code: "WORKFLOW_TOOL_CHANGED" } });
        expect(await j.update({ pause_id: "stale" })).toMatchObject({ ok: false });
        expect((await j.edit(script("destination"))).revision).toBe(2);
        const command = { operation_id: "retry", pause_id, revision: 2 };
        const result = await j.update(command);
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, status: "running" });
        expect(await j.update(command)).toMatchObject({ ok: true, replayed: true });
        await vi.waitFor(async () => expect((await h.store.readRun(j.runId)).status).toBe("completed"), { timeout: 20_000 });
        const final = await h.store.readRun(j.runId);
        expect(final).toMatchObject({ terminalOutcome: "succeeded", terminalOutput: { value: 42 }, kv: { cursor: 42 }, revision: 2 });
        expect(final.toolAudit).toHaveLength(1);
        expect(final.toolAudit[0]).toMatchObject({ reason: "Same destination", revision: 2, changes: [{ tool: "deliver" }] });
        const stored = (await j.read({ execution_id: pause_id })).execution.toolChange.changes;
        if (legacy) {
            expect(stored[0]).toMatchObject({ tool: "deliver", kind: "unknown", steps: ["send"], admitted: null,
                current: current.input_schema });
            expect(final.controllerVersion).toBe("1.3.0");
            expect((await client.getInstanceInfo(final.controllerInstanceId)).orchestrationVersion).toBe("1.5.0");
        } else expect(stored).toEqual(data.changes);
        expect((await h.store.listNodeExecutions(j.runId)).map(n => n.nodeId).sort()).toEqual(["done", "prepare", "send", "send"]);
        expect(effects).toEqual([["record", {}], ["record", {}], ["deliver", { destination: "east" }]]);
        expect(notices).toHaveLength(1);
    } finally { await runtime.shutdown(100); await h.stop(); }
});

async function pauseVisit(h, j, agent = false) {
    await h.store.beginRun(j.runId, { sessionId: j.workflowId }, { deadlineSeconds: 120 });
    const nodeId = agent ? "review" : "send";
    const id = nodeExecutionIdFor(j.runId, "root", nodeId, 1);
    const child = agent ? workflowAgentChildSessionId(id) : undefined;
    await h.store.enterNode({ runId: j.runId, nodeExecutionId: id, nodeId, scopeId: "root", ordinal: 1,
        nodeType: agent ? "agent" : "script", predecessorId: null, arrivalRoute: null, inputText: "{}", kvRevision: 1, waitSeconds: null, immediate: null,
        ...(agent ? { agent: { childSessionId: child, controllingSessionId: j.parent, task: { source: "prompt", prompt: "Check notes." },
            outcomes: ["done"], outputSchema: null, timeoutSeconds: 60 } } : {}) });
    const changes = [{ kind: "removed", tool: "deliver", admitted: null, current: null }];
    if (agent) {
        const fixture = toolBindingHarness();
        try {
            const tool = { name: "deliver", parameters: deliver("address").input_schema, handler: vi.fn(async () => "sent") };
            const source = { id: "static:tools", source: "static", name: "tools", revision: "one", scope: "shared",
                tools: new Map([[tool.name, tool]]), mcpServers: {}, artifacts: [] };
            fixture.sources.push(source);
            fixture.addSession(j.parent);
            const scoped = { capabilities: { revision: 0, selections: [{ sourceId: source.id, tools: ["deliver"], mcpServers: [] }] },
                tools: [workflowToolGrant(deliver("address"))], sourceRevisions: { [source.id]: "one" }, toolSources: { deliver: source.id } };
            fixture.addSession(j.workflowId, j.parent, { workflowToolBinding: { ...j.binding, owner: fixture.owner,
                agentStepBindings: { review: scoped } } });
            fixture.rows.get(j.workflowId).sessionKind = "workflow";
            fixture.addSession(child, j.workflowId, { workflowAgentChild: true, workflowInsideWorkflow: true });
            fixture.catalog.workflowStore = () => h.store;
            const session = await fixture.turn(child, 0, { workflowAgentTools: { workflowSessionId: j.workflowId, nodeExecutionId: id } });
            const invoke = session.config.tools.find(item => item.name === "deliver").handler;
            tool.parameters = { ...tool.parameters, description: "Clarified wording" };
            await expect(invoke({ address: "east" }, {})).resolves.toBe("sent");
            expect((await h.store.readRun(j.runId)).toolAudit[0]).toMatchObject({ kind: "description", tool: "deliver" });
            tool.parameters = deliver("destination").input_schema;
            await expect(invoke({ address: "west" }, {})).rejects.toMatchObject({ code: "WORKFLOW_TOOL_CHANGED" });
            expect(tool.handler).toHaveBeenCalledTimes(1);
            expect(session.workflowVisitIsDecided()).toBe(true);
        } finally { await fixture.close(); }
    } else {
        await h.store.recordToolAnnotation(id, "record", "new-digest");
        expect(await h.store.pauseForToolChange(id, j.binding, changes)).toBe(true);
    }
    expect(await h.store.pauseForToolChange(id, j.binding, changes, child)).toBe(false);
    expect((await h.store.readNodeExecution(id)).outcome).toBe("tool_changed");
    return id;
}

it("agent refusal freezes the run only; escalation needs the owner's confirmation, not an agent claim", { timeout }, async () => {
    const h = await openWorkflowStore(getEnv());
    try {
        const doc = script();
        doc.initial = "review";
        doc.states = { review: { type: "agent", session: "new", invoke: { prompt: "Check notes." }, timeoutSeconds: 60,
            transition: { next: { done: "done", failure: "failed" } } }, done: doc.states.done, failed: doc.states.failed };
        const j = await job(h, doc);
        const pause_id = await pauseVisit(h, j, true);
        expect(await j.update({ pause_id, needs_owner: true })).toMatchObject({ ok: true, pauseReason: "needs_owner" });
        expect(await j.update({ pause_id, decision: "approved" })).toMatchObject({ ok: false, error: { code: "WORKFLOW_COMMAND_INVALID" } });
        expect(await j.update({ pause_id })).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
        expect((await j.read()).run).toMatchObject({ pauseReason: "needs_owner" });
        expect((await h.store.readRun(j.runId)).deadlineAt).toBeNull();
        expect((await h.store.readNodeExecution(pause_id)).deadlineAt).toBeInstanceOf(Date);
        expect(await h.store.expireRun({ runId: j.runId, timeoutSeconds: 120 })).toMatchObject({ result: "not_due" });
        j.host.ownerConfirmation = { ...owner, pauseId: pause_id };
        expect(await j.update({ pause_id })).toMatchObject({ ok: true, status: "running" });
        expect((await h.store.readRun(j.runId)).deadlineAt.getTime()).toBeGreaterThan(Date.now() + 100_000);
    } finally { await h.stop(); }
});

it("portal consent is owner-only and the worker, not the client, captures the replacement", { timeout }, async () => {
    const h = await openWorkflowStore(getEnv());
    try {
        const j = await job(h, script());
        const pause_id = await pauseVisit(h, j);
        const offer = callerIsOwner => workflowCommandsForPerson(h.store, j.workflowId, { runId: j.runId, callerIsOwner });
        expect((await offer(false)).operations).not.toContain("readmit");
        expect((await offer(true)).operations).toContain("readmit");
        const request = actor => updateWorkflowForPerson({ operation: "readmit", operation_id: "accept", pause_id, reason: "Approved" },
            { actor, host: j.host, workflowSessionId: j.workflowId });
        await expect(request({ kind: "user", provider: "test", subject: "other" })).rejects.toMatchObject({ code: "FORBIDDEN" });
        const realLineage = vi.spyOn(j.host.store, "readWorkflowLineage").mockResolvedValueOnce({
            agentRoot: { workflowSessionId: "outer", controllingSessionId: "coordinator" },
        });
        await expect(request({ kind: "user", ...owner })).rejects.toMatchObject({ code: "WORKFLOW_HUMAN_INPUT_DENIED" });
        realLineage.mockRestore();
        expect(await request({ kind: "user", ...owner })).toMatchObject({ status: "paused", pending: true });
        const messageId = JSON.parse(j.queued.at(-1)[2]).clientMessageIds[0];
        await processOwnerReadmission(j.host, j.parent, messageId);
        await processOwnerReadmission(j.host, j.parent, messageId);
        const run = (await j.read()).run;
        expect(run.status).toBe("running");
        expect(run.toolAudit.map(entry => entry.kind)).toEqual(["description", "readmit"]);
        expect((await offer(true)).operations).not.toContain("readmit");
    } finally { await h.stop(); }
});

it("a paused run in a sandbox goes on only when its sandbox is sure to run its scripts", { timeout }, async () => {
    const h = await openWorkflowStore(getEnv());
    try {
        const j = await job(h, script());
        const pause_id = await pauseVisit(h, j);
        const readDefinition = j.host.store.readDefinition.bind(j.host.store);
        const own = vi.spyOn(j.host.store, "readDefinition").mockImplementation(async id => ({ ...await readDefinition(id), toolsSandboxKind: "dedicated" }));
        let answer;
        j.host.sandboxScripts = async (id, workflow) => { expect([id, workflow]).toEqual([j.workflowId, "own"]); return answer; };
        for (const [given, code, message] of [[null, "WORKFLOW_SANDBOX_UNKNOWN", /gives no answer now.*The run stays paused/], [false, "WORKFLOW_SCRIPTS_NOT_IN_SANDBOX", /\(prepare, send\)\. The run stays paused/]]) {
            answer = given;
            expect(await j.update({ pause_id })).toMatchObject({ ok: false, error: { code, message: expect.stringMatching(message) } });
            expect((await j.read()).run).toMatchObject({ status: "paused", pauseReason: "tool_changed" });
        }
        // The portal of the owner need not know. The worker that applies the request asks again.
        answer = null;
        expect(await updateWorkflowForPerson({ operation: "readmit", operation_id: "accept", pause_id, reason: "Approved" },
            { actor: { kind: "user", ...owner }, host: j.host, workflowSessionId: j.workflowId })).toMatchObject({ status: "paused", pending: true });
        const messageId = JSON.parse(j.queued.at(-1)[2]).clientMessageIds[0];
        await expect(processOwnerReadmission(j.host, j.parent, messageId)).rejects.toMatchObject({ code: "WORKFLOW_SANDBOX_UNKNOWN" });
        answer = true;
        await processOwnerReadmission(j.host, j.parent, messageId);
        expect((await j.read()).run.status).toBe("running");
        own.mockRestore();
    } finally { await h.stop(); }
});

it("a person's resume in a sandbox needs the same sure answer, and a pause and a run on the worker need none", { timeout }, async () => {
    const h = await openWorkflowStore(getEnv());
    try {
        const j = await job(h, script());
        const command = (operation, id) => controlWorkflowRun(j.host, j.workflowId, { operation, runId: null, reason: null }, { actor: { kind: "user", ...owner }, operationId: id });
        const asked = [];
        let answer = null;
        j.host.sandboxScripts = async (...of) => { asked.push(of); return answer; };
        await command("pause", "pause-1");
        expect((await command("resume", "resume-1")).receipt.status).toBe("admitted");
        expect(asked, "its tools are on the worker").toEqual([]);

        const readRun = j.host.store.readRun.bind(j.host.store);
        const own = vi.spyOn(j.host.store, "readRun").mockImplementation(async id => ({ ...await readRun(id), toolsSandboxKind: "dedicated" }));
        await command("pause", "pause-2");
        await expect(command("resume", "resume-2")).rejects.toMatchObject({ code: "WORKFLOW_SANDBOX_UNKNOWN" });
        answer = false;
        await expect(command("resume", "resume-2")).rejects.toMatchObject({ code: "WORKFLOW_SCRIPTS_NOT_IN_SANDBOX" });
        expect((await readRun((await j.read()).run.runId)).status).toBe("paused");
        answer = true;
        expect((await command("resume", "resume-2")).receipt.status).toBe("admitted");
        expect(asked).toEqual(Array(3).fill([j.workflowId, "own"]));
        answer = null;
        expect(await command("resume", "resume-2"), "a repeat asks nothing").toMatchObject({ replayed: true });
        own.mockRestore();
    } finally { await h.stop(); }
});

it("a resume counts only for the pause that its sandbox was asked for, and a repeat gets its first answer", { timeout }, async () => {
    const h = await openWorkflowStore(getEnv());
    try {
        const j = await job(h, script());
        const command = (operation, id) => controlWorkflowRun(j.host, j.workflowId, { operation, runId: null, reason: null }, { actor: { kind: "user", ...owner }, operationId: id });
        const status = async () => (await j.read()).run.status;
        const { store } = j.host;
        const readRun = store.readRun.bind(store), setRunPaused = store.setRunPaused.bind(store);
        vi.spyOn(store, "readRun").mockImplementation(async id => ({ ...await readRun(id), toolsSandboxKind: "dedicated" }));
        const asked = [];
        let answer = true;
        j.host.sandboxScripts = async () => { asked.push(answer); return answer; };
        /** Something that another person does between the question and the write of the resume. */
        const meanwhile = action => vi.spyOn(store, "setRunPaused").mockImplementationOnce(async input => { await action(); return await setRunPaused(input); });

        // The resume saw a run that goes on. The pause comes before its write, and the sandbox gives no answer now.
        answer = null;
        meanwhile(() => setRunPaused({ workflowSessionId: j.workflowId, runId: j.runId, pause: true, operationId: "pause-1", requestSha256: "p1", actor: { kind: "user", ...owner }, reason: null }));
        await expect(command("resume", "resume-1")).rejects.toMatchObject({ code: "WORKFLOW_SANDBOX_UNKNOWN" });
        expect([await status(), asked]).toEqual(["paused", [null]]);

        // The same with a sandbox that says yes: the resume asks and goes on.
        answer = true;
        await command("resume", "resume-2");
        meanwhile(() => setRunPaused({ workflowSessionId: j.workflowId, runId: j.runId, pause: true, operationId: "pause-2", requestSha256: "p2", actor: { kind: "user", ...owner }, reason: null }));
        expect((await command("resume", "resume-3")).receipt.status).toBe("admitted");
        expect(asked).toEqual([null, true, true]);

        // Its answer was lost, and somebody paused again. A repeat asks nothing and changes nothing.
        await command("pause", "pause-3");
        answer = null;
        expect(await command("resume", "resume-3")).toMatchObject({ replayed: true, receipt: { status: "admitted" } });
        expect([await status(), asked.length]).toEqual(["paused", 3]);
    } finally { vi.restoreAllMocks(); await h.stop(); }
});

it("a portal approval cannot be changed to a different revision or consumed by a competing coordinator command", { timeout }, async () => {
    const h = await openWorkflowStore(getEnv());
    try {
        const j = await job(h, script());
        const pause_id = await pauseVisit(h, j);
        await j.edit(script("destination"));
        expect(await j.update({ pause_id, needs_owner: true, revision: 2 })).toMatchObject({ ok: true });
        const approve = revision => updateWorkflowForPerson({ operation: "readmit", operation_id: randomUUID(), pause_id,
            reason: "Approved", ...(revision ? { revision } : {}) }, { actor: { kind: "user", ...owner }, host: j.host, workflowSessionId: j.workflowId });
        await expect(approve(1)).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
        expect(j.queued.some(entry => entry[2].includes("workflow-readmit:"))).toBe(false);
        await approve();
        const id = JSON.parse(j.queued.at(-1)[2]).clientMessageIds[0];
        await processOwnerReadmission(j.host, "another", id);
        expect((await h.store.readRun(j.runId)).status).toBe("paused");
        await processOwnerReadmission(j.host, j.parent, id);
        const audit = (await h.store.readRun(j.runId)).toolAudit.at(-1);
        expect(audit).toMatchObject({ revision: 2, reason: "Approved", pauseId: pause_id });
    } finally { await h.stop(); }
});

it("a portal request cannot switch the approved revision while capture is in flight", { timeout }, async () => {
    const h = await openWorkflowStore(getEnv());
    try {
        const j = await job(h, script());
        const pause_id = await pauseVisit(h, j);
        await j.edit(script("destination"));
        const request = change => updateWorkflowForPerson({ operation: "readmit", operation_id: randomUUID(), pause_id,
            reason: "Confirmed", ...change }, { actor: { kind: "user", ...owner }, host: j.host, workflowSessionId: j.workflowId });
        await request({});
        const id = JSON.parse(j.queued.at(-1)[2]).clientMessageIds[0];
        j.host.captureReadmission = async () => {
            await request({ revision: 2 });
            return grant(j.parent);
        };
        await expect(processOwnerReadmission(j.host, j.parent, id)).rejects.toMatchObject({ code: "OPERATION_CONFLICT" });
        expect((await h.store.readRun(j.runId)).status).toBe("paused");
        expect(await j.update({ pause_id })).toMatchObject({ ok: false, error: { code: "OPERATION_CONFLICT" } });
    } finally { await h.stop(); }
});

it("a different published package pin does not replace the captured one", { timeout }, async () => {
    const h = await openWorkflowStore(getEnv());
    try {
        const j = await job(h, script(), null, parent => ({ ...grant(parent), sourceRevisions: { library: "original" } }));
        const pause_id = await pauseVisit(h, j);
        j.host.captureReadmission = async () => ({ ...grant(j.parent), sourceRevisions: { library: "replacement" } });
        expect(await j.update({ pause_id })).toMatchObject({ ok: false, error: { code: "WORKFLOW_TOOLS_UNAVAILABLE" } });
        expect((await h.store.readRun(j.runId)).status).toBe("paused");
    } finally { await h.stop(); }
});

it("a deployment addition leaves the grant unchanged; a refusal reports other changed and removed exports", async () => {
    const prior = grant("parent");
    const before = { name: "unused", input_schema: { type: "object" } };
    prior.tools.push(workflowToolGrant(before));
    prior.toolSources = Object.fromEntries(prior.tools.map(item => [item.name, "static:tools"]));
    prior.config = { boundAgentSource: "deployment", boundAgentName: "reader", toolNames: prior.tools.map(item => item.name) };
    const source = { id: "static:tools", source: "static", scope: "shared", tools: new Map([record, deliver("address"), before]
        .map(item => [item.name, { name: item.name, parameters: item.input_schema }])) };
    const reader = { toolNames: [...prior.config.toolNames, "new_export"] };
    const manager = new SessionManager(undefined, null, { frameworkBasePrompt: "", agentPromptLookup: { reader },
        getCapabilitySources: () => [source] });
    manager.setSessionCatalog({
        getSession: async id => ({ sessionId: id, owner, parentSessionId: id === "job" ? "parent" : null,
            sessionKind: id === "job" ? "workflow" : "agent", state: "idle" }),
        getSessionCreationConfig: async () => ({ workflowToolBinding: prior }),
    });
    await manager.authorizeWorkflowTools("job", prior, "record");
    expect(prior.tools.map(item => item.name)).not.toContain("new_export");
    source.tools.get("record").parameters = { type: "object", properties: { extra: { type: "number" } } };
    await manager.authorizeWorkflowTools("job", prior, "record");
    expect(() => manager.checkWorkflowTool(prior, null, "record", true)).toThrow(/contract changed/);
    source.tools.get("deliver").parameters = deliver("destination").input_schema;
    source.tools.delete("unused");
    await manager.authorizeWorkflowTools("job", prior, "record");
    await expect(manager.authorizeWorkflowTools("job", prior, "deliver")).rejects.toMatchObject({
        code: "WORKFLOW_TOOL_CHANGED", changes: expect.arrayContaining([
            expect.objectContaining({ tool: "deliver", kind: "incompatible" }),
            expect.objectContaining({ tool: "unused", kind: "removed" }),
        ]),
    });
});

it("an admitted MCP method with a changed contract pauses the exact agent visit before approval", async () => {
    const h = toolBindingHarness();
    try {
        const method = { ...deliver("address"), name: "notes-deliver", namespacedName: "notes/deliver",
            mcpServerName: "notes", mcpToolName: "deliver" };
        const source = { id: "static:notes", name: "notes", source: "static", scope: "shared", revision: "one",
            tools: new Map(), mcpServers: { notes: { type: "stdio", command: "not-executed", tools: ["deliver"] } }, artifacts: [] };
        h.sources.push(source);
        const scoped = { capabilities: { revision: 0, selections: [{ sourceId: source.id, tools: [], mcpServers: ["notes"] }] },
            tools: [workflowToolGrant(method)], sourceRevisions: { [source.id]: "one" }, toolSources: { [method.name]: source.id } };
        h.addSession("job", "parent", { workflowToolBinding: { ...grant("parent"), owner: h.owner, ...scoped,
            agentStepBindings: { review: scoped } } });
        h.rows.get("job").sessionKind = "workflow";
        h.addSession("child", "job", { workflowAgentChild: true, workflowInsideWorkflow: true });
        const pause = vi.fn(async () => true);
        h.catalog.workflowStore = () => ({
            readAgentInvocation: async () => ({ childSessionId: "child", workflowSessionId: "job" }),
            readNodeExecution: async () => ({ nodeId: "review", state: "pending" }),
            pauseForToolChange: pause,
        });
        await h.turn("child", 0, { workflowAgentTools: { workflowSessionId: "job", nodeExecutionId: "visit" } });
        const { handle, config } = h.opened.at(-1);
        handle.rpc.tools.getCurrentMetadata = async () => ({ tools: [{ ...method, input_schema: deliver("destination").input_schema }] });
        const decision = await config.onPermissionRequest({ kind: "mcp", serverName: "notes", toolName: "deliver" }, {});
        expect(decision.kind).toBe("reject");
        expect(pause).toHaveBeenCalledWith("visit", expect.anything(), [
            expect.objectContaining({ tool: "notes-deliver", kind: "incompatible" }),
        ], "child");
    } finally { await h.close(); }
});

it("changed owner, missing grant, different workspace, changed routes and ended parent refuse readmission", { timeout }, async () => {
    const h = await openWorkflowStore(getEnv());
    try {
        const j = await job(h, script());
        const pause_id = await pauseVisit(h, j);
        const changed = script("destination");
        changed.states.send.transition.next.sent = "failed";
        changed.states.send.transition.next.failure = "done";
        await j.edit(changed);
        expect(await j.update({ pause_id, revision: 2 })).toMatchObject({ ok: false, error: { code: "REVISION_CONFLICT" } });
        for (const change of [{ owner: { ...owner, subject: "other" } }, { tools: [] }, { config: { workspace: { root: "other" } } }]) {
            j.host.captureReadmission = async () => ({ ...grant(j.parent), ...change });
            expect(await j.update({ pause_id })).toMatchObject({ ok: false });
            expect((await h.store.readRun(j.runId)).status).toBe("paused");
        }
        j.host.captureReadmission = async () => grant(j.parent);
        await h.catalog.updateSession(j.parent, { state: "completed" });
        expect(await j.update({ pause_id })).toMatchObject({ ok: false });
        expect((await h.store.readRun(j.runId)).status).toBe("cancelled");
    } finally { await h.stop(); }
});

it("a script receives the name and change classification from the typed endpoint", async () => {
    const result = await runScriptNode({ sessionId: "job", node: { id: "send", timeoutSeconds: 10, source:
        `try { await callTool("deliver", {}); } catch (e) { await setResult("observed", [e.code, e.toolChange]); }` },
    context: {}, callTool: async () => { throw new WorkflowToolChangedError([{ tool: "deliver", kind: "unknown", admitted: null, current: null }]); } });
    expect(result.output).toEqual(["WORKFLOW_TOOL_CHANGED", { tool: "deliver", kind: "unknown" }]);
});

it("a static namesake accepts documentation edits but still checks the pinned provider and strict grants", () => {
    const declared = { name: "deliver", parameters: deliver("address").input_schema };
    const namesake = { ...declared, parameters: { ...declared.parameters, description: "New words" } };
    const provider = (id, source, tool) => ({ id, source, scope: "shared", tools: new Map([[tool.name, tool]]) });
    const manager = new SessionManager(undefined, null, { frameworkBasePrompt: "",
        getCapabilitySources: () => [provider("static:tools", "static", namesake), provider("library", "published", declared)] });
    const binding = { ...grant("parent"), toolSources: { deliver: "library" } };
    expect(manager.checkWorkflowTool(binding, null, "deliver")).toContain(workflowToolGrant({
        name: "deliver", input_schema: namesake.parameters,
    }).schemaHash);
    expect(() => manager.checkWorkflowTool(binding, null, "deliver", true)).toThrow(/contract changed/);
    declared.parameters = deliver("destination").input_schema;
    expect(() => manager.checkWorkflowTool(binding, null, "deliver")).toThrow(WorkflowToolChangedError);
    declared.parameters = deliver("address").input_schema;
    namesake.parameters = deliver("destination").input_schema;
    expect(() => manager.checkWorkflowTool(binding, null, "deliver")).toThrow(WorkflowToolChangedError);
});

it.each(["cached", "closing"])("the next script uses the readmitted record after a %s old grant", async state => {
    const h = toolBindingHarness();
    const prior = { ...grant("parent"), owner: h.owner };
    const fresh = { ...grant("parent", deliver("destination")), owner: h.owner };
    h.addSession("job", "parent", { workflowToolBinding: prior });
    h.rows.get("job").sessionKind = "workflow";
    const options = { signal: new AbortController().signal,
        invocation: { kind: "script", workflowSessionId: "job", runId: "run", nodeExecutionId: "next", stateId: "send" } };
    let old;
    try {
        if (state === "cached") await h.manager.authorizeWorkflowTools("job", prior);
        else old = await h.manager.openWorkflowToolExecutor("job", prior, 1);
        h.configs.get("job").workflowReadmissionBinding = fresh;
        if (old) await expect(h.manager.openWorkflowToolExecutor("job", { ...fresh, tools: [] }, 2, options)).rejects.toThrow(/other tools/);
        const opening = h.manager.openWorkflowToolExecutor("job", fresh, 2, options);
        const outcome = opening.then(executor => ({ executor }), error => ({ error }));
        if (old) await vi.waitFor(() => expect(h.manager.workflowToolShares.get("job").draining).toBeDefined());
        await old?.close();
        const result = await outcome;
        expect(result.error).toBeUndefined();
        await result.executor.close();
        expect(h.manager.workflowToolShares.size).toBe(0);
    } finally { await old?.close(); await h.close(); }
});

function activities(h, deps) {
    const handlers = new Map();
    registerWorkflow({ registerActivity: (name, handler) => handlers.set(name, handler), registerOrchestrationVersioned() {} },
        { store: h.store, catalog: h.catalog, enabled: () => true, ...deps });
    return (name, input) => handlers.get(`workflow.${name}`)({ isCancelled: () => false, traceWarn: () => {}, getClient: () => null }, input);
}

it.each([false, true])("a failed pause write never loses the refusal or routes the script catch (committed: %s)", { timeout }, async committed => {
    const h = await openWorkflowStore(getEnv());
    try {
        const j = await job(h, script());
        await h.store.beginRun(j.runId, { sessionId: j.workflowId }, { deadlineSeconds: 120 });
        const id = nodeExecutionIdFor(j.runId, "root", "send", 1);
        await h.store.enterNode({ runId: j.runId, nodeExecutionId: id, nodeId: "send", scopeId: "root", ordinal: 1,
            nodeType: "script", predecessorId: null, arrivalRoute: null, inputText: "{}", kvRevision: 1, waitSeconds: null, immediate: null });
        const pause = h.store.pauseForToolChange.bind(h.store);
        vi.spyOn(h.store, "pauseForToolChange").mockImplementationOnce(async (...args) => {
            if (committed) await pause(...args);
            throw new Error("pause reply lost");
        });
        const calls = [];
        const invoke = activities(h, { resolveToolBinding: async () => j.binding,
            openToolExecutor: async () => ({ call: async name => {
                calls.push(name);
                resolveWorkflowTool(name, j.binding.tools, [record, deliver("destination")]);
                return true;
            }, close: async () => {} }) });
        const input = { runId: j.runId, controllerInstanceId: "controller", nodeExecutionId: id };
        const outcome = await invoke("runScript", input);
        await invoke("recordEffectResult", { ...input, outcome });
        await invoke("recordEffectResult", { ...input, outcome });
        expect(await h.store.readNodeExecution(id)).toMatchObject({ state: "completed", winner: "tool_changed" });
        expect((await h.store.readRun(j.runId)).toolPause.pauseId).toBe(id);
        expect(calls).toEqual(["record", "deliver"]);
    } finally { await h.stop(); }
});

it("late delivery sends one historical notice, not instructions to readmit a resolved pause", { timeout }, async () => {
    const h = await openWorkflowStore(getEnv());
    try {
        const j = await job(h, script());
        const pause_id = await pauseVisit(h, j);
        const notices = [];
        const invoke = activities(h, { authorizeParentNotification: async () => true,
            notifyParent: async (_id, text, _sender, key) => {
                notices.push({ text, key });
                return { delivered: notices.length > 1 };
            } });
        const collect = () => invoke("collect", { runId: j.runId, nodeExecutionIds: [pause_id] });
        await collect();
        expect(await j.update({ pause_id })).toMatchObject({ ok: true, status: "running" });
        await collect();
        await collect();
        expect(notices).toHaveLength(2);
        expect(notices[1].key).toBe(notices[0].key);
        expect(notices[1].text).toMatch(/already readmitted/);
        expect(notices[1].text).not.toContain("use update_workflow");
        expect(JSON.parse(notices[1].text.split("\n").at(-1)).read.execution_id).toBe(pause_id);
    } finally { await h.stop(); }
});

it.each(["refresh", "race", "missing"])("a spawned Workflow cannot expand or outlive its parent's grant (%s)", { timeout }, async mode => {
    const h = await openWorkflowStore(getEnv());
    try {
        const outer = await job(h, script());
        await h.store.beginRun(outer.runId, { sessionId: outer.workflowId }, { deadlineSeconds: 120 });
        const definition = { name: "send-notes" };
        const child = await startSessionWorkflowDefinition(outer.host, { ownerSessionId: outer.parent, parentSessionId: outer.workflowId,
            definition, inputs: {}, binding: grant(outer.workflowId), actor: { kind: "system", name: "workflow-spawn" },
            operationId: randomUUID(), owner });
        const pause_id = await pauseVisit(h, { ...child, binding: grant(outer.workflowId) });
        const remove = () => h.q(`UPDATE SCHEMA.sessions SET creation_config=jsonb_set(creation_config,
            '{workflowReadmissionBinding}', $2::jsonb) WHERE session_id=$1`,
        [outer.workflowId, JSON.stringify({ ...grant(outer.parent), tools: [workflowToolGrant(record)] })]);
        if (mode === "missing") await remove();
        outer.host.captureReadmission = async () => ({ ...grant(outer.parent), tools: [
            workflowToolGrant(record), workflowToolGrant(deliver("destination")), workflowToolGrant({ name: "new_export" }),
        ] });
        if (mode === "race") {
            const apply = h.store.applyToolReadmission.bind(h.store);
            vi.spyOn(h.store, "applyToolReadmission").mockImplementationOnce(async input => { await remove(); return apply(input); });
        }
        const answer = await outer.update({ workflow_id: child.workflowId, pause_id });
        const config = await h.catalog.getSessionCreationConfig(child.workflowId);
        if (mode === "refresh") {
            expect(answer).toMatchObject({ ok: true, status: "running" });
            expect(config.workflowReadmissionBinding.parentSessionId).toBe(outer.workflowId);
            expect(config.workflowReadmissionBinding.tools).toEqual(grant(outer.workflowId, deliver("destination")).tools);
        } else {
            expect(answer.ok).toBe(false);
            expect(config.workflowReadmissionBinding).toBeUndefined();
            expect((await h.store.readRun(child.runId)).status).toBe("paused");
        }
    } finally { await h.stop(); }
});

it("parallel readmission drains the old script share, keeps its sibling's result and retries only the refusal", { timeout }, async () => {
    const env = getEnv();
    const h = await openWorkflowStore(env);
    const provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
    const client = new Client(provider);
    const runtime = new Runtime(provider, { dispatcherPollIntervalMs: 10, logLevel: "error",
        workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] } });
    const manager = new SessionManager(undefined, null, { frameworkBasePrompt: "" });
    manager.setSessionCatalog(h.catalog);
    const effects = [], notices = [];
    const held = Promise.withResolvers(), release = Promise.withResolvers();
    const current = deliver("address", "number");
    const metadata = [record, current];
    let opens = 0;
    // Keep the manager's real shared lease, catalog authorization and call serialization. Substitute only the native transport.
    manager.getOrCreate = async () => {
        opens++;
        const session = { rpc: { tools: { initializeAndValidate: async () => {}, getCurrentMetadata: async () => ({ tools: metadata }),
            execute: async ({ name }) => { effects.push(name); return "ok"; } } } };
        return { prepareWorkflowTools: async () => {}, getWorkflowToolSession: () => session, bindWorkflowToolInvocation: () => () => {},
            listBackgroundTasks: async () => [], cancelBackgroundTasks: async () => {}, destroy: async () => {} };
    };
    registerWorkflow(runtime, {
        store: h.store, catalog: h.catalog, enabled: () => true, wakeBackstopMs: 100,
        resolveToolBinding: async id => {
            const config = await h.catalog.getSessionCreationConfig(id);
            return config.workflowReadmissionBinding ?? config.workflowToolBinding;
        },
        openToolExecutor: async (...args) => {
            const executor = await manager.openWorkflowToolExecutor(...args);
            return { close: executor.close, call: async (name, input, observer) => {
                if (name === "deliver") await held.promise;
                const result = await executor.call(name, input, observer);
                if (name === "record" && effects.length === 1) {
                    held.resolve();
                    await release.promise;
                }
                return result;
            } };
        },
        authorizeParentNotification: async () => true,
        notifyParent: async (_parent, text) => { if (text.includes("type=tools_changed")) notices.push(text); },
        deleteSession: id => h.catalog.softDeleteSession(id), sessionQueue: sessionQueueTransport(client),
    });
    await runtime.start();
    try {
        const doc = script();
        doc.initial = "fan";
        doc.states = {
            fan: { type: "parallel", forEach: [1, 2], concurrency: 2, body: { initial: "work", states: {
                work: { type: "script", maxVisits: 1, source: `
                    if (context.branch.index === 0) await callTool("deliver", { address: 1 });
                    else { await callTool("record", {}); await callTool("record", {}); }
                    await setResult("sent", context.branch.index);`,
                transition: { next: { sent: "end", failure: "bad", exhausted: "bad" } } },
                end: { type: "terminal", outcome: "succeeded", output: "${input}" },
                bad: { type: "terminal", outcome: "blocked" },
            } }, transition: { next: { joined: "done", blocked: "failed", failure: "failed" } } },
            done: doc.states.done, failed: doc.states.failed,
        };
        const j = await job(h, doc, client);
        j.host.captureReadmission = async () => grant(j.parent, current);
        await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 15_000 });
        const pause_id = (await h.store.readRun(j.runId)).toolPause.pauseId;
        expect(manager.workflowToolShares.get(j.workflowId)?.owners).toBe(1);
        const command = { operation_id: "refresh", pause_id };
        const first = await j.update(command);
        expect(first).toMatchObject({ ok: false, error: { code: "WORKFLOW_TOOLS_UNAVAILABLE" } });
        release.resolve();
        await vi.waitFor(async () => expect((await h.store.listNodeExecutions(j.runId))
            .some(row => row.nodeId === "work" && row.outcome === "sent")).toBe(true), { timeout: 10_000 });
        expect((await h.store.listNodeExecutions(j.runId)).map(row => row.outcome)).not.toContain("execution_failed");
        expect((await h.store.readRun(j.runId)).toolPause.pauseId).toBe(pause_id);
        expect(await j.update(command)).toMatchObject({ ok: true, status: "running" });
        await vi.waitFor(async () => expect((await h.store.readRun(j.runId)).terminalOutcome).toBe("succeeded"), { timeout: 15_000 });
        expect(effects).toEqual(["record", "record", "deliver"]);
        expect(opens).toBe(2);
        expect(notices).toHaveLength(1);
    } finally {
        release.resolve();
        held.resolve();
        await runtime.shutdown(100);
        await manager.shutdown();
        await h.stop();
    }
});
