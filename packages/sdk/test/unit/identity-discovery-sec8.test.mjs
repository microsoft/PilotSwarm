/**
 * SEC-8 (Security review of identity sessions, item 1 "Session discovery"), management client:
 * - A listing page's next cursor is the last row RETURNED, never a row left out of the page (a test
 *   bench, or another identity's session for a viewer-scoped page): no hidden id or timestamp leaves in it.
 * - Paging still reaches every shown row exactly once, in order, and pages stay full.
 * - A viewer-scoped page never shows another identity's session, even if the catalog returned one.
 *
 * Run: node --test test/unit/identity-discovery-sec8.test.mjs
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
            identityMode: identity ? "user" : "managed",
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

test("SEC8-SDK-01 the next cursor never carries a hidden row (test bench or another identity's session)", async () => {
    for (const [label, viewer, shownKinds] of CASES) {
        for (const limit of [1, 2, 3, 4]) {
            const rows = catalogRows();
            const hidden = rows.filter((r) => !shownKinds.has(r.sessionId[0]));
            for (const page of await walk(fakeCatalog(rows), limit, viewer)) {
                const text = JSON.stringify(page.nextCursor ?? null);
                for (const h of hidden) {
                    assert.equal(text.includes(h.sessionId), false, `${label}/${limit}: cursor carries hidden id ${h.sessionId}`);
                    assert.equal(text.includes(String(h.updatedAt.getTime())), false, `${label}/${limit}: cursor carries hidden updatedAt of ${h.sessionId}`);
                }
                if (page.hasMore) {
                    const last = page.sessions.at(-1);
                    assert.ok(last, `${label}/${limit}: hasMore on an empty page`);
                    assert.deepEqual(page.nextCursor, { updatedAt: last.updatedAt, sessionId: last.sessionId }, `${label}/${limit}: cursor is the last row shown`);
                } else {
                    assert.equal(page.nextCursor, undefined, `${label}/${limit}: no cursor on the last page`);
                }
            }
        }
    }
});

test("SEC8-SDK-02 paging past hidden rows reaches every shown row exactly once, in order, with full pages", async () => {
    for (const [label, viewer, shownKinds] of CASES) {
        for (const limit of [1, 2, 3, 4, 50]) {
            const rows = catalogRows();
            const expected = rows.filter((r) => shownKinds.has(r.sessionId[0])).map((r) => r.sessionId);
            const pages = await walk(fakeCatalog(rows), limit, viewer);
            assert.deepEqual(pages.flatMap((p) => p.sessions.map((s) => s.sessionId)), expected, `${label}/${limit}`);
            for (const p of pages.slice(0, -1)) assert.equal(p.sessions.length, limit, `${label}/${limit}: page filled`);
            for (const p of pages) assert.ok(p.sessions.length <= limit);
        }
    }
});

test("SEC8-SDK-03 a viewer-scoped page never shows another identity's session (backstop over the catalog)", async () => {
    const rows = catalogRows();
    const page = await listPage(fakeCatalog(rows), { limit: 50, viewer: ALICE });
    const ids = page.sessions.map((s) => s.sessionId);
    assert.equal(ids.some((id) => id.startsWith("o-")), false, `bob's identity sessions listed for alice: ${ids}`);
    assert.equal(ids.some((id) => id.startsWith("b-")), false, "test benches listed");
    assert.deepEqual(ids.filter((id) => id.startsWith("a-")), ["a-03", "a-12"], "alice's own identity sessions are listed");
    assert.equal(page.hasMore, false);
});

test("SEC8-SDK-04 a page that ends on hidden rows: cursor = last shown row, and the next page resumes after the hidden ones", async () => {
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
