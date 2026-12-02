import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createResourceManagerTools } from "../../src/index.ts";
import { SessionBlobStore } from "../../src/blob-store.ts";
import { makeFakeContainer } from "../helpers/fake-container-client.js";
import { assert, assertEqual } from "../helpers/assertions.js";

const roots = [];
afterAll(() => {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
});

function createFakePool() {
    const queries = [];
    return {
        queries,
        async query(sql, params = []) {
            queries.push({ sql: String(sql), params });

            if (String(sql).includes('FROM "copilot_sessions".sessions') || String(sql).includes("FROM copilot_sessions.sessions")) {
                return {
                    rows: [{
                        total: "8",
                        active: "6",
                        deleted: "2",
                        running: "2",
                        completed: "3",
                        pending: "1",
                        failed: "0",
                        system_sessions: "4",
                        sub_agents: "2",
                    }],
                };
            }

            if (String(sql).includes('FROM "copilot_sessions".session_events') || String(sql).includes("FROM copilot_sessions.session_events")) {
                return {
                    rows: [{
                        total_events: "42",
                        sessions_with_events: "6",
                        earliest_event: "2026-04-04T00:00:00.000Z",
                        latest_event: "2026-04-04T00:10:00.000Z",
                    }],
                };
            }

            if (String(sql).includes("pg_database_size(current_database())")) {
                return { rows: [{ db_size: "128 MB" }] };
            }

            if (String(sql).includes("FROM pg_tables")) {
                return {
                    rows: [
                        { schemaname: "copilot_sessions", size: "16 MB" },
                        { schemaname: "duroxide", size: "64 MB" },
                    ],
                };
            }

            throw new Error(`Unexpected SQL in fake pool: ${sql}`);
        },
    };
}

describe("resource manager tools", () => {
    it("uses duroxide management APIs instead of querying runtime internals", async () => {
        const pool = createFakePool();
        const duroxideClient = {
            async getSystemMetrics() {
                return {
                    totalInstances: 11,
                    totalExecutions: 27,
                    runningInstances: 3,
                    completedInstances: 5,
                    failedInstances: 1,
                    totalEvents: 88,
                };
            },
            async getQueueDepths() {
                return {
                    orchestratorQueue: 2,
                    workerQueue: 4,
                    timerQueue: 6,
                };
            },
            async listInstancesByStatus(status) {
                if (status === "Suspended") return ["a", "b"];
                if (status === "Terminated") return ["c"];
                return [];
            },
        };

        const tools = createResourceManagerTools({
            catalog: { pool },
            duroxideClient,
            blobStore: null,
        });
        const tool = tools.find((candidate) => candidate.name === "get_database_stats");
        assert(tool, "get_database_stats tool should be registered");

        const result = await tool.handler({});

        assertEqual(result.cms.total, "8", "cms session totals should still come from SQL");
        assertEqual(result.duroxide.instances.total_instances, 11, "instance totals should come from getSystemMetrics");
        assertEqual(result.duroxide.instances.running, 3, "running instance counts should come from getSystemMetrics");
        assertEqual(result.duroxide.instances.completed, 5, "completed instance counts should come from getSystemMetrics");
        assertEqual(result.duroxide.instances.failed, 1, "failed instance counts should come from getSystemMetrics");
        assertEqual(result.duroxide.instances.suspended, 2, "suspended instance counts should come from listInstancesByStatus");
        assertEqual(result.duroxide.instances.terminated, 1, "terminated instance counts should come from listInstancesByStatus");
        assertEqual(result.duroxide.totalExecutions, 27, "execution totals should come from getSystemMetrics");
        assertEqual(result.duroxide.totalHistoryEvents, 88, "history totals should come from getSystemMetrics");
        assertEqual(result.duroxide.avgExecutionsPerInstance, 2.5, "avg executions per instance should be derived from management metrics");
        assertEqual(result.duroxide.queues.orchestrator_queue, 2, "queue depths should come from getQueueDepths");
        assertEqual(result.duroxide.queues.worker_queue, 4, "queue depths should come from getQueueDepths");
        assertEqual(result.duroxide.queues.timer_queue, 6, "queue depths should come from getQueueDepths");

        const queriedSql = pool.queries.map((entry) => entry.sql).join("\n");
        assert(!queriedSql.includes("runtime_status"), "should not query runtime_status directly");
        assert(!queriedSql.includes("orchestrator_queue"), "should not query duroxide queue tables directly");
        assert(!queriedSql.includes("worker_queue"), "should not query duroxide queue tables directly");
        assert(!queriedSql.includes("timer_queue"), "should not query duroxide queue tables directly");
    });
});

