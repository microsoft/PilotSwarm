import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "../../dist/index.js";
import { registerActivities } from "../../dist/session-proxy.js";

/** The session of a Workflow's agent step. */
const agentStep = async () => ({ agentRoot: { distance: 0 } });

function makeSharedTurnHarness({
    getBinding,
    getSandbox,
    describeForSandbox,
    defaultFoldersCalled,
    ensureAttachedCalled,
    pendingNotes = [{ noteId: 77, text: "wf note must survive" }],
    readWorkflowLineage = async () => null,
}) {
    const activities = new Map();
    const runtime = { registerActivity(name, fn) { activities.set(name, fn); } };
    const recordedEvents = [];
    const consumedNotes = [];
    const getOrCreateCalls = [];
    const sessionManager = new SessionManager(undefined, null, {}, "/tmp/ps-z1-unused");
    sessionManager.setWorkspaceProvider({
        listRoots: async () => [{ name: "home", path: "/tmp/ps-z1-home" }],
        defaultFolders: async () => {
            if (defaultFoldersCalled) defaultFoldersCalled.count += 1;
            return { home: { name: "home", root: "home", folder: "users/alice" } };
        },
        ensureAttached: async (req) => {
            ensureAttachedCalled?.push(req);
            return { ok: true, path: "/tmp/ps-z1-home/users/alice" };
        },
        describeForSandbox,
        retainForSandbox: async () => ({ ok: false, code: "WORKSPACE_UNAVAILABLE", message: "unused", retryable: false }),
        releaseSandbox: async () => ({ ok: true, released: false }),
    });
    sessionManager.getOrCreate = async (...args) => {
        getOrCreateCalls.push(args);
        throw new Error("getOrCreate must NEVER be called when Shared projection fails");
    };
    sessionManager.releaseWorkspace = async () => ({ released: 0, cancelled: 0 });

    const catalog = {
        getSession: async (sid) => ({
            sessionId: sid,
            rootSessionId: sid,
            model: "test:model",
            owner: { provider: "dev", subject: "alice", email: "alice@dev.local" },
            toolsSandboxKind: "shared",
        }),
        getSessionSandboxBinding: getBinding,
        getToolsSandbox: getSandbox,
        recordEvents: async (_sid, events) => { recordedEvents.push(...events); },
        workflowStore: () => ({
            readWorkflowLineage,
            sessionDefinitions: {
                pendingNotes: async () => pendingNotes,
                consumeNotes: async (sid, ids) => { consumedNotes.push({ sid, ids }); },
            },
        }),
    };
    registerActivities(runtime, sessionManager, null, undefined, catalog);
    return {
        runTurn: activities.get("runTurn"),
        recordedEvents,
        consumedNotes,
        getOrCreateCalls,
    };
}

