/**
 * Store-owned remote state (`statePolicy: "store-owned"`): the session store owns the state under `store-wins` and the remote sandbox is a disposable warm cache.
 *
 * What is held to (and what is NOT claimed):
 *   - a turn on one sandbox, a destroyed sandbox, and the next turn on a brand-new sandbox that hydrates the stored opaque archive, against the real filesystem store, with nothing
 *     written to the worker's own session directory;
 *   - a sandbox that already holds the stored head `(version, contentHash)` is reused without reading the archive; any other state hydrates;
 *   - a turn key the head already carries answers from the worker-owned record without contacting a sandbox;
 *   - a `store-wins` conflict does not brick the session: the warm cache is invalidated, the turn is reported unpublished, and the next turn rehydrates the winner;
 *   - a turn that lost its runtime connection (the transport-loss flag, or the connection-closed words without it) commits nothing: unpublished, reason "transport_loss";
 *   - an oversized archive is refused before the store is touched, and so is a dehydrate that throws ARCHIVE_TOO_LARGE (settled, not retried); a sandbox whose head is
 *     not the stored head never runs the turn; a later turn with no stored state is held;
 *   - every commit above base 0 is pinned to the ETag of the head the turn started from; a head without one is refused before any sandbox opens;
 *   - phase deadlines, and an `abort` that only invalidates and closes (it never replaces the error that ended the turn);
 *   - a turn binds `resume: true` whenever the store holds a head (warm or hydrated), and a bind the session manager refuses closes the lease;
 *   - a large result's record keeps every field but its cut display text, so the retry answers the same action; a result too large for its record commits nothing;
 *   - the provider rules: a sandbox serves one open lease, so a racing attempt never resumes another's sandbox, a warm lease without invalidateWarmCache is refused, and
 *     a late acknowledgeCommit labels nothing, of an earlier lease or of a lease that has invalidated its cache;
 *   - the lease's own calls, the start's store reads and the turn's cancellation are bounded: a hung call or a cancel never holds the turn; a late readArchive is refused;
 *   - a racing attempt's commit is adopted, or settled without its record; a commit that lands after its deadline answers the retry; the broker's transient refusals retry.
 * Fakes only. These prove nothing about a real sandbox, a real provider, or Blob Storage.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FilesystemSessionStore } from "../../src/session-store.ts";
import { ComputeRegistry } from "../../src/compute-target.ts";
import { RemoteRuntimeError } from "../../src/remote-runtime.ts";
import { OpaqueArchiveError, REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES, REMOTE_TURN_COMMIT_MAX_BYTES } from "../../src/snapshot-protocol.ts";
import {
    STORE_OWNED_DEFAULT_DEADLINES_MS,
    StoreOwnedError,
    beginStoreOwnedTurn,
    checkStoreOwnedTurn,
    classifyStoreOwnedSessionFailure,
    parseStoreOwnedTarget,
    runStoreOwnedRemoteTurn,
} from "../../src/remote-store-owned.ts";
import { REMOTE_NO_STORE, runTurnCommit, runTurnPreamble } from "../../src/session-lifecycle.ts";

const SESSION = "sess-store-owned";
const roots = [];
afterAll(() => {
    for (const root of roots) {
        try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    }
});

const bytes = (text) => new Uint8Array(Buffer.from(text, "utf8"));
const text = (archive) => Buffer.from(archive).toString("utf8");

async function rejection(promise) {
    try { await promise; } catch (error) { return error; }
    return null;
}

function makeStore() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-store-owned-"));
    roots.push(root);
    const sessionStateDir = path.join(root, "session-state");
    fs.mkdirSync(sessionStateDir, { recursive: true });
    return { store: new FilesystemSessionStore(path.join(root, "store"), sessionStateDir), sessionStateDir };
}

function targetConfig(extra = {}) {
    const { storeOwned, config, ...rest } = extra;
    return {
        id: "target-1",
        kind: "fake-kind",
        statePolicy: "store-owned",
        displayName: null,
        enabled: true,
        ...(storeOwned !== undefined ? { storeOwned } : {}),
        config: config ?? {},
        ...rest,
    };
}

function makeTarget(storeOwned) {
    return parseStoreOwnedTarget(targetConfig(storeOwned ? { storeOwned } : {}));
}

/**
 * A ComputeProvider over in-memory sandboxes, under the provider rules: a sandbox serves one open lease (an open for a leased sandbox gets a fresh one), its
 * head label is cleared when a lease opens and set again only by acknowledgeCommit, and each lease is a new generation of its sandbox, so a call of an earlier
 * lease that settles late changes nothing. A lease's invalidateWarmCache also fences its own acknowledgeCommit: one that settles after it labels nothing. A
 * sandbox is kept across leases: a cold open empties it and hydrates it in place. `use(id)` picks the sandbox the next open lands on; `destroy(id)` removes it.
 */
function makeProvider(kind = "fake-kind") {
    const sandboxes = new Map();
    const calls = { opens: 0, reads: 0, closes: 0, invalidations: [], resumes: 0, creates: 0, requests: [], releases: [], disposes: 0 };
    let current = "A";
    return {
        kind,
        supportedStatePolicies: ["store-owned"],
        calls,
        sandboxes,
        use(id) { current = id; },
        destroy(id) { sandboxes.delete(id); },
        async openStoreOwned(request) {
            calls.opens++;
            calls.requests.push({ expectedHead: request.expectedHead, hasSignal: request.signal instanceof AbortSignal });
            const hostId = sandboxes.get(current)?.leased ? `${current}-${calls.opens}` : current;
            let sandbox = sandboxes.get(hostId);
            if (!sandbox) {
                sandbox = { state: "", head: null, leased: false, generation: 0 };
                sandboxes.set(hostId, sandbox);
            }
            const generation = ++sandbox.generation;
            const live = () => sandbox.generation === generation;
            // Set by this lease's invalidateWarmCache: a later acknowledgeCommit of this lease labels nothing.
            let invalidated = false;
            let reusedWarm = false;
            if (sandbox.head && request.expectedHead && sandbox.head.version === request.expectedHead.version && sandbox.head.contentHash === request.expectedHead.contentHash) {
                reusedWarm = true;
            } else {
                sandbox.state = "";
                sandbox.head = null;
                if (request.expectedHead) {
                    const archive = await request.readArchive();
                    calls.reads++;
                    sandbox.state = text(archive.archiveBytes);
                    sandbox.head = { version: archive.version, contentHash: archive.contentHash };
                }
            }
            const hydratedHead = sandbox.head;
            sandbox.head = null;
            sandbox.leased = true;
            return {
                client: {
                    createSession: async () => { calls.creates++; return {}; },
                    resumeSession: async () => { calls.resumes++; return {}; },
                },
                hostId,
                reusedWarm,
                hydratedHead,
                dehydrateArchive: async () => ({ archiveBytes: bytes(sandbox.state), codec: "gzip", rawSizeBytes: sandbox.state.length }),
                invalidateWarmCache: (reason) => { calls.invalidations.push(reason); invalidated = true; if (live()) sandbox.head = null; },
                acknowledgeCommit: (head) => { if (live() && !invalidated) sandbox.head = head; },
                close: async () => { calls.closes++; if (live()) sandbox.leased = false; },
            };
        },
        async releaseSession(req) {
            calls.releases.push(req);
        },
        async dispose() {
            calls.disposes++;
        },
    };
}

/** Runs one turn that appends `label` to the sandbox's state (the "native files"), creating or resuming the native session as the runner says. */
function turn(env, label, options = {}) {
    return runStoreOwnedRemoteTurn({
        sessionId: SESSION,
        epoch: options.epoch ?? 0,
        turnKey: options.turnKey ?? `turn-${label}`,
        target: options.target ?? makeTarget(),
        store: env.store,
        provider: env.provider,
        requestHandler: {},
        ...(options.requireHead ? { requireHead: true } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.trace ? { trace: options.trace } : {}),
        runBody: async (lease, context) => {
            if (context.resume) await lease.client.resumeSession(SESSION, {}); else await lease.client.createSession({});
            if (options.during) await options.during(lease, context);
            const sandbox = env.provider.sandboxes.get(lease.hostId);
            sandbox.state = sandbox.state ? `${sandbox.state}|${label}` : label;
            return { type: "completed", content: `answer ${label}`, ...(options.result ?? {}) };
        },
    });
}

