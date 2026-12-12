/**
 * Issue 317, second pass: regressions for the traces that the widened TLA+ model
 * (docs/formal/session-orchestration/SnapshotStore.tla, batch ss2) found.
 *
 * F1: a delete or an in-place extract of the local session folder that stops part-way
 *     (a process crash, or an error such as ENOTEMPTY) left a partial folder under the
 *     session's name. The folder kept workspace.yaml and lost its turn sentinel, so the
 *     next turn preamble trusted it, or the sweep's legacy path uploaded it.
 * F1b (open): the same for the preamble's own discard in session-lifecycle.ts.
 * F2 (open): item 4 of issue 317, a legacy upload after a stale probe.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto, { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionBlobStore } from "../../src/blob-store.ts";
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
    const hooks = { beforeUploadFile: null };
    const notFound = () => Object.assign(new Error("The specified blob does not exist."), {
        statusCode: 404,
        details: { errorCode: "BlobNotFound" },
    });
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
                    const current = blobs.get(name);
                    const conditions = options.conditions ?? {};
                    if (conditions.ifNoneMatch === "*" && current) throw Object.assign(new Error("BlobAlreadyExists"), { statusCode: 409 });
                    if (conditions.ifMatch && (!current || current.etag !== conditions.ifMatch)) {
                        throw Object.assign(new Error("ConditionNotMet"), { statusCode: 412 });
                    }
                    put(name, body, options.metadata);
                },
                async uploadFile(filePath, options = {}) {
                    if (hooks.beforeUploadFile) await hooks.beforeUploadFile(name);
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
    return { containerClient, blobs, hooks };
}

function makeHarness() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-hostile-"));
    roots.push(root);
    const sessionStateDir = path.join(root, "session-state");
    fs.mkdirSync(sessionStateDir, { recursive: true });
    const memory = makeMemoryContainer();
    const store = new SessionBlobStore({
        containerClient: memory.containerClient,
        containerName: "test-container",
        sessionStateDir,
    });
    const sessionId = `hostile-${randomUUID()}`;
    const sessionDir = path.join(sessionStateDir, sessionId);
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
    return { root, sessionStateDir, sessionId, sessionDir, store, memory, ctxFor, tarBlob: `${sessionId}.tar.gz` };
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

describe("issue 317 second pass: a local delete that stops part-way (F1)", () => {
    it("hydrateSnapshot: a failed replace of a dirty folder leaves nothing that the next turn trusts", async () => {
        const h = makeHarness();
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

    it("dehydrate: a failed local delete after the upload leaves no partial folder under the session's name", async () => {
        const h = makeHarness();
        makeSessionLayout(h.sessionStateDir, h.sessionId, "legacy-only");

        const tornCount = tearNextDeleteOf(h.sessionDir, ["events.jsonl", "session.db", "files"]);
        await h.store.dehydrate(h.sessionId, { reason: "eviction" }).catch(() => undefined);
        expect(tornCount()).toBe(1);
        vi.restoreAllMocks();

        expect(h.memory.blobs.has(h.tarBlob)).toBe(true);
        expect(fs.existsSync(h.sessionDir)).toBe(false);
    });

    it("hydrate (legacy): an extract that stops part-way leaves no partial folder under the session's name", async () => {
        const h = makeHarness();
        makeSessionLayout(h.sessionStateDir, h.sessionId, "legacy-only");
        // A file that does not compress, so that half of the blob holds only part of the folder.
        fs.writeFileSync(path.join(h.sessionDir, "files", "big.bin"), crypto.randomBytes(2 * 1024 * 1024));
        await h.store.checkpoint(h.sessionId);
        fs.rmSync(h.sessionDir, { recursive: true, force: true });

        const blob = h.memory.blobs.get(h.tarBlob);
        blob.body = blob.body.subarray(0, Math.floor(blob.body.length / 2));

        await expect(h.store.hydrate(h.sessionId)).rejects.toThrow();
        expect(fs.existsSync(h.sessionDir)).toBe(false);
    });
});

describe("issue 317 second pass: open findings (not fixed in this change)", () => {
    // OPEN, finding F1b. The preamble's own discard of an untrusted folder, when the store is
    // empty, is a recursive delete in session-lifecycle.ts. The fix for it is outside
    // blob-store.ts and session-manager.ts, so this change does not make it.
    it.skip("OPEN F1b: the preamble's discard on an empty store stops part-way; the next turn must start fresh", async () => {
        const h = makeHarness();
        makeSessionLayout(h.sessionStateDir, h.sessionId, "first-turn");
        // A first turn that was stopped: nothing is saved, the sentinel is dirty.
        writeTurnSentinel(h.sessionDir, "t1", { freshChain: true });
        fs.writeFileSync(path.join(h.sessionDir, "events.jsonl"), "unsaved turn t1\n");

        tearNextDeleteOf(h.sessionDir, [".ps-turn-inprogress", "session.db"]);
        await runTurnPreamble(h.ctxFor("t2")).catch(() => undefined);
        vi.restoreAllMocks();

        const pre = await runTurnPreamble(h.ctxFor("t2"));
        expect(pre.kind).toBe("fresh");
        expect(fs.existsSync(h.sessionDir)).toBe(false);
    });

    // OPEN, finding F2: item 4 of issue 317. The legacy upload is unconditional, so a
    // versioned commit that lands between checkpoint's probe and its upload is replaced.
    // The owner's instruction for this pass: model it and report it, do not fix it.
    it.skip("OPEN F2 (item 4): a versioned commit that lands between checkpoint's probe and its upload is kept", async () => {
        const h = makeHarness();
        makeSessionLayout(h.sessionStateDir, h.sessionId, "legacy-only");

        // Another worker commits version 1 after this worker's probe saw an empty store.
        const other = makeHarness();
        h.memory.hooks.beforeUploadFile = async (name) => {
            if (name !== h.tarBlob) return;
            h.memory.hooks.beforeUploadFile = null;
            const otherStore = new SessionBlobStore({
                containerClient: h.memory.containerClient,
                containerName: "test-container",
                sessionStateDir: other.sessionStateDir,
            });
            makeSessionLayout(other.sessionStateDir, h.sessionId, "other-worker");
            await otherStore.commitSnapshot(h.sessionId, { baseVersion: 0, turnKey: "t1" });
        };

        await h.store.checkpoint(h.sessionId).catch(() => undefined);

        const head = await h.store.probeSnapshot(h.sessionId);
        expect(head.version).toBe(1);
        expect(head.turnKey).toBe("t1");
    });
});
