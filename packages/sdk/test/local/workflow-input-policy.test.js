/**
 * Workflow agent states: human input and depth in an agent state's
 * subtree (design 03 human-input denial and depth; R12 to R14, R16): the
 * Workflow controller creates agent states' children.
 *
 * - The store's lineage read: levels from the session rows (deleted rows
 *   included), the nearest agent state's child with its workflow and
 *   controlling agent, and no level for a cyclic or broken lineage.
 * - The SDK chokepoints every transport reaches (the portal and
 *   MCP direct modes through the management client and the client session):
 *   a person's prompt, answer, steer, custom event, canvas write and
 *   workspace command to a session in an agent state's subtree are refused
 *   with 403 WORKFLOW_HUMAN_INPUT_DENIED before anything is queued; an
 *   agent-stamped one, and anything to an ordinary session, is not refused by
 *   this policy; getWorkflowInputPolicy reports it.
 * - Real frozen 1.0.83 and live 1.0.84 turns (runTurnV5/runTurnV6):
 *   an agent state's child gets the completion bridge
 *   and the ask_user refusal flag and completes its state through the real
 *   tool path; a session outside every agent state gets neither. The session
 *   manager is given the flags it declares the model's tools from (every
 *   turn workflowMilestoneTurn; only an agent state's own child
 *   workflowAgentChild, which declares complete_workflow_node). The child
 *   of a real-agent test run's agent state also gets the test's tool
 *   interception (design 05 agent mode real): its framework tool call is
 *   recorded and answered by the test's fixture, and a call after its state
 *   was decided is refused; a live run's child does not get it.
 *
 * The model is scripted; no portal process runs here (the portal's access
 * response is web/test/workflow-input-runtime.test.mjs).
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createManagementClient, PilotSwarmClient } from "../helpers/local-workers.js";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson } from "../../src/workflow/json.ts";
import { WORKFLOW_HUMAN_INPUT_DENIED } from "../../src/workflow/input-policy.ts";
import { WORKFLOW_CONTROLLER_VERSION, workflowLiveControllerInstanceId, workflowTestControllerInstanceId } from "../../src/workflow/runtime.ts";
import { parseTestFixtures } from "../../src/workflow/test-mode.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";
import { openWorkflowStore } from "../helpers/workflow-request-fixture.js";
import { INTAKE_NATIVE_VARIANTS, INTAKE_NATIVE_TIMEOUT } from "../helpers/workflow-intake-native-fixture.js";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ACTOR = { kind: "system", name: "workflow-input-policy-test" };

const AGENT_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: reviewer, version: "1.0.0" }
initial: review
schemas:
  ReviewResult: { type: object, required: [verdict], properties: { verdict: { type: string } }, additionalProperties: false }
states:
  review:
    type: agent
    invoke: { prompt: "Review it." }
    outputSchema: { $ref: "#/schemas/ReviewResult" }
    timeoutSeconds: 3600
    transition: { next: { accepted: done, failure: failed } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;

/**
 * A workflow of `parent` with an agent state admitted pending whose child is
 * `childSessionId` (its invocation record, as the Workflow controller admits one).
 */
async function agentStateOf({ catalog, store }, parent, childSessionId, owner = null) {
    const compiled = compileWorkflow(AGENT_YAML);
    expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
    const workflowSessionId = randomUUID();
    const runId = randomUUID();
    expect(await catalog.createWorkflowSession(workflowSessionId, { parentSessionId: parent, owner,
        creationConfig: { workflow: { requestSha256: "input-policy" } } })).toEqual({ created: true });
    await store.createDefinition({
        workflowSessionId, parentSessionId: parent, notifyParent: false, yaml: AGENT_YAML, compiled, actor: ACTOR,
        operationId: "create", requestSha256: "input-policy", publish: true, title: "Workflow: reviewer",
        start: { runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId),
            inputsText: "{}", kvText: "{}", testAgentMode: null, controllerVersion: WORKFLOW_CONTROLLER_VERSION },
    });
    const nodeExecutionId = nodeExecutionIdFor(runId, "root", "review", 1);
    expect(await store.enterNode({
        runId, nodeExecutionId, scopeId: "root", nodeId: "review", ordinal: 1, nodeType: "agent", predecessorId: null, arrivalRoute: null,
        inputText: "null", kvRevision: 1, waitSeconds: null, immediate: null,
        agent: { childSessionId, controllingSessionId: parent, task: { source: "prompt", prompt: "Review it." }, outcomes: ["accepted"],
            outputSchema: "ReviewResult", timeoutSeconds: 3600 },
    })).toMatchObject({ admitted: true, inserted: true });
    return { workflowSessionId, runId, nodeExecutionId };
}