describe("Z1: Shared sandbox turn-start projection NEVER falls back to worker folders or escapes uncaught", () => {
    it("retryable described.ok=false (WORKSPACE_UNAVAILABLE) returns wait gate (gate=workspace), never calls defaultFolders or getOrCreate, and keeps Workflow notes", async () => {
        const defaultFoldersCalled = { count: 0 };
        const ensureAttachedCalled = [];
        const h = makeSharedTurnHarness({
            getBinding: async () => ({ kind: "shared", sandboxId: "box-z1" }),
            getSandbox: async () => ({ sandboxId: "box-z1", workspaceRef: "ws-z1", profileId: "p1", profileRevision: "r1" }),
            describeForSandbox: async () => ({
                ok: false,
                code: "WORKSPACE_UNAVAILABLE",
                message: "repo service temporarily slow",
                retryable: true,
                retryAfterMs: 9_000,
            }),
            defaultFoldersCalled,
            ensureAttachedCalled,
        });

        const res = await h.runTurn(
            { traceInfo: () => {}, isCancelled: () => false },
            { sessionId: "sess-z1-1", prompt: "hello", config: { model: "test:model" }, turnIndex: 0 },
        );
        assert.equal(res.type, "wait", `expected wait gate, got ${JSON.stringify(res)}`);
        assert.equal(res.gate, "workspace");
        assert.equal(res.code, "WORKSPACE_UNAVAILABLE");
        assert.equal(res.retryAfterMs, 9_000);
        assert.equal(defaultFoldersCalled.count, 0, "Shared session must NEVER fall back to worker defaultFolders");
        assert.equal(ensureAttachedCalled.length, 0, "Shared session must NEVER attach worker folders on projection failure");
        assert.equal(h.getOrCreateCalls.length, 0);
        assert.equal(h.consumedNotes.length, 0);
    });

    it("non-retryable described.ok=false (WORKSPACE_FORBIDDEN) returns single refusal naming portal workspace control, never falls back, and keeps Workflow notes", async () => {
        const defaultFoldersCalled = { count: 0 };
        const ensureAttachedCalled = [];
        const h = makeSharedTurnHarness({
            getBinding: async () => ({ kind: "shared", sandboxId: "box-z1" }),
            getSandbox: async () => ({ sandboxId: "box-z1", workspaceRef: "ws-z1", profileId: "p1", profileRevision: "r1" }),
            describeForSandbox: async () => ({
                ok: false,
                code: "WORKSPACE_FORBIDDEN",
                message: "owner mismatch on sandbox checkout",
                retryable: false,
            }),
            defaultFoldersCalled,
            ensureAttachedCalled,
        });

        const res = await h.runTurn(
            { traceInfo: () => {}, isCancelled: () => false },
            { sessionId: "sess-z1-2", prompt: "hello", config: { model: "test:model" }, turnIndex: 0 },
        );
        assert.equal(res.type, "completed");
        assert.match(res.content, /WORKSPACE_FORBIDDEN/);
        assert.match(res.content, /portal/i);
        assert.doesNotMatch(res.content, /set_session_workspace/);
        assert.equal(defaultFoldersCalled.count, 0);
        assert.equal(ensureAttachedCalled.length, 0);
        assert.equal(h.getOrCreateCalls.length, 0);
        assert.equal(h.consumedNotes.length, 0);
    });

    it("a final refusal in the session of a Workflow agent step fails the turn for good, so the step fails with the reason", async () => {
        const h = makeSharedTurnHarness({
            getBinding: async () => ({ kind: "shared", sandboxId: "box-z1" }),
            getSandbox: async () => ({ sandboxId: "box-z1", workspaceRef: "ws-z1", profileId: "p1", profileRevision: "r1" }),
            describeForSandbox: async () => ({ ok: false, code: "WORKSPACE_FORBIDDEN", message: "owner mismatch on sandbox checkout", retryable: false }),
            readWorkflowLineage: agentStep,
        });
        const res = await h.runTurn(
            { traceInfo: () => {}, isCancelled: () => false },
            { sessionId: "sess-z1-step", prompt: "the step's task", config: { model: "test:model" }, turnIndex: 0 },
        );
        assert.deepEqual([res.type, res.retryable], ["error", false]);
        assert.match(res.message, /WORKSPACE_FORBIDDEN.*owner mismatch on sandbox checkout/);
        const shown = h.recordedEvents.map(event => event.eventType);
        assert.deepEqual(shown, ["session.workspace_unavailable"], "the reason is shown; no answer and no end of a turn");
        assert.deepEqual([h.recordedEvents[0].data.code, h.recordedEvents[0].data.message], ["WORKSPACE_FORBIDDEN", "owner mismatch on sandbox checkout"]);
    });

    it("a final refusal while the Workflow store cannot be read fails the attempt, which runs again: never the answer of an ordinary chat", async () => {
        const h = makeSharedTurnHarness({
            getBinding: async () => ({ kind: "shared", sandboxId: "box-z1" }),
            getSandbox: async () => ({ sandboxId: "box-z1", workspaceRef: "ws-z1", profileId: "p1", profileRevision: "r1" }),
            describeForSandbox: async () => ({ ok: false, code: "WORKSPACE_FORBIDDEN", message: "owner mismatch on sandbox checkout", retryable: false }),
            readWorkflowLineage: async () => { throw new Error("the Workflow store cannot be read"); },
        });
        await assert.rejects(h.runTurn(
            { traceInfo: () => {}, isCancelled: () => false },
            { sessionId: "sess-z1-unread", prompt: "the step's task", config: { model: "test:model" }, turnIndex: 0 },
        ), /the Workflow store cannot be read/);
        assert.deepEqual(h.recordedEvents, []);
    });

    it("thrown error from CMS binding read or describeForSandbox is caught and routed to retryable wait gate (never uncaught retry / state error, never fallback)", async () => {
        const defaultFoldersCalled = { count: 0 };
        const ensureAttachedCalled = [];
        const h1 = makeSharedTurnHarness({
            getBinding: async () => { throw new Error("transient pg connection reset"); },
            getSandbox: async () => null,
            describeForSandbox: async () => ({ ok: true, workspace: null }),
            defaultFoldersCalled,
            ensureAttachedCalled,
        });
        const r1 = await h1.runTurn(
            { traceInfo: () => {}, isCancelled: () => false },
            { sessionId: "sess-z1-3", prompt: "hello", config: { model: "test:model" }, turnIndex: 0 },
        );
        assert.equal(r1.type, "wait");
        assert.equal(r1.gate, "workspace");
        assert.equal(r1.code, "WORKSPACE_UNAVAILABLE");
        assert.equal(defaultFoldersCalled.count, 0);
        assert.equal(h1.getOrCreateCalls.length, 0);

        const h2 = makeSharedTurnHarness({
            getBinding: async () => ({ kind: "shared", sandboxId: "box-z1" }),
            getSandbox: async () => ({ sandboxId: "box-z1", workspaceRef: "ws-z1", profileId: "p1", profileRevision: "r1" }),
            describeForSandbox: async () => { throw new Error("socket hang up"); },
            defaultFoldersCalled,
            ensureAttachedCalled,
            readWorkflowLineage: agentStep,
        });
        const r2 = await h2.runTurn(
            { traceInfo: () => {}, isCancelled: () => false },
            { sessionId: "sess-z1-4", prompt: "hello", config: { model: "test:model" }, turnIndex: 0 },
        );
        assert.equal(r2.type, "wait");
        assert.equal(r2.gate, "workspace");
        assert.equal(r2.code, "WORKSPACE_UNAVAILABLE");
        assert.equal(defaultFoldersCalled.count, 0);
        assert.equal(h2.getOrCreateCalls.length, 0);
    });

    it("missing workspaceRef or empty folderSpecs refuses cleanly without ever falling back to worker folders", async () => {
        const defaultFoldersCalled = { count: 0 };
        const ensureAttachedCalled = [];
        const h = makeSharedTurnHarness({
            getBinding: async () => ({ kind: "shared", sandboxId: "box-z1" }),
            getSandbox: async () => ({ sandboxId: "box-z1", workspaceRef: null, profileId: "p1", profileRevision: "r1" }),
            describeForSandbox: async () => ({ ok: true, workspace: null }),
            defaultFoldersCalled,
            ensureAttachedCalled,
        });
        const res = await h.runTurn(
            { traceInfo: () => {}, isCancelled: () => false },
            { sessionId: "sess-z1-5", prompt: "hello", config: { model: "test:model" }, turnIndex: 0 },
        );
        assert.equal(res.type, "completed");
        assert.match(res.content, /WORKSPACE_UNAVAILABLE/);
        assert.equal(defaultFoldersCalled.count, 0);
        assert.equal(ensureAttachedCalled.length, 0);
        assert.equal(h.getOrCreateCalls.length, 0);
    });
});
