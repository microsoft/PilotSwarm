/**
 * Session turn control, phase A5: a stale worker comes back (design 3.9,
 * 7.5; Spec US-5 #7; research O2-O4).
 *
 * Worker A runs a turn and is frozen (SIGSTOP), so it stops renewing its
 * activity lock; duroxide gives the same runTurn work item to worker B,
 * which finishes the turn. Then A goes on (SIGCONT):
 *
 *   M1  A was frozen during its model run: its lock renewal fails, the
 *       cancellation reaches the activity, and PilotSwarm aborts the turn
 *       within the 2 s poll (O2-O4, observed live). B's result stands.
 *   M2  A was parked just before its end-of-turn write (a P23 hold) and then
 *       frozen: B finishes and ends the turn first. A's late attempt finds
 *       the controls closed and the turn saved; it writes nothing new (it
 *       skips its turn end by P15, or the idempotent turn end repeats B's).
 *
 * Both cases check that the steer has exactly one outcome, `delivered`, and
 * that the store holds one commit for the turn.
 */
import { randomUUID } from "node:crypto";
import { describe, it, beforeAll, afterEach } from "vitest";
import { preflightChecks, useSuiteEnv } from "../helpers/local-env.js";
import { killStoreDir } from "../helpers/kill-harness.js";
import { assert, assertEqual } from "../helpers/assertions.js";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import {
    TURN_CONTROL_ORCHESTRATION, deferred, until, outcomesOf, awaitOutcome, copiesIn, forkedDeployment,
} from "../helpers/turn-control-harness.mjs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readTurnCommitFile, readTurnSentinel } from "../../src/snapshot-protocol.ts";

// The frozen worker's session lock must expire before worker B gets the
// work item (~30-40 s; not exposed to Node).
const TIMEOUT = 420_000;
const REPLY_TIMEOUT = 240_000;
const getEnv = useSuiteEnv(import.meta.url);

beforeAll(async () => { await preflightChecks(); });

const cleanups = [];
afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
        try { await fn(); } catch {}
    }
});

const requestsFor = (d, prompt) => d.model.sessionRequests().filter((r) => JSON.stringify(r.body.messages).includes(prompt));

async function oneCommit(env, sessionId) {
    const store = new FilesystemSessionStore(killStoreDir(env), env.sessionStateDir);
    const probe = await store.probeSnapshot(sessionId);
    assertEqual(probe?.version, 1, "the store holds exactly one commit of the turn");
}

describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("turn control: a stale worker comes back (design 3.9)", () => {
    it("M1: frozen during its model run, worker A is cancelled within the poll after it resumes; B's result stands", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const d = await forkedDeployment(env, cleanups);
        const prompt = "M1 summarize the plan";
        const steer = "M1-STEER mention the risks";
        const step0 = deferred();
        const never = deferred();
        cleanups.push(async () => never.resolve());
        let firstCalls = 0;
        d.model.setResponder(async (_body, position, record) => {
            if (!position.lastUserText.includes(prompt) && !position.firstUserText.includes(prompt)) return { content: "ok" };
            if (position.step === 0 && ++firstCalls === 1) {
                step0.resolve();
                await never.promise;                       // worker A's model call never answers
            }
            return { content: JSON.stringify(record.body.messages).includes(steer) ? `answer:${prompt}` : `answer-without-steer:${prompt}` };
        });
        // A observation probe: the cancel poll prints a fault-injection hit line.
        const a = await d.fork("m1-a", { faultInject: "turn.control.cancel-observed:log" });
        const { sessionId, session } = await d.session();
        await session.send(prompt);
        await step0.promise;
        d.pause(a);
        cleanups.push(async () => { try { d.resume(a); } catch {} });
        d.alive.delete("kill-m1-a");
        const added = await d.steer(sessionId, steer);
        await d.fork("m1-b");
        assertEqual(await session.wait(REPLY_TIMEOUT), `answer:${prompt}`, "worker B finished the turn with the steer");
        assertEqual(await awaitOutcome(d.catalog, sessionId, added.seq, "m1"), "delivered");

        const resumedAt = Date.now();
        d.resume(a);
        try {
            await until(() => a.logs.some((l) => l.includes("[fault-injection] hit point=turn.control.cancel-observed")),
                "m1: the cancellation reached worker A's activity", 60_000);
        } finally {
            console.log(`  M1 worker A log tail:\n${a.logs.slice(-25).join("\n")}`);
        }
        const cancelMs = Date.now() - resumedAt;
        console.log(`  M1: worker A saw the cancellation ${cancelMs} ms after it resumed`);
        assertEqual((await outcomesOf(d.catalog, sessionId, added.seq)).length, 1, "one outcome for the steer");
        await oneCommit(env, sessionId);
        const bRequests = requestsFor(d, prompt).slice(1);
        for (const r of bRequests) assert(copiesIn(r, steer) <= 1, "the steer is in worker B's conversation at most once");
    });

    it("M2: parked before its save and frozen, worker A resumes after B saved; its late attempt writes nothing new", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const d = await forkedDeployment(env, cleanups);
        const prompt = "M2 summarize the plan";
        const steer = "M2-STEER mention the risks";
        const step0 = deferred();
        const go = deferred();
        d.model.setResponder(async (body, position, record) => {
            if (!position.lastUserText.includes(prompt) && !position.firstUserText.includes(prompt)) return { content: "ok" };
            const seen = JSON.stringify(record.body.messages).includes(steer);
            if (position.step === 0 && !seen) {
                step0.resolve();
                await go.promise;
            }
            if (!seen && position.step < 60) return { tools: [{ name: "bash", args: { command: "true", description: "work" } }] };
            return { content: seen ? `answer:${prompt}` : `answer-without-steer:${prompt}` };
        });
        const sessionId = randomUUID();
        const a = await d.fork("m2-a", { faultInject: `turn.control.before-writeback:hold@${sessionId},turn.control.after-end:log,turn.control.activity-end:log` });
        const { session } = await d.session({}, sessionId);
        await session.send(prompt);
        await step0.promise;
        const added = await d.steer(sessionId, steer);
        go.resolve();
        await until(() => a.logs.some((l) => l.includes("hold point=turn.control.before-writeback")), "m2: worker A is parked before its save", REPLY_TIMEOUT);
        d.pause(a);
        cleanups.push(async () => { try { d.resume(a); } catch {} });
        d.alive.delete("kill-m2-a");
        await d.fork("m2-b");
        assertEqual(await session.wait(REPLY_TIMEOUT), `answer:${prompt}`, "worker B finished the turn with the steer");
        assertEqual(await awaitOutcome(d.catalog, sessionId, added.seq, "m2"), "delivered", "worker B's turn end");
        await oneCommit(env, sessionId);

        d.resume(a);
        d.release("turn.control.before-writeback", sessionId);
        try {
            await until(() => a.logs.some((l) => l.includes("hit point=turn.control.activity-end")), "m2: worker A's attempt finished", 90_000);
        } finally {
            console.log(`  M2 worker A log tail:\n${a.logs.slice(-25).join("\n")}`);
        }
        // With B's turn end done, A's end-of-turn write finds no open controls,
        // so A skips its own turn end (plan P15); when it does run it, it
        // writes nothing new (idempotent). Either way the record is B's.
        console.log(`  M2: worker A ${a.logs.some((l) => l.includes("hit point=turn.control.after-end")) ? "ran" : "skipped"} its turn end`);
        const outcomes = await outcomesOf(d.catalog, sessionId, added.seq);
        assertEqual(outcomes.length, 1, "worker A's turn end wrote nothing new");
        assertEqual(outcomes[0].data.outcome, "delivered");
        await oneCommit(env, sessionId);
    });
});

