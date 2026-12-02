/**
 * The opaque-archive `store-wins` contract of the session stores: the filesystem store and the blob store (on an in-memory container, no credentials or network).
 *
 * What is held to (and what is NOT claimed):
 *   - the compressed archive is stored as OPAQUE bytes under its own object names (`S.sandbox.bin`, `S.e<N>.sandbox.bin`), so a worker that predates this contract
 *     never sees them as a local tar; the local tar commit and hydrate also refuse an object that carries the opaque marker;
 *   - the same conditional store-wins CAS as the local tar chain: version chain, idempotent turn key, conflict on a foreign advance, and `expectedEtag` pinning the
 *     exact head (required on an existing head; a head that was deleted and recreated at the same version is a conflict);
 *   - the turn's record is written BEFORE the head, create-only and content-addressed (turn key + SHA-256 of its bytes); the head stamps its digest, a record is
 *     trusted only for the head that stamped it, and two racing attempts of one turn never overwrite each other's record; a crash between the record and the head
 *     leaves an orphan that no head stamps (delete collects it);
 *   - a malformed call (session id, epoch, commit input) is refused before ANY storage operation; a stored archive that no longer matches its SHA-256, or a head
 *     whose meta or codec is damaged, is refused on read;
 *   - the filesystem store reads and deletes under its cross-process CAS lock;
 *   - deletion removes only names the fail-closed parser accepts for that session and that store;
 *   - a large or non-JSON turn result is stored as a bounded compact record instead of being dropped.
 * Fakes only. These prove nothing about real Blob Storage or a real sandbox.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import { SessionBlobStore } from "../../src/blob-store.ts";
import {
    REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES,
    REMOTE_TURN_COMMIT_MAX_BYTES,
    SnapshotConflictError,
    fitTurnCommit,
    isOpaqueSessionId,
    parseOpaqueObjectName,
    supportsOpaqueArchives,
    turnCommitObjectName,
    turnCommitSuffix,
} from "../../src/snapshot-protocol.ts";
import { makeFakeContainer } from "../helpers/fake-container-client.js";
import { makeSessionLayout } from "../helpers/snapshot-conformance.js";

const SESSION = "sess-opaque";
const roots = [];
afterAll(() => {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
});

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const bytes = (text) => new Uint8Array(Buffer.from(text, "utf8"));
const text = (archive) => Buffer.from(archive).toString("utf8");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The name prefix of every record of one turn (the content digest follows). */
const recordPrefix = (turnKey, epoch, sessionId = SESSION) => `${epoch ? `${sessionId}.e${epoch}` : sessionId}.turn-commit.${turnCommitSuffix(turnKey)}.`;

async function rejection(promise) {
    try { await promise; } catch (error) { return error; }
    return null;
}

function makeFs() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-opaque-fs-"));
    roots.push(root);
    const storeDir = path.join(root, "store");
    const sessionStateDir = path.join(root, "session-state");
    fs.mkdirSync(sessionStateDir, { recursive: true });
    const store = new FilesystemSessionStore(storeDir, sessionStateDir);
    const names = (prefix = SESSION) => fs.readdirSync(storeDir).filter((name) => name.startsWith(prefix) && !name.endsWith(".lock")).sort();
    const records = (turnKey, epoch) => names().filter((name) => name.startsWith(recordPrefix(turnKey, epoch)));
    return {
        store, storeDir, sessionStateDir, names, records,
        headName: (epoch) => (epoch ? `${SESSION}.e${epoch}.sandbox.meta.json` : `${SESSION}.sandbox.meta.json`),
        /** Leave an orphan turn record exactly as a crash between the record and the head would (under its content-addressed name). */
        putOrphanRecord: (turnKey, content, epoch) => fs.writeFileSync(path.join(storeDir, turnCommitObjectName(SESSION, epoch, turnKey, sha256(content))), content),
        readRecord: (turnKey, epoch) => fs.readFileSync(path.join(storeDir, records(turnKey, epoch)[0]), "utf8"),
        /** Change the bytes under the turn's existing record name (a replaced or torn record). */
        writeRecord: (turnKey, content, epoch) => fs.writeFileSync(path.join(storeDir, records(turnKey, epoch)[0]), content),
        plant: (name, content = "planted") => fs.writeFileSync(path.join(storeDir, name), content),
        tamperArchive: () => {
            const bin = fs.readdirSync(storeDir).find((name) => name.endsWith(".bin"));
            fs.writeFileSync(path.join(storeDir, bin), "tampered");
        },
        damageHead: (change) => {
            const file = path.join(storeDir, `${SESSION}.sandbox.meta.json`);
            fs.writeFileSync(file, JSON.stringify(change(JSON.parse(fs.readFileSync(file, "utf8")))));
        },
        misplacedTar: (versionless = false) => {
            fs.writeFileSync(path.join(storeDir, versionless ? `${SESSION}.tar.gz` : `${SESSION}.v3.tar.br`), "not a tar");
            fs.writeFileSync(path.join(storeDir, `${SESSION}.meta.json`), JSON.stringify(versionless
                ? { opaque: true, codec: "brotli" }
                : { version: 3, turnKey: "x", tarFile: `${SESSION}.v3.tar.br`, opaque: true, codec: "brotli" }));
        },
        storedTar: () => names().filter((name) => name.includes(".tar") || (name.endsWith(".meta.json") && !name.includes(".sandbox."))).map((name) => [name, fs.readFileSync(path.join(storeDir, name), "utf8")]),
    };
}

function makeBlob() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-opaque-blob-"));
    roots.push(root);
    const sessionStateDir = path.join(root, "session-state");
    fs.mkdirSync(sessionStateDir, { recursive: true });
    const fake = makeFakeContainer();
    const store = new SessionBlobStore({ containerClient: fake.containerClient, containerName: "fake-container", sessionStateDir });
    const names = (prefix = SESSION) => fake.names(prefix);
    const records = (turnKey, epoch) => names().filter((name) => name.startsWith(recordPrefix(turnKey, epoch)));
    return {
        store, fake, sessionStateDir, names, records,
        headName: (epoch) => (epoch ? `${SESSION}.e${epoch}.sandbox.bin` : `${SESSION}.sandbox.bin`),
        putOrphanRecord: (turnKey, content, epoch) => fake.replace(turnCommitObjectName(SESSION, epoch, turnKey, sha256(content)), content),
        readRecord: (turnKey, epoch) => fake.text(records(turnKey, epoch)[0]),
        writeRecord: (turnKey, content, epoch) => fake.replace(records(turnKey, epoch)[0], content),
        plant: (name, content = "planted") => fake.replace(name, content),
        tamperArchive: () => fake.replace(`${SESSION}.sandbox.bin`, "tampered", { psver: "1", psturnkey: "t1", pssha: "0".repeat(64), pscodec: "brotli", psopaque: "1" }),
        misplacedTar: (versionless = false) => fake.replace(`${SESSION}.tar.gz`, "not a tar", versionless
            ? { pscodec: "brotli", psopaque: "1" }
            : { psver: "3", psturnkey: "x", pssha: "1".repeat(64), pscodec: "brotli", psopaque: "1" }),
        storedTar: () => names().filter((name) => !name.includes(".sandbox.") && !name.includes(".turn-commit.")).map((name) => [name, fake.text(name)]),
    };
}

