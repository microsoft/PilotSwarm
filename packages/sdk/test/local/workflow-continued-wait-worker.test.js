/**
 * Issue 584, end to end: a full PilotSwarmWorker (PostgreSQL, Duroxide and the Copilot CLI) with the model scripted. An
 * agent state that continues its session starts a durable sub-agent in cycle 1 and reports. The sub-agent finishes between
 * the cycles, so its report waits in the session when cycle 2's prompt arrives, and goes with it. In cycle 2 the agent starts
 * another sub-agent and calls wait. The wait's turn and the second sub-agent's report name no visit; they work for cycle 2.
 *
 * Before the fix the report behind cycle 2's prompt tied every later turn of cycle 2 to cycle 1, which was over: none was
 * run, and the step waited for its deadline. In the second case an administrator holds the provider when cycle 2's prompt
 * arrives, so the budget gate refuses its turn; before the fix the prompt was lost.
 *
 * Each step waits for an event of the session, never for a time.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { startScriptedModel } from "../helpers/scripted-model.mjs";
import { FIXTURE_PROVIDER, registerScriptedProvider } from "../helpers/scripted-workers.js";
import { PilotSwarmClient, PilotSwarmWorker } from "../helpers/local-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { wakeProviderPausedSessions } from "../../src/provider-wake.ts";
import { parseApprovalCommand } from "../../src/workflow/approval.ts";
import { workflowAgentSessionId } from "../../src/workflow/runtime.ts";
import { createWorkflow, respondWorkflowApproval } from "../../src/workflow/service.ts";
import { nodeExecutionIdFor } from "../../src/workflow/store.ts";

const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "test", subject: "continued-wait-owner", email: null, displayName: null };
const ACTOR = { kind: "system", name: "workflow-continued-wait-worker-test" };
const ENDED = ["completed", "failed", "cancelled", "stopped"];
const [FIRST, SECOND] = ["CHILD-ONE", "CHILD-TWO"];
const WAITS = ["the second sub-agent works", "the second sub-agent still works"];
// Longer than waitThreshold (30 s by default): a shorter wait passes inside its turn and starts no turn.
const WAIT_SECONDS = 31;
const resultOf = child => `${child} found the answer`;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

const YAML = JSON.stringify({
    apiVersion: "pilotswarm.dev/v1", kind: "Workflow", metadata: { name: "continued-wait", version: "1.0.0" }, initial: "work",
    states: {
        work: { type: "agent", invoke: { prompt: "Work with your sub-agents." }, session: "continue", timeoutSeconds: 240,
            transition: { next: { again: "gate", finish: "done", failure: "failed" } } },
        gate: { type: "approval", question: "Run the next cycle?", timeoutSeconds: 3_600,
            transition: { next: { approved: "work", rejected: "failed", timed_out: "failed", failure: "failed" } } },
        done: { type: "terminal", outcome: "succeeded", output: "${input}" },
        failed: { type: "terminal", outcome: "failed", output: "${runtime.error}" },
    },
});

async function until(label, check, timeoutMs, evidence = async () => null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const found = await check();
        if (found) return found;
        await pause(200);
    }
    throw new Error(`boundary not reached: ${label}: ${JSON.stringify(await evidence()).slice(0, 6_000)}`);
}

const textOf = message => typeof message?.content === "string" ? message.content : (message?.content ?? []).map(part => part?.text ?? "").join("");
const isStep = body => (body.tools ?? []).some(tool => tool.function?.name === "complete_workflow_node");

describe("a continued agent step that waits for a sub-agent in a later cycle (issue 584, real worker)", () => {
    for (const refused of [false, true]) it(`${refused ? "the budget gate refuses the later cycle's prompt at first: " : ""}the later cycle's wait and its sub-agent's report run in that cycle, which completes with the sub-agents' results`, { timeout: 300_000 }, async () => {
        const env = getEnv();
        const state = { visits: [], turns: [], releaseFirst: false, releaseSecond: false };
        const complete = (outcome, output) => ({ name: "complete_workflow_node",
            args: { outcome, output, operation_id: `op-${outcome}`, node_execution_id: state.visits.at(-1) } });
        const model = await startScriptedModel({ respond: async (body, position) => {
            if (!isStep(body)) {
                const child = [FIRST, SECOND].find(name => position.firstUserText.includes(name));
                if (!child) return { content: "ok" };
                await until(`${child} may finish`, async () => (child === FIRST ? state.releaseFirst : state.releaseSecond), 120_000);
                return { content: resultOf(child) };
            }
            const all = body.messages.map(textOf).join("\n");
            const visit = [...all.matchAll(/WORKFLOW NODE INVOCATION[\s\S]*?"nodeExecutionId":"(nx-[0-9a-f]+)"/g)].at(-1)?.[1];
            if (visit && state.visits.at(-1) !== visit) state.visits.push(visit);
            if (position.step === 0) state.turns.push({ visit, text: position.lastUserText });
            if (state.visits.length === 1) {
                if (position.step === 0) return { tools: [{ name: "spawn_agent", args: { task: `${FIRST}: find the answer.` } }] };
                if (position.step === 1) return { tools: [complete("again", null)] };
                return { content: "Cycle 1 is over." };
            }
            const cycleTurn = state.turns.filter(turn => turn.visit === visit).length;
            if (cycleTurn === 1) {
                if (position.step === 0) return { tools: [{ name: "spawn_agent", args: { task: `${SECOND}: find the answer.` } }] };
                if (position.step === 1) return { tools: [{ name: "wait", args: { seconds: WAIT_SECONDS, reason: WAITS[0] } }] };
                return { content: "Waiting." };
            }
            if (position.step > 0) return { content: "Done." };
            if (all.includes(resultOf(SECOND))) return { tools: [complete("finish", { first: all.includes(resultOf(FIRST)), second: true })] };
            return { tools: [{ name: "wait", args: { seconds: 90, reason: WAITS[1] } }] };
        } });
        const modelProvidersPath = await registerScriptedProvider(env, model.baseUrl);
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        const names = { store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema, factsSchema: env.factsSchema, modelProvidersPath };
        const client = new PilotSwarmClient(names);
        await client.start();
        const worker = new PilotSwarmWorker({ ...names, githubToken: process.env.GITHUB_TOKEN, sessionStateDir: env.sessionStateDir,
            workerNodeId: "continued-wait-a", disableManagementAgents: true, logLevel: "error" });
        await worker.start();
        try {
            const store = catalog.workflowStore(), duroxideClient = client._getDuroxideClient();
            const parentSessionId = randomUUID(), workflowSessionId = randomUUID();
            await catalog.createSession(parentSessionId, { owner: OWNER });
            const created = await createWorkflow({ catalog, store, duroxideClient }, { workflowSessionId, parentSessionId, yaml: YAML, actor: ACTOR,
                operationId: "create", publish: true, start: { inputs: {} }, notifyParent: false });
            expect(created.receipt.valid, JSON.stringify(created.receipt.diagnostics)).toBe(true);
            const runId = created.receipt.run.runId;
            const agentSession = workflowAgentSessionId(runId, "work");
            const eventsOf = async types => (await catalog.getSessionEvents(agentSession, 0, 1_000, types)).map(event => ({ type: event.eventType, data: event.data }));
            const evidence = async () => ({ turns: state.turns.map(turn => [turn.visit, turn.text.slice(-120)]), events: (await eventsOf(["session.turn_started", "session.turn_completed", "session.turn_stopped", "session.wait_started", "session.wait_completed", "session.error"])).map(event => [event.type, JSON.stringify(event.data).slice(0, 160)]) });

            // Cycle 1 is over and its turn has ended; then the first sub-agent finishes and its report reaches the session.
            const approvalId = nodeExecutionIdFor(runId, "root", "gate", 1);
            const approval = await until("the approval between the cycles", async () => (await store.approvals.readMany([approvalId])).get(approvalId) ?? null, 90_000, evidence);
            await until("cycle 1's turn ends", async () => (await eventsOf(["session.turn_completed"])).length > 0, 30_000, evidence);
            // The agent session has the report when its orchestration received the sub-agent's update.
            const reportReceived = async child => {
                const instance = `session-${agentSession}`;
                for (const execution of await duroxideClient.listExecutions(instance)) {
                    if ((await duroxideClient.readExecutionHistory(instance, execution)).some(event => String(event.data).includes("CHILD_UPDATE") && String(event.data).includes(resultOf(child)))) return true;
                }
                return false;
            };
            state.releaseFirst = true;
            await until("the first sub-agent's report reaches the session", () => reportReceived(FIRST), 60_000, evidence);
            const hold = held => catalog.providers.setHold(FIXTURE_PROVIDER, held ? { indefinite: true } : {}, null, true);
            if (refused) await hold(true);
            await respondWorkflowApproval({ catalog, store, duroxideClient }, workflowSessionId, parseApprovalCommand({ operation: "approval_respond",
                operation_id: "next-cycle", run_id: runId, approval_id: approvalId, context_sha256: approval.contextSha256, decision: "approved" }),
                { kind: "user", provider: OWNER.provider, subject: OWNER.subject });

            if (refused) {
                const paused = await until("the gate refuses cycle 2's prompt", async () => {
                    const events = await eventsOf(["session.budget_paused"]);
                    return events.length > 0 ? events : null;
                }, 60_000, evidence);
                expect(paused[0].data.provider).toBe(FIXTURE_PROVIDER);
                expect(state.visits).toHaveLength(1);
                // The release wakes the session as the management API does: by its message, not by the gate's timer.
                await hold(false);
                await wakeProviderPausedSessions(catalog, duroxideClient, FIXTURE_PROVIDER);
            }

            // Cycle 2 waits; the wait's own turn runs in cycle 2 and waits again; only then does the second sub-agent finish.
            // The orchestration's own event (`preserveAffinity`): it armed the timer. The tool call records one before it.
            const waits = async () => (await eventsOf(["session.wait_started"])).filter(event => "preserveAffinity" in event.data).map(event => event.data.reason);
            await until("the wait's turn waits again", async () => (await waits()).includes(WAITS[1]), 90_000, evidence);
            expect((await waits()).slice(-2)).toEqual(WAITS);
            expect(await eventsOf(["session.wait_completed"])).toEqual([{ type: "session.wait_completed", data: { seconds: WAIT_SECONDS } }]);
            state.releaseSecond = true;
            const run = await until("the run ends", async () => {
                const row = await store.readRun(runId);
                return row && ENDED.includes(row.status) ? row : null;
            }, 200_000, evidence);
            const seen = JSON.stringify(await evidence());
            expect(run, seen).toMatchObject({ status: "completed", terminalOutcome: "succeeded", terminalOutput: { first: true, second: true } });
            // The first sub-agent's report came with cycle 2's prompt: the case under test.
            const second = state.turns.filter(turn => turn.visit === state.visits[1]);
            expect(second[0].text, seen).toContain(resultOf(FIRST));
            // The prompt's turn, the finished wait's turn and the turn of the second sub-agent's report.
            expect(second, seen).toHaveLength(3);
            expect(second[1].text, seen).toContain(`The ${WAIT_SECONDS} second wait is now complete.`);
            expect(second[2].text, seen).toContain(resultOf(SECOND));
            expect(await eventsOf(["session.turn_stopped"]), seen).toEqual([]);
        } finally {
            await worker.stop();
            await client.stop();
            await catalog.close();
            await model.close();
        }
    });
});