/**
 * A draft workflow of `parent` with a real-agent test run (agent mode real) whose agent state is admitted pending with its
 * child `childSessionId`, as the Workflow controller admits one; the test answers read_build { buildId: 7 } from a fixture.
 */
async function realTestAgentStateOf({ catalog, store }, parent, childSessionId) {
    const compiled = compileWorkflow(AGENT_YAML);
    expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
    const workflowSessionId = randomUUID();
    const runId = randomUUID();
    expect(await catalog.createWorkflowSession(workflowSessionId, { parentSessionId: parent, owner: null,
        creationConfig: { workflow: { requestSha256: "input-policy-test" } } })).toEqual({ created: true });
    await store.createDefinition({
        workflowSessionId, parentSessionId: parent, notifyParent: false, yaml: AGENT_YAML, compiled, actor: ACTOR,
        operationId: "create", requestSha256: "input-policy-test", publish: false, start: null, title: "Workflow: reviewer",
    });
    const fixtures = parseTestFixtures([{ tool: "read_build", arguments: { buildId: 7 }, response: { kind: "success", value: { state: "green" } } }]);
    await store.startTest({
        workflowSessionId, expectedRevision: 1, definitionHash: compiled.yamlSha256, operationId: "test-1", requestSha256: "input-policy-test",
        start: { runId, mode: "test", controllerInstanceId: workflowTestControllerInstanceId(runId), inputsText: "{}", kvText: "{}",
            testAgentMode: "real", controllerVersion: WORKFLOW_CONTROLLER_VERSION, fixturesText: canonicalJson(fixtures) },
    });
    const nodeExecutionId = nodeExecutionIdFor(runId, "root", "review", 1);
    expect(await store.enterNode({
        runId, nodeExecutionId, scopeId: "root", nodeId: "review", ordinal: 1, nodeType: "agent", predecessorId: null, arrivalRoute: null,
        inputText: "null", kvRevision: 1, waitSeconds: null, immediate: null,
        agent: { childSessionId, controllingSessionId: parent, task: { source: "prompt", prompt: "Review it." }, outcomes: ["accepted"],
            outputSchema: "ReviewResult", timeoutSeconds: 3600 },
    })).toMatchObject({ admitted: true, inserted: true });
    return { workflowSessionId, runId, nodeExecutionId };
}

async function denied(call, action) {
    let caught;
    try { await call(); } catch (error) { caught = error; }
    expect(caught?.code, caught?.message).toBe(WORKFLOW_HUMAN_INPUT_DENIED);
    expect(caught?.status).toBe(403);
    expect(caught?.details?.action).toBe(action);
    return caught;
}

/** The call fails or succeeds for any reason but this policy. */
async function notDenied(call) {
    let caught = null;
    try { await call(); } catch (error) { caught = error; }
    expect(caught?.code ?? null, caught?.message).not.toBe(WORKFLOW_HUMAN_INPUT_DENIED);
}

