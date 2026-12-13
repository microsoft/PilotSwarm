/**
 * Issue 317, second pass: regressions for the traces that the widened TLA+ model
 * (docs/formal/session-orchestration/SnapshotStore.tla, batch ss2) found.
 *
 * F1: a delete or an in-place extract of the local session folder that stops part-way
 *     (a process crash, or an error such as ENOTEMPTY) left a partial folder under the
 *     session's name. The folder kept workspace.yaml and lost its turn sentinel, so the
 *     next turn preamble trusted it, or the sweep's legacy path uploaded it.
 * F1b: the same for the preamble's own discard in session-lifecycle.ts.
 * F2: item 4 of issue 317, a legacy upload after a stale probe replaced a versioned commit.
 * Reaper: the sweep deleted a hydrate's temp root while the hydrate still used it, and the
 *     hydrate put the damaged folder in place.
 *
 * Third pass: one rule closes F1, F1b and the reaper race in both stores (a folder leaves its
 * name by one rename before it is deleted, and a hydrate installs its temp root by one rename
 * of the entry that the reaper takes), and a condition on the legacy upload closes F2.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto, { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionBlobStore } from "../../src/blob-store.ts";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import { SessionManager } from "../../src/session-manager.ts";
import { runTurnCommit, runTurnPreamble } from "../../src/session-lifecycle.ts";
import { readSnapshotMarker, readTurnSentinel, writeTurnSentinel } from "../../src/snapshot-protocol.ts";
import { makeSessionLayout } from "../helpers/snapshot-conformance.js";

const roots = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
});

/** An in-memory blob container with Put Blob conditions, enough for SessionBlobStore's snapshot paths. */
function makeMemoryContainer() {
    const blobs = new Map();
    let etagCounter = 0;
    const notFound = () => Object.assign(new Error("The specified blob does not exist."), {
        statusCode: 404,
        details: { errorCode: "BlobNotFound" },
    });
    // Put Blob conditions, as Azure checks them: If-None-Match "*" and If-Match <etag>.
    const checkConditions = (name, conditions = {}) => {
        const current = blobs.get(name);
        if (conditions.ifNoneMatch === "*" && current) {
            throw Object.assign(new Error("BlobAlreadyExists"), { statusCode: 409, code: "BlobAlreadyExists" });
        }
        if (conditions.ifMatch && (!current || current.etag !== conditions.ifMatch)) {
            throw Object.assign(new Error("ConditionNotMet"), { statusCode: 412, code: "ConditionNotMet" });
        }
    };
    const put = (name, body, metadata) => {
        blobs.set(name, { body: Buffer.from(body), metadata: { ...(metadata ?? {}) }, etag: `"e${++etagCounter}"` });
    };
    const containerClient = {
        getBlockBlobClient(name) {
            return {
                url: `https://example.test/${name}`,
                async getProperties() {
                    const blob = blobs.get(name);
                    if (!blob) throw notFound();
                    return { metadata: { ...blob.metadata }, etag: blob.etag, contentLength: blob.body.length };
                },
                async upload(body, _length, options = {}) {
                    checkConditions(name, options.conditions);
                    put(name, body, options.metadata);
                },
                async uploadFile(filePath, options = {}) {
                    checkConditions(name, options.conditions);
                    put(name, fs.readFileSync(filePath), options.metadata);
                },
                async downloadToFile(filePath) {
                    const blob = blobs.get(name);
                    if (!blob) throw notFound();
                    fs.writeFileSync(filePath, blob.body);
                    return { metadata: { ...blob.metadata } };
                },
                async deleteIfExists() { blobs.delete(name); },
                async exists() { return blobs.has(name); },
            };
        },
        async *listBlobsFlat() {},
    };
    return { containerClient, blobs };
}

/** The two session stores. Each test runs on both: the rules are the same for both. */
const STORE_KINDS = ["blob", "filesystem"];