/** Pin the current head (a commit on an existing head must carry its ETag). */
async function pinOf(w, epoch) {
    return (await w.store.probeSnapshotArchive(SESSION, epoch)).etag;
}

/** Every malformed call: refused with this code before any storage operation. */
function rejectedCalls(store) {
    const ok = { baseVersion: 0, turnKey: "t9", archiveBytes: bytes("x"), codec: "brotli" };
    const calls = [];
    const targets = [
        ...[["", "empty id"], [`${SESSION}.e1`, "dotted id"], ["../x", "path id"], ["a/b", "slash id"], ["x".repeat(129), "129-char id"], [42, "number id"]].map(([id, label]) => [label, id, undefined]),
        ...[-1, 1.5, NaN, Infinity, "1", null, 2 ** 53].map((epoch) => [`epoch ${String(epoch)}`, SESSION, epoch]),
    ];
    for (const [label, id, epoch] of targets) {
        calls.push([`probe, ${label}`, () => store.probeSnapshotArchive(id, epoch), "ARCHIVE_INVALID"]);
        calls.push([`read, ${label}`, () => store.readSnapshotArchive(id, epoch), "ARCHIVE_INVALID"]);
        calls.push([`record read, ${label}`, () => store.readTrustedTurnCommit(id, epoch), "ARCHIVE_INVALID"]);
        calls.push([`commit, ${label}`, () => store.commitSnapshotArchive(id, ok, epoch), "ARCHIVE_INVALID"]);
    }
    calls.push(["read, cap 0", () => store.readSnapshotArchive(SESSION, undefined, { maxBytes: 0 }), "ARCHIVE_INVALID"]);
    for (const [label, input, code = "ARCHIVE_INVALID"] of [
        ["no input", undefined],
        ["base > 0 without a pin", { ...ok, baseVersion: 1 }],
        ["negative base", { ...ok, baseVersion: -1 }],
        ["fractional base", { ...ok, baseVersion: 1.5, expectedEtag: "e" }],
        ["unknown codec", { ...ok, codec: "zip" }],
        ["no codec", { ...ok, codec: undefined }],
        ["empty archive", { ...ok, archiveBytes: new Uint8Array(0) }],
        ["archive not bytes", { ...ok, archiveBytes: "x" }],
        ["archive over the hard cap", { ...ok, archiveBytes: new Uint8Array(REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES + 1) }, "ARCHIVE_TOO_LARGE"],
        ["archive over a lower cap", { ...ok, archiveBytes: new Uint8Array(10), maxArchiveBytes: 9 }, "ARCHIVE_TOO_LARGE"],
        ["cap above the hard cap", { ...ok, maxArchiveBytes: REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES + 1 }],
        ["empty turn key", { ...ok, turnKey: "" }],
        ["control character in the turn key", { ...ok, turnKey: "t\n9" }],
        ["edge space in the turn key", { ...ok, turnKey: " t9" }],
        ["non-ASCII turn key", { ...ok, turnKey: "t\u00fc" }],
        ["turn key over 512 characters", { ...ok, turnKey: "k".repeat(513) }],
        ["empty pin", { ...ok, expectedEtag: "" }],
        ["negative raw size", { ...ok, rawSizeBytes: -1 }],
        ["turn commit of another turn", { ...ok, turnCommit: { turnKey: "other", result: 1 } }],
        ["turn result that is not JSON", { ...ok, turnCommit: { turnKey: "t9", result: { n: 1n } } }],
        ["turn result over 64 KiB", { ...ok, turnCommit: { turnKey: "t9", result: "x".repeat(REMOTE_TURN_COMMIT_MAX_BYTES) } }, "ARCHIVE_TOO_LARGE"],
    ]) {
        calls.push([`commit, ${label}`, () => store.commitSnapshotArchive(SESSION, input), code]);
    }
    return calls;
}