describe("workflow agent states: lineage and the human-input chokepoints", () => {
    it("reads a session's lineage from the stored rows: levels, the nearest agent state's child, deleted ancestors, broken chains", { timeout: TIMEOUT }, async () => {
        const h = await openWorkflowStore(getEnv());
        try {
            const P = randomUUID();
            await h.catalog.createSession(P, { ...rootBinding() });
            const C = randomUUID();
            const { workflowSessionId: W, nodeExecutionId } = await agentStateOf(h, P, C);
            await h.catalog.createSession(C, { parentSessionId: W });
            const G = randomUUID();
            await h.catalog.createSession(G, { parentSessionId: C });
            const G2 = randomUUID();
            await h.catalog.createSession(G2, { parentSessionId: G });
            const O = randomUUID();
            await h.catalog.createSession(O, { parentSessionId: P });
            const root = { childSessionId: C, nodeExecutionId, workflowSessionId: W, controllingSessionId: P };
            expect(await h.store.readWorkflowLineage(P)).toEqual({ sessionId: P, level: 0, hasWorkflow: false, agentRoot: null, deleted: false });
            expect(await h.store.readWorkflowLineage(W)).toEqual({ sessionId: W, level: 0, hasWorkflow: true, agentRoot: null, deleted: false });
            expect(await h.store.readWorkflowLineage(C)).toEqual({ sessionId: C, level: 0, hasWorkflow: true, agentRoot: { ...root, distance: 0 }, deleted: false });
            expect(await h.store.readWorkflowLineage(G)).toEqual({ sessionId: G, level: 1, hasWorkflow: true, agentRoot: { ...root, distance: 1 }, deleted: false });
            expect(await h.store.readWorkflowLineage(G2)).toEqual({ sessionId: G2, level: 2, hasWorkflow: true, agentRoot: { ...root, distance: 2 }, deleted: false });
            expect(await h.store.readWorkflowLineage(O)).toEqual({ sessionId: O, level: 1, hasWorkflow: false, agentRoot: null, deleted: false });
            expect(await h.store.readWorkflowLineage(randomUUID())).toBeNull();
            // A deleted ancestor still counts: its row is kept.
            await h.catalog.softDeleteSession(C);
            // Review DR2-001: the deleted session's own lineage says so (its turn runs no model); a descendant's does not.
            expect(await h.store.readWorkflowLineage(C)).toMatchObject({ sessionId: C, deleted: true });
            expect(await h.store.readWorkflowLineage(G)).toEqual({ sessionId: G, level: 1, hasWorkflow: true, agentRoot: { ...root, distance: 1 }, deleted: false });
            // A cycle or a missing parent has no level.
            const X = randomUUID();
            const Y = randomUUID();
            await h.catalog.createSession(X, { ...rootBinding() });
            await h.catalog.createSession(Y, { parentSessionId: X });
            await h.q("UPDATE SCHEMA.sessions SET parent_session_id = $2 WHERE session_id = $1", [X, Y]);
            expect(await h.store.readWorkflowLineage(X)).toEqual({ sessionId: X, level: null, hasWorkflow: false, agentRoot: null, deleted: false });
            const Z = randomUUID();
            await h.catalog.createSession(Z, { ...rootBinding() });
            await h.q("UPDATE SCHEMA.sessions SET parent_session_id = $2 WHERE session_id = $1", [Z, randomUUID()]);
            expect(await h.store.readWorkflowLineage(Z)).toEqual({ sessionId: Z, level: null, hasWorkflow: false, agentRoot: null, deleted: false });
        } finally {
            await h.stop();
        }
    });

    it("refuses a person's prompt, answer, steer, event, canvas write and workspace command to an agent state's subtree, at the SDK", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const h = await openWorkflowStore(env);
        const mgmt = await createManagementClient(env);
        const client = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema });
        await client.start();
        try {
            const owner = { provider: "test", subject: `input-${randomUUID()}` };
            const P = randomUUID();
            await h.catalog.createSession(P, { owner, ...rootBinding() });
            const C = randomUUID();
            const { workflowSessionId: W } = await agentStateOf(h, P, C, owner);
            await h.catalog.createSession(C, { parentSessionId: W, owner });
            const G = randomUUID();
            await h.catalog.createSession(G, { parentSessionId: C, owner });
            const O = randomUUID();
            await h.catalog.createSession(O, { parentSessionId: P, owner });
            const person = { kind: "user", provider: owner.provider, subject: owner.subject, display: "Owner", relation: "owner" };
            const agent = { kind: "agent", sessionId: P, display: "controlling parent agent" };
            const personPrincipal = { kind: "user", provider: owner.provider, subject: owner.subject, isAdmin: false };

            for (const target of [C, G]) {
                await denied(() => mgmt.sendMessage(target, "do something else", { sender: person }), "prompt");
                await denied(() => mgmt.sendMessage(target, "[canvas-action] {}", { sender: person }), "prompt");
                await denied(() => mgmt.sendAnswer(target, "yes", { sender: person }), "answer");
                await denied(() => mgmt.steerSessionTurn(target, { text: "go left", requestId: `steer-${target}`, caller: { sender: person } }), "steer");
                await denied(() => mgmt.writeCanvasKv(target, 1, personPrincipal, [{ op: "put", key: "app/x", value: 1 }]), "canvas");
                await denied(() => mgmt.setSessionWorkspace(target, { expectedRevision: 0, workspace: null }), "workspace");
                await denied(() => mgmt.retrySessionWorkspace(target), "workspace");
                const session = await client.resumeSession(target);
                await denied(() => session.send("hello"), "prompt");
                await denied(() => session.sendAndWait("hello", 1_000), "prompt");
                await denied(() => session.sendEvent("custom", { a: 1 }), "event");
                expect(await mgmt.getWorkflowInputPolicy(target)).toMatchObject({
                    canSendPrompt: false, canAnswer: false, canSteer: false, workflowSessionId: W, controllingSessionId: P });
            }
            // Nothing was queued or started for them.
            for (const target of [C, G]) expect((await client._getDuroxideClient().getStatus(`session-${target}`)).status).toBe("NotFound");
            // An agent-stamped message is not this policy's to refuse (it fails here only because no orchestration runs).
            await notDenied(() => mgmt.sendMessage(C, "focus on races", { sender: agent }));
            await notDenied(() => mgmt.steerSessionTurn(C, { text: "focus", requestId: "steer-agent", caller: { sender: agent } }));
            // An ordinary session keeps every path as before.
            await notDenied(() => mgmt.sendMessage(O, "hello", { sender: person }));
            await notDenied(() => mgmt.sendAnswer(O, "yes", { sender: person }));
            expect(await mgmt.getWorkflowInputPolicy(O)).toMatchObject({ canSendPrompt: true, canAnswer: true, canSteer: true, reason: null });
            expect(await mgmt.getWorkflowInputPolicy(P)).toMatchObject({ canSendPrompt: true });
        } finally {
            await client.stop();
            await mgmt.stop();
            await h.stop();
        }
    });
});

