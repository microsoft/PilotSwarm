/**
 * ASME-DELEAK commit 4, static checks (no database):
 *
 * 1. Main's migrations: CMS_MIGRATIONS through 0125 are main's, version, name and SQL, as main 87d742636 builds them
 *    (fixture main-0125-migrations.json, generated from main's own build; see its "source").
 * 2. The identity migrations are exactly 0127 logical_identities, 0128 identity_token_store, 0129 identity_eligibility, and
 *    a recorded identity version with another name is mixed history.
 * 3. The compatibility default of the main upgrade: only the registry's default, only when it is on the built-in ambient
 *    provider, not owner-bound and shareable. No other identity is ever chosen.
 * 4. 0127's SQL binds existing rows only to that default and the "ambient" pin; it holds no session mode, sentinel,
 *    legacy key or custom key.
 *
 * Run: node --test test/unit/cms-identity-migrations.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { CMS_MIGRATIONS, IDENTITY_MIGRATIONS, MAIN_LAST_MIGRATION, mixedIdentityHistory } from "../../dist/cms-migrations.js";
import { STORE_READER_GENERATION } from "../../dist/index.js";
import { identityUpgradeDefault } from "../../dist/identity-upgrade.js";
import {
    ambientProvider, declareNoInteractionPolicy, identityRegistry, ownerTokenBrokerProvider, registerIdentity,
    resetIdentityRegistryForTests, sealIdentityRegistry,
} from "../../dist/identity-registry.js";

const FIXTURE = JSON.parse(readFileSync(new URL("../fixtures/main-0125-migrations.json", import.meta.url), "utf8"));
const sha = (text) => createHash("sha256").update(text).digest("hex");
const bodyOf = (m) => (typeof m.sql === "string" ? m.sql : JSON.stringify(m.steps));

test("CMS_MIGRATIONS through 0125 are main's: same versions, names and SQL as main's own build", () => {
    const main = CMS_MIGRATIONS(FIXTURE.schema).filter((m) => m.version <= MAIN_LAST_MIGRATION);
    assert.equal(MAIN_LAST_MIGRATION, "0125");
    assert.deepEqual(main.map((m) => ({ version: m.version, name: m.name, sha256: sha(bodyOf(m)) })), FIXTURE.migrations);
    assert.equal(FIXTURE.migrations.at(-1).version, "0125");
});

test("after main's last migration: the reader floor 0126, then the identity migrations 0127-0131 with their final names", () => {
    const all = CMS_MIGRATIONS("x");
    const after = all.filter((m) => m.version > MAIN_LAST_MIGRATION).map((m) => [m.version, m.name]);
    assert.deepEqual(after, [["0126", "reader_floor"], ["0127", "logical_identities"], ["0128", "identity_token_store"], ["0129", "identity_eligibility"], ["0130", "identity_sharing_levels"], ["0131", "identity_sandbox_guard"]]);
    assert.deepEqual(IDENTITY_MIGRATIONS.map((e) => [...e]), after);
    for (const m of all.filter((x) => x.version > MAIN_LAST_MIGRATION)) assert.equal(typeof m.sql, "string", `${m.version} is one transaction`);
});

test("a recorded identity version with another name is mixed history; main's history and this build's are not", () => {
    const main = CMS_MIGRATIONS("x").filter((m) => m.version <= MAIN_LAST_MIGRATION).map((m) => ({ version: m.version, name: m.name }));
    assert.deepEqual(mixedIdentityHistory(main), []);
    assert.deepEqual(mixedIdentityHistory([...main, { version: "0126", name: "reader_floor" }]), []);
    assert.deepEqual(mixedIdentityHistory([...main, { version: "0126", name: "reader_floor" }, { version: "0127", name: "logical_identities" }, { version: "0128", name: "identity_token_store" }]), []);
    assert.deepEqual(mixedIdentityHistory([...main, { version: "0126", name: "identity_sessions" }]), ["0126:identity_sessions"]);
    assert.deepEqual(mixedIdentityHistory([...main, { version: "0131", name: "identity_binding" }]), ["0131:identity_binding"]);
    assert.deepEqual(mixedIdentityHistory([...main, { version: "0129", name: "logical_identities" }]), ["0129:logical_identities"]);
    // An interim build used numbers that main uses now.
    assert.deepEqual(mixedIdentityHistory(main.map((m) => (m.version === "0115" ? { ...m, name: "logical_identities" } : m))), ["0115:logical_identities"]);
    assert.deepEqual(mixedIdentityHistory([...main, { version: "0114", name: "reader_floor" }]), ["0114:reader_floor"]);
});

const fake = (identity) => ({ defaultIdentity: () => identity });
const ambient = { provider: ambientProvider(), providerKind: "ambient" };

test("the compatibility default: the registry's default only when ambient, not owner-bound and shareable", () => {
    assert.deepEqual(identityUpgradeDefault(fake({ id: "default", ...ambient, ownerBound: false, sharing: "allowed" })), { identity: "default" });
    assert.deepEqual(identityUpgradeDefault(fake({ id: "cluster", ...ambient, ownerBound: false, sharing: "allowed" })), { identity: "cluster" });
    const refused = [
        [null, /no default identity/],
        [{ id: "Bad Name", ...ambient, ownerBound: false, sharing: "allowed" }, /no default identity/],
        [{ id: "as-me", provider: ownerTokenBrokerProvider(), providerKind: "owner-token-broker", ownerBound: true, sharing: "private" }, /as-me is not on the built-in ambient provider/],
        [{ id: "custom", provider: { id: "c", getToken: async () => "t" }, providerKind: "custom", ownerBound: false, sharing: "allowed" }, /custom uses a custom provider/],
        [{ id: "private", ...ambient, ownerBound: false, sharing: "private" }, /private is not shareable/],
        [{ id: "bound", ...ambient, ownerBound: true, sharing: "private" }, /bound is owner-bound/],
        // The provider object decides, not a providerKind field beside it.
        [{ id: "spoof", provider: { id: "ambient", getToken: async () => "t" }, providerKind: "ambient", ownerBound: false, sharing: "allowed" }, /spoof uses a custom provider/],
    ];
    for (const [identity, reason] of refused) {
        const answer = identityUpgradeDefault(fake(identity));
        assert.equal("identity" in answer, false, JSON.stringify(identity));
        assert.match(answer.refused, reason);
    }
    assert.match(identityUpgradeDefault({ defaultIdentity: () => { throw new Error("unsealed"); } }).refused, /no default identity/);
});

test("the compatibility default never widens prior authority: wider features or session refused; a visible tool run as an owner-bound or non-ambient identity refused", () => {
    const base = { id: "default", ...ambient, ownerBound: false, sharing: "allowed" };
    const others = new Map([
        ["as-me", { id: "as-me", ownerBound: true, providerKind: "owner-token-broker" }],
        ["cluster", { id: "cluster", ownerBound: false, providerKind: "ambient" }],
        ["shadow", { id: "shadow", ownerBound: false, providerKind: "custom" }],
    ]);
    const registry = (identity) => ({ defaultIdentity: () => identity, get: (id) => (id === identity.id ? identity : others.get(id) ?? null) });
    const row = (binding, runAs, visibleTo) => ({ binding, origin: binding.split(":")[0], name: binding, runAs, visibleTo, source: "declared" });
    // Prior or narrower values pass; a value outside both is refused (the schema admits none, checked again).
    assert.deepEqual(identityUpgradeDefault(registry({ ...base, features: { workflows: false, canvas: true, canvasScripts: false, canvasActions: false, canvasKv: true, canvasApps: true, facts: "off" } })), { identity: "default" });
    assert.match(identityUpgradeDefault(registry({ ...base, features: { workflows: "always", canvas: true, canvasScripts: true, canvasActions: true, canvasKv: true, canvasApps: true, facts: "on" } })).refused,
        /declares features wider than a session had before identities \(workflows\)/);
    assert.match(identityUpgradeDefault(registry({ ...base, session: { nativeSubagents: true, customAgents: true, fileHooks: true, teardownResume: true, skills: "all", workflowBinding: true, agents: "any" } })).refused,
        /session policy wider than the regular session \(skills\)/);
    // Tools: inherit, the default itself, another ambient identity, or a row the default cannot see: allowed.
    const fine = [
        row("tool:a", { kind: "inherit" }, ["default"]),
        row("builtin:view", { kind: "exact", id: "default" }, ["default"]),
        row("tool:b", { kind: "exact", id: "cluster" }, ["default"]),
        row("tool:c", { kind: "exact", id: "as-me" }, ["as-me"]),
    ];
    assert.deepEqual(identityUpgradeDefault(registry(base), { tools: fine }), { identity: "default" });
    for (const [rows, reason] of [
        [[row("tool:own", { kind: "exact", id: "as-me" }, ["default", "as-me"])], /can call tool:own as as-me/],
        [[row("mcp:s/m", { kind: "exact", id: "as-me" }, ["default"])], /can call mcp:s\/m as as-me/],
        [[row("tool:shadow", { kind: "exact", id: "shadow" }, ["default"])], /can call tool:shadow as shadow/],
        [[row("tool:gone", { kind: "exact", id: "unregistered" }, ["default"])], /can call tool:gone as unregistered/],
    ]) {
        const answer = identityUpgradeDefault(registry(base), { tools: [...fine, ...rows] });
        assert.equal(answer.identity, undefined);
        assert.match(answer.refused, reason);
    }
});

test("the compatibility default from sealed registries: implicit gives default; another ambient identity is never chosen", () => {
    try {
        resetIdentityRegistryForTests();
        sealIdentityRegistry();
        assert.deepEqual(identityUpgradeDefault(identityRegistry()), { identity: "default" });

        resetIdentityRegistryForTests();
        registerIdentity({ id: "as-me", label: "As Me", provider: ownerTokenBrokerProvider(), default: true, policy: { ownerBound: true, sharing: "private" } });
        registerIdentity({ id: "cluster", label: "Cluster", provider: ambientProvider() });
        declareNoInteractionPolicy();
        sealIdentityRegistry();
        assert.match(identityUpgradeDefault(identityRegistry()).refused, /as-me is not on the built-in ambient provider/);
    } finally {
        resetIdentityRegistryForTests();
    }
});

test("0127 binds existing rows only to the supplied default and the ambient pin; no mode, sentinel, legacy or custom key", () => {
    const sql0126 = (upgrade) => CMS_MIGRATIONS("x", { identityUpgrade: upgrade }).find((m) => m.version === "0127").sql;
    assert.match(sql0126({ identity: "default" }), /v_default\s+TEXT := 'default';/);
    assert.match(sql0126({ identity: "cluster" }), /v_default\s+TEXT := 'cluster';/);
    for (const upgrade of [undefined, null, { refused: "the default identity as-me is owner-bound" }, { identity: "x'; DROP TABLE y; --" }, { identity: "Default" }]) {
        const sql = sql0126(upgrade);
        assert.match(sql, /v_default\s+TEXT := NULL;/, JSON.stringify(upgrade));
        assert.doesNotMatch(sql, /DROP TABLE y/);
    }
    assert.match(sql0126({ refused: "the default identity as-me is owner-bound" }), /v_refusal\s+TEXT := 'the default identity as-me is owner-bound';/);
    for (const m of CMS_MIGRATIONS("x", { identityUpgrade: { identity: "default" } }).filter((x) => x.version > MAIN_LAST_MIGRATION)) {
        assert.doesNotMatch(m.sql, /identity_mode/, `${m.version} holds no session mode`);
        assert.doesNotMatch(m.sql, /@legacy|legacy:|custom:|identity_legacy_pins/, `${m.version} holds no sentinel, legacy or custom key`);
    }
    const sql = sql0126({ identity: "default" });
    assert.match(sql, /DEFAULT %L',\s*'x', v_default, 'ambient'\)/);
    assert.match(sql, /ALTER COLUMN identity DROP DEFAULT, ALTER COLUMN identity_binding DROP DEFAULT/);
    assert.match(sql, /identity_binding IN \('ambient', 'owner-token-broker'\)/);
});

test("0126 reader_floor: one row at generation 2, never lowered or removed; 0127 proves main's history followed by it", () => {
    const all = CMS_MIGRATIONS("rf");
    const floor = all.find((m) => m.version === "0126");
    assert.equal(STORE_READER_GENERATION, 2);
    assert.match(floor.sql, /CREATE TABLE IF NOT EXISTS "rf"\.store_reader_floor/);
    assert.match(floor.sql, /VALUES \(1, 2, 'pilotswarm [^']+'\)/);
    assert.match(floor.sql, /GREATEST\(f\.min_reader_generation, EXCLUDED\.min_reader_generation\)/);
    assert.match(floor.sql, /BEFORE UPDATE OR DELETE ON "rf"\.store_reader_floor/);
    assert.doesNotMatch(floor.sql, /identity/i, "the reader floor touches no identity object");
    const proof = all.find((m) => m.version === "0127").sql;
    assert.match(proof, /\('0125', 'extension_storage'\),\s*\('0126', 'reader_floor'\)/, "0127 proves main's history then the reader floor");
});

