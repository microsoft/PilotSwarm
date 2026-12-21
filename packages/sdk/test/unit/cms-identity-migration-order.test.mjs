/**
 * Run-as-me's identity migrations (0113-0116) run on every deployment, so their place in the CMS migration list is
 * part of everyone's schema. Static checks of the migration list and its SQL, no database:
 *
 * 1. The identity migrations are one contiguous block of consecutive versions, numbered directly after the last core
 *    migration before them (main's 0110 when the block was placed; main's 0111 since the merge of main f4e27c69d; main's 0112 since the merge of main 770919024).
 * 2. 0113 rewrites cms_list_session_groups (both overloads), cms_list_group_sessions and cms_place_sessions_in_group so
 *    they filter identity sessions, and adds cms_session_incarnation_bu. No migration after 0113 may redefine one of
 *    them without the identity filter: a core body merged from main after the block would otherwise list identity
 *    sessions again. Every later CREATE of one of these functions must carry the filter, a later DROP must recreate it
 *    in the same migration, and the last definition of each overload must be filtered.
 *
 * The check is shown not to be vacuous: main's own bodies (the last definitions before 0113) fail it.
 *
 * Run: node --test test/unit/cms-identity-migration-order.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import { CMS_MIGRATIONS } from "../../dist/cms-migrations.js";

const SCHEMA = "order_check";
const migrations = CMS_MIGRATIONS(SCHEMA);
const IDENTITY = ["0113:identity_sessions", "0114:identity_signin_pending", "0115:identity_token_stop", "0116:identity_runasme_eligibility", "0117:identity_names", "0118:identity_sharing", "0119:identity_sharing_create", "0120:identity_bind_context"];
const LAST_CORE_BEFORE_IDENTITY = "0112:webhooks";
const label = (m) => `${m.version}:${m.name}`;
const sqlOf = (m) => (m.sql ?? (m.steps ?? []).join(";\n"));

/** Each guarded overload (name/arity) and the markers of its identity filter. */
const GUARDED = {
    // 0117 states cms_is_identity_session() set-based: the root row's identity_mode = 'user', read in the query.
    // 0117 adds: a listed row needs a canonical root that exists under the same identity name.
    "cms_list_session_groups/0": [/identity_mode\s*=\s*'default'/, /cms_is_identity_session\s*\(|rr\.identity\s*=\s*sess\.identity/],
    "cms_list_session_groups/3": [/identity_mode\s*=\s*'default'/, /cms_is_identity_session\s*\(|ir\.identity_mode\s*=\s*'user'/, /identity_mode\s*=\s*'user'/],
    "cms_list_group_sessions/3": [/identity_mode\s+IS\s+(NOT\s+)?DISTINCT\s+FROM\s+'default'/i, /identity_mode\s*=\s*'user'/],
    "cms_place_sessions_in_group/5": [/identity_mode\s*=\s*'default'/, /identity_mode\s*=\s*'user'/],
    "cms_session_incarnation_bu/0": [/IDENTITY_SESSION_IMMUTABLE/, /NEW\.incarnation\s+IS\s+DISTINCT\s+FROM\s+OLD\.incarnation/i],
};
const GUARDED_NAMES = [...new Set(Object.keys(GUARDED).map((key) => key.split("/")[0]))];

/** The text between the parenthesis at `open` and its match. */
function parenthesized(sql, open) {
    let depth = 0;
    for (let i = open; i < sql.length; i++) {
        if (sql[i] === "(") depth++;
        else if (sql[i] === ")" && --depth === 0) return { text: sql.slice(open + 1, i), end: i + 1 };
    }
    throw new Error("unbalanced parentheses");
}

function arity(params) {
    if (!params.trim()) return 0;
    let depth = 0;
    let count = 1;
    for (const ch of params) {
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        else if (ch === "," && depth === 0) count++;
    }
    return count;
}

/** Every CREATE [OR REPLACE] FUNCTION of a guarded name in `sql`: its overload key and its body. */
function guardedDefinitions(sql) {
    const out = [];
    const re = new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+[^\\s(]*?\\.?"?(${GUARDED_NAMES.join("|")})"?\\s*\\(`, "gi");
    for (const match of sql.matchAll(re)) {
        const { text, end } = parenthesized(sql, match.index + match[0].length - 1);
        const tag = /\bAS\s+(\$[A-Za-z0-9_]*\$)/i.exec(sql.slice(end));
        assert.ok(tag, `${match[1]}: no dollar-quoted body`);
        const bodyStart = end + tag.index + tag[0].length;
        const bodyEnd = sql.indexOf(tag[1], bodyStart);
        assert.ok(bodyEnd > bodyStart, `${match[1]}: unterminated body`);
        out.push({ key: `${match[1].toLowerCase()}/${arity(text)}`, body: sql.slice(bodyStart, bodyEnd) });
    }
    return out;
}

/** The guarded names `sql` drops. */
function guardedDrops(sql) {
    const re = new RegExp(`DROP\\s+FUNCTION\\s+(?:IF\\s+EXISTS\\s+)?[^\\s(;]*?\\.?"?(${GUARDED_NAMES.join("|")})"?\\b`, "gi");
    return [...sql.matchAll(re)].map((m) => m[1].toLowerCase());
}

const filtered = (key, body) => GUARDED[key].every((marker) => marker.test(body));

test("the identity migrations are one block of consecutive versions directly after main's last core migration", () => {
    const labels = migrations.map(label);
    const first = labels.indexOf(IDENTITY[0]);
    assert.ok(first > 0, "0113:identity_sessions is registered");
    assert.deepEqual(labels.slice(first, first + IDENTITY.length), IDENTITY, "the identity migrations are contiguous and in order");
    assert.equal(labels[first - 1], LAST_CORE_BEFORE_IDENTITY,
        "the identity block follows main's last core migration; after a main merge adds core migrations, renumber the block after them");
    const versions = migrations.slice(first - 1, first + IDENTITY.length).map((m) => Number(m.version));
    versions.forEach((v, i) => { if (i > 0) assert.equal(v, versions[i - 1] + 1, `version ${v} follows ${versions[i - 1]} with no gap`); });
    for (const m of migrations) {
        if (IDENTITY.includes(label(m))) continue;
        if (m.version > "0112" && m.version < "0121") assert.fail(`core migration ${label(m)} sits inside the identity block`);
    }
});

test("0113 defines every guarded function with its identity filter", () => {
    const defs = guardedDefinitions(sqlOf(migrations.find((m) => m.version === "0113")));
    assert.deepEqual(defs.map((d) => d.key).sort(), Object.keys(GUARDED).sort(), "0113 defines each guarded overload once");
    for (const d of defs) assert.ok(filtered(d.key, d.body), `0113's ${d.key} carries the identity filter`);
});

test("no migration after 0113 redefines or drops a guarded function without the identity filter", () => {
    const last = new Map();
    for (const m of migrations) {
        const sql = sqlOf(m);
        const defs = guardedDefinitions(sql);
        for (const d of defs) {
            last.set(d.key, { version: m.version, body: d.body });
            if (m.version > "0113") {
                assert.ok(GUARDED[d.key], `${label(m)} defines ${d.key}, an overload the identity filter does not cover`);
                assert.ok(filtered(d.key, d.body), `${label(m)} redefines ${d.key} without the identity filter of 0113`);
            }
        }
        if (m.version > "0113") {
            for (const name of guardedDrops(sql)) {
                assert.ok(defs.some((d) => d.key.startsWith(`${name}/`)), `${label(m)} drops ${name} without recreating it with the identity filter`);
            }
        }
    }
    for (const key of Object.keys(GUARDED)) {
        const final = last.get(key);
        assert.ok(final, `${key} is defined`);
        assert.ok(final.version >= "0113" && filtered(key, final.body), `the last definition of ${key} (${final.version}) carries the identity filter`);
    }
});

test("the check is not vacuous: main's bodies, before 0113, fail it", () => {
    const lastCore = new Map();
    for (const m of migrations) {
        if (m.version >= "0113") break;
        for (const d of guardedDefinitions(sqlOf(m))) lastCore.set(d.key, d);
    }
    for (const key of ["cms_list_session_groups/0", "cms_list_session_groups/3", "cms_list_group_sessions/3", "cms_place_sessions_in_group/5"]) {
        const d = lastCore.get(key);
        assert.ok(d, `main defines ${key} before 0113`);
        assert.equal(filtered(key, d.body), false, `main's ${key} has no identity filter, so a core redefinition after 0113 would be caught`);
    }
    // A later core migration carrying main's body is refused by the same rule.
    const replay = `CREATE OR REPLACE FUNCTION "${SCHEMA}".cms_list_group_sessions(p TEXT, a TEXT DEFAULT NULL, b TEXT DEFAULT NULL)
RETURNS TABLE (x TEXT) AS $$${lastCore.get("cms_list_group_sessions/3").body}$$ LANGUAGE plpgsql;`;
    const [d] = guardedDefinitions(replay);
    assert.equal(d.key, "cms_list_group_sessions/3");
    assert.equal(filtered(d.key, d.body), false);
});
