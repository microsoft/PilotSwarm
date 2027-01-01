/**
 * Issue 513: the record of an opening prompt that a gate holds (orchestration 1.0.88).
 *
 * A provider budget gate, or the workspace gate, can refuse a turn before the worker records its prompt. The
 * orchestration then writes the prompt's record itself and holds the prompt (turn.ts stashBudgetRefusedPrompt).
 * Before, that record of a kickoff carried the label `agent kickoff` in place of its sender, and no marker. It
 * now carries what the record of a kickoff that ran carries: the real sender and `bootstrap: true`. A retry of a
 * kickoff keeps the bootstrap flag in 1.0.88, so its held record is marked too.
 *
 * Two steps can write the record of an opening prompt: the worker's turn start, and this hold path. One bit says
 * that either did. The turn activity's result carries it (`promptRecorded`): on an error, and on a gate's wait. An
 * attempt that ends before its turn start asks the session row whether its turn index already started (an earlier
 * attempt that threw after its turn start gave the orchestration no result). The hold path writes the record only
 * when the refused attempt's result does not carry the bit. So a gate that refuses a
 * later attempt of a kickoff records it when no record exists, and never a second time.
 *
 * The first part drives the real turn end (handleTurnResult) with a gate refusal as session-proxy returns one. The
 * second part joins the two real steps: the runTurn activity (run-turn-activity-harness, with a fake CMS that keeps
 * turn start's rule) gives its result to the real turn end. No model, no database.
 * opening-prompt-gates.test.js has the same promise on the real orchestration with the workspace gate.
 */
import { describe, expect, it, vi } from "vitest";
import { makeRunTurnHarness } from "../helpers/run-turn-activity-harness.mjs";
import { createInitialState, deriveOptions } from "../../src/orchestration/state.ts";
import { handleTurnResult } from "../../src/orchestration/turn.ts";
import { DURABLE_SESSION_LATEST_VERSION } from "../../src/orchestration-version.ts";
import { SessionLockAcquireTimeoutError } from "../../src/session-manager.ts";

const TASK = "Review the schema for races.";
const SPAWN_SENDER = { kind: "agent", sessionId: "mgr-1", display: "agent-manager · task" };
const BUDGET_REFUSAL = { type: "wait", seconds: 3600, reason: "azure-openai has reached its daily limit", budget: true };
const WORKSPACE_REFUSAL = { type: "wait", seconds: 30, reason: "the folder is not available", gate: "workspace", code: "WORKSPACE_UNAVAILABLE" };

/**
 * The real turn end for one result of a turn of `TASK`. Returns the user.message records the orchestration wrote
 * itself (the hold path's), and the input of its continue-as-new when it reached one (a retry).
 */
function turnEnd(result, { isBootstrap, sender, onRecord = () => {} }) {
    const input = { sessionId: "kid", config: {}, iteration: 0 };
    const options = deriveOptions(input);
    const recorded = [];
    let continued = null;
    const effect = (kind) => ({ kind });
    const runtime = {
        input, options, state: createInitialState(input, options),
        versions: { currentVersion: DURABLE_SESSION_LATEST_VERSION, latestVersion: DURABLE_SESSION_LATEST_VERSION },
        ctx: {
            traceInfo() {}, setCustomStatus() {}, getValue: () => null, setValue() {}, clearValue() {},
            utcNow: () => effect("now"), newGuid: () => effect("guid"), scheduleTimer: () => effect("timer"),
            continueAsNewVersioned: (next) => { continued = next; return effect("continueAsNew"); },
            continueAsNew: (next) => { continued = next; return effect("continueAsNew"); },
        },
        manager: new Proxy({}, { get: (_target, name) => (...args) => {
            if (name === "recordSessionEvent") {
                for (const event of args[1]) {
                    recorded.push(event);
                    onRecord(event);
                }
            }
            return effect(String(name));
        } }),
        session: new Proxy({}, { get: (_target, name) => () => effect(String(name)) }),
    };
    const held = () => recorded.filter((event) => event.eventType === "user.message");
    const end = handleTurnResult(runtime, result, TASK, undefined, undefined, isBootstrap, undefined, sender);
    let next = end.next();
    // A hold writes its record before its timer; a retry ends in its continue-as-new.
    for (let step = 0; !next.done && continued === null && next.value?.kind !== "timer" && step < 80; step++) {
        next = end.next(next.value?.kind === "now" ? 1000 : undefined);
    }
    if (continued === null && !next.done && result.type === "error") {
        // The retry's timer fired: run on to the continue-as-new.
        for (let step = 0; !next.done && continued === null && step < 80; step++) next = end.next(undefined);
    }
    end.return();
    return { held: held().map((event) => event.data), continued, stash: runtime.state.budgetStash ?? [] };
}

