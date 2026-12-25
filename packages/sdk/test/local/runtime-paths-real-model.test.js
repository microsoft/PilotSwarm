/**
 * What only a real model can show about the runtime paths that the scripted
 * tests cover: that its provider accepts every worker tool, that each tool of
 * the session reaches it, and that it finds an always-on tool in its tool list,
 * starts and survives an interrupted timer, asks for a wait on the same worker,
 * asks the user, reads a steer, and checks on a sub-agent.
 *
 * The rules of each path are proven with a scripted model: contracts,
 * tool-name-collisions, wait-interrupt, wait-affinity, durability, turn-control
 * and sub-agents/check-agents. Each case here is one sample of the default
 * model. The file runs in the suite's real-model step
 * (test/real-model-files.json).
 *
 * Two cases can use another model: PS_INTERRUPT_TEST_MODEL selects the one of
 * the timer case, and the case that repeats the tool list takes one of
 * LIST_MODELS.
 *
 * Run: npx vitest run test/local/runtime-paths-real-model.test.js
 */

import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { preflightChecks, useSuiteEnv } from "../helpers/local-env.js";
import { withClient } from "../helpers/local-workers.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { createNativeToolWorkload } from "../helpers/native-tool-workload.mjs";
import { childStatusReport, factReadBack, listedToolNames, replyAfter, replyDuringTimer, runtimeTimer } from "../helpers/tool-results.mjs";
import { awaitOutcome, until } from "../helpers/turn-control-harness.mjs";

const TIMEOUT = 300_000;
const TURN_TIMEOUT = 180_000;
const INTERRUPT_MODEL = process.env.PS_INTERRUPT_TEST_MODEL || "";
/** Models that repeat a long list in full, by preference. In 5 of 40 answers, gpt-5.6-terra left out two names. */
const LIST_MODELS = ["gpt-5.6-sol", "gpt-6.1-sol"];
const getEnv = useSuiteEnv(import.meta.url);

async function withCatalog(env, opts, fn) {
    const catalog = await createCatalog(env);
    try {
        await withClient(env, opts, (client, worker) => fn(client, catalog, worker));
    } finally {
        await catalog.close();
    }
}

