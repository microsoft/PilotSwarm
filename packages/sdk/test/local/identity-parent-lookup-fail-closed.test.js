/**
 * A session that has a parent id is never a root (Andrew, 2026-12-18: "we cannot tolerate this sort of binding to wrong
 * logical identity"). On the real SessionManager and the real PgSessionCatalog, with only the Copilot client faked and
 * the catalog's reads wrapped so chosen ids throw (or read as missing):
 *
 * - The session's own row cannot be read: refused (IDENTITY_LOOKUP_UNAVAILABLE).
 * - Its parent row cannot be read (owned or ownerless child): refused (IDENTITY_PARENT_UNAVAILABLE).
 * - Its parent row is not there: refused (PARENT_DELETED). This was a "runs as before" control; Andrew's instruction
 *   made it a refusal.
 * - Each refusal: the client is never created or opened (no model provider call, no token), no event, no Copilot key
 *   read, no warm session. The catalog's error text is not in the message.
 * - A child of an As Me root never resolves to default: refused when its parent read fails, when its own stored
 *   identity is missing, and when that identity cannot be read.
 * - Control: a real root (no parent id) still runs.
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
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ambientProvider, declareNoInteractionPolicy, ownerTokenBrokerProvider, registerIdentity, resetIdentityRegistryForTests,
    sealIdentityRegistry, admitIdentityRoot,
} from "../../src/identity-registry.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ALICE = Object.freeze({ provider: "test", subject: "alice-parent-lookup" });
const WORKER_DEFAULT_TOKEN = "worker-default-copilot-token";
const GITHUB_MODEL = "claude-sonnet-5";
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
function faultyCatalog(real, throwing, missing, calls, identityThrowing, identityMissing, keyFault, ownerless, hanging) {
    return new Proxy(real, {
        get(target, prop) {
            if (prop === "getSession") {
                return async id => {
                    calls.getSession.push(id);
                    if (throwing.has(id)) throw new Error("connection terminated unexpectedly");
                    if (missing.has(id)) return null;
                    if (hanging.has(id)) return new Promise(() => {});
                    const row = await target.getSession(id);
                    return row && ownerless.has(id) ? { ...row, owner: null } : row;
                };
            }
            if (prop === "getSessionIdentity") {
                return async id => {
                    if (identityThrowing.has(id)) throw new Error("connection terminated unexpectedly");
                    if (identityMissing.has(id)) return null;
                    return target.getSessionIdentity(id);
                };
            }
            if (prop === "getUserGitHubCopilotKey") {
                return async principal => {
                    calls.copilotKey.push(principal);
                    if (keyFault === "throw") throw new Error("connection terminated unexpectedly");
                    if (keyFault === "NULL") return null;
                    if (typeof keyFault === "string") return keyFault;
                    return target.getUserGitHubCopilotKey(principal);
                };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}

/** One worker process whose only fakes are the Copilot client and the wrapped getSession. */
async function workerProcess(env, stateDir, cleanup, { throwing = new Set(), missing = new Set(), identityThrowing = new Set(),
    identityMissing = new Set(), keyFault = null, ownerless = new Set(), githubModels = false, hanging = new Set(), parentReadTimeoutMs } = {}) {
    const real = await PgSessionCatalog.create(env.store, env.cmsSchema);
    await real.initialize();
    const calls = { getSession: [], copilotKey: [], ensureClient: 0, tokens: [] };
    const catalog = faultyCatalog(real, throwing, missing, calls, identityThrowing, identityMissing, keyFault, ownerless, hanging);
    // With githubModels the session's model is a GitHub Copilot model and the worker holds its own DEFAULT token.
    const manager = githubModels
        ? new SessionManager(WORKER_DEFAULT_TOKEN, null, { frameworkBasePrompt: "base", nativeSubagents: "off",
            modelProviders: new ModelProviderRegistry({ providers: [{ id: "github-copilot", type: "github", models: [GITHUB_MODEL] }],
                defaultModel: `github-copilot:${GITHUB_MODEL}` }) }, stateDir)
        : new SessionManager(undefined, null, { frameworkBasePrompt: "base", nativeSubagents: "off" }, stateDir);
    manager.setSessionCatalog(catalog);
    if (parentReadTimeoutMs !== undefined) manager.parentReadTimeoutMs = parentReadTimeoutMs;
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
    const opened = [];
    const handle = config => ({ sessionId: config.sessionId, disconnect: async () => {}, registerTools: () => {},
        rpc: { tasks: { list: async () => ({ tasks: [] }) } } });
    manager.ensureClient = async token => {
        calls.ensureClient++;
        calls.tokens.push(token ?? WORKER_DEFAULT_TOKEN);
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
    describe(`a failed or missing lineage read at turn start (owner-bound ${runAsMe ? "on" : "off"})`, () => {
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
            await setup.real.createSession(root, { model: "gpt-test", owner: ALICE, ...rootBinding() });
            await setup.real.createSession(ownChild, { model: "gpt-test", owner: ALICE, parentSessionId: root });
            // An ownerless child walks to its parent for its owner: a child of a system session (the SYSTEM principal).
            const systemRoot = randomUUID();
            await setup.real.createSession(systemRoot, { model: "gpt-test", isSystem: true, ...rootBinding() });
            await setup.real.createSession(ownerlessChild, { model: "gpt-test", parentSessionId: systemRoot });
            expect((await setup.real.getSession(ownerlessChild))?.owner ?? null).toBe(null);
            return { env, stateDir, root, systemRoot, ownChild, ownerlessChild };
        }

        async function expectRefusedWithoutEffect(error, code, worker, sessionId, before) {
            expect(error?.code, String(error?.message ?? "the turn ran")).toBe(code);
            expect(error.message).not.toContain("connection terminated unexpectedly");
            expect(worker.opened).toEqual([]);
            expect(worker.calls.ensureClient).toBe(0);
            expect(worker.calls.copilotKey).toEqual([]);
            expect(worker.manager.sessions.has(sessionId)).toBe(false);
            expect(await eventCount(worker.real, sessionId)).toBe(before);
        }

        async function turn(t, sessionId, faults, code, readsParent) {
            const worker = await workerProcess(t.env, t.stateDir, cleanup, faults);
            const before = await eventCount(worker.real, sessionId);
            const error = await caught(() => worker.manager.getOrCreate(sessionId, { model: "gpt-test" }, { turnIndex: 0 }));
            if (readsParent) expect(worker.calls.getSession).toContain(readsParent);
            await expectRefusedWithoutEffect(error, code, worker, sessionId, before);
            return error;
        }

        it("refuses a sub-agent whose own row cannot be read: it never runs as a root on the default identity", { timeout: TIMEOUT }, async () => {
            const t = await tree();
            const error = await turn(t, t.ownChild, { throwing: new Set([t.ownChild]) }, "IDENTITY_LOOKUP_UNAVAILABLE");
            expect(error.retryable, "a transient read failure is retryable").toBe(true);
        });

        it("refuses an ownerless sub-agent whose parent row cannot be read: it is never bound ownerless", { timeout: TIMEOUT }, async () => {
            const t = await tree();
            const error = await turn(t, t.ownerlessChild, { throwing: new Set([t.systemRoot]) }, "IDENTITY_PARENT_UNAVAILABLE", t.systemRoot);
            expect(error.retryable).toBe(true);
        });

        it("refuses an owned sub-agent whose parent row cannot be read: a parent id is never skipped", { timeout: TIMEOUT }, async () => {
            const t = await tree();
            await turn(t, t.ownChild, { throwing: new Set([t.root]) }, "IDENTITY_PARENT_UNAVAILABLE", t.root);
        });

        it("refuses a sub-agent whose parent row is not there (was: runs as before; changed by Andrew's instruction)", { timeout: TIMEOUT }, async () => {
            const t = await tree();
            const ownerless = await turn(t, t.ownerlessChild, { missing: new Set([t.systemRoot]) }, "PARENT_DELETED", t.systemRoot);
            expect(ownerless.retryable ?? false).toBe(false);
            await turn(t, t.ownChild, { missing: new Set([t.root]) }, "PARENT_DELETED", t.root);
        });

        it("control: a real root with no parent still runs, and its turn reads no parent", { timeout: TIMEOUT }, async () => {
            const t = await tree();
            const worker = await workerProcess(t.env, t.stateDir, cleanup, { throwing: new Set([randomUUID()]) });
            await worker.manager.getOrCreate(t.root, { model: "gpt-test" }, { turnIndex: 0 });
            expect(worker.opened).toEqual([["create", t.root]]);
            expect(worker.calls.getSession.every(id => id === t.root)).toBe(true);
        });
    });
}