/** The user.message that the hold path writes for one refused prompt. */
function heldRecord(refusal, prompt) {
    const { held } = turnEnd(refusal, prompt);
    expect(held).toHaveLength(1);
    return held[0];
}

describe("issue 513: the hold path's record of an opening prompt (orchestration 1.0.88)", () => {
    it.each([["budget", BUDGET_REFUSAL, "budgetQueued"], ["workspace", WORKSPACE_REFUSAL, "workspaceQueued"]])(
        "a kickoff that the %s gate holds is recorded with its sender and the marker", (_gate, refusal, queued) => {
            expect(heldRecord(refusal, { isBootstrap: true, sender: SPAWN_SENDER })).toEqual(
                { content: TASK, [queued]: true, sender: SPAWN_SENDER, bootstrap: true });
        });

    it("a bootstrap prompt with no sender keeps the label, with no marker", () => {
        expect(heldRecord(BUDGET_REFUSAL, { isBootstrap: true, sender: undefined })).toEqual(
            { content: TASK, budgetQueued: true, sender: { kind: "system", display: "agent kickoff" } });
    });

    it("a person's held prompt is recorded as before", () => {
        const person = { kind: "user", provider: "entra", subject: "abc", display: "A person" };
        expect(heldRecord(BUDGET_REFUSAL, { isBootstrap: false, sender: person })).toEqual(
            { content: TASK, budgetQueued: true, sender: person });
    });

    it.each([["budget", BUDGET_REFUSAL], ["workspace", WORKSPACE_REFUSAL]])(
        "a kickoff whose record exists is held by the %s gate with no second record, and stays held for the model", (_gate, refusal) => {
            const { held, stash } = turnEnd({ ...refusal, promptRecorded: true }, { isBootstrap: true, sender: SPAWN_SENDER });
            expect(held).toEqual([]);
            expect(stash.map((entry) => entry.prompt)).toEqual([TASK]);
        });

    it("only an opening prompt reads the bit: a person's prompt that the budget gate holds is recorded as before", () => {
        const person = { kind: "user", provider: "entra", subject: "abc", display: "A person" };
        expect(heldRecord({ ...BUDGET_REFUSAL, promptRecorded: true }, { isBootstrap: false, sender: person })).toEqual(
            { content: TASK, budgetQueued: true, sender: person });
    });
});

describe("issue 513: the retry of an attempt that returned an error is told only what a record step confirmed", () => {
    const ERROR = { type: "error", message: "Provider admission could not verify this turn: connection refused" };

    it("an error result with no record: the owed retry does not say that the prompt is recorded", () => {
        const { continued } = turnEnd(ERROR, { isBootstrap: true, sender: SPAWN_SENDER });
        expect(continued?.ownedRetry).toMatchObject({ prompt: TASK, bootstrap: true, retryCount: 1 });
        expect(continued.ownedRetry.promptRecorded).toBeUndefined();
    });

    it("an error result that says the record exists: the owed retry carries it", () => {
        const { continued } = turnEnd({ ...ERROR, promptRecorded: true }, { isBootstrap: true, sender: SPAWN_SENDER });
        expect(continued?.ownedRetry).toMatchObject({ prompt: TASK, bootstrap: true, retryCount: 1, promptRecorded: true });
    });
});

/**
 * A fake CMS for the runTurn activity that keeps a session's events as the real one does for these cases: turn start
 * writes a record with no client message id only for a turn above the highest one started (cms_turn_start), and the
 * session row gives that highest turn (turn_high). `providers` is the provider budget store: `pause` refuses the turn,
 * `fail` makes its read fail.
 */
function sessionCms() {
    const events = [];
    let turnHigh = -1;
    const push = (event) => { events.push(event); };
    const extras = {
        getSession: vi.fn(async (sessionId) => ({ sessionId, owner: null, turnHigh })),
        recordEvents: vi.fn(async (_sessionId, recorded) => { for (const event of recorded) push(event); }),
        turnStart: vi.fn(async (_sessionId, turn, records) => {
            if (turn > turnHigh) for (const record of records) push(record);
            turnHigh = Math.max(turnHigh, turn);
            return { stopped: false, controls: [] };
        }),
        completeTurnWriteback: vi.fn(async () => false),
        turnEnd: vi.fn(async () => ({ stopped: false, late: [] })),
    };
    const budget = (mode) => ({ providers: { checkTurn: vi.fn(async () => {
        if (mode === "fail") throw new Error("connection refused");
        return { verdict: "paused", providerName: "azure-openai", modelQualified: null, pause: { kind: "limit", provider: "azure-openai" } };
    }) } });
    const openingRows = () => events.filter((event) => event.eventType === "user.message" && event.data.content === TASK).map((event) => event.data);
    return { extras, push, budget, openingRows, turnStarts: () => extras.turnStart.mock.calls.length };
}

