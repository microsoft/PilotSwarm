/**
 * SEC-9 (Security review of identity sessions, item 1 "Session discovery"), management client:
 * - Visibility is applied BEFORE hasMore / the next cursor are decided. A listing whose remaining
 *   catalog rows are all hidden (another identity's sessions, test benches) ends exactly like a
 *   catalog that simply ends there: hasMore false, no cursor. A hidden-only tail is not an oracle.
 * - When one more visible row exists past hidden rows, hasMore is true, the cursor is the last row
 *   returned, and the next page returns that visible row and then ends.
 *
 * Run: node --test test/unit/identity-discovery-sec9.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";

const ALICE = { provider: "test", subject: "alice" };
const BOB = { provider: "test", subject: "bob" };

// kind: m = managed, a = alice's identity session, o = bob's identity session, b = test bench.
function catalogRows(plan) {
    let t = 1_700_000_100_000;
    return plan.map((kind, i) => {
        const sessionId = `${kind}-${String(i).padStart(2, "0")}`;
        const identity = kind === "a" ? { ...ALICE } : kind === "o" ? { ...BOB } : null;
        return {
            sessionId, state: "idle", createdAt: new Date(0), updatedAt: new Date((t -= 1000)),
            ...(kind === "b" ? { serviceKind: "workflow-test" } : {}),
            identityMode: identity ? "user" : "managed",
            identity,
        };
    });
}

/** A keyset catalog (updated_at DESC, session_id DESC). It ignores `viewer` to exercise the backstop. */
function fakeCatalog(rows) {
    const reads = [];
    const after = (at, id) => (r) => r.updatedAt.getTime() < at.getTime() || (r.updatedAt.getTime() === at.getTime() && r.sessionId < id);
    return {
        reads,
        listSessionsPage: async (q) => {
            reads.push(q);
            const pool = q.cursorUpdatedAt ? rows.filter(after(q.cursorUpdatedAt, q.cursorSessionId)) : rows;
            return pool.slice(0, q.limit).map((r) => ({ ...r }));
        },
        listSessionCanvasesFor: async () => new Map(),
    };
}
const listPage = (catalog, opts) =>
    PilotSwarmManagementClient.prototype.listSessionsPage.call({ _ensureStarted() {}, _catalog: catalog }, opts);

test("SEC9-P01 SDK: exactly `limit` visible rows then a hidden-only tail looks byte-identical to end-of-list", async () => {
    const limit = 2;
    // Two visible rows, then hidden rows (bob's identity sessions and test benches) spanning >= 3 catalog pages.
    const withTail = catalogRows(["m", "a", "o", "b", "o", "o", "b", "o", "o"]);
    const ended = withTail.slice(0, 2);
    const catalog = fakeCatalog(withTail);
    const page = await listPage(catalog, { limit, viewer: ALICE });
    const reference = await listPage(fakeCatalog(ended), { limit, viewer: ALICE });
    assert.deepEqual(page.sessions.map((s) => s.sessionId), ["m-00", "a-01"]);
    assert.equal(page.hasMore, false, "a hidden-only tail is end of list");
    assert.equal("nextCursor" in page, false, "no cursor at end of list");
    assert.equal(reference.hasMore, false);
    assert.deepEqual(page, reference, "same shape as a catalog that simply ends");
    assert.equal(JSON.stringify(page), JSON.stringify(reference), "byte-identical");
    assert.ok(catalog.reads.length >= 3, `the hidden tail spans several catalog pages (${catalog.reads.length} reads)`);
    for (const q of catalog.reads) assert.equal(q.limit, limit + 1, "catalog reads stay bounded");
});

test("SEC9-P02 SDK: visible, hidden, then one more visible row on a later page → hasMore, cursor = last returned row", async () => {
    const limit = 2;
    const rows = catalogRows(["m", "m", "o", "b", "o", "o", "m", "o"]);
    const hiddenIds = rows.filter((r) => r.sessionId[0] === "o" || r.sessionId[0] === "b").map((r) => r.sessionId);
    const catalog = fakeCatalog(rows);
    const first = await listPage(catalog, { limit, viewer: ALICE });
    assert.deepEqual(first.sessions.map((s) => s.sessionId), ["m-00", "m-01"]);
    assert.equal(first.hasMore, true);
    assert.deepEqual(first.nextCursor, { updatedAt: rows[1].updatedAt.getTime(), sessionId: "m-01" });
    const second = await listPage(catalog, { limit, viewer: ALICE, cursor: first.nextCursor });
    assert.deepEqual(second.sessions.map((s) => s.sessionId), ["m-06"]);
    assert.equal(second.hasMore, false, "the trailing hidden row is end of list");
    assert.equal("nextCursor" in second, false);
    for (const page of [first, second]) {
        const text = JSON.stringify(page);
        for (const id of hiddenIds) assert.equal(text.includes(id), false, `hidden id ${id} left in a page`);
    }
});
