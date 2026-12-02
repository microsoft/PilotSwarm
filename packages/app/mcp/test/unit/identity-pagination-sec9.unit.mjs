#!/usr/bin/env node
// Unit test (SEC-9, Security review of identity sessions, item 1 "Session discovery"):
// the MCP list_sessions tool applies identity visibility BEFORE deciding has_more / next_cursor.
// When the remaining source rows are all identity sessions the caller cannot see, the answer is
// byte-identical to a source that simply ends there (has_more false, next_cursor null).
// Run after `npm run build:mcp`: node mcp/test/unit/identity-pagination-sec9.unit.mjs
import assert from "node:assert/strict";
import { registerSessionTools } from "../../dist/src/tools/sessions.js";
import { guardIdentityContact } from "../../dist/src/identity-guard.js";

const failures = [];
async function caseOf(id, run) {
    try {
        await run();
        console.log(`✅ ${id}`);
    } catch (err) {
        failures.push(id);
        console.log(`❌ ${id}: ${err?.stack ?? err}`);
    }
}

// kind: m = managed (visible), u = identity session (hidden from a non-per-user caller).
function keysetSource(plan) {
    let t = 1_700_000_100_000;
    const rows = plan.map((kind, i) => {
        const id = `${kind === "u" ? "hidden" : "visible"}-${String(i).padStart(2, "0")}`;
        return { sessionId: id, updatedAt: (t -= 1000), identityMode: kind === "u" ? "user" : "managed", title: id, status: "idle", createdAt: 0 };
    });
    const reads = [];
    const after = (c) => (r) => r.updatedAt < c.updatedAt || (r.updatedAt === c.updatedAt && r.sessionId < c.sessionId);
    const listSessionsPage = async (opts = {}) => {
        reads.push(opts);
        const limit = opts.limit ?? 50;
        const pool = opts.cursor ? rows.filter(after(opts.cursor)) : rows;
        const page = pool.slice(0, limit);
        const last = page[page.length - 1];
        const hasMore = pool.length > limit;
        return { sessions: page.map((r) => ({ ...r })), hasMore, ...(hasMore && last ? { nextCursor: { updatedAt: last.updatedAt, sessionId: last.sessionId } } : {}) };
    };
    return { rows, reads, listSessionsPage };
}

/** The list_sessions tool as registered over a guarded management client on `source`. */
function listToolOver(source, transport) {
    const mgmt = { getSession: async () => null, listSessions: async () => [], listSessionsPage: source.listSessionsPage };
    guardIdentityContact({ registerTool() {}, registerResource() {} }, { identityCaller: false, transport, mgmt });
    const handlers = new Map();
    registerSessionTools({ registerTool: (name, _spec, handler) => handlers.set(name, handler) }, { webMode: true, identityCaller: false, transport, client: {}, mgmt });
    const tool = handlers.get("list_sessions");
    return async (args) => {
        const result = await tool(args);
        assert.notEqual(result.isError, true, result.content?.[0]?.text);
        return result.content[0].text;
    };
}

await caseOf("SEC9-P20 MCP list_sessions: `limit` visible rows then a hidden-only tail is byte-identical to end-of-list", async () => {
    for (const transport of ["stdio", "http"]) {
        const plan = ["m", "m", "u", "u", "u", "u", "u"];
        const withTail = keysetSource(plan);
        const ended = keysetSource(plan.slice(0, 2));
        const got = await listToolOver(withTail, transport)({ limit: 2 });
        const reference = await listToolOver(ended, transport)({ limit: 2 });
        const body = JSON.parse(got);
        assert.deepEqual(body.sessions.map((s) => s.session_id), ["visible-00", "visible-01"], transport);
        assert.equal(body.has_more, false, `${transport}: a hidden-only tail is end of list`);
        assert.equal(body.next_cursor, null, `${transport}: no cursor at end of list`);
        assert.equal(got, reference, `${transport}: byte-identical to a source that simply ends`);
        assert.ok(withTail.reads.length >= 3, `${transport}: the hidden tail spans several source pages (${withTail.reads.length} reads)`);
        for (const r of withTail.rows.slice(2)) assert.equal(got.includes(r.sessionId), false, `${transport}: hidden id ${r.sessionId} leaked`);
    }
});

await caseOf("SEC9-P21 MCP list_sessions: visible, hidden, then one more visible row → has_more, cursor = last returned row, then end", async () => {
    for (const transport of ["stdio", "http"]) {
        const source = keysetSource(["m", "m", "u", "u", "u", "m", "u"]);
        const list = listToolOver(source, transport);
        const first = JSON.parse(await list({ limit: 2 }));
        assert.deepEqual(first.sessions.map((s) => s.session_id), ["visible-00", "visible-01"]);
        assert.equal(first.has_more, true);
        assert.deepEqual(first.next_cursor, { updatedAt: source.rows[1].updatedAt, sessionId: "visible-01" });
        const secondText = await list({ limit: 2, cursor: first.next_cursor });
        const second = JSON.parse(secondText);
        assert.deepEqual(second.sessions.map((s) => s.session_id), ["visible-05"]);
        assert.equal(second.has_more, false);
        assert.equal(second.next_cursor, null);
        for (const r of source.rows.filter((x) => x.identityMode === "user")) assert.equal(secondText.includes(r.sessionId), false);
    }
});

if (failures.length) {
    console.log(`identity-pagination-sec9.unit: ${failures.length} failing case(s): ${failures.join(", ")}`);
    process.exit(1);
}
console.log("identity-pagination-sec9.unit: hidden-only tail is end of list — OK");
