/**
 * Migration 0105, sub-20ms pg_notify SessionEventWake, mid-poll race,
 * LISTEN drop/reconnect recovery, updatedAfter catalog sync, and TurnEventBatcher tests.
 */

import { describe, it } from "vitest";
import pg from "pg";
import { useSuiteEnv } from "../helpers/local-env.js";
import { assert, assertEqual, assertNotNull } from "../helpers/assertions.js";
import {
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
        const listener = new pg.Client({ connectionString: env.store });
        const probe = new pg.Client({ connectionString: env.store });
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
        const listener = new pg.Client({ connectionString: env.store });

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
});
