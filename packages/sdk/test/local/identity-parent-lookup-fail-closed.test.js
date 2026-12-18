/**
 * A lineage lookup that fails is not "no parent". On the real SessionManager and the real PgSessionCatalog, with only
 * the Copilot client faked and the catalog's getSession wrapped so chosen ids throw (or read as missing):
 *
 * - The session's own row cannot be read: the turn is refused with IDENTITY_LOOKUP_UNAVAILABLE before the client is
 *   created or opened, no event is written, no Copilot key is requested and no warm session exists. It never runs as a
 *   root on the default identity.
 * - An ownerless sub-agent of a system session whose parent row cannot be read: refused the same way, never bound
 *   ownerless (it would lose the SYSTEM principal and run on the default credential).
 * - Controls: a real root (no parent) still runs; a parent row that is truly missing keeps today's behaviour (runs).
 *
 * Each case runs with Run-as-me off (only the default identity registered) and on (an owner-bound identity registered).
 *
 * Run: npx vitest run test/local/identity-parent-lookup-fail-closed.test.js
 */
import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { SessionManager } from "../../src/session-manager.ts";
import {
    ambientProvider, declareNoInteractionPolicy, ownerTokenBrokerProvider, registerIdentity, resetIdentityRegistryForTests,
    sealIdentityRegistry,
} from "../../src/identity-registry.ts";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ALICE = Object.freeze({ provider: "test", subject: "alice-parent-lookup" });
const DEFAULT = { id: "default", label: "Default", provider: ambientProvider(), default: true };
const OWNER_BOUND = id => ({ id, label: id.toUpperCase(), provider: ownerTokenBrokerProvider(),
    policy: { ownerBound: true, sharing: "private", canBind: principal => principal !== null } });

function sealRegistry(runAsMe) {
    resetIdentityRegistryForTests();
    for (const entry of runAsMe ? [DEFAULT, OWNER_BOUND("me")] : [DEFAULT]) registerIdentity(entry);
    declareNoInteractionPolicy();
    return sealIdentityRegistry();
}
afterAll(() => resetIdentityRegistryForTests());

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

/**
 * The real catalog with getSession wrapped at the edge: an id in `throwing` throws (the database is unreachable), an id
 * in `missing` reads as no row. Every other method is the real one. Copilot key reads are counted.
 */
