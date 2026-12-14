/**
 * runTurn preamble/postamble for the session lifecycle protocol
 * (docs/proposals/session-lifecycle-protocol.md §3.2–3.3).
 *
 * The whole lifecycle lives inside the single runTurn activity (principle
 * P5 — no other session activity depends on landing where a previous one
 * did). Reconcile is STORE-WINS (docs/proposals/snapshot-store-wins.md): one
 * probe per turn is the only oracle — never the orchestration's expectation,
 * which goes stale the moment a stopped/zombie turn advances the store the
 * control plane discarded.
 *
 *   preamble  p1. one probe. Store bears this turn's own turnKey →
 *                 already-committed recovery (restore, never replay).
 *             p2. store empty → trust a clean local dir (only truth), else fresh;
 *                 legacy snapshot → trust clean local, else hydrate.
 *             p3. warm ONLY when a clean local dir's marker matches the store's
 *                 (version AND content hash); every other state — store ahead
 *                 (a discarded/foreign turn advanced it — NO fence, we adopt it),
 *                 a same-version content swap, a torn/dirty dir, or no marker —
 *                 hydrates the store. Store below the marker is hydrated too and
 *                 flagged `regressed`.
 *             p4. (caller) write the turn sentinel just before the body
 *   postamble c1. write .ps-turn-commit.json {turnKey, result} into the dir
 *             c2. commit the tar (store.commitSnapshot) at base+1. alreadyCommitted
 *                 (same turnKey) → restore the winner's snapshot + result; a
 *                 winner that an older build saved with a cancelled result is
 *                 restored but never adopted, and the turn is reported
 *                 unpublished (foreign_cancelled_winner). A
 *                 SnapshotConflictError (store moved off base while we ran) is NOT
 *                 fatal: the turn is left UNPUBLISHED (superseded), the sentinel
 *                 stays dirty so the next preamble rehydrates the winner, and the
 *                 caller emits `session.snapshot_unpublished`. A user-stopped
 *                 result skips the commit entirely (also unpublished), and so
 *                 does a cancelled attempt (a lost activity lock or a terminal
 *                 cancel aborted it; after a lost lock its retry runs the turn
 *                 again), and so does an error result that lost its Copilot
 *                 runtime connection (issue 329: its local dir may be torn).
 *             c3. write the local version marker (published turns and a
 *                 restored winner only)
 *             c4. clear the turn sentinel (published turns and a restored
 *                 winner only)
 *
 * @internal
 */
import fs from "node:fs";
import path from "node:path";
import { faultPoint } from "./fault-injection.js";
import { measureLifecycle } from "./runtime-metrics.js";
import { removeLocalSessionDir, type SessionStateStore } from "./session-store.js";
import {
    SnapshotConflictError,
    clearTurnSentinel,
    readSnapshotMarker,
    readTurnCommitFile,
    readTurnSentinel,
    writeSnapshotMarker,
    writeTurnCommitFile,
    type SnapshotHydrateResult,
    type VersionedSnapshotStore,
    type StoredSnapshotRef,
} from "./snapshot-protocol.js";

export type TurnPreambleOutcome =
    | { kind: "warm"; baseVersion: number }
    | {
        kind: "hydrated";
        baseVersion: number;
        storeBehindExpected: boolean;
        /**
         * Store-wins anomaly: the store's version was BELOW this worker's
         * local marker (a restore from an older backup, or store data loss).
         * The store still wins — we hydrate what it holds — but the caller
         * emits `session.snapshot_regressed` so the regression is visible.
         */
        regressed?: { markerVersion: number; storeVersion: number };
      }
    | { kind: "already-committed"; version: number; result: unknown }
    /**
     * Local dir was cleared (or never existed) and the store holds nothing:
     * getOrCreate decides fresh-create vs lossy replay exactly as today.
     * `lossy` marks the data-loss flavor (turns were committed but the store
     * lost them) for observability. `uncommittedDiscard`: an earlier turn on
     * this worker left a conversation that was created fresh and never saved
     * (a stopped turn, see TurnSentinel.freshChain), so there is nothing to
     * lose: the caller starts a fresh conversation without the lossy replay.
     */
    | { kind: "fresh"; baseVersion: number; lossy: boolean; uncommittedDiscard: boolean };

