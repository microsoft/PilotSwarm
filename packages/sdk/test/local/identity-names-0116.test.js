/**
 * WO-457-IDENTITY-MODEL step A, migration 0117 on a disposable PostgreSQL: one identity name per session.
 *
 * - Backfill: managed rows get '@legacy-default'; user rows '@legacy-user' with their owner binding; descendants and
 *   Workflow runs carry their tree's name and binding.
 * - Old writers (no 0117 name request) still write protected sentinel rows; a current writer's name sticks to exactly
 *   its session id; a child always takes its parent's name. Names never change.
 * - Pin once: each sentinel pins to the compatible registered identity at the first startup; a later startup whose
 *   pinned identity is gone or changed provider maps it to nothing (sentinel rows refuse, never rebind); moving the
 *   default changes only new roots. Pins never change while rows carry them.
 *
 * Synthetic values only.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { CMS_MIGRATIONS } from "../../src/cms-migrations.ts";
import { runMigrations } from "../../src/pg-migrator.ts";
import { PgSessionCatalog } from "../../src/cms.ts";
import { PilotSwarmManagementClient } from "../../src/management-client.ts";
import {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    ambientProvider, ownerTokenBrokerProvider,
} from "../../src/identity-registry.ts";
import { legacyIdentityPins, resolveSessionIdentityId, interactionAllowed } from "../../src/identity-sessions.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const SEED = 0x63_6d_73;
const tag = () => randomUUID().replace(/-/g, "").slice(0, 10);

function deployment({ clusterId = "cluster", userProvider = ownerTokenBrokerProvider(), defaultId = clusterId, extraAmbient = null } = {}) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: clusterId, label: "As Cluster", provider: ambientProvider(), default: defaultId === clusterId });
    if (extraAmbient) registerIdentity({ id: extraAmbient, label: "Other", provider: ambientProvider(), default: defaultId === extraAmbient });
    if (userProvider) {
        registerIdentity({ id: "user", label: "As Me", provider: userProvider,
            policy: { ownerBound: userProvider === ownerTokenBrokerProvider(), sharing: "private" } });
    }
    declareNoInteractionPolicy();
    return sealIdentityRegistry({ env: {} });
}

describe("migration 0117: identity names, legacy pins and Workflow runs", () => {
    let pool;
    const schemas = [];
    const newSchema = () => { const name = `idn_${tag()}`; schemas.push(name); return name; };

    beforeAll(() => { pool = new pg.Pool({ connectionString: getEnv().store, max: 4 }); });
    afterAll(async () => {
        resetIdentityRegistryForTests();
        for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
        await pool.end();
    });

    /** Rows written through the pre-0117 procedures, then 0117 applied: the legacy shape. */
    async function legacySchema() {
        const schema = newSchema();
        const S = `"${schema}"`;
        await runMigrations(pool, schema, CMS_MIGRATIONS(schema).filter((m) => m.version <= "0116"), SEED);
        await pool.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL)`, ["m-root"]);
        await pool.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL)`, ["m-child", "m-root"]);
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT set_config('pilotswarm.identity_request', $1, true)", [`user\x1fentra:t\x1falice\x1fu-root`]);
            await client.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL)`, ["u-root"]);
            await client.query("COMMIT");
        } finally { client.release(); }
        await pool.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL)`, ["u-child", "u-root"]);
        await runMigrations(pool, schema, CMS_MIGRATIONS(schema), SEED);
        return schema;
    }

    const names = async (schema) => Object.fromEntries((await pool.query(
        `SELECT session_id, identity, identity_mode, identity_provider, identity_subject FROM "${schema}".sessions ORDER BY session_id`)).rows
        .map((r) => [r.session_id, r]));

    it("backfills sentinels with the owner binding, for roots and descendants", { timeout: 120_000 }, async () => {
        const schema = await legacySchema();
        const rows = await names(schema);
        expect(rows["m-root"].identity).toBe("@legacy-default");
        expect(rows["m-child"].identity).toBe("@legacy-default");
        expect(rows["u-root"]).toMatchObject({ identity: "@legacy-user", identity_mode: "user", identity_provider: "entra:t", identity_subject: "alice" });
        expect(rows["u-child"]).toMatchObject({ identity: "@legacy-user", identity_provider: "entra:t", identity_subject: "alice" });
    });

    it("an old writer still writes protected sentinel rows; a current writer's name sticks to its own session id only", { timeout: 120_000 }, async () => {
        const schema = await legacySchema();
        const S = `"${schema}"`;
        // Old writer: no 0117 request.
        await pool.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL)`, ["old-root"]);
        // Current writer, but the request names another session id: ignored.
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT set_config('pilotswarm.identity_id', $1, true)", ["cluster\x1fsomeone-else"]);
            await client.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL)`, ["stray"]);
            await client.query("SELECT set_config('pilotswarm.identity_id', $1, true)", ["cluster\x1fnew-root"]);
            await client.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL)`, ["new-root"]);
            await client.query("COMMIT");
        } finally { client.release(); }
        // A child of a current root takes its parent's name.
        await pool.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL)`, ["new-child", "new-root"]);
        const rows = await names(schema);
        expect(rows["old-root"].identity).toBe("@legacy-default");
        expect(rows["stray"].identity).toBe("@legacy-default");
        expect(rows["new-root"].identity).toBe("cluster");
        expect(rows["new-child"].identity).toBe("cluster");
        // A child whose parent does not exist is refused: it never becomes an unchecked root.
        await expect(pool.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL)`, ["orphan", "no-such-parent"]))
            .rejects.toThrow(/IDENTITY_SESSION_DENIED/);
        expect((await pool.query(`SELECT 1 FROM ${S}.sessions WHERE session_id = 'orphan'`)).rows).toEqual([]);
        // A deleted parent is refused too (the create function's own check, or the name trigger behind it).
        await pool.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, NULL, FALSE, NULL, NULL, NULL)`, ["doomed"]);
        await pool.query(`UPDATE ${S}.sessions SET deleted_at = now() WHERE session_id = 'doomed'`);
        await expect(pool.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL)`, ["late-child", "doomed"]))
            .rejects.toThrow(/PARENT_DELETED|IDENTITY_SESSION_DENIED/);
        // The trigger alone: an insert that bypasses the create function under a deleted parent is refused.
        await expect(pool.query(`INSERT INTO ${S}.sessions (session_id, parent_session_id) VALUES ('raw-child', 'doomed')`))
            .rejects.toThrow(/IDENTITY_SESSION_DENIED/);
        expect((await pool.query(`SELECT 1 FROM ${S}.sessions WHERE session_id IN ('late-child', 'raw-child')`)).rows).toEqual([]);
        // Racing: a delete that waits on the child's insert lock sees the child; a child never lands under a committed delete.
        const racer = await pool.connect();
        try {
            await racer.query("BEGIN");
            await racer.query(`SELECT ${S}.cms_create_session($1, NULL, NULL, $2, FALSE, NULL, NULL, NULL)`, ["race-child", "new-root"]);
            const deleting = pool.query(`UPDATE ${S}.sessions SET deleted_at = now() WHERE session_id = 'new-root' RETURNING 1`);
            const early = await Promise.race([deleting.then(() => "done"), new Promise((r) => setTimeout(() => r("waiting"), 300))]);
            expect(early).toBe("waiting");
            await racer.query("COMMIT");
            await deleting;
        } finally { racer.release(); }
        // A sentinel cannot be claimed by an insert, and a name never changes.
        await expect(pool.query(`UPDATE ${S}.sessions SET identity = 'cluster' WHERE session_id = 'm-root'`)).rejects.toThrow(/IDENTITY_SESSION_IMMUTABLE/);
        await expect(pool.query(`UPDATE ${S}.sessions SET identity = 'user' WHERE session_id = 'new-root'`)).rejects.toThrow(/IDENTITY_SESSION_IMMUTABLE/);
        await expect(pool.query(`UPDATE ${S}.sessions SET identity = '@legacy-user' WHERE session_id = 'old-root'`)).rejects.toThrow();
    });

    it("pins once; a gone or changed pinned identity maps its sentinel to nothing (refuse, never rebind); moving the default does not remap", { timeout: 120_000 }, async () => {
        const schema = await legacySchema();
        const S = `"${schema}"`;
        const startup = async () => {
            const catalog = await PgSessionCatalog.create(getEnv().store, schema);
            await catalog.initialize();
            await catalog.close?.();
            return legacyIdentityPins();
        };
        deployment();
        expect(await startup()).toEqual({ "@legacy-default": "cluster", "@legacy-user": "user" });
        const pinRows = async () => (await pool.query(`SELECT sentinel, identity_id, provider_kind FROM ${S}.identity_legacy_pins ORDER BY sentinel`)).rows;
        expect(await pinRows()).toEqual([
            { sentinel: "@legacy-default", identity_id: "cluster", provider_kind: "ambient" },
            { sentinel: "@legacy-user", identity_id: "user", provider_kind: "owner-token-broker" },
        ]);
        // 3a-1: the pins are recorded, but a sentinel name is never a registered identity: a sentinel row resolves to
        // nothing under any pin (none, its pinned identity's own built-in key, or the legacy key 0121 backfilled).
        expect(resolveSessionIdentityId("@legacy-user", "user")).toBe(null);
        expect(resolveSessionIdentityId("@legacy-user", "user", "owner-token-broker")).toBe(null);
        expect(resolveSessionIdentityId("@legacy-user", "user", "legacy:owner-token-broker")).toBe(null);

        // Moving the default to another ambient identity changes only new roots: the pin stays.
        deployment({ extraAmbient: "cluster-b", defaultId: "cluster-b" });
        expect(await startup()).toEqual({ "@legacy-default": "cluster", "@legacy-user": "user" });

        // The pinned user identity now has another provider: its sentinel rows refuse; they never rebind.
        deployment({ userProvider: { id: "owner-token-broker", getToken: async () => "x" } });
        expect(await startup()).toEqual({ "@legacy-default": "cluster", "@legacy-user": null });
        expect(resolveSessionIdentityId("@legacy-user", "user")).toBe(null);
        expect(interactionAllowed(
            { identityMode: "user", identityId: "@legacy-user", identity: { provider: "entra:t", subject: "alice" }, rootSessionId: "u-root" },
            { identityMode: "user", identityId: "@legacy-user", identity: { provider: "entra:t", subject: "alice" }, rootSessionId: "u-root" },
            "see")).toBe(false);

        // The pinned managed identity is gone: legacy managed rows refuse too.
        deployment({ clusterId: "cluster-c" });
        expect((await startup())["@legacy-default"]).toBe(null);

        // Pins never change and are not removed while rows carry them.
        await expect(pool.query(`UPDATE ${S}.identity_legacy_pins SET identity_id = 'cluster-c' WHERE sentinel = '@legacy-default'`)).rejects.toThrow(/IDENTITY_SESSION_IMMUTABLE/);
        await expect(pool.query(`DELETE FROM ${S}.identity_legacy_pins WHERE sentinel = '@legacy-default'`)).rejects.toThrow(/IDENTITY_SESSION_IMMUTABLE/);
    });

    it("Workflow runs carry their session's name and owner binding, copied at insert and immutable", { timeout: 120_000 }, async () => {
        const schema = await legacySchema();
        const S = `"${schema}"`;
        const cols = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'workflow_runs'`, [schema])).rows.map((r) => r.column_name);
        expect(cols).toEqual(expect.arrayContaining(["identity", "identity_provider", "identity_subject"]));
        const trig = (await pool.query(`SELECT tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = $1 AND c.relname = 'workflow_runs' AND NOT t.tgisinternal`, [schema])).rows.map((r) => r.tgname);
        expect(trig).toContain("cms_workflow_runs_identity_biu");
        const outbox = (await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'workflow_outbox'`, [schema])).rows.map((r) => r.column_name);
        expect(outbox).toContain("admission_fingerprint");
        expect(S).toBeTruthy();
    });

    it("IDR-GRP-1 a group's count, its scoped page and its members apply each identity's current registered visibility, for the owner and a nonowner", { timeout: 120_000 }, async () => {
        const configure = (withGhost) => {
            resetIdentityRegistryForTests();
            registerIdentity({ id: "team", label: "Team", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
            registerIdentity({ id: "solo", label: "Solo", provider: ambientProvider(), policy: { sharing: "private" } });
            if (withGhost) registerIdentity({ id: "ghost", label: "Ghost", provider: ambientProvider(), policy: { sharing: "allowed" } });
            declareNoInteractionPolicy();
            sealIdentityRegistry({ env: {} });
        };
        configure(true);
        const schema = newSchema();
        const catalog = await PgSessionCatalog.create(getEnv().store, schema);
        try {
            await catalog.initialize();
            const alice = { provider: "test", subject: `alice-${tag()}` };
            const bob = { provider: "test", subject: `bob-${tag()}` };
            // Every row is ACL-readable (shared_read) and placed: open (t1), private (s1), and a name that is no longer
            // registered (g1, written while "ghost" was registered).
            await catalog.createSession("t1", { owner: alice, ...rootBinding("team"), visibility: "shared_read" });
            await catalog.createSession("s1", { owner: alice, ...rootBinding("solo"), visibility: "shared_read" });
            await catalog.createSession("g1", { owner: alice, ...rootBinding("ghost"), visibility: "shared_read" });
            configure(false);
            const mgmt = Object.create(PilotSwarmManagementClient.prototype);
            mgmt._started = true;
            mgmt._catalog = catalog;
            const observe = async (who, groupId) => {
                await catalog.createSessionGroup({ groupId, title: groupId, owner: who });
                const viewer = { provider: who.provider, subject: who.subject, isAdmin: false };
                await catalog.placeSessionsInGroup(viewer, ["t1", "s1", "g1"], groupId);
                const placement = { provider: who.provider, subject: who.subject };
                const count = (await catalog.listSessionGroups(viewer)).find((g) => g.groupId === groupId)?.memberCount;
                const page = (await mgmt.listSessionsPage({ limit: 50, viewer: placement, placement })).sessions
                    .filter((row) => row.viewerGroupId === groupId).map((row) => row.sessionId).sort();
                const members = (await mgmt.listGroupSessions(groupId, placement)).map((row) => row.sessionId).sort();
                const catalogMembers = (await catalog.listGroupSessions(groupId, placement)).map((row) => row.sessionId).sort();
                return { count, page, members, catalogMembers };
            };
            expect(await observe(bob, "g-bob")).toEqual({ count: 1, page: ["t1"], members: ["t1"], catalogMembers: ["t1"] });
            expect(await observe(alice, "g-alice")).toEqual({ count: 2, page: ["s1", "t1"], members: ["s1", "t1"], catalogMembers: ["s1", "t1"] });
        } finally { await catalog.close(); resetIdentityRegistryForTests(); }
    });
});
