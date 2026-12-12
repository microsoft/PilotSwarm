/**
 * The owner's own audit of the calls made as them, read back per session tree.
 *
 * listCalls(owner, { rootSessionId, limit }) answers only that owner's rows of that tree, newest first, at most
 * `limit` rows (default 200, never more than 500). The Postgres store names the owner in its own predicates as well
 * as through row security, since a login that bypasses row security would otherwise read every owner's rows.
 * identityToolCallView(row) is the only shape a person sees: times, tool, the target host, the resource key, the
 * outcome and the Workflow step. Never the URL path or query, the call id, the owner or any other id. The
 * management client reads the table through the catalog and fails closed when the catalog has none.
 * Synthetic values only.
 *
 * Run (after npm run build): node --test test/unit/identity-tool-audit-list.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";

const loadAudit = () => import("../../dist/identity-tool-audit.js");
const loadMgmt = () => import("../../dist/management-client.js");

const ALICE = Object.freeze({ provider: "entra", subject: "oid-alice" });
const BOB = Object.freeze({ provider: "entra", subject: "oid-bob" });
const VIEW_KEYS = ["endedAt", "host", "outcome", "resource", "startedAt", "step", "tool"];

/** A memory store holding `n` rows of alice's tree root-a (one a second apart), plus rows of another tree and of bob. */
async function seeded(n = 3) {
    const { createMemoryIdentityToolCallStore } = await loadAudit();
    const store = createMemoryIdentityToolCallStore();
    const base = Date.UTC(2026, 11, 3, 17, 0, 0);
    const add = async (record, at) => {
        const id = await store.recordAttempt({ outcome: "ok", tool: "example_rest", resource: "example-api", ...record });
        store.calls.find((c) => c.callId === id).startedAt = new Date(base + at * 1000).toISOString();
        return id;
    };
    const ids = [];
    for (let i = 0; i < n; i += 1) {
        ids.push(await add({ owner: ALICE, rootSessionId: "root-a", sessionId: i % 2 ? "child-a" : "root-a", tool: `tool_${i}` }, i));
    }
    await add({ owner: ALICE, rootSessionId: "root-b", sessionId: "root-b", tool: "other_tree" }, n + 1);
    await add({ owner: BOB, rootSessionId: "root-a", sessionId: "root-a", tool: "bob_tool" }, n + 2);
    await add({ owner: null, rootSessionId: "root-a", sessionId: "root-a", tool: "no_owner", outcome: "IDENTITY_TOOL_FAILED" }, n + 3);
    return { store, ids };
}

test("listCalls with rootSessionId answers only that owner's rows of that tree, newest first", async () => {
    const { store, ids } = await seeded(3);
    const rows = await store.listCalls(ALICE, { rootSessionId: "root-a" });
    assert.deepEqual(rows.map((r) => r.tool), ["tool_2", "tool_1", "tool_0"]);
    assert.deepEqual(rows.map((r) => r.callId), [...ids].reverse());
    for (const row of rows) {
        assert.deepEqual(row.owner, ALICE);
        assert.equal(row.rootSessionId, "root-a");
    }
    assert.deepEqual((await store.listCalls(BOB, { rootSessionId: "root-a" })).map((r) => r.tool), ["bob_tool"]);
    assert.deepEqual((await store.listCalls(ALICE, { rootSessionId: "root-b" })).map((r) => r.tool), ["other_tree"]);
    assert.deepEqual(await store.listCalls(ALICE, { rootSessionId: "root-none" }), []);
    // The child's own calls are part of the tree; a session filter still narrows it.
    assert.deepEqual((await store.listCalls(ALICE, { rootSessionId: "root-a", sessionId: "child-a" })).map((r) => r.tool), ["tool_1"]);
});

test("listCalls is capped: limit is honored, the default is 200 and no read returns more than 500", async () => {
    const { store } = await seeded(520);
    assert.deepEqual((await store.listCalls(ALICE, { rootSessionId: "root-a", limit: 2 })).map((r) => r.tool), ["tool_519", "tool_518"]);
    assert.equal((await store.listCalls(ALICE, { rootSessionId: "root-a" })).length, 200);
    assert.equal((await store.listCalls(ALICE, { rootSessionId: "root-a", limit: 10_000 })).length, 500);
    for (const bad of [0, -1, 1.5, Number.NaN, "7", null]) {
        assert.equal((await store.listCalls(ALICE, { rootSessionId: "root-a", limit: bad })).length, 200, `limit ${String(bad)}`);
    }
});

