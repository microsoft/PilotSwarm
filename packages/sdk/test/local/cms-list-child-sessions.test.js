/**
 * Real PostgreSQL 16 verification for PgSessionCatalog.listChildSessions (issue #533).
 */

import { describe, it, expect } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { PgSessionCatalogProvider } from "../../src/index.ts";

const TIMEOUT = 180_000;
const getEnv = useSuiteEnv(import.meta.url);

describe("PgSessionCatalog.listChildSessions", () => {
    it("returns only non-deleted direct children of one parent with full row fields", async () => {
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

            await catalog.createSession(parentA, { model: "gpt-5.4", owner });
            await catalog.createSession(parentB, { model: "gpt-5.4", owner });
            await catalog.createSession(childA1, { model: "gpt-5.4", parentSessionId: parentA, agentId: "worker-a" });
            await catalog.createSession(childA2, { model: "gpt-5.4", parentSessionId: parentA, isSystem: false, serviceKind: "workflow-test" });
            await catalog.createSession(childADeleted, { model: "gpt-5.4", parentSessionId: parentA });
            await catalog.softDeleteSession(childADeleted);
            await catalog.createSession(grandchildA1, { model: "gpt-5.4", parentSessionId: childA1 });
            await catalog.createSession(childB1, { model: "gpt-5.4", parentSessionId: parentB });
            for (let i = 0; i < 10; i++) {
                await catalog.createSession(`${prefix}-unrelated-${i}`, { model: "gpt-5.4" });
            }

            // Touch childA1 so it is strictly newer than childA2.
            await catalog.updateSession(childA1, { title: "Child A1" });

            expect(typeof catalog.listChildSessions).toBe("function");
            const childrenA = await catalog.listChildSessions(parentA);
            const idsA = childrenA.map((row) => row.sessionId);

            expect(idsA).toHaveLength(2);
            expect(new Set(idsA)).toEqual(new Set([childA1, childA2]));
            expect(idsA).not.toContain(childADeleted);
            expect(idsA).not.toContain(grandchildA1);
            expect(idsA).not.toContain(childB1);

            const rowA1 = childrenA.find((row) => row.sessionId === childA1);
            expect(rowA1).toMatchObject({
                sessionId: childA1,
                parentSessionId: parentA,
                title: "Child A1",
                agentId: "worker-a",
                isSystem: false,
                sessionKind: "agent",
            });
            expect(rowA1.owner).toMatchObject({ provider: "fixture", subject: "alice" });

            const rowA2 = childrenA.find((row) => row.sessionId === childA2);
            expect(rowA2).toMatchObject({
                sessionId: childA2,
                parentSessionId: parentA,
                serviceKind: "workflow-test",
            });

            const childrenB = await catalog.listChildSessions(parentB);
            expect(childrenB.map((row) => row.sessionId)).toEqual([childB1]);

            const childrenNone = await catalog.listChildSessions(`${prefix}-no-children`);
            expect(childrenNone).toEqual([]);
        } finally {
            await catalog.close();
        }
    }, TIMEOUT);
});
