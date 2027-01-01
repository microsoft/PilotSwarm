/**
 * Workflow Simplified stage 2.2, on PostgreSQL with the Workflow controller on a native runtime: an agent's test of a revision, on
 * request (definition-test.ts; spec "Agent-only test, on request"; readings item 6). The session's workflow_definition test:
 * - runs the revision to its end on a hidden test bench with prepared answers: a script's tool call answered by a fixture
 *   without arguments, an agent step answered by its fixture, and a one-hour wait that passes at once on the virtual clock;
 *   the report gives the path, outputs, the mocked answers, the virtual time the wait took, and passed;
 * - a call with no prepared answer fails the test, which names it; its run is canceled, and nobody is told: the session gets
 *   no test_waiting notice (the bench notifies nobody);
 * - the test bench is a service session (workflow-test): never a Workflow of the definition, never in a session list
 *   (management client, client), and the definition's list says each revision's last test;
 * - a test still running when the call's wait ends answers with its id; the same call with test_id reads it to its end;
 * - older ended tests of a definition beyond the newest 5 are deleted.
 *
 * Run: npx vitest run test/local/workflow-definition-test.test.js
 */
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createManagementClient } from "../helpers/local-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { registerWorkflow, sessionQueueTransport } from "../../src/workflow/runtime.ts";
import { saveSessionWorkflowDefinition, listSessionWorkflowDefinitions } from "../../src/workflow/session-definitions.ts";
import { workflowDefinitionFromTool } from "../../src/workflow/definition-tool.ts";
import { WORKFLOW_DEFINITION_TESTS_KEPT } from "../../src/workflow/definition-test.ts";
import { readWorkflowAgentModels } from "../../src/workflow/agent-models.ts";
import { applyWorkflowUpdate, createWorkflow } from "../../src/workflow/service.ts";
import { applyDecisionPolicy } from "../../src/decision-provider.ts";
import { AVAILABLE_DECISION, DECISION_DEFAULT, DECISION_OVERRIDE, UNSET_DECISION, decisionWorkflowYaml }
    from "../helpers/workflow-decision-models.js";
import { WORKFLOW_REQUEST_CAPABILITY } from "../../src/activity-routing.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const { Runtime, Client, PostgresProvider } = createRequire(import.meta.url)("duroxide");
const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 180_000;
const OWNER = { provider: "test", subject: "workflow-definition-test" };

const yamlOf = doc => JSON.stringify(doc, null, 2);
/** A script that reads a build, an agent step that summarizes it, an hour's wait, and the end. */
const DOC = {
    apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "build-watch", version: "1.0.0" },
    initial: "poll",
    schemas: { Summary: { type: "object", required: ["lines"], properties: { lines: { type: "integer" } }, additionalProperties: false } },
    states: {
        poll: {
            type: "script",
            source: "const build = await callTool(\"read_build\", { buildId: 7 });\nawait setResult(build.state === \"green\" ? \"green\" : \"red\", build);\n",
            transition: { next: { green: "summarize", red: "failed", failure: "failed" } },
        },
        summarize: {
            type: "agent", invoke: { prompt: "Summarize the build in input in up to three lines." }, outputSchema: { $ref: "#/schemas/Summary" },
            timeoutSeconds: 600, transition: { next: { done: "hold", failure: "failed" } },
        },
        hold: { type: "wait", seconds: 3600, transition: { next: { elapsed: "done" } } },
        done: { type: "terminal", outcome: "succeeded", output: "${input}" },
        failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" },
    },
};
const FIXTURES = [
    { tool: "read_build", response: { kind: "success", value: { state: "green" } } },
    { operation: "agent", state: "summarize", response: { kind: "success", value: { outcome: "done", output: { lines: 2 } } } },
];