function faultyCatalog(real, throwing, missing, calls) {
    return new Proxy(real, {
        get(target, prop) {
            if (prop === "getSession") {
                return async id => {
                    calls.getSession.push(id);
                    if (throwing.has(id)) throw new Error("connection terminated unexpectedly");
                    if (missing.has(id)) return null;
                    return target.getSession(id);
                };
            }
            if (prop === "getUserGitHubCopilotKey") {
                return async principal => { calls.copilotKey.push(principal); return target.getUserGitHubCopilotKey(principal); };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}

/** One worker process whose only fakes are the Copilot client and the wrapped getSession. */
async function workerProcess(env, stateDir, cleanup, { throwing = new Set(), missing = new Set() } = {}) {
    const real = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await real.initialize();
    const calls = { getSession: [], copilotKey: [], ensureClient: 0 };
    const catalog = faultyCatalog(real, throwing, missing, calls);
    const manager = new SessionManager(undefined, null, { frameworkBasePrompt: "base", nativeSubagents: "off" }, stateDir);
    manager.setSessionCatalog(catalog);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
    const opened = [];
    const handle = config => ({ sessionId: config.sessionId, disconnect: async () => {}, registerTools: () => {},
        rpc: { tasks: { list: async () => ({ tasks: [] }) } } });
    manager.ensureClient = async () => {
        calls.ensureClient++;
        return {
            createSession: async config => { mkdirSync(join(stateDir, config.sessionId), { recursive: true }); opened.push(["create", config.sessionId]); return handle(config); },
            resumeSession: async (id, config) => { opened.push(["resume", id]); return handle(config); },
            deleteSession: async () => {},
        };
    };
    cleanup.push(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        await real.close();
    });
    return { real, manager, opened, calls };
}

async function eventCount(catalog, sessionId) {
    return (await catalog.getSessionEvents(sessionId)).length;
}

for (const runAsMe of [false, true]) {
    describe(`a failed lineage lookup at turn start (Run-as-me ${runAsMe ? "on" : "off"})`, () => {
        const cleanup = [];
        const stateDirs = [];
        afterAll(async () => {
            while (cleanup.length) await cleanup.pop()();
            for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
        });

        async function tree() {
            const env = getEnv();
            const stateDir = mkdtempSync(join(tmpdir(), "ps-parent-lookup-"));
            stateDirs.push(stateDir);
            sealRegistry(runAsMe);
            const setup = await workerProcess(env, stateDir, cleanup);
            const root = randomUUID();
            const ownChild = randomUUID();
            const ownerlessChild = randomUUID();
            await setup.real.createSession(root, { model: "gpt-test", owner: ALICE });
            await setup.real.createSession(ownChild, { model: "gpt-test", owner: ALICE, parentSessionId: root });
            // An ownerless child walks to its parent for its owner: a child of a system session (the SYSTEM principal).
            const systemRoot = randomUUID();
            await setup.real.createSession(systemRoot, { model: "gpt-test", isSystem: true });
            await setup.real.createSession(ownerlessChild, { model: "gpt-test", parentSessionId: systemRoot });
            expect((await setup.real.getSession(ownerlessChild))?.owner ?? null).toBe(null);
            return { env, stateDir, root, systemRoot, ownChild, ownerlessChild };
        }

        function expectRefusedWithoutEffect(error, worker, sessionId, before) {
            expect(error?.code, String(error?.message ?? "the turn ran")).toBe("IDENTITY_LOOKUP_UNAVAILABLE");
            expect(error.retryable, "a transient read failure is retryable").toBe(true);
            expect(error.message).not.toContain("connection terminated unexpectedly");
            expect(worker.opened).toEqual([]);
            expect(worker.calls.ensureClient).toBe(0);
            expect(worker.calls.copilotKey).toEqual([]);
            expect(worker.manager.sessions.has(sessionId)).toBe(false);
            return eventCount(worker.real, sessionId).then(count => expect(count).toBe(before));
        }

        it("refuses a sub-agent whose own row cannot be read: it never runs as a root on the default identity", { timeout: TIMEOUT }, async () => {
            const t = await tree();
            const worker = await workerProcess(t.env, t.stateDir, cleanup, { throwing: new Set([t.ownChild]) });
            const before = await eventCount(worker.real, t.ownChild);
            const error = await caught(() => worker.manager.getOrCreate(t.ownChild, { model: "gpt-test" }, { turnIndex: 0 }));
            await expectRefusedWithoutEffect(error, worker, t.ownChild, before);
        });

        it("refuses an ownerless sub-agent whose parent row cannot be read: it is never bound ownerless", { timeout: TIMEOUT }, async () => {
            const t = await tree();
            const worker = await workerProcess(t.env, t.stateDir, cleanup, { throwing: new Set([t.systemRoot]) });
            const before = await eventCount(worker.real, t.ownerlessChild);
            const error = await caught(() => worker.manager.getOrCreate(t.ownerlessChild, { model: "gpt-test" }, { turnIndex: 0 }));
            expect(worker.calls.getSession).toContain(t.systemRoot);
            await expectRefusedWithoutEffect(error, worker, t.ownerlessChild, before);
        });

        it("control: a real root with no parent still runs, and its turn reads no parent", { timeout: TIMEOUT }, async () => {
            const t = await tree();
            const worker = await workerProcess(t.env, t.stateDir, cleanup, { throwing: new Set([randomUUID()]) });
            await worker.manager.getOrCreate(t.root, { model: "gpt-test" }, { turnIndex: 0 });
            expect(worker.opened).toEqual([["create", t.root]]);
            expect(worker.calls.getSession.every(id => id === t.root)).toBe(true);
        });

        it("control: a parent row that is truly missing keeps today's behaviour (the turn runs)", { timeout: TIMEOUT }, async () => {
            const t = await tree();
            const worker = await workerProcess(t.env, t.stateDir, cleanup, { missing: new Set([t.systemRoot]) });
            await worker.manager.getOrCreate(t.ownerlessChild, { model: "gpt-test" }, { turnIndex: 0 });
            expect(worker.calls.getSession).toContain(t.systemRoot);
            expect(worker.opened).toEqual([["create", t.ownerlessChild]]);
        });
    });
}