function setup() {
    const { store, sessionStateDir } = makeStore();
    const provider = makeProvider();
    return { store, sessionStateDir, provider, executor: provider };
}

/** `env` whose provider's leases have the members of `patch` instead of their own. */
function wrap(env, patch) {
    const provider = { ...env.provider, async openStoreOwned(request) { return { ...await env.provider.openStoreOwned(request), ...patch }; } };
    return { ...env, provider };
}

/** `store` whose `member` answers `ms` later. */
function slow(store, member, ms) {
    return new Proxy(store, {
        get(target, key) {
            if (key === member) return (...args) => new Promise((resolve, reject) => setTimeout(() => target[member](...args).then(resolve, reject), ms));
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}

/** Begins a store-owned turn on `env` (the bridge), with nothing bound. */
function beginOn(env, turnKey, extra = {}) {
    return beginStoreOwnedTurn({
        sessionId: SESSION, transcriptEpoch: 0, turnKey, target: makeTarget(), provider: env.provider, store: env.store, requestHandler: {},
        bindRuntime: () => undefined, releaseRuntime: async () => undefined, trace: () => undefined, ...extra,
    });
}

describe("store-owned turn runner", () => {
    it("fails over across sandboxes: turn 1 on A commits v1, A is destroyed, turn 2 hydrates the opaque archive on a new sandbox B and commits v2", async () => {
        const env = setup();
        const first = await turn(env, "t1");
        expect(first.status).toBe("committed");
        expect(first.version).toBe(1);
        expect(first.hostId).toBe("A");
        expect(env.executor.calls.creates).toBe(1);
        expect(env.executor.calls.reads).toBe(0);
        // The worker's own session directory never held the state.
        expect(fs.existsSync(path.join(env.sessionStateDir, SESSION))).toBe(false);
        expect(fs.readdirSync(env.sessionStateDir)).toEqual([]);

        env.executor.destroy("A");
        env.executor.use("B");
        const second = await turn(env, "t2");
        expect(second.status).toBe("committed");
        expect(second.version).toBe(2);
        expect(second.hostId).toBe("B");
        expect(second.reusedWarm).toBe(false);
        expect(env.executor.calls.reads).toBe(1);
        expect(env.executor.calls.resumes).toBe(1);
        expect(env.executor.sandboxes.get("B").state).toBe("t1|t2");
        const stored = await env.store.readSnapshotArchive(SESSION, 0);
        expect(text(stored.archiveBytes)).toBe("t1|t2");
        expect(stored.version).toBe(2);
        expect(fs.readdirSync(env.sessionStateDir)).toEqual([]);
        expect(env.executor.calls.closes).toBe(2);
    });

    it("reuses a warm sandbox that holds exactly the stored head without reading the archive", async () => {
        const env = setup();
        await turn(env, "t1");
        const second = await turn(env, "t2");
        expect(second.status).toBe("committed");
        expect(second.reusedWarm).toBe(true);
        expect(second.version).toBe(2);
        expect(env.executor.calls.reads).toBe(0);
        expect(env.executor.calls.resumes).toBe(1);
        expect(env.executor.calls.requests[1].expectedHead.version).toBe(1);
    });

    it("hydrates when the warm sandbox's head is not the stored head (a foreign advance)", async () => {
        const env = setup();
        await turn(env, "t1");
        const probe = await env.store.probeSnapshotArchive(SESSION, 0);
        await env.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "foreign", archiveBytes: bytes("foreign-state"), codec: "gzip", expectedEtag: probe.etag }, 0);
        const second = await turn(env, "t2");
        expect(second.status).toBe("committed");
        expect(second.reusedWarm).toBe(false);
        expect(env.executor.calls.reads).toBe(1);
        expect(env.executor.sandboxes.get("A").state).toBe("foreign-state|t2");
        expect(second.version).toBe(3);
    });

    it("answers a turn key the head already carries from the worker-owned record, with no executor.open", async () => {
        const env = setup();
        const first = await turn(env, "t1", { result: { extra: "kept" } });
        const opens = env.executor.calls.opens;
        const retry = await turn(env, "t1");
        expect(retry.status).toBe("stored");
        expect(retry.sandboxContacted).toBe(false);
        expect(retry.version).toBe(first.version);
        expect(retry.result).toEqual(first.result);
        expect(retry.result.extra).toBe("kept");
        expect(env.executor.calls.opens).toBe(opens);
        const start = await checkStoreOwnedTurn({ store: env.store, sessionId: SESSION, epoch: 0, turnKey: "turn-t1" });
        expect(start).toMatchObject({ kind: "stored", version: 1 });
        const fresh = await checkStoreOwnedTurn({ store: env.store, sessionId: SESSION, epoch: 0, turnKey: "turn-next" });
        expect(fresh).toEqual({ kind: "open", baseVersion: 1 });
    });

    it("a cancelled attempt commits nothing: the cache is invalidated, and its retry under the same turn key runs from the stored head (#382)", async () => {
        const env = setup();
        await turn(env, "t1");
        const cut = await turn(env, "t2", { turnKey: "turn-2", result: { type: "cancelled" } });
        expect(cut.status).toBe("unpublished");
        expect(cut.unpublishedReason).toBe("cancelled");
        expect(cut.version).toBe(1);
        expect(env.executor.calls.invalidations).toContain("turn-cancelled");
        const head = await env.store.probeSnapshotArchive(SESSION, 0);
        expect(head.version).toBe(1);
        expect(head.turnKey).toBe("turn-t1");

        // No stored record answers the retry: it runs the turn on the stored head and commits it.
        expect(await checkStoreOwnedTurn({ store: env.store, sessionId: SESSION, epoch: 0, turnKey: "turn-2" })).toEqual({ kind: "open", baseVersion: 1 });
        const retry = await turn(env, "t2", { turnKey: "turn-2" });
        expect(retry.status).toBe("committed");
        expect(retry.version).toBe(2);
        expect(env.executor.sandboxes.get("A").state).toBe("t1|t2");
    });

    it("a store-wins conflict does not brick the session: the cache is invalidated, the turn is unpublished, and the next turn rehydrates the winner", async () => {
        const env = setup();
        await turn(env, "t1");
        let foreignVersion = 0;
        const conflicted = await turn(env, "t2", {
            during: async () => {
                const probe = await env.store.probeSnapshotArchive(SESSION, 0);
                const won = await env.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "foreign", archiveBytes: bytes("winner"), codec: "gzip", expectedEtag: probe.etag }, 0);
                foreignVersion = won.version;
            },
        });
        expect(conflicted.status).toBe("unpublished");
        expect(conflicted.unpublishedReason).toBe("conflict");
        expect(conflicted.version).toBe(foreignVersion);
        expect(conflicted.storedTurnKey).toBe("foreign");
        expect(conflicted.result.type).toBe("completed");
        expect(env.executor.calls.invalidations).toContain("snapshot-conflict");
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).turnKey).toBe("foreign");

        const next = await turn(env, "t3");
        expect(next.status).toBe("committed");
        expect(next.version).toBe(foreignVersion + 1);
        expect(env.executor.sandboxes.get("A").state).toBe("winner|t3");
    });

    it("a turn that lost its runtime connection commits nothing: the cache is invalidated and the next turn rehydrates the stored head", async () => {
        const env = setup();
        await turn(env, "t1");
        const lost = await turn(env, "t2", { result: { type: "error", message: "connection closed", transportLoss: true } });
        expect(lost.status).toBe("unpublished");
        expect(lost.unpublishedReason).toBe("transport_loss");
        expect(lost.version).toBe(1);
        expect(env.executor.calls.invalidations).toContain("transport-loss");
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).version).toBe(1);

        const next = await turn(env, "t3");
        expect(next.status).toBe("committed");
        expect(next.version).toBe(2);
        expect(env.executor.sandboxes.get("A").state).toBe("t1|t3");
    });

    it("a turn whose result is in the connection-closed words commits nothing either, without the transport-loss flag (the inactivity watchdog, a session error)", async () => {
        const env = setup();
        await turn(env, "t1");
        for (const [index, message] of [
            "No events from the Copilot CLI subprocess for 300s — connection is closed or the subprocess is wedged; treating the turn as lost.",
            "Execution failed: Connection is closed",
        ].entries()) {
            const lost = await turn(env, `lost-${index}`, { result: { type: "error", message } });
            expect(lost.status).toBe("unpublished");
            expect(lost.unpublishedReason).toBe("transport_loss");
            expect(lost.version).toBe(1);
        }
        expect(env.executor.calls.invalidations).toEqual(["transport-loss", "transport-loss"]);
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).version).toBe(1);

        // An error result in other words commits as before.
        const failed = await turn(env, "t2", { result: { type: "error", message: "the model returned an error" } });
        expect(failed.status).toBe("committed");
        expect(failed.version).toBe(2);
        expect(env.executor.sandboxes.get("A").state).toBe("t1|t2");
    });

    it("refuses an oversized archive before the store is touched and invalidates the cache", async () => {
        const env = setup();
        await turn(env, "t1");
        const small = makeTarget({ maxArchiveBytes: 16 });
        const error = await rejection(turn(env, "t2-way-too-long-state", { target: small }));
        expect(error).toBeInstanceOf(OpaqueArchiveError);
        expect(error.code).toBe("ARCHIVE_TOO_LARGE");
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).version).toBe(1);
        expect(env.executor.calls.invalidations).toContain("archive-rejected");
        expect(() => makeTarget({ maxArchiveBytes: REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES + 1 })).toThrow(/STORE_OWNED_INVALID/);
    });

    it("a dehydrate that throws ARCHIVE_TOO_LARGE ends as an archive over the cap does: nothing stored, the cache invalidated and the lease closed; any other error is retried", async () => {
        const settled = [
            ["an OpaqueArchiveError", new OpaqueArchiveError("ARCHIVE_TOO_LARGE", "the guest will not pack more than the cap")],
            ["an Error with the code", Object.assign(new Error("guest: over the cap"), { code: "ARCHIVE_TOO_LARGE" })],
            ["an object with the code", { code: "ARCHIVE_TOO_LARGE" }],
        ];
        for (const [label, thrown] of settled) {
            const env = setup();
            await turn(env, "t1");
            const closes = env.executor.calls.closes;
            const error = await rejection(turn(wrap(env, { dehydrateArchive: async () => { throw thrown; } }), "t2"));
            expect(error, label).toBeInstanceOf(OpaqueArchiveError);
            expect(error.code, label).toBe("ARCHIVE_TOO_LARGE");
            expect(error.message, label).toMatch(/^ARCHIVE_TOO_LARGE: .*nothing was stored$/);
            expect(error.cause, label).toBe(thrown);
            expect(env.executor.calls.invalidations, label).toEqual(["archive-rejected"]);
            expect(env.executor.calls.closes, label).toBe(closes + 1);
            expect(env.executor.sandboxes.get("A").head, label).toBeNull();
            expect(await env.store.probeSnapshotArchive(SESSION, 0), label).toMatchObject({ version: 1, turnKey: "turn-t1" });
            // The next turn hydrates the stored head: nothing of t2 is in it.
            const next = await turn(env, "t3");
            expect(next, label).toMatchObject({ status: "committed", version: 2, reusedWarm: false });
            expect(text((await env.store.readSnapshotArchive(SESSION, 0)).archiveBytes), label).toBe("t1|t3");
        }

        // Any other error, an OpaqueArchiveError with another code included, is retried.
        for (const thrown of [new OpaqueArchiveError("ARCHIVE_CORRUPT", "the guest's archive is damaged"), Object.assign(new Error("guest: no space"), { code: "ENOSPC" })]) {
            const env = setup();
            const error = await rejection(turn(wrap(env, { dehydrateArchive: async () => { throw thrown; } }), "t1"));
            expect(error).toBeInstanceOf(StoreOwnedError);
            expect(error.code).toBe("STORE_OWNED_DEHYDRATE_FAILED");
            expect(error.terminal).toBe(false);
            expect(error.cause).toBe(thrown);
            expect(env.executor.calls.invalidations).toEqual(["dehydrate-failed"]);
            expect((await env.store.probeSnapshotArchive(SESSION, 0)).exists).toBe(false);
        }

        // A cancel or a deadline stays what it was, even when the provider answers its signal with ARCHIVE_TOO_LARGE.
        const tooLargeOnAbort = ({ signal }) => new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new OpaqueArchiveError("ARCHIVE_TOO_LARGE", "aborted")), { once: true });
        });
        const cut = new AbortController();
        const cancelling = setup();
        const cancelled = rejection(turn(wrap(cancelling, { dehydrateArchive: tooLargeOnAbort }), "t1", { signal: cut.signal, during: () => { setTimeout(() => cut.abort(), 20); } }));
        expect((await cancelled).code).toBe("STORE_OWNED_ABORTED");
        expect(cancelling.executor.calls.invalidations).toEqual(["dehydrate-failed"]);
        const late = setup();
        const deadline = await rejection(turn(wrap(late, { dehydrateArchive: tooLargeOnAbort }), "t1", { target: makeTarget({ deadlinesMs: { dehydrate: 30 } }) }));
        expect(deadline.code).toBe("STORE_OWNED_DEADLINE");
        expect(late.executor.calls.invalidations).toEqual(["dehydrate-failed"]);
    });

    it("a large reply is cut in its record; a retry after the head write answers from it with the control cursor, queued actions and the wait's seconds", async () => {
        const env = setup();
        await turn(env, "t1");
        const big = {
            type: "wait", seconds: 45, reason: "poll", content: "c".repeat(REMOTE_TURN_COMMIT_MAX_BYTES * 2), controlCursor: { turn: 1, cursor: 4 },
            queuedActions: [{ type: "message_agent", agentId: "a-1", message: "carry on" }], events: [{ eventType: "assistant.message", data: "x" }],
        };
        const first = await turn(env, "t2", { turnKey: "turn-2", result: big });
        expect(first).toMatchObject({ status: "committed", version: 2, turnRecord: "compacted" });
        expect(first.result.content).toBe(big.content);
        // The crash after the head write: the retry finds its turn key on the head and opens no sandbox.
        const opens = env.executor.calls.opens;
        const retry = await turn(env, "t2", { turnKey: "turn-2" });
        expect(retry).toMatchObject({ status: "stored", version: 2, sandboxContacted: false });
        const { content, events: _events, ...kept } = big;
        expect(retry.result).toMatchObject({ ...kept, truncated: true });
        expect(retry.result.events).toBeUndefined();
        expect(content.startsWith(retry.result.content)).toBe(true);
        expect(retry.result.content.length).toBeGreaterThan(REMOTE_TURN_COMMIT_MAX_BYTES / 2);
        expect(env.executor.calls.opens).toBe(opens);
    });

    it("a result too large for its record even with its display text cut commits nothing: ARCHIVE_TOO_LARGE, the cache is invalidated and the lease closed", async () => {
        const env = setup();
        await turn(env, "t1");
        const closes = env.executor.calls.closes;
        const error = await rejection(turn(env, "t2", { result: { type: "spawn_agent", task: "t".repeat(REMOTE_TURN_COMMIT_MAX_BYTES), content: "spawning" } }));
        expect(error).toBeInstanceOf(OpaqueArchiveError);
        expect(error.code).toBe("ARCHIVE_TOO_LARGE");
        expect(env.executor.calls.invalidations).toContain("result-too-large");
        expect(env.executor.calls.closes).toBe(closes + 1);
        expect(await env.store.probeSnapshotArchive(SESSION, 0)).toMatchObject({ version: 1, turnKey: "turn-t1" });
        const next = await turn(env, "t3");
        expect(next).toMatchObject({ status: "committed", version: 2, reusedWarm: false });
        expect(env.executor.sandboxes.get("A").state).toBe("t1|t3");
    });

    it("never runs the turn when the sandbox does not hold the stored head", async () => {
        const env = setup();
        await turn(env, "t1");
        const lying = {
            kind: "fake-kind",
            supportedStatePolicies: ["store-owned"],
            calls: { invalidations: [], closes: 0 },
            async openStoreOwned() {
                return {
                    client: { createSession: async () => ({}), resumeSession: async () => ({}) },
                    hostId: "L",
                    reusedWarm: true,
                    hydratedHead: { version: 7, contentHash: "0".repeat(64) },
                    dehydrateArchive: async () => ({ archiveBytes: bytes("x"), codec: "gzip" }),
                    invalidateWarmCache: (reason) => { lying.calls.invalidations.push(reason); },
                    close: async () => { lying.calls.closes++; },
                };
            },
        };
        let ran = false;
        const error = await rejection(runStoreOwnedRemoteTurn({
            sessionId: SESSION, epoch: 0, turnKey: "turn-x", target: makeTarget(), store: env.store, provider: lying, requestHandler: {},
            runBody: async () => { ran = true; return {}; },
        }));
        expect(error).toBeInstanceOf(StoreOwnedError);
        expect(error.code).toBe("STORE_OWNED_HYDRATE_MISMATCH");
        expect(error.terminal).toBe(false);
        expect(ran).toBe(false);
        expect(lying.calls.invalidations).toEqual(["hydrate-mismatch"]);
        expect(lying.calls.closes).toBe(1);
    });

    it("refuses the archive read when the stored head moved after the turn started", async () => {
        const env = setup();
        await turn(env, "t1");
        env.executor.destroy("A");
        let readError = null;
        const probeFirst = await env.store.probeSnapshotArchive(SESSION, 0);
        const provider = {
            kind: "fake-kind",
            supportedStatePolicies: ["store-owned"],
            async openStoreOwned(request) {
                await env.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "moved", archiveBytes: bytes("moved"), codec: "gzip", expectedEtag: probeFirst.etag }, 0);
                readError = await rejection(request.readArchive());
                throw readError;
            },
        };
        const error = await rejection(runStoreOwnedRemoteTurn({
            sessionId: SESSION, epoch: 0, turnKey: "turn-y", target: makeTarget(), store: env.store, provider, requestHandler: {}, runBody: async () => ({}),
        }));
        expect(readError).toBeInstanceOf(StoreOwnedError);
        expect(readError.code).toBe("STORE_OWNED_HYDRATE_MISMATCH");
        expect(error).toBe(readError);
    });

    it("holds a later turn that finds no stored state instead of starting an empty conversation", async () => {
        const env = setup();
        const error = await rejection(turn(env, "t5", { requireHead: true }));
        expect(error.code).toBe("STORE_OWNED_STATE_MISSING");
        expect(env.executor.calls.opens).toBe(0);
    });

    it("works in a regenerated epoch without touching the epoch 0 chain", async () => {
        const env = setup();
        await turn(env, "t1");
        const e2 = await turn(env, "e2-t1", { epoch: 2 });
        expect(e2.status).toBe("committed");
        expect(e2.version).toBe(1);
        const e2Next = await turn(env, "e2-t2", { epoch: 2 });
        expect(e2Next.version).toBe(2);
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).version).toBe(1);
        expect((await env.store.probeSnapshotArchive(SESSION, 2)).version).toBe(2);
    });

    it("abandons an open that outlives its deadline and closes a lease that arrives late", async () => {
        const env = setup();
        const closed = [];
        const provider = {
            kind: "fake-kind",
            supportedStatePolicies: ["store-owned"],
            async openStoreOwned() {
                await new Promise((resolve) => setTimeout(resolve, 60));
                return {
                    client: { createSession: async () => ({}), resumeSession: async () => ({}) },
                    hostId: "slow", reusedWarm: false, hydratedHead: null,
                    dehydrateArchive: async () => ({ archiveBytes: bytes("x"), codec: "gzip" }),
                    close: async () => { closed.push("slow"); },
                };
            },
        };
        const error = await rejection(runStoreOwnedRemoteTurn({
            sessionId: SESSION, epoch: 0, turnKey: "turn-slow", target: makeTarget({ deadlinesMs: { open: 15 } }), store: env.store, provider, requestHandler: {}, runBody: async () => ({}),
        }));
        expect(error.code).toBe("STORE_OWNED_DEADLINE");
        expect(error.terminal).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(closed).toEqual(["slow"]);
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).exists).toBe(false);
    });

    it("pins every commit above base 0 to the head it started from, and refuses a head without an ETag before any sandbox is opened", async () => {
        const env = setup();
        await turn(env, "t1");
        const head = await env.store.probeSnapshotArchive(SESSION, 0);
        const commits = [];
        const view = (probeOverride) => new Proxy(env.store, {
            get(target, member) {
                if (member === "commitSnapshotArchive") {
                    return (id, input, epoch) => { commits.push({ baseVersion: input.baseVersion, expectedEtag: input.expectedEtag }); return target.commitSnapshotArchive(id, input, epoch); };
                }
                if (member === "probeSnapshotArchive" && probeOverride) return async (...args) => probeOverride(await target.probeSnapshotArchive(...args));
                const value = Reflect.get(target, member);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const second = await turn({ ...env, store: view() }, "t2");
        expect(second.status).toBe("committed");
        expect(head.etag).toEqual(expect.any(String));
        expect(commits).toEqual([{ baseVersion: 1, expectedEtag: head.etag }]);

        const opens = env.executor.calls.opens;
        const error = await rejection(turn({ ...env, store: view(({ etag: _etag, ...probe }) => probe) }, "t3"));
        expect(error).toBeInstanceOf(StoreOwnedError);
        expect(error.code).toBe("STORE_OWNED_STORE_UNSUPPORTED");
        expect(error.terminal).toBe(true);
        expect(env.executor.calls.opens).toBe(opens);
        expect(commits).toHaveLength(1);
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).version).toBe(2);
    });

    it("refuses a turn whose signal is already aborted before any store or provider call", async () => {
        const env = setup();
        const controller = new AbortController();
        controller.abort();
        const error = await rejection(turn(env, "t1", { signal: controller.signal }));
        expect(error.code).toBe("STORE_OWNED_ABORTED");
        expect(env.executor.calls.opens).toBe(0);
    });
});

