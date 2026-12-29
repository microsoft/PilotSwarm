/** The words and the calls of Restart sandbox. */
import test from "node:test";
import assert from "node:assert/strict";
import { selectSessionToolsSandbox } from "../src/selectors.js";
import { restartToolsSandbox, toolsSandboxRestartQuestion, toolsSandboxStateLine } from "../src/tools-sandbox-admin.js";
import { PilotSwarmUiController } from "../src/controller.js";

const AFTER = "Files in its folders stay. Programs end, and other files can be lost. It starts again at once.";
const call = (sessionId, description, toolName = "bash") => ({ callId: `c-${description}`, sessionId, toolName, ...(description ? { description } : {}) });
const member = (sessionId, membershipState = "active") => ({ sessionId, membershipState });
const titleOf = (id) => ({ b: "Fix the build" })[id];

test("a Dedicated sandbox: the question names each command that ends, or says that none runs", () => {
    const question = (openCalls) => toolsSandboxRestartQuestion({ detail: { members: [member("a")], openCalls }, sessionId: "a", titleOf });
    assert.deepEqual(question([call("a", "Run the tests"), call("a", "Dev server")]),
        { who: null, ends: "This ends 2 commands:", groups: [{ title: null, commands: ["Run the tests", "Dev server"] }], after: AFTER });
    assert.deepEqual(question([]), { who: null, ends: "No command runs in it now.", groups: [], after: AFTER });
    assert.deepEqual(question([call("a", "")]).groups[0].commands, ["bash"], "without a description, the tool");
    assert.deepEqual(question([call("a", "", "workflow_script")]).groups[0].commands, ["A Workflow script"]);
    assert.deepEqual(question(Array.from({ length: 8 }, (_, i) => call("a", `Job ${i}`))).groups[0].commands.slice(-2), ["Job 4", "and 3 more"]);
});

test("a Shared sandbox: the question says who else uses it, and whose commands end, those of this session first", () => {
    const detail = { members: [member("a"), member("b"), member("c"), member("d", "detached")], openCalls: [call("b", "Dev server"), call("a", "Run the tests"), call("b", "Watch")] };
    const inSession = toolsSandboxRestartQuestion({ detail, shared: true, sessionId: "a", titleOf });
    assert.equal(inSession.who, "2 other sessions use it too.");
    assert.equal(inSession.ends, "This ends 3 commands:");
    assert.deepEqual(inSession.groups, [{ title: "This session", commands: ["Run the tests"] }, { title: "Fix the build", commands: ["Dev server", "Watch"] }]);
});

test("if nobody can say what runs, the question does not say that nothing runs", () => {
    for (const detail of [null, { members: [] }]) {
        assert.deepEqual(toolsSandboxRestartQuestion({ detail, shared: true, sessionId: "a" }),
            { who: "Other sessions can use it too.", ends: "Commands that still run in it end.", groups: [], after: AFTER });
    }
});

test("the section names the state and the type, and offers a restart while the sandbox starts or runs", () => {
    const line = (values) => toolsSandboxStateLine({ label: "Dedicated · Linux", ...values });
    const runs = "Where the commands of this session run.", starts = "It starts with the agent's next command.";
    assert.deepEqual(line({ computeState: "running" }), { line: "Running · Dedicated · Linux", note: runs, canRestart: true });
    assert.deepEqual(line({ computeState: "starting" }), { line: "Starting · Dedicated · Linux", note: runs, canRestart: true });
    assert.deepEqual(line({ computeState: "stopping" }), { line: "Stopping · Dedicated · Linux", note: runs, canRestart: false });
    assert.deepEqual(line({ computeState: "stopped" }), { line: "Stopped · Dedicated · Linux", note: starts, canRestart: false });
    assert.deepEqual(line({ computeState: null }), { line: "Not started · Dedicated · Linux", note: starts, canRestart: false });
    assert.deepEqual(line({ computeState: "running", isDetached: true }), { line: "Detached · Dedicated · Linux", note: runs, canRestart: false });
    // During a restart it does not say that the agent has to start it.
    assert.deepEqual(line({ computeState: "stopped", pending: true }), { line: "Starting · Dedicated · Linux", note: runs, canRestart: false });
});

