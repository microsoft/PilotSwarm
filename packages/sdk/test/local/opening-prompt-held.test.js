/**
 * Issue 513: the record of an opening prompt that a gate holds (orchestration 1.0.88).
 *
 * A provider budget gate, or the workspace gate, can refuse a turn before the worker records its prompt. The
 * orchestration then writes the prompt's record itself and holds the prompt (turn.ts stashBudgetRefusedPrompt).
 * Before, that record of a kickoff carried the label `agent kickoff` in place of its sender, and no marker. It
 * now carries what the record of a kickoff that ran carries: the real sender and `bootstrap: true`. A retry of a
 * kickoff keeps the bootstrap flag in 1.0.88, so its held record is marked too.
 *
 * Drives the real turn end (handleTurnResult) with a gate refusal as session-proxy returns one. No model, no database.
 */
import { describe, expect, it } from "vitest";
import { createInitialState, deriveOptions } from "../../src/orchestration/state.ts";
import { handleTurnResult } from "../../src/orchestration/turn.ts";

const TASK = "Review the schema for races.";
const SPAWN_SENDER = { kind: "agent", sessionId: "mgr-1", display: "agent-manager · task" };
const BUDGET_REFUSAL = { type: "wait", seconds: 3600, reason: "azure-openai has reached its daily limit", budget: true };
const WORKSPACE_REFUSAL = { type: "wait", seconds: 30, reason: "the folder is not available", gate: "workspace", code: "WORKSPACE_UNAVAILABLE" };

/** The user.message that the hold path writes for one refused prompt. */
function heldRecord(refusal, { isBootstrap, sender }) {
    const input = { sessionId: "kid", config: {}, iteration: 0 };
    const options = deriveOptions(input);
    const recorded = [];
    const effect = (kind) => ({ kind });
    const runtime = {
        input, options, state: createInitialState(input, options),
        ctx: {
            traceInfo() {}, setCustomStatus() {}, getValue: () => null, setValue() {}, clearValue() {},
            utcNow: () => effect("now"), newGuid: () => effect("guid"), scheduleTimer: () => effect("timer"),
        },
        manager: new Proxy({}, { get: (_target, name) => (...args) => {
            if (name === "recordSessionEvent") recorded.push(...args[1]);
            return effect(String(name));
        } }),
        session: new Proxy({}, { get: (_target, name) => () => effect(String(name)) }),
    };
    const held = () => recorded.filter((event) => event.eventType === "user.message");
    const turnEnd = handleTurnResult(runtime, refusal, TASK, undefined, undefined, isBootstrap, undefined, sender);
    let next = turnEnd.next();
    for (let step = 0; !next.done && held().length === 0 && step < 50; step++) {
        next = turnEnd.next(next.value?.kind === "now" ? 1000 : undefined);
    }
    turnEnd.return();
    expect(held()).toHaveLength(1);
    return held()[0].data;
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
});
