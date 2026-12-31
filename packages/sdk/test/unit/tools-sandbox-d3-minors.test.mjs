import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SessionManager, PilotSwarmWorker, ToolsSandboxCleanupProcessor } from "../../dist/index.js";
import { registerActivities } from "../../dist/session-proxy.js";

function makeSharedHarness({ describeForSandbox, getOrCreate, releaseCalls, pendingNotes = [{ noteId: 9, text: "note" }] }) {
    const activities = new Map();
    const runtime = { registerActivity(name, fn) { activities.set(name, fn); } };
    const recordedEvents = [];
    const consumedNotes = [];
    const sessionManager = new SessionManager(undefined, null, {}, "/tmp/ps-d3-unused");
    sessionManager.setWorkspaceProvider({
        listRoots: async () => [{ name: "git", path: "/tmp/ps-d3-git" }],
        ensureAttached: async () => ({ ok: true, path: "/tmp/ps-d3-git/sandboxes/box-1/app" }),
        describeForSandbox,
        retainForSandbox: async () => ({ ok: false, code: "WORKSPACE_UNAVAILABLE", message: "unused", retryable: false }),
        releaseSandbox: async () => ({ ok: true, released: false }),
    });
    sessionManager.getOrCreate = getOrCreate ?? (async () => { throw new Error("unexpected getOrCreate"); });
    sessionManager.releaseWorkspace = async (sid, opts) => {
        releaseCalls.push({ sid, opts });
        return { released: 1, cancelled: 0 };
    };
    const catalog = {
        getSession: async (sid) => ({
            sessionId: sid,
            rootSessionId: sid,
            model: "test:model",
            owner: { provider: "dev", subject: "alice" },
            toolsSandboxKind: "shared",
        }),
        getSessionSandboxBinding: async () => ({ kind: "shared", sandboxId: "box-d3" }),
        getToolsSandbox: async () => ({ sandboxId: "box-d3", workspaceRef: "ws-d3", profileId: "p1", profileRevision: "r1" }),
        recordEvents: async (_sid, evs) => { recordedEvents.push(...evs); },
        workflowStore: () => ({
            readWorkflowLineage: async () => null,
            sessionDefinitions: {
                pendingNotes: async () => pendingNotes,
                consumeNotes: async (sid, ids) => { consumedNotes.push({ sid, ids }); },
            },
        }),
    };
    registerActivities(runtime, sessionManager, null, undefined, catalog);
    return { runTurn: activities.get("runTurn"), recordedEvents, consumedNotes };
}

describe("d3m1, d3m2, d3m3: stale-lifetime guard, provider-fault mapping, and retryable projection wait preserving held folders", () => {
    it("d3m1: worker onSessionReleased skips releaseWorkspace when item.lifetimeId differs from current session lifetimeId, and releases when matching", async () => {
        const worker = new PilotSwarmWorker({ store: "sqlite::memory:", disableManagementAgents: true });
        const releases = [];
        let currentLifetime = "lt-new";
        worker._catalog = {
            getSession: async () => ({ sessionId: "sess-d3m1", lifetimeId: currentLifetime }),
        };
        worker.sessionManager.releaseWorkspace = async (sid, opts) => {
            releases.push({ sid, opts });
            return { released: true, cancelled: 0 };
        };

        assert.equal(typeof worker._handleToolsSandboxSessionReleased, "function", "worker must expose _handleToolsSandboxSessionReleased for d3m1");
        // Stale cleanup item from old lifetime -> MUST skip releaseWorkspace!
        await worker._handleToolsSandboxSessionReleased({ sessionId: "sess-d3m1", lifetimeId: "lt-old" });
        assert.equal(releases.length, 0, "stale lifetime cleanup must NOT tear down restored session\x27s workspace");

        // Matching lifetime -> MUST release!
        await worker._handleToolsSandboxSessionReleased({ sessionId: "sess-d3m1", lifetimeId: "lt-new" });
        assert.equal(releases.length, 1);
    });

    it("d3m2: an unexpected throw of the provider is \"not now\" and waits, however often; a provider that says \"never\" ends the turn at once", async () => {
        const run = async (describeForSandbox, attempts) => {
            const h = makeSharedHarness({ describeForSandbox, releaseCalls: [] });
            const results = [];
            for (let i = 0; i < attempts; i += 1) {
                results.push(await h.runTurn({ traceInfo: () => {}, isCancelled: () => false },
                    { sessionId: "sess-d3m2", prompt: "hi", config: { model: "test:model" }, turnIndex: 2, workspaceRevision: 1 }));
            }
            assert.equal(h.consumedNotes.length, 0);
            return results;
        };
        for (const error of [new Error("unknown provider fault"), new TypeError("cannot read properties of undefined (reading root)")]) {
            const results = await run(async () => { throw error; }, 5);
            assert.deepEqual(results.map(({ type, gate }) => [type, gate]), Array(5).fill(["wait", "workspace"]), error.name);
            assert.match(results[4].reason, new RegExp(error.message.replace(/[()]/g, "\\$&")));
        }
        const [never] = await run(async () => ({ ok: false, code: "WORKSPACE_FORBIDDEN", message: "not for this session" }), 1);
        assert.equal(never.type, "completed");
        assert.match(never.content, /WORKSPACE_FORBIDDEN.*not for this session/);
    });

    it("d3m3: retryable Shared projection failure keeps previous turn\x27s held folders and warm handle (does NOT call releaseWorkspace)", async () => {
        const releaseCalls = [];
        const h = makeSharedHarness({
            describeForSandbox: async () => ({
                ok: false,
                code: "WORKSPACE_UNAVAILABLE",
                message: "file server blip",
                retryable: true,
                retryAfterMs: 5_000,
            }),
            releaseCalls,
        });
        const r = await h.runTurn(
            { traceInfo: () => {}, isCancelled: () => false },
            { sessionId: "sess-d3m3", prompt: "hi", config: { model: "test:model" }, turnIndex: 1 },
        );
        assert.equal(r.type, "wait");
        assert.equal(r.gate, "workspace");
        assert.equal(releaseCalls.length, 0, "retryable projection failure must NOT release previous turn\x27s held folders/warm handle");
        assert.equal(h.consumedNotes.length, 0);
    });
});