export interface TurnCommitOutcome {
    version: number;
    contentHash: string;
    /** Committed (compressed) tar size — feeds session persistence stats. */
    sizeBytes?: number;
    /** Uncompressed tar-stream size — feeds the compression-ratio stat. */
    rawSizeBytes?: number;
    /** A racing/prior attempt of this same turn committed first. */
    alreadyCommitted: boolean;
    /**
     * The winning attempt's recorded result (from .ps-turn-commit.json in
     * the restored snapshot). Present only when alreadyCommitted and the
     * commit file was readable; the caller must return THIS result, not
     * its own body's (§3.2 restore-not-replay).
     */
    storedResult?: unknown;
    /**
     * Store-wins: whether this commit actually advanced the store.
     *   true  — a new version (or an alreadyCommitted same-turnKey winner) landed.
     *   false — the snapshot was NOT published: the turn was user-stopped, its
     *           activity was cancelled (a lost lock or a terminal cancel), it
     *           lost its Copilot runtime connection (transport_loss), a
     *           discarded/foreign turn advanced the store off our base while
     *           we ran (superseded), or an older build's cancelled attempt of
     *           this turn won the CAS (foreign_cancelled_winner: this turn's
     *           memory is not in the store, which holds that attempt's). For
     *           the first four the sentinel is left dirty so the next turn
     *           rehydrates the winner; the caller emits `snapshot_unpublished`.
     */
    published: boolean;
    /** Why the snapshot was not published (only when `published` is false). */
    unpublishedReason?: "stopped" | "cancelled" | "superseded" | "transport_loss" | "foreign_cancelled_winner";
    /**
     * For a `superseded` or `foreign_cancelled_winner` unpublish: the store
     * coordinates of the writer that won the base — carried from the
     * `SnapshotConflictError` (or the winner's commit) so the emitted
     * `snapshot_unpublished` event can name what superseded this turn (foreign
     * writer vs restore race vs the session's own discarded turn). Absent for a
     * `stopped`, `cancelled` or `transport_loss` unpublish (no commit was
     * attempted, so nothing was observed).
     */
    observedStoreVersion?: number;
    observedStoreTurnKey?: string;
}

export interface TurnLifecycleContext {
    store: VersionedSnapshotStore;
    sessionStateDir: string;
    sessionId: string;
    /**
     * Transcript epoch this turn belongs to (session regeneration). 0 =
     * legacy. Scopes every store call to the epoch's CAS chain, and gates
     * the warm fast path: local files stamped by a different epoch are a
     * dead incarnation and are never trusted (resolved from the store or
     * discarded — never a throw, a throw would wedge the session).
     */
    transcriptEpoch: number;
    /** Orchestration's last recorded snapshot version (validation input). */
    expectedVersion: number;
    /** Deterministic per-turn key (orchestration-generated GUID). */
    turnKey: string;
    /** Destroy the in-memory ManagedSession only — disk untouched. */
    dropWarmSession: () => Promise<void>;
    trace: (message: string) => void;
    /**
     * Written by runTurnPreamble: the stored snapshot that this attempt found
     * (what its probe reported, or what it restored). Absent: it found nothing
     * stored. discardSnapshotOfEarlierUse reads it.
     */
    foundSnapshot?: StoredSnapshotRef;
}

const COMMIT_TRANSIENT_RETRIES = 3;
// Tunable so fault-injection tests don't pay real backoff delays.
const COMMIT_RETRY_BASE_DELAY_MS =
    Number.parseInt(process.env.PILOTSWARM_COMMIT_RETRY_DELAY_MS ?? "", 10) || 1_000;

function isCancelledResult(result: unknown): boolean {
    return (result as { type?: unknown } | null | undefined)?.type === "cancelled";
}

function sessionDirOf(ctx: TurnLifecycleContext): string {
    return path.join(ctx.sessionStateDir, ctx.sessionId);
}

/**
 * A marker alone is not proof the dir survived intact (a crashed recursive
 * delete removes files in arbitrary order and can leave the marker while
 * the session files are gone). Require the SDK's layout anchor before
 * trusting local files without consulting the store.
 */
function hasUsableSessionLayout(sessionDir: string): boolean {
    return fs.existsSync(path.join(sessionDir, "workspace.yaml"));
}

/**
 * Content-identity gate for the warm fast path. Only a mismatch between two
 * PRESENT hashes forces a hydrate (a rule-breaking restore that overwrote the
 * same version number with different content — the ETag CAS can't catch that,
 * §5.1). When either side lacks a hash (a legacy marker/probe), fall back to
 * version-only trust so an upgrade doesn't churn every warm worker into a
 * spurious one-time hydrate.
 */
function contentMatches(markerHash?: string, probeHash?: string): boolean {
    if (markerHash && probeHash) return markerHash === probeHash;
    return true;
}