describe("store-owned turn bridge", () => {
    function begin(env, extra = {}) {
        const bound = [];
        const released = [];
        const input = {
            sessionId: SESSION,
            transcriptEpoch: 0,
            turnKey: extra.turnKey ?? "turn-b1",
            target: makeTarget(),
            provider: env.provider,
            store: env.store,
            requestHandler: {},
            bindRuntime: (binding, options) => { bound.push({ binding, options }); },
            releaseRuntime: async () => { released.push(true); },
            trace: () => undefined,
            ...extra,
        };
        return { bound, released, started: beginStoreOwnedTurn(input) };
    }

    it("binds the lease's client for its target with the resume hint and commits on request", async () => {
        const env = setup();
        const first = begin(env);
        const policy = await first.started;
        expect(first.bound).toHaveLength(1);
        expect(first.bound[0].options).toEqual({ targetId: "target-1", resume: false });
        expect(policy.baseVersion).toBe(0);
        expect(policy.resume).toBe(false);
        env.executor.sandboxes.get("A").state = "b1";
        await policy.quiesce();
        expect(first.released).toHaveLength(1);
        const outcome = await policy.commit({ type: "completed", content: "ok" });
        expect(outcome.status).toBe("committed");
        expect(outcome.version).toBe(1);

        // The next turn lands on the warm sandbox, which holds the stored head: no archive is read, and the native session is resumed.
        const second = begin(env, { turnKey: "turn-b2" });
        const nextPolicy = await second.started;
        expect(env.executor.calls.reads).toBe(0);
        expect(second.bound[0].options).toEqual({ targetId: "target-1", resume: true });
        expect(nextPolicy.baseVersion).toBe(1);
        expect(nextPolicy.resume).toBe(true);
        await nextPolicy.abort(new Error("body failed"));
    });

    it("binds resume: true whenever the store holds a head, also on a cold sandbox that hydrates it, so a later turn is never bound as lost state", async () => {
        const env = setup();
        await turn(env, "t1");
        // The warm sandbox is gone: the next turn lands on a new one, which hydrates the stored head from its archive.
        env.executor.destroy("A");
        env.executor.use("B");
        const cold = begin(env, { turnKey: "turn-b2", requireHead: true });
        const policy = await cold.started;
        expect(env.executor.calls.reads).toBe(1);
        expect(cold.bound[0].options).toEqual({ targetId: "target-1", resume: true });
        expect(policy.resume).toBe(true);
        await policy.abort(new Error("body failed"));

        // A later turn of a session with no stored head is held before any open or bind.
        const none = setup();
        const error = await rejection(begin(none, { requireHead: true }).started);
        expect(error.code).toBe("STORE_OWNED_STATE_MISSING");
        expect(none.executor.calls.opens).toBe(0);
    });

    it("a bind the session manager refuses (the client is bound to another session) closes the lease and ends the start with that refusal", async () => {
        const env = setup();
        const refusal = new RemoteRuntimeError("REMOTE_RUNTIME_BOUND", "this remote runtime is already bound to another session", { terminal: false });
        const error = await rejection(begin(env, { bindRuntime: () => { throw refusal; } }).started);
        expect(error).toBe(refusal);
        expect(env.executor.calls.invalidations).toEqual(["turn-failed"]);
        expect(env.executor.calls.closes).toBe(1);
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).exists).toBe(false);
    });

    it("abort only invalidates the cache and closes the lease: it neither throws nor replaces the error that ended the turn", async () => {
        const env = setup();
        const started = begin(env);
        const policy = await started.started;
        const cut = new Error("TURN_CUT_BY_SHUTDOWN");
        await expect(policy.abort(cut)).resolves.toBeUndefined();
        expect(env.executor.calls.invalidations).toEqual(["turn-failed"]);
        expect(env.executor.calls.closes).toBe(1);
        await expect(policy.abort(cut)).resolves.toBeUndefined();
        expect(env.executor.calls.closes).toBe(1);
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).exists).toBe(false);
    });

    it("refuses with a retryable error when the turn key was committed while the turn was starting", async () => {
        const env = setup();
        await turn(env, "t1", { turnKey: "turn-b1" });
        const error = await rejection(begin(env, { turnKey: "turn-b1" }).started);
        expect(error.code).toBe("STORE_OWNED_TURN_ALREADY_COMMITTED");
        expect(error.terminal).toBe(false);
    });

    it("holds the turn with a retryable error when the provider does not implement openStoreOwned", async () => {
        const env = setup();
        const error = await rejection(begin(env, { provider: null }).started);
        expect(error.code).toBe("STORE_OWNED_EXECUTOR_UNAVAILABLE");
        expect(error.terminal).toBe(false);
    });
});