/** One runTurnV4 attempt of the kickoff. `turn` plays the model run; `catalog` and `manager` add to the fakes. */
async function attempt(cms, input, { catalog = {}, manager = {}, turn } = {}) {
    const h = makeRunTurnHarness({ catalogExtras: { ...cms.extras, ...catalog }, managerExtras: manager, turn });
    return h.runTurn("kid", { prompt: TASK, bootstrap: true, sender: SPAWN_SENDER, ...input }, "runTurnV4");
}
/** The orchestration's step for a result: the hold path for a gate's wait (its record lands in the same CMS), and the next attempt's bit. */
function orchestrate(cms, result) {
    const { held } = turnEnd(result, { isBootstrap: true, sender: SPAWN_SENDER, onRecord: (event) => cms.push(event) });
    return { held, promptRecorded: result.promptRecorded === true };
}

const MARKED = { content: TASK, sender: SPAWN_SENDER, bootstrap: true };
const HELD = { ...MARKED, budgetQueued: true };
const failingRun = async () => ({ type: "error", message: "The model run failed.", events: [] });

describe("issue 513: the turn activity's result says whether the opening prompt's record exists", () => {
    it("an error returned before turn start (the provider admission read fails) does not say so", async () => {
        const cms = sessionCms();
        const result = await attempt(cms, { turnIndex: 0, retryCount: 0 }, { catalog: cms.budget("fail") });
        expect(result).toMatchObject({ type: "error" });
        expect(result.message).toContain("Provider admission could not verify this turn");
        expect(result.promptRecorded).toBeUndefined();
        expect(cms.turnStarts()).toBe(0);
        expect(cms.openingRows()).toEqual([]);
    });

    it("an error returned before turn start (the session lock is not acquired) does not say so", async () => {
        const cms = sessionCms();
        const withRunTurnLock = vi.fn(async (sessionId, operation) => { throw new SessionLockAcquireTimeoutError(sessionId, operation, 30_000); });
        const result = await attempt(cms, { turnIndex: 0, retryCount: 0 }, { manager: { withRunTurnLock } });
        expect(result).toMatchObject({ type: "error" });
        expect(result.message).toContain("can't acquire session lock");
        expect(result.promptRecorded).toBeUndefined();
        expect(cms.turnStarts()).toBe(0);
    });

    it("an error returned after turn start says so, and so does every later error of that prompt", async () => {
        const cms = sessionCms();
        const first = await attempt(cms, { turnIndex: 0, retryCount: 0 }, { turn: failingRun });
        expect(first).toMatchObject({ type: "error", promptRecorded: true });
        const second = await attempt(cms, { turnIndex: 1, retryCount: 1, promptRecorded: true }, { turn: failingRun });
        expect(second).toMatchObject({ type: "error", promptRecorded: true });
        expect(cms.openingRows()).toEqual([MARKED]);
    });

    it("an error returned before turn start, on a retry whose first attempt started the turn and then threw, says so", async () => {
        const cms = sessionCms();
        await expect(attempt(cms, { turnIndex: 0, retryCount: 0 }, { turn: async () => { throw new Error("the worker lost the model session"); } }))
            .rejects.toThrow("the worker lost the model session");
        // The orchestration got no result from the thrown attempt. The retry ends before its turn start and reads
        // that this turn index already started.
        const withRunTurnLock = vi.fn(async (sessionId, operation) => { throw new SessionLockAcquireTimeoutError(sessionId, operation, 30_000); });
        const early = await attempt(cms, { turnIndex: 0, retryCount: 1 }, { manager: { withRunTurnLock } });
        expect(early).toMatchObject({ type: "error", promptRecorded: true });
        // The returned error raised the turn index; the next attempt is told, and writes nothing more.
        const next = await attempt(cms, { turnIndex: 1, retryCount: 2, promptRecorded: true });
        expect(next.type).toBe("completed");
        expect(cms.openingRows()).toEqual([MARKED]);
    });

    it("a completed turn's result does not carry the bit: no later attempt of that prompt exists", async () => {
        const cms = sessionCms();
        const result = await attempt(cms, { turnIndex: 0, retryCount: 0 });
        expect(result.type).toBe("completed");
        expect(result.promptRecorded).toBeUndefined();
        expect(cms.openingRows()).toEqual([MARKED]);
    });
});

