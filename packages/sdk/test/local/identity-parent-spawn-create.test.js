/**
 * A child is never created under a parent whose row cannot be read or is not there (Andrew, 2026-12-18: a session with
 * a parent id is never a root, and there is never a default). On the real PgSessionCatalog:
 *
 * - SDK create: PilotSwarmClient.createSession({ parentSessionId }) whose parent identity read throws is refused
 *   (IDENTITY_PARENT_UNAVAILABLE) and creates no row; a parent that is not there is refused (PARENT_DELETED).
 * - Sub-agent spawn: the real spawnChildSession activity whose lineage read of the parent throws is refused
 *   (IDENTITY_PARENT_UNAVAILABLE) and creates no child; it is never created ownerless.
 * - The catalog's error text is not in the refusal.
 *
 * Run: npx vitest run test/local/identity-parent-spawn-create.test.js
 */
import { describe, it, expect, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PilotSwarmClient } from "../helpers/local-workers.js";
import { registerScriptedProvider } from "../helpers/scripted-workers.js";
import { PgSessionCatalog } from "../../src/cms.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { registerActivities } from "../../src/session-proxy.ts";
import {
    ambientProvider, declareNoInteractionPolicy, registerIdentity, resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../src/identity-registry.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const TIMEOUT = 120_000;
const ALICE = Object.freeze({ provider: "test", subject: "alice-parent-spawn" });
const RAW = "raw catalog text b7e";

function sealRegistry() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    declareNoInteractionPolicy();
    sealIdentityRegistry();
}
afterAll(() => resetIdentityRegistryForTests());

async function caught(call) {
    try { await call(); return null; } catch (error) { return error; }
}

async function childrenOf(catalog, env, parentId) {
    const { rows } = await catalog.pool.query(`SELECT session_id FROM "${env.cmsSchema}".sessions WHERE parent_session_id = $1`, [parentId]);
    return rows.map(row => row.session_id);
}

