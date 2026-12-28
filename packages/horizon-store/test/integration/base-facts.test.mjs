// §2.1 Base FactStore regression (B1–B7) — drop-in parity + scopeKeys.

import { describe, it, beforeAll, afterAll } from "vitest";
import assert from "node:assert/strict";
import { HAS_DB, makeStore, dropSchemaAndGraph, aclOf } from "./_db.mjs";

describe.skipIf(!HAS_DB)("base facts (B1–B7)", () => {
    let store, schema, graph;

    beforeAll(async () => {
        ({ store, schema, graph } = await makeStore({ tag: "base" }));
    });
    afterAll(async () => {
        await store?.close();
        if (schema) await dropSchemaAndGraph(schema, graph);
    });

    it("B1 store + read shared fact round-trips with shared: scope_key", async () => {
        const res = await store.storeFact({ key: "skills/b1", value: { name: "b1" }, shared: true, agentId: "a1" });
        assert.deepEqual(res, { key: "skills/b1", shared: true, stored: true });
        const { facts } = await store.readFacts({ keyPattern: "skills/b1" }, aclOf(null, [], true));
        assert.equal(facts.length, 1);
        assert.equal(facts[0].scopeKey, "shared:skills/b1");
        assert.equal(facts[0].shared, true);
        assert.deepEqual(facts[0].value, { name: "b1" });
    });

    it("B2 session fact requires sessionId; session: scope_key", async () => {
        await assert.rejects(() => store.storeFact({ key: "notes/b2", value: 1 }), /sessionId/);
        await store.storeFact({ key: "notes/b2", value: { v: 2 }, sessionId: "S1" });
        const { facts } = await store.readFacts({ keyPattern: "notes/b2", scope: "session" }, aclOf("S1"));
        assert.equal(facts.length, 1);
        assert.equal(facts[0].scopeKey, "session:S1:notes/b2");
    });

    it("B3 delete fact: deleted true, gone on re-read", async () => {
        await store.storeFact({ key: "skills/b3", value: 1, shared: true });
        const del = await store.deleteFact({ key: "skills/b3", shared: true });
        assert.equal(del.deleted, true);
        const again = await store.deleteFact({ key: "skills/b3", shared: true });
        assert.equal(again.deleted, false);
        const { count } = await store.readFacts({ keyPattern: "skills/b3" }, aclOf(null, [], true));
        assert.equal(count, 0);
    });

    it("B4 deleteSessionFactsForSession removes only that session's non-shared facts", async () => {
        await store.storeFact({ key: "notes/b4a", value: 1, sessionId: "SB4" });
        await store.storeFact({ key: "notes/b4b", value: 2, sessionId: "SB4" });
        await store.storeFact({ key: "notes/b4c", value: 3, sessionId: "SB4-other" });
        await store.storeFact({ key: "skills/b4shared", value: 4, shared: true });
        const n = await store.deleteSessionFactsForSession("SB4");
        assert.equal(n, 2);
        const rest = await store.readFacts({ keyPattern: "%b4%" }, aclOf(null, [], true));
        const keys = rest.facts.map((f) => f.key).sort();
        assert.deepEqual(keys, ["notes/b4c", "skills/b4shared"]);
    });

    it("B5 stats buckets: namespace bucketing and byte counts", async () => {
        await store.storeFact({ key: "skills/b5", value: { pad: "x".repeat(10) }, sessionId: "SB5" });
        await store.storeFact({ key: "asks/b5", value: { pad: "y".repeat(20) }, sessionId: "SB5" });
        await store.storeFact({ key: "misc/b5", value: 1, sessionId: "SB5" });
        const rows = await store.getSessionFactsStats("SB5");
        const byNs = Object.fromEntries(rows.map((r) => [r.namespace, r]));
        assert.equal(byNs["skills"].factCount, 1);
        assert.equal(byNs["asks"].factCount, 1);
        assert.equal(byNs["(other)"].factCount, 1);
        assert.ok(byNs["asks"].totalValueBytes > byNs["skills"].totalValueBytes);
        const shared = await store.getSharedFactsStats();
        assert.ok(Array.isArray(shared));

        // multi-session aggregation (spawn-tree stats)
        await store.storeFact({ key: "skills/b5-sib", value: { pad: "z".repeat(5) }, sessionId: "SB5-sib" });
        const tree = await store.getFactsStatsForSessions(["SB5", "SB5-sib"]);
        const skills = tree.find((r) => r.namespace === "skills");
        assert.equal(skills.factCount, 2, "aggregates across the session array");
    });

    it("B6 readFacts({scopeKeys}) returns exactly the accessible subset, with scopeKey exposed", async () => {
        await store.storeFact({ key: "skills/b6", value: 1, shared: true });
        await store.storeFact({ key: "notes/b6", value: 2, sessionId: "SB6" });
        await store.storeFact({ key: "notes/b6x", value: 3, sessionId: "SB6-other" });
        const wanted = ["shared:skills/b6", "session:SB6:notes/b6", "session:SB6-other:notes/b6x", "shared:does/not-exist"];
        const { facts } = await store.readFacts({ scopeKeys: wanted }, aclOf("SB6"));
        const got = facts.map((f) => f.scopeKey).sort();
        assert.deepEqual(got, ["session:SB6:notes/b6", "shared:skills/b6"]);
    });

    it("B7 (neg) inaccessible/unknown scopeKeys silently omitted, not an error", async () => {
        const { count } = await store.readFacts(
            { scopeKeys: ["session:SOMEONE-ELSE:notes/zzz", "shared:never/was"] }, aclOf("SB7"));
        assert.equal(count, 0);
    });

    it("upsert: re-store overwrites in place (same scope_key)", async () => {
        await store.storeFact({ key: "skills/up", value: { v: 1 }, shared: true });
        await store.storeFact({ key: "skills/up", value: { v: 2 }, shared: true });
        const { facts } = await store.readFacts({ keyPattern: "skills/up" }, aclOf(null, [], true));
        assert.equal(facts.length, 1);
        assert.deepEqual(facts[0].value, { v: 2 });
    });

    // Conditional store (migration 0015, parity with the SDK base store's facts 0013).
    const etagOf = async (scopeKey) => {
        const { facts } = await store.readFacts({ scopeKeys: [scopeKey] }, aclOf(null, [], true));
        return facts[0] ? facts[0].etag : null;
    };

    it("B8 conditional store: of two writers that read one etag, only the first write lands", async () => {
        await store.storeFact({ key: "tools/b8", value: { rev: 1 }, shared: true });
        const read = await etagOf("shared:tools/b8");
        const first = await store.storeFactIf({ key: "tools/b8", value: { by: "a" }, shared: true, ifMatch: read });
        assert.equal(first.stored, true);
        assert.ok(first.etag > read, "a landed write moves the etag");
        const second = await store.storeFactIf({ key: "tools/b8", value: { by: "b" }, shared: true, ifMatch: read });
        assert.deepEqual(second, { key: "tools/b8", shared: true, stored: false, etag: first.etag });
        const same = await store.storeFactIf({ key: "tools/b8", value: { by: "a" }, shared: true, ifMatch: first.etag });
        assert.equal(same.etag, first.etag + 1, "an unchanged value still moves the etag");

        const current = await etagOf("shared:tools/b8");
        const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
            store.storeFactIf({ key: "tools/b8", value: { by: i }, shared: true, ifMatch: current })));
        assert.equal(results.filter((r) => r.stored).length, 1, "exactly one of 8 concurrent writers lands");
    });

    it("B9 conditional store: of two writers that read no row, only the first creates it (tombstone too)", async () => {
        const first = await store.storeFactIf({ key: "tools/b9", value: { by: "a" }, shared: true, ifMatch: null });
        assert.deepEqual(first, { key: "tools/b9", shared: true, stored: true, etag: 1 });
        const second = await store.storeFactIf({ key: "tools/b9", value: { by: "b" }, shared: true, ifMatch: null });
        assert.deepEqual(second, { key: "tools/b9", shared: true, stored: false, etag: 1 });

        await store.deleteFact({ key: "tools/b9", shared: true });
        assert.equal(await etagOf("shared:tools/b9"), null, "a tombstone reads as no row");
        const stale = await store.storeFactIf({ key: "tools/b9", value: { v: 2 }, shared: true, ifMatch: first.etag });
        assert.deepEqual(stale, { key: "tools/b9", shared: true, stored: false, etag: null });
        const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
            store.storeFactIf({ key: "tools/b9", value: { by: i }, shared: true, ifMatch: null })));
        const landed = results.filter((r) => r.stored);
        assert.equal(landed.length, 1, "exactly one of 8 concurrent creators revives the tombstone");
        assert.equal(landed[0].etag, 3, "the revive continues the tombstone's etag");
        await assert.rejects(() => store.storeFactIf({ key: "tools/b9", value: 1, shared: true, ifMatch: undefined }), TypeError);
    });
});