function markerFromHydrate(ctx: TurnLifecycleContext, sessionDir: string, hydrated: SnapshotHydrateResult): void {
    writeSnapshotMarker(sessionDir, {
        version: hydrated.version,
        ...(hydrated.turnKey ? { turnKey: hydrated.turnKey } : {}),
        ...(hydrated.contentHash ? { contentHash: hydrated.contentHash } : {}),
        ...(ctx.transcriptEpoch > 0 ? { epoch: ctx.transcriptEpoch } : {}),
    });
}

/** Which stored snapshot a probe or a restore reported. */
function storedRef(snapshot: { version: number; turnKey?: string }): StoredSnapshotRef {
    return { version: snapshot.version, ...(snapshot.turnKey ? { turnKey: snapshot.turnKey } : {}) };
}

/** Restore the committed snapshot and return the stored result (§3.2 r1–r3). */
// TLA+: docs/formal/session-consistency/TurnConsistency.tla Rec
// TLA+: docs/formal/session-orchestration/SnapshotStore.tla FtRestore
async function recoverAlreadyCommitted(ctx: TurnLifecycleContext): Promise<TurnPreambleOutcome> {
    const sessionDir = sessionDirOf(ctx);
    await ctx.dropWarmSession();
    const hydrated = await measureLifecycle("hydration", () => ctx.store.hydrateSnapshot(ctx.sessionId, ctx.transcriptEpoch));
    ctx.foundSnapshot = storedRef(hydrated);
    markerFromHydrate(ctx, sessionDir, hydrated);
    clearTurnSentinel(sessionDir);
    const commitFile = readTurnCommitFile(sessionDir);
    if (commitFile && commitFile.turnKey === ctx.turnKey && isCancelledResult(commitFile.result)) {
        // An older build committed a cancelled attempt (a lost lock or a
        // drain aborted it). Returning that result would end the turn without
        // running it, and the orchestration would drop its prompt. Run the
        // turn again on the saved state instead; its commit lands at the next
        // version under the same turnKey.
        ctx.trace(
            `session=${ctx.sessionId} store bears this turnKey (v${hydrated.version}) with a cancelled ` +
            `attempt's result; re-running the turn`,
        );
        return { kind: "hydrated", baseVersion: hydrated.version, storeBehindExpected: false };
    }
    if (commitFile && commitFile.turnKey === ctx.turnKey) {
        ctx.trace(
            `session=${ctx.sessionId} already-committed recovery: store at v${hydrated.version} ` +
            `under this turnKey; returning stored result without re-running the turn`,
        );
        return { kind: "already-committed", version: hydrated.version, result: commitFile.result };
    }
    // Snapshot claims our turnKey but carries no readable committed result —
    // degrade to a hydrated re-run (duplicate execution beats a wrong result).
    ctx.trace(
        `session=${ctx.sessionId} store bears this turnKey (v${hydrated.version}) but the ` +
        `turn-commit file is missing/unreadable; degrading to hydrated re-run`,
    );
    return { kind: "hydrated", baseVersion: hydrated.version, storeBehindExpected: false };
}

// TLA+: docs/formal/session-consistency/TurnConsistency.tla Hyd
// TLA+: docs/formal/session-orchestration/SnapshotStore.tla FtRestore
async function resolveFromStore(
    ctx: TurnLifecycleContext,
    regressed?: { markerVersion: number; storeVersion: number },
): Promise<TurnPreambleOutcome> {
    const sessionDir = sessionDirOf(ctx);
    await ctx.dropWarmSession();
    const hydrated = await measureLifecycle("hydration", () => ctx.store.hydrateSnapshot(ctx.sessionId, ctx.transcriptEpoch));
    ctx.foundSnapshot = storedRef(hydrated);
    markerFromHydrate(ctx, sessionDir, hydrated);
    clearTurnSentinel(sessionDir);
    const storeBehindExpected = hydrated.version < ctx.expectedVersion;
    if (storeBehindExpected) {
        ctx.trace(
            `session=${ctx.sessionId} store snapshot v${hydrated.version} is BEHIND the orchestration's ` +
            `expected v${ctx.expectedVersion} (store restored from backup?); proceeding from stored state`,
        );
    }
    if (regressed) {
        ctx.trace(
            `session=${ctx.sessionId} store snapshot v${regressed.storeVersion} is BELOW the local marker ` +
            `v${regressed.markerVersion} (store restored/lost data); store wins — hydrating v${hydrated.version}`,
        );
    }
    return {
        kind: "hydrated",
        baseVersion: hydrated.version,
        storeBehindExpected,
        ...(regressed ? { regressed } : {}),
    };
}