describe("no child under an unreadable or missing parent", () => {
    const cleanup = [];
    afterAll(async () => { while (cleanup.length) await cleanup.pop()(); });

    async function setup() {
        const env = getEnv();
        sealRegistry();
        const catalog = await PgSessionCatalog.create(env.store, env.cmsSchema);
        await catalog.initialize();
        cleanup.push(() => catalog.close());
        const parent = randomUUID();
        await catalog.createSession(parent, { model: "gpt-test", owner: ALICE, ...rootBinding() });
        return { env, catalog, parent };
    }

    async function sdkClient(env) {
        const modelProvidersPath = await registerScriptedProvider(env, "http://127.0.0.1:9/v1");
        const client = new PilotSwarmClient({ store: env.store, duroxideSchema: env.duroxideSchema, cmsSchema: env.cmsSchema,
            factsSchema: env.factsSchema, modelProvidersPath });
        await client.start();
        cleanup.push(() => client.stop());
        return client;
    }

    it("SDK create: a parent identity read that throws refuses the create; nothing is written", { timeout: TIMEOUT }, async () => {
        const { env, catalog, parent } = await setup();
        const client = await sdkClient(env);
        const read = client._catalog.getSessionIdentity.bind(client._catalog);
        client._catalog.getSessionIdentity = async id => {
            if (id === parent) throw new Error(`${RAW}: connection terminated unexpectedly`);
            return read(id);
        };
        // As spawn_agent creates a child: the parent is the caller, so the interaction check reads nothing (client.ts:278).
        const error = await caught(() => client.createSession({ sessionId: randomUUID(), parentSessionId: parent, nestingLevel: 1, owner: ALICE,
            identityAccess: { sessionId: parent } }));
        expect(error?.code, String(error?.message ?? "the child was created")).toBe("IDENTITY_PARENT_UNAVAILABLE");
        expect(error.message).not.toContain(RAW);
        expect(await childrenOf(catalog, env, parent)).toEqual([]);
    });

    it("SDK create (new): a SYSTEM child whose parent identity read throws is refused; nothing is written", { timeout: TIMEOUT }, async () => {
        const { env, catalog, parent } = await setup();
        const client = await sdkClient(env);
        const read = client._catalog.getSessionIdentity.bind(client._catalog);
        client._catalog.getSessionIdentity = async id => {
            if (id === parent) throw new Error(`${RAW}: connection terminated unexpectedly`);
            return read(id);
        };
        const error = await caught(() => client.createSession({ sessionId: randomUUID(), parentSessionId: parent, nestingLevel: 1, isSystem: true,
            identityAccess: { sessionId: parent } }));
        expect(error?.code, String(error?.message ?? "the child was created")).toBe("IDENTITY_PARENT_UNAVAILABLE");
        expect(await childrenOf(catalog, env, parent)).toEqual([]);
    });

    it("SDK create (new): a SYSTEM child under a parent that is not there is refused (PARENT_DELETED); nothing is written", { timeout: TIMEOUT }, async () => {
        const { env, catalog } = await setup();
        const client = await sdkClient(env);
        const missing = randomUUID();
        const error = await caught(() => client.createSession({ sessionId: randomUUID(), parentSessionId: missing, nestingLevel: 1, isSystem: true,
            identityAccess: { sessionId: missing } }));
        expect(error?.code, String(error?.message ?? "the child was created")).toBe("PARENT_DELETED");
        expect(await childrenOf(catalog, env, missing)).toEqual([]);
    });

    it("SDK create: a parent that is not there refuses the create (PARENT_DELETED); nothing is written", { timeout: TIMEOUT }, async () => {
        const { env, catalog } = await setup();
        const client = await sdkClient(env);
        const missing = randomUUID();
        const error = await caught(() => client.createSession({ sessionId: randomUUID(), parentSessionId: missing, nestingLevel: 1, owner: ALICE,
            identityAccess: { sessionId: missing } }));
        expect(error?.code, String(error?.message ?? "the child was created")).toBe("PARENT_DELETED");
        expect(await childrenOf(catalog, env, missing)).toEqual([]);
    });

    async function spawnWith(env, catalog, parent, fault, input) {
        const stateDir = mkdtempSync(join(tmpdir(), "ps-parent-spawn-"));
        cleanup.push(async () => rmSync(stateDir, { recursive: true, force: true }));
        const realGetSession = catalog.getSession.bind(catalog);
        const wrapped = new Proxy(catalog, {
            get(target, prop) {
                if (prop === "getSession") {
                    return async (id, ...rest) => {
                        if (id === parent && fault === "throw") throw new Error(`${RAW}: relation does not exist`);
                        if (id === parent && fault === "missing") return null;
                        return realGetSession(id, ...rest);
                    };
                }
                const value = Reflect.get(target, prop, target);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const manager = new SessionManager(undefined, null, { frameworkBasePrompt: "base", nativeSubagents: "off" }, stateDir);
        manager.setSessionCatalog(wrapped);
        manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }) });
        const activities = new Map();
        registerActivities({ registerActivity: (name, fn) => activities.set(name, fn) }, manager, null, undefined, wrapped, undefined,
            env.store, env.cmsSchema, { duroxideSchema: env.duroxideSchema, factsSchema: env.factsSchema });
        const spawn = activities.get("spawnChildSession");
        const ctx = { traceInfo() {}, traceWarn() {}, instanceId: `session-${parent}` };
        return caught(() => spawn(ctx, { parentSessionId: parent, config: {}, task: "t", nestingLevel: 1, ...input }));
    }

    it("sub-agent spawn: a lineage read of the parent that throws refuses the spawn; no child exists", { timeout: TIMEOUT }, async () => {
        const { env, catalog, parent } = await setup();
        const error = await spawnWith(env, catalog, parent, "throw", {});
        expect(error?.code, String(error?.message ?? "the child was spawned")).toBe("IDENTITY_PARENT_UNAVAILABLE");
        expect(error.message).not.toContain(RAW);
        expect(await childrenOf(catalog, env, parent)).toEqual([]);
    });

    for (const [fault, code] of [["throw", "IDENTITY_PARENT_UNAVAILABLE"], ["missing", "PARENT_DELETED"]]) {
        for (const isSystem of [true, false]) {
            it(`spawn (new): a ${isSystem ? "system" : "non-system"} child under a parent that ${fault === "throw" ? "cannot be read" : "is not there"} is refused (${code}); no child`, { timeout: TIMEOUT }, async () => {
                const { env, catalog, parent } = await setup();
                const error = await spawnWith(env, catalog, parent, fault, { isSystem });
                expect(error?.code, String(error?.message ?? "the child was spawned")).toBe(code);
                expect(String(error.message)).not.toContain(RAW);
                expect(await childrenOf(catalog, env, parent)).toEqual([]);
            });
        }
    }
});