describe("runtime paths on a real model", () => {
    beforeAll(async () => { await preflightChecks(); });

    it("gets every worker tool, finds an always-on one and uses it", { timeout: TIMEOUT }, async () => {
        await withCatalog(getEnv(), {}, async (client, catalog, worker) => {
            // The provider checks the schema of each tool before the model runs.
            const session = await client.createSession({ toolNames: [...worker.toolRegistry.keys()] });
            await session.sendAndWait(
                "Store one durable fact with the key probe/color and the value teal. Read it back, then reply with only the value that you read.",
                TURN_TIMEOUT,
            );
            const events = await catalog.getSessionEvents(session.sessionId);
            const read = factReadBack(events, { key: "probe/color", value: "teal" });
            expect(read, "store_fact stored the value, and a later read_facts returned it").not.toBeNull();
            expect(replyAfter(events, read.seq, (text) => /teal/i.test(text)), "the reply comes after the read").not.toBeNull();
        });
    });

    it("repeats every tool that the session gave it", { timeout: TIMEOUT }, async () => {
        await withCatalog(getEnv(), {}, async (client, _catalog, worker) => {
            const model = LIST_MODELS.map((name) => worker.modelProviders.normalize(name)).find(Boolean);
            expect(model, `this case needs one of these models in the catalog: ${LIST_MODELS.join(", ")}`).toBeDefined();
            const session = await client.createSession({
                model,
                excludedTools: ["mcp:*"],
                systemMessage: {
                    mode: "customize",
                    sections: { tool_efficiency: { action: "remove" }, last_instructions: { action: "remove" } },
                    content: "This conversation checks which tool definitions reached you. Do not call any tool. "
                        + "Answer from the tool definitions themselves, not from these instructions and not from memory.",
                },
            });
            const answer = await session.sendAndWait(
                "List ALL the tools that you can call: every tool that is defined for you right now, also the built-in ones for files, shell, search and web. "
                + "Go through the definitions one by one, from the first to the last. Do not skip, group, shorten or rename any tool. "
                + "Do not add a tool that is only mentioned in the instructions but not defined. "
                + "Answer with one JSON array of the exact tool names and nothing else.",
                TURN_TIMEOUT,
            );
            const { tools } = await worker.sessionManager.get(session.sessionId).getCopilotSession().rpc.tools.getCurrentMetadata();
            const given = listedToolNames(JSON.stringify(tools.map((tool) => tool.name)));
            expect(given, "the session has its always-on tools").toEqual(expect.arrayContaining(["bash", "store_fact", "wait"]));
            const listed = listedToolNames(answer);
            expect(listed, `no list of tool names: ${answer}`).not.toBeNull();
            expect({
                missing: given.filter((name) => !listed.includes(name)),
                notGiven: listed.filter((name) => !given.includes(name)),
            }, `${model} was given ${given.length} tools`).toEqual({ missing: [], notGiven: [] });
        });
    });

    it("answers a message that interrupts its timer, and goes on when the timer ends", { timeout: TIMEOUT }, async () => {
        await withCatalog(getEnv(), { client: { waitThreshold: 0 } }, async (client, catalog) => {
            const session = await client.createSession({
                ...(INTERRUPT_MODEL ? { model: INTERRUPT_MODEL } : {}),
                systemMessage: {
                    mode: "replace",
                    content: "When the user asks for a timer, call the wait tool with the exact seconds and reason. "
                        + "If a message interrupts the timer, answer it with one short sentence. "
                        + "When the timer has ended, reply with exactly TIMER-ENDED.",
                },
            });
            await session.send('Start a 20 second timer with the reason "interrupt check".');
            const eventsNow = () => catalog.getSessionEvents(session.sessionId);
            const asked = (data) => data.seconds === 20;
            await until(async () => runtimeTimer(await eventsNow(), asked).started, "the timer started", TURN_TIMEOUT);
            await session.send("hey are you there?");
            const ended = await until(async () => runtimeTimer(await eventsNow(), asked).completed, "the timer ended", TURN_TIMEOUT);
            expect(replyDuringTimer(await eventsNow(), "hey are you there?", asked), "the model's own reply came before the timer ended").not.toBeNull();
            await until(async () => replyAfter(await eventsNow(), ended.seq, (text) => text.includes("TIMER-ENDED")), "the turn after the timer", TURN_TIMEOUT);
        });
    });

    it("asks for a wait on the same worker, and goes on after it", { timeout: TIMEOUT }, async () => {
        await withCatalog(getEnv(), { client: { waitThreshold: 0 } }, async (client, catalog) => {
            const session = await client.createSession();
            await session.send(
                "Your next step depends on a file on this worker's local disk. Wait durably for 5 seconds in the way that keeps you on this worker. "
                + "After the wait, reply with exactly SAME-WORKER.",
            );
            const eventsNow = () => catalog.getSessionEvents(session.sessionId);
            const ended = await until(async () => runtimeTimer(await eventsNow(), () => true).completed, "the wait ended", TURN_TIMEOUT);
            expect(ended.data.seconds).toBe(5);
            const [requested, started] = (await eventsNow()).filter((event) => event.eventType === "session.wait_started").map((event) => event.data);
            expect(requested, "what the model asked for").toMatchObject({ seconds: 5, preserveWorkerAffinity: true });
            expect(started, "what the runtime started").toMatchObject({ seconds: 5, reason: requested.reason, preserveAffinity: true });
            await until(async () => replyAfter(await eventsNow(), ended.seq, (text) => text.includes("SAME-WORKER")), "the turn after the wait", TURN_TIMEOUT);
        });
    });

    it("starts a sub-agent and checks on it", { timeout: TIMEOUT }, async () => {
        await withCatalog(getEnv(), {}, async (client, catalog) => {
            const session = await client.createSession();
            await session.send(
                "Do these steps in order. 1. Use spawn_agent to start one sub-agent with the task: Reply with the word hello. "
                + "2. Call check_agents once. 3. Reply with one line: CHILD-ID followed by the full id of the sub-agent that check_agents reported.",
            );
            const child = await until(async () => (await catalog.listSessions()).find((row) => row.parentSessionId === session.sessionId), "the child session", TURN_TIMEOUT);
            const report = await until(async () => childStatusReport(await catalog.getSessionEvents(session.sessionId), child.sessionId),
                "a check_agents result with the child's id and status", TURN_TIMEOUT);
            // spawn_agent gives the id too, so only a reply after the report counts.
            await until(async () => replyAfter(await catalog.getSessionEvents(session.sessionId), report.seq,
                (text) => text.includes("CHILD-ID") && text.includes(child.sessionId)), "the reply with the child's id, after the report", TURN_TIMEOUT);
        });
    });

    it("asks the user and uses the answer", { timeout: TIMEOUT }, async () => {
        await withCatalog(getEnv(), {}, async (client) => {
            const questions = [];
            const session = await client.createSession({
                systemMessage: {
                    mode: "replace",
                    content: "Before you answer, always use the ask_user tool to ask which city the user means. Then answer about that city in one sentence that names it.",
                },
                onUserInputRequest: async (request) => {
                    questions.push(request.question);
                    return { answer: "Tokyo", wasFreeform: true };
                },
            });
            const answer = await session.sendAndWait("What is the population?", TURN_TIMEOUT, undefined, { requiredTool: "ask_user" });
            expect(questions.length).toBeGreaterThan(0);
            expect(answer).toContain("Tokyo");
        });
    });

    it("reads a steer that arrives during its tool call", { timeout: TIMEOUT }, async () => {
        await withCatalog(getEnv(), {}, async (client, catalog) => {
            const workload = await createNativeToolWorkload();
            try {
                const session = await client.createSession();
                await session.send(`Use the bash tool once, in the foreground, to fetch the result of this test service request: \`${workload.command}\`. Then reply with one short sentence.`);
                await until(workload.hasRequest, "the native request reached the test service", TURN_TIMEOUT);
                const added = await catalog.turnControlAdd(session.sessionId, "steer", "Also write the word KIWI in your reply.", randomUUID(),
                    { kind: "user", provider: "test", subject: "alice" });
                await workload.close();
                await session.wait(TURN_TIMEOUT);
                expect(await awaitOutcome(catalog, session.sessionId, added.seq, "steer")).toBe("delivered");
                expect(replyAfter(await catalog.getSessionEvents(session.sessionId), 0, (text) => text.includes("KIWI")), "the reply to the steer").not.toBeNull();
            } finally {
                await workload.close();
            }
        });
    });
});