/**
 * Preamble (store-wins). Runs under the per-session run-turn lock, before
 * getOrCreate. ONE probe per turn is the reconcile oracle — never the
 * orchestration's `expectedVersion`, which goes stale the moment a stopped or
 * zombie turn advances the store the control plane discarded (the divergence
 * this protocol removes). On return the local dir is in exactly one state:
 * trusted at `baseVersion` (warm — local marker matches the store's
 * version+hash), restored at the stored version (hydrated — the store wins),
 * absent (fresh), or restored at this turn's committed version
 * (already-committed — the caller returns the stored result without a body).
 */
// TLA+: docs/formal/session-consistency/TurnConsistency.tla Probe
export async function runTurnPreamble(ctx: TurnLifecycleContext): Promise<TurnPreambleOutcome> {
    const sessionDir = sessionDirOf(ctx);
    const sentinel = readTurnSentinel(sessionDir);
    const marker = readSnapshotMarker(sessionDir);
    const localDirUsable = fs.existsSync(sessionDir) && hasUsableSessionLayout(sessionDir);

    // Epoch invariant (session regeneration, checked on EVERY turn): local
    // files are trusted only when stamped by the CURRENT epoch. A stale dir
    // from a dead epoch survives on any node inside the eviction window and
    // would otherwise be resumed as warm truth — the resurrection this gate
    // exists to kill. Epoch chains (>0) additionally require a marker to
    // trust local at all: the epoch-start create path stamps one at birth,
    // so a markerless usable dir under epoch >= 1 is by definition foreign.
    const markerEpoch = marker?.epoch ?? 0;
    const epochMismatch = ctx.transcriptEpoch > 0
        ? (!marker || markerEpoch !== ctx.transcriptEpoch)
        : markerEpoch !== 0;
    if (epochMismatch && (localDirUsable || marker)) {
        ctx.trace(
            `session=${ctx.sessionId} local dir is epoch ${markerEpoch}${marker ? "" : " (no marker)"} ` +
            `but the session is at epoch ${ctx.transcriptEpoch}; dead incarnation — local untrusted`,
        );
    }
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Probe
    const localTrusted = !sentinel && localDirUsable && !epochMismatch;

    // Store-wins: one metadata probe is the ONLY oracle. `expectedVersion`
    // rides in the input for frozen orchestration versions but is load-bearing
    // for nothing here except the lossy-replay observability flag.
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Probe
    const probe = await ctx.store.probeSnapshot(ctx.sessionId, ctx.transcriptEpoch);
    // TLA+: docs/formal/session-orchestration/SnapshotStore.tla FtProbe
    ctx.foundSnapshot = probe.exists ? storedRef(probe) : undefined;

    if (sentinel) {
        ctx.trace(
            `session=${ctx.sessionId} turn sentinel present (started ${sentinel.startedAt || "unknown"}); ` +
            `local dir untrusted, resolving from store`,
        );
    }

    // Idempotency (keeper): the store bears THIS turn's own key — a prior
    // attempt of this very turn already committed (crash-after-commit, or a
    // racing drain/lock-steal duplicate). Restore, never replay.
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Probe
    if (probe.exists && probe.turnKey && probe.turnKey === ctx.turnKey) {
        return recoverAlreadyCommitted(ctx);
    }

    // Store holds nothing.
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Probe
    if (!probe.exists) {
        // A clean, usable local dir OF THIS EPOCH is the best (only) data —
        // trust it over a fresh replay; the fresh chain publishes from here.
        if (localTrusted) {
            return { kind: "warm", baseVersion: marker?.version ?? 0 };
        }
        // Dirty or unusable local + empty store → fresh; lossy iff turns had
        // been committed before (marker present, or a frozen orchestration
        // still reports a nonzero expected version). W3 in the protocol doc.
        // An earlier turn (not an attempt of this one: its key differs)
        // started on a conversation created fresh with nothing saved and left
        // it unsaved (a stopped turn). A save writes the marker before it
        // clears the sentinel, so a marker without a saved version confirms
        // nothing was saved since. Nothing is lost.
        const lossy = (marker?.version ?? ctx.expectedVersion) > 0;
        // TLA+: docs/formal/session-consistency/TurnConsistency.tla Probe
        const uncommittedDiscard = !lossy && sentinel?.freshChain === true
            && Boolean(sentinel.turnKey) && sentinel.turnKey !== ctx.turnKey
            && localDirUsable && !epochMismatch && (marker?.version ?? 0) === 0;
        await ctx.dropWarmSession();
        // Issue 317: the untrusted folder leaves the session's name by one rename before it is
        // deleted, so a delete that stops part-way never leaves a partial folder that looks clean.
        // TLA+: docs/formal/session-orchestration/SnapshotStore.tla StartTurn, DiscardTear
        await removeLocalSessionDir(ctx.sessionStateDir, ctx.sessionId);
        return { kind: "fresh", baseVersion: 0, lossy, uncommittedDiscard };
    }

    // Legacy snapshot (pre-protocol, no version metadata, counts as v0): a
    // clean local dir is still trustworthy; otherwise hydrate what's stored.
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Probe
    if (probe.legacy) {
        if (localTrusted) {
            return { kind: "warm", baseVersion: marker?.version ?? 0 };
        }
        return resolveFromStore(ctx);
    }

    // Regressed: the store sits BELOW this worker's own marker — a restore from
    // an older backup, or store data loss. Anomalous (surfaced by the caller),
    // but the store still wins: we hydrate what it holds.
    const regressed = marker && probe.version < marker.version
        ? { markerVersion: marker.version, storeVersion: probe.version }
        : undefined;

    // Warm fast path: a clean local dir whose marker names EXACTLY the stored
    // state — same version AND (when both carry a hash) same content. The
    // layout anchor guards a marker orphaned by a torn delete; the hash guards
    // a rule-breaking same-version restore (§5.1). Only branch that trusts
    // local files without hydrating.
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Probe
    if (localTrusted && marker
        && marker.version === probe.version
        && contentMatches(marker.contentHash, probe.contentHash)) {
        return { kind: "warm", baseVersion: marker.version };
    }

    // Store wins for everything else: store AHEAD (a discarded/foreign turn
    // advanced it — the incident; adopt it, no zombie fence), a same-version
    // content swap, a torn/dirty dir, or no marker.
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Probe
    return resolveFromStore(ctx, regressed);
}