describe.each(INTAKE_NATIVE_VARIANTS)("workflow agent states: a real native $version turn ($turnName)", ({ turnName, intakeNativeCase }) => {
    it("gives an agent state's child the completion bridge and the ask_user refusal flag, and completes its state through them", { timeout: INTAKE_NATIVE_TIMEOUT }, async () => {
        const seen = [];
        const script = async (_call, _prompt, opts) => {
            const bridge = opts.controlToolBridge;
            seen.push({ subtree: bridge?.workflowAgentSubtree === true, complete: typeof bridge?.completeWorkflowNode === "function",
                milestone: bridge?.workflowMilestone === true, test: typeof bridge?.workflowTestToolCall === "function" });
            if (typeof bridge?.completeWorkflowNode === "function") {
                seen.at(-1).invalid = JSON.parse(await bridge.completeWorkflowNode({ outcome: "accepted", output: { verdict: 7 }, operation_id: "op-0" }));
                seen.at(-1).result = JSON.parse(await bridge.completeWorkflowNode({ outcome: "accepted", output: { verdict: "ok" }, operation_id: "op-1" }));
            }
            // The completion commits before the call returns (it then wakes the controller), so the test waits for this mark,
            // not only for the stored state, before it reads what the calls returned.
            seen.at(-1).finished = true;
            return { type: "completed", content: "done", events: [] };
        };
        await intakeNativeCase(getEnv(), "agent state child turn", script, {}, async h => {
            // The fixture's session becomes an agent state's child: a workflow of another parent admitted it.
            const P = randomUUID();
            await h.catalog.createSession(P, { ...rootBinding() });
            const { nodeExecutionId, runId } = await agentStateOf(h, P, h.sessionId);
            await h.start();
            await h.until(({ history }) => history.some(event => event.kind === "QueueSubscribed"), "the session waits for its messages");
            await h.say("start the review", "cm-agent-1");
            await h.until(async () => seen[0]?.finished === true && (await h.store.readNodeExecution(nodeExecutionId))?.state === "completed",
                "the turn completes the state");
            // A live run's child is not under a test: its tools are its own.
            expect(seen[0]).toMatchObject({ subtree: true, complete: true, milestone: true, test: false,
                invalid: { ok: false, error: { code: "OUTPUT_INVALID", attemptsLeft: 2 } },
                result: { ok: true, replayed: false, nodeExecutionId, runId, outcome: "accepted", kind: "result" } });
            expect(await h.store.readNodeExecution(nodeExecutionId)).toMatchObject({ outcome: "accepted", winner: "agent", output: { verdict: "ok" } });
            const turns = h.calls.filter(call => call.name === turnName && call.input?.sessionId === h.sessionId);
            expect(turns.length).toBeGreaterThanOrEqual(1);
            // The model is declared its tools from the config each turn gives the session manager (session-manager.ts): a request-capable
            // turn's milestone tools and respond_session_request, and an agent state's own child's complete_workflow_node. The
            // bridge alone is invisible to the model; the first real-worker run had it without the declaration.
            expect(h.sessionConfigs.length).toBeGreaterThanOrEqual(1);
            for (const config of h.sessionConfigs) expect(config).toMatchObject({ workflowMilestoneTurn: true, workflowAgentChild: true });
        });
    });

    it("gives a real-agent test's child the test's tool interception: a fixture answers its framework call, and a call after its state was decided is refused", { timeout: INTAKE_NATIVE_TIMEOUT }, async () => {
        const seen = [];
        const script = async (_call, _prompt, opts) => {
            const bridge = opts.controlToolBridge;
            const entry = { subtree: bridge?.workflowAgentSubtree === true, complete: typeof bridge?.completeWorkflowNode === "function",
                test: typeof bridge?.workflowTestToolCall === "function" };
            seen.push(entry);
            if (entry.test && entry.complete) {
                entry.answer = await bridge.workflowTestToolCall("read_build", { buildId: 7 });
                entry.result = JSON.parse(await bridge.completeWorkflowNode({ outcome: "accepted", output: { verdict: "ok" }, operation_id: "op-1" }));
                try { await bridge.workflowTestToolCall("read_build", { buildId: 7 }); entry.after = "ran"; }
                catch (error) { entry.after = error?.code ?? String(error?.message ?? error); }
            }
            // As above: the state is stored before the calls return, so the test waits for the script to finish.
            entry.finished = true;
            return { type: "completed", content: "done", events: [] };
        };
        await intakeNativeCase(getEnv(), "real-agent test child turn", script, {}, async h => {
            const P = randomUUID();
            await h.catalog.createSession(P, { ...rootBinding() });
            const { nodeExecutionId, runId } = await realTestAgentStateOf(h, P, h.sessionId);
            await h.start();
            await h.until(({ history }) => history.some(event => event.kind === "QueueSubscribed"), "the session waits for its messages");
            await h.say("start the review", "cm-real-agent-1");
            await h.until(async () => seen[0]?.finished === true && (await h.store.readNodeExecution(nodeExecutionId))?.state === "completed",
                "the turn completes the state");
            expect(seen[0]).toMatchObject({ subtree: true, complete: true, test: true, answer: { state: "green" },
                result: { ok: true, nodeExecutionId, runId, outcome: "accepted", kind: "result" }, after: "NODE_CLOSED" });
            expect(await h.store.readInterception(`${nodeExecutionId}/call-1`)).toMatchObject({ operation: "tool.call", tool: "read_build",
                state: "responded", response: { disposition: "fixture", value: { state: "green" } } });
            expect(await h.store.readInterception(`${nodeExecutionId}/call-2`)).toBeNull();
            expect(await h.store.readNodeExecution(nodeExecutionId)).toMatchObject({ outcome: "accepted", winner: "agent", output: { verdict: "ok" } });
            // A test run's agent state's own child is declared complete_workflow_node too (as above).
            expect(h.sessionConfigs.length).toBeGreaterThanOrEqual(1);
            for (const config of h.sessionConfigs) expect(config).toMatchObject({ workflowMilestoneTurn: true, workflowAgentChild: true });
        });
    });

    it("gives a session outside every agent state neither", { timeout: INTAKE_NATIVE_TIMEOUT }, async () => {
        const seen = [];
        const script = async (_call, _prompt, opts) => {
            const bridge = opts.controlToolBridge;
            seen.push({ subtree: bridge?.workflowAgentSubtree === true, complete: typeof bridge?.completeWorkflowNode === "function",
                respond: typeof bridge?.respondSessionRequest === "function", milestone: bridge?.workflowMilestone === true,
                test: typeof bridge?.workflowTestToolCall === "function" });
            return { type: "completed", content: "done", events: [] };
        };
        await intakeNativeCase(getEnv(), "ordinary session turn", script, {}, async h => {
            await h.start();
            await h.until(({ history }) => history.some(event => event.kind === "QueueSubscribed"), "the session waits for its messages");
            await h.say("hello", "cm-plain-1");
            await h.until(async () => seen.length >= 1, "the turn runs");
            // A workflow request-capable turn: its workflow tools describe and take the milestone (R26).
            expect(seen[0]).toEqual({ subtree: false, complete: false, respond: true, milestone: true, test: false });
            expect(canonicalJson(seen)).not.toContain("true,\"complete\":true");
            // Its turns are declared the milestone tools and respond_session_request, never complete_workflow_node.
            expect(h.sessionConfigs.length).toBeGreaterThanOrEqual(1);
            for (const config of h.sessionConfigs) {
                expect(config).toMatchObject({ workflowMilestoneTurn: true });
                expect(Object.hasOwn(config, "workflowAgentChild")).toBe(false);
            }
        });
    });
});