for (const [label, make] of [["filesystem", makeFs], ["blob", makeBlob]]) {
    describe(`${label} store: the opaque-archive contract`, () => {
        it("commits under store-wins CAS: version chain, idempotent turn key, foreign advance, pinned head", async () => {
            const w = make();
            expect(supportsOpaqueArchives(w.store)).toBe(true);
            expect(await w.store.probeSnapshotArchive(SESSION)).toEqual({ exists: false, version: 0 });

            const first = await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "gzip", rawSizeBytes: 9, turnCommit: { turnKey: "t1", result: { ok: 1 } } });
            expect(first).toMatchObject({ version: 1, contentHash: sha256(Buffer.from("one")), sizeBytes: 3, rawSizeBytes: 9, alreadyCommitted: false });
            const probe = await w.store.probeSnapshotArchive(SESSION);
            expect(probe).toMatchObject({ exists: true, version: 1, turnKey: "t1", contentHash: first.contentHash, rawSizeBytes: 9, codec: "gzip" });
            expect(probe.etag).toBeTruthy();

            // A retry of the landed commit answers with the head and writes nothing (not even with different bytes).
            const before = w.names();
            const retry = await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("different"), codec: "gzip" });
            expect(retry).toMatchObject({ version: 1, contentHash: first.contentHash, alreadyCommitted: true });
            expect(w.names()).toEqual(before);

            const read = await w.store.readSnapshotArchive(SESSION);
            expect(text(read.archiveBytes)).toBe("one");
            expect(read).toMatchObject({ version: 1, turnKey: "t1", contentHash: first.contentHash, codec: "gzip", sizeBytes: 3, rawSizeBytes: 9, etag: probe.etag });

            // A stale base, a missing head and a wrong pin are conflicts and change nothing.
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t2", archiveBytes: bytes("two"), codec: "gzip" }))).toMatchObject({ name: "SnapshotConflictError", storedVersion: 1, storedTurnKey: "t1" });
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "t2", archiveBytes: bytes("two"), codec: "gzip", expectedEtag: "not-the-head" }))).toBeInstanceOf(SnapshotConflictError);
            // A commit on an existing head must pin it.
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "t2", archiveBytes: bytes("two"), codec: "gzip" }))).toMatchObject({ code: "ARCHIVE_INVALID" });
            const none = make();
            expect(await rejection(none.store.commitSnapshotArchive(SESSION, { baseVersion: 3, turnKey: "t9", archiveBytes: bytes("x"), codec: "gzip", expectedEtag: "anything" }))).toBeInstanceOf(SnapshotConflictError);
            expect(await rejection(none.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t9", archiveBytes: bytes("x"), codec: "gzip", expectedEtag: "anything" }))).toBeInstanceOf(SnapshotConflictError);
            expect(none.names()).toEqual([]);

            const second = await w.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "t2", archiveBytes: bytes("two"), codec: "gzip", expectedEtag: probe.etag });
            expect(second).toMatchObject({ version: 2, alreadyCommitted: false });
        });

        it("ABA: a head deleted and recreated at the same version is not the head the caller pinned", async () => {
            const w = make();
            await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("original"), codec: "brotli" });
            const pinned = (await w.store.probeSnapshotArchive(SESSION)).etag;
            await w.store.delete(SESSION);
            await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1b", archiveBytes: bytes("recreated"), codec: "brotli" });
            expect((await w.store.probeSnapshotArchive(SESSION)).version).toBe(1);
            const error = await rejection(w.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "t2", archiveBytes: bytes("two"), codec: "brotli", expectedEtag: pinned }));
            expect(error).toBeInstanceOf(SnapshotConflictError);
            // Without a pin the recreated head cannot be taken for the one the caller saw: the call is refused outright.
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "t2", archiveBytes: bytes("two"), codec: "brotli" }))).toMatchObject({ code: "ARCHIVE_INVALID" });
            expect(text((await w.store.readSnapshotArchive(SESSION)).archiveBytes)).toBe("recreated");
        });

        it("stores the chain under its own names, apart from the local tar chain and for each epoch", async () => {
            const w = make();
            await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("epoch zero"), codec: "brotli", turnCommit: { turnKey: "t1", result: 1 } });
            await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "e1t1", archiveBytes: bytes("epoch one"), codec: "brotli", turnCommit: { turnKey: "e1t1", result: 2 } }, 1);
            // A worker that only knows the local tar chain sees nothing.
            for (const epoch of [undefined, 1]) {
                expect(await w.store.probeSnapshot(SESSION, epoch)).toEqual({ exists: false, version: 0 });
                expect(await w.store.exists(SESSION, epoch)).toBe(false);
            }
            const names = w.names();
            expect(names.some((name) => name.endsWith(".tar.gz") || name.endsWith(".tar.br") || name.endsWith(".tar"))).toBe(false);
            expect(names.some((name) => name === `${SESSION}.meta.json` || name === `${SESSION}.e1.meta.json`)).toBe(false);
            expect(names).toContain(w.headName());
            expect(names).toContain(w.headName(1));
            for (const name of names) expect(parseOpaqueObjectName(SESSION, name), name).not.toBeNull();
            expect(text((await w.store.readSnapshotArchive(SESSION, 1)).archiveBytes)).toBe("epoch one");
            expect(text((await w.store.readSnapshotArchive(SESSION)).archiveBytes)).toBe("epoch zero");
            expect(await w.store.readTrustedTurnCommit(SESSION, 1)).toEqual({ turnKey: "e1t1", result: 2 });
            expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t1", result: 1 });
        });

        for (const versionless of [false, true]) it(`the local tar commit and hydrate refuse an object that carries the opaque marker${versionless ? " (versionless head)" : ""}`, async () => {
            const w = make();
            w.misplacedTar(versionless);
            makeSessionLayout(w.sessionStateDir, SESSION);
            const stored = w.storedTar();
            expect(await rejection(w.store.hydrateSnapshot(SESSION))).toMatchObject({ name: "OpaqueArchiveError", code: "ARCHIVE_REPRESENTATION_CONFLICT" });
            expect(await rejection(w.store.commitSnapshot(SESSION, { baseVersion: versionless ? 0 : 3, turnKey: "local" }))).toMatchObject({ name: "OpaqueArchiveError", code: "ARCHIVE_REPRESENTATION_CONFLICT" });
            // Nothing was extracted over, or committed from, the local directory, and the stored object is untouched.
            expect(fs.readFileSync(path.join(w.sessionStateDir, SESSION, "session.db"), "utf8")).toBe("db-seed");
            expect(w.storedTar()).toEqual(stored);
            // The legacy whole-directory restore refuses too (it clears the local directory before it downloads, as it always has).
            expect(await rejection(w.store.hydrate(SESSION))).toMatchObject({ name: "OpaqueArchiveError", code: "ARCHIVE_REPRESENTATION_CONFLICT" });
        });

        it("refuses an empty, oversized, malformed or mismatched commit without touching storage", async () => {
            const w = make();
            const base = { baseVersion: 0, turnKey: "t1", codec: "brotli" };
            const before = w.names();
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { ...base, archiveBytes: new Uint8Array(REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES + 1) }))).toMatchObject({ code: "ARCHIVE_TOO_LARGE" });
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { ...base, archiveBytes: new Uint8Array(0) }))).toMatchObject({ code: "ARCHIVE_INVALID" });
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { ...base, archiveBytes: new Uint8Array(10), maxArchiveBytes: 9 }))).toMatchObject({ code: "ARCHIVE_TOO_LARGE" });
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { ...base, archiveBytes: new Uint8Array(10), maxArchiveBytes: REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES + 1 }))).toMatchObject({ code: "ARCHIVE_INVALID" });
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { ...base, archiveBytes: new Uint8Array(10), codec: "zip" }))).toMatchObject({ code: "ARCHIVE_INVALID" });
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { ...base, archiveBytes: "not bytes" }))).toMatchObject({ code: "ARCHIVE_INVALID" });
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { ...base, archiveBytes: new Uint8Array(10), turnCommit: { turnKey: "other", result: {} } }))).toMatchObject({ code: "ARCHIVE_INVALID" });
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { ...base, archiveBytes: new Uint8Array(10), turnCommit: { turnKey: "t1", result: { text: "x".repeat(REMOTE_TURN_COMMIT_MAX_BYTES) } } }))).toMatchObject({ code: "ARCHIVE_TOO_LARGE" });
            expect(w.names()).toEqual(before);
            expect(await w.store.probeSnapshotArchive(SESSION)).toEqual({ exists: false, version: 0 });
        });

        it("refuses to read an archive over the cap or one that no longer matches its SHA-256", async () => {
            const w = make();
            await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("0123456789"), codec: "brotli" });
            expect(await rejection(w.store.readSnapshotArchive(SESSION, undefined, { maxBytes: 5 }))).toMatchObject({ code: "ARCHIVE_TOO_LARGE" });
            expect(await rejection(w.store.readSnapshotArchive(SESSION, undefined, { maxBytes: 0 }))).toMatchObject({ code: "ARCHIVE_INVALID" });
            expect(await w.store.readSnapshotArchive("no-such-session")).toBeNull();
            w.tamperArchive();
            expect(await rejection(w.store.readSnapshotArchive(SESSION))).toMatchObject({ code: "ARCHIVE_CORRUPT" });
        });
    });

    describe(`${label} store: the turn record is written before the head`, () => {
        const commit = async (w, turnKey, base, result, extra = {}) => w.store.commitSnapshotArchive(SESSION, {
            baseVersion: base, turnKey, archiveBytes: bytes(`state of ${turnKey}`), codec: "brotli", turnCommit: { turnKey, result },
            ...(base > 0 ? { expectedEtag: await pinOf(w) } : {}), ...extra,
        });

        it("binds the record to the head that stamped it, and trusts nothing else", async () => {
            const w = make();
            await commit(w, "t1", 0, { type: "completed", content: "one" });
            expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t1", result: { type: "completed", content: "one" } });
            const good = w.readRecord("t1");

            // A record for another head, a torn record, a replaced record: all read as absent.
            w.writeRecord("t1", good.replace('"version":1', '"version":7'));
            expect(await w.store.readTrustedTurnCommit(SESSION)).toBeNull();
            w.writeRecord("t1", good.slice(0, good.length - 5));
            expect(await w.store.readTrustedTurnCommit(SESSION)).toBeNull();
            w.writeRecord("t1", good.replace("one", "two"));
            expect(await w.store.readTrustedTurnCommit(SESSION)).toBeNull();
            w.writeRecord("t1", good);
            expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t1", result: { type: "completed", content: "one" } });
            expect(await w.store.readTrustedTurnCommit("no-such-session")).toBeNull();

            // A commit with no turn record leaves a head with none (and removes the superseded head's record).
            await w.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "t2", archiveBytes: bytes("two"), codec: "brotli", expectedEtag: await pinOf(w) });
            expect(await w.store.readTrustedTurnCommit(SESSION)).toBeNull();
            expect(w.names().filter((name) => name.includes(".turn-commit."))).toEqual([]);
        });

        it("a crash after the record and before the head leaves an orphan that no head stamps; the retry writes its own record and delete collects the orphan", async () => {
            const w = make();
            await commit(w, "t1", 0, "first");
            // The crash: this attempt's record landed, its head did not (another result than the retry will produce).
            const orphan = JSON.stringify({ schema: "pilotswarm.turn-commit/v2", sessionId: SESSION, epoch: 0, version: 2, contentHash: "0".repeat(64), turnKey: "t2", result: "from the crashed attempt" });
            w.putOrphanRecord("t2", orphan);
            expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t1", result: "first" });
            const retry = await commit(w, "t2", 1, "from the retry");
            expect(retry).toMatchObject({ version: 2, alreadyCommitted: false });
            expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t2", result: "from the retry" });
            // Records are never replaced: the orphan stays under its own name until the chain is deleted.
            expect(w.records("t2")).toHaveLength(2);
            expect(w.records("t2")).toContain(turnCommitObjectName(SESSION, undefined, "t2", sha256(orphan)));
            await w.store.delete(SESSION);
            expect(w.names()).toEqual([]);
        });

        it("a committed turn key is answered from its record and never rewrites it", async () => {
            const w = make();
            await commit(w, "t1", 0, "first");
            const record = w.readRecord("t1");
            const retry = await commit(w, "t1", 0, "a different result");
            expect(retry.alreadyCommitted).toBe(true);
            expect(w.readRecord("t1")).toBe(record);
            expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t1", result: "first" });
        });

        it("keeps only the current head's record and removes every record with the chain", async () => {
            const w = make();
            await commit(w, "t1", 0, 1);
            await commit(w, "t2", 1, 2);
            await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "e1t1", archiveBytes: bytes("e1"), codec: "brotli", turnCommit: { turnKey: "e1t1", result: 3 } }, 1);
            expect(w.names().filter((name) => name.includes("turn-commit"))).toHaveLength(2);
            expect(w.records("t1")).toEqual([]);
            await w.store.deleteAllEpochs(SESSION);
            expect(w.names().filter((name) => /turn-commit|sandbox|\.tar\.|\.meta\.json/.test(name))).toEqual([]);
        });
    });

    describe(`${label} store: look-alikes, damaged heads and detached inputs`, () => {
        it("deleting one session never touches the objects of a look-alike session, a non-canonical name or the other store's kinds", async () => {
            const w = make();
            const ids = ["A", "Ab", "A-1", "A_x"];
            for (const id of ids) {
                for (const epoch of [undefined, 1]) {
                    await w.store.commitSnapshotArchive(id, { baseVersion: 0, turnKey: `${id}-t1`, archiveBytes: bytes(`state of ${id}`), codec: "brotli", turnCommit: { turnKey: `${id}-t1`, result: id } }, epoch);
                }
            }
            const otherKinds = label === "blob" ? ["A.sandbox.meta.json", "A.e1.sandbox.v1.bin"] : ["A.sandbox.bin", "A.e1.sandbox.bin"];
            const lookAlikes = [
                ...otherKinds, "A.e01.sandbox.bin", "A.e1.5.sandbox.bin", "A.sandbox.v01.bin", "A.sandbox.bin.bak",
                `A.turn-commit.${"a".repeat(32)}.json`, `A.turn-commit.${"A".repeat(32)}.${"b".repeat(64)}.json`, `A.turn-commit.${"a".repeat(32)}.${"B".repeat(64)}.json`,
            ];
            for (const name of lookAlikes) w.plant(name);
            const others = () => ids.slice(1).flatMap((id) => w.names(`${id}.`));
            const before = others();
            expect(before.length).toBeGreaterThan(0);

            await w.store.delete("A", 1);
            await w.store.delete("A");
            expect(await w.store.probeSnapshotArchive("A")).toEqual({ exists: false, version: 0 });
            expect(await w.store.probeSnapshotArchive("A", 1)).toEqual({ exists: false, version: 0 });
            await w.store.deleteAllEpochs("A");
            expect(w.names("A.").sort()).toEqual([...lookAlikes].sort());
            expect(others()).toEqual(before);
            for (const id of ids.slice(1)) {
                for (const epoch of [undefined, 1]) expect(await w.store.readTrustedTurnCommit(id, epoch)).toEqual({ turnKey: `${id}-t1`, result: id });
            }
        });

        it("a head with an unknown or missing codec is damage, never read as gzip", async () => {
            for (const codec of ["zip", undefined]) {
                const w = make();
                await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli" });
                if (label === "blob") {
                    w.fake.replace(`${SESSION}.sandbox.bin`, "one", { psver: "1", psturnkey: "t1", pssha: sha256(Buffer.from("one")), psopaque: "1", ...(codec ? { pscodec: codec } : {}) });
                } else {
                    w.damageHead((meta) => ({ ...meta, codec }));
                }
                expect(await rejection(w.store.probeSnapshotArchive(SESSION))).toMatchObject({ code: "ARCHIVE_CORRUPT" });
                expect(await rejection(w.store.readSnapshotArchive(SESSION))).toMatchObject({ code: "ARCHIVE_CORRUPT" });
            }
        });

        it("the turn record is encoded from the result as validated, not from the caller's object after storage was reached", async () => {
            const w = make();
            const result = { ok: 1, text: "validated" };
            const mutate = () => { result.ok = 2; result.text = "x".repeat(REMOTE_TURN_COMMIT_MAX_BYTES * 2); };
            let committing;
            if (label === "blob") {
                w.fake.hooks.beforeRead = async () => { w.fake.hooks.beforeRead = null; mutate(); };
                committing = w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit: { turnKey: "t1", result } });
            } else {
                // The commit waits for the lock: the caller changes its object meanwhile.
                const lock = path.join(w.storeDir, `${SESSION}.cas.lock`);
                fs.mkdirSync(lock);
                fs.writeFileSync(path.join(lock, "owner"), "another-process");
                committing = w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit: { turnKey: "t1", result } });
                await sleep(60);
                mutate();
                fs.rmSync(lock, { recursive: true, force: true });
            }
            expect(await committing).toMatchObject({ version: 1, alreadyCommitted: false });
            expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t1", result: { ok: 1, text: "validated" } });
        });
    });
}