test("the Postgres read names the owner itself, filters by tree, orders newest first and is bounded", async () => {
    const { createPgIdentityToolCallStore } = await loadAudit();
    const queries = [];
    const client = {
        query: async (sql, params) => { queries.push({ sql: String(sql), params: params ?? [] }); return { rows: [] }; },
        release: () => {},
    };
    const store = createPgIdentityToolCallStore({ pool: { connect: async () => client, query: client.query }, schema: "ps" });
    assert.deepEqual(await store.listCalls(ALICE, { rootSessionId: "root-a", limit: 1000 }), []);
    const select = queries.find((q) => /SELECT\s+call_id/i.test(q.sql));
    assert.ok(select, "one SELECT of the audit rows");
    const sql = select.sql.replace(/\s+/g, " ");
    // Row security is bypassed by a superuser or BYPASSRLS login: the owner is a predicate of the query too.
    const provider = sql.match(/owner_provider = \$(\d+)/);
    const subject = sql.match(/owner_subject = \$(\d+)/);
    assert.ok(provider && subject, `owner predicates in: ${sql}`);
    assert.equal(select.params[Number(provider[1]) - 1], ALICE.provider);
    assert.equal(select.params[Number(subject[1]) - 1], ALICE.subject);
    const root = sql.match(/root_session_id = \$(\d+)/);
    assert.ok(root, `root filter in: ${sql}`);
    assert.equal(select.params[Number(root[1]) - 1], "root-a");
    assert.match(sql, /ORDER BY started_at DESC, call_id/);
    const limit = sql.match(/LIMIT \$(\d+)/);
    assert.ok(limit, `LIMIT in: ${sql}`);
    assert.equal(select.params[Number(limit[1]) - 1], 500);
    // Row security still applies: the read runs with the owner setting.
    assert.ok(queries.some((q) => /set_config/.test(q.sql) && q.params.includes(`${ALICE.provider}\u0001${ALICE.subject}`)));
});

test("identityToolCallView keeps exactly the times, tool, host, resource, outcome and step", async () => {
    const { identityToolCallView } = await loadAudit();
    const row = {
        callId: "call-secret-1", owner: ALICE, rootSessionId: "root-a", sessionId: "child-a", runId: "run-1", nodeExecutionId: "ne-1",
        step: 3, tool: "example_rest", resource: "example-api", outcome: "HTTP_403",
        baseUrl: "https://api.example.test:8443/contoso/Secret%20Project/items",
        startedAt: "2026-12-03T17:00:00.000Z", endedAt: "2026-12-03T17:00:01.000Z",
    };
    const view = identityToolCallView(row);
    assert.deepEqual(view, {
        startedAt: "2026-12-03T17:00:00.000Z", endedAt: "2026-12-03T17:00:01.000Z", tool: "example_rest",
        host: "api.example.test:8443", resource: "example-api", outcome: "HTTP_403", step: 3,
    });
    assert.deepEqual(Object.keys(view).sort(), VIEW_KEYS);
    const text = JSON.stringify(view);
    for (const leak of ["Secret", "contoso", "call-secret-1", "oid-alice", "entra", "run-1", "ne-1", "child-a", "root-a"]) {
        assert.ok(!text.includes(leak), `no ${leak} in the view`);
    }
    // No base URL, or one that is not a URL: no host. A chat call has no step; a running call has no end.
    for (const baseUrl of [undefined, null, "", "not a url", 42]) {
        const v = identityToolCallView({ ...row, baseUrl, step: null, endedAt: null });
        assert.deepEqual(Object.keys(v).sort(), VIEW_KEYS);
        assert.equal(v.host, null, String(baseUrl));
        assert.equal(v.step, null);
        assert.equal(v.endedAt, null);
    }
    // Credentials in a URL never reach the host.
    assert.equal(identityToolCallView({ ...row, baseUrl: "https://user:pw@api.example.test/x" }).host, "api.example.test");
});

test("the management client reads the owner's calls of one tree, and fails closed without the audit table", async () => {
    const { PilotSwarmManagementClient } = await loadMgmt();
    const { store } = await seeded(3);
    const client = Object.create(PilotSwarmManagementClient.prototype);
    client._started = true;
    client._catalog = { identityToolCallStore: () => store };
    const rows = await client.listOwnerIdentityToolCalls({ owner: ALICE, rootSessionId: "root-a" });
    assert.deepEqual(rows.map((r) => r.tool), ["tool_2", "tool_1", "tool_0"]);
    assert.deepEqual((await client.listOwnerIdentityToolCalls({ owner: ALICE, rootSessionId: "root-a", limit: 1 })).map((r) => r.tool), ["tool_2"]);

    const bare = Object.create(PilotSwarmManagementClient.prototype);
    bare._started = true;
    bare._catalog = {};
    await assert.rejects(bare.listOwnerIdentityToolCalls({ owner: ALICE, rootSessionId: "root-a" }), /audit/i);
    // Neither an owner-less nor a tree-less read is answered.
    await assert.rejects(client.listOwnerIdentityToolCalls({ owner: null, rootSessionId: "root-a" }));
    await assert.rejects(client.listOwnerIdentityToolCalls({ owner: ALICE, rootSessionId: "" }));
});