test("the section of a session that is over does not promise a start", () => {
    const session = (isOver) => ({ sessionId: "a", toolsSandbox: { kind: "dedicated", profileId: "linux", computeState: "stopped", ...(isOver ? { isOver } : {}) } });
    const note = (isOver) => toolsSandboxStateLine(selectSessionToolsSandbox({ sessions: { byId: { a: session(isOver) } } }, "a")).note;
    assert.equal(note(true), "The session is over, so its sandbox does not start again. The files in its folders stay. Other files of the sandbox are deleted.");
    assert.equal(note(false), "It starts with the agent's next command.");
});

/** Two sessions in the sandbox "box", one in another. */
function portal(restart) {
    const box = (sandboxId) => ({ toolsSandbox: { kind: "shared", sandboxId, computeState: "running" } });
    const state = { sessions: { byId: { a: { sessionId: "a", ...box("box") }, b: { sessionId: "b", ...box("box") }, c: { sessionId: "c", ...box("other") } } }, admin: { sandboxes: {} } };
    return {
        synced: [], transport: { restartToolsSandbox: restart },
        getState: () => state,
        dispatch: ({ session }) => { state.sessions.byId[session.sessionId] = session; },
        _patchAdminSandboxes: (patch) => { Object.assign(state.admin.sandboxes, patch); },
        async syncSessionDetail(sessionId) { this.synced.push(sessionId); },
        states: () => Object.values(state.sessions.byId).map((session) => session.toolsSandbox.computeState),
        restart: () => state.admin.sandboxes.restarts.a,
    };
}

test("every session of the sandbox shows that it stops, and then that it runs", async () => {
    let meanwhile;
    const controller = portal(async (input) => { meanwhile = [input, controller.states(), controller.restart()]; return { state: "running" }; });
    await restartToolsSandbox(controller, "a");
    assert.deepEqual(meanwhile, [{ sessionId: "a" }, ["stopping", "stopping", "running"], { pending: true }]);
    assert.deepEqual([controller.states(), controller.restart()], [["running", "running", "running"], null]);
});

test("a start that fails shows the words of the server; without an answer, only the state counts", async () => {
    const failed = async (error) => {
        const controller = portal(async () => { throw error; });
        await restartToolsSandbox(controller, "a");
        return [controller.restart(), controller.synced];
    };
    assert.deepEqual(await failed(Object.assign(new Error("No node is free."), { code: "PROVIDER_UNAVAILABLE", status: 503 })), [{ error: "No node is free." }, ["a"]]);
    assert.deepEqual(await failed(Object.assign(new Error("Gateway Time-out"), { code: "INTERNAL_ERROR", status: 504 })), [null, ["a"]]);
    assert.deepEqual(await failed(new TypeError("Failed to fetch")), [null, ["a"]]);
});

test("the open details are read again at each look while a sandbox stops or restarts, and not after", () => {
    const readAgain = (computeState, pending = false) => PilotSwarmUiController.prototype.shouldSyncSessionDetail.call({
        getState: () => ({ sessions: { byId: { s1: { sessionId: "s1", status: "idle", updatedAt: 5, toolsSandbox: { computeState } } } }, admin: { sandboxes: { restarts: { s1: pending ? { pending } : null } } } }),
        _lastDetailSyncedAt: new Map([["s1", 5]]),
    }, "s1");
    assert.deepEqual(["running", "stopping", "starting", "stopped"].map((state) => readAgain(state)), [false, true, true, false]);
    assert.equal(readAgain("stopped", true), true, "between the stop and the start of a restart");
});