/**
 * Issue 520. A first turn (turn index 0) starts a fresh conversation, so a
 * snapshot that its preamble found under the session's id is not this
 * session's conversation: an earlier use of the id left it (a restarted
 * system session keeps its id; a client can reuse one), or an earlier prompt
 * saved it and then gave up with no result heard. Discard exactly that
 * snapshot (ctx.foundSnapshot), so that no later turn restores it.
 *
 * The delete is conditional on that version and key, so a save that another
 * attempt of this same turn made since is never deleted (the unconditional
 * delete of the first-turn reset did that). A snapshot under this turn's own
 * key is never discarded. The caller must first know that no later turn of
 * the session has started: a stale first attempt can find a later turn's
 * save.
 *
 * Returns whether it deleted. A store error throws: the attempt fails and is
 * retried. The caller removes the folder first (removeFolderOfEarlierUse).
 */
// TLA+: docs/formal/session-consistency/TurnConsistency.tla Open, OpenFail, DiscardFail
// TLA+: docs/formal/session-orchestration/SnapshotStore.tla FtDiscardHead, FtDiscardDelete, FtDiscardFsProbe, FtDiscardFsUnlink, FtDiscardFallback
export async function discardSnapshotOfEarlierUse(ctx: TurnLifecycleContext): Promise<boolean> {
    const found = ctx.foundSnapshot;
    if (!found) return false;
    if (found.turnKey && found.turnKey === ctx.turnKey) return false;
    if (typeof ctx.store.discardSnapshot !== "function") {
        // Compatibility path for a versioned store without the optional conditional discardSnapshot:
        // remove the earlier snapshot with SessionStateStore.delete, matching main on a reused session id
        // while keeping the foundSnapshot, own-key and turn-high-mark guards.
        const deletable = ctx.store as Partial<Pick<SessionStateStore, "delete">>;
        if (typeof deletable.delete !== "function") return false;
        await deletable.delete(ctx.sessionId, ctx.transcriptEpoch || undefined);
        ctx.trace(
            `session=${ctx.sessionId} first turn: deleted the stored snapshot v${found.version} of an earlier use ` +
            "(store has no conditional discardSnapshot)",
        );
        return true;
    }
    const discarded = await ctx.store.discardSnapshot(ctx.sessionId, found, ctx.transcriptEpoch);
    ctx.trace(
        discarded
            ? `session=${ctx.sessionId} first turn: discarded the stored snapshot v${found.version} of an earlier use of this session id`
            : `session=${ctx.sessionId} first turn: the store no longer holds the snapshot v${found.version} that the preamble found; nothing discarded`,
    );
    return discarded;
}

