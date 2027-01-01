import test from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { SqliteProvider } from "duroxide";
import { DURABLE_SESSION_LATEST_VERSION, initializeNewStore, PilotSwarmClient, PilotSwarmManagementClient } from "pilotswarm-sdk";
import { NodeSdkTransport } from "../src/node-sdk-transport.js";

test("NodeSdkTransport shares management storage pools with client and stops client before mgmt", async () => {
    const order = [];
    const sharedStorage = {
        provider: { kind: "fake-duroxide-provider" },
        catalog: { kind: "fake-catalog" },
        factStore: { kind: "fake-fact-store" },
    };

    const transport = new NodeSdkTransport({ store: "sqlite::memory:", mode: "remote" });
    transport.mgmt = {
        _catalog: { getSessionIdentity: async () => null },
        async start() {
            order.push("mgmt.start");
        },
        _sharedClientStorage() {
            order.push("mgmt._sharedClientStorage");
            return sharedStorage;
        },
        async stop() {
            order.push("mgmt.stop");
        },
    };

    // Intercept client creation via _createClient hook or stubbed start
    const fakeClientCalls = [];
    const fakeClient = {
        async start() {
            fakeClientCalls.push("client.start");
            order.push("client.start");
        },
        async _startOnShared(shared) {
            fakeClientCalls.push(["client._startOnShared", shared]);
            order.push("client._startOnShared");
        },
        _notifySessionEvent(sessionId, maxSeq) {
            fakeClientCalls.push(["_notifySessionEvent", sessionId, maxSeq]);
        },
        _setLiveEventWakeConnected(connected) {
            fakeClientCalls.push(["_setLiveEventWakeConnected", connected]);
        },
        async stop() {
            // Simulate async drain so stop order is strictly awaited
            await new Promise((resolve) => setTimeout(resolve, 20));
            order.push("client.stop");
        },
    };
    transport._createClientInstance = () => fakeClient;

    // Pre-start live wake state must carry into client once start() finishes
    transport.setLiveEventWakeConnected(true);
    await transport.start();

    assert.deepEqual(order.slice(0, 3), [
        "mgmt.start",
        "mgmt._sharedClientStorage",
        "client._startOnShared",
    ], "mgmt must start first and share storage with client via _startOnShared");
    assert.ok(!fakeClientCalls.includes("client.start"), "client.start() must not open duplicate pools");
    assert.deepEqual(fakeClientCalls[0], ["client._startOnShared", sharedStorage]);
    assert.deepEqual(fakeClientCalls[1], ["_setLiveEventWakeConnected", true]);

    transport.notifySessionEventWake("sess-123", 42);
    assert.deepEqual(fakeClientCalls[2], ["_notifySessionEvent", "sess-123", 42]);

    await transport.stop();
    const clientStopIdx = order.indexOf("client.stop");
    const mgmtStopIdx = order.indexOf("mgmt.stop");
    assert.ok(clientStopIdx !== -1 && mgmtStopIdx !== -1, "both client.stop and mgmt.stop must run");
    assert.ok(clientStopIdx < mgmtStopIdx, `client.stop (${clientStopIdx}) must finish before mgmt.stop (${mgmtStopIdx})`);
});

test("NodeSdkTransport.sendMessage rejects failed retired 1.0.80 session with 409 ORCHESTRATION_VERSION_RETIRED", async () => {
    for (const mode of ["local", "remote"]) {
        const transport = new NodeSdkTransport({ store: "sqlite::memory:", mode });
        transport.mgmt = {
            _catalog: { getSessionIdentity: async () => null },
            async getSession(sessionId) {
                return {
                    sessionId,
                    status: "failed",
                    orchestrationStatus: "Failed",
                    orchestrationVersion: "1.0.80",
                    error: "orchestration version 1.0.80 is retired",
                };
            },
        };
        await assert.rejects(
            () => transport.sendMessage("sess-retired-1", "hello"),
            (err) => {
                assert.equal(err?.code, "ORCHESTRATION_VERSION_RETIRED", `mode=${mode}: expected ORCHESTRATION_VERSION_RETIRED, got ${err?.code} (${err?.message})`);
                assert.equal(err?.status, 409, `mode=${mode}: expected status 409`);
                assert.ok(err?.details && typeof err.details === "object", `mode=${mode}: expected structured archive details`);
                return true;
            },
        );
    }
});

test("NodeSdkTransport.sendMessage preserves generic terminal error on failed current-version session", async () => {
    const transport = new NodeSdkTransport({ store: "sqlite::memory:", mode: "remote" });
    transport.mgmt = {
        _catalog: { getSessionIdentity: async () => null },
        async getSession(sessionId) {
            return {
                sessionId,
                status: "failed",
                orchestrationStatus: "Failed",
                orchestrationVersion: DURABLE_SESSION_LATEST_VERSION,
                error: "some runtime crash",
            };
        },
    };
    await assert.rejects(
        () => transport.sendMessage("sess-current-1", "hello"),
        (err) => {
            assert.notEqual(err?.code, "ORCHESTRATION_VERSION_RETIRED");
            assert.match(String(err?.message || ""), /failed|cannot accept new messages/i);
            return true;
        },
    );
});