describe("issue 513: one record of the opening prompt when an attempt returns early or a gate holds a later attempt", () => {
    it.each([["the provider admission read fails", (cms) => ({ catalog: cms.budget("fail") })],
        ["the session lock is not acquired", () => ({ manager: { withRunTurnLock: vi.fn(async (sessionId, operation) => { throw new SessionLockAcquireTimeoutError(sessionId, operation, 30_000); }) } })],
    ])("the first attempt returns an error before turn start (%s); the retry records the prompt once", async (_cause, fault) => {
        const cms = sessionCms();
        const first = orchestrate(cms, await attempt(cms, { turnIndex: 0, retryCount: 0 }, fault(cms)));
        expect(first.promptRecorded).toBe(false);
        // A returned error raises the turn index.
        const retry = await attempt(cms, { turnIndex: 1, retryCount: 1, ...(first.promptRecorded ? { promptRecorded: true } : {}) });
        expect(retry.type).toBe("completed");
        expect(cms.openingRows()).toEqual([MARKED]);
    });

    it("the budget gate holds the first attempt: the hold path records the prompt once", async () => {
        const cms = sessionCms();
        const refused = await attempt(cms, { turnIndex: 0, retryCount: 0 }, { catalog: cms.budget("pause") });
        expect(refused).toMatchObject({ type: "wait", budget: true });
        expect(refused.promptRecorded).toBeUndefined();
        expect(orchestrate(cms, refused).held).toEqual([HELD]);
        expect(cms.openingRows()).toEqual([HELD]);
    });

    it("the budget gate holds a retry whose first attempt recorded the prompt and returned an error: no second record", async () => {
        const cms = sessionCms();
        const first = orchestrate(cms, await attempt(cms, { turnIndex: 0, retryCount: 0 }, { turn: failingRun }));
        expect(first.promptRecorded).toBe(true);
        const refused = await attempt(cms, { turnIndex: 1, retryCount: 1, promptRecorded: true }, { catalog: cms.budget("pause") });
        expect(refused).toMatchObject({ type: "wait", budget: true, promptRecorded: true });
        expect(orchestrate(cms, refused).held).toEqual([]);
        expect(cms.openingRows()).toEqual([MARKED]);
    });

    it("the budget gate holds a retry whose first attempt recorded the prompt and then threw: no second record", async () => {
        const cms = sessionCms();
        // The attempt throws after its turn start: the orchestration gets no result, and the turn index stays.
        await expect(attempt(cms, { turnIndex: 0, retryCount: 0 }, { turn: async () => { throw new Error("the worker lost the model session"); } }))
            .rejects.toThrow("the worker lost the model session");
        expect(cms.openingRows()).toEqual([MARKED]);
        // The refused retry reads that its turn already started.
        const refused = await attempt(cms, { turnIndex: 0, retryCount: 1 }, { catalog: cms.budget("pause") });
        expect(refused).toMatchObject({ type: "wait", budget: true, promptRecorded: true });
        expect(orchestrate(cms, refused).held).toEqual([]);
        expect(cms.openingRows()).toEqual([MARKED]);
    });

    it("the budget gate holds a retry whose first attempt threw before turn start: the hold path records the prompt once", async () => {
        const cms = sessionCms();
        // The first attempt wrote nothing. No turn of the session has started.
        const refused = await attempt(cms, { turnIndex: 0, retryCount: 1 }, { catalog: cms.budget("pause") });
        expect(refused).toMatchObject({ type: "wait", budget: true });
        expect(refused.promptRecorded).toBeUndefined();
        expect(orchestrate(cms, refused).held).toEqual([HELD]);
        expect(cms.openingRows()).toEqual([HELD]);
    });

    it("a refused attempt whose read of the session row fails throws: the hold never guesses", async () => {
        const cms = sessionCms();
        // Since 84a5d31fa only a transient read failure is thrown (the orchestration retries it); any other is a final refusal.
        const getSession = vi.fn(async () => { throw Object.assign(new Error("database unavailable"), { code: "ECONNRESET" }); });
        await expect(attempt(cms, { turnIndex: 0, retryCount: 1 }, { catalog: { ...cms.budget("pause"), getSession } })).rejects.toThrow();
        expect(cms.openingRows()).toEqual([]);
    });

    it("a refused attempt whose read of the session row fails for good is a final refusal: the hold never guesses", async () => {
        const cms = sessionCms();
        const getSession = vi.fn(async () => { throw new Error("database unavailable"); });
        await expect(attempt(cms, { turnIndex: 0, retryCount: 1 }, { catalog: { ...cms.budget("pause"), getSession } }))
            .resolves.toMatchObject({ type: "error", message: expect.stringContaining("its session lineage could not be read") });
        expect(cms.openingRows()).toEqual([]);
    });
});