/**
 * Before a first turn decides on the stored snapshot of an earlier use, its
 * folder goes: the preamble may have restored that conversation into it, and
 * once nothing is stored a later turn would trust a clean folder. The first
 * turn's open removes the folder anyway; this only moves it before the read
 * of the row and the delete, so that an attempt that fails or dies there
 * leaves no such folder. The folder goes by the one rule for a discarded
 * session folder (issue 317, session-store.ts discardLocalDir): one rename,
 * then the delete, so a delete that stops part-way leaves no partial folder
 * under the session's name.
 */
// TLA+: docs/formal/session-orchestration/SnapshotStore.tla FtRemoveDir
export async function removeFolderOfEarlierUse(ctx: TurnLifecycleContext): Promise<void> {
    await ctx.dropWarmSession();
    await removeLocalSessionDir(ctx.sessionStateDir, ctx.sessionId);
}

/**
 * Last-resort recovery when getOrCreate fails on missing/lost local state
 * DESPITE the preamble's resolution (e.g. the SDK refused to resume from
 * intact-looking files): restore the committed snapshot if one exists.
 * Returns the hydrated version, or null when the probe found nothing stored:
 * only then may the caller fall back to the lossy fresh replay (issue 520).
 * A probe or a download that throws is not "nothing stored": the caller lets
 * the error fail the attempt, so that a stored snapshot is never replayed over.
 */
// TLA+: docs/formal/session-consistency/TurnConsistency.tla Recov
// TLA+: docs/formal/session-orchestration/SnapshotStore.tla FtOpenRecover
export async function attemptStoreRecovery(ctx: TurnLifecycleContext): Promise<number | null> {
    const probe = await ctx.store.probeSnapshot(ctx.sessionId, ctx.transcriptEpoch);
    if (!probe.exists) return null;
    const sessionDir = sessionDirOf(ctx);
    await ctx.dropWarmSession();
    const hydrated = await measureLifecycle("hydration", () => ctx.store.hydrateSnapshot(ctx.sessionId, ctx.transcriptEpoch));
    markerFromHydrate(ctx, sessionDir, hydrated);
    clearTurnSentinel(sessionDir);
    return hydrated.version;
}

/**
 * Postamble (c1–c4). Runs under the per-session run-turn lock after the
 * body produced `result`. Transient store failures retry in place; a CAS
 * conflict (foreign writer) always throws — the activity must fail loudly.
 * An `alreadyCommitted` CAS outcome (a racing duplicate of this same turn
 * won) triggers restore-not-replay: the winner's snapshot and result are
 * adopted, discarding this attempt's divergent local state.
 */