/** A worker-equivalent registration (scripts granted read_build only); parent notices are recorded. */
async function harness(env, options = {}) {
    const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    const store = catalog.workflowStore();
    const provider = await PostgresProvider.connectWithSchema(env.store, env.duroxideSchema);
    const client = new Client(provider);
    const runtime = new Runtime(provider, {
        dispatcherPollIntervalMs: 10, logLevel: "error", workerTagFilter: { defaultAnd: [WORKFLOW_REQUEST_CAPABILITY] },
    });
    const notices = [], dispatches = [];
    registerWorkflow({
        registerActivity: (name, fn) => runtime.registerActivity(name, fn),
        registerOrchestrationVersioned: (name, version, fn) => runtime.registerOrchestrationVersioned(name, version, fn),
    }, {
        store, catalog, enabled: () => true,
        resolveToolBinding: async () => ({ tools: [{ name: "read_build", schemaHash: "h" }], excludedTools: [] }),
        openToolExecutor: async () => { throw new Error("A test run never opens the live tool executor."); },
        // Authorized here, so a notice the runtime sent would be recorded: an agent's test must send none.
        authorizeParentNotification: async () => true,
        notifyParent: async (parentSessionId, text, meta, clientMessageId) => { notices.push({ parentSessionId, text, clientMessageId }); },
        deleteSession: async sessionId => catalog.softDeleteSession(sessionId),
        wakeBackstopMs: 500,
        testPollMs: 50,
        sessionQueue: { ...sessionQueueTransport(client), version: async () => "1.0.91" },
        ...(options.decisionNodes ? { decisionNodes: options.decisionNodes } : {}),
    });
    await runtime.start();
    let capability = options.decisionCapability;
    let capabilityReads = 0;
    const host = { catalog, store, duroxideClient: new Proxy(client, { get(target, property) {
        if (property === "startOrchestrationVersioned") return async (...args) => {
            dispatches.push(args[0]);
            return target.startOrchestrationVersioned(...args);
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
    }     }), scripts: true, ...(capability !== undefined ? {
        decisionCapability: async () => {
            capabilityReads++;
            return structuredClone(capability);
        },
        resolveDecisionProviderBindings: async models => Object.fromEntries(models.map(model => [model, {
            providerInstanceId: "00000000-0000-4000-8000-000000000001",
            providerName: model.slice(0, model.indexOf(":")),
            providerTypeId: "foundry-wif",
            modelQualified: model,
        }])),
    } : {}) };    const session = randomUUID();
    await catalog.createSession(session, { owner: OWNER, ...rootBinding() });
    const name = options.name ?? "build-watch";
    const yaml = options.yaml ?? yamlOf(DOC);
    const saved = (await saveSessionWorkflowDefinition(host, { ownerSessionId: session, name, yaml, expected: null,
        actor: { kind: "session", sessionId: session }, operationId: `save-${randomUUID()}`, by: "session" })).receipt;
    expect(saved.valid, JSON.stringify(saved.diagnostics)).toBe(true);
    const tool = (args, toolCallId = randomUUID(), testWait = { waitMs: 90_000, pollMs: 50, graceMs: 10_000 }, binding = null) =>
        workflowDefinitionFromTool({ name, ...args }, { callerSessionId: session, host, toolCallId, owner: OWNER, binding: async () => binding, testWait })
            .then(text => JSON.parse(text));
    return {
        catalog, store, client, notices, host, session, saved, tool, dispatches,
        capabilityReads: () => capabilityReads,
        setDecisionCapability(value) { capability = value; },
        async stop() {
            await runtime.shutdown(100);
            await catalog.close();
        },
    };
}

describe("an agent's test of a revision, on request (stage 2.2)", () => {
    it("a mocked Decision test persists its admitted model and feeds the raw fixture through the production parser and policy without provider work", { timeout: TIMEOUT }, async () => {
        const name = "mocked-decision-admission";
        const yaml = decisionWorkflowYaml(name);
        const question = compileWorkflow(yaml).ir.nodes.route.question;
        const providerCalls = [];
        const h = await harness(getEnv(), {
            name, yaml, decisionCapability: AVAILABLE_DECISION,
            decisionNodes: {
                providerStore: {
                    checkDecision: async (_run, modelQualified, providerInstanceId) => {
                        providerCalls.push("budget");
                        return {
                            verdict: "clear", providerName: "stub", modelQualified, exempt: false,
                            providerInstanceId: providerInstanceId ?? "00000000-0000-4000-8000-000000000001",
                            providerTypeId: "foundry-wif", providerClass: "shared", providerOwnerUserId: null,
                            providerUpdatedAt: "2026-11-20T00:00:00+00:00", ownerUserId: null,
                        };
                    },
                },
                providerFor: async () => { providerCalls.push("provider"); return null; },
            },
        });
        const raw = { answers: { decision: { type: "choice", choice: "keep", probabilities: { keep: 0.93, stop: 0.07 } } },
            usage: { input_tokens: 41, output_tokens: 4 } };
        const fixture = [{ operation: "decision", state: "route", response: { kind: "success", value: raw } }];
        try {
            const cases = [
                { label: "Cluster Decision Default", args: {}, model: DECISION_DEFAULT },
                { label: "legacy Decision override", args: { agent_models: { route: { model: DECISION_OVERRIDE } } }, model: DECISION_OVERRIDE },
                { label: "Decision alias override", args: { decision_models: { route: { model: DECISION_OVERRIDE } } }, model: DECISION_OVERRIDE },
            ];
            for (const item of cases) {
                const report = await h.tool({ operation: "test", fixtures: fixture, ...item.args });
                expect(report, `${item.label}: ${JSON.stringify(report)}`).toMatchObject({
                    ok: true, status: "passed", run: { status: "completed", outcome: "succeeded", terminalState: "done" }, firstError: null,
                });
                expect(report.answeredCalls).toContainEqual({ call: "Decision step route", by: "prepared answer" });
                const run = await h.store.readRun(report.runId);
                expect(readWorkflowAgentModels(run.agentModels), item.label).toEqual({ route: { model: item.model } });
                const route = report.path.find(step => step.step === "route");
                expect(JSON.parse(route.output), item.label).toEqual(applyDecisionPolicy({ question,
                    answer: { questionType: "choice", selection: "keep", probabilities: { keep: 0.93, stop: 0.07 } }, model: item.model }));
                const interceptions = await h.store.listInterceptions(report.runId, 20);
                expect(interceptions, item.label).toEqual([expect.objectContaining({
                    operation: "decision", state: "responded", response: expect.objectContaining({ kind: "success", disposition: "fixture" }),
                })]);
            }
            expect(providerCalls).toEqual([]);
            // Both live start surfaces reach the real Decision admission hooks; the provider stub stops before inference.
            const actor = { kind: "system", name: "decision-instrumentation-control" };
            const starts = [];
            for (const operation of ["publish_and_start", "start"]) {
                const id = randomUUID();
                const { receipt: saved } = await createWorkflow(h.host, {
                    workflowSessionId: id, parentSessionId: h.session, owner: OWNER, yaml, actor, operationId: randomUUID(),
                    publish: operation === "start",
                });
                const command = { operation, definitionHash: saved.yamlSha256, inputs: {}, notifyParent: false,
                    ...(operation === "publish_and_start" ? { expectedRevision: 1 } : {}) };
                const context = { actor, operationId: randomUUID() };
                const { receipt } = await applyWorkflowUpdate(h.host, id, command, context);
                expect((await h.client.waitForOrchestration(receipt.run.controllerInstanceId, 30_000)).status).toBe("Completed");
                starts.push({ id, command, context, receipt });
            }
            expect(providerCalls).toEqual(["budget", "provider", "budget", "provider"]);
            const dispatches = h.dispatches.slice(), reads = h.capabilityReads();
            h.setDecisionCapability(UNSET_DECISION);
            for (const { id, command, context, receipt } of starts) {
                expect(await applyWorkflowUpdate(h.host, id, command, context)).toEqual({ receipt, replayed: true });
                await expect(applyWorkflowUpdate(h.host, id, { ...command, notifyParent: true }, context))
                    .rejects.toMatchObject({ code: "OPERATION_CONFLICT" });
            }
            expect(h.dispatches).toEqual(dispatches);
            expect(h.capabilityReads()).toBe(reads);
            expect(providerCalls).toEqual(["budget", "provider", "budget", "provider"]);
        } finally { await h.stop(); }
    });

    it("the workflow_definition test surface replays an admitted Decision test before current admission or dispatch", { timeout: TIMEOUT }, async () => {
        const name = "decision-test-replay";
        const h = await harness(getEnv(), { name, yaml: decisionWorkflowYaml(name), decisionCapability: AVAILABLE_DECISION });
        const operation = randomUUID();
        const fixture = [{ operation: "decision", state: "route", response: { kind: "success", value: {
            answers: { decision: { type: "choice", choice: "keep", probabilities: { keep: 1, stop: 0 } } },
            usage: { input_tokens: 1, output_tokens: 1 },
        } } }];
        const args = { operation: "test", fixtures: fixture };
        try {
            const beforeFresh = h.capabilityReads();
            const first = await h.tool(args, operation);
            expect(first).toMatchObject({ ok: true, status: "passed", runId: expect.any(String), testId: expect.any(String) });
            expect(h.capabilityReads()).toBeGreaterThan(beforeFresh);
            expect(h.dispatches).toHaveLength(1);
            expect(readWorkflowAgentModels((await h.store.readRun(first.runId)).agentModels)).toEqual({ route: { model: DECISION_DEFAULT } });
            h.setDecisionCapability({ ...AVAILABLE_DECISION, defaultModel: DECISION_OVERRIDE });
            const fresh = await h.tool(args);
            expect(fresh).toMatchObject({ ok: true, status: "passed" });
            expect(fresh.runId).not.toBe(first.runId);
            expect(readWorkflowAgentModels((await h.store.readRun(fresh.runId)).agentModels)).toEqual({ route: { model: DECISION_OVERRIDE } });
            const benches = await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId);
            const runs = await h.store.listRuns(first.testId);
            const reads = h.capabilityReads(), dispatchCount = h.dispatches.length;

            const changedDefault = await h.tool(args, operation);
            expect(changedDefault).toMatchObject({ ok: true, status: "passed", runId: first.runId, testId: first.testId });
            h.setDecisionCapability(UNSET_DECISION);
            const revoked = await h.tool(args, operation);
            expect(revoked).toMatchObject({ ok: true, status: "passed", runId: first.runId, testId: first.testId });
            expect(readWorkflowAgentModels((await h.store.readRun(first.runId)).agentModels)).toEqual({ route: { model: DECISION_DEFAULT } });
            expect(await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId)).toEqual(benches);
            expect(await h.store.listRuns(first.testId)).toEqual(runs);

            for (const changed of [
                { ...args, inputs: { changed: true } },
                { ...args, vars: { changed: true } },
                { ...args, fixtures: [] },
                { ...args, agent_models: { route: { model: DECISION_OVERRIDE } } },
            ]) {
                expect(await h.tool(changed, operation)).toMatchObject({ ok: false, error: { code: "OPERATION_CONFLICT" } });
            }
            for (const changed of [{ ...args, revision: 2 }, { ...args, name: "another-test" }, { ...args, expect: "failed" }]) {
                expect(await h.tool(changed, operation)).toMatchObject({ ok: false, error: { code: "WORKFLOW_EXISTS" } });
            }
            expect(h.capabilityReads()).toBe(reads);
            expect(h.dispatches).toHaveLength(dispatchCount);
            expect(await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId)).toEqual(benches);
            expect(await h.store.listRuns(first.testId)).toEqual(runs);
        } finally {
            await h.stop();
        }
    });

    it("a stored bench without a run still observes the scripts gate and normal retention", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        const operation = randomUUID();
        const args = { operation: "test", fixtures: FIXTURES };
        let fail = true, retirements = 0;
        const definitions = h.store.sessionDefinitions;
        h.host.store = new Proxy(h.store, { get(target, property) {
            if (property === "startTest" && fail) return async () => { throw new Error("interrupted before test run"); };
            if (property === "sessionDefinitions") return new Proxy(definitions, { get(inner, name) {
                if (name === "retireTests") return async (...params) => { retirements++; return inner.retireTests(...params); };
                return typeof inner[name] === "function" ? inner[name].bind(inner) : inner[name];
            } });
            return typeof target[property] === "function" ? target[property].bind(target) : target[property];
        } });
        try {
            const interrupted = await h.tool(args, operation);
            expect(interrupted.error?.message).toContain("interrupted before test run");
            expect(h.dispatches).toHaveLength(0);
            expect(retirements).toBe(0);
            fail = false;
            h.host.scripts = false;
            expect(await h.tool(args, operation)).toMatchObject({ ok: false, error: { code: "WORKFLOW_SCRIPTS_DISABLED" } });
            expect(h.dispatches).toHaveLength(0);
            h.host.scripts = true;
            expect(await h.tool(args, operation)).toMatchObject({ ok: true, status: "passed" });
            expect(h.dispatches).toHaveLength(1);
            expect(retirements).toBe(1);
        } finally { await h.stop(); }
    });

    it("a mocked Decision test refuses when the Cluster Decision Default is unavailable before admitting a test bench", { timeout: TIMEOUT }, async () => {
        const name = "mocked-decision-unavailable";
        const h = await harness(getEnv(), { name, yaml: decisionWorkflowYaml(name), decisionCapability: AVAILABLE_DECISION });
        try {
            h.setDecisionCapability(UNSET_DECISION);
            const answer = await h.tool({ operation: "test", fixtures: [{ operation: "decision", state: "route",
                response: { kind: "success", value: { answers: { decision: { type: "choice", choice: "keep",
                    probabilities: { keep: 1, stop: 0 } } } } } }] });
            expect(answer).toMatchObject({ ok: false, error: { code: "WORKFLOW_DECISION_MODEL_UNAVAILABLE" } });
            expect(answer.error.message).toMatch(/eligible cluster decision default/i);
            expect(answer.error.message).toMatch(/admin settings/i);
            expect(await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId)).toEqual([]);
        } finally { await h.stop(); }
    });

    it("a mocked test still refuses Agent model choices rather than treating them as Decision defaults", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const answer = await h.tool({ operation: "test", fixtures: FIXTURES,
                agent_models: { summarize: { model: "chat:test", reasoning_effort: "low" } } });
            expect(answer).toMatchObject({ ok: false, error: { code: "AGENT_MODELS_INVALID" } });
            expect(answer.error.message).toMatch(/mocked test spawns no Agent/i);
            expect(await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId)).toEqual([]);
        } finally { await h.stop(); }
    });

    it("D8: a script's canvas calls are ordinary tool calls in a test, checked as a live run checks them; concurrent calls name the sequential fix", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            let revision = 1;
            const saveSource = async source => {
                const doc = { ...DOC, states: { ...DOC.states, poll: { ...DOC.states.poll, source } } };
                await saveSessionWorkflowDefinition(h.host, { ownerSessionId: h.session, name: "build-watch", yaml: yamlOf(doc),
                    expected: { definitionId: h.saved.definitionId, revision }, actor: { kind: "session", sessionId: h.session },
                    operationId: randomUUID(), by: "session" });
                revision += 1;
                return revision;
            };
            // The testing session holds update_canvas, as an agent does (its grant captures the system canvas tools).
            const holds = { policy: "node-parent-tools-v1", parentSessionId: h.session, owner: OWNER, config: {},
                capabilities: { revision: 0, selections: [] }, tools: ["read_build", "update_canvas"].map(name => ({ name, schemaHash: "h" })),
                sourceRevisions: {}, excludedTools: [], boundAgentFingerprint: "fixture" };
            const canvasFixture = { tool: "update_canvas", response: { kind: "success", value: {} } };
            const testOf = (rev, binding = holds) => h.tool({ operation: "test", revision: rev, fixtures: [canvasFixture, ...FIXTURES] },
                randomUUID(), undefined, binding);

            const named = await saveSource('await callTool("update_canvas", { session_id: "parent", patch: {} }); await setResult("green", {});');
            const answered = await testOf(named);
            expect(answered, JSON.stringify(answered)).toMatchObject({ status: "passed", run: { outcome: "succeeded" }, firstError: null });
            expect(answered.answeredCalls).toContainEqual({ call: expect.stringContaining("update_canvas"), by: "prepared answer" });
            expect(answered.needsToolAtRunTime).toEqual([]);
            // A session without update_canvas is told that a run needs it.
            const lacking = await testOf(named, null);
            expect(lacking, JSON.stringify(lacking)).toMatchObject({ status: "passed" });
            expect((lacking.needsToolAtRunTime ?? []).map(item => item.tool)).toContain("update_canvas");
            // The test draws nothing on the session.
            const events = await h.catalog.getSessionEvents(h.session, 0, 500);
            expect(events.filter(event => event.eventType.startsWith("session.canvas"))).toEqual([]);

            const unnamed = await testOf(await saveSource('await callTool("update_canvas", { data: {} }); await setResult("green", {});'));
            expect(unnamed, JSON.stringify(unnamed)).toMatchObject({ status: "failed", firstError: { step: "poll" } });
            expect(unnamed.firstError.words).toContain("must name a canvas");

            const slot = await testOf(await saveSource('await callTool("update_canvas", { session_id: "parent", slot: 11, data: {} }); await setResult("green", {});'));
            expect(slot, JSON.stringify(slot)).toMatchObject({ status: "failed", firstError: { step: "poll" } });
            expect(slot.firstError.words).toContain("slot must be an integer 1-10");

            // A namespaced canvas name is refused with M4 even when a fixture would answer it, as Start and a live run refuse it.
            const namespacedFixture = { tool: "x/draw_canvas", response: { kind: "success", value: {} } };
            const namespaced = await h.tool({ operation: "test", fixtures: [namespacedFixture, ...FIXTURES],
                revision: await saveSource('await callTool("x/draw_canvas", { session_id: "parent", html: "" }); await setResult("green", {});') },
            randomUUID(), undefined, holds);
            expect(namespaced, JSON.stringify(namespaced)).toMatchObject({ status: "failed", firstError: { step: "poll" } });
            expect(namespaced.firstError.words).toContain("Canvas tool 'x/draw_canvas' cannot run in a Workflow script.");

            const parallel = { ...DOC, states: { ...DOC.states, poll: { ...DOC.states.poll,
                source: 'await Promise.all([callTool("read_build", { buildId: 7 }), callTool("read_build", { buildId: 8 })]); await setResult("green", {});' } } };
            await saveSessionWorkflowDefinition(h.host, { ownerSessionId: h.session, name: "build-watch", yaml: yamlOf(parallel),
                expected: { definitionId: h.saved.definitionId, revision }, actor: { kind: "session", sessionId: h.session },
                operationId: randomUUID(), by: "session" });
            const concurrent = await h.tool({ operation: "test", revision: revision + 1, fixtures: FIXTURES });
            expect(concurrent, JSON.stringify(concurrent)).toMatchObject({ status: "failed", firstError: { step: "poll" } });
            expect(concurrent.firstError.words).toContain("Await each callTool call one at a time");
        } finally { await h.stop(); }
    });

    it("Amendment 6: a test refuses every namespaced canvas name, and bare publish_canvas_app and find_canvas_app, with M4 even when a fixture would answer it, as Start and a live run do", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const script = ["draw_canvas", "update_canvas", "show_canvas", "read_canvas", "canvas_kv"];
            const refusedBare = ["publish_canvas_app", "find_canvas_app"];
            // The testing session holds the five bare canvas tools, as an agent does.
            const holds = { policy: "node-parent-tools-v1", parentSessionId: h.session, owner: OWNER, config: {},
                capabilities: { revision: 0, selections: [] }, tools: ["read_build", ...script].map(name => ({ name, schemaHash: "h" })),
                sourceRevisions: {}, excludedTools: [], boundAgentFingerprint: "fixture" };
            // An old stored grant that still holds the two refused bare tools.
            const stale = { ...holds, tools: [...holds.tools, ...refusedBare.map(name => ({ name, schemaHash: "h" }))] };
            let revision = 1;
            const cases = [...script, ...refusedBare].map(name => [`x/${name}`, holds]).concat([["functions.update_canvas", holds]])
                .concat(refusedBare.flatMap(name => [[name, holds], [name, stale]]));
            expect(cases).toHaveLength(12);
            for (const [form, binding] of cases) {
                const label = binding === stale ? `${form} with an old grant` : form;
                const source = `await callTool(${JSON.stringify(form)}, { session_id: "parent", html: "" }); await setResult("green", {});`;
                const doc = { ...DOC, states: { ...DOC.states, poll: { ...DOC.states.poll, source } } };
                await saveSessionWorkflowDefinition(h.host, { ownerSessionId: h.session, name: "build-watch", yaml: yamlOf(doc),
                    expected: { definitionId: h.saved.definitionId, revision }, actor: { kind: "session", sessionId: h.session },
                    operationId: randomUUID(), by: "session" });
                revision += 1;
                const report = await h.tool({ operation: "test", revision,
                    fixtures: [{ tool: form, response: { kind: "success", value: {} } }, ...FIXTURES] }, randomUUID(), undefined, binding);
                expect(report, JSON.stringify(report)).toMatchObject({ status: "failed", firstError: { step: "poll" } });
                expect(report.firstError.words, label).toBe(`the script stopped with an error: Canvas tool '${form}' cannot run in a Workflow script.`);
                expect(report.answeredCalls, label).toEqual([]);
            }
        } finally { await h.stop(); }
    });

    it("runs the revision to its end with prepared answers; its wait passes at once; the report says passed; the bench is hidden", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        const mgmt = await createManagementClient(getEnv());
        try {
            const report = await h.tool({ operation: "test", fixtures: FIXTURES });
            expect(report.ok, JSON.stringify(report)).toBe(true);
            expect(report).toMatchObject({ operation: "test", status: "passed", name: "build-watch", revision: 1, definitionId: h.saved.definitionId,
                run: { status: "completed", outcome: "succeeded", terminalState: "done" }, firstError: null, unanswered: null });
            expect(report.path.map(item => [item.step, item.outcome, item.mocked])).toEqual([
                ["poll", "green", false], ["summarize", "done", true], ["hold", "elapsed", false], ["done", "succeeded", false]]);
            expect(report.answeredCalls).toEqual([{ call: "tool call read_build in step poll", by: "prepared answer" },
                { call: "agent step summarize", by: "prepared answer" }]);
            // The hour's wait passed on the virtual clock, at once.
            expect(report.waitedVirtualSeconds).toBeGreaterThanOrEqual(3600);
            expect(report.tookSeconds).toBeLessThan(120);
            expect(report.notice).toMatch(/scripts run normally/);

            // The bench: a service session under the session; no Workflow of the definition; no session list shows it.
            const bench = await h.catalog.getSession(report.testId);
            expect(bench).toMatchObject({ parentSessionId: h.session, sessionKind: "workflow", serviceKind: "workflow-test", serviceOf: null });
            const [view] = await listSessionWorkflowDefinitions(h.host, h.session);
            expect(view.workflows).toEqual([]);
            expect(view.revisions.find(item => item.revision === 1).lastTest).toMatchObject({ testId: report.testId, verdict: "passed" });
            const listed = [
                ...(await mgmt.listSessions()).map(row => row.sessionId),
                ...(await mgmt.listSessionsPage({ limit: 200 })).sessions.map(row => row.sessionId),
            ];
            expect(listed).toContain(h.session);
            expect(listed).not.toContain(report.testId);
            // The session was told nothing.
            expect(h.notices).toEqual([]);
        } finally {
            await mgmt.stop();
            await h.stop();
        }
    });

    it("a call with no prepared answer fails the test, which names it; its run is canceled; nobody is told", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            // No answer for the agent step.
            const report = await h.tool({ operation: "test", fixtures: [FIXTURES[0]] });
            expect(report, JSON.stringify(report)).toMatchObject({ status: "failed", unanswered: { call: "agent step summarize" }, run: { status: "cancelled" } });
            // Coordinator 22:05Z: the report says the shape the missing answer needs, and the step's first error is the cancel's reason.
            const agentShape = 'An agent step\'s answer is { kind: "success", value: { outcome: "done", output: <its output, as its outputSchema says> } }. '
                + 'A failure is { kind: "error", value: { code: "execution_failed", message: "..." } } (code: a runtime error code).';
            expect(report.message).toBe("The test of build-watch revision 1 failed: no prepared answer for the agent step summarize. "
                + `Add a fixture for it (or fix the definition) and test again. ${agentShape}`);
            expect(report.firstError).toEqual({ step: "summarize", words: `no prepared answer for the agent step summarize. ${agentShape}` });
            // No answer for the tool call (another one's arguments are prepared: the exact match only).
            const tool = await h.tool({ operation: "test", fixtures: [{ tool: "read_build", arguments: { buildId: 8 }, response: { kind: "success", value: {} } }] });
            expect(tool, JSON.stringify(tool)).toMatchObject({ status: "failed", unanswered: { call: "tool call read_build in step poll", arguments: '{"buildId":7}' } });
            expect(h.notices).toEqual([]);
            const [view] = await listSessionWorkflowDefinitions(h.host, h.session);
            expect(view.revisions.find(item => item.revision === 1).lastTest).toMatchObject({ testId: tool.testId, verdict: "failed" });
        } finally {
            await h.stop();
        }
    });

    // Coordinator 22:05Z (Agent Smith smoke on TEST): a request step's fixture shaped as an agent's ({ outcome, output }) or as
    // the bare answer was refused silently, and the test then said "no prepared answer". A request step's answer is
    // { response } or { decline: { reason } }: the right shapes pass, a wrong one fails the test at once, saying why.
    it("a request step: { response } and { decline } pass; an answer shaped as an agent's fails at once with TEST_ANSWER_REFUSED", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const doc = {
                apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "security-check", version: "1.0.0" },
                initial: "security_review",
                schemas: {
                    Ask: { type: "object", required: ["q"], properties: { q: { type: "string" } }, additionalProperties: false },
                    Answer: { type: "object", required: ["approved"], properties: { approved: { type: "boolean" } }, additionalProperties: false },
                },
                contracts: { "Review@1": { schema: { $ref: "#/schemas/Ask" }, response: { schema: { $ref: "#/schemas/Answer" } } } },
                states: {
                    security_review: { type: "messaging", mode: "request", recipient: { parent: true }, contract: "Review@1", input: { q: "approve?" },
                        timeoutSeconds: 600, transition: { next: { responded: "approved", declined: "declined", timed_out: "declined", failure: "declined" } } },
                    approved: { type: "terminal", outcome: "succeeded" },
                    declined: { type: "terminal", outcome: "succeeded" },
                },
            };
            const saved = (await saveSessionWorkflowDefinition(h.host, { ownerSessionId: h.session, name: "security-check", yaml: yamlOf(doc), expected: null,
                actor: { kind: "session", sessionId: h.session }, operationId: `save-${randomUUID()}`, by: "session" })).receipt;
            expect(saved.valid, JSON.stringify(saved.diagnostics)).toBe(true);
            const fixture = value => [{ operation: "request", state: "security_review", response: { kind: "success", value } }];
            const responded = await h.tool({ operation: "test", name: "security-check", fixtures: fixture({ response: { approved: true } }) });
            expect(responded, JSON.stringify(responded)).toMatchObject({ status: "passed", run: { terminalState: "approved" }, refused: null, unanswered: null });
            const declined = await h.tool({ operation: "test", name: "security-check", fixtures: fixture({ decline: { reason: "not now" } }) });
            expect(declined, JSON.stringify(declined)).toMatchObject({ status: "passed", run: { terminalState: "declined" } });
            const misShaped = await h.tool({ operation: "test", name: "security-check", fixtures: fixture({ outcome: "responded", output: { approved: true } }) });
            expect(misShaped, JSON.stringify(misShaped)).toMatchObject({ status: "failed", unanswered: null, run: { status: "cancelled" },
                refused: { call: "request step security_review" } });
            expect(misShaped.refused.reason).toMatch(/^the prepared answer for the request step security_review was refused: A request's success response is \{ response \} or \{ decline: \{ reason \} \}\. A request step's answer is /);
            expect(misShaped.firstError).toEqual({ step: "security_review", words: misShaped.refused.reason });
            expect(misShaped.message).toMatch(/ Fix that fixture and test again\.$/);
            // It ended at once, not after the grace for an answer (10 s here).
            expect(misShaped.tookSeconds).toBeLessThan(10);
            expect(h.notices).toEqual([]);
        } finally {
            await h.stop();
        }
    });

    it("a test still running when the wait ends answers with its id; test_id reads it to its end; tests beyond the newest 5 are deleted", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const first = await h.tool({ operation: "test", fixtures: FIXTURES }, randomUUID(), { waitMs: 0, pollMs: 50, graceMs: 10_000 });
            expect(first, JSON.stringify(first)).toMatchObject({ status: "running" });
            expect(first.message).toContain(`test_id ${first.testId}`);
            const read = await h.tool({ operation: "test", test_id: first.testId });
            expect(read, JSON.stringify(read)).toMatchObject({ status: "passed", testId: first.testId });
            // Another session's test id is not this session's.
            const other = randomUUID();
            await h.catalog.createSession(other, { owner: OWNER, ...rootBinding() });
            const foreign = JSON.parse(await workflowDefinitionFromTool({ operation: "test", test_id: first.testId },
                { callerSessionId: other, host: h.host, toolCallId: "x", owner: OWNER, binding: async () => null }));
            expect(foreign.error.code).toBe("TEST_NOT_FOUND");
            // Retention: after more tests, only the newest WORKFLOW_DEFINITION_TESTS_KEPT remain (the first one is deleted).
            for (let index = 0; index < WORKFLOW_DEFINITION_TESTS_KEPT; index += 1) {
                expect((await h.tool({ operation: "test", fixtures: FIXTURES })).status).toBe("passed");
            }
            // S2RT-F8: the newest five ended tests, no more. Retention runs again when a test ends, in the controller, after
            // the run has its result: the answer above can come first. Wait for that step, not for a time.
            const until = Date.now() + 15_000;
            let tests = await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId);
            while (tests.length > WORKFLOW_DEFINITION_TESTS_KEPT && Date.now() < until) {
                await new Promise(resolve => setTimeout(resolve, 200));
                tests = await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId);
            }
            expect(tests.length).toBeLessThanOrEqual(WORKFLOW_DEFINITION_TESTS_KEPT);
            // A definition's tests are found by its id in the bench's creation config, whatever the id's form: an imported
            // stage 1 definition's id is not a uuid (migration 0107: 'imported-<md5>'), and listing its tests reads nothing
            // else (e26fbc12 run: a uuid column compared with the id as text failed every definition read).
            expect(await h.store.sessionDefinitions.listTests(h.session, `imported-${"0".repeat(32)}`)).toEqual([]);
            expect(tests.map(item => item.testId)).not.toContain(first.testId);
            expect((await h.catalog.getSession(first.testId))?.deletedAt ?? "deleted").toBeTruthy();
        } finally {
            await h.stop();
        }
    });

    // Stage 2 review S2RT-F8: six tests overlap (each still running when the next starts), then all end, read by their ids,
    // with no seventh test started: the definition keeps the newest five ended tests.
    it("S2RT-F8: six overlapping tests that all end keep the newest five, with no later test started", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const running = [];
            for (let index = 0; index < WORKFLOW_DEFINITION_TESTS_KEPT + 1; index += 1) {
                const started = await h.tool({ operation: "test", fixtures: FIXTURES }, randomUUID(), { waitMs: 0, pollMs: 50, graceMs: 10_000 });
                expect(started.status, JSON.stringify(started)).toBe("running");
                running.push(started.testId);
            }
            for (const testId of running) expect((await h.tool({ operation: "test", test_id: testId })).status).toBe("passed");
            const until = Date.now() + 15_000;
            let kept = await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId);
            while (kept.length > WORKFLOW_DEFINITION_TESTS_KEPT && Date.now() < until) {
                await new Promise(resolve => setTimeout(resolve, 200));
                kept = await h.store.sessionDefinitions.listTests(h.session, h.saved.definitionId);
            }
            expect(kept.map(item => item.verdict)).toEqual(Array(WORKFLOW_DEFINITION_TESTS_KEPT).fill("passed"));
            expect(kept.map(item => item.testId)).not.toContain(running[0]);
        } finally {
            await h.stop();
        }
    });

    // Stage 2 review S2RT-F6: a session's hidden tests follow its lifetime and its definition's.
    it("S2RT-F6: a running test ends when its session is canceled or its definition deleted; no test is made for an ended or deleted session", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const runOfTest = async (testId) => (await h.store.listRuns(testId, 5))[0] ?? null;
            // A test held at its hour's wait (nobody advances its clock), then the session is canceled: its run ends, its report stays.
            const held = await h.tool({ operation: "test", fixtures: FIXTURES }, randomUUID(), { waitMs: 0, pollMs: 50, graceMs: 10_000 });
            expect(held.status).toBe("running");
            // A second definition's test, held too, then that definition is deleted.
            const other = (await saveSessionWorkflowDefinition(h.host, { ownerSessionId: h.session, name: "other-watch",
                yaml: yamlOf({ ...DOC, metadata: { name: "other-watch", version: "1.0.0" } }), expected: null, actor: { kind: "session", sessionId: h.session },
                operationId: `save-${randomUUID()}`, by: "session" })).receipt;
            const otherTest = await h.tool({ operation: "test", name: "other-watch", fixtures: FIXTURES }, randomUUID(), { waitMs: 0, pollMs: 50, graceMs: 10_000 });
            expect(otherTest.status, JSON.stringify(otherTest)).toBe("running");
            await h.store.sessionDefinitions.deleteDefinition({ ownerSessionId: h.session, definitionId: other.definitionId, actor: { kind: "user", provider: "test", subject: "ada" },
                operationId: `delete-${randomUUID()}`, requestSha256: "x" });
            expect(await runOfTest(otherTest.testId)).toMatchObject({ status: "cancelled", mode: "test" });
            expect((await h.catalog.getSession(otherTest.testId)).deletedAt ?? null).toBe(null);
            await h.catalog.updateSession(h.session, { state: "cancelled" });
            expect(await runOfTest(held.testId)).toMatchObject({ status: "cancelled", mode: "test" });
            expect((await h.store.sessionDefinitions.listTests(h.session)).map(item => [item.testId, item.verdict]))
                .toEqual(expect.arrayContaining([[held.testId, "failed"], [otherTest.testId, "failed"]]));
            // An ended session makes no new test (its definition is still live), and nothing is claimed.
            const before = (await h.store.sessionDefinitions.listTests(h.session)).length;
            const ended = await h.tool({ operation: "test", fixtures: FIXTURES });
            expect(ended.error?.code, JSON.stringify(ended)).toBe("SESSION_NOT_LIVE");
            expect((await h.store.sessionDefinitions.listTests(h.session)).length).toBe(before);
        } finally {
            await h.stop();
        }
    });

    // A paused hidden test: deleting its definition ends it. endDefinitionTests cancelled the run but left paused_from set,
    // which the 0091 check workflow_runs_paused_from refuses, so the deletion failed (found with the lock-order test, at ea596f23).
    it("a definition deleted while its hidden test's run is paused: the deletion succeeds, the run is canceled with no paused_from, its report stays", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await harness(env);
        const direct = new pg.Pool({ connectionString: env.store, max: 1 });
        try {
            const held = await h.tool({ operation: "test", fixtures: FIXTURES }, randomUUID(), { waitMs: 0, pollMs: 50, graceMs: 10_000 });
            expect(held.status, JSON.stringify(held)).toBe("running");
            const [run] = await h.store.listRuns(held.testId, 5);
            // Paused as a pause leaves it: paused_from is the status it was paused from (0091).
            await direct.query(`UPDATE "${env.cmsSchema}".workflow_runs SET status = 'paused', paused_from = status WHERE run_id = $1`, [run.runId]);
            expect((await h.store.readRun(run.runId)).status).toBe("paused");
            await h.store.sessionDefinitions.deleteDefinition({ ownerSessionId: h.session, definitionId: h.saved.definitionId, actor: { kind: "user", provider: "test", subject: "ada" },
                operationId: `delete-${randomUUID()}`, requestSha256: "x" });
            const { rows } = await direct.query(`SELECT status, paused_from, mode FROM "${env.cmsSchema}".workflow_runs WHERE run_id = $1`, [run.runId]);
            expect(rows).toEqual([{ status: "cancelled", paused_from: null, mode: "test" }]);
            expect((await h.store.sessionDefinitions.listTests(h.session)).map(item => [item.testId, item.verdict])).toEqual(expect.arrayContaining([[held.testId, "failed"]]));
        } finally {
            await direct.end();
            await h.stop();
        }
    });

    it("refuses a revision with errors, and on a host that runs no scripts a revision with a script node, before anything is made", { timeout: TIMEOUT }, async () => {
        const h = await harness(getEnv());
        try {
            const scriptsOff = JSON.parse(await workflowDefinitionFromTool({ operation: "test", name: "build-watch", fixtures: FIXTURES },
                { callerSessionId: h.session, host: { ...h.host, scripts: false }, toolCallId: "off", owner: OWNER, binding: async () => null }));
            expect(scriptsOff.error.code).toBe("WORKFLOW_SCRIPTS_DISABLED");
            expect(scriptsOff.error.message).toMatch(/Nothing was tested\.$/);
            expect(await h.store.sessionDefinitions.listTests(h.session)).toEqual([]);
            await saveSessionWorkflowDefinition(h.host, { ownerSessionId: h.session, name: "build-watch", yaml: yamlOf({ ...DOC, initial: "nowhere" }),
                expected: { definitionId: h.saved.definitionId, revision: 1 }, actor: { kind: "session", sessionId: h.session }, operationId: `save-${randomUUID()}`, by: "session" });
            const broken = await h.tool({ operation: "test", revision: 2, fixtures: FIXTURES });
            expect(broken.error.code).toBe("DEFINITION_INVALID");
            expect(broken.error.message).toMatch(/Revision 2 of build-watch has errors, so it cannot be tested\. Nothing was tested\.$/);
            // Without a revision: the newest valid one (1).
            expect((await h.tool({ operation: "test", fixtures: FIXTURES })).revision).toBe(1);
        } finally {
            await h.stop();
        }
    });
});
