/**
 * Workflow Simplified, review UI-1: the session list's lifecycle actions target what it shows selected. A Workflow row
 * selected under its session keeps the session in the middle and is the highlighted row; the shortcuts c (cancel), d (done)
 * and D (delete) in the portal act on that Workflow, as its Terminate button does, and
 * never on the session that owns it (whose cancel or delete would reach its other Workflows too). With the session's own row
 * selected, they act on the session as before.
 *
 * Run: node --test ui/core/test/workflow-simplified-row-shortcuts.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { PilotSwarmUiController, UI_COMMANDS, appReducer, createInitialState, createStore } from "../src/index.js";

const OWNER = "owner-1";
const workflow = (sessionId, n, status = "running") => ({
    sessionId, sessionKind: "workflow", title: "Workflow: check-items", status, parentSessionId: OWNER, createdAt: n, updatedAt: n,
});
const SESSIONS = [
    { sessionId: OWNER, title: "Stock check", status: "idle", createdAt: 0, updatedAt: 0 },
    workflow("wf-1", 1), workflow("wf-2", 2),
];

function harness() {
    const calls = [];
    const record = name => async (...args) => { calls.push([name, ...args]); };
    const transport = {
        cancelSession: record("cancelSession"), completeSession: record("completeSession"), deleteSession: record("deleteSession"),
        readWorkflow: async () => null, getSessionEvents: async () => [], getSessionEventsBefore: async () => [],
    };
    const store = createStore(appReducer, createInitialState({ mode: "api" }));
    const controller = new PilotSwarmUiController({ store, transport });
    store.dispatch({ type: "sessions/loaded", sessions: SESSIONS });
    store.dispatch({ type: "sessions/expand", sessionId: OWNER });
    return { controller, store, calls };
}

for (const [key, command] of [["c", UI_COMMANDS.CANCEL_SESSION], ["d", UI_COMMANDS.DONE_SESSION]]) {
    test(`${key} on a highlighted Workflow row opens that Workflow's Terminate choices; nothing is sent to its session`, async () => {
        const { controller, store, calls } = harness();
        store.dispatch({ type: "sessions/selected", sessionId: "wf-2" });
        assert.equal(store.getState().sessions.activeSessionId, OWNER, "the session stays in the middle");
        assert.equal(controller.highlightedWorkflowRow(), "wf-2");
        await controller.handleCommand(command);
        const modal = store.getState().ui.modal;
        assert.equal(modal?.type, "terminatePicker");
        assert.equal(modal.sessionId, "wf-2", "bound to the highlighted Workflow");
        assert.equal(modal.title, "check-items #2");
        assert.ok(modal.workflow, "the Workflow's own choices");
        assert.deepEqual(calls, []);
    });
}

test("D on a highlighted Workflow row asks to delete that Workflow, not its session", async () => {
    const { controller, store, calls } = harness();
    store.dispatch({ type: "sessions/selected", sessionId: "wf-1" });
    await controller.handleCommand(UI_COMMANDS.DELETE_SESSION);
    const modal = store.getState().ui.modal;
    assert.equal(modal?.type, "confirm");
    assert.equal(modal.action, "deleteWorkflow");
    assert.equal(modal.sessionId, "wf-1");
    assert.match(modal.message, /^Delete check-items #1\?/);
    assert.deepEqual(calls, []);
});

test("with the session's own row selected, c, d and D act on the session as before", async () => {
    for (const command of [UI_COMMANDS.CANCEL_SESSION, UI_COMMANDS.DONE_SESSION, UI_COMMANDS.DELETE_SESSION]) {
        const { controller, store } = harness();
        store.dispatch({ type: "sessions/selected", sessionId: "wf-2" });
        store.dispatch({ type: "sessions/selected", sessionId: OWNER });
        assert.equal(controller.highlightedWorkflowRow(), null);
        await controller.handleCommand(command);
        const modal = store.getState().ui.modal;
        assert.ok(modal && modal.type !== "terminatePicker" && modal.action !== "deleteWorkflow", `${command}: ${JSON.stringify(modal)}`);
        assert.ok(!modal.sessionId || modal.sessionId === OWNER, command);
    }
});

test("the portal sends c, d and D to the controller commands", () => {
    const webApp = fs.readFileSync(new URL("../../react/src/web-app.js", import.meta.url), "utf8");
    for (const command of ["CANCEL_SESSION", "DONE_SESSION", "DELETE_SESSION"]) {
        assert.ok(webApp.includes(`controller.handleCommand(UI_COMMANDS.${command})`), `portal ${command}`);
    }
});