// TLA+: docs/formal/session-consistency/TurnConsistency.tla Cas, Unp
export async function runTurnCommit(
    ctx: TurnLifecycleContext,
    baseVersion: number,
    result: unknown,
): Promise<TurnCommitOutcome> {
    // Stop-turn divergence guard: a user-stopped turn (result type "stopped")
    // is discarded by the orchestration (stop won the ctx.race →
    // handleTurnStopped; this runTurn is the dropped race loser) and its
    // turnKey is never re-run. Committing its snapshot would advance the
    // stored version while the orchestration keeps state.snapshotVersion at the
    // base — leaving the store one ahead so every later turn fails the CAS
    // (zombie-duplicate fence: "expected N, found N+1"). Skip the commit and
    // leave the .ps-turn-inprogress sentinel in place so the next preamble
    // re-hydrates the base version and discards this partial turn. (A turn
    // the worker's drain cancels never reaches this commit: runTurn treats it
    // as a cut and throws before it.)
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Unp
    if ((result as any)?.type === "stopped") {
        ctx.trace(
            `session=${ctx.sessionId} user-stopped turn: skipping snapshot commit at ` +
            `base v${baseVersion}; sentinel left dirty for next-turn re-hydrate`,
        );
        return {
            version: baseVersion,
            contentHash: "",
            alreadyCommitted: false,
            published: false,
            unpublishedReason: "stopped",
        };
    }
    // A cancelled attempt: its activity lock was lost outside a drain, and
    // duroxide runs the same turn (same turnKey) again, or a terminal cancel or
    // delete ended the session and nothing runs it again. Committing the aborted
    // body under that key made the retry adopt its "cancelled" result through
    // already-committed recovery, and the orchestration then ended the turn
    // without running it: the prompt was dropped. Skip the commit and leave
    // the sentinel dirty: a retry's preamble resolves from the last
    // committed snapshot and runs the turn.
    if (isCancelledResult(result)) {
        ctx.trace(
            `session=${ctx.sessionId} cancelled attempt: skipping snapshot commit at ` +
            `base v${baseVersion}; sentinel left dirty for the retry to re-run the turn`,
        );
        return {
            version: baseVersion,
            contentHash: "",
            alreadyCommitted: false,
            published: false,
            unpublishedReason: "cancelled",
        };
    }
    // Issue 329: a turn that lost its Copilot runtime (the process exited, or
    // its connection closed or was disposed) left a local dir the runtime may
    // have been writing when it died. Committing it would publish a torn
    // conversation and clear the sentinel, and the orchestration's
    // connection-closed retry would then resume that torn state. Skip the
    // commit and leave the sentinel dirty: the retry's preamble (on this
    // worker or any other) hydrates the last committed snapshot and re-runs
    // the turn there. Review S1: only ManagedSession's typed flag decides
    // this, never the message text, so a provider error that merely quotes a
    // disconnect phrase still commits its valid snapshot.
    // TLA+: docs/formal/session-consistency/TurnConsistency.tla Unp
    if ((result as any)?.type === "error" && (result as any)?.transportLoss === true) {
        ctx.trace(
            `session=${ctx.sessionId} turn lost its Copilot runtime connection: skipping snapshot commit at ` +
            `base v${baseVersion}; sentinel left dirty for the retry to re-hydrate`,
        );
        return {
            version: baseVersion,
            contentHash: "",
            alreadyCommitted: false,
            published: false,
            unpublishedReason: "transport_loss",
        };
    }
    return measureLifecycle("dehydration", () => commitTurnSnapshot(ctx, baseVersion, result),
        outcome => outcome.published ? "completed"
            : outcome.unpublishedReason === "foreign_cancelled_winner" ? "unpublished" : "superseded");
}

