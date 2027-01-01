/**
 * Real PostgreSQL 16 verification for PgSessionCatalog.listChildSessions (issue #533).
 */

import { describe, it, expect } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { rootBinding } from "../helpers/identity-root-src.js";
import { PgSessionCatalogProvider } from "../../src/index.ts";

const TIMEOUT = 180_000;
const getEnv = useSuiteEnv(import.meta.url);

describe("PgSessionCatalog.listChildSessions", () => {
    it("returns only non-deleted direct children of one parent, newest first, matching getSession parity", async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalogProvider.create(env.store, env.cmsSchema);
        const prefix = `child-list-${Date.now()}`;
        const owner = { provider: "fixture", subject: "alice", email: null, displayName: "Alice" };

        try {
            await catalog.initialize();

            const parentA = `${prefix}-parent-a`;
            const parentB = `${prefix}-parent-b`;
            const childA1 = `${prefix}-a1`;
            const childA2 = `${prefix}-a2`;
            const childADeleted = `${prefix}-a-del`;
            const grandchildA1 = `${prefix}-gc-a1`;
            const childB1 = `${prefix}-b1`;

            await catalog.createSession(parentA, { ...rootBinding(), model: "gpt-5.4", owner });
            await catalog.createSession(parentB, { ...rootBinding(), model: "gpt-5.4", owner });
            await catalog.createSession(childA1, { model: "gpt-5.4", parentSessionId: parentA, agentId: "worker-a" });
            await catalog.createSession(childA2, { model: "gpt-5.4", parentSessionId: parentA, isSystem: false, serviceKind: "workflow-test" });
            await catalog.createSession(childADeleted, { model: "gpt-5.4", parentSessionId: parentA });
            await catalog.softDeleteSession(childADeleted);
            await catalog.createSession(grandchildA1, { model: "gpt-5.4", parentSessionId: childA1 });
            await catalog.createSession(childB1, { model: "gpt-5.4", parentSessionId: parentB });
            for (let i = 0; i < 10; i++) {
                await catalog.createSession(`${prefix}-unrelated-${i}`, { ...rootBinding(), model: "gpt-5.4" });
            }

            // Ensure childA1 has a strictly newer updated_at than childA2.
            await new Promise((resolve) => setTimeout(resolve, 25));
            await catalog.updateSession(childA1, {
                title: "Child A1",
                state: "waiting",
                waitReason: "waiting for timer",
                lastError: "transient note",
            });

            expect(typeof catalog.listChildSessions).toBe("function");
            const childrenA = await catalog.listChildSessions(parentA);
            const idsA = childrenA.map((row) => row.sessionId);

            // Exact newest-first ordering: childA1 was updated strictly after childA2.
            expect(idsA).toEqual([childA1, childA2]);
            expect(idsA).not.toContain(childADeleted);
            expect(idsA).not.toContain(grandchildA1);
            expect(idsA).not.toContain(childB1);

            // Parity check against catalog.getSession (no placement) for every status/routing field.
            const directRowA1 = await catalog.getSession(childA1);
            expect(directRowA1).not.toBeNull();
            const listedRowA1 = childrenA[0];
            for (const field of [
                "sessionId",
                "parentSessionId",
                "title",
                "state",
                "lastError",
                "waitReason",
                "sessionKind",
                "serviceKind",
                "isSystem",
                "agentId",
                "groupId",
                "activeTurnIndex",
                "turnHigh",
                "owner",
            ]) {
                expect(listedRowA1[field], `field ${field}`).toEqual(directRowA1[field]);
            }
            expect(listedRowA1.groupId).toBeNull();
            expect(listedRowA1.owner).toMatchObject({ provider: "fixture", subject: "alice" });

            const listedRowA2 = childrenA[1];
            expect(listedRowA2).toMatchObject({
                sessionId: childA2,
                parentSessionId: parentA,
                serviceKind: "workflow-test",
                groupId: null,
            });

            const childrenB = await catalog.listChildSessions(parentB);
            expect(childrenB.map((row) => row.sessionId)).toEqual([childB1]);

            const childrenNone = await catalog.listChildSessions(`${prefix}-no-children`);
            expect(childrenNone).toEqual([]);
        } finally {
            await catalog.close();
        }
    }, TIMEOUT);

    it("returns only target children across 200 unrelated sessions and has a valid parent_session_id index", async () => {
        const env = getEnv();
        const catalog = await PgSessionCatalogProvider.create(env.store, env.cmsSchema);
        const prefix = `child-idx-${Date.now()}`;

        try {
            await catalog.initialize();

            const parent = `${prefix}-parent`;
            const c1 = `${prefix}-c1`;
            const c2 = `${prefix}-c2`;
            await catalog.createSession(parent, { ...rootBinding(), model: "gpt-5.4" });
            await catalog.createSession(c1, { model: "gpt-5.4", parentSessionId: parent });
            await catalog.createSession(c2, { model: "gpt-5.4", parentSessionId: parent });
            for (let i = 0; i < 200; i++) {
                await catalog.createSession(`${prefix}-root-${i}`, { ...rootBinding(), model: "gpt-5.4" });
            }

            const rows = await catalog.listChildSessions(parent);
            expect(new Set(rows.map((row) => row.sessionId))).toEqual(new Set([c1, c2]));

            const indexName = `idx_${env.cmsSchema}_sessions_parent`;
            const { rows: idxRows } = await catalog.pool.query(
                `SELECT c.relname, i.indisvalid
                   FROM pg_index i
                   JOIN pg_class c ON c.oid = i.indexrelid
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = $1 AND c.relname = $2`,
                [env.cmsSchema, indexName],
            );
            expect(idxRows).toHaveLength(1);
            expect(idxRows[0].indisvalid).toBe(true);
        } finally {
            await catalog.close();
        }
    }, TIMEOUT);
});