describe("the blob store, specifically", () => {
    it("a crash between the record and the head (the head write fails once) leaves the stored head and its record untouched, and the retry lands", async () => {
        const w = makeBlob();
        await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit: { turnKey: "t1", result: "first" } });
        let crashed = false;
        w.fake.hooks.beforeUpload = async (name) => {
            if (name === `${SESSION}.sandbox.bin` && !crashed) { crashed = true; throw new Error("process died before the head write"); }
        };
        const pin = await pinOf(w);
        const failed = await rejection(w.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "t2", archiveBytes: bytes("two"), codec: "brotli", expectedEtag: pin, turnCommit: { turnKey: "t2", result: "second" } }));
        expect(failed).toMatchObject({ message: "process died before the head write" });
        expect(await w.store.probeSnapshotArchive(SESSION)).toMatchObject({ version: 1, turnKey: "t1" });
        expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t1", result: "first" });
        // An unknown failure of the head write may be a lost response to a write that landed: the record is kept.
        expect(w.records("t2")).toHaveLength(1);

        const retry = await w.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "t2", archiveBytes: bytes("two"), codec: "brotli", expectedEtag: pin, turnCommit: { turnKey: "t2", result: "second" } });
        expect(retry).toMatchObject({ version: 2, alreadyCommitted: false });
        expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t2", result: "second" });
        // The same record bytes under the same name: the retry's create-only write found it and counted it as stored.
        expect(w.records("t2")).toHaveLength(1);
        expect(w.records("t1")).toEqual([]);
    });

    it("loses a head race cleanly: the foreign winner stands and the loser removes its own record", async () => {
        const w = makeBlob();
        await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit: { turnKey: "t1", result: "first" } });
        const pin = await pinOf(w);
        w.fake.hooks.beforeUpload = async (name) => {
            if (name === `${SESSION}.sandbox.bin`) {
                w.fake.hooks.beforeUpload = null;
                await w.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "foreign", archiveBytes: bytes("foreign"), codec: "brotli", expectedEtag: pin, turnCommit: { turnKey: "foreign", result: "won" } });
            }
        };
        const lost = await rejection(w.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "mine", archiveBytes: bytes("mine"), codec: "brotli", expectedEtag: pin, turnCommit: { turnKey: "mine", result: "lost" } }));
        expect(lost).toMatchObject({ name: "SnapshotConflictError", storedVersion: 2, storedTurnKey: "foreign" });
        expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "foreign", result: "won" });
        expect(text((await w.store.readSnapshotArchive(SESSION)).archiveBytes)).toBe("foreign");
        expect(w.records("mine")).toEqual([]);
        expect(w.names().filter((name) => name.includes(".turn-commit."))).toEqual(w.records("foreign"));
    });

    it("keeps the key-shape invariant: no opaque object ends .tar.gz or .meta.json", async () => {
        const w = makeBlob();
        await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit: { turnKey: "t1", result: 1 } });
        await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "e1", archiveBytes: bytes("one"), codec: "brotli", turnCommit: { turnKey: "e1", result: 1 } }, 3);
        for (const name of w.names()) expect(/\.tar\.gz$|\.meta\.json$/.test(name), name).toBe(false);
    });

    it("refuses every malformed call before any storage operation", async () => {
        const w = makeBlob();
        await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli" });
        const before = w.fake.ops();
        for (const [label, call, code] of rejectedCalls(w.store)) {
            expect(await rejection(call()), label).toMatchObject({ name: "OpaqueArchiveError", code });
            expect(w.fake.ops(), label).toBe(before);
        }
        expect(w.names()).toEqual([`${SESSION}.sandbox.bin`]);
    });

    // Two attempts of one turn (different sandboxes, so different archive bytes and records) read the same head, then write in a fixed order.
    for (const [winner, loser] of [["A", "B"], ["B", "A"]]) {
        for (const loserRecordLast of [true, false]) {
            it(`two attempts of one turn race (${winner} wins; the loser's record lands ${loserRecordLast ? "after" : "before"} the winning head): the winner's record is the one read back, and the loser removes its own`, async () => {
                const w = makeBlob();
                await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit: { turnKey: "t1", result: "first" } });
                const pin = await pinOf(w);
                const attempt = (who) => ({ baseVersion: 1, turnKey: "t2", archiveBytes: bytes(`sandbox of ${who}`), codec: "brotli", expectedEtag: pin, turnCommit: { turnKey: "t2", result: `result of ${who}` } });
                const whoByHash = { [sha256(Buffer.from("sandbox of A"))]: "A", [sha256(Buffer.from("sandbox of B"))]: "B" };
                const order = loserRecordLast
                    ? [`${winner}.record`, `${winner}.head`, `${loser}.record`, `${loser}.head`]
                    : [`${loser}.record`, `${winner}.record`, `${winner}.head`, `${loser}.head`];
                // Both attempts read the head before either writes.
                let headReads = 0;
                let bothRead;
                const bothReadDone = new Promise((resolve) => { bothRead = resolve; });
                w.fake.hooks.beforeRead = async (name, op) => {
                    if (name === `${SESSION}.sandbox.bin` && op === "getProperties" && ++headReads === 2) bothRead();
                };
                let step = 0;
                const waiting = new Map();
                w.fake.hooks.beforeUpload = async (name, { body, metadata }) => {
                    const head = name === `${SESSION}.sandbox.bin`;
                    const key = `${whoByHash[head ? metadata.pssha : JSON.parse(body.toString("utf8")).contentHash]}.${head ? "head" : "record"}`;
                    await bothReadDone;
                    if (order[step] !== key) await new Promise((resolve) => waiting.set(key, resolve));
                };
                // Only after a write landed does the next one go (the last write, the loser's head, fails and has no successor).
                w.fake.hooks.afterUpload = async () => { step++; waiting.get(order[step])?.(); };

                const [a, b] = await Promise.all([w.store.commitSnapshotArchive(SESSION, attempt("A")), w.store.commitSnapshotArchive(SESSION, attempt("B"))]);
                w.fake.hooks.beforeRead = w.fake.hooks.beforeUpload = w.fake.hooks.afterUpload = null;
                const results = { A: a, B: b };
                expect(step).toBe(3);
                expect(results[winner]).toMatchObject({ version: 2, alreadyCommitted: false });
                expect(results[loser]).toMatchObject({ version: 2, alreadyCommitted: true });
                expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t2", result: `result of ${winner}` });
                expect(text((await w.store.readSnapshotArchive(SESSION)).archiveBytes)).toBe(`sandbox of ${winner}`);
                // Exactly one record is left: the winner's (the loser's is gone, and so is the superseded t1 record).
                const records = w.names().filter((name) => name.includes(".turn-commit."));
                expect(records).toHaveLength(1);
                expect(JSON.parse(w.fake.text(records[0]))).toMatchObject({ version: 2, turnKey: "t2", result: `result of ${winner}`, contentHash: sha256(Buffer.from(`sandbox of ${winner}`)) });
            });
        }
    }

    it("two attempts of one turn with identical records share one name: the loser never deletes the record the winner stamped", async () => {
        const w = makeBlob();
        let headReads = 0;
        let bothRead;
        const bothReadDone = new Promise((resolve) => { bothRead = resolve; });
        w.fake.hooks.beforeRead = async (name, op) => {
            if (name === `${SESSION}.sandbox.bin` && op === "getProperties" && ++headReads === 2) bothRead();
        };
        w.fake.hooks.beforeUpload = async () => { await bothReadDone; };
        const input = () => ({ baseVersion: 0, turnKey: "t1", archiveBytes: bytes("same sandbox"), codec: "brotli", turnCommit: { turnKey: "t1", result: "same result" } });
        const results = await Promise.all([w.store.commitSnapshotArchive(SESSION, input()), w.store.commitSnapshotArchive(SESSION, input())]);
        w.fake.hooks.beforeRead = w.fake.hooks.beforeUpload = null;
        expect(results.map((result) => result.alreadyCommitted).sort()).toEqual([false, true]);
        expect(w.records("t1")).toHaveLength(1);
        expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t1", result: "same result" });
    });

    it("a refused head never holds the download open: the stream is destroyed on every throw", async () => {
        const w = makeBlob();
        const original = w.fake.containerClient.getBlockBlobClient;
        let destroyed = 0;
        w.fake.containerClient.getBlockBlobClient = (name) => {
            const client = original(name);
            const download = client.download;
            client.download = async (...args) => {
                const response = await download(...args);
                const stream = response.readableStreamBody;
                const destroy = stream.destroy.bind(stream);
                stream.destroy = (...rest) => { destroyed++; return destroy(...rest); };
                return response;
            };
            return client;
        };
        for (const metadata of [{ psver: "1", pssha: "0".repeat(64), pscodec: "brotli" }, { psver: "x", psopaque: "1", pscodec: "brotli" }, { psver: "1", psopaque: "1", pscodec: "zip" }]) {
            w.fake.replace(`${SESSION}.sandbox.bin`, "bytes", metadata);
            const before = destroyed;
            expect(await rejection(w.store.readSnapshotArchive(SESSION))).toMatchObject({ name: "OpaqueArchiveError" });
            expect(destroyed).toBe(before + 1);
        }
    });

    it("single-epoch delete removes the head and does not fail when the records cannot be listed; deleteAllEpochs still lists strictly", async () => {
        const w = makeBlob();
        await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit: { turnKey: "t1", result: 1 } });
        w.fake.hooks.beforeList = async () => { throw new Error("listing denied"); };
        await w.store.delete(SESSION);
        expect(w.names()).toEqual(w.records("t1"));
        expect(await w.store.probeSnapshotArchive(SESSION)).toEqual({ exists: false, version: 0 });
        expect(await rejection(w.store.deleteAllEpochs(SESSION))).toMatchObject({ message: "listing denied" });
        w.fake.hooks.beforeList = null;
        await w.store.deleteAllEpochs(SESSION);
        expect(w.names()).toEqual([]);
    });
});

