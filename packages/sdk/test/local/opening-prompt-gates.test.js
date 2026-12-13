/**
 * Issue 513: one record of a session's opening prompt when an attempt returns before turn start, and when a gate
 * holds a later attempt (orchestration 1.0.88). Real session orchestration, native duroxide runtime, real worker
 * activities and real CMS (workflow-intake-native-fixture.js); the model is scripted.
 *
 * The rule under test: the opening prompt is recorded when a record step confirms it, never because an attempt
 * returned. Two steps can write the record: the worker's turn start, and the orchestration's hold path when a gate
 * refuses the attempt. The turn activity's result says whether the record exists (`promptRecorded`). The
 * orchestration carries that to the next attempt, and the hold path writes the record only when it is not set.
 *
 * Cases (each ends with exactly one opening row):
 *   - the first attempt returns an error before turn start (the session lock is busy), and the retry runs;
 *   - the first attempt records the prompt and then throws, its retry returns an error before turn start, and
 *     the next retry runs (a trace that the OpeningPrompt model found);
 *   - the first attempt throws before turn start, and the workspace gate holds the retry;
 *   - the first attempt records the prompt and then throws, and the workspace gate holds the retry;
 *   - four attempts record the prompt and lose the connection, and the workspace gate holds the fresh attempt.
 * opening-prompt-held.test.js has the budget gate and the provider admission read, which this fixture hides.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createFakeWorkspaceProvider } from "../helpers/fake-workspace-provider.mjs";
import { admitAndSend, INTAKE_NATIVE_VARIANTS, INTAKE_NATIVE_TIMEOUT } from "../helpers/workflow-intake-native-fixture.js";
import { SessionLockAcquireTimeoutError } from "../../src/session-manager.ts";

const getEnv = useSuiteEnv(import.meta.url);

const TASK = "Review the schema for races.\nReport each one with its table.";
const SPAWN_SENDER = { kind: "agent", sessionId: "mgr-1", display: "agent-manager · task" };
const MARKED = { content: TASK, sender: SPAWN_SENDER, bootstrap: true };
const HELD = { ...MARKED, workspaceQueued: true };
const { intakeNativeCase, turnName, version } = INTAKE_NATIVE_VARIANTS[INTAKE_NATIVE_VARIANTS.length - 1];

const turnsOf = h => h.calls.filter(call => call.name === turnName);
const waiting = ({ history }) => history.some(event => event.kind === "QueueSubscribed");
const kickoff = h => h.client.enqueueEvent(h.instanceId, "messages", JSON.stringify({ prompt: TASK, bootstrap: true, sender: SPAWN_SENDER }));
/** The session's records of the opening prompt: every user.message with the task's text. */
const openingRows = async h => (await h.catalog.getSessionEvents(h.sessionId, 0, 1000, ["user.message"]))
    .map(event => event.data).filter(data => data.content === TASK);
const shapeOf = turn => ({
    bootstrap: turn.input.bootstrap === true, retryCount: turn.input.retryCount ?? 0, turnIndex: turn.input.turnIndex ?? 0,
    recorded: turn.input.promptRecorded === true,
});
const answers = async (_call, _prompt, opts) => {
    await admitAndSend(opts);
    return { type: "completed", content: "I will review the schema.", events: [] };
};
const lastCompleted = h => () => turnsOf(h).at(-1)?.result?.type === "completed";
const heldByWorkspace = h => ({ status }) => {
    const custom = h.customStatus(status);
    return custom.status === "waiting" && custom.gate === "workspace";
};

