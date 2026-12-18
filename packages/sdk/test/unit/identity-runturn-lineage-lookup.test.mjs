/**
 * The runTurn activity reads the session's own row (its parent, tree root and owner) before it resolves workspace
 * folders or opens the session. A failed read is not "no row": the turn is refused with IDENTITY_LOOKUP_UNAVAILABLE as
 * a thrown (retryable) activity error, before the workspace provider, SessionManager.getOrCreate, the Copilot client,
 * any Copilot key read or any event. The same failure inside getOrCreate (the row read again there) is also thrown, so the
 * orchestration retries it, instead of the final non-retryable result a Run-as-me refusal gets. A readable row still
 * reaches getOrCreate.
 *
 * Real registerActivities(runTurn) and a real SessionManager; the catalog is a plain fake whose getSession throws.
 *
 * Run: node --test test/unit/identity-runturn-lineage-lookup.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../dist/session-manager.js";
import { registerActivities } from "../../dist/session-proxy.js";

const UNREADABLE = "runturn-unreadable-row";
const READABLE = "runturn-readable-row";
const FLAKY = "runturn-row-fails-on-second-read";
const STOP = "stop after getOrCreate";

function harness(t, { realGetOrCreate = false } = {}) {
    const home = mkdtempSync(join(tmpdir(), "ps-runturn-lookup-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const calls = { getSession: [], copilotKey: [], events: [], getOrCreate: [], workspaceProvider: 0, ensureClient: 0 };
    const catalog = {
        getSession: async sessionId => {
            calls.getSession.push(sessionId);
            if (sessionId === UNREADABLE) throw new Error("cms down");
            if (sessionId === FLAKY && calls.getSession.filter(id => id === FLAKY).length > 1) throw new Error("cms down");
            return { sessionId, model: "gpt-test", owner: null, parentSessionId: null, rootSessionId: sessionId };
        },
        getUserGitHubCopilotKey: async principal => { calls.copilotKey.push(principal); return null; },
        recordEvents: async (sessionId, events) => { for (const event of events) calls.events.push({ sessionId, ...event }); },
        getSessionEventsBefore: async () => [],
        upsertSessionMetricSummary: async () => {},
        updateSession: async () => {},
        setActiveTurnIndex: async () => {},
        getSessionIdentity: async sessionId => ({ sessionId, mode: "default", provider: null, subject: null, rootSessionId: sessionId,
            incarnation: 1, identity: null }),
    };
    const manager = new SessionManager(undefined, null, { copilotClientIdleStopMs: 0, frameworkBasePrompt: "base" }, home);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
    manager.setSessionCatalog(catalog);
    manager.ensureClient = async () => { calls.ensureClient++; throw new Error("the Copilot client must not be created"); };
    const getWorkspaceProvider = manager.getWorkspaceProvider.bind(manager);
    manager.getWorkspaceProvider = () => { calls.workspaceProvider++; return getWorkspaceProvider(); };
    const getOrCreate = manager.getOrCreate.bind(manager);
    manager.getOrCreate = async (sessionId, ...rest) => {
        calls.getOrCreate.push(sessionId);
        if (realGetOrCreate) return getOrCreate(sessionId, ...rest);
        throw new Error(STOP);
    };
    t.after(() => manager.shutdown());

    const handlers = {};
    registerActivities({ registerActivity(name, handler) { handlers[name] = handler; } }, manager, null, undefined, catalog,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "worker-lookup");
    const activityCtx = { traceInfo: () => {}, traceWarn: () => {}, isCancelled: () => false };
    const runTurn = sessionId => handlers.runTurn(activityCtx, { sessionId, prompt: "hello", turnIndex: 0,
        config: { model: "gpt-test", ignoreCopilotSdkEnvOverride: true } });
    return { calls, runTurn };
}

async function outcome(call) {
    try { return { result: await call() }; } catch (error) { return { error }; }
}

test("a failed own-row read refuses the turn (retryable) before any workspace, session, credential or event", async t => {
    const { calls, runTurn } = harness(t);
    const { error, result } = await outcome(() => runTurn(UNREADABLE));
    assert.equal(error?.code, "IDENTITY_LOOKUP_UNAVAILABLE",
        `expected a thrown IDENTITY_LOOKUP_UNAVAILABLE, got ${error ? `${error.code ?? ""} ${error.message}` : JSON.stringify(result)}`);
    assert.ok(calls.getSession.includes(UNREADABLE));
    assert.deepEqual(calls.getOrCreate, [], "SessionManager.getOrCreate must not run");
    assert.equal(calls.workspaceProvider, 0, "no workspace folders are resolved or attached");
    assert.equal(calls.ensureClient, 0);
    assert.deepEqual(calls.copilotKey, []);
    assert.deepEqual(calls.events, []);
});

test("a lookup failure inside getOrCreate stays a thrown, retryable refusal, not a final non-retryable turn error", async t => {
    const { calls, runTurn } = harness(t, { realGetOrCreate: true });
    const { error, result } = await outcome(() => runTurn(FLAKY));
    assert.deepEqual(calls.getOrCreate, [FLAKY]);
    assert.equal(error?.code, "IDENTITY_LOOKUP_UNAVAILABLE",
        `expected a thrown IDENTITY_LOOKUP_UNAVAILABLE, got ${error ? `${error.code ?? ""} ${error.message}` : JSON.stringify(result)}`);
    assert.equal(calls.ensureClient, 0);
    assert.deepEqual(calls.copilotKey, []);
    assert.deepEqual(calls.events, []);
});

test("control: a readable row reaches getOrCreate", async t => {
    const { calls, runTurn } = harness(t);
    await outcome(() => runTurn(READABLE));
    assert.deepEqual(calls.getOrCreate, [READABLE]);
});