describe("store-owned targets and multi-provider routing", () => {
    it("accepts only an explicit top-level store-owned opt-in; provider config stays opaque", () => {
        expect(parseStoreOwnedTarget(targetConfig({ config: { providerSetting: "x" } })).target.config.providerSetting).toBe("x");
        for (const statePolicy of [undefined, "managed", "Store-Owned", ""]) {
            expect(() => parseStoreOwnedTarget({ ...targetConfig(), statePolicy })).toThrow(/STORE_OWNED_INVALID/);
        }
        expect(() => parseStoreOwnedTarget({ ...targetConfig(), enabled: false })).toThrow(/STORE_OWNED_INVALID/);
        expect(() => parseStoreOwnedTarget({ ...targetConfig(), id: "bad id" })).toThrow(/STORE_OWNED_INVALID/);
        expect(() => parseStoreOwnedTarget(targetConfig({ storeOwned: { unknown: 1 } }))).toThrow(/storeOwned is exactly/);
        expect(() => parseStoreOwnedTarget(targetConfig({ storeOwned: { deadlinesMs: { commit: 0 } } }))).toThrow(/deadline/);
        expect(() => parseStoreOwnedTarget(targetConfig({ storeOwned: { maxArchiveBytes: 0 } }))).toThrow(/maxArchiveBytes/);
    });

    it("owns its bounds: the 16 MiB cap and default deadlines unless the target sets lower ones", () => {
        const plain = parseStoreOwnedTarget(targetConfig());
        expect(plain.maxArchiveBytes).toBe(REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES);
        expect(plain.deadlinesMs).toEqual(STORE_OWNED_DEFAULT_DEADLINES_MS);
        // The open's default is the session manager's deadline for the native create or resume that follows it.
        expect(STORE_OWNED_DEFAULT_DEADLINES_MS.open).toBe(60_000);
        expect(Object.isFrozen(plain) && Object.isFrozen(plain.deadlinesMs) && Object.isFrozen(plain.target)).toBe(true);
        const bounded = parseStoreOwnedTarget(targetConfig({ storeOwned: { maxArchiveBytes: 4096, deadlinesMs: { open: 10_000, dehydrate: 15_000 } } }));
        expect(bounded.maxArchiveBytes).toBe(4096);
        expect(bounded.deadlinesMs).toEqual({ ...STORE_OWNED_DEFAULT_DEADLINES_MS, open: 10_000, dehydrate: 15_000 });
    });

    it("a ComputeRegistry routes multiple target kinds to their respective providers and validates openStoreOwned", () => {
        const providerA = makeProvider("provider-alpha");
        const providerB = makeProvider("provider-beta");
        const registry = new ComputeRegistry({
            targets: [
                targetConfig({ id: "target-a", kind: "provider-alpha" }),
                targetConfig({ id: "target-b", kind: "provider-beta" }),
            ],
            providers: [providerA, providerB],
        });
        expect(registry.targetIds().sort()).toEqual(["target-a", "target-b"]);
        const resA = registry.resolveTarget("target-a");
        const resB = registry.resolveTarget("target-b");
        expect(parseStoreOwnedTarget(resA.target).maxArchiveBytes).toBe(REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES);
        expect(resA?.provider).toBe(providerA);
        expect(resB?.provider).toBe(providerB);
        expect(registry.resolveTarget("some-other-target")).toBeUndefined();
        expect(() => new ComputeRegistry({ targets: [targetConfig(), targetConfig()] })).toThrow(/configured twice/);
    });

    it("classifies failures: broker refusals and duplicate tools are permanent, anything else retries from the stored head", () => {
        const broker = classifyStoreOwnedSessionFailure(undefined, "refusing a model request to https://x: this session's model provider is https://y");
        expect(broker).toBeInstanceOf(StoreOwnedError);
        expect(broker.code).toBe("STORE_OWNED_BROKER_REFUSED");
        expect(broker.terminal).toBe(true);
        expect(classifyStoreOwnedSessionFailure(new Error("Duplicate tool name: wait")).terminal).toBe(true);
        const transient = classifyStoreOwnedSessionFailure(new Error("socket hang up"));
        expect(transient.code).toBe("STORE_OWNED_SESSION_UNAVAILABLE");
        expect(transient.terminal).toBe(false);
        const typed = new StoreOwnedError("STORE_OWNED_INVALID", "x");
        expect(classifyStoreOwnedSessionFailure(typed)).toBe(typed);
        // A remote create or resume that failed is a retryable RemoteRuntimeError in fixed words: its cause still decides a permanent refusal.
        const open = (cause) => new RemoteRuntimeError("REMOTE_RUNTIME_UNAVAILABLE", "the remote runtime could not resume this session's conversation; the turn is retried", { terminal: false, cause });
        const duplicate = classifyStoreOwnedSessionFailure(open(new Error("Duplicate tool name: wait")));
        expect(duplicate.code).toBe("STORE_OWNED_SESSION_UNAVAILABLE");
        expect(duplicate.terminal).toBe(true);
        expect(duplicate.message).not.toMatch(/wait/);
        const lost = open(new Error("socket hang up"));
        expect(classifyStoreOwnedSessionFailure(lost)).toBe(lost);
        const refused = new RemoteRuntimeError("REMOTE_RUNTIME_REFUSED", "x", { cause: new Error("Duplicate tool name: wait") });
        expect(classifyStoreOwnedSessionFailure(refused)).toBe(refused);
    });
});