/** A session with a working folder whose provider refuses when the case scripts a failure. */
async function withWorkspace(body) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-opening-gates-ws-"));
    fs.mkdirSync(path.join(root, "repo"), { recursive: true });
    const workspaceProvider = createFakeWorkspaceProvider({ roots: [{ name: "a", path: root }] });
    const refuseNext = () => workspaceProvider.script({ type: "fail", code: "WORKSPACE_IN_USE", message: "held elsewhere", times: 1 });
    const managerExtras = { holdWorkspaceFolders: vi.fn(), noteWorkspaceAttached: vi.fn(), releaseWorkspace: vi.fn(async () => ({ released: true })) };
    try {
        await body({ workspaceProvider, managerExtras, refuseNext, config: { workspace: { schema: 1, root: "a", folder: "repo" } } });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

describe(`issue 513: one record of the opening prompt across early errors and gates, session orchestration ${version} (${turnName})`, () => {
    it("a first attempt that returns an error before turn start (the session lock is busy): the retry records the prompt once", { timeout: INTAKE_NATIVE_TIMEOUT }, async () => {
        let refused = false;
        // As SessionManager.withRunTurnLock answers a lock it cannot get in time: before the attempt does anything.
        const withRunTurnLock = async (sessionId, operation, fn) => {
            if (operation === "runTurn" && !refused) {
                refused = true;
                throw new SessionLockAcquireTimeoutError(sessionId, operation, 30_000);
            }
            return await fn();
        };
        await intakeNativeCase(getEnv(), "issue 513: returned error before turn start", answers, { managerExtras: { withRunTurnLock } }, async h => {
            await h.start();
            await h.until(waiting, "the session waits for its messages");
            await kickoff(h);
            await h.until(() => turnsOf(h).length >= 2 && lastCompleted(h)(), "the kickoff's retry completes");
            const turns = turnsOf(h);
            expect(turns).toHaveLength(2);
            // The attempt returned an error and wrote no record: its result does not say that a record exists.
            expect(turns[0].result).toMatchObject({ type: "error" });
            expect(turns[0].result.message).toContain("can't acquire session lock");
            expect(turns[0].result.promptRecorded).toBeUndefined();
            // A returned error raises the turn index. The retry is not told that the prompt is recorded, so its
            // turn start writes the record.
            expect(turns.map(shapeOf)).toEqual([
                { bootstrap: true, retryCount: 0, turnIndex: 0, recorded: false },
                { bootstrap: true, retryCount: 1, turnIndex: 1, recorded: false },
            ]);
            expect(h.prompts).toHaveLength(1);
            expect(await openingRows(h)).toEqual([MARKED]);
        });
    });

    it("a first attempt that records the prompt and throws, then a retry that returns an error before turn start: the next retry records nothing more", { timeout: INTAKE_NATIVE_TIMEOUT }, async () => {
        let lost = false;
        let refused = false;
        // The first attempt ran to its end (turn start wrote the record), and its completion is lost on the way back.
        const afterActivity = name => {
            if (name !== turnName || lost) return undefined;
            lost = true;
            return new Error("the completion was lost");
        };
        // The retry cannot get the session lock: it returns an error before its turn start.
        const withRunTurnLock = async (sessionId, operation, fn) => {
            if (operation === "runTurn" && lost && !refused) {
                refused = true;
                throw new SessionLockAcquireTimeoutError(sessionId, operation, 30_000);
            }
            return await fn();
        };
        await intakeNativeCase(getEnv(), "issue 513: throw after the record, then a returned error before turn start", answers,
            { afterActivity, managerExtras: { withRunTurnLock } }, async h => {
                await h.start();
                await h.until(waiting, "the session waits for its messages");
                await kickoff(h);
                await h.until(() => turnsOf(h).length >= 3 && lastCompleted(h)(), "the second retry completes");
                const turns = turnsOf(h);
                expect(turns).toHaveLength(3);
                // The orchestration got no result from the first attempt. The second one read from the session row
                // that its turn index already started, and said that the record exists.
                expect(turns[1].result).toMatchObject({ type: "error", promptRecorded: true });
                expect(turns.map(shapeOf)).toEqual([
                    { bootstrap: true, retryCount: 0, turnIndex: 0, recorded: false },
                    { bootstrap: true, retryCount: 1, turnIndex: 0, recorded: false },
                    { bootstrap: true, retryCount: 2, turnIndex: 1, recorded: true },
                ]);
                expect(await openingRows(h)).toEqual([MARKED]);
            });
    });

    it("the workspace gate holds a retry whose first attempt threw before turn start: the hold records the prompt once", { timeout: INTAKE_NATIVE_TIMEOUT }, async () => {
        await withWorkspace(async ({ workspaceProvider, managerExtras, refuseNext, config }) => {
            let failed = false;
            // The first attempt throws before its handler runs: nothing of it reaches the CMS or the folder.
            const beforeActivity = name => {
                if (name !== turnName || failed) return undefined;
                failed = true;
                refuseNext();
                return Promise.reject(new Error("the worker could not open the model session"));
            };
            await intakeNativeCase(getEnv(), "issue 513: workspace hold on a retry after a throw before the record", answers,
                { workspaceProvider, managerExtras, beforeActivity }, async h => {
                    await h.start({ config });
                    await h.until(waiting, "the session waits for its messages");
                    await kickoff(h);
                    await h.until(heldByWorkspace(h), "the workspace gate refused the retry");
                    const turns = turnsOf(h);
                    expect(turns.map(shapeOf)).toEqual([
                        { bootstrap: true, retryCount: 0, turnIndex: 0, recorded: false },
                        { bootstrap: true, retryCount: 1, turnIndex: 0, recorded: false },
                    ]);
                    // No turn of the session started, so the refused attempt says that no record exists.
                    expect(turns[1].result).toMatchObject({ type: "wait", gate: "workspace" });
                    expect(turns[1].result.promptRecorded).toBeUndefined();
                    expect(h.prompts).toHaveLength(0);
                    expect(await openingRows(h)).toEqual([HELD]);

                    // The folder is back: the next turn gives the model the held prompt, and records nothing more of it.
                    await h.say("hello", "person-1");
                    await h.until(lastCompleted(h), "the turn after the hold completes");
                    expect(h.prompts).toHaveLength(1);
                    expect(h.prompts[0]).toContain(TASK);
                    expect(await openingRows(h)).toEqual([HELD]);
                });
        });
    });

    it("the workspace gate holds a retry whose first attempt recorded the prompt and then threw: no second record", { timeout: INTAKE_NATIVE_TIMEOUT }, async () => {
        await withWorkspace(async ({ workspaceProvider, managerExtras, refuseNext, config }) => {
            let lost = false;
            // The first attempt ran to its end (turn start wrote the record), and its completion is lost on the way back.
            const afterActivity = name => {
                if (name !== turnName || lost) return undefined;
                lost = true;
                refuseNext();
                return new Error("the completion was lost");
            };
            await intakeNativeCase(getEnv(), "issue 513: workspace hold on a retry after a throw after the record", answers,
                { workspaceProvider, managerExtras, afterActivity }, async h => {
                    await h.start({ config });
                    await h.until(waiting, "the session waits for its messages");
                    await kickoff(h);
                    await h.until(heldByWorkspace(h), "the workspace gate refused the retry");
                    const turns = turnsOf(h);
                    expect(turns.map(shapeOf)).toEqual([
                        { bootstrap: true, retryCount: 0, turnIndex: 0, recorded: false },
                        { bootstrap: true, retryCount: 1, turnIndex: 0, recorded: false },
                    ]);
                    // The orchestration could not learn from the throw that the record exists. The refused attempt
                    // reads that its turn already started, and says so.
                    expect(turns[1].result).toMatchObject({ type: "wait", gate: "workspace", promptRecorded: true });
                    expect(await openingRows(h)).toEqual([MARKED]);

                    await h.say("hello", "person-1");
                    await h.until(lastCompleted(h), "the turn after the hold completes");
                    expect(h.prompts.at(-1)).toContain(TASK);
                    expect(await openingRows(h)).toEqual([MARKED]);
                });
        });
    });

    it("the workspace gate holds the fresh attempt after a lossy handoff whose first attempt recorded the prompt: no second record", { timeout: 240_000 }, async () => {
        await withWorkspace(async ({ workspaceProvider, managerExtras, refuseNext, config }) => {
            // Four attempts record or keep the prompt and return a lost connection; the folder is gone for the fifth.
            const script = async (call, prompt, opts) => {
                if (call > 4) return answers(call, prompt, opts);
                if (call === 4) refuseNext();
                return { type: "error", message: "Connection is closed", events: [] };
            };
            await intakeNativeCase(getEnv(), "issue 513: workspace hold on the fresh attempt after a lossy handoff", script,
                { workspaceProvider, managerExtras, snapshots: true }, async h => {
                    await h.start({ blobEnabled: true, config });
                    await h.until(waiting, "the session waits for its messages");
                    await kickoff(h);
                    await h.until(() => turnsOf(h).length >= 5 && turnsOf(h)[4].result?.type === "wait", "the workspace gate refused the fresh attempt", 200_000);
                    const turns = turnsOf(h);
                    expect(turns.map(turn => shapeOf(turn).retryCount)).toEqual([0, 1, 2, 3, 0]);
                    // The first attempt's result said that its turn start wrote the record; every later attempt carries it.
                    expect(turns[0].result).toMatchObject({ type: "error", promptRecorded: true });
                    expect(turns.map(turn => shapeOf(turn).recorded)).toEqual([false, true, true, true, true]);
                    expect(turns[4].result).toMatchObject({ type: "wait", gate: "workspace", promptRecorded: true });
                    expect(await openingRows(h)).toEqual([MARKED]);

                    await h.say("hello", "person-1");
                    await h.until(lastCompleted(h), "the turn after the hold completes");
                    expect(h.prompts.at(-1)).toContain(TASK);
                    expect(await openingRows(h)).toEqual([MARKED]);
                });
        });
    });
});
