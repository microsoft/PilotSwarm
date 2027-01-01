/**
 * Who comes into a Shared sandbox, on a real PostgreSQL. The join decides, under the lock of the sandbox:
 *   - a session that somebody else can write in does not join, whatever its past;
 *   - a child joins only the sandbox that its parent is an active member of, however its placement arrives.
 */
import "../helpers/tools-sandbox-on.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { createTestEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";

const TIMEOUT = 60_000;
const ANA = { provider: "entra", subject: "ana", displayName: "Ana" };
const BOB = { provider: "entra", subject: "bob", displayName: "Bob" };
const NO_WRITERS = { code: "FORBIDDEN", message: expect.stringMatching(/chat writers are not permitted/) };

describe("who joins a Shared sandbox", () => {
    let env, catalog, boxId;

    beforeAll(async () => {
        env = createTestEnv("tsbx-rights");
        await env.ready();
        catalog = await createCatalog(env);
    }, TIMEOUT);
    afterAll(async () => {
        await catalog?.close();
        await env?.cleanup?.();
    });

    async function newBox() {
        const { sandbox } = await catalog.reserveSharedToolsSandbox({
            owner: ANA, name: `box-${randomUUID().slice(0, 8)}`, requestKey: randomUUID(), inputHash: "a".repeat(64),
            providerId: "p", profileId: "linux", profileRevision: "r1",
        });
        await catalog.completeSharedToolsSandboxRetention({ sandboxId: sandbox.sandboxId, workspaceRef: `ws:${sandbox.sandboxId}`, workspaceRevision: "1" });
        return boxId = sandbox.sandboxId;
    }
    const inBox = (sandboxId = boxId) => ({ kind: "shared", sandboxId });
    const create = (sessionId, opts = {}) => catalog.createSession(sessionId, { owner: ANA, ...opts });
    const membersOf = async (sandboxId = boxId) => (await catalog.listToolsSandboxMembers(sandboxId))
        .filter((member) => member.membershipState === "active").map((member) => member.sessionId);

    /** A Worker session that Ana shares, and deletes. */
    async function deletedSessionSharedWith(share) {
        const sessionId = randomUUID();
        await create(sessionId, { toolsSandbox: { kind: "null" } });
        await share(sessionId);
        await catalog.softDeleteSession(sessionId);
        return sessionId;
    }

    it("a session that is created again does not join while a write share of its earlier life stands", { timeout: TIMEOUT }, async () => {
        await newBox();
        const sessionId = await deletedSessionSharedWith((id) => catalog.grantSessionShare(id, BOB, "write", ANA));
        await expect(create(sessionId, { toolsSandbox: inBox() })).rejects.toMatchObject(NO_WRITERS);
        expect(await membersOf()).toEqual([]);
        expect(await catalog.getSession(sessionId)).toBeNull();

        // On the Worker it comes back as before, and Bob can write in it as before.
        await create(sessionId);
        expect(await catalog.getSessionAccess(sessionId, BOB)).toMatchObject({ toolsSandboxKind: "null", viewerShareAccess: "write" });
        expect(await catalog.hasOtherWriter(sessionId)).toBe(true);
    });

    it("a read share of the earlier life does not matter", { timeout: TIMEOUT }, async () => {
        await newBox();
        const sessionId = await deletedSessionSharedWith((id) => catalog.grantSessionShare(id, BOB, "read", ANA));
        await create(sessionId, { toolsSandbox: inBox() });
        expect(await membersOf()).toEqual([sessionId]);
        expect(await catalog.hasOtherWriter(sessionId)).toBe(false);
    });

    it("the visibility that everybody may write is refused, for a sandbox that is named and for the default", { timeout: TIMEOUT }, async () => {
        await newBox();
        await expect(create(randomUUID(), { visibility: "shared_write", toolsSandbox: inBox() })).rejects.toMatchObject(NO_WRITERS);
        await catalog.setToolsSandboxDefault({ scope: "user", ownerId: "entra:ana", selection: inBox() });
        try {
            await expect(create(randomUUID(), { visibility: "shared_write", resolveToolsSandboxDefault: true })).rejects.toMatchObject(NO_WRITERS);
            const readable = randomUUID();
            await create(readable, { visibility: "shared_read", resolveToolsSandboxDefault: true });
            expect(await membersOf()).toEqual([readable]);
        } finally {
            await catalog.clearUserToolsSandboxDefault("entra:ana");
        }
    });

    it("a child of a detached session does not join, whether its placement was fixed before or is read now", { timeout: TIMEOUT }, async () => {
        await newBox();
        const parentSessionId = randomUUID();
        await create(parentSessionId, { toolsSandbox: inBox() });
        const child = randomUUID();
        await create(child, { parentSessionId, toolsSandbox: inBox() });
        expect((await membersOf()).sort()).toEqual([parentSessionId, child].sort());
        await catalog.softDeleteSession(child);

        const { version } = await catalog.getToolsSandbox(boxId);
        await catalog.detachToolsSandboxSession({ sandboxId: boxId, sessionId: parentSessionId, ownerId: "entra:ana", expectedVersion: version });

        const detached = { code: "SANDBOX_DETACHED" };
        await expect(create(randomUUID(), { parentSessionId, toolsSandbox: inBox() }), "as spawn_agent sends it").rejects.toMatchObject(detached);
        await expect(create(randomUUID(), { parentSessionId, inheritParentToolsSandbox: true })).rejects.toMatchObject(detached);
        await expect(catalog.createWorkflowSession(randomUUID(), { parentSessionId, owner: ANA, creationConfig: {} })).rejects.toMatchObject(detached);
        expect(await membersOf()).toEqual([]);
    });

    it("a child does not join while its parent is being detached: it sees the end of the membership", { timeout: TIMEOUT }, async () => {
        await newBox();
        const parentSessionId = randomUUID();
        await create(parentSessionId, { toolsSandbox: inBox() });
        const other = await catalog.pool.connect();
        let spawn;
        try {
            // The detach holds the sandbox and is not committed yet. The creation of the child waits for it.
            await other.query("BEGIN");
            await other.query(`SELECT 1 FROM "${env.cmsSchema}".tools_sandboxes WHERE sandbox_id = $1 FOR UPDATE`, [boxId]);
            await other.query(`UPDATE "${env.cmsSchema}".session_sandbox_bindings SET membership_state = 'detached', revocation_reason = 'detached' WHERE session_id = $1`, [parentSessionId]);
            const waiting = catalog.createSession(randomUUID(), { owner: ANA, parentSessionId, inheritParentToolsSandbox: true });
            spawn = waiting.then(() => "joined", (error) => error.code);
            for (let i = 0; i < 100; i += 1) {
                const { rows } = await other.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid()");
                if (rows[0].n > 0) break;
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await other.query("COMMIT");
        } finally {
            other.release();
        }
        expect(await spawn).toBe("SANDBOX_DETACHED");
        expect(await membersOf()).toEqual([]);
    });

    it("a child takes the sandbox of its parent and no other one", { timeout: TIMEOUT }, async () => {
        const first = await newBox();
        const second = await newBox();
        const parentSessionId = randomUUID();
        await create(parentSessionId, { toolsSandbox: inBox(first) });
        await expect(create(randomUUID(), { parentSessionId, toolsSandbox: inBox(second) })).rejects.toMatchObject({ code: "SANDBOX_DETACHED" });
        expect(await membersOf(second)).toEqual([]);
    });
});
