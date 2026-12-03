/**
 * WO-SEC-17 — the database is the boundary (failing-first, no database).
 *
 * - U1: facts migrations 0023 and 0024: the stored deployment binding
 *   (facts_identity_deployment, admin-only facts_identity_set_deployment), gated routines that
 *   derive pin / flag / catalog from it, base tables and legacy entry points revoked from the
 *   runtime role, the maintenance-only no-argument reconcile, the restore-generation TODO kept,
 *   and the "never held identity data" classification (UNCLASSIFIED counts as held).
 * - U2: every PgFactStore facts operation calls a gated routine (facts_gated_*), never a legacy
 *   entry point or a base table.
 * - U3: the new refusal codes are exported.
 * - U4: separate migration credentials resolve from PILOTSWARM_FACTS_MIGRATION_DATABASE_URL and
 *   PILOTSWARM_CMS_MIGRATION_DATABASE_URL; CMS migration 0110 creates pilotswarm_cms_runtime.
 * - U5: the identity CLI offers set-deployment, classify-never-held and reconcile.
 * - U6: the runbook installs the new pin on an isolated reconciler before the reconcile.
 *
 * Run: node --test test/unit/identity-facts-sec17.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as identity from "../../dist/identity-sessions.js";
import * as factsMigrations from "../../dist/facts-migrations.js";
import * as cmsMigrations from "../../dist/cms-migrations.js";
import { resolveStorageConfig } from "../../dist/storage-config.js";
import { PgFactStore } from "../../dist/facts-store.js";

const X = "fx_sec17";
const S = `"${X}"`;
const RUNTIME_ROLE = "pilotswarm_identity_runtime";
const NO_TIMER = Object.freeze({ identityRetryBaseMs: 600_000, identityRetryMaxMs: 600_000, identityPollMs: 600_000 });
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const read = (p) => { try { return readFileSync(ROOT + p, "utf8"); } catch { return ""; } };
const migration = (v) => factsMigrations.FACTS_MIGRATIONS(X).find((m) => m.version === v)?.sql ?? "";

test("SEC17-U1a facts 0023: stored deployment binding, gated routines, runtime revoked from base tables", () => {
    const sql = migration("0023");
    assert.ok(sql, "facts migration 0023 exists");
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${S}\\.facts_identity_deployment`), "the deployment binding");
    assert.match(sql, new RegExp(`FUNCTION ${S}\\.facts_identity_set_deployment\\(`), "set by the maintenance role");
    assert.match(sql, /IDENTITY_FACTS_DEPLOYMENT_UNSET/);
    assert.match(sql, /IDENTITY_FACTS_DEPLOYMENT_MISMATCH/);
    assert.match(sql, new RegExp(`FUNCTION ${S}\\.facts_gated_read_facts\\(`), "a gated read routine");
    assert.match(sql, new RegExp(`FUNCTION ${S}\\.facts_identity_reconcile_and_mark\\(\\s*\\)`), "the no-argument maintenance reconcile");
    assert.match(sql, new RegExp(`REVOKE ALL ON ${S}\\.facts FROM ${RUNTIME_ROLE}`), "facts base table revoked");
    assert.match(sql, new RegExp(`REVOKE ALL ON ${S}\\.facts_identity_tombstones FROM ${RUNTIME_ROLE}`), "tombstones revoked");
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${S}\\.facts_identity_gate\\([^)]*\\) FROM [^;]*${RUNTIME_ROLE}`), "caller-argument gate revoked");
    assert.match(sql, /TODO[^\n]*restore[- ]generation/i, "the restore-generation counter stays a TODO");
    assert.doesNotMatch(sql, /identity_unheld_open/, "no session setting can open the gate");
});

test("SEC17-U1b facts 0024: unclassified counts as held until classified never held", () => {
    const sql = migration("0024");
    assert.ok(sql, "facts migration 0024 exists");
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${S}\\.facts_identity_classification`));
    assert.match(sql, new RegExp(`FUNCTION ${S}\\.facts_identity_classify_never_held\\(\\s*\\)`));
    assert.match(sql, /IDENTITY_FACTS_STORE_UNCLASSIFIED/);
    assert.equal(factsMigrations.FACTS_MIGRATIONS(X).at(-1)?.version >= "0024", true, "0024 or later is last");
});

test("SEC17-U2 every facts operation calls a gated routine", async (t) => {
    const store = await PgFactStore.create("postgres://u:p@127.0.0.1:1/none", X, { cmsSchema: "cms_sec17", ...NO_TIMER });
    await store.pool.end().catch(() => {});
    const calls = [];
    store.pool = {
        async connect() { return { query: async () => ({ rows: [] }), release() {} }; },
        async query(sql) { calls.push(String(sql)); return { rows: [{ committed: 0, deleted_count: 0, purged: 0, affected: 0, skipped: 0, total: 0 }] }; },
        async end() {},
    };
    t.after(() => store.close().catch(() => {}));
    const ops = [
        () => store.readFacts({ keyPattern: "k/%", limit: 10 }, { unrestricted: true }),
        () => store.storeFact({ key: "k/1", value: 1, shared: true }),
        () => store.deleteFact({ key: "k/1", shared: true }),
        () => store.deleteSessionFactsForSession("s1"),
        () => store.purgeExpiredFacts(60, 10),
    ];
    for (const op of ops) {
        calls.length = 0;
        await op().catch(() => {});
        const factsCalls = calls.filter((s) => /facts_(read|store|delete|purge|gated)_/.test(s));
        assert.ok(factsCalls.length > 0, `a facts statement was issued: ${op}`);
        for (const s of factsCalls) assert.match(s, /\.facts_gated_/, `gated routine only: ${s.slice(0, 120)}`);
    }
});

test("SEC17-U3 the new refusal codes are exported", () => {
    assert.equal(identity.IDENTITY_FACTS_DEPLOYMENT_UNSET, "IDENTITY_FACTS_DEPLOYMENT_UNSET");
    assert.equal(identity.IDENTITY_FACTS_DEPLOYMENT_MISMATCH, "IDENTITY_FACTS_DEPLOYMENT_MISMATCH");
    assert.equal(identity.IDENTITY_FACTS_STORE_UNCLASSIFIED, "IDENTITY_FACTS_STORE_UNCLASSIFIED");
    assert.equal(identity.IDENTITY_CMS_ROLE_PRIVILEGED, "IDENTITY_CMS_ROLE_PRIVILEGED");
});

test("SEC17-U4 separate migration credentials and the CMS runtime role", () => {
    const cfg = resolveStorageConfig({ env: {
        DATABASE_URL: "postgres://rt@h/db",
        PILOTSWARM_FACTS_MIGRATION_DATABASE_URL: "postgres://mig-f@h/db",
        PILOTSWARM_CMS_MIGRATION_DATABASE_URL: "postgres://mig-c@h/db",
    } });
    assert.equal(cfg.runtime.factsMigrationUrl, "postgres://mig-f@h/db");
    assert.equal(cfg.runtime.cmsMigrationUrl, "postgres://mig-c@h/db");
    const list = cmsMigrations.CMS_MIGRATIONS("cms_sec17");
    const m = list.find((x) => x.version === "0110");
    assert.ok(m, "CMS migration 0110 exists");
    assert.match(m.sql, /CREATE ROLE pilotswarm_cms_runtime NOLOGIN/);
});

test("SEC17-U5 the identity CLI offers set-deployment, classify-never-held and reconcile", () => {
    const cli = read("packages/app/cli/src/identity-cli.js");
    for (const cmd of ["set-deployment", "classify-never-held", "reconcile"]) {
        assert.match(cli, new RegExp(`"${cmd}"`), `command ${cmd}`);
    }
});

test("SEC17-U6 the runbook pins an isolated reconciler before reconciling", () => {
    const doc = read("docs/developer/deploy/identity-store-rotation.md");
    const pinAt = doc.search(/isolated reconciler/i);
    const reconcileAt = doc.search(/pilotswarm identity reconcile/);
    assert.ok(pinAt >= 0, "the runbook names the isolated reconciler");
    assert.ok(reconcileAt > pinAt, "the isolated reconciler is pinned before the reconcile");
    assert.match(doc, /set-deployment/);
    assert.match(doc, /classify-never-held/);
});