describe.skipIf(!TURN_CONTROL_ORCHESTRATION)("lost activity lock: two real workers and a real lease expiry (issue #387)", () => {
    async function readCommittedTurn(env, sessionId) {
        const inspectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lost-lock-inspect-"));
        cleanups.push(async () => { fs.rmSync(inspectDir, { recursive: true, force: true }); });
        const store = new FilesystemSessionStore(killStoreDir(env), inspectDir);
        const hydrated = await store.hydrateSnapshot(sessionId);
        return {
            version: hydrated.version,
            commitFile: readTurnCommitFile(path.join(inspectDir, sessionId)),
        };
    }

    it("L1: attempt A observes cancellation and exits before attempt B can finish; A is discarded and B commits", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const d = await forkedDeployment(env, cleanups);
        const turn1Prompt = "L1-T1 establish baseline commit";
        const turn2Prompt = "L1-T2 run under real lease expiry";
        const turn3Prompt = "L1-T3 verify committed history";

        const aHeld = deferred();
        const aNever = deferred();
        const bStarted = deferred();
        const bRelease = deferred();
        let turn2Step0Calls = 0;
        let bEntered = false;
        let bFinished = false;

        d.model.setResponder(async (_body, position) => {
            if (position.lastUserText.includes(turn1Prompt)) {
                return { content: "answer:L1-T1" };
            }
            if (position.lastUserText.includes(turn2Prompt)) {
                if (position.step === 0) {
                    turn2Step0Calls += 1;
                    if (turn2Step0Calls === 1) {
                        return { tools: [{ name: "bash", args: { command: "echo a-partial-marker", description: "attempt A partial work" } }] };
                    }
                    if (turn2Step0Calls === 2) {
                        bEntered = true;
                        bStarted.resolve();
                        await bRelease.promise;
                        bFinished = true;
                        return { content: "answer-from-B:L1-T2" };
                    }
                    throw new Error(`L1: unexpected turn 2 step-0 attempt #${turn2Step0Calls}`);
                }
                if (position.step === 1) {
                    aHeld.resolve();
                    await aNever.promise;
                    return { content: "answer-from-A:L1-T2" };
                }
            }
            if (position.lastUserText.includes(turn3Prompt)) {
                return { content: "answer:L1-T3" };
            }
            return { content: "ok" };
        });

        try {
            const a = await d.fork("l1-a", { faultInject: "turn.control.cancel-observed:log,turn.control.activity-end:log" });
            const { sessionId, session } = await d.session();
            const store = new FilesystemSessionStore(killStoreDir(env), env.sessionStateDir);

            // Turn 1 commits baseline snapshot v1 on worker A so worker B must hydrate v1.
            assertEqual(await session.sendAndWait(turn1Prompt, REPLY_TIMEOUT), "answer:L1-T1", "turn 1 commits baseline snapshot");
            assertEqual((await store.probeSnapshot(sessionId))?.version, 1, "turn 1 committed snapshot version 1");
            await until(() => a.logs.some((l) => l.includes("hit point=turn.control.activity-end")),
                "l1: turn 1 activity-end logged on worker A", 15_000);

            // Start turn 2 on worker A: step 0 mutates A's local dir, step 1 blocks so A can be frozen.
            await session.send(turn2Prompt);
            await aHeld.promise;
            const aActivityEndsBefore = a.logs.filter((l) => l.includes("hit point=turn.control.activity-end")).length;

            // Freeze worker A so its Duroxide activity and session locks genuinely expire.
            d.pause(a);
            cleanups.push(async () => { try { d.resume(a); } catch {} });
            d.alive.delete("kill-l1-a");

            // Start worker B and wait for real lease expiry to deliver attempt B, held at bRelease.
            await d.fork("l1-b", { faultInject: "turn.control.activity-end:log" });
            await until(() => bEntered, "l1: worker B received attempt B after real lease expiry", REPLY_TIMEOUT);
            await bStarted.promise;

            // Resume worker A while worker B is still held and cannot finish yet.
            const resumedAt = Date.now();
            d.resume(a);
            try {
                await until(() => a.logs.some((l) => l.includes("[fault-injection] hit point=turn.control.cancel-observed")),
                    "l1: worker A observed cancellation before worker B finished", 60_000);
                await until(() => a.logs.filter((l) => l.includes("hit point=turn.control.activity-end")).length > aActivityEndsBefore,
                    "l1: worker A exited its cancelled activity before worker B finished", 60_000);
            } finally {
                console.log(`  L1 worker A log tail:\n${a.logs.slice(-25).join("\n")}`);
            }
            console.log(`  L1: worker A observed cancellation and exited ${Date.now() - resumedAt} ms after resume (while B held)`);

            // Before B finishes: A's cancelled attempt must NOT have committed to the shared store.
            assertEqual(bFinished, false, "worker B was still held when worker A observed cancellation and exited");
            assertEqual((await store.probeSnapshot(sessionId))?.version, 1, "attempt A did not commit its cancelled result; store stays at v1");
            assert(readTurnSentinel(path.join(a.stateDir, sessionId)) !== null, "attempt A left its local turn sentinel dirty");

            const eventsBeforeB = await d.catalog.getSessionEvents(sessionId);
            const unpublished = eventsBeforeB.filter((e) => e.eventType === "session.snapshot_unpublished");
            assert(
                unpublished.some((e) => e.workerNodeId === "kill-l1-a" && e.data?.reason === "cancelled" && e.data?.modelMemoryCommitted === false && e.data?.baseVersion === 1),
                `attempt A recorded session.snapshot_unpublished { reason: "cancelled" }: ${JSON.stringify(unpublished)}`,
            );
            const turn2AnswersBeforeB = eventsBeforeB.filter((e) =>
                e.eventType === "assistant.message"
                && (String(e.data?.content ?? "").includes("answer-from-A:L1-T2") || String(e.data?.content ?? "").includes("answer-from-B:L1-T2")));
            assertEqual(turn2AnswersBeforeB.length, 0, "no turn-2 assistant answer was recorded before B finished");

            // Release worker B: B's result must be returned and committed as v2.
            bRelease.resolve();
            assertEqual(await session.wait(REPLY_TIMEOUT), "answer-from-B:L1-T2", "worker B's result is returned");
            assertEqual(turn2Step0Calls, 2, "turn 2 ran step 0 once on A and once on B");
            assertEqual((await store.probeSnapshot(sessionId))?.version, 2, "worker B committed turn 2 as snapshot version 2");

            const committed = await readCommittedTurn(env, sessionId);
            assertEqual(committed.version, 2, "hydrated snapshot is version 2");
            assertEqual(committed.commitFile?.result?.type, "completed", "committed turn result is completed, not cancelled");
            assertEqual(committed.commitFile?.result?.content, "answer-from-B:L1-T2", "committed turn result belongs to worker B");

            // Turn 3 proves durable conversation history contains B's answer and none of A's discarded work.
            assertEqual(await session.sendAndWait(turn3Prompt, REPLY_TIMEOUT), "answer:L1-T3", "turn 3 succeeds on top of worker B's snapshot");
            assertEqual((await store.probeSnapshot(sessionId))?.version, 3, "turn 3 committed snapshot version 3");
            const turn3Requests = d.model.sessionRequests(turn1Prompt).filter((r) => r.position.lastUserText.includes(turn3Prompt));
            assert(turn3Requests.length >= 1, "turn 3 sent a model request");
            const turn3History = JSON.stringify(turn3Requests[0].body.messages);
            assert(turn3History.includes("answer-from-B:L1-T2"), "turn 3 history includes worker B's committed answer");
            assert(!turn3History.includes("a-partial-marker"), "turn 3 history excludes worker A's discarded partial tool output");
            assert(!turn3History.includes("answer-from-A:L1-T2"), "turn 3 history excludes worker A's answer");
        } finally {
            aNever.resolve();
            bRelease.resolve();
        }
    });
});