test("NodeSdkTransport shares real pg.Pool instances across mgmt and client without premature pool close (M10)", async () => {
    const pgUrl = process.env.DATABASE_URL;
    if (pgUrl && /^postgres(ql)?:\/\//i.test(pgUrl)) {
        // Full live PostgreSQL verification when DATABASE_URL is provided. The runtime never creates a store, so this
        // test creates its own new store first (the store initializer) and points the transport at it.
        const tag = Math.random().toString(16).slice(2, 10);
        const schemas = { cms: `m10_${tag}_c`, facts: `m10_${tag}_f`, queue: `m10_${tag}_q` };
        const saved = {};
        for (const key of ["PILOTSWARM_CMS_SCHEMA", "PILOTSWARM_FACTS_SCHEMA", "PILOTSWARM_DUROXIDE_SCHEMA"]) saved[key] = process.env[key];
        await initializeNewStore({
            cms: { connectionString: pgUrl, schema: schemas.cms },
            facts: { connectionString: pgUrl, schema: schemas.facts },
            queue: { connectionString: pgUrl, schema: schemas.queue },
        });
        process.env.PILOTSWARM_CMS_SCHEMA = schemas.cms;
        process.env.PILOTSWARM_FACTS_SCHEMA = schemas.facts;
        process.env.PILOTSWARM_DUROXIDE_SCHEMA = schemas.queue;
        const transport = new NodeSdkTransport({ store: pgUrl, mode: "remote" });
        try {
            await transport.start();
            const shared = transport.mgmt._sharedClientStorage();
            assert.equal(transport.client._getCatalog(), shared.catalog, "client must reuse mgmt's exact PgSessionCatalogProvider");
            assert.ok(shared.catalog.pool instanceof pg.Pool, "catalog must hold a real pg.Pool");
            assert.equal(transport.client._getCatalog().pool, shared.catalog.pool, "client and mgmt must share the exact same pg.Pool");
            assert.equal(transport.client._factStore, shared.factStore, "client must reuse mgmt's exact PgFactStore");
            const catalogPool = shared.catalog.pool;
            const factsPool = shared.factStore?.pool ?? null;

            await transport.client.stop();
            assert.equal(catalogPool.ended, false, "client.stop() must leave borrowed catalog pg.Pool open");
            if (factsPool) assert.equal(factsPool.ended, false, "client.stop() must leave borrowed facts pg.Pool open");

            await transport.mgmt.stop();
            assert.equal(catalogPool.ended, true, "mgmt.stop() must close owned catalog pg.Pool");
            if (factsPool) assert.equal(factsPool.ended, true, "mgmt.stop() must close owned facts pg.Pool");
        } finally {
            await transport.stop().catch(() => {});
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key]; else process.env[key] = value;
            }
            const admin = new pg.Client({ connectionString: pgUrl });
            await admin.connect();
            try {
                for (const schema of Object.values(schemas)) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
            } finally {
                await admin.end();
            }
        }
        return;
    }

    // Offline verification with real pg.Pool + real SqliteProvider + real PilotSwarmClient._startOnShared
    const catalogPool = new pg.Pool({ connectionString: "postgresql://127.0.0.1:1/unused", max: 2 });
    const factsPool = new pg.Pool({ connectionString: "postgresql://127.0.0.1:1/unused", max: 2 });
    const provider = await SqliteProvider.inMemory();
    const sharedStorage = {
        provider,
        catalog: { pool: catalogPool, close: () => catalogPool.end() },
        factStore: { pool: factsPool, close: () => factsPool.end() },
    };

    const transport = new NodeSdkTransport({ store: "sqlite::memory:", mode: "remote" });
    transport.mgmt = Object.assign(new PilotSwarmManagementClient({ store: "sqlite::memory:" }), {
        async start() {},
        _sharedClientStorage() {
            return sharedStorage;
        },
        async stop() {
            await sharedStorage.catalog.close();
            await sharedStorage.factStore.close();
        },
    });
    transport._createClientInstance = (opts) => new PilotSwarmClient(opts);

    await transport.start();
    assert.equal(transport.client._getCatalog(), sharedStorage.catalog);
    assert.equal(transport.client._getCatalog().pool, catalogPool, "real PilotSwarmClient must borrow the exact pg.Pool");

    await transport.client.stop();
    assert.equal(catalogPool.ended, false, "real PilotSwarmClient.stop() must not end borrowed pg.Pool");
    assert.equal(factsPool.ended, false, "real PilotSwarmClient.stop() must not end borrowed facts pg.Pool");

    await transport.mgmt.stop();
    assert.equal(catalogPool.ended, true, "mgmt.stop() must close owned catalog pg.Pool");
    assert.equal(factsPool.ended, true, "mgmt.stop() must close owned facts pg.Pool");
});
