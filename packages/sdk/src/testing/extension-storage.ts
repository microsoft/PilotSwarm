/**
 * The storage of extensions in memory, for tests of a provider without a database, and one suite of tests for it and for the
 * storage in PostgreSQL.
 */
import assert from "node:assert/strict";
import { it as nodeIt } from "node:test";
import { createExtensionStorage, type ExtensionStorage } from "../extension-storage.js";

interface StoredEntry { json: string; version: string; endsAt: number | null }

/** Stands for one database. `open` with the same name gives the same entries, as two Workers have them. */
export class InMemoryExtensionStorages {
    private readonly _extensions = new Map<string, Map<string, StoredEntry>>();
    private _version = 0;

    /** `now`: the clock, in milliseconds. */
    constructor(private readonly _now: () => number = Date.now) {}

    open(extension: string): ExtensionStorage {
        let entries = this._extensions.get(extension)!;
        if (!entries) this._extensions.set(extension, entries = new Map());
        /** The time of one call. What has ended by then goes. */
        const begin = (): number => {
            const now = this._now();
            for (const [key, { endsAt }] of entries) if (endsAt !== null && endsAt <= now) entries.delete(key);
            return now;
        };
        const read = (keys: readonly string[]) => [...keys].sort().filter((key) => entries.has(key))
            .map((key) => ({ key, json: entries.get(key)!.json, version: entries.get(key)!.version }));
        return createExtensionStorage({
            read: async (keys) => {
                begin();
                return read(keys);
            },
            list: async (prefix, after, limit) => {
                begin();
                return read([...entries.keys()].filter((key) => key.startsWith(prefix) && (after === null || key > after))).slice(0, limit);
            },
            commit: async (change) => {
                const now = begin();
                const failed = [
                    ...change.check.filter(({ key, version }) => (entries.get(key)?.version ?? null) !== version).map(({ key }) => key),
                    ...change.extend.filter(({ key }) => !entries.has(key)).map(({ key }) => key),
                ];
                if (failed.length > 0) return { ok: false, failed: [...new Set(failed)].sort() };
                const endsAt = (ms: number | null) => ms === null ? null : now + ms;
                for (const key of change.delete) entries.delete(key);
                for (const { key, expiresInMs } of change.extend) entries.get(key)!.endsAt = endsAt(expiresInMs);
                if (change.put.length === 0) return { ok: true, version: null };
                const version = String(this._version += 1);
                for (const { key, json, expiresInMs } of change.put) entries.set(key, { json, version, endsAt: endsAt(expiresInMs) });
                return { ok: true, version };
            },
        });
    }
}

/**
 * The rules of ExtensionStorage. `open` gives the storage of an extension, and no other test writes to its names.
 * `it`: the test function of the runner; that of node:test without it.
 */
