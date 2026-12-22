/**
 * The runTurn activity reads the session's own row (its parent, tree root and owner) before it resolves workspace
 * folders or opens the session. A failed read is not "no row": the turn is refused with IDENTITY_LOOKUP_UNAVAILABLE
 * before the workspace provider, SessionManager.getOrCreate, the Copilot client, any Copilot key read or any event. A
 * transient failure is thrown (the orchestration retries it); any other is a final refusal. The catalog's error text is
 * never in the message. The same failure inside getOrCreate (the row read again there) is also thrown, so the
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
const BROKEN = "runturn-row-fails-for-good";
const RAW = "raw catalog text 7f3a";
const transient = () => Object.assign(new Error(`${RAW}: connection reset`), { code: "ECONNRESET" });
const READABLE = "runturn-readable-row";
const FLAKY = "runturn-row-fails-on-second-read";
const CHILD_PARENT_THROWS = "runturn-child-parent-unreadable";
const CHILD_PARENT_GONE = "runturn-child-parent-gone";
const PARENT_THROWS = "runturn-parent-unreadable";
const PARENT_GONE = "runturn-parent-gone";
const SYSTEM_CHILD_PARENT_THROWS = "runturn-system-child-parent-unreadable";
const SYSTEM_CHILD_PARENT_GONE = "runturn-system-child-parent-gone";
const STOP = "stop after getOrCreate";

function harness(t, { realGetOrCreate = false } = {}) {
    const home = mkdtempSync(join(tmpdir(), "ps-runturn-lookup-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const calls = { getSession: [], copilotKey: [], events: [], getOrCreate: [], workspaceProvider: 0, ensureClient: 0 };
    const catalog = {
        getSession: async sessionId => {
            calls.getSession.push(sessionId);
            if (sessionId === UNREADABLE) throw transient();
            if (sessionId === BROKEN) throw Object.assign(new Error(`${RAW}: relation does not exist`), { code: "42P01" });
            if (sessionId === FLAKY && calls.getSession.filter(id => id === FLAKY).length > 1) throw transient();
            if (sessionId === PARENT_THROWS) throw transient();
            if (sessionId === PARENT_GONE) return null;
            const parentSessionId = sessionId === CHILD_PARENT_THROWS || sessionId === SYSTEM_CHILD_PARENT_THROWS ? PARENT_THROWS
                : sessionId === CHILD_PARENT_GONE || sessionId === SYSTEM_CHILD_PARENT_GONE ? PARENT_GONE : null;
            const isSystem = sessionId === SYSTEM_CHILD_PARENT_THROWS || sessionId === SYSTEM_CHILD_PARENT_GONE;
            return { sessionId, model: "gpt-test", owner: isSystem ? null : { provider: "test", subject: "alice" }, isSystem, parentSessionId,
                rootSessionId: parentSessionId ?? sessionId };
        },
        getUserGitHubCopilotKey: async principal => { calls.copilotKey.push(principal); return null; },
        recordEvents: async (sessionId, events) => { for (const event of events) calls.events.push({ sessionId, ...event }); },
        getSessionEventsBefore: async () => [],
        upsertSessionMetricSummary: async () => {},
        updateSession: async () => {},
        setActiveTurnIndex: async () => {},
        // Every row is stored as the registered default by its name and built-in pin, so a turn that reaches getOrCreate
        // (FLAKY) resolves its identity on the first read and the only failure left is the row read itself.
        getSessionIdentity: async sessionId => ({ sessionId, mode: "default", provider: null, subject: null, rootSessionId: sessionId,
            incarnation: 1, identity: "default", binding: "ambient" }),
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

function assertNoEffect(calls) {
    assert.deepEqual(calls.getOrCreate, [], "SessionManager.getOrCreate must not run");
    assert.equal(calls.workspaceProvider, 0, "no workspace folders are resolved or attached");
    assert.equal(calls.ensureClient, 0);
    assert.deepEqual(calls.copilotKey, []);
    assert.deepEqual(calls.events, []);
}

test("a transient own-row read failure refuses the turn as a thrown, retryable error before any effect", async t => {
    const { calls, runTurn } = harness(t);
    const { error, result } = await outcome(() => runTurn(UNREADABLE));
    assert.equal(error?.code, "IDENTITY_LOOKUP_UNAVAILABLE",
        `expected a thrown IDENTITY_LOOKUP_UNAVAILABLE, got ${error ? `${error.code ?? ""} ${error.message}` : JSON.stringify(result)}`);
    assert.equal(error.retryable, true);
    assert.ok(!error.message.includes(RAW), "the catalog's error text is not shown");
    assert.ok(calls.getSession.includes(UNREADABLE));
    assertNoEffect(calls);
});

test("a non-transient own-row read failure refuses the turn for good (not retried) before any effect", async t => {
    const { calls, runTurn } = harness(t);
    const { error, result } = await outcome(() => runTurn(BROKEN));
    assert.equal(error, undefined, `expected a final refusal result, got a thrown ${error?.message}`);
    assert.equal(result?.type, "error");
    assert.equal(result.retryable, false);
    assert.match(result.message, /identity cannot be established/);
    assert.ok(!result.message.includes(RAW), "the catalog's error text is not shown");
    assertNoEffect(calls);
});

test("a lookup failure inside getOrCreate stays a thrown, retryable refusal, not a final non-retryable turn error", async t => {
    const { calls, runTurn } = harness(t, { realGetOrCreate: true });
    const { error, result } = await outcome(() => runTurn(FLAKY));
    assert.deepEqual(calls.getOrCreate, [FLAKY]);
    assert.equal(error?.code, "IDENTITY_LOOKUP_UNAVAILABLE",
        `expected a thrown IDENTITY_LOOKUP_UNAVAILABLE, got ${error ? `${error.code ?? ""} ${error.message}` : JSON.stringify(result)}`);
    assert.equal(error.retryable, true);
    assert.ok(!error.message.includes(RAW));
    assert.equal(calls.ensureClient, 0);
    assert.deepEqual(calls.copilotKey, []);
    assert.deepEqual(calls.events, []);
});

test("a sub-agent whose parent read fails is refused (retryable) before any effect: a parent id is never a root", async t => {
    const { calls, runTurn } = harness(t);
    const { error, result } = await outcome(() => runTurn(CHILD_PARENT_THROWS));
    assert.equal(error?.code, "IDENTITY_PARENT_UNAVAILABLE",
        `expected a thrown IDENTITY_PARENT_UNAVAILABLE, got ${error ? `${error.code ?? ""} ${error.message}` : JSON.stringify(result)}`);
    assert.equal(error.retryable, true);
    assert.ok(!error.message.includes(RAW));
    assert.ok(calls.getSession.includes(PARENT_THROWS));
    assertNoEffect(calls);
});

test("a sub-agent whose parent row is not there is refused for good before any effect (PARENT_DELETED)", async t => {
    const { calls, runTurn } = harness(t);
    const { error, result } = await outcome(() => runTurn(CHILD_PARENT_GONE));
    assert.equal(error, undefined, `expected a final refusal result, got a thrown ${error?.message}`);
    assert.equal(result?.type, "error");
    assert.equal(result.retryable, false);
    assert.match(result.message, /PARENT_DELETED|does not exist/);
    assert.ok(calls.getSession.includes(PARENT_GONE));
    assertNoEffect(calls);
});

test("(new) a SYSTEM sub-agent whose parent read fails is refused (retryable) before any effect", async t => {
    const { calls, runTurn } = harness(t);
    const { error, result } = await outcome(() => runTurn(SYSTEM_CHILD_PARENT_THROWS));
    assert.equal(error?.code, "IDENTITY_PARENT_UNAVAILABLE",
        `expected a thrown IDENTITY_PARENT_UNAVAILABLE, got ${error ? `${error.code ?? ""} ${error.message}` : JSON.stringify(result)}`);
    assert.equal(error.retryable, true);
    assert.ok(calls.getSession.includes(PARENT_THROWS));
    assertNoEffect(calls);
});

test("(new) a SYSTEM sub-agent whose parent row is not there is refused for good before any effect (PARENT_DELETED)", async t => {
    const { calls, runTurn } = harness(t);
    const { error, result } = await outcome(() => runTurn(SYSTEM_CHILD_PARENT_GONE));
    assert.equal(error, undefined, `expected a final refusal result, got a thrown ${error?.message}`);
    assert.equal(result?.type, "error");
    assert.equal(result.retryable, false);
    assert.match(result.message, /does not exist/);
    assert.ok(calls.getSession.includes(PARENT_GONE));
    assertNoEffect(calls);
});

test("control: a readable row reaches getOrCreate", async t => {
    const { calls, runTurn } = harness(t);
    await outcome(() => runTurn(READABLE));
    assert.deepEqual(calls.getOrCreate, [READABLE]);
});