function makeHarness(kind = "blob") {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-hostile-"));
    roots.push(root);
    const sessionStateDir = path.join(root, "session-state");
    fs.mkdirSync(sessionStateDir, { recursive: true });
    const storeDir = path.join(root, "store");
    const memory = makeMemoryContainer();
    const makeStore = (stateDir) => kind === "blob"
        ? new SessionBlobStore({ containerClient: memory.containerClient, containerName: "test-container", sessionStateDir: stateDir })
        : new FilesystemSessionStore(storeDir, stateDir);
    const store = makeStore(sessionStateDir);
    const sessionId = `hostile-${randomUUID()}`;
    const sessionDir = path.join(sessionStateDir, sessionId);
    const legacyTar = path.join(storeDir, `${sessionId}.tar.gz`);
    const ctxFor = (turnKey) => ({
        store,
        sessionStateDir,
        sessionId,
        transcriptEpoch: 0,
        expectedVersion: 0,
        turnKey,
        dropWarmSession: async () => {},
        trace: () => {},
    });

    /** The stored legacy archive is cut to half its length. */
    const truncateStoredLegacy = () => {
        if (kind === "blob") {
            const blob = memory.blobs.get(`${sessionId}.tar.gz`);
            blob.body = blob.body.subarray(0, Math.floor(blob.body.length / 2));
        } else {
            fs.truncateSync(legacyTar, Math.floor(fs.statSync(legacyTar).size / 2));
        }
    };
    const hasStoredLegacy = () => (kind === "blob" ? memory.blobs.has(`${sessionId}.tar.gz`) : fs.existsSync(legacyTar));

    /** A second worker of the same session: its own local folder, the same store. */
    const otherWorkerStore = () => {
        const otherStateDir = path.join(root, "other-session-state");
        fs.mkdirSync(otherStateDir, { recursive: true });
        makeSessionLayout(otherStateDir, sessionId, "other-worker");
        return makeStore(otherStateDir);
    };

    /**
     * Hold this worker's legacy path (checkpoint or dehydrate) after its probe, while it writes
     * its archive: the archive's bytes are written, the end of the file is held back.
     * `started` resolves when the legacy path has probed and is archiving; `release()` lets it
     * go on to its write.
     */
    const holdLegacyArchive = () => {
        const realCreateWriteStream = fs.createWriteStream.bind(fs);
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        let reached;
        const started = new Promise((resolve) => { reached = resolve; });
        vi.spyOn(fs, "createWriteStream").mockImplementation((p, options) => {
            const name = path.basename(String(p));
            // blob store: <tmp>/<id>.tar; filesystem store: <store>/<id>.tar.gz.staging-...
            if (name !== `${sessionId}.tar` && !name.startsWith(`${sessionId}.tar.gz.staging-`)) {
                return realCreateWriteStream(p, options);
            }
            const file = realCreateWriteStream(p, options);
            reached();
            return new Writable({
                write(chunk, encoding, callback) { file.write(chunk, encoding, callback); },
                final(callback) { gate.then(() => file.end(callback)); },
            });
        });
        return { started, release };
    };

    return {
        kind, root, sessionStateDir, sessionId, sessionDir, store, memory, ctxFor,
        storeDir, truncateStoredLegacy, hasStoredLegacy, otherWorkerStore, holdLegacyArchive,
    };
}

/** One saved turn: preamble, sentinel, a change, commit. */
async function runSavedTurn(h, turnKey) {
    const ctx = h.ctxFor(turnKey);
    const pre = await runTurnPreamble(ctx);
    writeTurnSentinel(h.sessionDir, turnKey);
    fs.appendFileSync(path.join(h.sessionDir, "events.jsonl"), `{"turn":"${turnKey}"}\n`);
    const committed = await runTurnCommit(ctx, pre.baseVersion, { type: "completed", content: turnKey });
    expect(committed.published).toBe(true);
    return committed;
}

/**
 * Make the next recursive delete of the session folder `target` stop part-way: it removes
 * `victims` (paths relative to the folder), then fails as a delete does when a writer adds a
 * file under it. The delete is caught wherever the folder is at that time: under the
 * session's name (the code before the fix), moved to a `.ps-evict-` name, or moved into a
 * hydrate's temp root as `.replaced` (the code with the fix).
 */
function tearNextDeleteOf(target, victims) {
    const realRm = fs.rmSync.bind(fs);
    const stateDir = path.dirname(path.resolve(target));
    const sessionId = path.basename(target);
    const folderBehind = (p) => {
        const resolved = path.resolve(String(p));
        if (resolved === path.resolve(target)) return resolved;
        if (path.dirname(resolved) !== stateDir) return null;
        const name = path.basename(resolved);
        if (name.startsWith(`.ps-evict-${sessionId}-`)) return resolved;
        const replaced = path.join(resolved, ".replaced");
        if (name.startsWith(`.ps-hydrate-${sessionId}-`) && fs.existsSync(replaced)) return replaced;
        return null;
    };
    let torn = 0;
    vi.spyOn(fs, "rmSync").mockImplementation((p, options) => {
        const folder = torn === 0 ? folderBehind(p) : null;
        if (folder) {
            torn++;
            for (const victim of victims) realRm(path.join(folder, victim), { recursive: true, force: true });
            throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${folder}'`), { code: "ENOTEMPTY" });
        }
        return realRm(p, options);
    });
    return () => torn;
}