describe("a child of an As Me root never resolves to default", () => {
    const cleanup = [];
    const stateDirs = [];
    afterAll(async () => {
        while (cleanup.length) await cleanup.pop()();
        for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
    });

    async function asMeTree() {
        const env = getEnv();
        const stateDir = mkdtempSync(join(tmpdir(), "ps-parent-lookup-asme-"));
        stateDirs.push(stateDir);
        sealRegistry(true);
        const setup = await workerProcess(env, stateDir, cleanup);
        const root = randomUUID();
        const child = randomUUID();
        await setup.real.createSession(root, { model: "gpt-test", owner: ALICE, identityMode: "user", ...rootBinding("me"),
            identityAdmission: admitIdentityRoot(root, "me") });
        await setup.real.createSession(child, { model: "gpt-test", owner: ALICE, parentSessionId: root });
        expect(await setup.real.getSessionIdentity(child)).toMatchObject({ mode: "user" });
        return { env, stateDir, root, child };
    }

    async function refusedNotDefault(faults, code) {
        const t = await asMeTree();
        const worker = await workerProcess(t.env, t.stateDir, cleanup, faults(t));
        const before = await eventCount(worker.real, t.child);
        const error = await caught(() => worker.manager.getOrCreate(t.child, { model: "gpt-test" }, { turnIndex: 0 }));
        expect(error, "the turn ran").not.toBe(null);
        if (code) expect(error.code, String(error.message)).toBe(code);
        expect(worker.opened).toEqual([]);
        expect(worker.calls.ensureClient).toBe(0);
        expect(worker.calls.copilotKey).toEqual([]);
        expect(worker.manager.sessions.has(t.child)).toBe(false);
        expect(await eventCount(worker.real, t.child)).toBe(before);
    }

    it("when its parent read fails", { timeout: TIMEOUT }, async () => {
        await refusedNotDefault(t => ({ throwing: new Set([t.root]) }), "IDENTITY_PARENT_UNAVAILABLE");
    });

    it("when its parent row is not there", { timeout: TIMEOUT }, async () => {
        await refusedNotDefault(t => ({ missing: new Set([t.root]) }), "PARENT_DELETED");
    });

    it("when its own stored identity is missing", { timeout: TIMEOUT }, async () => {
        await refusedNotDefault(t => ({ identityMissing: new Set([t.child]) }), "IDENTITY_LOOKUP_UNAVAILABLE");
    });

    it("when its own stored identity cannot be read", { timeout: TIMEOUT }, async () => {
        await refusedNotDefault(t => ({ identityThrowing: new Set([t.child]) }), null);
    });
});

