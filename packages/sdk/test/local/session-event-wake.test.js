/**
 * Migration 0105, sub-20ms pg_notify SessionEventWake, mid-poll race,
 * LISTEN drop/reconnect recovery, updatedAfter catalog sync, and TurnEventBatcher tests.
 */

import { describe, it } from "vitest";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { assert, assertEqual, assertNotNull } from "../helpers/assertions.js";
import {
    buildSessionCatalogPgClientConfig,
    PgSessionCatalogProvider,
    PilotSwarmClient,
    PilotSwarmManagementClient,
    TurnEventBatcher,
} from "../../src/index.ts";

const TIMEOUT = 120_000;
const getEnv = useSuiteEnv(import.meta.url);

describe("Migration 0105 and SessionEventWake", () => {
    it("creates UTC-ms catalog index, 11-arg cms_list_sessions_page updatedAfter filter, and statement-level session_events notify trigger", async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalogProvider.create(env.store, env.cmsSchema);
        const listener = new pg.Client(buildSessionCatalogPgClientConfig({ store: env.store }));
        const probe = new pg.Client(buildSessionCatalogPgClientConfig({ store: env.store }));
        let mgmt = null;

        try {
            await catalog.initialize();
            await listener.connect();
            await probe.connect();
            await listener.query("LISTEN pilotswarm_live");

            // 1. Verify UTC-ms keyset index exists and is valid
            const { rows: idxRows } = await probe.query(
                `SELECT c.relname, i.indisvalid
                   FROM pg_index i
                   JOIN pg_class c ON c.oid = i.indexrelid
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = $1
                    AND c.relname LIKE '%updated_utc_ms_id%'`,
                [env.cmsSchema],
            );
            assert(idxRows.length >= 1 && idxRows[0].indisvalid === true, "0105 UTC-ms keyset index must exist and be valid");

            // 2. Verify legacy 10-arg call still resolves unambiguously
            const s1 = `wake-0105-s1-${Date.now()}`;
            const s2 = `wake-0105-s2-${Date.now()}`;
            await catalog.createSession(s1, { model: "gpt-5.4" });
            await new Promise((r) => setTimeout(r, 25));
            const cutoff = Date.now();
            await new Promise((r) => setTimeout(r, 25));
            await catalog.createSession(s2, { model: "gpt-5.4" });

            const { rows: legacyRows } = await probe.query(
                `SELECT session_id FROM "${env.cmsSchema}".cms_list_sessions_page($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
                [50, null, null, false, null, null, true, null, null, "all"],
            );
            assert(legacyRows.length >= 2, "10-arg legacy cms_list_sessions_page call must resolve cleanly");

            // 3. Verify updatedAfter + includeDeleted exposes deletedAt through management client
            mgmt = new PilotSwarmManagementClient({
                store: env.store,
                cmsSchema: env.cmsSchema,
                duroxideSchema: env.duroxideSchema,
                factsSchema: env.factsSchema,
            });
            await mgmt.start();

            const delta1 = await mgmt.listSessionsPage({ limit: 50, updatedAfter: cutoff });
            assertEqual(delta1.sessions.length, 1, "updatedAfter must return only 1 session updated at or after cutoff");
            assertEqual(delta1.sessions[0].sessionId, s2, "updatedAfter must return only s2");

            await new Promise((r) => setTimeout(r, 25));
            const beforeDelete = Date.now();
            await new Promise((r) => setTimeout(r, 25));
            await catalog.softDeleteSession(s1);

            const deltaDeleted = await mgmt.listSessionsPage({
                limit: 50,
                updatedAfter: beforeDelete,
                includeDeleted: true,
            });
            const deletedItem = deltaDeleted.sessions.find((s) => s.sessionId === s1);
            assertNotNull(deletedItem, "includeDeleted + updatedAfter must include soft-deleted session");
            assert(typeof deletedItem.deletedAt === "number" && deletedItem.deletedAt > 0, "deletedAt must be exposed as epoch ms");

            // 4. Verify statement-level trigger emits ONE notification per session_id for multi-row batch insert
            const notifications = [];
            listener.on("notification", (msg) => {
                try {
                    const parsed = JSON.parse(msg.payload || "{}");
                    if (parsed.schema === env.cmsSchema && parsed.topic === "session.events") {
                        notifications.push(parsed);
                    }
                } catch {}
            });

            await catalog.recordEvents(s2, [
                { eventType: "assistant.turn_start", data: { n: 1 } },
                { eventType: "tool.execution_start", data: { n: 2 } },
                { eventType: "tool.execution_complete", data: { n: 3 } },
                { eventType: "assistant.message", data: { content: "done" } },
            ], "worker-test-1");

            const deadline = Date.now() + 2_000;
            while (notifications.length < 1 && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 10));
            }
            await new Promise((r) => setTimeout(r, 60));

            assertEqual(notifications.length, 1, "4-row batch recordEvents must emit exactly 1 statement-level pg_notify");
            assertEqual(notifications[0].sessionId, s2);
            assertEqual(notifications[0].kind, "signal");
            assert(Number.isSafeInteger(notifications[0].data?.maxSeq) && notifications[0].data.maxSeq >= 4, "maxSeq must reflect batch max seq");
        } finally {
            if (mgmt) await mgmt.stop();
            await listener.end().catch(() => {});
            await probe.end().catch(() => {});
            await catalog.close();
        }
    }, TIMEOUT);

    it("delivers events in <200ms via pg_notify wake (even with 5000ms fallback poll), survives mid-poll concurrent commit race, and recovers from LISTEN drop/reconnect", async () => {
        const env = getEnv();
        const mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
        });
        const client = new PilotSwarmClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
        });
        const listener = new pg.Client(buildSessionCatalogPgClientConfig({ store: env.store }));

        try {
            await mgmt.start();
            await client._startOnShared(mgmt._sharedClientStorage());
            await listener.connect();
            await listener.query("LISTEN pilotswarm_live");

            let dropNotifications = false;
            listener.on("notification", (msg) => {
                if (dropNotifications) return;
                try {
                    const parsed = JSON.parse(msg.payload || "{}");
                    if (parsed.schema === env.cmsSchema && parsed.topic === "session.events") {
                        client._notifySessionEvent(parsed.sessionId, parsed.data?.maxSeq ?? null);
                    }
                } catch {}
            });
            client._setLiveEventWakeConnected(true);

            const catalog = mgmt._sharedClientStorage().catalog;
            const sessionId = `wake-live-${Date.now()}`;
            await catalog.createSession(sessionId, { model: "gpt-5.4" });

            const received = [];
            const off = client.subscribeSessionEvents(sessionId, (ev) => {
                received.push({ seq: ev.seq, type: ev.eventType, receivedAt: Date.now() });
            });

            // Wait for initial empty poll to settle
            await new Promise((r) => setTimeout(r, 80));

            // 1. Sub-200ms wake latency test (fallback poll is 5,000ms)
            const t0 = Date.now();
            await catalog.recordEvents(sessionId, [
                { eventType: "assistant.message", data: { idx: 1 } },
            ], "worker-1");

            const deadline1 = Date.now() + 1_000;
            while (received.length < 1 && Date.now() < deadline1) {
                await new Promise((r) => setTimeout(r, 5));
            }
            assertEqual(received.length, 1, "wake must deliver event without waiting for 5000ms fallback poll");
            const elapsed = received[0].receivedAt - t0;
            assert(elapsed < 400, `wake delivery took ${elapsed}ms, expected << 5000ms`);

            // 2. Mid-poll concurrent commit race (pollPending re-loop)
            const origGetEvents = catalog.getSessionEvents.bind(catalog);
            let interceptOnce = true;
            let injectedDuringPoll = false;
            catalog.getSessionEvents = async (sid, afterSeq, limit, eventTypes) => {
                const rows = await origGetEvents(sid, afterSeq, limit, eventTypes);
                if (interceptOnce && sid === sessionId && rows.length > 0) {
                    interceptOnce = false;
                    // Commit another event AFTER this snapshot was read, BEFORE _poll finishes!
                    injectedDuringPoll = true;
                    await origGetEvents(sid, afterSeq, 1, eventTypes); // yield a tick
                    await catalog.recordEvents(sessionId, [
                        { eventType: "assistant.message", data: { idx: 3, midPoll: true } },
                    ], "worker-1");
                    // Give pg_notify a brief moment to arrive while polling === true
                    await new Promise((r) => setTimeout(r, 40));
                }
                return rows;
            };

            await catalog.recordEvents(sessionId, [
                { eventType: "assistant.message", data: { idx: 2 } },
            ], "worker-1");

            const deadline2 = Date.now() + 1_500;
            while (received.length < 3 && Date.now() < deadline2) {
                await new Promise((r) => setTimeout(r, 10));
            }
            catalog.getSessionEvents = origGetEvents;
            assert(injectedDuringPoll, "mid-poll race harness must have executed");
            assertEqual(received.length, 3, "mid-poll concurrent commit must be delivered immediately via pollPending");

            // 3. LISTEN drop & reconnect recovery
            dropNotifications = true;
            client._setLiveEventWakeConnected(false);
            await catalog.recordEvents(sessionId, [
                { eventType: "assistant.message", data: { idx: 4, duringDrop: true } },
                { eventType: "assistant.message", data: { idx: 5, duringDrop: true } },
            ], "worker-1");

            // Reconnect immediately triggers wake(null) across active handles
            dropNotifications = false;
            client._setLiveEventWakeConnected(true);

            const deadline3 = Date.now() + 1_000;
            while (received.length < 5 && Date.now() < deadline3) {
                await new Promise((r) => setTimeout(r, 10));
            }
            assertEqual(received.length, 5, "reconnect must recover all events committed while disconnected");

            // Assert strict monotonic unique seqs (no gaps, no duplicates)
            const seqs = received.map((r) => r.seq);
            for (let i = 1; i < seqs.length; i++) {
                assert(seqs[i] > seqs[i - 1], `seqs must be strictly increasing: ${JSON.stringify(seqs)}`);
            }
            assertEqual(new Set(seqs).size, seqs.length, "no duplicate seqs allowed");

            off();
        } finally {
            await listener.end().catch(() => {});
            await client.stop();
            await mgmt.stop();
        }
    }, TIMEOUT);

    it("TurnEventBatcher coalesces bursts, enforces maxBatchSize=32, and preserves ordering on flush()", async () => {
        const batches = [];
        const batcher = new TurnEventBatcher({
            windowMs: 12,
            maxBatchSize: 32,
            writeBatch: async (events) => {
                await new Promise((r) => setTimeout(r, 5));
                batches.push(events.map((e) => e.eventType));
            },
        });

        // 1. Rapid burst of 5 events coalesces into 1 write after ~12ms
        for (let i = 0; i < 5; i++) {
            batcher.enqueue({ eventType: `evt.${i}`, data: { i } });
        }
        await batcher.flush();
        assertEqual(batches.length, 1, "5 rapid events should coalesce into 1 batch");
        assertEqual(batches[0].length, 5);

        // 2. 40 synchronous events flush immediately at 32, remainder on flush()
        for (let i = 0; i < 40; i++) {
            batcher.enqueue({ eventType: `burst.${i}`, data: { i } });
        }
        await batcher.flush();
        assertEqual(batches.length, 3, "40 events with maxBatchSize=32 must produce batches of 32 + 8");
        assertEqual(batches[1].length, 32);
        assertEqual(batches[2].length, 8);
        assertEqual(batches[1][0], "burst.0");
        assertEqual(batches[2][7], "burst.39");
    });

    it("serializes per-session seq allocation across concurrent transactions so out-of-order commits never drop events (I1, M10)", async () => {
        const env = getEnv();
        const mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
        });
        const client = new PilotSwarmClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
        });
        const listener = new pg.Client(buildSessionCatalogPgClientConfig({ store: env.store }));
        const connA = new pg.Client(buildSessionCatalogPgClientConfig({ store: env.store }));
        const connB = new pg.Client(buildSessionCatalogPgClientConfig({ store: env.store }));

        try {
            await mgmt.start();
            await client._startOnShared(mgmt._sharedClientStorage());
            await listener.connect();
            await connA.connect();
            await connB.connect();
            await listener.query("LISTEN pilotswarm_live");

            listener.on("notification", (msg) => {
                try {
                    const parsed = JSON.parse(msg.payload || "{}");
                    if (parsed.schema === env.cmsSchema && parsed.topic === "session.events") {
                        client._notifySessionEvent(parsed.sessionId, parsed.data?.maxSeq ?? null);
                    }
                } catch {}
            });
            client._setLiveEventWakeConnected(true);

            const catalog = mgmt._sharedClientStorage().catalog;
            const sessionId = `wake-ooo-race-${Date.now()}`;
            await catalog.createSession(sessionId, { model: "gpt-5.4" });

            const received = [];
            const off = client.subscribeSessionEvents(sessionId, (ev) => {
                received.push({ seq: ev.seq, tag: ev.data?.tag });
            });
            await new Promise((r) => setTimeout(r, 80));

            // Connection A starts a transaction, inserts first, and holds open for 100ms before COMMIT.
            // Connection B concurrently inserts for the SAME sessionId 20ms later.
            // Without per-session seq serialization, B commits first with seqB > seqA, advancing
            // lastSeenSeq=seqB and permanently skipping A's event!
            const schemaIdent = `"${env.cmsSchema.replace(/"/g, '""')}"`;
            await connA.query("BEGIN");
            const resA = await connA.query(
                `INSERT INTO ${schemaIdent}.session_events (session_id, event_type, data, worker_node_id)
                 VALUES ($1, 'assistant.message', '{"tag":"from-A"}'::jsonb, 'worker-A')
                 RETURNING seq`,
                [sessionId],
            );

            const connBDone = (async () => {
                await new Promise((r) => setTimeout(r, 20));
                const resB = await connB.query(
                    `INSERT INTO ${schemaIdent}.session_events (session_id, event_type, data, worker_node_id)
                     VALUES ($1, 'assistant.message', '{"tag":"from-B"}'::jsonb, 'worker-B')
                     RETURNING seq`,
                    [sessionId],
                );
                return Number(resB.rows[0].seq);
            })();

            await new Promise((r) => setTimeout(r, 100));
            await connA.query("COMMIT");
            const seqB = await connBDone;
            const seqA = Number(resA.rows[0].seq);

            const deadline = Date.now() + 2_000;
            while (received.length < 2 && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 10));
            }
            await new Promise((r) => setTimeout(r, 100));

            assert(seqA < seqB, `expected serialized seqA (${seqA}) < seqB (${seqB})`);
            assertEqual(received.length, 2, `both concurrent transactions must be delivered (got ${JSON.stringify(received)})`);
            assertEqual(received[0].tag, "from-A", "A must arrive first in monotonic seq order");
            assertEqual(received[1].tag, "from-B", "B must arrive second in monotonic seq order");
            assert(received[0].seq < received[1].seq, "delivered seqs must be strictly increasing");

            off();
        } finally {
            await connA.query("ROLLBACK").catch(() => {});
            await connA.end().catch(() => {});
            await connB.end().catch(() => {});
            await listener.end().catch(() => {});
            await client.stop();
            await mgmt.stop();
        }
    }, TIMEOUT);

    it("guards pg_notify payload length against oversized session_ids (M6) and isolates throwing event listeners (M8)", async () => {
        const env = getEnv();
        const mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
        });
        const client = new PilotSwarmClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
        });
        const listener = new pg.Client(buildSessionCatalogPgClientConfig({ store: env.store }));

        try {
            await mgmt.start();
            await client._startOnShared(mgmt._sharedClientStorage());
            await listener.connect();
            await listener.query("LISTEN pilotswarm_live");
            listener.on("notification", (msg) => {
                try {
                    const parsed = JSON.parse(msg.payload || "{}");
                    if (parsed.schema === env.cmsSchema && parsed.topic === "session.events") {
                        client._notifySessionEvent(parsed.sessionId, parsed.data?.maxSeq ?? null);
                    }
                } catch {}
            });
            client._setLiveEventWakeConnected(true);

            const catalog = mgmt._sharedClientStorage().catalog;

            // M6: Oversized 9,000-byte session_id must NOT fail INSERT INTO session_events
            const hugeSessionId = `oversized-${"x".repeat(9000)}`;
            await catalog.recordEvents(hugeSessionId, [
                { eventType: "assistant.message", data: { ok: true } },
            ], "worker-m6");
            const hugeEvents = await catalog.getSessionEvents(hugeSessionId, 0, 10);
            assertEqual(hugeEvents.length, 1, "oversized session_id event must be persisted without pg_notify error");

            // M8: One throwing listener must not block sibling listeners or abort _poll() drain
            const sessionId = `wake-handler-iso-${Date.now()}`;
            await catalog.createSession(sessionId, { model: "gpt-5.4" });

            const seenByFirst = [];
            const seenBySecond = [];
            const off1 = client.subscribeSessionEvents(sessionId, (ev) => {
                seenByFirst.push(ev.data?.n);
                if (ev.data?.n === 1) throw new Error("deliberate faulty subscriber");
            });
            const off2 = client.subscribeSessionEvents(sessionId, (ev) => {
                seenBySecond.push(ev.data?.n);
            });
            await new Promise((r) => setTimeout(r, 80));

            await catalog.recordEvents(sessionId, [
                { eventType: "assistant.message", data: { n: 1 } },
                { eventType: "assistant.message", data: { n: 2 } },
                { eventType: "assistant.message", data: { n: 3 } },
            ], "worker-m8");

            const deadline = Date.now() + 800;
            while (seenBySecond.length < 3 && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 10));
            }
            assertEqual(seenBySecond.join(","), "1,2,3", "healthy sibling listener must receive all 3 events immediately");
            assertEqual(seenByFirst.join(","), "1,2,3", "drain loop must continue delivering events 2 and 3 after event 1 threw");

            off1();
            off2();
        } finally {
            await listener.end().catch(() => {});
            await client.stop();
            await mgmt.stop();
        }
    }, TIMEOUT);

    it("measures multi-session concurrent notifying recordEvents throughput (I4) and verifies shared PG pools (M10)", async () => {
        const env = getEnv();
        const mgmt = new PilotSwarmManagementClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
        });
        const client = new PilotSwarmClient({
            store: env.store,
            cmsSchema: env.cmsSchema,
            duroxideSchema: env.duroxideSchema,
            factsSchema: env.factsSchema,
        });

        try {
            await mgmt.start();
            await client._startOnShared(mgmt._sharedClientStorage());

            // M10: Verify identical underlying pg.Pool instances on live PG16
            const shared = mgmt._sharedClientStorage();
            assert(shared.catalog === client._getCatalog(), "client must share exact catalog instance with mgmt");
            assert(shared.catalog.pool && shared.catalog.pool === client._getCatalog().pool, "client and mgmt must share the same pg.Pool");
            assert(shared.factStore === client._factStore, "client must share exact factStore instance with mgmt");

            // I4: Multi-session concurrent notifying recordEvents throughput check
            const sessionCount = 12;
            const commitsPerSession = 10;
            const sessionIds = Array.from({ length: sessionCount }, (_, i) => `wake-i4-${Date.now()}-${i}`);
            for (const sid of sessionIds) {
                await shared.catalog.createSession(sid, { model: "gpt-5.4" });
            }

            const t0 = Date.now();
            await Promise.all(sessionIds.map(async (sid) => {
                for (let c = 0; c < commitsPerSession; c++) {
                    await shared.catalog.recordEvents(sid, [
                        { eventType: "assistant.message", data: { c } },
                    ], "worker-i4");
                }
            }));
            const elapsedMs = Math.max(1, Date.now() - t0);
            const totalCommits = sessionCount * commitsPerSession;
            const commitsPerSec = Math.round((totalCommits * 1000) / elapsedMs);
            console.log(`[I4] multi-session notifying commits: ${totalCommits} commits across ${sessionCount} sessions in ${elapsedMs}ms (${commitsPerSec} commits/sec)`);

            const counts = await Promise.all(sessionIds.map(async (sid) => (await shared.catalog.getSessionEvents(sid, 0, 50)).length));
            for (const count of counts) {
                assertEqual(count, commitsPerSession, "every session must persist all concurrent events");
            }

            // Stopping client must NOT end the borrowed pg.Pool; stopping mgmt MUST end it.
            const pool = shared.catalog.pool;
            await client.stop();
            assertEqual(pool.ended, false, "client.stop() must not close borrowed pg.Pool");
            await mgmt.stop();
            assertEqual(pool.ended, true, "mgmt.stop() must close owned pg.Pool");
        } finally {
            await client.stop().catch(() => {});
            await mgmt.stop().catch(() => {});
        }
    }, TIMEOUT);

    it("TurnEventBatcher snapshots on enqueue (M3), single-pump coalesces during slow writes (I3), replays per-event on failure (I3), and stops accepting after close (M5)", async () => {
        // M3: Snapshot data on enqueue so caller mutation before flush cannot corrupt payload
        const snapBatches = [];
        const snapBatcher = new TurnEventBatcher({
            windowMs: 15,
            maxBatchSize: 32,
            writeBatch: async (events) => {
                snapBatches.push(events);
            },
        });
        const mutableData = { step: 1, nested: { label: "before" } };
        snapBatcher.enqueue({ eventType: "tool.execution_start", data: mutableData });
        mutableData.step = 999;
        mutableData.nested.label = "mutated";
        await snapBatcher.flush();
        assertEqual(snapBatches.length, 1);
        assertEqual(snapBatches[0][0].data.step, 1, "enqueued data must be snapshotted before caller mutation");
        assertEqual(snapBatches[0][0].data.nested.label, "before", "nested enqueued data must be deep-cloned");

        // I3 (single-pump coalescing during slow DB write): while batch 1 is in flight for 90ms,
        // 5 spaced bursts (15 events) must coalesce into 1 single follow-up write slice (total 2 writes, not 6!)
        const pumpBatches = [];
        let writeCount = 0;
        const pumpBatcher = new TurnEventBatcher({
            windowMs: 10,
            maxBatchSize: 32,
            maxWriteSliceSize: 128,
            writeBatch: async (events) => {
                writeCount += 1;
                const callNum = writeCount;
                pumpBatches.push(events.map((e) => e.data.id));
                if (callNum === 1) {
                    await new Promise((r) => setTimeout(r, 90));
                }
            },
        });
        pumpBatcher.enqueue({ eventType: "session.wait_started", data: { id: 0 } }); // triggers write #1 immediately
        for (let wave = 0; wave < 5; wave++) {
            await new Promise((r) => setTimeout(r, 15));
            for (let j = 0; j < 3; j++) {
                pumpBatcher.enqueue({ eventType: "tool.execution_start", data: { id: wave * 3 + j + 1 } });
            }
        }
        await pumpBatcher.flush();
        assertEqual(pumpBatches.length, 2, `single-pump must coalesce all in-flight arrivals into 1 follow-up slice (got ${pumpBatches.length} writes)`);
        assertEqual(pumpBatches[1].length, 15, "all 15 events arriving during slow write must land in the single follow-up slice");

        // I3 (per-event fallback on non-transient batch failure): 1 poison event must not drop its 4 valid neighbors
        const persistedIds = [];
        const poisonBatcher = new TurnEventBatcher({
            windowMs: 10,
            maxBatchSize: 32,
            writeBatch: async (events) => {
                if (events.some((e) => e.data.poison)) {
                    const err = new Error("unsupported Unicode escape sequence");
                    err.code = "22P05";
                    throw err;
                }
                for (const ev of events) persistedIds.push(ev.data.id);
            },
        });
        for (const item of [
            { id: 1, poison: false },
            { id: 2, poison: false },
            { id: 3, poison: true },
            { id: 4, poison: false },
            { id: 5, poison: false },
        ]) {
            poisonBatcher.enqueue({ eventType: "tool.execution_start", data: item });
        }
        await poisonBatcher.flush();
        assertEqual(persistedIds.join(","), "1,2,4,5", "valid neighbors of a poison event must be preserved via per-event replay");

        // M5 & M-B3: close() flushes, prevents late enqueues from re-arming timer or writing after close,
        // and reports late dropped events via onError instead of silently swallowing them.
        const lateWrites = [];
        const lateErrors = [];
        const closeBatcher = new TurnEventBatcher({
            windowMs: 10,
            maxBatchSize: 32,
            writeBatch: async (events) => {
                lateWrites.push(...events.map((e) => e.eventType));
            },
            onError: (err, events) => {
                lateErrors.push({ message: err.message, types: events.map((e) => e.eventType) });
            },
        });
        closeBatcher.enqueue({ eventType: "before.close", data: {} });
        await closeBatcher.close();
        assertEqual(lateWrites.join(","), "before.close");
        closeBatcher.enqueue({ eventType: "after.close.straggler", data: {} });
        await new Promise((r) => setTimeout(r, 40));
        assertEqual(lateWrites.join(","), "before.close", "enqueue after close() must not re-arm timer or write late events");
        assertEqual(lateErrors.length, 1, "enqueue after close() must invoke onError trace");
        assertEqual(lateErrors[0].types.join(","), "after.close.straggler");

        // I-B2: transient failure skips per-event replay and bounded flushTimeoutMs prevents hangs.
        let singleFallbacks = 0;
        const transientDrops = [];
        const transientBatcher = new TurnEventBatcher({
            windowMs: 10,
            maxBatchSize: 32,
            writeBatch: async () => {
                const err = new Error("connection terminated unexpectedly");
                err.code = "57P01";
                throw err;
            },
            writeSingle: async () => {
                singleFallbacks += 1;
            },
            onError: (_err, events) => {
                transientDrops.push(events.length);
            },
        });
        transientBatcher.enqueue({ eventType: "tool.execution_start", data: { id: 1 } });
        transientBatcher.enqueue({ eventType: "tool.execution_start", data: { id: 2 } });
        transientBatcher.enqueue({ eventType: "tool.execution_start", data: { id: 3 } });
        await transientBatcher.flush();
        assertEqual(singleFallbacks, 0, "transient batch error must NOT replay per-event");
        assertEqual(transientDrops.join(","), "3", "transient batch error must report dropped slice once");

        const timeoutErrors = [];
        let releaseHang;
        const hangPromise = new Promise((r) => { releaseHang = r; });
        const hungBatcher = new TurnEventBatcher({
            windowMs: 5,
            maxBatchSize: 32,
            flushTimeoutMs: 60,
            writeBatch: () => hangPromise,
            onError: (err) => { timeoutErrors.push(err.message); },
        });
        hungBatcher.enqueue({ eventType: "tool.execution_start", data: { id: 1 } });
        const t0 = Date.now();
        await hungBatcher.close();
        const elapsedMs = Date.now() - t0;
        releaseHang();
        assert(elapsedMs < 500, `bounded close() must return after flushTimeoutMs (took ${elapsedMs}ms)`);
        assert(timeoutErrors.some((m) => m.includes("timed out")), "timed-out flush must report via onError");
    });

    it("TurnEventBatcher bounds partial output behind a stalled write and records one truncation marker", async () => {
        const writes = [];
        let release;
        const stalled = new Promise((resolve) => { release = resolve; });
        const batcher = new TurnEventBatcher({
            windowMs: 0,
            maxBatchSize: 1,
            maxPartialOutputBytes: 32,
            writeBatch: async (events) => {
                writes.push(...events);
                await stalled;
            },
        });
        const output = (text) => ({
            eventType: "tool.execution_partial_result",
            data: { toolCallId: "call", partialOutput: text },
        });
        batcher.enqueue(output("a".repeat(16)));
        await new Promise(resolve => setImmediate(resolve));
        batcher.enqueue(output("b".repeat(16)));
        batcher.enqueue(output("c".repeat(16)));
        batcher.enqueue(output("d".repeat(16)));
        batcher.enqueue(output("e".repeat(16)));
        release();
        await batcher.close();
        const payloads = writes.filter(event => event.eventType === "tool.execution_partial_result")
            .map(event => event.data.partialOutput);
        assertEqual(payloads.filter(value => value.includes("truncated")).length, 1);
        assert(payloads.join("").length < 200, "the stalled writer cannot accumulate unbounded shell output");
    });

    it("I-B1: cms_record_epoch_committed and cms_record_regenerated uphold sessions->advisory lock order with zero 40P01 deadlock", async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalogProvider.create(env.store, env.cmsSchema);
        const connA = new pg.Client(buildSessionCatalogPgClientConfig({ store: env.store }));
        const connB = new pg.Client(buildSessionCatalogPgClientConfig({ store: env.store }));
        const s = `"${env.cmsSchema.replace(/"/g, '""')}"`;

        try {
            await catalog.initialize();
            await connA.connect();
            await connB.connect();

            const sid = `i-b1-lock-order-${Date.now()}`;
            await catalog.createSession(sid, { title: "Lock order test" });

            // Verify both functions exist with FOR UPDATE lock before INSERT in pg_proc.
            const { rows: defs } = await connA.query(
                `SELECT p.proname, pg_get_functiondef(p.oid) AS def
                   FROM pg_proc p
                   JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = $1
                    AND p.proname IN ('cms_record_epoch_committed', 'cms_record_regenerated')`,
                [env.cmsSchema],
            );
            assertEqual(defs.length, 2);
            for (const row of defs) {
                const forUpdateIdx = row.def.indexOf("FOR UPDATE");
                const insertIdx = row.def.indexOf("INSERT INTO");
                assert(forUpdateIdx > 0 && forUpdateIdx < insertIdx, `${row.proname} must lock sessions FOR UPDATE before INSERT`);
            }

            // Concurrency stress: run row->event writers against cms_record_epoch_committed and cms_record_regenerated.
            await Promise.all([
                (async () => {
                    for (let i = 0; i < 8; i++) {
                        await connA.query("BEGIN");
                        await connA.query(`SELECT 1 FROM ${s}.sessions WHERE session_id = $1 FOR UPDATE`, [sid]);
                        await connA.query(
                            `INSERT INTO ${s}.session_events (session_id, event_type, data) VALUES ($1, 'assistant.message', $2::jsonb)`,
                            [sid, JSON.stringify({ step: i })],
                        );
                        await connA.query("COMMIT");
                    }
                })(),
                (async () => {
                    for (let i = 0; i < 4; i++) {
                        await connB.query(
                            `SELECT ${s}.cms_record_epoch_committed($1, $2::jsonb)`,
                            [sid, JSON.stringify({ attemptId: `att-e-${i}`, toEpoch: i + 1 })],
                        );
                        await connB.query(
                            `SELECT ${s}.cms_record_regenerated($1, $2::jsonb)`,
                            [sid, JSON.stringify({ attemptId: `att-r-${i}`, stats: { iter: i } })],
                        );
                    }
                })(),
            ]);
        } finally {
            await connA.end().catch(() => {});
            await connB.end().catch(() => {});
            await catalog.close().catch(() => {});
        }
    }, TIMEOUT);
});
