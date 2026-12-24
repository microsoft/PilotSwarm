/**
 * Session turn control, phase A5: Stop and Steer through the real Copilot
 * CLI (design 7.3; Spec US-1, US-2, US-3, US-7). The model is scripted: these
 * cases prove what the runtime does with a control, so the model only takes
 * the next step. A real model's rate limit started the turn again, and the
 * cases that count turns then failed. runtime-paths-real-model.test.js proves
 * that a real model reads a steer.
 *
 * Controls enter through `catalog.turnControlAdd`, as the API does (the
 * client surfaces are workstream C's). The window cases use the
 * session-scoped `hold` fault action (plan P23): a hold blocks only its own
 * session, so these cases run concurrently with the rest of the file.
 *
 * Prompts ask for tool calls, so a turn has model calls and tool boundaries
 * where a steer can land; every assertion is on the durable record (outcome
 * events, confirmations, transcript), not on what the model writes.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, it, beforeAll, afterAll } from "vitest";
import { preflightChecks, useSuiteEnv } from "../helpers/local-env.js";
import { withClient } from "../helpers/local-workers.js";
import { createCatalog, waitForEventCount } from "../helpers/cms-helpers.js";
import { assert, assertEqual } from "../helpers/assertions.js";
import { armFaultHold } from "../../src/fault-injection.ts";
import { readTurnCommitFile } from "../../src/snapshot-protocol.ts";
import { TURN_CONTROL_EVENT_TYPES as EV } from "../../src/turn-control-contract.ts";
import { TURN_CONTROL_ORCHESTRATION, until, outcomesOf, awaitOutcome } from "../helpers/turn-control-harness.mjs";
import { createNativeToolWorkload } from "../helpers/native-tool-workload.mjs";
import { messageText, requestPosition } from "../helpers/scripted-model.mjs";
import { answersFor, useScriptedModel, withoutCliNotices } from "../helpers/scripted-suite.mjs";

const TIMEOUT = 300_000;
const REPLY_TIMEOUT = 180_000;
const getEnv = useSuiteEnv(import.meta.url);
const model = useScriptedModel(import.meta.url);

const releaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tc-release-"));
const savedReleaseDir = process.env.PILOTSWARM_FAULT_RELEASE_DIR;
beforeAll(async () => {
    await preflightChecks();
    process.env.PILOTSWARM_FAULT_RELEASE_DIR = releaseDir;
});
afterAll(() => {
    if (savedReleaseDir === undefined) delete process.env.PILOTSWARM_FAULT_RELEASE_DIR;
    else process.env.PILOTSWARM_FAULT_RELEASE_DIR = savedReleaseDir;
    fs.rmSync(releaseDir, { recursive: true, force: true });
});

const release = (point, sessionId) => fs.writeFileSync(path.join(releaseDir, `${point}.${sessionId}`), "");
/** Wait until the worker has reached a session-scoped hold (it writes `<point>.<session>.held`). */
const waitForHold = (point, sessionId) => until(
    () => fs.existsSync(path.join(releaseDir, `${point}.${sessionId}.held`)),
    `the ${point} hold was reached`,
    REPLY_TIMEOUT,
);
const actor = { kind: "user", provider: "dev", subject: "alice" };
const steer = (catalog, sessionId, text) => catalog.turnControlAdd(sessionId, "steer", text, randomUUID(), actor);
const stop = (catalog, sessionId) => catalog.turnControlAdd(sessionId, "stop", "Stopped by user", randomUUID(), actor);
const events = (catalog, sessionId, type) => catalog.getSessionEvents(sessionId).then((all) => all.filter((e) => e.eventType === type));

/** A session on one in-process worker with the scripted model, plus a catalog. */
async function withTurnControl(fn) {
    const env = getEnv();
    await withClient(env, {}, async (client, worker) => {
        const catalog = await createCatalog(env);
        const workloads = [];
        try {
            await fn({
                env, client, worker, catalog,
                async startWorkload() {
                    const workload = await createNativeToolWorkload();
                    workloads.push(workload);
                    return workload;
                },
            });
        } finally {
            const closed = await Promise.allSettled(workloads.map(workload => workload.close()));
            await catalog.close?.();
            const errors = closed.filter(result => result.status === "rejected").map(result => result.reason);
            if (errors.length) throw new AggregateError(errors, "Native test workload cleanup failed");
        }
    });
}