/** Resource-manager tools over a blob store on an in-memory container, with a catalog that holds exactly `catalogIds`. */
function makeBlobTools(catalogIds) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-resourcemgr-"));
    roots.push(root);
    const sessionStateDir = path.join(root, "session-state");
    fs.mkdirSync(sessionStateDir, { recursive: true });
    const fake = makeFakeContainer();
    const store = new SessionBlobStore({ containerClient: fake.containerClient, containerName: "fake-container", sessionStateDir });
    const tools = createResourceManagerTools({ catalog: { listSessions: async () => catalogIds.map((sessionId) => ({ sessionId })) }, duroxideClient: null, blobStore: store });
    const tool = (name) => tools.find((candidate) => candidate.name === name);
    return { fake, store, purge: (args) => tool("purge_orphaned_blobs").handler(args), stats: (args) => tool("get_storage_stats").handler(args) };
}

const archive = (text) => new Uint8Array(Buffer.from(text, "utf8"));

/** A store-owned chain: two turns at epoch 0 (one record left) and one at epoch 2. */
async function seedOpaqueSession(store, sessionId) {
    await store.commitSnapshotArchive(sessionId, { baseVersion: 0, turnKey: "t1", archiveBytes: archive(`${sessionId} one`), codec: "brotli", turnCommit: { turnKey: "t1", result: 1 } });
    const pin = (await store.probeSnapshotArchive(sessionId)).etag;
    await store.commitSnapshotArchive(sessionId, { baseVersion: 1, turnKey: "t2", archiveBytes: archive(`${sessionId} two`), codec: "brotli", expectedEtag: pin, turnCommit: { turnKey: "t2", result: 2 } });
    await store.commitSnapshotArchive(sessionId, { baseVersion: 0, turnKey: "e2t1", archiveBytes: archive(`${sessionId} epoch two`), codec: "brotli", turnCommit: { turnKey: "e2t1", result: 3 } }, 2);
}

describe("resource manager tools: opaque-archive (store-owned) objects", () => {
    // Names that look like opaque objects but that no store writes, or that belong to the filesystem store: never nominated, counted as other.
    const lookAlikes = [
        "ghost.sandbox.bin.bak",
        "ghost.e01.sandbox.bin",
        `ghost.turn-commit.${"a".repeat(32)}.json`,
        "ghost.sandbox.v1.bin",
        "a.b.sandbox.bin",
    ];

    it("purge nominates and deletes a session that has only opaque objects and is missing from the catalog, and nothing else", async () => {
        const env = makeBlobTools(["live-1"]);
        await seedOpaqueSession(env.store, "orphan-1");
        await seedOpaqueSession(env.store, "live-1");
        for (const name of lookAlikes) env.fake.replace(name, "look-alike");
        const live = env.fake.names("live-1.");
        expect(env.fake.names("orphan-1.")).toHaveLength(4);

        const dryRun = await env.purge({});
        expect(dryRun).toMatchObject({ dryRun: true, orphanCount: 1, orphanIds: ["orphan-1"] });
        expect(env.fake.names("orphan-1.")).toHaveLength(4);

        const confirmed = await env.purge({ confirm: true });
        expect(confirmed).toMatchObject({ dryRun: false, orphansDeleted: 1 });
        expect(env.fake.names("orphan-1.")).toEqual([]);
        expect(env.fake.names("live-1.")).toEqual(live);
        for (const name of lookAlikes) expect(env.fake.names(name), name).toEqual([name]);
    });

    it("stats count opaque heads as session state and turn records as metadata, attributed to their session", async () => {
        const env = makeBlobTools(["live-1"]);
        await seedOpaqueSession(env.store, "orphan-1");
        await seedOpaqueSession(env.store, "live-1");
        for (const name of lookAlikes) env.fake.replace(name, "look-alike");
        const stats = await env.stats({});
        expect(stats).toMatchObject({
            totalBlobs: 8 + lookAlikes.length,
            byType: { sessionState: { count: 4 }, metadata: { count: 4 }, artifacts: { count: 0 }, other: { count: lookAlikes.length } },
            uniqueSessionIds: 2,
            orphanedBlobs: 1,
        });
    });

    it("a first commit paused across a delete recreates the head (the known window); the purge then removes every opaque object", async () => {
        const env = makeBlobTools([]);
        let deleted = false;
        env.fake.hooks.beforeUpload = async (name) => {
            // After the record write, before the head write: the session is deleted meanwhile.
            if (name === "gone-1.sandbox.bin" && !deleted) {
                deleted = true;
                await env.store.delete("gone-1");
            }
        };
        const committed = await env.store.commitSnapshotArchive("gone-1", { baseVersion: 0, turnKey: "t1", archiveBytes: archive("late"), codec: "brotli", turnCommit: { turnKey: "t1", result: "late" } });
        env.fake.hooks.beforeUpload = null;
        expect(deleted).toBe(true);
        expect(committed).toMatchObject({ version: 1, alreadyCommitted: false });
        // The head is back; its record went with the delete, so nothing trusts it.
        expect(env.fake.names("gone-1.")).toEqual(["gone-1.sandbox.bin"]);
        expect(await env.store.readTrustedTurnCommit("gone-1")).toBeNull();

        expect(await env.purge({})).toMatchObject({ orphanIds: ["gone-1"] });
        await env.purge({ confirm: true });
        expect(env.fake.names("gone-1.")).toEqual([]);
    });
});