describe("the filesystem store, specifically", () => {
    /** Another process holding the CAS lock: it is an mkdir lock with an owner file, so this is exactly what that process leaves. */
    function holdLock(w) {
        const dir = path.join(w.storeDir, `${SESSION}.cas.lock`);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "owner"), "another-process");
        return () => fs.rmSync(dir, { recursive: true, force: true });
    }
    async function stillPending(...promises) {
        let settled = 0;
        for (const promise of promises) promise.then(() => { settled++; }, () => { settled++; });
        await sleep(150);
        return settled === 0;
    }
    /** The next head (v2, turn t2) as a committer in another process writes it: built in a scratch store, swapped in by the caller while it holds the lock. */
    async function nextHead(w) {
        const scratch = makeFs();
        await scratch.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit: { turnKey: "t1", result: "first" } });
        await scratch.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "t2", archiveBytes: bytes("two"), codec: "brotli", expectedEtag: await pinOf(scratch), turnCommit: { turnKey: "t2", result: "second" } });
        return () => {
            const meta = `${SESSION}.sandbox.meta.json`;
            const previous = w.names();
            const next = scratch.names();
            // The record and the archive, then the meta rename (the commit point), then the superseded archive and record go.
            for (const name of next) if (name !== meta) fs.copyFileSync(path.join(scratch.storeDir, name), path.join(w.storeDir, name));
            fs.copyFileSync(path.join(scratch.storeDir, meta), path.join(w.storeDir, `${meta}.tmp`));
            fs.renameSync(path.join(w.storeDir, `${meta}.tmp`), path.join(w.storeDir, meta));
            for (const name of previous) if (!next.includes(name)) fs.unlinkSync(path.join(w.storeDir, name));
        };
    }
    const first = (w) => w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit: { turnKey: "t1", result: "first" } });

    it("refuses every malformed call before any storage access (the store folder is unreachable meanwhile)", async () => {
        const w = makeFs();
        await first(w);
        const before = w.names();
        // Any file-system access through the store now fails with ENOTDIR, not with the refusal asserted below.
        const blocker = path.join(path.dirname(w.storeDir), "not-a-directory");
        fs.writeFileSync(blocker, "");
        const storeDir = w.store.storeDir;
        w.store.storeDir = path.join(blocker, "store");
        try {
            for (const [label, call, code] of rejectedCalls(w.store)) {
                expect(await rejection(call()), label).toMatchObject({ name: "OpaqueArchiveError", code });
            }
            // The guard is real: a valid call does reach the (unreachable) folder.
            expect(await rejection(w.store.probeSnapshotArchive(SESSION))).toMatchObject({ code: "ENOTDIR" });
        } finally {
            w.store.storeDir = storeDir;
        }
        expect(w.names()).toEqual(before);
        expect(fs.readdirSync(path.dirname(w.storeDir)).sort()).toEqual(["not-a-directory", "session-state", "store"]);
    });

    it("a probe and a record read wait for a commit in another process and then see its new head, never a missing archive", async () => {
        const w = makeFs();
        await first(w);
        const swap = await nextHead(w);
        const release = holdLock(w);
        const probe = w.store.probeSnapshotArchive(SESSION);
        const record = w.store.readTrustedTurnCommit(SESSION);
        const read = w.store.readSnapshotArchive(SESSION);
        expect(await stillPending(probe, record, read)).toBe(true);
        swap();
        release();
        expect(await probe).toMatchObject({ exists: true, version: 2, turnKey: "t2", contentHash: sha256(Buffer.from("two")) });
        expect(await record).toEqual({ turnKey: "t2", result: "second" });
        expect(text((await read).archiveBytes)).toBe("two");
    });

    it("delete waits for a commit in another process, then removes the whole chain, metas first", async () => {
        const w = makeFs();
        await first(w);
        const swap = await nextHead(w);
        const release = holdLock(w);
        const unlinked = [];
        const unlinkSync = fs.unlinkSync;
        fs.unlinkSync = (file, ...rest) => { unlinked.push(path.basename(String(file))); return unlinkSync(file, ...rest); };
        try {
            const deleting = w.store.deleteAllEpochs(SESSION);
            expect(await stillPending(deleting)).toBe(true);
            swap();
            unlinked.length = 0;
            release();
            await deleting;
        } finally {
            fs.unlinkSync = unlinkSync;
        }
        expect(w.names()).toEqual([]);
        const opaque = unlinked.filter((name) => parseOpaqueObjectName(SESSION, name));
        expect(opaque[0]).toBe(`${SESSION}.sandbox.meta.json`);
        expect(opaque).toHaveLength(3);
        expect(await w.store.probeSnapshotArchive(SESSION)).toEqual({ exists: false, version: 0 });
    });

    it("a meta whose archive is missing reads ARCHIVE_CORRUPT; after delete the chain reads absent and starts again at 0", async () => {
        const w = makeFs();
        await first(w);
        fs.unlinkSync(path.join(w.storeDir, `${SESSION}.sandbox.v1.bin`));
        expect(await rejection(w.store.probeSnapshotArchive(SESSION))).toMatchObject({ code: "ARCHIVE_CORRUPT" });
        expect(await rejection(w.store.readTrustedTurnCommit(SESSION))).toMatchObject({ code: "ARCHIVE_CORRUPT" });
        expect(await rejection(w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t9", archiveBytes: bytes("x"), codec: "brotli" }))).toMatchObject({ code: "ARCHIVE_CORRUPT" });
        await w.store.delete(SESSION);
        expect(w.names()).toEqual([]);
        expect(await w.store.probeSnapshotArchive(SESSION)).toEqual({ exists: false, version: 0 });
        expect(await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t9", archiveBytes: bytes("x"), codec: "brotli" })).toMatchObject({ version: 1, alreadyCommitted: false });
    });

    it("a damaged meta is ARCHIVE_CORRUPT (never an empty chain), a meta that names another file is refused, and other read errors propagate", async () => {
        const meta = `${SESSION}.sandbox.meta.json`;
        for (const [label, damage] of [
            ["not JSON", (w) => fs.writeFileSync(path.join(w.storeDir, meta), "{ torn")],
            ["not an object", (w) => fs.writeFileSync(path.join(w.storeDir, meta), "[1]")],
            ["names a neighbouring file", (w) => w.damageHead((m) => ({ ...m, binFile: `${SESSION}.sandbox.v7.bin` }))],
            ["names a path", (w) => w.damageHead((m) => ({ ...m, binFile: `../${SESSION}.sandbox.v1.bin` }))],
            ["has no real digest", (w) => w.damageHead((m) => ({ ...m, contentHash: "ABC" }))],
            ["has a fractional version", (w) => w.damageHead((m) => ({ ...m, version: 1.5 }))],
        ]) {
            const w = makeFs();
            await first(w);
            w.plant(`${SESSION}.sandbox.v7.bin`, "a neighbour");
            damage(w);
            const before = w.names().map((name) => [name, fs.readFileSync(path.join(w.storeDir, name), "utf8")]);
            expect(await rejection(w.store.probeSnapshotArchive(SESSION)), label).toMatchObject({ code: "ARCHIVE_CORRUPT" });
            expect(await rejection(w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t9", archiveBytes: bytes("x"), codec: "brotli" })), label).toMatchObject({ code: "ARCHIVE_CORRUPT" });
            expect(w.names().map((name) => [name, fs.readFileSync(path.join(w.storeDir, name), "utf8")]), label).toEqual(before);
        }
        const w = makeFs();
        fs.mkdirSync(path.join(w.storeDir, meta));
        expect(await rejection(w.store.probeSnapshotArchive(SESSION))).toMatchObject({ code: "EISDIR" });
    });
});

describe("opaque names and session ids", () => {
    it("accepts only conforming session ids and only the names a store writes", () => {
        for (const id of ["sess-1", "A", "a_b-C9", "x".repeat(128)]) expect(isOpaqueSessionId(id), id).toBe(true);
        for (const id of ["", "S.e1", "../x", "a/b", "a b", "x".repeat(129), 42, null]) expect(isOpaqueSessionId(id), String(id)).toBe(false);

        const record = `S.turn-commit.${"a".repeat(32)}.${"b".repeat(64)}.json`;
        expect(parseOpaqueObjectName("S", "S.sandbox.bin")).toEqual({ epoch: 0, kind: "archive" });
        expect(parseOpaqueObjectName("S", "S.e12.sandbox.v3.bin")).toEqual({ epoch: 12, kind: "fs-archive", version: 3 });
        expect(parseOpaqueObjectName("S", "S.e1.sandbox.meta.json")).toEqual({ epoch: 1, kind: "fs-meta" });
        expect(parseOpaqueObjectName("S", record)).toEqual({ epoch: 0, kind: "turn-commit" });
        for (const name of [
            "S.e01.sandbox.bin", "S.e0.sandbox.bin", "S.e1.5.sandbox.bin", "S.sandbox.v01.bin", "S.sandbox.v0.bin", "S.e99999999999999999.sandbox.bin",
            `S.turn-commit.${"a".repeat(32)}.json`, `S.turn-commit.${"A".repeat(32)}.${"b".repeat(64)}.json`, `S.turn-commit.${"a".repeat(32)}.${"B".repeat(64)}.json`,
            "S.sandbox.bin.bak", "S.sandbox.meta.json.tmp-1", "Sx.sandbox.bin", "S.tar.gz",
        ]) {
            expect(parseOpaqueObjectName("S", name), name).toBeNull();
        }
        // A non-conforming id owns no opaque name, not even one that would match it literally.
        expect(parseOpaqueObjectName("S.e1", "S.e1.sandbox.bin")).toBeNull();
        expect(turnCommitObjectName("S", undefined, "t1", "b".repeat(64))).toBe(`S.turn-commit.${turnCommitSuffix("t1")}.${"b".repeat(64)}.json`);
        expect(() => turnCommitObjectName("S", undefined, "t1", "B".repeat(64))).toThrow(/ARCHIVE_INVALID/);
        expect(() => turnCommitObjectName("S", 2, "t1", "b".repeat(32))).toThrow(/ARCHIVE_INVALID/);
    });
});

describe("a large turn result is stored as a bounded compact record", () => {
    it("keeps a result that fits, drops the events of one that does not, and truncates the rest", () => {
        const small = { type: "completed", content: "hello", events: [{ n: 1 }] };
        expect(fitTurnCommit("k", small)).toEqual({ turnCommit: { turnKey: "k", result: small }, record: "stored" });

        const withEvents = { type: "completed", content: "answer", events: [{ blob: "e".repeat(REMOTE_TURN_COMMIT_MAX_BYTES) }] };
        expect(fitTurnCommit("k", withEvents)).toEqual({ turnCommit: { turnKey: "k", result: { type: "completed", content: "answer" } }, record: "compacted" });

        const huge = { type: "completed", status: "ok", content: "c".repeat(REMOTE_TURN_COMMIT_MAX_BYTES * 3), extra: { nested: "n".repeat(REMOTE_TURN_COMMIT_MAX_BYTES) }, events: [] };
        const fit = fitTurnCommit("k", huge);
        expect(fit.record).toBe("compacted");
        expect(fit.turnCommit.result).toMatchObject({ type: "completed", status: "ok", truncated: true });
        expect(fit.turnCommit.result.content.length).toBeLessThan(huge.content.length);
        expect(Buffer.byteLength(JSON.stringify(fit.turnCommit), "utf8")).toBeLessThanOrEqual(REMOTE_TURN_COMMIT_MAX_BYTES);
        expect(fitTurnCommit("k", "x".repeat(REMOTE_TURN_COMMIT_MAX_BYTES * 2)).turnCommit.result).toEqual({ truncated: true });
    });

    it("the compact record is accepted by both stores", async () => {
        for (const make of [makeFs, makeBlob]) {
            const w = make();
            const { turnCommit } = fitTurnCommit("t1", { type: "completed", content: "c".repeat(REMOTE_TURN_COMMIT_MAX_BYTES * 2) });
            await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit });
            expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual(turnCommit);
        }
    });

    it("never throws for a result that is not JSON data: it gets the compact record, which both stores accept", async () => {
        const cyclic = { type: "completed", content: "kept" };
        cyclic.self = cyclic;
        const throwing = { get type() { throw new Error("getter"); } };
        for (const [label, result] of [["BigInt", { type: "completed", n: 1n }], ["cycle", cyclic], ["undefined", undefined], ["function", () => 1], ["throwing getter", throwing]]) {
            const fit = fitTurnCommit("k", result);
            expect(fit.record, label).toBe("compacted");
            expect(fit.turnCommit.result, label).toMatchObject({ truncated: true });
            expect(() => JSON.stringify(fit.turnCommit), label).not.toThrow();
        }
        expect(fitTurnCommit("k", cyclic).turnCommit.result).toEqual({ truncated: true, type: "completed", content: "kept" });
        for (const make of [makeFs, makeBlob]) {
            const w = make();
            const { turnCommit } = fitTurnCommit("t1", { type: "completed", n: 1n });
            await w.store.commitSnapshotArchive(SESSION, { baseVersion: 0, turnKey: "t1", archiveBytes: bytes("one"), codec: "brotli", turnCommit });
            expect(await w.store.readTrustedTurnCommit(SESSION)).toEqual({ turnKey: "t1", result: { truncated: true, type: "completed" } });
        }
    });
});