/** The backend pid of the worker's LISTEN connection (test-only look inside the worker). */
const listenerPid = (worker) => worker._turnControlHub?.listener?.processID ?? null;

/** One bash call of the scripted model, in the foreground unless `args` says otherwise. */
const bash = (command, args = {}) => ({ tools: [{ name: "bash", args: { command, description: "Run the test command", initial_wait: 120, ...args } }] });
const ALPHA_BETA = answersFor({ "word BETA": [{ content: "BETA" }], "word ALPHA": [{ content: "ALPHA" }] });
const STEER_ANSWER = [{ content: "Finished, and here is the word KIWI." }];
const isSteer = (message) => message.role === "user" && messageText(message).includes("KIWI");
/**
 * The session's transcript has the word that the steer asks for, and the model request that this answers carried the
 * steer. Returns the messages of that request. They show what came first: the worker stores its record of a confirmed
 * steer apart from the CLI's events, so the order of the stored events does not.
 */
const steerAnswered = async (catalog, sid) => {
    const answer = (await events(catalog, sid, "assistant.message")).find((a) => String(a.data?.content ?? "").includes("KIWI"));
    assert(answer, "the model's answer to the steer is in the transcript");
    const request = model().requests.find(({ index }) => answer.data.apiCallId === `fixture-${index}`);
    assert(request?.body.messages.some(isSteer), "that model request carries the steer");
    return request.body.messages;
};
const steerConfirmed = (catalog, sid, seq) => until(async () => (await events(catalog, sid, EV.steerConfirmed)).find((e) => e.data.seq === seq), "the run confirmed the steer", REPLY_TIMEOUT);
/** The model runs the four commands in order, with or without a steer among them, and then answers what it was asked last. */
const multiTool = (tag, command) => {
    const calls = [bash(`${command} && echo ${tag}-1`), bash(`echo ${tag}-2`), bash(`echo ${tag}-3`), bash(`echo ${tag}-4`)];
    return (request) => {
        const body = withoutCliNotices(request);
        const called = body.messages.filter((message) => message.role === "assistant" && message.tool_calls?.length).length;
        return calls[called] ?? (requestPosition(body).lastUserText.includes("KIWI") ? STEER_ANSWER[0] : { content: "All four commands ran." });
    };
};
const MULTI_TOOL = (tag, command) => `Use the bash tool four separate times, one call each: run \`${command} && echo ${tag}-1\`, then \`echo ${tag}-2\`, then \`echo ${tag}-3\`, then \`echo ${tag}-4\`. After the last call, reply with one short sentence.`;

describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control with the real CLI (design 7.3)", () => {
    it("a steer during a multi-tool turn is delivered before the next model call", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ client, catalog, startWorkload }) => {
            const workload = await startWorkload();
            const session = await client.createSession();
            const sid = session.sessionId;
            model().setResponder(multiTool("mt", workload.command));
            await session.send(MULTI_TOOL("mt", workload.command));
            await waitForEventCount(catalog, sid, "tool.execution_start", 1, REPLY_TIMEOUT);
            await until(workload.hasRequest, "the native request reached the test service", REPLY_TIMEOUT);
            const added = await steer(catalog, sid, "Also mention the word KIWI in your final sentence.");
            await workload.close();
            await session.wait(REPLY_TIMEOUT);
            assertEqual(await awaitOutcome(catalog, sid, added.seq, "multi-tool"), "delivered");
            await steerConfirmed(catalog, sid, added.seq);
            assertEqual((await events(catalog, sid, EV.steer)).length, 1, "the steer is in the transcript once");
            await steerAnswered(catalog, sid);
        });
    });

    it("a steer during a long tool call is delivered after the tool ends", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ client, catalog, startWorkload }) => {
            const workload = await startWorkload();
            const session = await client.createSession();
            const sid = session.sessionId;
            model().setResponder(answersFor({
                "KIWI": STEER_ANSWER,
                "Use the bash tool once": [bash(workload.command), { content: "The request finished." }],
                "word NEXT": [{ content: "NEXT" }],
            }));
            await session.send(`Use the bash tool once, in the foreground, to fetch the result of this test service request: \`${workload.command}\`. Then reply with one short sentence.`);
            await waitForEventCount(catalog, sid, "tool.execution_start", 1, REPLY_TIMEOUT);
            await until(workload.hasRequest, "the native request reached the test service", REPLY_TIMEOUT);
            const added = await steer(catalog, sid, "Also mention the word KIWI in your reply.");
            await workload.close();
            await session.wait(REPLY_TIMEOUT);
            assertEqual(await awaitOutcome(catalog, sid, added.seq, "long tool"), "delivered");
            await steerConfirmed(catalog, sid, added.seq);
            assert((await events(catalog, sid, "tool.execution_complete")).length > 0, "the tool ended");
            const messages = await steerAnswered(catalog, sid);
            const toolResultAt = messages.findIndex((message) => message.role === "tool");
            assert(toolResultAt >= 0 && messages.findIndex(isSteer) > toolResultAt, "the model got the steer after the result of the tool");
        });
    });

    it("a late steer (after the final model call) is carried, runs in the next turn and is in the transcript once", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ client, catalog }) => {
            const session = await client.createSession();
            const sid = session.sessionId;
            armFaultHold("turn.control.before-writeback", sid);
            model().setResponder(ALPHA_BETA);
            await session.send("Reply with the single word ALPHA.");
            await waitForEventCount(catalog, sid, "assistant.message", 1, REPLY_TIMEOUT);
            await waitForHold("turn.control.before-writeback", sid);
            const added = await steer(catalog, sid, "Reply with the single word BETA.");
            release("turn.control.before-writeback", sid);
            assertEqual(await awaitOutcome(catalog, sid, added.seq, "late"), "carried");
            const [closed] = await until(async () => {
                const found = (await events(catalog, sid, EV.carriedSteersClosed)).filter((e) => e.data.seqs.includes(added.seq));
                return found.length ? found : null;
            }, "the carried steer was closed", REPLY_TIMEOUT);
            assertEqual(closed.data.reason, "ran", "the next turn ran it");
            await waitForEventCount(catalog, sid, "assistant.message", 2, REPLY_TIMEOUT);
            assertEqual((await events(catalog, sid, EV.steer)).length, 1, "the steer is in the transcript once");
            const asUser = (await events(catalog, sid, "user.message")).filter((e) => JSON.stringify(e.data).includes("BETA"));
            assertEqual(asUser.length, 0, "the carried steer is not recorded again as a prompt");
        });
    });

    it("a Stop during a turn: stopped, no retry, the session is idle", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ client, catalog, startWorkload }) => {
            const workload = await startWorkload();
            const session = await client.createSession();
            const sid = session.sessionId;
            model().setResponder(answersFor({
                "KIWI": STEER_ANSWER,
                "Use the bash tool once": [bash(workload.command), { content: "The request finished." }],
                "word NEXT": [{ content: "NEXT" }],
            }));
            await session.send(`Use the bash tool once, in the foreground, to fetch the result of this test service request: \`${workload.command}\`. Then reply with one short sentence.`);
            await waitForEventCount(catalog, sid, "tool.execution_start", 1, REPLY_TIMEOUT);
            await until(workload.hasRequest, "the native request reached the test service", REPLY_TIMEOUT);
            const added = await stop(catalog, sid);
            assertEqual(await awaitOutcome(catalog, sid, added.seq, "stop"), "stopped");
            await until(() => !workload.alive(), "the stopped native command is gone", 5_000);
            await until(async () => (await catalog.getSession(sid))?.state === "idle", "the session is idle", REPLY_TIMEOUT);
            assertEqual((await events(catalog, sid, "session.turn_started")).length, 1, "the turn was not retried");
            const next = await session.sendAndWait("Reply with the single word NEXT.", REPLY_TIMEOUT);
            assertEqual(next, "NEXT", "the session takes the next prompt");
        });
    });

    it("a Stop with a pending steer ends the turn stopped and the steer not delivered", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ client, catalog, startWorkload }) => {
            const workload = await startWorkload();
            const session = await client.createSession();
            const sid = session.sessionId;
            model().setResponder(answersFor({
                "KIWI": STEER_ANSWER,
                "Use the bash tool once": [bash(workload.command), { content: "The request finished." }],
                "word NEXT": [{ content: "NEXT" }],
            }));
            await session.send(`Use the bash tool once, in the foreground, to fetch the result of this test service request: \`${workload.command}\`. Then reply with one short sentence.`);
            await waitForEventCount(catalog, sid, "tool.execution_start", 1, REPLY_TIMEOUT);
            await until(workload.hasRequest, "the native request reached the test service", REPLY_TIMEOUT);
            const pending = await steer(catalog, sid, "Mention KIWI in your reply.");
            const added = await stop(catalog, sid);
            assert(pending.seq && added.seq, "both controls were accepted");
            assertEqual(await awaitOutcome(catalog, sid, added.seq, "pending-steer stop"), "stopped");
            assertEqual(await awaitOutcome(catalog, sid, pending.seq, "pending steer"), "not_delivered");
            await until(() => !workload.alive(), "the stopped native command is gone", 5_000);
            await until(async () => (await catalog.getSession(sid))?.state === "idle", "the session is idle", REPLY_TIMEOUT);
            assertEqual((await events(catalog, sid, "session.turn_started")).length, 1, "the turn was not retried");
        });
    });

    it("a Stop after a steer moved a long shell to the background ends the turn within 2 s and stops the shell", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ client, catalog, startWorkload }) => {
            const workload = await startWorkload();
            const alive = workload.alive;
            const session = await client.createSession();
            const sid = session.sessionId;
            model().setResponder(answersFor({
                "KIWI": STEER_ANSWER,
                "Use the bash tool once": [bash(workload.command), { content: "The request finished." }],
                "word NEXT": [{ content: "NEXT" }],
            }));
            await session.send(`Use the bash tool once, in the foreground (not in the background), to fetch the result of this test service request: \`${workload.command}\`. Then reply with one short sentence.`);
            await waitForEventCount(catalog, sid, "tool.execution_start", 1, REPLY_TIMEOUT);
            await until(workload.hasRequest, "the native request reached the test service", REPLY_TIMEOUT);
            const steered = await steer(catalog, sid, "Also mention the word KIWI in your reply.");
            // The CLI takes an immediate message during a sync shell by moving
            // the shell to the background; the model then answers while the
            // shell keeps running and the turn stays open.
            await steerConfirmed(catalog, sid, steered.seq);
            await until(async () => (await events(catalog, sid, "assistant.message")).some((e) => String(e.data?.content ?? "").includes("KIWI")), "the model answered the steer", REPLY_TIMEOUT);
            await steerAnswered(catalog, sid);
            assert(alive(), "the backgrounded shell is still running");
            assertEqual((await catalog.getSession(sid))?.state, "running", "the turn is still open");

            const stoppedAt = Date.now();
            const added = await stop(catalog, sid);
            assertEqual(await awaitOutcome(catalog, sid, added.seq, "stop with a background shell"), "stopped");
            const ms = Date.now() - stoppedAt;
            console.log(`  stop with a background shell: outcome after ${ms} ms`);
            assert(ms <= 2_000, `the Stop ended the turn within 2 s (${ms} ms)`);
            await until(() => !alive(), "the shell is gone", 5_000);

            // The warm session is usable at once: the next prompt runs and
            // answers normally, without a busy error and without a new hydrate.
            await until(async () => (await catalog.getSession(sid))?.state === "idle", "the session is idle", REPLY_TIMEOUT);
            const hydratedBefore = (await events(catalog, sid, "session.hydrated")).length;
            const next = await session.sendAndWait("Reply with the single word NEXT.", REPLY_TIMEOUT);
            assertEqual(next, "NEXT", "the next turn answered, without a busy error");
            assertEqual((await events(catalog, sid, "session.hydrated")).length, hydratedBefore, "no extra hydrate");
            assertEqual((await catalog.getSession(sid))?.state, "idle", "the session is idle after the next turn");
        });
    });

    it("a Stop ends the commands the stopped turn started, not a background command from an earlier turn", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ client, catalog, startWorkload }) => {
            const earlier = await startWorkload();
            const current = await startWorkload();
            const session = await client.createSession();
            const sid = session.sessionId;
            model().setResponder(answersFor({
                "KIWI": STEER_ANSWER,
                "Call the bash tool exactly once": [bash(earlier.command, { mode: "async", detach: true }), { content: "STARTED" }],
                "Use the bash tool once": [bash(current.command), { content: "The request finished." }],
            }));
            await session.sendAndWait(`Call the bash tool exactly once with mode "async" and detach true to fetch this test service result: \`${earlier.command}\`. Do not wait for it. Then reply with the single word STARTED.`, REPLY_TIMEOUT);
            await until(() => earlier.hasRequest() && earlier.alive(), "turn 1 left a background command running", 15_000);

            await session.send(`Use the bash tool once, in the foreground (not in the background), to fetch the result of this test service request: \`${current.command}\`. Then reply with one short sentence.`);
            await until(() => current.hasRequest() && current.alive(), "turn 2 started its command", REPLY_TIMEOUT);
            const steered = await steer(catalog, sid, "Also mention the word KIWI in your reply.");
            await until(async () => (await events(catalog, sid, EV.steerConfirmed)).some((e) => e.data.seq === steered.seq), "the steer was confirmed", REPLY_TIMEOUT);

            const stoppedAt = Date.now();
            const added = await stop(catalog, sid);
            assertEqual(await awaitOutcome(catalog, sid, added.seq, "stop of turn 2"), "stopped");
            const ms = Date.now() - stoppedAt;
            assert(ms <= 2_000, `the Stop ended turn 2 within 2 s (${ms} ms)`);
            await until(() => !current.alive(), "turn 2's command is gone", 5_000);
            assert(earlier.alive(), "turn 1's background command still runs");
        });
    });

    it("a Stop and a steer held before the initial send: no model run, the Stop ends stopped and the steer not delivered (P21)", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ client, catalog }) => {
            const session = await client.createSession();
            const sid = session.sessionId;
            armFaultHold("turn.control.before-send", sid);
            model().setResponder(ALPHA_BETA);
            await session.send("Reply with the single word ALPHA.");
            await waitForHold("turn.control.before-send", sid);
            await until(async () => (await catalog.getSession(sid))?.turnHigh >= 0, "turn start ran");
            const pending = await steer(catalog, sid, "Reply with the single word BETA.");
            const added = await stop(catalog, sid);
            release("turn.control.before-send", sid);
            assertEqual(await awaitOutcome(catalog, sid, added.seq, "held stop"), "stopped");
            assertEqual(await awaitOutcome(catalog, sid, pending.seq, "held steer"), "not_delivered");
            assertEqual((await events(catalog, sid, "assistant.message")).length, 0, "the model never ran");
        });
    });

    it("a steer held before the initial send is delivered right after it (P21)", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ client, catalog, startWorkload }) => {
            const workload = await startWorkload();
            const session = await client.createSession();
            const sid = session.sessionId;
            armFaultHold("turn.control.before-send", sid);
            model().setResponder(multiTool("held", workload.command));
            await session.send(MULTI_TOOL("held", workload.command));
            await waitForHold("turn.control.before-send", sid);
            await until(async () => (await catalog.getSession(sid))?.turnHigh >= 0, "turn start ran");
            const added = await steer(catalog, sid, "Also mention the word KIWI in your final sentence.");
            release("turn.control.before-send", sid);
            await until(workload.hasRequest, "the native request reached the test service", REPLY_TIMEOUT);
            await workload.close();
            await session.wait(REPLY_TIMEOUT);
            assertEqual(await awaitOutcome(catalog, sid, added.seq, "held steer"), "delivered");
            await steerAnswered(catalog, sid);
        });
    });

    for (const point of ["turn.control.before-writeback", "turn.control.after-writeback"]) {
        it(`a steer racing the end-of-turn write (${point.split(".").pop()}) gets its serialized outcome`, { timeout: TIMEOUT }, async () => {
            await withTurnControl(async ({ client, catalog }) => {
                const session = await client.createSession();
                const sid = session.sessionId;
                armFaultHold(point, sid);
                model().setResponder(ALPHA_BETA);
                await session.send("Reply with the single word ALPHA.");
                await waitForEventCount(catalog, sid, "assistant.message", 1, REPLY_TIMEOUT);
                await waitForHold(point, sid);
                const added = await steer(catalog, sid, "Reply with the single word BETA.");
                release(point, sid);
                if (point === "turn.control.after-writeback") {
                    // The end-of-turn write closed the turn under the row lock: the add came after it.
                    await session.wait(REPLY_TIMEOUT);
                    assertEqual(JSON.stringify(added), JSON.stringify({ refused: "no_turn" }), "writeback already closed the turn");
                    assertEqual((await events(catalog, sid, EV.steer)).length, 0, "no steer was recorded");
                    assertEqual((await events(catalog, sid, "assistant.message")).length, 1, "no carried turn ran");
                    return;
                }
                assert(added.seq, "the steer was accepted before the end-of-turn write");
                assertEqual(await awaitOutcome(catalog, sid, added.seq, point), "carried");
                await waitForEventCount(catalog, sid, "assistant.message", 2, REPLY_TIMEOUT);
                assertEqual((await outcomesOf(catalog, sid, added.seq)).length, 1, "one outcome");
            });
        });
    }

    it("a Stop when the turn already finished is too late; a late steer is not delivered (D5)", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ client, catalog }) => {
            const session = await client.createSession();
            const sid = session.sessionId;
            armFaultHold("turn.control.before-writeback", sid);
            model().setResponder(ALPHA_BETA);
            await session.send("Reply with the single word ALPHA.");
            await waitForEventCount(catalog, sid, "assistant.message", 1, REPLY_TIMEOUT);
            await waitForHold("turn.control.before-writeback", sid);
            const late = await steer(catalog, sid, "Reply with the single word BETA.");
            const added = await stop(catalog, sid);
            release("turn.control.before-writeback", sid);
            assertEqual(await awaitOutcome(catalog, sid, added.seq, "too late"), "too_late");
            assertEqual(await awaitOutcome(catalog, sid, late.seq, "late steer"), "not_delivered");
        });
    });

    it("a turn without controls writes no outcome and saves no cursor", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ env, client, catalog }) => {
            const session = await client.createSession();
            const sid = session.sessionId;
            model().setResponder(ALPHA_BETA);
            await session.sendAndWait("Reply with the single word ALPHA.", REPLY_TIMEOUT);
            assertEqual((await events(catalog, sid, EV.outcome)).length, 0);
            const commit = readTurnCommitFile(path.join(env.sessionStateDir, sid));
            assert(commit, "the turn was saved");
            assertEqual(commit.result?.controlCursor, undefined, "no cursor field");
        });
    });

    it("a lost notification (the LISTEN connection killed) still delivers the steer within the 5 s look", { timeout: TIMEOUT }, async () => {
        await withTurnControl(async ({ env, client, worker, catalog, startWorkload }) => {
            const workload = await startWorkload();
            const admin = new pg.Client({ connectionString: env.store });
            await admin.connect();
            try {
                const session = await client.createSession();
                const sid = session.sessionId;
                model().setResponder(multiTool("lost", workload.command));
                await session.send(MULTI_TOOL("lost", workload.command));
                await waitForEventCount(catalog, sid, "tool.execution_start", 1, REPLY_TIMEOUT);
                await until(workload.hasRequest, "the native request reached the test service", REPLY_TIMEOUT);
                const pid = listenerPid(worker);
                assert(pid, "the worker listens");
                await admin.query("SELECT pg_terminate_backend($1)", [pid]);
                const addedAt = Date.now();
                const added = await steer(catalog, sid, "Also mention the word KIWI in your final sentence.");
                const [confirmed] = await until(async () => {
                    const found = (await events(catalog, sid, EV.steerConfirmed)).filter((e) => e.data.seq === added.seq);
                    return found.length ? found : null;
                }, "the steer was confirmed", REPLY_TIMEOUT);
                const ms = Date.now() - addedAt;
                console.log(`  lost notification: steer confirmed ${ms} ms after it was accepted`);
                assert(confirmed, "confirmed");
                assert(ms <= 5_000 + 3_000, `delivered within the look interval plus one tool call (${ms} ms)`);
                await workload.close();
                await session.wait(REPLY_TIMEOUT);
                assertEqual(await awaitOutcome(catalog, sid, added.seq, "lost"), "delivered");
            } finally {
                await admin.end();
            }
        });
    });

    it("worker stop() closes the LISTEN connection", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const admin = new pg.Client({ connectionString: env.store });
        await admin.connect();
        try {
            const alive = async (pid) => (await admin.query(
                "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND application_name = 'pilotswarm-turn-control'", [pid],
            )).rowCount > 0;
            let pid = null;
            await withClient(env, {}, async (_client, worker) => {
                pid = listenerPid(worker);
                assert(pid, "the worker opened a LISTEN connection");
                assert(await alive(pid), "it is open while the worker runs");
            });
            await until(async () => !(await alive(pid)), "the LISTEN connection is closed after stop", 10_000);
        } finally {
            await admin.end();
        }
    });
});
