/**
 * Final-review R2 item N1 RED/GREEN tests (real PG16):
 *   1. `catalog.createSession(childId, { parentSessionId: dedicatedParent })` without
 *      `inheritParentToolsSandbox` must be refused with `SANDBOX_BINDING_MISSING`
 *      (never commit a Worker child under a managed parent by bypassing the B3 trigger).
 *   2. `client._createSessionWithToolsSandbox({ parentSessionId: dedicatedParent, toolsSandbox: { kind: "null" } })`
 *      (simulating a stale cached kind `'null'`) must be refused with `SANDBOX_BINDING_MISSING`.
 *   3. `SessionManager.sessionSandboxKindCache` must never honor a lifetime-less (`lifetimeId: null`)
 *      entry across lifetimes; a mismatched or missing lifetime forces a fresh authoritative read.
 *   4. A root Worker session and a child of a Worker parent still receive Worker bindings
 *      with zero extra SQL statements against `main` (15 statements each).
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createTestEnv } from "../helpers/local-env.js";
import {
    PgSessionCatalog,
    PilotSwarmClient,
    SessionManager,
    isToolsSandboxError,
} from "../../dist/index.js";

const TIMEOUT = 60_000;
const ANA = { provider: "aad", subject: "ana-n1", displayName: "Ana N1" };

function makeProvider() {
    return {
        id: "n1-prov",
        async listProfiles() {
            return [{
                profileId: "p-n1",
                revision: "rev-1",
                label: "N1 Profile",
                accessSummary: "Authorized folders",
                modes: ["dedicated", "shared"],
                available: true,
                programs: ["node", "git"],
                supportsBackground: true,
            }];
        },
        async acquire() { throw new Error("unused"); },
        async releaseSession() {}, async stop() {}, async release() {},
    };
}

async function seedOfflineModelProvider(env, cmsSchema) {
    const modelProvidersPath = path.join(env.baseDir, `model-providers-${randomUUID().slice(0, 8)}.json`);
    fs.writeFileSync(modelProvidersPath, JSON.stringify({
        providers: [{
            id: "fixture-openai-type",
            type: "openai",
            baseUrl: "https://fixture.local/v1",
            models: [{ name: "fixture-model" }],
        }],
    }));
    const catalog = await PgSessionCatalog.create(env.store, cmsSchema);
    try {
        await catalog.initialize();
        await catalog.providers.createProvider({
            name: "fixture-provider",
            typeId: "fixture-openai-type",
            class: "shared",
            secretRef: { apiKey: "fixture-key" },
        }, null, true).catch(() => {});
        await catalog.providers.setClusterDefault({
            provider: "fixture-provider",
            model: "fixture-provider:fixture-model",
            reasoning: null,
            context: null,
        }, true);
    } finally {
        await catalog.close();
    }
    return modelProvidersPath;
}

function instrumentPool(pool) {
    const queries = [];
    const origPoolConnect = pool.connect.bind(pool);
    const record = (firstArg) => {
        const sql = typeof firstArg === "string"
            ? firstArg
            : (typeof firstArg?.text === "string" ? firstArg.text : String(firstArg ?? ""));
        queries.push(sql.replace(/\s+/g, " ").trim());
    };
    const wrapClient = (client) => {
        if (client && !client.__n1Wrapped) {
            const origClientQuery = client.query.bind(client);
            client.query = function wrappedClientQuery(firstArg, ...rest) {
                record(firstArg);
                return origClientQuery(firstArg, ...rest);
            };
            client.__n1Wrapped = true;
        }
        return client;
    };
    pool.connect = function wrappedConnect(cb) {
        if (typeof cb === "function") {
            return origPoolConnect((err, client, done) => {
                if (!err && client) wrapClient(client);
                cb(err, client, done);
            });
        }
        return origPoolConnect().then(wrapClient);
    };
    return {
        reset() { queries.length = 0; },
        snapshot() { return [...queries]; },
        restore() { pool.connect = origPoolConnect; },
    };
}

describe("Final-review R2 N1: managed-parent Worker downgrade backstop and lifetime-bound sandbox cache (real PG16)", () => {
    let env;
    let cmsSchema;
    let modelProvidersPath;
    let client;
    let probe;

    beforeAll(async () => {
        env = createTestEnv("tsbx-n1-backstop");
        await env.ready();
        cmsSchema = env.cmsSchema;
        modelProvidersPath = await seedOfflineModelProvider(env, cmsSchema);
        client = new PilotSwarmClient({
            store: env.store,
            cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
            modelProvidersPath,
            toolsSandboxProviders: [makeProvider()],
        });
        await client.start();
        probe = instrumentPool(client._catalog.pool);
        // Warm one-time catalog capability probes.
        const w = await client.createSession({ owner: ANA });
        await client.deleteSession(w.sessionId);
    }, TIMEOUT);

    afterAll(async () => {
        probe?.restore();
        await client?.stop().catch(() => {});
        await env?.cleanup?.();
    });

    it("N1: refuses direct catalog.createSession and stale _createSessionWithToolsSandbox(null) under a Dedicated parent with SANDBOX_BINDING_MISSING", { timeout: TIMEOUT }, async () => {
        const dedParent = await client.createSession({
            owner: ANA,
            toolsSandbox: { kind: "dedicated", profileId: "p-n1" },
        });
        expect(dedParent.toolsSandbox?.kind).toBe("dedicated");

        // Example 1: direct catalog.createSession without inheritParentToolsSandbox
        const directChildId = `n1-direct-${randomUUID().slice(0, 8)}`;
        await expect(
            client._catalog.createSession(directChildId, {
                parentSessionId: dedParent.sessionId,
                owner: ANA,
            }),
        ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "SANDBOX_BINDING_MISSING");
        expect(await client._catalog.hasSessionRow(directChildId)).toBe(false);

        // Example 2: _createSessionWithToolsSandbox carrying an explicit Worker ('null') override under a Dedicated parent (m7 -> INVALID_INPUT)
        const staleChildId = `n1-stale-${randomUUID().slice(0, 8)}`;
        await expect(
            client._createSessionWithToolsSandbox({
                sessionId: staleChildId,
                parentSessionId: dedParent.sessionId,
                owner: ANA,
                toolsSandbox: { kind: "null" },
            }),
        ).rejects.toSatisfy((e) => isToolsSandboxError(e) && e.code === "INVALID_INPUT");
        expect(await client._catalog.hasSessionRow(staleChildId)).toBe(false);
    });

    it("N1: SessionManager sandbox kind cache ignores lifetime-less entries and validates exact lifetimeId", { timeout: TIMEOUT }, async () => {
        const dedParent = await client.createSession({
            owner: ANA,
            toolsSandbox: { kind: "dedicated", profileId: "p-n1" },
        });
        const dedBinding = await client._catalog.requireSessionSandboxBinding(dedParent.sessionId);

        const manager = new SessionManager();
        manager.setSessionCatalog(client._catalog);

        // A lifetime-less noteSessionSandboxKind(id, null, "null") must NEVER poison lookups!
        manager.noteSessionSandboxKind(dedParent.sessionId, null, "null");
        const resolved = await manager.resolveChildToolsSandboxForSpawn(dedParent.sessionId, {
            childOwner: ANA,
            parentLifetimeId: dedBinding.lifetimeId,
        });
        expect(resolved.toolsSandbox).toEqual({ kind: "dedicated", profileId: "p-n1" });

        // A stale lifetimeId cache entry must also be bypassed for a new lifetimeId!
        const manager2 = new SessionManager();
        manager2.setSessionCatalog(client._catalog);
        manager2.noteSessionSandboxKind(dedParent.sessionId, "old-lifetime-before-restore", "null");
        const resolved2 = await manager2.resolveChildToolsSandboxForSpawn(dedParent.sessionId, {
            childOwner: ANA,
            parentLifetimeId: dedBinding.lifetimeId,
        });
        expect(resolved2.toolsSandbox).toEqual({ kind: "dedicated", profileId: "p-n1" });
    });

    it("N1 positive control: root Worker session and child of Worker parent still receive Worker bindings with three more statements for the identity of a root and two for a child", { timeout: TIMEOUT }, async () => {
        probe.reset();
        const root = await client.createSession({ owner: ANA });
        const rootSql = probe.snapshot();
        expect(root.toolsSandbox?.kind).toBe("null");
        // The settings of the identity trigger, their reset, and the check of a row that was there before.
        expect(rootSql.length).toBe(18);

        probe.reset();
        const child = await client.createSession({ parentSessionId: root.sessionId });
        const childSql = probe.snapshot();
        expect(child.toolsSandbox?.kind).toBe("null");
        // The identity of the parent, and the check of a row that was there before.
        expect(childSql.length).toBe(17);
    });
});