describe("store-owned lifecycle seam", () => {
    function ctx(env, policy) {
        const traces = [];
        return {
            traces,
            value: {
                store: REMOTE_NO_STORE,
                sessionStateDir: env.sessionStateDir,
                sessionId: SESSION,
                transcriptEpoch: 0,
                expectedVersion: 0,
                turnKey: "turn-l1",
                dropWarmSession: async () => undefined,
                trace: (message) => traces.push(message),
                storeOwned: {
                    check: () => checkStoreOwnedTurn({ store: env.store, sessionId: SESSION, epoch: 0, turnKey: "turn-l1" }),
                    policy,
                },
            },
        };
    }

    it("REMOTE_NO_STORE refuses every use of the ordinary protocol's store", () => {
        expect(() => REMOTE_NO_STORE.probeSnapshot(SESSION)).toThrow(/STORE_OWNED_UNSUPPORTED/);
        expect(() => REMOTE_NO_STORE.hydrateSnapshot(SESSION)).toThrow(/no local snapshot chain/);
    });

    it("the preamble reads the store only: an unseen turn is warm, a committed turn key returns its stored result, and the session directory is never created", async () => {
        const env = setup();
        const open = await runTurnPreamble(ctx(env, null).value);
        expect(open).toEqual({ kind: "warm", baseVersion: 0, storeOwned: true });
        await turn(env, "t1", { turnKey: "turn-l1" });
        const stored = await runTurnPreamble(ctx(env, null).value);
        expect(stored.kind).toBe("already-committed");
        expect(stored.version).toBe(1);
        expect(stored.result.content).toBe("answer t1");
        expect(fs.readdirSync(env.sessionStateDir)).toEqual([]);
    });

    it("the commit reports a conflict as unpublished (reason conflict) and a commit as published, with no local file written", async () => {
        const env = setup();
        const policyFor = async (turnKey) => {
            const bound = [];
            return beginStoreOwnedTurn({
                sessionId: SESSION, transcriptEpoch: 0, turnKey, target: makeTarget(),
                provider: env.provider,
                store: env.store, requestHandler: {}, bindRuntime: (binding) => bound.push(binding), releaseRuntime: async () => undefined, trace: () => undefined,
            });
        };
        const policy = await policyFor("turn-l1");
        env.executor.sandboxes.get("A").state = "l1";
        const committed = await runTurnCommit(ctx(env, policy).value, 0, { type: "completed", content: "done" });
        expect(committed).toMatchObject({ version: 1, published: true, alreadyCommitted: false, storeOwned: true });
        expect(committed.contentHash).toMatch(/^[0-9a-f]{64}$/);

        const second = await policyFor("turn-l2");
        const probe = await env.store.probeSnapshotArchive(SESSION, 0);
        await env.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "foreign", archiveBytes: bytes("winner"), codec: "gzip", expectedEtag: probe.etag }, 0);
        const lost = await runTurnCommit({ ...ctx(env, second).value, turnKey: "turn-l2" }, 1, { type: "completed", content: "late" });
        expect(lost).toMatchObject({ published: false, unpublishedReason: "conflict", observedStoreVersion: 2, observedStoreTurnKey: "foreign", storeOwned: true });
        expect(fs.readdirSync(env.sessionStateDir)).toEqual([]);
    });

    it("the commit of a turn that lost its runtime connection, flagged or in the connection-closed words only, is unpublished (reason transport_loss)", async () => {
        const env = setup();
        await turn(env, "t0", { turnKey: "turn-l0" });
        for (const [index, result] of [
            { type: "error", message: "Connection is disposed", transportLoss: true },
            { type: "error", message: "No events from the Copilot CLI subprocess for 300s — connection is closed or the subprocess is wedged; treating the turn as lost." },
            { type: "error", message: "Execution failed: Connection is closed" },
        ].entries()) {
            const turnKey = `turn-lost-${index}`;
            const policy = await beginStoreOwnedTurn({
                sessionId: SESSION, transcriptEpoch: 0, turnKey, target: makeTarget(), provider: env.provider, store: env.store, requestHandler: {},
                bindRuntime: () => undefined, releaseRuntime: async () => undefined, trace: () => undefined,
            });
            env.executor.sandboxes.get("A").state = "torn";
            const outcome = await runTurnCommit({ ...ctx(env, policy).value, turnKey }, 1, result);
            expect(outcome).toMatchObject({ version: 1, published: false, alreadyCommitted: false, unpublishedReason: "transport_loss", storeOwned: true });
        }
        expect(env.executor.calls.invalidations).toEqual(["transport-loss", "transport-loss", "transport-loss"]);
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).version).toBe(1);
        expect(fs.readdirSync(env.sessionStateDir)).toEqual([]);
    });
});