describe("an As Me child never runs model inference on the worker's default Copilot token", () => {
    const cleanup = [];
    const stateDirs = [];
    afterAll(async () => {
        while (cleanup.length) await cleanup.pop()();
        for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
    });

    async function asMeTree() {
        const env = getEnv();
        const stateDir = mkdtempSync(join(tmpdir(), "ps-parent-lookup-token-"));
        stateDirs.push(stateDir);
        sealRegistry(true);
        const setup = await workerProcess(env, stateDir, cleanup);
        const root = randomUUID();
        const child = randomUUID();
        const model = `github-copilot:${GITHUB_MODEL}`;
        await setup.real.createSession(root, { model, owner: ALICE, identityMode: "user", ...rootBinding("me"),
            identityAdmission: admitIdentityRoot(root, "me") });
        await setup.real.createSession(child, { model, owner: ALICE, parentSessionId: root });
        return { env, stateDir, root, child, model };
    }

    async function run(t, faults) {
        const worker = await workerProcess(t.env, t.stateDir, cleanup, { githubModels: true, ...faults(t) });
        const before = await eventCount(worker.real, t.child);
        const error = await caught(() => worker.manager.getOrCreate(t.child, { model: t.model }, { turnIndex: 0 }));
        return { worker, error, before };
    }

    async function expectNoDefaultToken(t, faults, code) {
        const { worker, error, before } = await run(t, faults);
        expect(error, `the turn ran on ${JSON.stringify(worker.calls.tokens)}`).not.toBe(null);
        if (code) expect(error.code, String(error.message)).toBe(code);
        expect(error.message).not.toContain("connection terminated unexpectedly");
        expect(worker.calls.ensureClient, "no model provider client, so no provider call").toBe(0);
        expect(worker.calls.tokens).not.toContain(WORKER_DEFAULT_TOKEN);
        expect(worker.opened).toEqual([]);
        expect(await eventCount(worker.real, t.child)).toBe(before);
    }

    it("when its owner's Copilot key cannot be read", { timeout: TIMEOUT }, async () => {
        await expectNoDefaultToken(await asMeTree(), () => ({ keyFault: "throw" }), "IDENTITY_LOOKUP_UNAVAILABLE");
    });

    it("when its parent (owner lineage) read fails", { timeout: TIMEOUT }, async () => {
        await expectNoDefaultToken(await asMeTree(), t => ({ keyFault: "USER_KEY", throwing: new Set([t.root]) }), "IDENTITY_PARENT_UNAVAILABLE");
    });

    it("when its row carries no owner and its parent read fails", { timeout: TIMEOUT }, async () => {
        await expectNoDefaultToken(await asMeTree(), t => ({ keyFault: "USER_KEY", ownerless: new Set([t.child]), throwing: new Set([t.root]) }),
            "IDENTITY_PARENT_UNAVAILABLE");
    });

    it("when neither its row nor its lineage has an owner", { timeout: TIMEOUT }, async () => {
        await expectNoDefaultToken(await asMeTree(), t => ({ keyFault: "USER_KEY", ownerless: new Set([t.child, t.root]) }), null);
    });

    it("when its owner has no stored Copilot key (R1-TOKEN L1)", { timeout: TIMEOUT }, async () => {
        const t = await asMeTree();
        const { worker, error } = await run(t, () => ({ keyFault: "NULL" }));
        expect(error, `the turn ran on ${JSON.stringify(worker.calls.tokens)}`).not.toBe(null);
        expect(error.code, String(error.message)).toBe("GHCP_KEY_MISSING");
        expect(error.status).toBe(400);
        expect(error.retryable).toBe(false);
        expect(worker.calls.copilotKey.length, "the owner's key was read").toBeGreaterThan(0);
        expect(worker.calls.ensureClient, "no model provider client, so no provider call").toBe(0);
        expect(worker.calls.tokens).not.toContain(WORKER_DEFAULT_TOKEN);
        expect(worker.opened).toEqual([]);
    });

    it("when its owner's stored key is empty, for an As Me root (R1-TOKEN L2, a real CMS write)", { timeout: TIMEOUT }, async () => {
        const t = await asMeTree();
        const worker = await workerProcess(t.env, t.stateDir, cleanup, { githubModels: true });
        await worker.real.setUserGitHubCopilotKey(ALICE, "");
        expect(await worker.real.getUserGitHubCopilotKey(ALICE)).toBe(null);
        const before = await eventCount(worker.real, t.root);
        const error = await caught(() => worker.manager.getOrCreate(t.root, { model: t.model }, { turnIndex: 0 }));
        expect(error, `the turn ran on ${JSON.stringify(worker.calls.tokens)}`).not.toBe(null);
        expect(error.code, String(error.message)).toBe("GHCP_KEY_MISSING");
        expect(error.status).toBe(400);
        expect(error.retryable).toBe(false);
        expect(worker.calls.ensureClient, "no model provider client, so no provider call").toBe(0);
        expect(worker.calls.tokens).not.toContain(WORKER_DEFAULT_TOKEN);
        expect(worker.opened).toEqual([]);
        expect(await eventCount(worker.real, t.root)).toBe(before);
    });

    it("control: a default root with no stored key still runs on the worker's token (R1-TOKEN L3)", { timeout: TIMEOUT }, async () => {
        const env = getEnv();
        const stateDir = mkdtempSync(join(tmpdir(), "ps-parent-lookup-token-default-"));
        stateDirs.push(stateDir);
        sealRegistry(true);
        const setup = await workerProcess(env, stateDir, cleanup);
        const root = randomUUID();
        await setup.real.createSession(root, { model: `github-copilot:${GITHUB_MODEL}`, owner: ALICE, ...rootBinding() });
        const worker = await workerProcess(env, stateDir, cleanup, { githubModels: true, keyFault: "NULL" });
        const error = await caught(() => worker.manager.getOrCreate(root, { model: `github-copilot:${GITHUB_MODEL}` }, { turnIndex: 0 }));
        expect(error, String(error?.message)).toBe(null);
        expect(worker.calls.tokens).toEqual([WORKER_DEFAULT_TOKEN]);
    });

    it("control: with its owner's key it runs on that key, never the default", { timeout: TIMEOUT }, async () => {
        const t = await asMeTree();
        const { worker, error } = await run(t, () => ({ keyFault: "USER_KEY" }));
        expect(error, String(error?.message)).toBe(null);
        expect(worker.calls.tokens).toEqual(["USER_KEY"]);
    });
});

