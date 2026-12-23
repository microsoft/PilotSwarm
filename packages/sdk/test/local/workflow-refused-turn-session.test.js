/**
 * Issue 584: the turns of a continued Workflow agent session, over the real session orchestration (the latest version), the
 * real worker activities (registerActivities: the gates, turn start, the admission of a turn's visit) and the real catalog and
 * Workflow store on PostgreSQL.
 *
 * Doubles: duroxide (this file drives the orchestration's generator with a virtual clock and runs each activity it schedules),
 * the model session (scripted), the session manager, the workspace provider and the budget's verdict.
 *
 * Every case ends the same way: what the model was sent, what the transcript holds, and which visit the session's turns
 * work for.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeWorkspaceProvider } from "../helpers/fake-workspace-provider.mjs";
import { useSuiteEnv } from "../helpers/local-env.js";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import * as routing from "../../src/activity-routing.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import { systemSender } from "../../src/message-sender.ts";
import { createSessionManagerProxy } from "../../src/session-proxy.ts";
import { durableSessionOrchestration_1_0_89 as latest } from "../../src/orchestration/index.ts";
import { DURABLE_SESSION_LATEST_VERSION } from "../../src/orchestration-version.ts";
import { registerWorkflowAgentTurnFailureActivity } from "../../src/workflow/agent-turn-failure.ts";
import { compileWorkflow } from "../../src/workflow/compiler.ts";
import { canonicalJson } from "../../src/workflow/json.ts";
import {
    WORKFLOW_CONTROLLER_VERSION, workflowAgentChildSessionId, workflowAgentClientMessageId, workflowAgentCyclePrompt, workflowAgentSessionId,
    workflowLiveControllerInstanceId,
} from "../../src/workflow/runtime.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ACTOR = { kind: "system", name: "workflow-refused-turn-session-test" };
const SENDER = systemSender("workflow agent");
const CHILD = "child-1";
const REPORT = "all 42 tests pass";
const GATES = ["workspace", "budget"];
const START_MS = Date.parse("2026-12-22T11:42:20.000Z");
const LOST = "Session not found: the live session is gone";

const yamlOf = (session) => `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: rounds, version: "1.0.0" }
initial: work
states:
  work:
    type: agent
    invoke: { prompt: "Do the work of this round." }
    session: ${session}
    timeoutSeconds: 3600
    outcomes: [again, finish]
    transition: { next: { again: pause, finish: done, timed_out: failed, failure: failed } }
  pause: { type: wait, seconds: 1, transition: { next: { elapsed: work } } }
  done: { type: terminal, outcome: succeeded }
  failed: { type: terminal, outcome: failed }
`;

let catalog;
let folder;
beforeEach(async () => {
    const env = getEnv();
    catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await catalog.initialize();
    folder = fs.mkdtempSync(path.join(os.tmpdir(), "ps-refused-turn-"));
    fs.mkdirSync(path.join(folder, "repo"));
}, TIMEOUT);
afterEach(async () => {
    await catalog?.close();
    fs.rmSync(folder, { recursive: true, force: true });
});

/** A live run whose agent state sends its visits to one session (`continue`) or one each (`new`). */
async function agentRun(session = "continue") {
    const store = catalog.workflowStore();
    const yaml = yamlOf(session);
    const compiled = compileWorkflow(yaml);
    expect(compiled.valid, JSON.stringify(compiled.diagnostics)).toBe(true);
    const [parent, workflowSessionId, runId] = [randomUUID(), randomUUID(), randomUUID()];
    await catalog.createSession(parent, {});
    await catalog.createWorkflowSession(workflowSessionId, { parentSessionId: parent, owner: null, creationConfig: { workflow: { requestSha256: runId } } });
    await store.createDefinition({
        workflowSessionId, parentSessionId: parent, notifyParent: false, yaml, compiled, actor: ACTOR, operationId: `create-${runId}`,
        requestSha256: runId, publish: true, title: "Workflow: rounds",
        start: { runId, mode: "live", controllerInstanceId: workflowLiveControllerInstanceId(workflowSessionId), inputsText: "{}", kvText: "{}",
            testAgentMode: null, controllerVersion: WORKFLOW_CONTROLLER_VERSION },
    });
    const nx = (ordinal) => nodeExecutionIdFor(runId, "root", "work", ordinal);
    const sessionId = session === "continue" ? workflowAgentSessionId(runId, "work") : workflowAgentChildSessionId(nx(1));
    await catalog.createSession(sessionId, { parentSessionId: workflowSessionId });
    let last = null;
    /** Admit visit `ordinal`; returns its id, its prompt and the queued message that carries the prompt. */
    const visit = async (ordinal, task = `The task of cycle ${ordinal}.`) => {
        const id = nx(ordinal);
        expect(await store.enterNode({
            runId, nodeExecutionId: id, scopeId: "root", nodeId: "work", ordinal, nodeType: "agent", predecessorId: last,
            arrivalRoute: last ? "elapsed" : null, inputText: canonicalJson({ round: ordinal }), kvRevision: 1, waitSeconds: null, immediate: null,
            agent: { childSessionId: sessionId, controllingSessionId: parent, task: { source: "prompt", prompt: task },
                outcomes: ["again", "finish"], outputSchema: null, timeoutSeconds: 3600 },
        })).toMatchObject({ admitted: true });
        last = id;
        const prompt = workflowAgentCyclePrompt({
            workflowSessionId, runId, nodeExecutionId: id, stateId: "work", controllingSessionId: parent, input: { round: ordinal }, inputSchema: null,
            outcomes: ["again", "finish"], outputSchema: null, schemas: {}, deadlineAt: "2026-12-22T14:32:20.000Z",
            task: { source: "prompt", prompt: task }, continues: true, cycle: ordinal, variables: {}, changedVariables: [],
            previous: { outcome: "again", resultKind: "agent", output: null, error: null },
        });
        const promptId = workflowAgentClientMessageId(workflowSessionId, runId, id);
        // Without its "[SYSTEM: ": the text the model gets also when a report behind the prompt makes all of it a note.
        return { id, prompt, text: prompt.slice("[SYSTEM: ".length), promptId, message: { prompt, clientMessageIds: [promptId], sender: SENDER } };
    };
    const end = (id) => store.completeAgentNode({ childSessionId: sessionId, operationId: `op-${id}`, nodeExecutionId: id, call: { outcome: "again", output: null } });
    return { store, sessionId, workflowSessionId, visit, end };
}