describe("store-owned leases, bounds and cancellation", () => {
    it("a sandbox serves one open lease: a racing attempt of the same turn gets a fresh sandbox, hydrates the stored head and commits; the first attempt adopts its result and stores nothing of its own", async () => {
        const env = setup();
        await turn(env, "t1");
        // Attempt A (its activity lock was lost) is still running on the warm sandbox A and has written part of the turn there.
        const first = await beginOn(env, "turn-k");
        expect(first.baseVersion).toBe(1);
        env.executor.sandboxes.get("A").state += "|partial-A";
        // Attempt B of the same turn opens while A's lease is open: it is not served A's sandbox as warm.
        const second = await turn(env, "B", { turnKey: "turn-k" });
        expect(second).toMatchObject({ status: "committed", version: 2, reusedWarm: false });
        expect(second.hostId).not.toBe("A");
        expect(env.executor.calls.reads).toBe(1);
        expect(text((await env.store.readSnapshotArchive(SESSION, 0)).archiveBytes)).toBe("t1|B");
        // A's commit finds its turn key committed: it adopts B's result, drops its cache, and nothing of A is stored.
        const adopted = await first.commit({ type: "completed", content: "answer A" });
        expect(adopted).toMatchObject({ status: "stored", version: 2, sandboxContacted: true, result: { content: "answer B" } });
        expect(env.executor.calls.invalidations).toEqual(["already-committed"]);
        expect(text((await env.store.readSnapshotArchive(SESSION, 0)).archiveBytes)).toBe("t1|B");
        expect(env.executor.calls.closes).toBe(3);
    });

    it("a racing attempt that committed this turn key without a record leaves the first attempt settled (RESULT_UNAVAILABLE), its lease closed", async () => {
        const env = setup();
        await turn(env, "t1");
        const first = await beginOn(env, "turn-k");
        const probe = await env.store.probeSnapshotArchive(SESSION, 0);
        await env.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "turn-k", archiveBytes: bytes("winner"), codec: "gzip", expectedEtag: probe.etag }, 0);
        const error = await rejection(first.commit({ type: "completed", content: "answer A" }));
        expect(error).toBeInstanceOf(StoreOwnedError);
        expect(error.code).toBe("STORE_OWNED_RESULT_UNAVAILABLE");
        expect(error.terminal).toBe(true);
        expect(env.executor.calls.invalidations).toEqual(["already-committed"]);
        expect(env.executor.calls.closes).toBe(2);
    });

    it("refuses and closes a warm lease without invalidateWarmCache; a cold lease without it runs", async () => {
        const env = setup();
        await turn(env, "t1");
        const provider = (reusedWarm) => {
            const made = { kind: "fake-kind", supportedStatePolicies: ["store-owned"], closes: 0 };
            made.openStoreOwned = async (request) => {
                if (!reusedWarm) await request.readArchive();
                return {
                    client: { createSession: async () => ({}), resumeSession: async () => ({}) },
                    hostId: "N", reusedWarm, hydratedHead: request.expectedHead,
                    dehydrateArchive: async () => ({ archiveBytes: bytes("n"), codec: "gzip" }),
                    close: async () => { made.closes++; },
                };
            };
            return made;
        };
        let ran = false;
        const warm = provider(true);
        const error = await rejection(runStoreOwnedRemoteTurn({
            sessionId: SESSION, epoch: 0, turnKey: "turn-w", target: makeTarget(), store: env.store, provider: warm, requestHandler: {},
            runBody: async () => { ran = true; return { type: "completed" }; },
        }));
        expect(error).toBeInstanceOf(StoreOwnedError);
        expect(error.code).toBe("STORE_OWNED_LEASE_INVALID");
        expect(error.terminal).toBe(true);
        expect(error.message).toMatch(/no invalidateWarmCache/);
        expect(ran).toBe(false);
        expect(warm.closes).toBe(1);
        const cold = provider(false);
        const outcome = await runStoreOwnedRemoteTurn({
            sessionId: SESSION, epoch: 0, turnKey: "turn-c", target: makeTarget(), store: env.store, provider: cold, requestHandler: {},
            runBody: async () => ({ type: "completed" }),
        });
        expect(outcome).toMatchObject({ status: "committed", version: 2, reusedWarm: false, leaseCloseFailed: false });
        expect(cold.closes).toBe(1);
    });

    it("bounds the lease's own calls: a close, acknowledgeCommit or invalidateWarmCache that never answers leaves the turn its outcome, within the bound", async () => {
        const never = () => new Promise(() => {});
        // The lease calls get the 5 s bound, or the open deadline when that is lower.
        const target = makeTarget({ deadlinesMs: { open: 50 } });
        const within = async (work) => {
            const started = Date.now();
            const value = await work;
            expect(Date.now() - started).toBeLessThan(2_000);
            return value;
        };

        const closing = setup();
        const traces = [];
        const closed = await within(turn(wrap(closing, { close: never }), "t1", { target, trace: (message) => traces.push(message) }));
        expect(closed).toMatchObject({ status: "committed", version: 1, leaseCloseFailed: true });
        expect(traces.some((message) => /store-owned lease close did not answer within 50 ms/.test(message))).toBe(true);

        const acknowledging = setup();
        const acknowledged = await within(turn(wrap(acknowledging, { acknowledgeCommit: never }), "t1", { target }));
        expect(acknowledged).toMatchObject({ status: "committed", version: 1, leaseCloseFailed: false });
        expect(acknowledging.executor.calls.invalidations).toEqual(["acknowledge-failed"]);

        // A hydrate mismatch whose invalidation never answers still ends the start.
        const mismatched = setup();
        await turn(mismatched, "t1");
        const error = await within(rejection(beginOn(wrap(mismatched, { hydratedHead: { version: 7, contentHash: "0".repeat(64) }, invalidateWarmCache: never }), "turn-m",
            { target })));
        expect(error.code).toBe("STORE_OWNED_HYDRATE_MISMATCH");
        expect(error.terminal).toBe(false);
        expect(mismatched.executor.calls.closes).toBe(2);
    });

    it("passes the turn's cancellation to the provider: a cancel during the open or the dehydrate abandons it at once; a late readArchive is refused", async () => {
        const env = setup();
        const open = new AbortController();
        let openSaw = null;
        const hanging = {
            kind: "fake-kind",
            supportedStatePolicies: ["store-owned"],
            openStoreOwned: (request) => new Promise((_, reject) => {
                request.signal.addEventListener("abort", () => { openSaw = request.signal.aborted; reject(new Error("aborted")); }, { once: true });
                setTimeout(() => open.abort(), 10);
            }),
        };
        const started = Date.now();
        const opening = await rejection(runStoreOwnedRemoteTurn({
            sessionId: SESSION, epoch: 0, turnKey: "turn-o", target: makeTarget(), store: env.store, provider: hanging, requestHandler: {}, signal: open.signal,
            runBody: async () => ({}),
        }));
        expect(opening.code).toBe("STORE_OWNED_ABORTED");
        expect(opening.terminal).toBe(false);
        expect(openSaw).toBe(true);
        expect(Date.now() - started).toBeLessThan(1_000);

        const cut = new AbortController();
        let dehydrateSaw = null;
        const dehydrating = wrap(env, {
            dehydrateArchive: ({ signal }) => new Promise((_, reject) => {
                signal.addEventListener("abort", () => { dehydrateSaw = signal.aborted; reject(new Error("aborted")); }, { once: true });
                setTimeout(() => cut.abort(), 10);
            }),
        });
        const dehydrate = await rejection(turn(dehydrating, "t1", { signal: cut.signal }));
        expect(dehydrate.code).toBe("STORE_OWNED_ABORTED");
        expect(dehydrateSaw).toBe(true);
        expect(env.executor.calls.invalidations).toEqual(["dehydrate-failed"]);
        expect(env.executor.calls.closes).toBe(1);
        expect((await env.store.probeSnapshotArchive(SESSION, 0)).exists).toBe(false);

        // The archive is read only while the lease opens.
        await turn(env, "t1");
        let kept = null;
        const keeping = { ...env, provider: { ...env.provider, async openStoreOwned(request) { kept = request.readArchive; return env.provider.openStoreOwned(request); } } };
        expect(await turn(keeping, "t2")).toMatchObject({ status: "committed", version: 2 });
        const late = await rejection(kept());
        expect(late).toBeInstanceOf(StoreOwnedError);
        expect(late.code).toBe("STORE_OWNED_INVALID");
    });

    it("runs the start's store reads under the read deadline: a slow probe or record read fails for a retry, and a slow read of a racing winner's record still closes the lease", async () => {
        const env = setup();
        await turn(env, "t1");
        const fast = makeTarget({ deadlinesMs: { read: 100 } });
        for (const member of ["probeSnapshot", "probeSnapshotArchive", "readTrustedTurnCommit"]) {
            const error = await rejection(checkStoreOwnedTurn({ store: slow(env.store, member, 500), sessionId: SESSION, epoch: 0, turnKey: "turn-t1", readMs: 100 }));
            expect(error.code, member).toBe("STORE_OWNED_DEADLINE");
            expect(error.terminal).toBe(false);
        }
        const opens = env.executor.calls.opens;
        const stored = await rejection(turn({ ...env, store: slow(env.store, "readTrustedTurnCommit", 500) }, "t1", { target: fast }));
        expect(stored.code).toBe("STORE_OWNED_DEADLINE");
        expect(env.executor.calls.opens).toBe(opens);

        // A racing attempt commits this turn key while the turn opens; reading its record is slow.
        const racing = { ...env, provider: { ...env.provider, async openStoreOwned(request) {
            const lease = await env.provider.openStoreOwned(request);
            const probe = await env.store.probeSnapshotArchive(SESSION, 0);
            await env.store.commitSnapshotArchive(SESSION, { baseVersion: 1, turnKey: "turn-t2", archiveBytes: bytes("winner"), codec: "gzip", expectedEtag: probe.etag,
                turnCommit: { turnKey: "turn-t2", result: { type: "completed" } } }, 0);
            return lease;
        } } };
        const closes = env.executor.calls.closes;
        const winner = await rejection(turn({ ...racing, store: slow(env.store, "readTrustedTurnCommit", 500) }, "t2", { target: fast }));
        expect(winner.code).toBe("STORE_OWNED_DEADLINE");
        expect(env.executor.calls.closes).toBe(closes + 1);
    });

    it("a late acknowledgeCommit of an earlier lease never relabels the sandbox: a later lease that stopped left bytes that are not the head, and the next turn hydrates", async () => {
        const env = setup();
        // Turn t1's acknowledgement does not answer within the bound: the worker drops the cache and closes the lease; the call settles much later.
        let settleLate = null;
        const slowAck = { ...env.provider, async openStoreOwned(request) {
            const lease = await env.provider.openStoreOwned(request);
            if (settleLate) return lease;
            return { ...lease, acknowledgeCommit: (head) => new Promise((resolve) => { settleLate = () => { lease.acknowledgeCommit(head); resolve(); }; }) };
        } };
        const target = makeTarget({ deadlinesMs: { open: 50 } });
        expect(await turn({ ...env, provider: slowAck }, "t1", { target })).toMatchObject({ status: "committed", version: 1 });
        expect(env.executor.calls.invalidations).toEqual(["acknowledge-failed"]);
        // A newer lease of the same sandbox hydrates v1, writes part of a turn and is stopped: its bytes are not the head.
        expect(await turn(env, "stopped-part", { result: { type: "stopped" } })).toMatchObject({ status: "unpublished", unpublishedReason: "stopped" });
        expect(env.executor.sandboxes.get("A").state).toBe("t1|stopped-part");
        // Only now does t1's acknowledgement land, with v1's label.
        settleLate();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(env.executor.sandboxes.get("A").head).toBeNull();
        // The next turn is not served the stopped bytes as warm v1: it hydrates v1, and nothing of the stopped turn is committed.
        const reads = env.executor.calls.reads;
        expect(await turn(env, "t2")).toMatchObject({ status: "committed", version: 2, reusedWarm: false });
        expect(env.executor.calls.reads).toBe(reads + 1);
        expect(text((await env.store.readSnapshotArchive(SESSION, 0)).archiveBytes)).toBe("t1|t2");
    });

    it("an acknowledgeCommit that settles after its own lease invalidated never labels the sandbox: with no later lease in between, the next lease still hydrates from the store", async () => {
        const env = setup();
        // Turn t1's acknowledgement does not answer within the bound: the worker invalidates and closes this same lease; the call settles afterwards.
        let settleLate = null;
        const slowAck = { ...env.provider, async openStoreOwned(request) {
            const lease = await env.provider.openStoreOwned(request);
            if (settleLate) return lease;
            return { ...lease, acknowledgeCommit: (head) => new Promise((resolve) => { settleLate = () => { lease.acknowledgeCommit(head); resolve(); }; }) };
        } };
        const target = makeTarget({ deadlinesMs: { open: 50 } });
        expect(await turn({ ...env, provider: slowAck }, "t1", { target })).toMatchObject({ status: "committed", version: 1 });
        expect(env.executor.calls.invalidations).toEqual(["acknowledge-failed"]);
        expect(env.executor.sandboxes.get("A")).toMatchObject({ head: null, leased: false, generation: 1 });
        // The acknowledgement lands now, in the same lease generation, with v1's label: the lease's invalidation fences it.
        settleLate();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(env.executor.sandboxes.get("A").head).toBeNull();
        // The next lease is not served the sandbox as warm v1: it hydrates from the store.
        const reads = env.executor.calls.reads;
        expect(await turn(env, "t2")).toMatchObject({ status: "committed", version: 2, reusedWarm: false, hydratedHead: { version: 1 } });
        expect(env.executor.calls.reads).toBe(reads + 1);
        expect(text((await env.store.readSnapshotArchive(SESSION, 0)).archiveBytes)).toBe("t1|t2");
    });

    it("closes a lease returned after its open was abandoned with the bounded close, in the background: a late close that fails or never answers is traced, and the open's outcome stands", async () => {
        for (const [label, close, words] of [
            ["rejecting", async () => { throw new Error("close failed"); }, /store-owned lease close failed/],
            ["hung", () => new Promise(() => {}), /store-owned lease close did not answer within 30 ms/],
        ]) {
            const env = setup();
            const traces = [];
            let closes = 0;
            const late = { ...env.provider, async openStoreOwned(request) {
                const lease = await env.provider.openStoreOwned(request);
                await new Promise((resolve) => setTimeout(resolve, 60));
                return { ...lease, close: () => { closes++; return close(); } };
            } };
            const started = Date.now();
            const error = await rejection(turn({ ...env, provider: late }, "t1", { target: makeTarget({ deadlinesMs: { open: 30 } }), trace: (message) => traces.push(message) }));
            expect(error.code, label).toBe("STORE_OWNED_DEADLINE");
            expect(error.terminal, label).toBe(false);
            expect(Date.now() - started, label).toBeLessThan(1_000);
            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(closes, label).toBe(1);
            expect(traces.some((message) => /lease returned after its open was abandoned/.test(message)), label).toBe(true);
            expect(traces.some((message) => words.test(message)), `${label}: ${traces.join(" / ")}`).toBe(true);
            expect((await env.store.probeSnapshotArchive(SESSION, 0)).exists, label).toBe(false);
        }
    });

    it("reads the turn's cancellation live just before the conditional write: a cut after the dehydrate that its signal has not seen yet stores nothing", async () => {
        const env = setup();
        await turn(env, "t1");
        let cut = false;
        let writes = 0;
        const counting = new Proxy(env.store, {
            get(target, key) {
                if (key === "commitSnapshotArchive") return (...args) => { writes++; return target.commitSnapshotArchive(...args); };
                const value = Reflect.get(target, key);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const signal = new AbortController().signal;
        const cutting = wrap({ ...env, store: counting }, { dehydrateArchive: async () => { cut = true; return { archiveBytes: bytes("cut"), codec: "gzip" }; } });
        const outcome = await runStoreOwnedRemoteTurn({
            sessionId: SESSION, epoch: 0, turnKey: "turn-cut", target: makeTarget(), store: counting, provider: cutting.provider, requestHandler: {}, signal,
            isCancelled: () => cut, runBody: async () => ({ type: "completed", content: "done" }),
        });
        expect(outcome).toMatchObject({ status: "unpublished", unpublishedReason: "cancelled", version: 1, leaseCloseFailed: false });
        expect(signal.aborted).toBe(false);
        expect(writes).toBe(0);
        expect(env.executor.calls.invalidations).toEqual(["turn-cancelled"]);
        expect(await env.store.probeSnapshotArchive(SESSION, 0)).toMatchObject({ version: 1, turnKey: "turn-t1" });
    });

    it("a commit that outlives its deadline fails for a retry and may still land: the retry then answers from the record, with no sandbox", async () => {
        const env = setup();
        let land = null;
        const late = new Proxy(env.store, {
            get(target, key) {
                if (key === "commitSnapshotArchive") return (...args) => { land = () => target.commitSnapshotArchive(...args); return new Promise(() => {}); };
                const value = Reflect.get(target, key);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const error = await rejection(turn({ ...env, store: late }, "t1", { target: makeTarget({ deadlinesMs: { commit: 30 } }) }));
        expect(error.code).toBe("STORE_OWNED_DEADLINE");
        expect(error.terminal).toBe(false);
        expect(env.executor.calls.invalidations).toEqual(["commit-failed"]);
        expect(env.executor.calls.closes).toBe(1);
        await land();
        expect(await env.store.probeSnapshotArchive(SESSION, 0)).toMatchObject({ version: 1, turnKey: "turn-t1" });
        const opens = env.executor.calls.opens;
        const retry = await turn(env, "t1");
        expect(retry).toMatchObject({ status: "stored", version: 1, sandboxContacted: false, result: { content: "answer t1" } });
        expect(env.executor.calls.opens).toBe(opens);
    });

    it("a dehydrate that fails or outlives its deadline fails for a retry: the cache is dropped, the lease closed and nothing stored", async () => {
        for (const [dehydrateArchive, code, target] of [
            [async () => { throw new Error("pack failed"); }, "STORE_OWNED_DEHYDRATE_FAILED", makeTarget()],
            [() => new Promise(() => {}), "STORE_OWNED_DEADLINE", makeTarget({ deadlinesMs: { dehydrate: 30 } })],
        ]) {
            const env = setup();
            const error = await rejection(turn(wrap(env, { dehydrateArchive }), "t1", { target }));
            expect(error.code).toBe(code);
            expect(error.terminal).toBe(false);
            expect(env.executor.calls.invalidations).toEqual(["dehydrate-failed"]);
            expect(env.executor.calls.closes).toBe(1);
            expect((await env.store.probeSnapshotArchive(SESSION, 0)).exists).toBe(false);
        }
    });

    it("classifies the broker's refusals of an ended binding or grant as retryable, from the error's text (which a remote runtime can echo)", () => {
        for (const message of [
            "refusing a model request: this session holds no model grant on this worker",
            "refusing a model request: this runtime was bound for an earlier turn of this session",
            "refusing a model request: this session's model grant ended before the request was sent",
            "refusing a model request: this runtime's turn has not bound it",
            "refusing a model request: this runtime's turn ended",
        ]) {
            const refusal = classifyStoreOwnedSessionFailure(undefined, message);
            expect(refusal.code, message).toBe("STORE_OWNED_BROKER_REFUSED");
            expect(refusal.terminal, message).toBe(false);
            const open = new RemoteRuntimeError("REMOTE_RUNTIME_UNAVAILABLE", "the remote runtime could not resume this session's conversation; the turn is retried", { terminal: false, cause: new Error(message) });
            expect(classifyStoreOwnedSessionFailure(open)).toBe(open);
        }
        // A request that names another session, or any other broker refusal, is still permanent.
        for (const message of ["refusing a model request: session does not match this runtime's bound session", "refusing a model request: its body names no model"]) {
            const refusal = classifyStoreOwnedSessionFailure(undefined, message);
            expect(refusal.code, message).toBe("STORE_OWNED_BROKER_REFUSED");
            expect(refusal.terminal, message).toBe(true);
        }
    });
});
