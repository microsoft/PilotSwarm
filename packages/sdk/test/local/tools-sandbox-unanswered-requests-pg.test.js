/**
 * Requests to PostgreSQL that came twice, got no answer, or were ended because two transactions waited for each other.
 */
import "../helpers/tools-sandbox-on.js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { ToolsSandboxCleanupProcessor } from "../../dist/index.js";
import { withCheckoutWriterReservation } from "../../dist/tools-sandbox-workspace.js";

const TIMEOUT = 90_000;
const getEnv = useSuiteEnv(import.meta.url);
const OWNER = { provider: "dev", subject: "ana", displayName: "Ana" };

async function open(run) {
    const env = getEnv();
    const catalog = await createCatalog(env);
    const [other, observer] = [0, 1].map(() => new pg.Client({ connectionString: env.store }));
    await Promise.all([other.connect(), observer.connect()]);
    const releases = [];
    const cleanup = new ToolsSandboxCleanupProcessor({
        catalog,
        getProvider: () => undefined,
        workspaceProvider: {
            ensureAttached: async () => { throw new Error("unused"); },
            releaseSandbox: async ({ workspaceRef }) => { releases.push(workspaceRef); return { ok: true }; },
        },
    });
    const reserve = async () => {
        const name = `box-${randomUUID().slice(0, 8)}`;
        return (await catalog.reserveSharedToolsSandbox({ owner: OWNER, requestKey: name, inputHash: name, name, providerId: "fake", profileId: "linux", profileRevision: "r1" })).sandbox;
    };
    const join = async (sandboxId) => {
        const sessionId = randomUUID();
        await catalog.createSession(sessionId, { owner: OWNER, toolsSandbox: { kind: "shared", sandboxId } });
        return { sessionId, lifetimeId: (await catalog.requireSessionSandboxBinding(sessionId)).lifetimeId };
    };
    /** Waits until a statement of the catalog waits for a lock of `other`. */
    const blocked = (text) => expect.poll(async () => (await observer.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1 AND datname = current_database()", [text])).rows[0].n,
    { timeout: 20_000, interval: 20 }).toBeGreaterThan(0);
    try {
        await run({ catalog, other, cleanup, releases, reserve, join, blocked, schema: `"${env.cmsSchema}"` });
    } finally {
        await Promise.all([other.end(), observer.end()]);
        await catalog.close();
    }
}

describe("requests that came twice or got no answer", () => {
    it("the second answer for the folders of a Shared sandbox returns the sandbox and releases nothing", { timeout: TIMEOUT }, () => open(async ({ catalog, cleanup, releases, reserve }) => {
        const { sandboxId } = await reserve();
        const first = await catalog.completeSharedToolsSandboxRetention({ sandboxId, workspaceRef: "ref-7", workspaceRevision: "r1" });
        const second = await catalog.completeSharedToolsSandboxRetention({ sandboxId, workspaceRef: "ref-7", workspaceRevision: "r1" });
        expect(second).toEqual(first);
        await cleanup.drain();
        expect(releases).toEqual([]);
        expect(await catalog.getToolsSandbox(sandboxId)).toMatchObject({ computeState: "stopped", workspaceRef: "ref-7" });
    }));

    it("other folders for a living sandbox are released, and its own ones only when it is deleted", { timeout: TIMEOUT }, () => open(async ({ catalog, cleanup, releases, reserve }) => {
        const { sandboxId } = await reserve();
        const { version } = await catalog.completeSharedToolsSandboxRetention({ sandboxId, workspaceRef: "ref-7", workspaceRevision: "r1" });
        await expect(catalog.completeSharedToolsSandboxRetention({ sandboxId, workspaceRef: "ref-8", workspaceRevision: "r1" })).rejects.toMatchObject({ code: "SANDBOX_DETACHED" });
        await cleanup.drain();
        expect(releases).toEqual(["ref-8"]);
        expect(await catalog.getToolsSandbox(sandboxId)).toMatchObject({ computeState: "stopped", workspaceRef: "ref-7" });

        await catalog.deleteToolsSandbox({ sandboxId, ownerId: (await catalog.getToolsSandbox(sandboxId)).ownerId, expectedVersion: version });
        await cleanup.drain();
        expect(releases).toEqual(["ref-8", "ref-7"]);
        expect((await catalog.getToolsSandbox(sandboxId)).computeState).toBe("deleted");
    }));

    it("a late second answer after a Retire releases nothing, because the files stay", { timeout: TIMEOUT }, () => open(async ({ catalog, cleanup, releases, reserve }) => {
        const { sandboxId } = await reserve();
        const answer = { sandboxId, workspaceRef: "ref-7", workspaceRevision: "r1" };
        const { version } = await catalog.completeSharedToolsSandboxRetention(answer);
        await catalog.retireToolsSandbox({ sandboxId, expectedVersion: version });
        await expect(catalog.completeSharedToolsSandboxRetention(answer)).rejects.toMatchObject({ code: "SANDBOX_DETACHED" });
        await cleanup.drain();
        expect(releases).toEqual([]);
        expect(await catalog.getToolsSandbox(sandboxId)).toMatchObject({ computeState: "deleted", workspaceRef: "ref-7" });
    }));

    it("a lock whose reservation got no answer ends by itself, and nothing was written under it", { timeout: TIMEOUT }, () => open(async ({ catalog, other, reserve, join, schema }) => {
        const { sandboxId } = await reserve();
        await catalog.completeSharedToolsSandboxRetention({ sandboxId, workspaceRef: "ref-7", workspaceRevision: "r1" });
        const holder = { sandboxId, ...await join(sandboxId), role: "control" };
        const store = catalog.asCheckoutWriterLeaseStore();
        const lost = Object.assign(new Error("Connection terminated unexpectedly"), { code: "08006" });
        const written = [];
        const save = (callId, reserveIt = store.reserve) => withCheckoutWriterReservation({
            store: { ...store, reserve: reserveIt },
            workspace: { revision: "r1", workingFolder: "work", folders: [{ name: "work", mountPath: "/work", access: "read_write", checkoutRef: "checkout-a", kind: "working_folder" }] },
            operation: { kind: "portal_file_write", folder: "work" },
            holder: { ...holder, callId },
            localFileOp: true,
            run: async () => { written.push(callId); },
        });
        await expect(save("save-1", async (req) => { await store.reserve(req); throw lost; })).rejects.toBe(lost);
        await expect(save("save-2")).rejects.toMatchObject({ code: "WORKSPACE_BUSY", retryable: true });
        await other.query(`UPDATE ${schema}.checkout_writer_leases SET updated_at = now() - interval '46 seconds'`);
        await save("save-3");
        expect([written, await store.list(["checkout-a"])]).toEqual([["save-3"], []]);
    }));

    it("the delete of a session runs again when PostgreSQL ended it because of a deadlock", { timeout: TIMEOUT }, () => open(async ({ catalog, other, reserve, join, blocked, schema }) => {
        const { sandboxId } = await reserve();
        await catalog.completeSharedToolsSandboxRetention({ sandboxId, workspaceRef: "ref-7", workspaceRevision: "r1" });
        const { sessionId } = await join(sandboxId);
        // The delete holds the session and waits for the sandbox, and the other transaction does the reverse. PostgreSQL ends the older
        // wait, which is the delete. Only then does the other transaction get the session.
        await other.query("BEGIN");
        await other.query(`SELECT 1 FROM ${schema}.tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`, [sandboxId]);
        const deleted = catalog.softDeleteSession(sessionId);
        await blocked("%soft_delete_session%");
        await other.query(`SELECT 1 FROM ${schema}.sessions WHERE session_id = $1 FOR SHARE`, [sessionId]);
        await other.query("COMMIT");
        await deleted;
        const { rows: [row] } = await other.query(`SELECT deleted_at FROM ${schema}.sessions WHERE session_id = $1`, [sessionId]);
        expect(row.deleted_at).not.toBeNull();
    }));
});