/** A turn that neither runs nor refuses within `ms` is reported as hung (fails the test instead of waiting forever). */
function within(ms, call) {
    return Promise.race([call(), new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("the turn hung"), { code: "HUNG" })), ms))]);
}

for (const runAsMe of [false, true]) {
    describe(`a SYSTEM child is held to the same parent rule (owner-bound ${runAsMe ? "on" : "off"}; Tester return of 290f445fd)`, () => {
        const cleanup = [];
        const stateDirs = [];
        afterAll(async () => {
            while (cleanup.length) await cleanup.pop()();
            for (const dir of stateDirs) rmSync(dir, { recursive: true, force: true });
        });

        async function systemTree() {
            const env = getEnv();
            const stateDir = mkdtempSync(join(tmpdir(), "ps-parent-lookup-system-"));
            stateDirs.push(stateDir);
            sealRegistry(runAsMe);
            const setup = await workerProcess(env, stateDir, cleanup);
            const systemRoot = randomUUID();
            const systemChild = randomUUID();
            const ownedRoot = randomUUID();
            const ownedChild = randomUUID();
            await setup.real.createSession(systemRoot, { model: "gpt-test", isSystem: true, ...rootBinding() });
            await setup.real.createSession(systemChild, { model: "gpt-test", isSystem: true, parentSessionId: systemRoot });
            await setup.real.createSession(ownedRoot, { model: "gpt-test", owner: ALICE, ...rootBinding() });
            await setup.real.createSession(ownedChild, { model: "gpt-test", owner: ALICE, parentSessionId: ownedRoot });
            expect((await setup.real.getSession(systemChild))?.isSystem).toBe(true);
            return { env, stateDir, systemRoot, systemChild, ownedRoot, ownedChild };
        }

        async function refused(t, sessionId, faults, code, parent) {
            const worker = await workerProcess(t.env, t.stateDir, cleanup, faults);
            const before = await eventCount(worker.real, sessionId);
            const error = await caught(() => within(10_000, () => worker.manager.getOrCreate(sessionId, { model: "gpt-test" }, { turnIndex: 0 })));
            expect(error?.code, String(error?.message ?? "the turn ran")).toBe(code);
            expect(error.message).not.toContain("connection terminated unexpectedly");
            expect(worker.calls.getSession).toContain(parent);
            expect(worker.calls.ensureClient, "no model provider client: zero provider and tool calls").toBe(0);
            expect(worker.opened).toEqual([]);
            expect(worker.calls.copilotKey).toEqual([]);
            expect(worker.manager.sessions.has(sessionId)).toBe(false);
            expect(await eventCount(worker.real, sessionId), "nothing sent or recorded").toBe(before);
            return error;
        }

        it("a system child whose parent row is not there is refused (PARENT_DELETED)", { timeout: TIMEOUT }, async () => {
            const t = await systemTree();
            await refused(t, t.systemChild, { missing: new Set([t.systemRoot]) }, "PARENT_DELETED", t.systemRoot);
        });

        it("a system child whose parent cannot be read is refused (IDENTITY_PARENT_UNAVAILABLE)", { timeout: TIMEOUT }, async () => {
            const t = await systemTree();
            const error = await refused(t, t.systemChild, { throwing: new Set([t.systemRoot]) }, "IDENTITY_PARENT_UNAVAILABLE", t.systemRoot);
            expect(error.retryable).toBe(true);
        });

        it("a system child whose parent read does not answer in time is refused (IDENTITY_PARENT_UNAVAILABLE, retryable)", { timeout: TIMEOUT }, async () => {
            const t = await systemTree();
            const error = await refused(t, t.systemChild, { hanging: new Set([t.systemRoot]), parentReadTimeoutMs: 300 },
                "IDENTITY_PARENT_UNAVAILABLE", t.systemRoot);
            expect(error.retryable).toBe(true);
        });

        it("a non-system child whose parent read does not answer in time is refused the same way", { timeout: TIMEOUT }, async () => {
            const t = await systemTree();
            const error = await refused(t, t.ownedChild, { hanging: new Set([t.ownedRoot]), parentReadTimeoutMs: 300 },
                "IDENTITY_PARENT_UNAVAILABLE", t.ownedRoot);
            expect(error.retryable).toBe(true);
        });

        it("control: a system session with no parent id is still a root and runs", { timeout: TIMEOUT }, async () => {
            const t = await systemTree();
            const worker = await workerProcess(t.env, t.stateDir, cleanup, { throwing: new Set([randomUUID()]) });
            await worker.manager.getOrCreate(t.systemRoot, { model: "gpt-test" }, { turnIndex: 0 });
            expect(worker.opened).toEqual([["create", t.systemRoot]]);
        });
    });
}
