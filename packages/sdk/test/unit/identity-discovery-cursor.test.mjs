/**
 * Security review of identity sessions, item 1 "Session discovery", management client:
 * - A listing page's next cursor is the last row RETURNED, never a row left out of the page (a test
 *   bench, or another identity's session for a viewer-scoped page): no hidden id or timestamp leaves in it.
 * - Paging still reaches every shown row exactly once, in order, and pages stay full.
 * - A viewer-scoped page never shows another identity's session, even if the catalog returned one.
 *
 * Run: node --test test/unit/identity-discovery-cursor.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";

const ALICE = { provider: "test", subject: "alice" };
const BOB = { provider: "test", subject: "bob" };

// kind: m = managed, b = test bench (hidden from everyone), a = alice's identity session, o = bob's identity session.
const PLAN = ["m", "b", "m", "a", "o", "b", "o", "m", "m", "b", "o", "m", "a", "o"];
function catalogRows() {
    let t = 1_700_000_100_000;
    return PLAN.map((kind, i) => {
        const sessionId = `${kind}-${String(i).padStart(2, "0")}`;
        const identity = kind === "a" ? { ...ALICE } : kind === "o" ? { ...BOB } : null;
        return {
            sessionId, state: "idle", createdAt: new Date(0), updatedAt: new Date((t -= 1000)),
            ...(kind === "b" ? { serviceKind: "workflow-test" } : {}),
            identityMode: identity ? "user" : "default",
            identityId: identity ? "user" : "default", identityBinding: identity ? "owner-token-broker" : "ambient",
            identity,
        };
    });
}

/** A keyset catalog (updated_at DESC, session_id DESC). It deliberately ignores `viewer` to exercise the backstop. */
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

async function walk(catalog, limit, viewer) {
    const pages = [];
    let cursor;
    for (let n = 0; n < 60; n++) {
        const page = await listPage(catalog, { limit, ...(cursor ? { cursor } : {}), ...(viewer ? { viewer } : {}) });
        pages.push(page);
        if (!page.hasMore) return pages;
        cursor = page.nextCursor;
    }
    throw new Error("pagination did not terminate");
}

const CASES = [
    // [label, viewer, which kinds the caller is shown]
    ["unscoped", null, new Set(["m", "a", "o"])],
    ["alice", ALICE, new Set(["m", "a"])],
    ["bob", BOB, new Set(["m", "o"])],
];

test("viewer × limit matrix: pages walk every shown row once, in order, full, with cursors that never carry a hidden row", async () => {
    for (const [label, viewer, shownKinds] of CASES) {
        for (const limit of [1, 2, 3, 4, 50]) {
            const at = `${label}/${limit}`;
            const rows = catalogRows();
            const hidden = rows.filter((r) => !shownKinds.has(r.sessionId[0]));
            const expected = rows.filter((r) => shownKinds.has(r.sessionId[0])).map((r) => r.sessionId);
            const pages = await walk(fakeCatalog(rows), limit, viewer);
            const ids = pages.flatMap((p) => p.sessions.map((s) => s.sessionId));
            // Complete, ordered, unique: only shown kinds (no bench, no other identity's session even if the catalog returned it).
            assert.deepEqual(ids, expected, `${at}: every shown row, in order`);
            assert.equal(new Set(ids).size, ids.length, `${at}: no row shown twice`);
            if (limit >= expected.length) assert.equal(pages.length, 1, `${at}: one page holds everything`);
            for (const [i, page] of pages.entries()) {
                assert.ok(page.sessions.length <= limit, `${at}: page within limit`);
                const text = JSON.stringify(page.nextCursor ?? null);
                for (const h of hidden) {
                    assert.equal(text.includes(h.sessionId), false, `${at}: cursor carries hidden id ${h.sessionId}`);
                    assert.equal(text.includes(String(h.updatedAt.getTime())), false, `${at}: cursor carries hidden updatedAt of ${h.sessionId}`);
                }
                if (i < pages.length - 1) {
                    assert.equal(page.hasMore, true, `${at}: more pages follow`);
                    assert.equal(page.sessions.length, limit, `${at}: page filled`);
                    const last = page.sessions.at(-1);
                    assert.deepEqual(page.nextCursor, { updatedAt: last.updatedAt, sessionId: last.sessionId }, `${at}: cursor is the last row shown`);
                } else {
                    assert.equal(page.hasMore, false, `${at}: last page says so`);
                    assert.equal(page.nextCursor, undefined, `${at}: no cursor on the last page`);
                }
            }
        }
    }
});

test("a page that ends on hidden rows: cursor = last shown row, and the next page resumes after the hidden ones", async () => {
    const rows = catalogRows();
    const catalog = fakeCatalog(rows);
    // alice, limit 2: m-00, m-02 (raw b-01 between; a-03 follows) → then a-03, m-07 (skipping o-04, b-05, o-06).
    const first = await listPage(catalog, { limit: 2, viewer: ALICE });
    assert.deepEqual(first.sessions.map((s) => s.sessionId), ["m-00", "m-02"]);
    assert.deepEqual(first.nextCursor, { updatedAt: rows[2].updatedAt.getTime(), sessionId: "m-02" });
    const second = await listPage(catalog, { limit: 2, viewer: ALICE, cursor: first.nextCursor });
    assert.deepEqual(second.sessions.map((s) => s.sessionId), ["a-03", "m-07"]);
    assert.deepEqual(second.nextCursor, { updatedAt: rows[7].updatedAt.getTime(), sessionId: "m-07" });
    // Every catalog read was bounded (limit + 1 lookahead).
    for (const q of catalog.reads) assert.equal(q.limit, 3);
});