export function runExtensionStorageConformanceSuite(
    name: string,
    open: (extension: string) => ExtensionStorage | Promise<ExtensionStorage>,
    { it = nodeIt as unknown as (title: string, body: () => Promise<void>) => unknown }: { it?: (title: string, body: () => Promise<void>) => unknown } = {},
): void {
    let count = 0;
    const test = (title: string, body: (storage: ExtensionStorage, extension: string) => Promise<void>) => it(`${name}: ${title}`, async () => {
        const extension = `suite:${count += 1}`;
        await body(await open(extension), extension);
    });
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const put = async (storage: ExtensionStorage, key: string, value: any, expiresInMs?: number): Promise<string> => {
        const result = await storage.commit({ put: [{ key, value, ...(expiresInMs === undefined ? {} : { expiresInMs }) }] });
        assert.ok(result.ok && result.version);
        return result.version;
    };
    const keys = (entries: readonly { key: string }[]) => entries.map(({ key }) => key);

    test("gives each value back as it was", async (storage) => {
        const values = [null, false, 0, -1.5e300, "", "\u0000 a zero", "\ud800 half a pair", "Grüße 🐝", [], [1, [null]], { b: 1, a: { "": "empty name", "\u0000": 2 } }, "x".repeat(2 * 1024 * 1024 - 2)];
        await storage.commit({ put: values.map((value, i) => ({ key: `v/${String(i).padStart(2, "0")}`, value })) });
        assert.deepEqual((await storage.list("v/")).map(({ value }) => value), values);
        assert.deepEqual(Object.keys((await storage.get("v/10"))!.value), ["b", "a"]);
        assert.equal(await storage.get("v/99"), null);
    });

    test("gives each put a new version, also after a delete, and the entries of one commit the same one", async (storage) => {
        const versions = [await put(storage, "k", 1), await put(storage, "k", 1)];
        assert.deepEqual(await storage.commit({ delete: ["k", "never-there"] }), { ok: true, version: null });
        assert.equal(await storage.get("k"), null);
        const both = await storage.commit({ put: [{ key: "k", value: 1 }, { key: "l", value: 2 }] });
        assert.ok(both.ok);
        assert.deepEqual((await storage.getMany(["l", "k", "m", "k"])).map(({ key, version }) => [key, version]), [["k", both.version], ["l", both.version]]);
        assert.equal(new Set([...versions, both.version]).size, 3);
    });

    test("writes nothing when a check fails, and names each key that failed", async (storage) => {
        const [a, b] = [await put(storage, "a", 1), await put(storage, "b", 1)];
        const change = { put: [{ key: "a", value: 2 }, { key: "new", value: 2 }], delete: ["b"] };
        assert.deepEqual(await storage.commit({ ...change, check: [{ key: "b", version: a }, { key: "a", version: null }, { key: "c", version: b }, { key: "d", version: null }] }), { ok: false, failed: ["a", "b", "c"] });
        assert.deepEqual(await storage.commit({ ...change, extend: [{ key: "gone", expiresInMs: 1_000 }] }), { ok: false, failed: ["gone"] });
        assert.deepEqual((await storage.list("")).map(({ key, value, version }) => [key, value, version]), [["a", 1, a], ["b", 1, b]]);
        assert.equal((await storage.commit({ ...change, check: [{ key: "b", version: b }, { key: "a", version: a }, { key: "new", version: null }] })).ok, true);
        assert.deepEqual(keys(await storage.list("")), ["a", "new"]);
    });

    test("does not find an entry whose time is over, in any call", async (storage) => {
        const version = await put(storage, "lock", "first", 1_500);
        assert.equal((await storage.commit({ check: [{ key: "lock", version }], put: [{ key: "work", value: 1 }] })).ok, true);
        await pause(1_700);
        assert.equal(await storage.get("lock"), null);
        assert.deepEqual(keys(await storage.getMany(["lock", "work"])), ["work"]);
        assert.deepEqual(keys(await storage.list("")), ["work"]);
        assert.deepEqual(await storage.commit({ check: [{ key: "lock", version }], put: [{ key: "work", value: 2 }] }), { ok: false, failed: ["lock"] });
        assert.deepEqual(await storage.commit({ extend: [{ key: "lock", expiresInMs: 1_000 }] }), { ok: false, failed: ["lock"] });
        const taken = await storage.commit({ check: [{ key: "lock", version: null }], put: [{ key: "lock", value: "second", expiresInMs: 60_000 }] });
        assert.ok(taken.ok && taken.version !== version);
        assert.equal((await storage.get("work"))!.value, 1);
    });

    test("extend moves the end, and leaves the value and the version; a put without an end removes it", async (storage) => {
        const version = await put(storage, "lock", { holder: 1 }, 1_500);
        await put(storage, "plain", 1, 1_500);
        assert.deepEqual(await storage.commit({ check: [{ key: "lock", version }], extend: [{ key: "lock", expiresInMs: 60_000 }] }), { ok: true, version: null });
        await put(storage, "plain", 2);
        await pause(1_700);
        assert.deepEqual(await storage.get("lock"), { key: "lock", value: { holder: 1 }, version });
        assert.equal((await storage.get("plain"))!.value, 2);
        await storage.commit({ extend: [{ key: "lock", expiresInMs: 50 }] });
        await pause(200);
        assert.equal(await storage.get("lock"), null);
    });

    test("lists by prefix, in the order of the keys, in pages", async (storage) => {
        const all = ["open/B", "open/a", "open/a%", "open/a_", "open/a~", "open/b", "open0", "openZ", "Open/a"];
        await storage.commit({ put: all.map((key) => ({ key, value: key })) });
        assert.deepEqual(keys(await storage.list("open/")), ["open/B", "open/a", "open/a%", "open/a_", "open/a~", "open/b"]);
        assert.deepEqual(keys(await storage.list("open/a")), ["open/a", "open/a%", "open/a_", "open/a~"]);
        assert.deepEqual(keys(await storage.list("open/a%")), ["open/a%"]);
        assert.deepEqual(keys(await storage.list("open/", { limit: 2 })), ["open/B", "open/a"]);
        assert.deepEqual(keys(await storage.list("open/", { limit: 2, after: "open/a~" })), ["open/b"]);
        assert.equal((await storage.list("")).length, all.length);
        assert.equal((await storage.list("nothing")).length, 0);
    });

    test("keeps the entries of two extensions apart", async (storage, extension) => {
        const [other, same] = [await open(`${extension}0`), await open(extension)];
        const version = await put(storage, "k", "mine");
        assert.equal(await other.get("k"), null);
        assert.deepEqual(await other.list(""), []);
        assert.equal((await other.commit({ check: [{ key: "k", version: null }], delete: ["k"] })).ok, true);
        assert.equal((await other.commit({ check: [{ key: "k", version }] })).ok, false);
        assert.equal((await same.get("k"))!.value, "mine");
    });

    test("refuses a wrong call with INVALID_INPUT, and writes nothing", async (storage) => {
        const circle: any = {};
        circle.circle = circle;
        const good = { key: "good", value: 1 };
        const wrong: any[] = [
            null, [], [good], { put: good }, { put: [good, { key: "", value: 1 }] }, { put: [good, { key: "a b", value: 1 }] }, { put: [good, { key: "ü", value: 1 }] }, { put: [good, { key: "k".repeat(401), value: 1 }] },
            { put: [good, { key: "k" }] }, { put: [good, { key: "k", value: circle }] }, { put: [good, { key: "k", value: 1n }] }, { put: [good, { key: "k", value: "x".repeat(2 * 1024 * 1024 - 1) }] },
            { put: [good, { key: "k", value: 1, expiresInMs: 0 }] }, { put: [good, { key: "k", value: 1, expiresInMs: 1.5 }] }, { put: [good, good] }, { put: [good], delete: ["good"] },
            { put: [good], checks: [{ key: "k", version: "1" }] }, { put: [good, { key: "k", value: 1, expireInMs: 1_000 }] }, { put: [good], check: [{ key: "good", version: null, value: 1 }] },
            { put: [good], extend: [{ key: "k", expiresInMs: 1, version: "1" }] }, { put: [good], check: [null] },
            { put: [good], check: [{ key: "k" }] }, { put: [good], check: [{ key: "k", version: null }, { key: "k", version: null }] }, { put: [good], extend: [{ key: "k" }] },
            { put: Array.from({ length: 101 }, (_, i) => ({ key: `k${i}`, value: i })) }, { put: Array.from({ length: 5 }, (_, i) => ({ key: `k${i}`, value: "x".repeat(2 * 1024 * 1024 - 2) })) },
        ];
        const refused = (error: any) => error.code === "INVALID_INPUT" && error.retryable === false;
        for (const change of wrong) await assert.rejects(storage.commit(change), refused);
        await assert.rejects(storage.get(undefined as any), refused);
        await assert.rejects(storage.getMany(Array.from({ length: 101 }, (_, i) => `k${i}`)), refused);
        await assert.rejects(storage.list("", { limit: 1_001 }), refused);
        await assert.rejects(storage.list("", { from: "a" } as any), refused);
        await assert.rejects(storage.list("", [] as any), refused);
        assert.deepEqual(await storage.list(""), []);
    });

    test("lets one of many win, and loses no change", async (storage) => {
        const takes = await Promise.all(Array.from({ length: 12 }, (_, i) => storage.commit({ check: [{ key: "lock", version: null }], put: [{ key: "lock", value: i }] })));
        assert.equal(takes.filter(({ ok }) => ok).length, 1);
        await put(storage, "count", 0);
        await Promise.all(Array.from({ length: 6 }, async () => {
            for (let done = 0; done < 5;) {
                const { value, version } = (await storage.get("count"))!;
                if ((await storage.commit({ check: [{ key: "count", version }], put: [{ key: "count", value: value + 1 }] })).ok) done += 1;
            }
        }));
        assert.equal((await storage.get("count"))!.value, 30);
    });

    test("never lets both of two commits through that each require what the other one changes", async (storage) => {
        for (let round = 0; round < 15; round += 1) {
            const [a, b] = [`a${round}`, `b${round}`];
            const results = await Promise.all([
                storage.commit({ check: [{ key: a, version: null }], put: [{ key: b, value: 1 }] }),
                storage.commit({ check: [{ key: b, version: null }], put: [{ key: a, value: 1 }] }),
            ]);
            assert.equal(results.filter(({ ok }) => ok).length, 1, `round ${round}`);
        }
    });

    test("lets the work under a lock and its renewal go on side by side", async (storage) => {
        const version = await put(storage, "lock", "me", 60_000);
        const check = [{ key: "lock", version }];
        const results = await Promise.all(Array.from({ length: 30 }, (_, i) => i % 3 === 0
            ? storage.commit({ check, extend: [{ key: "lock", expiresInMs: 60_000 }] })
            : storage.commit({ check, put: [{ key: `work/${i}`, value: i }] })));
        assert.ok(results.every(({ ok }) => ok));
        assert.equal((await storage.list("work/")).length, 20);
    });
}