// TLA+: docs/formal/session-consistency/TurnConsistency.tla Cas
async function commitTurnSnapshot(
    ctx: TurnLifecycleContext,
    baseVersion: number,
    result: unknown,
): Promise<TurnCommitOutcome> {
    const sessionDir = sessionDirOf(ctx);
    writeTurnCommitFile(sessionDir, ctx.turnKey, result);
    faultPoint("turn.commit.before-cas");

    let lastError: unknown;
    for (let attempt = 1; attempt <= COMMIT_TRANSIENT_RETRIES; attempt++) {
        try {
            const committed = await ctx.store.commitSnapshot(ctx.sessionId, {
                baseVersion,
                turnKey: ctx.turnKey,
            }, ctx.transcriptEpoch);
            faultPoint("turn.commit.after-cas");

            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Adopt
            if (committed.alreadyCommitted) {
                // §3.2 restore-not-replay: a racing attempt of this same
                // turn committed first. Its snapshot is the durable lineage;
                // this attempt's local files diverge and must be replaced.
                ctx.trace(
                    `session=${ctx.sessionId} commit found this turn already committed at ` +
                    `v${committed.version} by a racing attempt; restoring the committed state`,
                );
                await ctx.dropWarmSession();
                const hydrated = await measureLifecycle("hydration", () => ctx.store.hydrateSnapshot(ctx.sessionId, ctx.transcriptEpoch));
                markerFromHydrate(ctx, sessionDir, hydrated);
                clearTurnSentinel(sessionDir);
                const commitFile = readTurnCommitFile(sessionDir);
                if (commitFile && commitFile.turnKey === ctx.turnKey && isCancelledResult(commitFile.result)) {
                    // Review SF-2 (#382): an older build committed a cancelled
                    // attempt of this turn first. It is never adopted, and this
                    // attempt's memory is not in the store (the store holds the
                    // cancelled attempt's), so the turn is reported unpublished:
                    // the caller emits `snapshot_unpublished` and credits neither
                    // the turn's control cursor nor its carried steers. This
                    // attempt's own result returns. Only a mixed-version rollout
                    // reaches this; stopping every worker first avoids it.
                    ctx.trace(
                        `session=${ctx.sessionId} the racing attempt saved a cancelled result at v${committed.version}; ` +
                        `returning this attempt's result, unpublished`,
                    );
                    return {
                        version: committed.version,
                        contentHash: hydrated.contentHash ?? committed.contentHash,
                        alreadyCommitted: true,
                        published: false,
                        unpublishedReason: "foreign_cancelled_winner",
                        observedStoreVersion: committed.version,
                        observedStoreTurnKey: ctx.turnKey,
                    };
                }
                const adoptable = commitFile && commitFile.turnKey === ctx.turnKey;
                return {
                    version: committed.version,
                    contentHash: hydrated.contentHash ?? committed.contentHash,
                    ...(hydrated.sizeBytes != null ? { sizeBytes: hydrated.sizeBytes } : {}),
                    ...(hydrated.rawSizeBytes != null ? { rawSizeBytes: hydrated.rawSizeBytes } : {}),
                    alreadyCommitted: true,
                    published: true,
                    ...(adoptable ? { storedResult: commitFile.result } : {}),
                };
            }

            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Cl
            writeSnapshotMarker(sessionDir, {
                version: committed.version,
                turnKey: ctx.turnKey,
                contentHash: committed.contentHash,
                ...(ctx.transcriptEpoch > 0 ? { epoch: ctx.transcriptEpoch } : {}),
            });
            faultPoint("turn.commit.after-marker");
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Cl
            clearTurnSentinel(sessionDir);
            faultPoint("turn.commit.after-sentinel-clear");
            return {
                version: committed.version,
                contentHash: committed.contentHash,
                ...(committed.sizeBytes != null ? { sizeBytes: committed.sizeBytes } : {}),
                ...(committed.rawSizeBytes != null ? { rawSizeBytes: committed.rawSizeBytes } : {}),
                alreadyCommitted: false,
                published: true,
            };
        } catch (error: unknown) {
            // TLA+: docs/formal/session-consistency/TurnConsistency.tla Cas
            if (error instanceof SnapshotConflictError) {
                // Store-wins: a turn the control plane discarded — or a foreign
                // writer — advanced the store off our base while this turn ran.
                // Do NOT brick (the old zombie-duplicate fence). Give up this
                // publish: leave the sentinel dirty so the next preamble
                // rehydrates the winner. The turn's result still returns to the
                // orchestration; only its snapshot memory is superseded, and
                // the caller emits `session.snapshot_unpublished{superseded}`.
                ctx.trace(
                    `session=${ctx.sessionId} commit superseded: store advanced off base v${baseVersion} ` +
                    `while this turn ran (${error.message}); leaving turn unpublished, sentinel dirty`,
                );
                return {
                    version: baseVersion,
                    contentHash: "",
                    alreadyCommitted: false,
                    published: false,
                    unpublishedReason: "superseded",
                    observedStoreVersion: error.storedVersion,
                    ...(error.storedTurnKey ? { observedStoreTurnKey: error.storedTurnKey } : {}),
                };
            }
            lastError = error;
            const message = error instanceof Error ? error.message : String(error);
            ctx.trace(
                `session=${ctx.sessionId} turn commit attempt ${attempt}/${COMMIT_TRANSIENT_RETRIES} ` +
                `failed: ${message}`,
            );
            if (attempt < COMMIT_TRANSIENT_RETRIES) {
                await new Promise((resolve) => setTimeout(resolve, COMMIT_RETRY_BASE_DELAY_MS * attempt));
            }
        }
    }
    throw lastError instanceof Error
        ? lastError
        : new Error(`Turn commit failed for ${ctx.sessionId}: ${String(lastError)}`);
}

/**
 * Session turn control: the cursor saved with a turn's result (plan P17, design
 * 4.8). A result saved for another turn holds none of this turn's steers, so
 * its cursor counts as 0.
 */
export function savedControlCursor(result: unknown, turn: number): number {
    const saved = (result as { controlCursor?: { turn?: unknown; cursor?: unknown } } | null | undefined)?.controlCursor;
    if (!saved || saved.turn !== turn) return 0;
    const cursor = Number(saved.cursor);
    return Number.isFinite(cursor) && cursor > 0 ? cursor : 0;
}

/**
 * Review O-L1 (formal t4b, C1): the visit fence a continued workflow session's turn read at turn start (T3), saved with its
 * result, so a turn end that runs from the saved result (a retry after the save, or an adopted racing winner) fences with
 * exactly that visit, inherited included. Undefined when the result holds none for this turn: a turn without a fence,
 * or a result saved by an older build (the caller then reads the turn visit again).
 */
export function savedTurnVisitFence(result: unknown, turn: number): { visit: string | null } | undefined {
    const saved = (result as { turnVisitFence?: { turn?: unknown; visit?: unknown } } | null | undefined)?.turnVisitFence;
    if (!saved || typeof saved !== "object" || saved.turn !== turn) return undefined;
    if (saved.visit !== null && typeof saved.visit !== "string") return undefined;
    return { visit: saved.visit };
}