/**
 * The session `sessionId` under the real orchestration. `script` answers the model's runs in order: a result, or a function of
 * the prompt. `quiet` steps run in order, each when the session would wait for a long timer or for a message: a step returns
 * "fire" to let the timer fire, or puts messages in the queue (`send`); the drive ends when no step is left. Each message that
 * the session takes costs `dequeueMs` of its time.
 */
function agentSession({ sessionId, parentSessionId, script = [], gate = null, blobEnabled = false, retryScheduleMs, dequeueMs = 0, childStatus = { status: "running" }, input = {} }) {
    const workspaceProvider = createFakeWorkspaceProvider({ roots: [{ name: "a", path: folder }] });
    const runs = [];
    const answers = [...script];
    let budgetShut = false;
    const real = (name) => vi.fn((...args) => catalog[name](...args));
    const failures = [];
    const h = makeRunTurnHarness({
        workspaceProvider,
        catalogExtras: {
            workflowStore: () => catalog.workflowStore(),
            ...Object.fromEntries(["getSession", "recordEvents", "getSessionEventsBefore", "getSessionEvents", "updateSession", "turnStart", "turnEnd",
                "completeTurnWriteback", "turnLook"].map((name) => [name, real(name)])),
            providers: { checkTurn: async () => {
                if (failures.length > 0) throw failures.shift();
                return budgetShut ? { exempt: false, verdict: "paused", providerName: null, modelQualified: null, pause: { kind: "limit", provider: "acme", resetsAtUtc: null } }
                    : { exempt: true, verdict: "clear", providerName: null, modelQualified: null };
            } },
        },
        sessionExtras: { runTurn: vi.fn(async (prompt) => {
            runs.push(prompt);
            const next = answers.shift() ?? { type: "completed", content: "ok" };
            return { events: [], ...(typeof next === "function" ? await next(prompt) : next) };
        }) },
        managerExtras: { holdWorkspaceFolders: vi.fn(), noteWorkspaceAttached: vi.fn(), releaseWorkspace: vi.fn(async () => ({ released: true })) },
    });
    registerWorkflowAgentTurnFailureActivity({ registerActivity: (name, handler) => { h.handlers[name] = handler; } }, { store: catalog.workflowStore() });
    const shut = () => {
        if (gate === "budget") budgetShut = true;
        else workspaceProvider.script({ type: "fail", code: "WORKSPACE_ATTACH_TIMEOUT", message: "root \"a\" did not answer" });
    };
    const open = () => { budgetShut = false; workspaceProvider.reset(); };

    const kv = new Map();
    const queue = [];
    const attempts = [];
    const reports = [];
    const reportFailures = [];
    let now = START_MS;
    let guid = 0;
    const send = (...messages) => { for (const message of messages) queue.push(JSON.stringify(message)); };
    const activity = (name, value) => ({ effect: "activity", name, input: value, withTag() { return this; } });
    const ctx = {
        traceInfo() {}, traceWarn() {}, setCustomStatus() {},
        getValue: (key) => (kv.has(key) ? kv.get(key) : null), setValue: (key, value) => kv.set(key, value), clearValue: (key) => kv.delete(key),
        utcNow: () => ({ effect: "now" }), newGuid: () => ({ effect: "guid" }),
        scheduleTimer: (ms) => ({ effect: "timer", ms }), dequeueEvent: () => ({ effect: "dequeue" }),
        race: (...sides) => ({ effect: "race", sides }),
        scheduleActivity: activity, scheduleActivityOnSession: activity,
        continueAsNewVersioned: (next, version) => ({ effect: "continue", input: next, version }),
    };
    const actx = { traceInfo() {}, traceWarn() {}, isCancelled: () => false, getClient: () => null };
    // What the session asks of other sessions and of the knowledge index is not under test.
    const children = JSON.stringify(input.subAgents ? [{ orchId: `session-${CHILD}`, sessionId: CHILD, title: "tests", status: "running" }] : []);
    const stubs = { loadKnowledgeIndex: null, summarizeSession: null, getOrchestrationStats: { historySizeBytes: 0 }, listChildSessionsV2: children,
        getSessionStatusV2: JSON.stringify(childStatus), sendToSession: null };
    const perform = async ({ name, input: value }) => {
        const turn = name.startsWith("runTurn");
        if (Object.hasOwn(stubs, name)) return stubs[name];
        if (name === "reportWorkflowAgentTurnFailure" && value.undelivered && reportFailures.length > 0) throw reportFailures.shift();
        if (!h.handlers[name]) throw new Error(`no activity ${name}`);
        // As duroxide does: the input and the result cross as JSON.
        const wire = JSON.parse(JSON.stringify(value));
        try {
            const result = await h.handlers[name](actx, wire);
            const answered = result === undefined ? undefined : JSON.parse(JSON.stringify(result));
            if (turn) attempts.push({ input: wire, result: answered });
            if (wire?.undelivered) reports.push({ input: wire, result: answered, queued: queue.length });
            return answered;
        } catch (error) {
            if (turn) attempts.push({ input: wire, error: error.message });
            throw error;
        }
    };

    let carried = { sessionId, config: {}, iteration: 0, isSystem: false, blobEnabled, parentSessionId, ...input,
        ...(gate === "budget" ? {} : { config: { workspace: { schema: 1, root: "a", folder: "repo" } } }),
        ...(retryScheduleMs ? { workspaceRetryScheduleMs: retryScheduleMs } : {}), sourceOrchestrationVersion: DURABLE_SESSION_LATEST_VERSION };
    let generator = null;
    let answer;
    let thrown = null;
    /** Drive the session until it waits with no step left. */
    const drive = async (...quiet) => {
        const steps = [...quiet];
        for (let count = 0; count < 4_000; count += 1) {
            if (!generator) { generator = latest(ctx, carried); answer = undefined; }
            const next = thrown ? generator.throw(thrown) : generator.next(answer);
            thrown = null;
            if (next.done) throw new Error(`the session ended: ${JSON.stringify(next.value)}`);
            const effect = next.value;
            const settle = async (one) => {
                switch (one?.effect) {
                    case "now": return now;
                    case "guid": return `00000000-0000-4000-8000-${String(++guid).padStart(12, "0")}`;
                    case "activity": return await perform(one);
                    case "timer": now += one.ms; return undefined;
                    case "dequeue": return queue.shift();
                    default: throw new Error(`unknown effect ${JSON.stringify(one)}`);
                }
            };
            if (effect.effect === "continue") {
                carried = JSON.parse(JSON.stringify(effect.input));
                generator = null;
                continue;
            }
            try {
                if (effect.effect === "race" && effect.sides.some((side) => side.effect === "activity")) {
                    const index = effect.sides.findIndex((side) => side.effect === "activity");
                    answer = { index, value: await settle(effect.sides[index]) };
                } else if (effect.effect === "race" || effect.effect === "dequeue") {
                    const sides = effect.effect === "race" ? effect.sides : [effect];
                    const [dequeue, timer] = ["dequeue", "timer"].map((kind) => sides.findIndex((side) => side.effect === kind));
                    let fires = timer >= 0 && sides[timer].ms <= 1_000;
                    while (queue.length === 0 && !fires) {
                        if (steps.length === 0) { pendingEffect = effect; generator = resume(generator, effect); return; }
                        fires = (await steps.shift()()) === "fire";
                        if (fires && timer < 0) throw new Error("no timer is armed");
                    }
                    if (queue.length > 0) { now += dequeueMs; answer = effect.effect === "race" ? { index: dequeue, value: queue.shift() } : queue.shift(); }
                    else { now += sides[timer].ms; answer = { index: timer }; }
                } else answer = await settle(effect);
            } catch (error) {
                if (/^(no activity|no timer|unknown effect)/.test(error.message)) throw error;
                thrown = error;
            }
        }
        throw new Error("the drive did not settle");
    };
    // A drive that stopped at a wait goes on from that wait at the next drive.
    let pendingEffect = null;
    const resume = (inner, effect) => {
        let first = true;
        return {
            next(value) { if (first) { first = false; pendingEffect = null; return { done: false, value: effect }; } return inner.next(value); },
            throw(error) { first = false; return inner.throw(error); },
        };
    };
    const events = async (...types) => (await catalog.getSessionEventsBefore(sessionId, Number.MAX_SAFE_INTEGER, 500, types)).map((event) => event.data);
    return { h, runs, attempts, reports, reportFailures, send, shut, open, drive, events, failures, waiting: () => pendingEffect };
}

