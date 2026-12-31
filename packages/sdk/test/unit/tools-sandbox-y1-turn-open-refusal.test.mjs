import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionManager, ToolsSandboxError } from "../../dist/index.js";
import { registerActivities } from "../../dist/session-proxy.js";

function makeRunTurnHarness({ getOrCreateError, pendingNotes = [{ noteId: 101, text: "wf note" }] }) {
    const activities = new Map();
    const runtime = {
        registerActivity(name, fn) { activities.set(name, fn); },
    };
    const recordedEvents = [];
    const consumedNotes = [];
    const releasedCalls = [];
    const sessionManager = new SessionManager(undefined, null, {}, "/tmp/ps-y1-unused");
    sessionManager.getOrCreate = async () => { throw getOrCreateError; };
    sessionManager.releaseWorkspace = async (sid, opts) => { releasedCalls.push({ sid, opts }); };
    const catalog = {
        getSession: async (sid) => ({
            sessionId: sid,
            rootSessionId: sid,
            model: "test:model",
            owner: { provider: "dev", subject: "alice" },
            toolsSandboxKind: "dedicated",
        }),
        recordEvents: async (sid, events) => { recordedEvents.push(...events); },
        workflowStore: () => ({
            readWorkflowLineage: async () => null,
            sessionDefinitions: {
                pendingNotes: async () => pendingNotes,
                consumeNotes: async (sid, ids) => { consumedNotes.push({ sid, ids }); },
            },
        }),
    };
    registerActivities(runtime, sessionManager, null, undefined, catalog);
    const runTurn = activities.get("runTurn");
    assert.equal(typeof runTurn, "function", "runTurn activity must be registered");
    return {
        runTurn,
        recordedEvents,
        consumedNotes,
        releasedCalls,
    };
}

describe("Y1 + m1: managed turn-open WORKSPACE_* refusal handling", () => {
    it("retryable WORKSPACE_UNAVAILABLE returns wait gate (gate=workspace), keeps prompt, preserves retryAfterMs, and never consumes Workflow Definition notes", async () => {
        const err = new ToolsSandboxError({
            code: "WORKSPACE_UNAVAILABLE",
            retryable: true,
            message: "file server temporarily unreachable",
        });
        err.retryAfterMs = 12_000;
        const h = makeRunTurnHarness({ getOrCreateError: err });
        const result = await h.runTurn(
            { traceInfo: () => {}, isCancelled: () => false },
            {
                sessionId: "sess-y1-retry",
                prompt: "please run tests",
                config: { model: "test:model" },
                turnIndex: 1,
                workspaceRevision: 2,
            },
        );
        assert.equal(result.type, "wait", `expected wait gate for retryable WORKSPACE_UNAVAILABLE, got ${JSON.stringify(result)}`);
        assert.equal(result.gate, "workspace");
        assert.equal(result.code, "WORKSPACE_UNAVAILABLE");
        assert.equal(result.retryAfterMs, 12_000);
        assert.equal(h.consumedNotes.length, 0, "Workflow Definition notes must NOT be consumed on retryable workspace wait");
        assert.equal(h.releasedCalls.length, 1);
        assert.ok(h.recordedEvents.some((e) => e.eventType === "session.workspace_unavailable"));
        assert.equal(h.recordedEvents.some((e) => e.eventType === "assistant.message"), false);
        assert.equal(h.recordedEvents.some((e) => e.eventType === "session.turn_completed"), false);
    });

    it("non-retryable WORKSPACE_BUSY returns refusal naming the portal workspace control (not set_session_workspace) and never consumes Workflow Definition notes", async () => {
        const err = new ToolsSandboxError({
            code: "WORKSPACE_BUSY",
            retryable: false,
            message: "checkout has 1 active uncontrolled Worker lease",
        });
        const h = makeRunTurnHarness({ getOrCreateError: err });
        const result = await h.runTurn(
            { traceInfo: () => {}, isCancelled: () => false },
            {
                sessionId: "sess-y1-refuse",
                prompt: "edit app.txt",
                config: { model: "test:model" },
                turnIndex: 1,
                workspaceRevision: 3,
            },
        );
        assert.equal(result.type, "completed");
        assert.match(result.content, /WORKSPACE_BUSY/);
        assert.match(result.content, /portal/i, "refusal must direct user to portal workspace control (m1)");
        assert.doesNotMatch(result.content, /set_session_workspace/, "refusal must not tell user to call set_session_workspace (m1)");
        assert.equal(h.consumedNotes.length, 0, "Workflow Definition notes must NOT be consumed on non-retryable workspace refusal (Y1)");
        assert.equal(h.releasedCalls.length, 1);
    });
});
