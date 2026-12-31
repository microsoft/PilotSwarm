/**
 * Real PostgreSQL: when the client asks the catalog to refuse a home
 * sub-folder (toolsSandboxRefuseHomeSubFolder), a Dedicated binding is
 * refused inside the create transaction and leaves no session row; a Worker
 * binding is created as before.
 */
import "../helpers/tools-sandbox-on.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { PgSessionCatalogProvider } from "../../dist/index.js";

const require = createRequire(import.meta.url);
const pg = require("pg");

const DATABASE_URL = process.env.DATABASE_URL || process.env.PS_TEST_DATABASE_URL;
const SCHEMA = `tsbx_homesub_${crypto.randomBytes(4).toString("hex")}`;
const OWNER = { provider: "aad", subject: "alice-subject", email: "alice@example.com" };
const SUB = { schema: 1, root: "home", folder: "users/alice_example.com/iso-sub" };
const TEXT = "A sandboxed session cannot use a sub-folder of your home as a workspace folder. Use your home folder.";

let catalog;

beforeAll(async () => {
    if (!DATABASE_URL) throw new Error("DATABASE_URL must be set for this PostgreSQL test");
    catalog = await PgSessionCatalogProvider.create(DATABASE_URL, SCHEMA);
    await catalog.initialize();
});

afterAll(async () => {
    await catalog?.close?.();
    const pool = new pg.Pool({ connectionString: DATABASE_URL });
    try { await pool.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`); } finally { await pool.end(); }
});

describe("catalog createSession with toolsSandboxRefuseHomeSubFolder (PG16)", () => {
    it("refuses a Dedicated binding in the transaction and leaves no row; a Worker binding is created", async () => {
        const dedicatedId = crypto.randomUUID();
        let caught;
        try {
            await catalog.createSession(dedicatedId, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: "p" },
                resolvedToolsSandboxProfile: { providerId: "aks", profileId: "p", profileRevision: "r1" },
                toolsSandboxWorkspaceSpec: SUB,
                toolsSandboxRefuseHomeSubFolder: true,
            });
        } catch (err) {
            caught = err;
        }
        expect(caught?.code).toBe("WORKSPACE_FORBIDDEN");
        expect(caught?.status).toBe(403);
        expect(caught?.message).toContain(TEXT);
        expect(await catalog.getSession(dedicatedId)).toBeNull();

        const workerId = crypto.randomUUID();
        await catalog.createSession(workerId, {
            owner: OWNER,
            toolsSandbox: { kind: "null" },
            toolsSandboxWorkspaceSpec: SUB,
            toolsSandboxRefuseHomeSubFolder: true,
        });
        const row = await catalog.getSession(workerId);
        expect(row?.toolsSandboxKind ?? row?.toolsSandbox?.kind).toBe("null");

        const homeId = crypto.randomUUID();
        await catalog.createSession(homeId, {
            owner: OWNER,
            toolsSandbox: { kind: "dedicated", profileId: "p" },
            resolvedToolsSandboxProfile: { providerId: "aks", profileId: "p", profileRevision: "r1" },
            toolsSandboxWorkspaceSpec: { schema: 1, root: "home", folder: "users/alice_example.com" },
        });
        const homeRow = await catalog.getSession(homeId);
        expect(homeRow?.toolsSandboxKind ?? homeRow?.toolsSandbox?.kind).toBe("dedicated");
    });

    it("a failed home lookup refuses a Dedicated binding as retryable WORKSPACE_UNAVAILABLE and leaves no row; a Worker binding is created", async () => {
        const unverified = "Your home folder could not be checked (home lookup down); retry shortly.";
        const dedicatedId = crypto.randomUUID();
        let caught;
        try {
            await catalog.createSession(dedicatedId, {
                owner: OWNER,
                toolsSandbox: { kind: "dedicated", profileId: "p" },
                resolvedToolsSandboxProfile: { providerId: "aks", profileId: "p", profileRevision: "r1" },
                toolsSandboxWorkspaceSpec: { schema: 1, root: "home", folder: "users/alice_example.com" },
                toolsSandboxHomeFolderUnverified: unverified,
            });
        } catch (err) {
            caught = err;
        }
        expect(caught?.code).toBe("WORKSPACE_UNAVAILABLE");
        expect(caught?.retryable).toBe(true);
        expect(caught?.message).toContain(unverified);
        expect(await catalog.getSession(dedicatedId)).toBeNull();

        const workerId = crypto.randomUUID();
        await catalog.createSession(workerId, {
            owner: OWNER,
            toolsSandbox: { kind: "null" },
            toolsSandboxWorkspaceSpec: SUB,
            toolsSandboxHomeFolderUnverified: unverified,
        });
        const row = await catalog.getSession(workerId);
        expect(row?.toolsSandboxKind ?? row?.toolsSandbox?.kind).toBe("null");
    });
});