const fire = () => "fire";
/** A typed message of a Workflow that the session's durable intake has not claimed yet. */
const envelope = { v: 1, exchangeId: `nx-${"a".repeat(40)}`, workflowSessionId: randomUUID(), runId: randomUUID(), recipientSessionId: randomUUID(),
    contract: "Note@1", payloadSha256: "b".repeat(64), envelopeSha256: "c".repeat(64) };
const report = (content = REPORT) => ({ prompt: `[CHILD_UPDATE from=${CHILD} type=completed iter=1 state=idle]\n${content}` });
const withChild = { subAgents: [{ orchId: `session-${CHILD}`, sessionId: CHILD, task: "run the tests", status: "running" }] };
const times = (text, part) => text.split(part).length - 1;
const told = (session, text) => session.runs.filter((prompt) => prompt.includes(text)).length;

describe("a continued Workflow agent session's turns (issue 584)", () => {
    const start = async (options = {}) => {
        const run = await agentRun(options.session);
        const session = agentSession({ sessionId: run.sessionId, parentSessionId: run.workflowSessionId, ...options, input: { ...withChild, ...options.input } });
        return { run, session };
    };
    /** The visit that a turn with no visit id works for now. */
    const current = (run) => run.store.readTurnVisit(run.sessionId, []);

    it("a sub-agent's report that waits when the next cycle's prompt arrives does not tie that cycle's later turns to the ended one", { timeout: TIMEOUT }, async () => {
        const { run, session } = await start({ gate: "budget", script: [
            { type: "completed", content: "cycle 1" },
            { type: "wait", seconds: 2_400, reason: "sub-agents work" }] });
        const first = await run.visit(1);
        session.send(first.message);
        await session.drive();
        await run.end(first.id);
        const second = await run.visit(2);
        session.send(report("cycle 1's sub-agent is done"), second.message);
        await session.drive();
        expect(session.runs).toHaveLength(2);
        expect(session.runs[1]).toContain(second.text);
        expect(await current(run)).toEqual({ nodeExecutionId: second.id, open: true, inherited: true });
        // The report's window closes; then the wait ends.
        session.send(report());
        await session.drive(fire, fire);
        expect(session.runs).toHaveLength(4);
        expect(session.runs[2]).toContain(REPORT);
        expect(session.runs[3]).toMatch(/^The 2370 second wait is now complete\./);
        expect(await session.events("session.turn_stopped")).toEqual([]);
    });

    for (const order of ["the ended cycle's first", "the pending cycle's first"]) {
        it(`two cycles' prompts in one turn (${order}): the next turn without an id works for the pending cycle`, { timeout: TIMEOUT }, async () => {
            const { run, session } = await start({ gate: "budget" });
            const first = await run.visit(1);
            session.send(first.message);
            await session.drive();
            await run.end(first.id);
            const second = await run.visit(2);
            // The first prompt again, past the queue's window of known ids, so another message carries its id.
            const again = { ...first.message, clientMessageIds: [first.promptId, "m-again"] };
            const { attempts } = session;
            const merged = agentSession({ sessionId: run.sessionId, parentSessionId: run.workflowSessionId, gate: "budget", input: { iteration: 1 } });
            merged.send(...(order.startsWith("the ended") ? [again, second.message] : [second.message, again]));
            await merged.drive();
            expect(attempts).toHaveLength(1);
            expect(merged.attempts).toHaveLength(1);
            expect(merged.attempts[0].input.clientMessageIds).toHaveLength(3);
            expect(merged.attempts[0].result.type).toBe("completed");
            merged.send({ prompt: "[SESSION_MESSAGE] a word", sender: SENDER });
            await merged.drive();
            expect(merged.attempts.at(-1).result.type).toBe("completed");
            expect(await current(run)).toEqual({ nodeExecutionId: second.id, open: true, inherited: true });
        });
    }

    it("a cycle's prompt behind a finished wait's text: the visit is stored although no prompt is recorded", { timeout: TIMEOUT }, async () => {
        const { run, session } = await start({ gate: "budget" });
        const first = await run.visit(1);
        const result = await session.h.runTurn(run.sessionId, { turnIndex: 0, prompt: `The 5 second wait is now complete. Continue with your task.\n\n${first.prompt}`,
            clientMessageIds: [first.promptId] }, "runTurnV7");
        expect(result.type).toBe("completed");
        expect(await session.events("user.message", "system.message")).toEqual([]);
        expect(await current(run)).toEqual({ nodeExecutionId: first.id, open: true, inherited: true });
    });

    it("an ended cycle's prompt that arrives late is not run, and the open cycle's turns go on", { timeout: TIMEOUT }, async () => {
        const { run, session } = await start({ gate: "budget" });
        const first = await run.visit(1);
        await run.end(first.id);
        const second = await run.visit(2);
        session.send(second.message);
        await session.drive();
        session.send(first.message);
        await session.drive();
        session.send(report());
        await session.drive(fire);
        expect(session.attempts.map(({ result }) => [result.type, result.notRun === true])).toEqual([["completed", false], ["stopped", true], ["completed", false]]);
        expect(session.runs).toHaveLength(2);
        expect(session.runs[1]).toContain(REPORT);
        expect(await current(run)).toEqual({ nodeExecutionId: second.id, open: true, inherited: true });
    });

    for (const [kind, action, text] of [
        ["cron", { type: "cron", action: "set", intervalSeconds: 600, reason: "poll the build" }, "poll the build"],
        ["cron_at", { type: "cron_at", action: "set", schedule: { minute: 5, tz: "UTC", reason: "poll the build at five", firesCompleted: 0 } }, "poll the build at five"]]) {
        it(`an ended cycle's prompt that arrives late leaves the open cycle's ${kind} schedule, which wakes it`, { timeout: TIMEOUT }, async () => {
            const { run, session } = await start({ gate: "budget", script: [{ type: "completed", content: "scheduled", queuedActions: [action] }] });
            const first = await run.visit(1);
            await run.end(first.id);
            const second = await run.visit(2);
            session.send(second.message);
            await session.drive();
            session.send(first.message);
            await session.drive();
            expect(session.attempts.at(-1).result).toMatchObject({ type: "stopped", notRun: true });
            await session.drive(fire);
            expect(session.runs).toHaveLength(2);
            expect(session.runs[1]).toContain(text);
            // The schedule goes with its own cycle: its next fire finds the cycle over, and is the last.
            await run.end(second.id);
            await session.drive(fire);
            expect(session.runs).toHaveLength(2);
            expect(session.waiting().effect).toBe("dequeue");
        });
    }

    it("the report of a lost prompt fails in an idle session: its timer wakes the session, with nothing else armed", { timeout: TIMEOUT }, async () => {
        const { run, session } = await start({ gate: "budget" });
        const first = await run.visit(1, "t".repeat(70_000));
        session.reportFailures.push(new Error("the store did not answer"));
        session.send(first.message);
        await session.drive(fire);
        expect(session.reports.map(({ result }) => result)).toEqual([{ decided: [first.id], reason: "decided" }]);
        expect(session.attempts).toEqual([]);
        expect(session.waiting().effect).toBe("dequeue");
    });

    for (const [intakeMs, dueMs] of [[15 * 60_000, 60_000], [30_000, 30_000]]) {
        it(`a report of a lost prompt is due in 60 s and an intake write in ${intakeMs / 1_000} s, with no timer armed: the session waits for the earlier one`, { timeout: TIMEOUT }, async () => {
            const { run, session } = await start({ gate: "budget", input: { intake: { v: 1, invocation: null, heldCancelRetry: null,
                queue: [{ kind: "unclaimed", claimId: "claim-1", envelope, retry: { attempts: 1, nextAttemptAtMs: START_MS + intakeMs }, cancel: false }] } } });
            const first = await run.visit(1, "t".repeat(70_000));
            session.reportFailures.push(new Error("the store did not answer"));
            session.send(first.message);
            await session.drive();
            const timer = () => session.waiting().sides.find((side) => side.effect === "timer").ms;
            expect(timer()).toBe(dueMs);
            if (intakeMs < 60_000) return;
            await session.drive(fire);
            expect(session.reports.map(({ result }) => result)).toEqual([{ decided: [first.id], reason: "decided" }]);
            // The intake's write keeps its own time.
            expect(timer()).toBe(intakeMs - 60_000);
        });
    }

    /** An agent wait whose poll finds `childStatus` while a note of the sub-agent still waits; the turn that tells it is refused, and its cycle ends. */
    const refusedWaitResult = async ({ childStatus, result }) => {
        const { run, session } = await start({ gate: "budget", childStatus, input: { waitingForAgentIds: [`session-${CHILD}`],
            subAgents: [{ ...withChild.subAgents[0], ...(result ? { result } : {}) }],
            activeTimerState: { remainingMs: 25_000, originalDurationMs: 30_000, reason: "waiting for 1 agent", type: "agent-poll", agentIds: [`session-${CHILD}`] },
            pendingChildDigest: { startedAtMs: START_MS, updates: [{ sessionId: CHILD, updateType: "wait", state: "running", next: "2026-12-22T12:00:00.000Z",
                summary: "half of the build is done", content: "still compiling", observedAtMs: 1 }] } } });
        const first = await run.visit(1);
        await catalog.turnStart(run.sessionId, 0, [], "w", "t0", [first.promptId]);
        session.shut();
        // The poll is due, then the note's window closes.
        await session.drive(fire, fire);
        expect(session.attempts).toHaveLength(1);
        await run.end(first.id);
        session.open();
        await session.drive(fire);
        expect(session.attempts.at(-1).result).toMatchObject({ type: "stopped", notRun: true });
        return { run, session };
    };

    for (const [status, text, update] of [["failed", undefined, "failed"], ["failed", "still compiling", "failed"], ["cancelled", undefined, "cancelled"], ["idle", undefined, "completed"]]) {
        it(`a poll finds a sub-agent ${status} with ${text ? "the same text as" : "no text after"} its last note: a turn that is not run gives back the settled status, not the note's`, { timeout: TIMEOUT }, async () => {
            const { run, session } = await refusedWaitResult({ childStatus: { status, ...(text ? { result: text } : {}) }, result: "still compiling" });
            expect(session.attempts[0].input.prompt).toContain(`Status: ${status}`);
            const second = await run.visit(2);
            session.send(second.message);
            await session.drive();
            expect(session.runs).toHaveLength(1);
            expect(session.runs[0]).toContain(`Update: ${update}\n    Status: ${status}\n`);
            expect(times(session.runs[0], "still compiling")).toBe(1);
            expect(session.runs[0]).toContain("half of the build is done");
            expect(session.runs[0]).not.toMatch(/Status: running|Next wake/);
        });
    }

    it("a long result of an agent wait is given back in full, also by a second turn that is not run", { timeout: TIMEOUT }, async () => {
        const answer = `${"x".repeat(1_900)}\nVERDICT: pass`;
        const { run, session } = await refusedWaitResult({ childStatus: { status: "idle", result: answer } });
        expect(session.attempts[0].input.prompt).toContain(answer);
        const second = await run.visit(2);
        session.shut();
        session.send(second.message);
        await session.drive();
        await run.end(second.id);
        session.open();
        await session.drive(fire);
        expect(session.runs).toEqual([]);
        const third = await run.visit(3);
        session.send(third.message);
        await session.drive();
        expect(session.runs).toHaveLength(1);
        expect(session.runs[0]).toContain("The task of cycle 3.");
        expect(times(session.runs[0], answer)).toBe(1);
    });

    const LONG = `${"x".repeat(1_900)}\nVERDICT: pass`;
    const SUMMARY = `the tests ran ${"s".repeat(400)}`;
    const notification = (content, meta = "") => ({ prompt: `[CHILD_UPDATE from=${CHILD} type=completed iter=1 state=idle${meta}]\n${content.slice(0, 2_000)}` });
    for (const [name, late, verdicts] of [
        ["the same answer", notification(LONG), 1],
        ["the same answer, cut to make room for a summary", notification(`Summary: ${SUMMARY}\n${LONG}`, " summary=1"), 1],
        ["a newer long answer", notification(`${"y".repeat(1_900)}\nVERDICT: fail`), 0]]) {
        it(`a long answer that a poll found is given back, and the sub-agent's own message comes late with ${name}: the next cycle reads the ${verdicts ? "whole answer once" : "newer one only"}`, { timeout: TIMEOUT }, async () => {
            const { run, session } = await refusedWaitResult({ childStatus: { status: "idle", result: LONG } });
            const second = await run.visit(2);
            session.shut();
            session.send(late, second.message);
            await session.drive();
            // The turn that brings it is not run either: the whole answer goes on to the next one.
            await run.end(second.id);
            session.open();
            await session.drive(fire);
            const third = await run.visit(3);
            session.send(third.message);
            await session.drive();
            expect(session.runs).toHaveLength(1);
            expect(session.attempts).toHaveLength(5);
            expect(session.attempts[2].result.type).toBe("wait");
            expect(JSON.stringify(session.attempts[2].input).includes("VERDICT: pass")).toBe(verdicts === 1);
            expect(times(session.runs[0], LONG)).toBe(verdicts);
            expect(times(session.runs[0], "VERDICT: fail")).toBe(1 - verdicts);
            if (late.prompt.includes("summary=1")) expect(times(session.runs[0], SUMMARY)).toBe(1);
        });
    }

    for (const kind of ["sub-agents' updates behind a shut gate", "messages that each start a turn"]) {
        it(`the report of a lost prompt is due while messages never stop (${kind}): it is made within the next pass`, { timeout: TIMEOUT }, async () => {
            const gated = kind.includes("gate");
            const { run, session } = await start({ gate: "workspace", dequeueMs: 1_000, retryScheduleMs: [6 * 3_600_000] });
            const first = await run.visit(1);
            if (gated) session.shut();
            session.send(first.message);
            await session.drive();
            await run.end(first.id);
            const second = await run.visit(2, "t".repeat(70_000));
            session.reportFailures.push(new Error("the store did not answer"));
            session.send(second.message, ...Array.from({ length: 300 }, (_, n) => (gated
                ? { prompt: `[CHILD_UPDATE from=${CHILD} type=wait iter=${n} state=running]\nstep ${n}` }
                : { prompt: `word ${n}`, clientMessageIds: [`m-${n}`], sender: SENDER })));
            await session.drive();
            expect(session.reports.map(({ result }) => result)).toEqual([{ decided: [second.id], reason: "decided" }]);
            // Due after 60 messages; one pass takes at most 50.
            expect(300 - session.reports[0].queued).toBeGreaterThanOrEqual(59);
            expect(300 - session.reports[0].queued).toBeLessThanOrEqual(111);
        });
    }

    it("the report of a lost prompt has a tag that no released worker declares; the report of a failed turn keeps its own", () => {
        const scheduled = [];
        const manager = createSessionManagerProxy({ scheduleActivity: (name, input) => ({ withTag(tag) { scheduled.push([name, tag, input]); return this; } }) });
        const input = { sessionId: "s-1", clientMessageIds: ["workflow:wf:run:agent:nx-1"], cause: "why" };
        manager.reportWorkflowAgentTurnFailure({ ...input, undelivered: true });
        manager.reportWorkflowAgentTurnFailure(input);
        // The tags that a worker of 0.8.27 declares.
        const released = [routing.AGENT_HANDOFF_CAPABILITY, routing.WORKSPACE_CAPABILITY, routing.TURN_CONTROL_CAPABILITY, routing.WORKFLOW_REQUEST_CAPABILITY, routing.TOOL_COMPOSITION_CAPABILITY];
        expect(scheduled).toEqual([["reportWorkflowAgentTurnFailure", routing.SIGNALS_CAPABILITY, { ...input, undelivered: true }], ["reportWorkflowAgentTurnFailure", routing.WORKFLOW_REQUEST_CAPABILITY, input]]);
        expect(scheduled.map(([, tag]) => released.includes(tag))).toEqual([false, true]);
    });

    for (const gate of GATES) {
        describe(`the ${gate} gate`, () => {
            it("a next cycle's prompt that the full queue cannot take fails that cycle, also when the first report fails", { timeout: TIMEOUT }, async () => {
                const { run, session } = await start({ gate });
                const first = await run.visit(1);
                session.shut();
                session.send(first.message);
                await session.drive();
                await run.end(first.id);
                const second = await run.visit(2, `The task of cycle 2. ${"t".repeat(8_000)}`);
                session.reportFailures.push(new Error("the store did not answer"));
                const fill = Array.from({ length: 20 }, (_, n) => () => session.send({ prompt: `word ${n} ${"w".repeat(8_000)}`, clientMessageIds: [`m-${n}`], sender: SENDER }));
                await session.drive(...fill, () => session.send(second.message), () => session.send({ prompt: `one more ${"w".repeat(8_000)}`, clientMessageIds: ["m-lost"], sender: SENDER }), fire);
                // A lost message that names no cycle makes no report.
                expect((await session.events("session.fifo_overflow")).map((data) => data.clientMessageIds)).toEqual([[second.promptId], ["m-lost"]]);
                // The queue is full, not the cycle that is held: only the cycle whose prompt was lost fails.
                expect(session.reports.map(({ input, result }) => [input.clientMessageIds, result])).toEqual([[[second.promptId], { decided: [second.id], reason: "decided" }]]);
                const node = await run.store.readNodeExecution(second.id);
                expect([node.state, node.outcome]).toEqual(["completed", "execution_failed"]);
                expect(JSON.stringify(node.error)).toContain("the session's queue is full");
            });

            it("the report of a lost prompt fails twice while the gate stays shut: it is made again on its own timer, with no message and no turn", { timeout: TIMEOUT }, async () => {
                const { run, session } = await start({ gate, retryScheduleMs: [6 * 3_600_000] });
                const first = await run.visit(1);
                session.shut();
                session.send(first.message);
                await session.drive();
                await run.end(first.id);
                // Too large for any queue: the prompt is refused before the gate's wait is touched.
                const second = await run.visit(2, "t".repeat(70_000));
                session.reportFailures.push(new Error("the store did not answer"), new Error("the store did not answer"));
                session.send(second.message);
                await session.drive();
                const timer = () => session.waiting().sides.find((side) => side.effect === "timer").ms;
                expect(timer()).toBe(60_000);
                expect((await run.store.readNodeExecution(second.id)).state).toBe("pending");
                await session.drive(fire);
                expect(timer()).toBe(60_000);
                await session.drive(fire);
                expect(session.reports.map(({ result }) => result)).toEqual([{ decided: [second.id], reason: "decided" }]);
                expect(JSON.stringify((await run.store.readNodeExecution(second.id)).error)).toContain("too large");
                // The gate was not asked again, and its own wait goes on.
                expect(session.attempts).toHaveLength(1);
                expect(timer()).toBeGreaterThan(300_000);
            });

            it("a poll finds a sub-agent's result while an older note of it waits: a turn that is not run gives the result back, not the note", { timeout: TIMEOUT }, async () => {
                const { run, session } = await start({ gate, childStatus: { status: "idle", result: REPORT }, input: { waitingForAgentIds: [`session-${CHILD}`],
                    activeTimerState: { remainingMs: 25_000, originalDurationMs: 30_000, reason: "waiting for 1 agent", type: "agent-poll", agentIds: [`session-${CHILD}`] },
                    pendingChildDigest: { startedAtMs: Date.parse("2026-12-22T11:42:20.000Z"), updates: [{ sessionId: CHILD, updateType: "wait", state: "running", content: "still compiling", observedAtMs: 1 }] } } });
                const first = await run.visit(1);
                await catalog.turnStart(run.sessionId, 0, [], "w", "t0", [first.promptId]);
                session.shut();
                // The poll is due, then the note's window closes.
                await session.drive(fire, fire);
                expect(session.attempts).toHaveLength(1);
                expect(session.attempts[0].input.prompt).toContain(`Result: ${REPORT}`);
                await run.end(first.id);
                session.open();
                await session.drive(fire);
                expect(session.attempts.at(-1).result).toMatchObject({ type: "stopped", notRun: true });
                const second = await run.visit(2);
                session.send(second.message);
                await session.drive();
                expect(session.runs).toHaveLength(1);
                expect(times(session.runs[0], REPORT)).toBe(1);
                expect(session.runs[0]).toContain("Status: idle");
                expect(session.runs[0]).not.toContain("still compiling");
            });

            it("a cycle that ends while its prompt is held, with the next cycle's prompt queued behind it: the next cycle's turn brings the report", { timeout: TIMEOUT }, async () => {
                const { run, session } = await start({ gate });
                const first = await run.visit(1);
                session.shut();
                session.send(report(), first.message);
                await session.drive();
                await run.end(first.id);
                const second = await run.visit(2);
                await session.drive(() => session.send(second.message));
                session.open();
                await session.drive(fire);
                expect(session.runs).toHaveLength(1);
                expect(session.runs[0].startsWith(second.prompt)).toBe(true);
                expect(times(session.runs[0], REPORT)).toBe(1);
                expect(session.waiting().effect).toBe("dequeue");
                // Nothing of the cycle that never ran is told as the session's task.
                expect(JSON.stringify(session.attempts.at(-1).input)).not.toContain("The task of cycle 1.");
            });

            for (const mode of ["continue", "new"]) {
                it(`session: ${mode}: a refused prompt is recorded and run when the gate opens, under its own id, and its later turns run`, { timeout: TIMEOUT }, async () => {
                    const { run, session } = await start({ gate, session: mode });
                    const first = await run.visit(1);
                    session.shut();
                    session.send(first.message);
                    await session.drive(fire);
                    // Two refusals: the hold wrote nothing, so nothing depends on such a write.
                    expect(session.attempts.map(({ result }) => [result.type, result.workflowStep])).toEqual([["wait", true], ["wait", true]]);
                    expect(session.runs).toEqual([]);
                    expect(await session.events("user.message", "system.message")).toEqual([]);
                    session.open();
                    await session.drive(fire);
                    expect(session.runs).toEqual([first.prompt]);
                    const recorded = await session.events("user.message", "system.message");
                    expect(recorded).toEqual([expect.objectContaining({ content: first.prompt, clientMessageIds: [first.promptId], sender: SENDER })]);
                    expect(recorded[0]).not.toHaveProperty(gate === "workspace" ? "workspaceQueued" : "budgetQueued");
                    session.send(report());
                    await session.drive(fire);
                    expect(session.attempts.at(-1).result.type).toBe("completed");
                    expect(told(session, REPORT)).toBe(1);
                });
            }

            it("an ended cycle's late prompt goes behind the held one: the held task and its id survive", { timeout: TIMEOUT }, async () => {
                const { run, session } = await start({ gate });
                const first = await run.visit(1);
                await run.end(first.id);
                const second = await run.visit(2);
                session.shut();
                session.send(second.message);
                await session.drive(() => session.send(first.message), () => session.send(second.message));
                session.open();
                await session.drive(fire);
                expect(session.runs).toEqual([second.prompt]);
                expect(session.attempts.filter(({ result }) => result.type !== "wait").map(({ input, result }) => [input.clientMessageIds, result.type]))
                    .toEqual([[[second.promptId], "completed"], [[first.promptId], "stopped"]]);
                expect(await current(run)).toEqual({ nodeExecutionId: second.id, open: true, inherited: true });
            });

            it("a cycle that ends while its prompt is held: the next cycle gets its own task, and the held report reaches the model once", { timeout: TIMEOUT }, async () => {
                const { run, session } = await start({ gate });
                const first = await run.visit(1);
                session.shut();
                session.send(report(), first.message);
                await session.drive();
                expect(session.attempts[0].input.prompt).toContain(REPORT);
                await run.end(first.id);
                const second = await run.visit(2);
                session.open();
                await session.drive(fire);
                // Cycle 1 is over: its turn is not run. Its report waits and starts no turn.
                expect(session.attempts.at(-1).result).toMatchObject({ type: "stopped", notRun: true });
                expect(session.runs).toEqual([]);
                session.send(second.message);
                await session.drive();
                expect(session.runs).toHaveLength(1);
                expect(session.runs[0]).toContain(second.text);
                expect(session.runs[0]).not.toContain("The task of cycle 1.");
                expect(times(session.runs[0], REPORT)).toBe(1);
                expect(session.waiting().effect).toBe("dequeue");
            });

            it("a report in the middle of a merged prompt is kept, once and in its place", { timeout: TIMEOUT }, async () => {
                const { run, session } = await start({ gate });
                const first = await run.visit(1);
                session.shut();
                session.send(report(), first.message, { prompt: "[SESSION_MESSAGE] one more thing", clientMessageIds: ["m-1"], sender: SENDER });
                await session.drive();
                session.open();
                await session.drive(fire);
                expect(session.runs).toHaveLength(1);
                const [text] = session.runs;
                expect(text.startsWith(first.prompt)).toBe(true);
                expect(times(text, REPORT)).toBe(1);
                expect(text.indexOf("[SESSION_MESSAGE] one more thing")).toBeGreaterThan(text.indexOf(REPORT));
            });

            it("a try that fails before the model after a refusal: the model gets the task and the report once", { timeout: TIMEOUT }, async () => {
                const { run, session } = await start({ gate });
                const first = await run.visit(1);
                session.shut();
                session.send(report(), first.message);
                await session.drive();
                session.open();
                session.failures.push(new Error("the store did not answer"));
                await session.drive(fire);
                expect(session.attempts.map(({ result }) => result.type)).toEqual(["wait", "error", "completed"]);
                expect(session.runs).toHaveLength(1);
                expect(times(session.runs[0], first.text)).toBe(1);
                expect(times(session.runs[0], REPORT)).toBe(1);
                expect(await current(run)).toEqual({ nodeExecutionId: first.id, open: true, inherited: true });
            });

            it("recovery from a lost live session, a corrupt transcript and a lossy hand-off starts from the held task", { timeout: TIMEOUT }, async () => {
                const corrupt = "400 Invalid value for 'content': expected a string, got null.";
                for (const [name, script] of [["live session", [{ type: "error", message: LOST }]], ["transcript", [{ type: "error", message: corrupt }]],
                    ["hand-off", Array(4).fill({ type: "error", message: "Connection is closed." })]]) {
                    const { run, session } = await start({ gate, script, blobEnabled: name === "hand-off" });
                    const first = await run.visit(1);
                    session.shut();
                    session.send(first.message);
                    await session.drive();
                    session.open();
                    await session.drive(fire);
                    expect(session.attempts.at(-1).result, name).toMatchObject({ type: "completed" });
                    expect(session.runs.length, name).toBe(script.length + 1);
                    expect(session.runs.at(-1), name).toContain(first.prompt);
                    expect(session.runs.at(-1), name).not.toMatch(/Retrying the workspace|Checking again whether the budget/);
                }
            });

            it("a held prompt still gets the correction that the earlier cycle's conversation was lost", { timeout: TIMEOUT }, async () => {
                const { run, session } = await start({ gate });
                const first = await run.visit(1);
                session.send(first.message);
                await session.drive();
                await run.end(first.id);
                await run.store.recordAgentCycleMemoryLost({ nodeExecutionId: first.id, childSessionId: run.sessionId, reason: "session_lost" });
                const second = await run.visit(2);
                session.shut();
                session.send(second.message);
                await session.drive();
                session.open();
                await session.drive(fire);
                const kept = "in this same agent session: what you did in earlier cycles is above";
                expect(second.prompt).toContain(kept);
                expect(session.runs).toHaveLength(2);
                expect(session.runs[1]).toContain("The task of cycle 2.");
                expect(session.runs[1]).not.toContain(kept);
            });

            it("a task that quotes a wake sentence reaches the model byte for byte", { timeout: TIMEOUT }, async () => {
                const { WORKSPACE_RETRY_WAKE_PROMPT, BUDGET_TIMER_WAKE_PROMPT } = await import("../../src/orchestration/state.ts");
                const { PROVIDER_BUDGET_WAKE_PROMPT, PROVIDER_WAKE_SENDER } = await import("../../src/provider-budgets.ts");
                const { run, session } = await start({ gate });
                const first = await run.visit(1, [WORKSPACE_RETRY_WAKE_PROMPT, BUDGET_TIMER_WAKE_PROMPT, PROVIDER_BUDGET_WAKE_PROMPT, "Explain these texts."].join("\n\n"));
                session.shut();
                session.send(first.message);
                await session.drive();
                session.open();
                // The provider's own wake starts the held turn, and no turn of its own.
                await session.drive(() => session.send({ prompt: PROVIDER_BUDGET_WAKE_PROMPT, sender: PROVIDER_WAKE_SENDER }));
                expect(session.runs).toEqual([first.prompt]);
                expect(session.attempts).toHaveLength(2);
            });

            it("an ordinary session whose caller chose a version 8 UUID keeps the stash and its record", { timeout: TIMEOUT }, async () => {
                const sessionId = "6f9619ff-8b86-8d01-b42d-c0a7cf4fc964".replace("6f9619ff", randomUUID().slice(0, 8));
                await catalog.createSession(sessionId, {});
                const session = agentSession({ sessionId, gate });
                session.shut();
                session.send({ prompt: "hello", clientMessageIds: ["m-1"] });
                await session.drive();
                expect(session.attempts[0].result.workflowStep).toBeUndefined();
                expect(await session.events("user.message")).toEqual([{ content: "hello", clientMessageIds: ["m-1"],
                    ...(gate === "workspace" ? { workspaceQueued: true } : { budgetQueued: true }) }]);
                session.open();
                await session.drive(fire);
                expect(session.attempts.at(-1).input.stashedPrompts).toEqual(["hello"]);
                expect(session.runs).toHaveLength(1);
                expect(session.runs[0]).toContain("hello");
                expect(await session.events("user.message")).toHaveLength(1);
            });

            it("an opening prompt that an earlier attempt recorded is not recorded again after a refusal", { timeout: TIMEOUT }, async () => {
                const { run, session } = await start({ gate, script: [() => { throw new Error("the worker was lost"); }] });
                await run.visit(1);
                const opening = { prompt: "Start with the plan.", bootstrap: true, sender: SENDER };
                session.send(opening);
                // The first attempt records the prompt and throws; the gate shuts before its retry.
                const { runTurn } = session.h.session;
                session.h.session.runTurn = vi.fn(async (...args) => { session.shut(); return await runTurn(...args); });
                await session.drive();
                expect(session.attempts.map(({ result, error }) => result?.type ?? error)).toEqual([expect.stringContaining("the worker was lost"), "wait"]);
                session.h.session.runTurn = runTurn;
                session.open();
                await session.drive(fire);
                expect(session.runs).toHaveLength(2);
                for (const prompt of session.runs) expect(prompt.startsWith(opening.prompt)).toBe(true);
                expect((await session.events("user.message", "system.message")).filter((data) => data.content === opening.prompt)).toHaveLength(1);
            });
        });
    }
});