/**
 * Hold a hydrate at the end of its extract: the archive's bytes are delivered, the end of the
 * stream is held back. tar has written every file and waits for the end, as an extract that is
 * still running does. `release()` lets the extract end.
 */
function holdExtractOpen(sessionId) {
    const realCreateReadStream = fs.createReadStream.bind(fs);
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let reached;
    const delivered = new Promise((resolve) => { reached = resolve; });
    vi.spyOn(fs, "createReadStream").mockImplementation((p, options) => {
        if (!String(p).includes(sessionId)) return realCreateReadStream(p, options);
        const body = fs.readFileSync(p);
        return Readable.from((async function* () {
            yield body;
            reached();
            await gate;
        })());
    });
    return { delivered, release };
}

/** The folder that holds the extracted session files in a hydrate's temp root (or in a temp root that was moved). */
function extractedFolder(root, sessionId) {
    const nested = path.join(root, sessionId);
    return fs.existsSync(nested) ? nested : root;
}

/** The hydrate's temp root, once every file in `names` is extracted under it. */
async function extractedTempRoot(sessionStateDir, sessionId, names) {
    const deadline = Date.now() + 15_000;
    for (;;) {
        const root = fs.readdirSync(sessionStateDir).find((name) => name.startsWith(`.ps-hydrate-${sessionId}-`));
        if (root && names.every((name) => fs.existsSync(path.join(extractedFolder(path.join(sessionStateDir, root), sessionId), name)))) {
            return path.join(sessionStateDir, root);
        }
        if (Date.now() > deadline) throw new Error(`the hydrate did not extract ${names.join(", ")} into a temp root`);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

/**
 * The sweep's reaper deletes the temp root of a hydrate that is still running (the root is
 * older than the reap age). Its delete removes `victims` from the extracted folder, then
 * stops, as a delete does while a writer adds files. The delete is caught wherever the root
 * is at that time: under its own name (the code before the fix) or moved to a `.ps-evict-`
 * name (the code with the fix).
 */
async function reapTempRootPartWay(h, tempRoot, victims) {
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
    fs.utimesSync(tempRoot, twoHoursAgo, twoHoursAgo);
    const realRm = fs.rmSync.bind(fs);
    const rootName = path.basename(tempRoot);
    let torn = 0;
    vi.spyOn(fs, "rmSync").mockImplementation((p, options) => {
        const resolved = path.resolve(String(p));
        if (torn === 0 && path.dirname(resolved) === h.sessionStateDir && path.basename(resolved).includes(rootName)) {
            torn++;
            for (const victim of victims) realRm(path.join(extractedFolder(resolved, h.sessionId), victim), { recursive: true, force: true });
            throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${resolved}'`), { code: "ENOTEMPTY" });
        }
        return realRm(p, options);
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const manager = new SessionManager(undefined, h.store, {}, h.sessionStateDir);
    await manager.sweepIdleSessions(1_000);
    warnSpy.mockRestore();
    return torn;
}

/**
 * A reaper in another process takes the hydrate's temp root while the hydrate's installing
 * rename is in flight. rename(2) resolves the folder that holds its source first, and looks
 * the source up in that folder afterwards; the other process can run between the two. At that
 * point of the first rename onto the session's name, this helper does what that reaper does:
 * it moves the temp root to a `.ps-evict-` name and removes `victims` from it. Then it completes
 * the rename as the kernel does: in the folder that was resolved, wherever that folder is now.
 */
function reapDuringInstallRename(h, victims) {
    const realRename = fs.renameSync.bind(fs);
    let fired = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (fired || path.resolve(String(to)) !== h.sessionDir) return realRename(from, to);
        fired++;
        const source = path.resolve(String(from));
        const resolvedParent = fs.statSync(path.dirname(source));
        const rootName = fs.readdirSync(h.sessionStateDir).find((name) => name.startsWith(`.ps-hydrate-${h.sessionId}-`));
        const reaped = path.join(h.sessionStateDir, `.ps-evict-${rootName}-other-process`);
        realRename(path.join(h.sessionStateDir, rootName), reaped);
        for (const victim of victims) fs.rmSync(path.join(extractedFolder(reaped, h.sessionId), victim), { recursive: true, force: true });
        const parentNow = [h.sessionStateDir, reaped].find((dir) => {
            const stat = fs.statSync(dir);
            return stat.dev === resolvedParent.dev && stat.ino === resolvedParent.ino;
        });
        return realRename(path.join(parentNow, path.basename(source)), to);
    });
    return () => fired;
}

describe.each(STORE_KINDS)("issue 317: a local delete or extract that stops part-way (F1, F1b), %s store", (kind) => {
    it("hydrateSnapshot: a failed replace of a dirty folder leaves nothing that the next turn trusts", async () => {
        const h = makeHarness(kind);
        makeSessionLayout(h.sessionStateDir, h.sessionId, "golden");
        await runSavedTurn(h, "t1");
        const savedEvents = fs.readFileSync(path.join(h.sessionDir, "events.jsonl"), "utf8");

        // Turn t2 starts and is stopped: the folder holds an unsaved turn under its sentinel.
        writeTurnSentinel(h.sessionDir, "t2");
        fs.writeFileSync(path.join(h.sessionDir, "events.jsonl"), "unsaved turn t2\n");

        // The retry's hydrate deletes the old folder. The delete removes the sentinel and
        // one session file, then stops. The marker and workspace.yaml survive.
        const tornCount = tearNextDeleteOf(h.sessionDir, [".ps-turn-inprogress", "session.db"]);
        await runTurnPreamble(h.ctxFor("t2")).catch(() => undefined);
        expect(tornCount()).toBe(1);
        vi.restoreAllMocks();

        // Whatever the first attempt did, the next attempt must run on the saved turn t1.
        const pre = await runTurnPreamble(h.ctxFor("t2"));
        expect(pre.baseVersion).toBe(1);
        expect(fs.readFileSync(path.join(h.sessionDir, "events.jsonl"), "utf8")).toBe(savedEvents);
        expect(fs.existsSync(path.join(h.sessionDir, "session.db"))).toBe(true);
        expect(readTurnSentinel(h.sessionDir)).toBeNull();
    });

    it("dehydrate: a failed local delete after the upload leaves no partial folder under the session's name", async () => {
        const h = makeHarness(kind);
        makeSessionLayout(h.sessionStateDir, h.sessionId, "legacy-only");

        const tornCount = tearNextDeleteOf(h.sessionDir, ["events.jsonl", "session.db", "files"]);
        await h.store.dehydrate(h.sessionId, { reason: "eviction" }).catch(() => undefined);
        expect(tornCount()).toBe(1);
        vi.restoreAllMocks();

        expect(h.hasStoredLegacy()).toBe(true);
        expect(fs.existsSync(h.sessionDir)).toBe(false);
    });

    it("hydrate (legacy): an extract that stops part-way leaves no partial folder under the session's name", async () => {
        const h = makeHarness(kind);
        makeSessionLayout(h.sessionStateDir, h.sessionId, "legacy-only");
        // A file that does not compress, so that half of the archive holds only part of the folder.
        fs.writeFileSync(path.join(h.sessionDir, "files", "big.bin"), crypto.randomBytes(2 * 1024 * 1024));
        await h.store.checkpoint(h.sessionId);
        fs.rmSync(h.sessionDir, { recursive: true, force: true });
        h.truncateStoredLegacy();

        await expect(h.store.hydrate(h.sessionId)).rejects.toThrow();
        expect(fs.existsSync(h.sessionDir)).toBe(false);
    });

    // Finding F1b. The turn preamble discards an untrusted folder when the store is empty.
    it("preamble: a discard on an empty store that stops part-way leaves nothing; the next turn starts fresh", async () => {
        const h = makeHarness(kind);
        makeSessionLayout(h.sessionStateDir, h.sessionId, "first-turn");
        // A first turn that was stopped: nothing is saved, the sentinel is dirty.
        writeTurnSentinel(h.sessionDir, "t1", { freshChain: true });
        fs.writeFileSync(path.join(h.sessionDir, "events.jsonl"), "unsaved turn t1\n");

        const tornCount = tearNextDeleteOf(h.sessionDir, [".ps-turn-inprogress", "session.db"]);
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        await runTurnPreamble(h.ctxFor("t2")).catch(() => undefined);
        expect(tornCount()).toBe(1);
        vi.restoreAllMocks();
        warnSpy.mockRestore();

        // No folder under the session's name for the sweep to upload or a turn to trust.
        expect(fs.existsSync(h.sessionDir)).toBe(false);
        const pre = await runTurnPreamble(h.ctxFor("t2"));
        expect(pre.kind).toBe("fresh");
        expect(fs.existsSync(h.sessionDir)).toBe(false);
    });
});

describe("issue 317: the sweep's local delete stops part-way (F1)", () => {
    it("sweepIdleSessions: a failed delete of a committed folder leaves nothing that the next turn trusts", async () => {
        const h = makeHarness();
        makeSessionLayout(h.sessionStateDir, h.sessionId, "golden");
        await runSavedTurn(h, "t1");
        const savedEvents = fs.readFileSync(path.join(h.sessionDir, "events.jsonl"), "utf8");
        expect(readSnapshotMarker(h.sessionDir)?.version).toBe(1);

        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        const manager = new SessionManager(undefined, h.store, {}, h.sessionStateDir);
        manager.sessionLastTouchedAt.set(h.sessionId, Date.now() - 60_000);
        // The sweep's delete removes the conversation files, then stops. The marker and
        // workspace.yaml survive.
        const tornCount = tearNextDeleteOf(h.sessionDir, ["events.jsonl", "session.db"]);
        await manager.sweepIdleSessions(1_000);
        expect(tornCount()).toBe(1);
        vi.restoreAllMocks();
        warnSpy.mockRestore();

        const pre = await runTurnPreamble(h.ctxFor("t2"));
        expect(pre.baseVersion).toBe(1);
        expect(fs.readFileSync(path.join(h.sessionDir, "events.jsonl"), "utf8")).toBe(savedEvents);
        expect(fs.existsSync(path.join(h.sessionDir, "session.db"))).toBe(true);
    });
});

// Finding F2: item 4 of issue 317. A legacy write that follows a stale probe must not
// replace a versioned commit. The write loses, the local files stay, the error says why.
describe.each(STORE_KINDS)("issue 317 item 4: a legacy write after a stale probe (F2), %s store", (kind) => {
    for (const op of ["checkpoint", "dehydrate"]) {
        it(`${op}: a versioned commit that lands between the probe and the write is kept`, async () => {
            const h = makeHarness(kind);
            makeSessionLayout(h.sessionStateDir, h.sessionId, "legacy-only");
            const localEvents = fs.readFileSync(path.join(h.sessionDir, "events.jsonl"), "utf8");
            vi.spyOn(console, "warn").mockImplementation(() => {});

            // This worker's legacy path probes an empty store and starts to archive. Another
            // worker then commits version 1 to the same store. Then the legacy path writes.
            const hold = h.holdLegacyArchive();
            const attempt = h.store[op](h.sessionId).then(() => "written", (error) => error);
            try {
                await hold.started;
                await h.otherWorkerStore().commitSnapshot(h.sessionId, { baseVersion: 0, turnKey: "t1" });
            } finally {
                hold.release();
            }
            const outcome = await attempt;
            vi.restoreAllMocks();

            const head = await h.store.probeSnapshot(h.sessionId);
            expect(head.version).toBe(1);
            expect(head.turnKey).toBe("t1");
            // The lost write reports itself and keeps the local files.
            expect(outcome).toBeInstanceOf(Error);
            expect(outcome.message).toMatch(/changed after it was probed/);
            expect(fs.readFileSync(path.join(h.sessionDir, "events.jsonl"), "utf8")).toBe(localEvents);

            // The caller's next attempt probes again, sees the commit, and writes nothing.
            await h.store[op](h.sessionId);
            expect((await h.store.probeSnapshot(h.sessionId)).version).toBe(1);
        });
    }
});

// The filesystem store reads its head from a file. A head that cannot be read is unknown, not
// absent: a legacy write must not go on (the blob store's rule for a failed probe).
describe("issue 317: a legacy write on a head that cannot be read, filesystem store", () => {
    for (const op of ["checkpoint", "dehydrate"]) {
        it(`${op}: an unreadable head is unknown; the versioned commit is kept`, async () => {
            const h = makeHarness("filesystem");
            makeSessionLayout(h.sessionStateDir, h.sessionId, "legacy-only");
            await h.otherWorkerStore().commitSnapshot(h.sessionId, { baseVersion: 0, turnKey: "t1" });

            const metaFile = path.join(h.storeDir, `${h.sessionId}.meta.json`);
            const realReadFile = fs.readFileSync.bind(fs);
            vi.spyOn(fs, "readFileSync").mockImplementation((p, options) => {
                if (path.resolve(String(p)) === metaFile) {
                    throw Object.assign(new Error(`EACCES: permission denied, open '${metaFile}'`), { code: "EACCES" });
                }
                return realReadFile(p, options);
            });
            const outcome = await h.store[op](h.sessionId).then(() => "written", (error) => error);
            vi.restoreAllMocks();

            const head = await h.store.probeSnapshot(h.sessionId);
            expect(head.version).toBe(1);
            expect(head.turnKey).toBe("t1");
            expect(outcome).toBeInstanceOf(Error);
            expect(outcome.code).toBe("EACCES");
            expect(fs.existsSync(path.join(h.sessionDir, "workspace.yaml"))).toBe(true);
        });

        it(`${op}: a read of the head that fails after the check has read it does not make the head absent`, async () => {
            const h = makeHarness("filesystem");
            makeSessionLayout(h.sessionStateDir, h.sessionId, "legacy-only");
            vi.spyOn(console, "warn").mockImplementation(() => {});

            // The legacy path probes an empty store and archives. A second worker commits
            // version 1. From then on, each check may read the head file once; a second read
            // of it fails, as a disk does that fails now and then.
            const metaFile = path.join(h.storeDir, `${h.sessionId}.meta.json`);
            const realReadFile = fs.readFileSync.bind(fs);
            const hold = h.holdLegacyArchive();
            const attempt = h.store[op](h.sessionId).then(() => "written", (error) => error);
            try {
                await hold.started;
                await h.otherWorkerStore().commitSnapshot(h.sessionId, { baseVersion: 0, turnKey: "t1" });
                let reads = 0;
                vi.spyOn(fs, "readFileSync").mockImplementation((p, options) => {
                    if (path.resolve(String(p)) === metaFile && ++reads > 1) {
                        throw Object.assign(new Error(`EIO: i/o error, read '${metaFile}'`), { code: "EIO" });
                    }
                    return realReadFile(p, options);
                });
            } finally {
                hold.release();
            }
            const outcome = await attempt;
            vi.restoreAllMocks();

            const head = await h.store.probeSnapshot(h.sessionId);
            expect(head.version).toBe(1);
            expect(head.turnKey).toBe("t1");
            expect(outcome).toBeInstanceOf(Error);
            expect(fs.existsSync(path.join(h.sessionDir, "workspace.yaml"))).toBe(true);
        });
    }
});

// A hydrate extracts only this session's folder from the archive (the temp root becomes the
// session folder). An archive that holds another session's folder must not be installed.
describe("issue 317: an archive that holds another session's folder, blob store", () => {
    it("hydrateSnapshot and hydrate (legacy): the archive is refused and no folder is put in place", async () => {
        const h = makeHarness("blob");
        const otherId = `other-${randomUUID()}`;
        makeSessionLayout(h.sessionStateDir, otherId, "other-session");
        await h.store.commitSnapshot(otherId, { baseVersion: 0, turnKey: "t1" });
        h.memory.blobs.set(`${h.sessionId}.tar.gz`, h.memory.blobs.get(`${otherId}.tar.gz`));
        vi.spyOn(console, "warn").mockImplementation(() => {});

        await expect(h.store.hydrateSnapshot(h.sessionId)).rejects.toThrow();
        expect(fs.existsSync(h.sessionDir)).toBe(false);
        await expect(h.store.hydrate(h.sessionId)).rejects.toThrow();
        expect(fs.existsSync(h.sessionDir)).toBe(false);
    });
});

// Review finding 1 of the second pass. The sweep reaps hydrate temp roots older than one hour.
// A hydrate that is still extracting after that hour must never put a damaged folder in place.
describe.each(STORE_KINDS)("issue 317: the sweep reaps the temp root of a running hydrate, %s store", (kind) => {
    it("hydrateSnapshot: a reaped temp root is not put in place; the next turn runs on the saved turn", async () => {
        const h = makeHarness(kind);
        makeSessionLayout(h.sessionStateDir, h.sessionId, "golden");
        await runSavedTurn(h, "t1");
        const savedEvents = fs.readFileSync(path.join(h.sessionDir, "events.jsonl"), "utf8");
        // Turn t2 starts and is stopped, so its retry hydrates version 1.
        writeTurnSentinel(h.sessionDir, "t2");
        fs.writeFileSync(path.join(h.sessionDir, "events.jsonl"), "unsaved turn t2\n");

        const hold = holdExtractOpen(h.sessionId);
        const attempt = runTurnPreamble(h.ctxFor("t2")).then(() => "hydrated", (error) => error);
        try {
            await hold.delivered;
            const tempRoot = await extractedTempRoot(h.sessionStateDir, h.sessionId, ["events.jsonl", "session.db", "workspace.yaml"]);
            // The sweep's reaper takes the root. Its delete removes the conversation files, then stops.
            expect(await reapTempRootPartWay(h, tempRoot, ["events.jsonl", "session.db"])).toBe(1);
        } finally {
            hold.release();
        }
        const outcome = await attempt;
        vi.restoreAllMocks();

        // The hydrate did not put the damaged folder in place: the next attempt runs on turn t1.
        const pre = await runTurnPreamble(h.ctxFor("t2"));
        expect(pre.baseVersion).toBe(1);
        expect(fs.existsSync(path.join(h.sessionDir, "session.db"))).toBe(true);
        expect(fs.readFileSync(path.join(h.sessionDir, "events.jsonl"), "utf8")).toBe(savedEvents);
        // The reaped hydrate failed and said why.
        expect(outcome).toBeInstanceOf(Error);
        expect(outcome.message).toMatch(/temp root .* was removed while the hydrate ran/);
    });

    it("hydrateSnapshot: a temp root that another process reaps during the installing rename is not put in place", async () => {
        const h = makeHarness(kind);
        makeSessionLayout(h.sessionStateDir, h.sessionId, "golden");
        await runSavedTurn(h, "t1");
        const savedEvents = fs.readFileSync(path.join(h.sessionDir, "events.jsonl"), "utf8");
        writeTurnSentinel(h.sessionDir, "t2");
        fs.writeFileSync(path.join(h.sessionDir, "events.jsonl"), "unsaved turn t2\n");

        const reapedCount = reapDuringInstallRename(h, ["events.jsonl", "session.db"]);
        const outcome = await runTurnPreamble(h.ctxFor("t2")).then(() => "hydrated", (error) => error);
        expect(reapedCount()).toBe(1);
        vi.restoreAllMocks();

        // The install and the reap are renames of one entry: the reap won, so the install failed.
        const pre = await runTurnPreamble(h.ctxFor("t2"));
        expect(pre.baseVersion).toBe(1);
        expect(fs.existsSync(path.join(h.sessionDir, "session.db"))).toBe(true);
        expect(fs.readFileSync(path.join(h.sessionDir, "events.jsonl"), "utf8")).toBe(savedEvents);
        expect(outcome).toBeInstanceOf(Error);
        expect(outcome.message).toMatch(/temp root .* was removed while the hydrate ran/);
    });

    it("hydrate (legacy): a reaped temp root is not put in place", async () => {
        const h = makeHarness(kind);
        makeSessionLayout(h.sessionStateDir, h.sessionId, "legacy-only");
        await h.store.checkpoint(h.sessionId);
        fs.rmSync(h.sessionDir, { recursive: true, force: true });

        const hold = holdExtractOpen(h.sessionId);
        const attempt = h.store.hydrate(h.sessionId).then(() => "hydrated", (error) => error);
        try {
            await hold.delivered;
            const tempRoot = await extractedTempRoot(h.sessionStateDir, h.sessionId, ["events.jsonl", "session.db", "workspace.yaml"]);
            expect(await reapTempRootPartWay(h, tempRoot, ["events.jsonl", "session.db"])).toBe(1);
        } finally {
            hold.release();
        }
        const outcome = await attempt;
        vi.restoreAllMocks();

        expect(fs.existsSync(h.sessionDir)).toBe(false);
        expect(outcome).toBeInstanceOf(Error);
        expect(outcome.message).toMatch(/temp root .* was removed while the hydrate ran/);
    });
});
