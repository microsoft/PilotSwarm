/**
 * Session lifecycle protocol: versioned CAS snapshot contract + worker-local
 * marker/sentinel files (docs/proposals/session-lifecycle-protocol.md §3.1–3.3).
 *
 * The store keeps a monotonic per-session `version`, advanced only by
 * compare-and-swap commits. The worker keeps two protocol files inside the
 * session directory:
 *
 *   - `.ps-snapshot-version` (marker) — the version the local files represent.
 *     Written after every successful commit and hydrate; EXCLUDED from tars
 *     (it describes the dir relative to the store; a tarred copy would be
 *     stale by construction).
 *   - `.ps-turn-inprogress` (sentinel) — presence marks the dir as
 *     mid-mutation by a turn body. Written before the LLM body starts,
 *     removed only after the post-turn commit lands. EXCLUDED from tars.
 *   - `.ps-turn-commit.json` — the committed turn's {turnKey, result},
 *     written just before the commit tar so the already-committed recovery
 *     path can return the stored result without re-running the turn.
 *     INCLUDED in tars (it rides in the snapshot itself, dodging any
 *     store-metadata size cap).
 *
 * @internal
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SnapshotCodec } from "./session-store.js";

export const PS_MARKER_FILE = ".ps-snapshot-version";
export const PS_SENTINEL_FILE = ".ps-turn-inprogress";
export const PS_TURN_COMMIT_FILE = ".ps-turn-commit.json";

export interface SnapshotMarker {
    version: number;
    turnKey?: string;
    contentHash?: string;
    /**
     * Transcript epoch the local files belong to (session regeneration).
     * Absent = 0 (legacy). A marker whose epoch differs from the
     * orchestration's current epoch names a DEAD incarnation: the lifecycle
     * preamble must treat the dir as untrusted and resolve from the
     * epoch-scoped store — never trust it warm, never throw.
     */
    epoch?: number;
    updatedAt: string;
}

export interface TurnSentinel {
    turnKey?: string;
    startedAt: string;
    /**
     * The turn started on a conversation this protocol created fresh with
     * nothing saved (its preamble found an empty store, no loss). Stays true
     * along a chain of unsaved turns; a save replaces it with a marker.
     */
    freshChain?: boolean;
}

export interface SnapshotProbe {
    exists: boolean;
    /** Monotonic version; 0 when the snapshot predates the protocol (legacy). */
    version: number;
    turnKey?: string;
    contentHash?: string;
    /** Compressed (stored) tar size in bytes. */
    sizeBytes?: number;
    /** Uncompressed tar-stream size in bytes (feeds the compression-ratio stat). */
    rawSizeBytes?: number;
    /** True when a snapshot exists but carries no version metadata. */
    legacy?: boolean;
    /**
     * Defensive: the tar object carries the opaque-archive marker. Opaque archives live under their own object names, never as a local tar, so this is only ever
     * set by an object another writer put in the wrong place; the local tar commit and hydrate refuse it.
     */
    opaque?: true;
}

export interface SnapshotCommitInput {
    /** The stored version this commit is based on (preamble-resolved). */
    baseVersion: number;
    /** Deterministic per-turn key — makes commit retries idempotent. */
    turnKey: string;
}

export interface SnapshotCommitResult {
    version: number;
    contentHash: string;
    /** Committed (compressed) tar size — feeds session persistence stats. */
    sizeBytes?: number;
    /** Uncompressed tar-stream size — feeds the compression-ratio stat. */
    rawSizeBytes?: number;
    /**
     * True when the store already held baseVersion+1 under the same turnKey —
     * a prior attempt of this same turn committed. The caller must treat this
     * as success without re-writing.
     */
    alreadyCommitted: boolean;
}

export interface SnapshotHydrateResult {
    version: number;
    turnKey?: string;
    contentHash?: string;
    sizeBytes?: number;
    rawSizeBytes?: number;
    legacy?: boolean;
}

/**
 * Foreign writer advanced the session past the caller's base — split-brain
 * fence. Loud by design: the activity fails and re-validates via retry.
 */
export class SnapshotConflictError extends Error {
    storedVersion: number;
    storedTurnKey?: string;
    constructor(sessionId: string, baseVersion: number, storedVersion: number, storedTurnKey?: string) {
        super(
            `Snapshot CAS conflict for ${sessionId}: expected stored version ${baseVersion}, ` +
            `found ${storedVersion}${storedTurnKey ? ` (turnKey ${storedTurnKey})` : ""}`,
        );
        this.name = "SnapshotConflictError";
        this.storedVersion = storedVersion;
        this.storedTurnKey = storedTurnKey;
    }
}

/**
 * Versioned CAS contract implemented by session snapshot stores
 * (filesystem + Azure blob in this phase; PG later). All methods operate on
 * whole snapshots — the same tar the legacy dehydrate/hydrate/checkpoint
 * paths move around.
 */
export interface VersionedSnapshotStore {
    /** Cheap metadata read — no snapshot bytes transferred. */
    probeSnapshot(sessionId: string, epoch?: number): Promise<SnapshotProbe>;
    /**
     * Tar the local session dir and CAS-write it: succeed iff the stored
     * version equals `baseVersion` (or the same turnKey already committed
     * baseVersion+1 → `alreadyCommitted`). Local files are NOT removed.
     * Throws {@link SnapshotConflictError} on a foreign advance.
     */
    commitSnapshot(sessionId: string, input: SnapshotCommitInput, epoch?: number): Promise<SnapshotCommitResult>;
    /**
     * Download the stored snapshot and atomically replace the local session
     * dir (unpack to a temp dir, then rename — a crash mid-hydrate never
     * leaves a plausible-looking dir). Does NOT write the marker; the
     * lifecycle layer does, so marker semantics live in one place.
     */
    hydrateSnapshot(sessionId: string, epoch?: number): Promise<SnapshotHydrateResult>;
    /**
     * Opaque-archive `store-wins` contract (state policy "store-owned"). Optional: a store that does not implement all four is refused by `supportsOpaqueArchives`
     * before any I/O. The opaque chain lives under its OWN object names (`<session>[.e<epoch>].sandbox.bin`), separate from the local tar chain, so no worker that
     * predates this contract can ever see or unpack the bytes.
     */
    probeSnapshotArchive?(sessionId: string, epoch?: number): Promise<OpaqueArchiveProbe>;
    commitSnapshotArchive?(sessionId: string, input: SnapshotArchiveCommitInput, epoch?: number): Promise<SnapshotCommitResult>;
    readSnapshotArchive?(sessionId: string, epoch?: number, options?: SnapshotArchiveReadOptions): Promise<SnapshotArchiveRead | null>;
    readTrustedTurnCommit?(sessionId: string, epoch?: number): Promise<TrustedTurnCommit | null>;
}

/**
 * Epoch key scoping (session regeneration, proposal §6):
 *
 *   epoch 0 (or absent)  →  the LEGACY key family, byte-for-byte — blob
 *                           `S.tar.gz`, fs `S.v<N>.tar.{br,gz}` + `S.meta.json`.
 *                           Every pre-regen session keeps its storage forever;
 *                           there is no migration.
 *   epoch >= 1           →  a separate CAS chain per epoch whose version
 *                           numbering restarts at 1. KEY-SHAPE INVARIANT: no
 *                           epoch-scoped BLOB name may end in `.tar.gz` or
 *                           `.meta.json` — those are the only shapes the
 *                           shipped 1.0.66 resource-manager purge collects as
 *                           delete candidates (resourcemgr-tools.ts:441-449),
 *                           and fail-closed parsing in NEW code cannot protect
 *                           against an OLD binary. Epoch blobs are
 *                           `S.e<E>.tar.br` (brotli is the only codec for new
 *                           chains) with `psepoch` metadata and no meta.json
 *                           mirror.
 *
 * Separate chains are the fence that makes a zombie old-epoch commit harmless
 * to the new epoch: it lands on its own key with its own CAS counter.
 */
export function isLegacyEpoch(epoch: number | undefined): boolean {
    return !epoch || epoch <= 0;
}

export function supportsVersionedSnapshots(store: unknown): store is VersionedSnapshotStore {
    const s = store as VersionedSnapshotStore | null;
    return Boolean(
        s
        && typeof s.probeSnapshot === "function"
        && typeof s.commitSnapshot === "function"
        && typeof s.hydrateSnapshot === "function",
    );
}

// ─── Opaque archives (state policy "store-owned") ───────────────────────────
//
// The store, not the compute host, owns the authoritative session state. The compute host hands the worker one compressed archive per turn; the worker stores it as
// opaque bytes (SHA-256 over the bytes, conditional CAS write, `store-wins`) and NEVER unpacks, parses or lists it.
//
// Objects (blob names; the filesystem store uses versioned archives `<session>[.e<epoch>].sandbox.v<N>.bin` and a head meta `<session>[.e<epoch>].sandbox.head.json`):
//   <session>[.e<epoch>].sandbox.bin                      the head: the opaque archive + `psver`, `psturnkey`, `pssha`, `pscodec`, `psopaque`, `psrec`, `psrecsha`
//   <session>[.e<epoch>].turn-commit.<sha256(turnKey)[:32]>.<sha256(record)>.json   the worker-owned turn record, written BEFORE the head, create-only
// No name ends `.tar.gz`, `.tar.br` or `.meta.json`, and a worker that predates this contract never reads or unpacks a `.sandbox.bin`. Session ids on these paths are
// `[A-Za-z0-9_-]{1,128}` (`isOpaqueSessionId`): no dot, so no session's names can alias another session's or another epoch's; and since every legacy name (of any
// session id, dotted or not) ends `.tar.gz`, `.tar.br`, `.meta.json`, `.lock` or a staging suffix, no legacy name is an opaque name. Epochs and versions are at most
// 2^31 - 1, so names stay short.
// The turn record names its head (session, epoch, version, content hash, turn key) and is content-addressed: its name carries the SHA-256 of its bytes, which the head
// stamps (`psrecsha`), so a record is never replaced, two attempts of one turn never share a name unless their records are identical, and a record is trusted only for
// the exact head that stamped it. A crash between the record and the head (or a loser whose cleanup failed) leaves an orphan that no head stamps; session delete or the
// resource-manager purge removes it.

/** The hard cap on one opaque archive (16 MiB). A caller may lower it; nothing raises it and nothing is unbounded. */
export const REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES = 16 * 1024 * 1024;
/** The cap on a turn record's `{ turnKey, result }` JSON (64 KiB). */
export const REMOTE_TURN_COMMIT_MAX_BYTES = 64 * 1024;
const TURN_COMMIT_RECORD_SCHEMA = "pilotswarm.turn-commit/v2";
const TURN_KEY_MAX_LENGTH = 512;
const COMPACT_TEXT_CHARS = 4096;

export interface OpaqueArchiveProbe extends SnapshotProbe {
    /** The head's ETag (blob store) or its content hash (filesystem store); set on every existing head. Pass it back as `expectedEtag` to pin this exact head. */
    etag?: string;
    codec?: SnapshotCodec;
}

export interface SnapshotArchiveCommitInput {
    /** The stored version this commit is based on; 0 for a chain with no head. */
    baseVersion: number;
    /** Deterministic per-turn key; makes a retry of the same commit idempotent. */
    turnKey: string;
    /** The compressed archive, opaque to the worker. Copied before use. */
    archiveBytes: Uint8Array;
    /** How the bytes are compressed (declared, never sniffed). */
    codec: SnapshotCodec;
    /** Uncompressed size the host reports, informational. */
    rawSizeBytes?: number;
    /**
     * Pins the exact head the commit is based on (the probe's `etag`): a head that is not that exact object, or no head at all, is a conflict. Required when
     * `baseVersion > 0` (refused as `ARCHIVE_INVALID` otherwise). A retry of a turn that already committed still answers `alreadyCommitted` first.
     */
    expectedEtag?: string;
    /** The turn's result, kept in the worker-owned record. `turnKey` must equal the commit's. At most 64 KiB of JSON (see `fitTurnCommit`). */
    turnCommit?: TrustedTurnCommit;
    /** A lower cap than the hard cap for this commit. */
    maxArchiveBytes?: number;
}

export interface SnapshotArchiveReadOptions {
    /** A lower cap than the hard cap for this read. */
    maxBytes?: number;
}

export interface SnapshotArchiveRead {
    version: number;
    turnKey?: string;
    contentHash: string;
    codec: SnapshotCodec;
    sizeBytes: number;
    rawSizeBytes?: number;
    /** The head's ETag (blob store) or its content hash (filesystem store). */
    etag?: string;
    archiveBytes: Uint8Array;
}

export interface TrustedTurnCommit {
    turnKey: string;
    result: unknown;
}

export type OpaqueArchiveErrorCode = "ARCHIVE_INVALID" | "ARCHIVE_TOO_LARGE" | "ARCHIVE_CORRUPT" | "ARCHIVE_REPRESENTATION_CONFLICT";

/** An opaque-archive request or stored object outside the accepted limits. Nothing was written; fixed text, never archive bytes. */
export class OpaqueArchiveError extends Error {
    code: OpaqueArchiveErrorCode;
    constructor(code: OpaqueArchiveErrorCode, message: string) {
        super(`${code}: ${message}`);
        this.name = "OpaqueArchiveError";
        this.code = code;
    }
}

export function isOpaqueArchiveError(error: unknown): error is OpaqueArchiveError {
    return error instanceof OpaqueArchiveError || (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "OpaqueArchiveError");
}

export function supportsOpaqueArchives(store: unknown): store is VersionedSnapshotStore
    & Required<Pick<VersionedSnapshotStore, "probeSnapshotArchive" | "commitSnapshotArchive" | "readSnapshotArchive" | "readTrustedTurnCommit">> {
    const s = store as Partial<VersionedSnapshotStore> | null;
    return supportsVersionedSnapshots(s)
        && typeof s?.probeSnapshotArchive === "function"
        && typeof s?.commitSnapshotArchive === "function"
        && typeof s?.readSnapshotArchive === "function"
        && typeof s?.readTrustedTurnCommit === "function";
}

/** The effective byte cap: the hard cap, or a lower positive integer. A higher or invalid value is refused, never clamped silently. */
export function effectiveArchiveCap(requested: number | undefined): number {
    if (requested === undefined) return REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES;
    if (!Number.isInteger(requested) || requested < 1 || requested > REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES) {
        throw new OpaqueArchiveError("ARCHIVE_INVALID", `the archive size cap must be an integer from 1 to ${REMOTE_SNAPSHOT_ARCHIVE_MAX_BYTES}`);
    }
    return requested;
}

/** The session ids the opaque paths accept: letters, digits, `_` and `-`, at most 128 (no dot or slash, so names cannot alias and file names stay short). */
export function isOpaqueSessionId(id: unknown): id is string {
    return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
}

/** The largest epoch and version an opaque chain uses (2^31 - 1): names stay well within file-name limits. */
export const OPAQUE_NUMBER_MAX = 2 ** 31 - 1;

function isOpaqueNumber(value: unknown): value is number {
    return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= OPAQUE_NUMBER_MAX;
}

function isOpaqueEpoch(epoch: unknown): epoch is number | undefined {
    return epoch === undefined || isOpaqueNumber(epoch);
}

/** The session id and epoch of an opaque-archive call, refused (`ARCHIVE_INVALID`) BEFORE any storage access. */
export function validateOpaqueTarget(sessionId: unknown, epoch: unknown): void {
    if (!isOpaqueSessionId(sessionId)) throw new OpaqueArchiveError("ARCHIVE_INVALID", "the session id must be 1 to 128 letters, digits, '_' or '-'");
    if (!isOpaqueEpoch(epoch)) throw new OpaqueArchiveError("ARCHIVE_INVALID", `the epoch must be an integer from 0 to ${OPAQUE_NUMBER_MAX}`);
}

/** Whether a delete path may touch the opaque chain of this id and epoch: no opaque object can exist for anything else. */
export function isOpaqueTarget(sessionId: unknown, epoch: unknown): boolean {
    return isOpaqueSessionId(sessionId) && isOpaqueEpoch(epoch);
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function isSha256Hex(value: unknown): value is string {
    return typeof value === "string" && SHA256_HEX.test(value);
}

export interface ValidatedArchiveCommit {
    /** A private copy of the bytes (the caller's buffer may change after validation). */
    body: Buffer;
    contentHash: string;
    codec: SnapshotCodec;
    rawSizeBytes: number | undefined;
    /** The validated scalars: the stores use these, never the caller's object, after validation. */
    baseVersion: number;
    turnKey: string;
    expectedEtag: string | undefined;
    /** A detached copy parsed from the validated JSON text: the record is encoded from this, never from the caller's live object. */
    turnCommit: TrustedTurnCommit | null;
}

/** Everything about a commit that can be checked without touching a store: refused BEFORE any storage access. The archive is never opened. */
export function validateArchiveCommit(sessionId: string, input: SnapshotArchiveCommitInput, epoch?: number): ValidatedArchiveCommit {
    const bad = (message: string) => new OpaqueArchiveError("ARCHIVE_INVALID", message);
    validateOpaqueTarget(sessionId, epoch);
    if (!input || typeof input !== "object") throw bad("the commit input is required");
    // Each field is read exactly once: what was validated is what is stored, whatever the caller's object does on a second read.
    const { baseVersion, turnKey, codec, rawSizeBytes, expectedEtag, maxArchiveBytes, archiveBytes: bytes, turnCommit: tc } = input;
    // The new head is base + 1, and a version is at most OPAQUE_NUMBER_MAX.
    if (!isOpaqueNumber(baseVersion) || baseVersion >= OPAQUE_NUMBER_MAX) throw bad(`the base version must be an integer from 0 to ${OPAQUE_NUMBER_MAX - 1}`);
    // Printable ASCII without edge spaces: the key travels as blob metadata (an HTTP header value) and must come back byte-for-byte.
    if (typeof turnKey !== "string" || turnKey.length > TURN_KEY_MAX_LENGTH || !/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(turnKey)) {
        throw bad("the turn key must be a non-empty printable ASCII string of bounded length");
    }
    if (codec !== "gzip" && codec !== "brotli") throw bad("the codec must be gzip or brotli");
    if (rawSizeBytes !== undefined && (!Number.isFinite(rawSizeBytes) || rawSizeBytes < 0)) throw bad("the raw size must be a non-negative number");
    if (expectedEtag !== undefined && (typeof expectedEtag !== "string" || expectedEtag.length === 0 || expectedEtag.length > 256)) throw bad("the expected ETag must be a bounded string");
    // A commit on an existing head pins that exact head; only a chain's first commit (base 0) has nothing to pin.
    if (baseVersion > 0 && expectedEtag === undefined) throw bad("a commit on an existing head (base version > 0) requires the head's expected ETag");
    const cap = effectiveArchiveCap(maxArchiveBytes);
    if (!(bytes instanceof Uint8Array)) throw bad("the archive must be bytes");
    const tooLarge = (size: number) => new OpaqueArchiveError("ARCHIVE_TOO_LARGE", `the archive is ${size} bytes, over the ${cap}-byte cap; nothing was stored`);
    if (bytes.byteLength > cap) throw tooLarge(bytes.byteLength);
    // The private copy is what is checked and stored.
    const body = Buffer.from(bytes);
    if (body.length === 0) throw bad("the archive is empty");
    if (body.length > cap) throw tooLarge(body.length);
    let turnCommit: TrustedTurnCommit | null = null;
    if (tc !== undefined) {
        if (!tc || typeof tc !== "object") throw bad("the turn commit must carry the commit's own turn key");
        const { turnKey: tcTurnKey, result } = tc;
        if (tcTurnKey !== turnKey) throw bad("the turn commit must carry the commit's own turn key");
        const parsed = JSON.parse(turnCommitJson({ turnKey, result })) as { result?: unknown };
        turnCommit = { turnKey, result: parsed.result === undefined ? null : parsed.result };
    }
    return {
        body,
        contentHash: crypto.createHash("sha256").update(body).digest("hex"),
        codec,
        rawSizeBytes: rawSizeBytes === undefined ? undefined : Math.floor(rawSizeBytes),
        baseVersion,
        turnKey,
        expectedEtag,
        turnCommit,
    };
}

function turnCommitJson(turnCommit: TrustedTurnCommit): string {
    let json: string | undefined;
    try {
        json = JSON.stringify({ turnKey: turnCommit.turnKey, result: turnCommit.result });
    } catch {
        json = undefined;
    }
    if (json === undefined) throw new OpaqueArchiveError("ARCHIVE_INVALID", "the turn result is not JSON data");
    if (Buffer.byteLength(json, "utf8") > REMOTE_TURN_COMMIT_MAX_BYTES) {
        throw new OpaqueArchiveError("ARCHIVE_TOO_LARGE", `the turn commit is over ${REMOTE_TURN_COMMIT_MAX_BYTES} bytes; nothing was stored`);
    }
    return json;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/** A non-JSON result's record: its `type`, `status`, `reason` and the first part of its `content` or `message`, marked `truncated: true`. */
function compactTurnResult(result: unknown): Record<string, unknown> {
    const out: Record<string, unknown> = { truncated: true };
    if (isPlainRecord(result)) {
        for (const key of ["type", "status", "reason"]) {
            const value = result[key];
            if (typeof value === "string") out[key] = value.slice(0, 256);
        }
        for (const key of ["content", "message"]) {
            const value = result[key];
            if (typeof value === "string") out[key] = value.slice(0, COMPACT_TEXT_CHARS);
        }
    }
    return out;
}

/** The display text a record may cut: `content`, and `message` unless it is `message_agent`'s argument. */
function isDisplayText(result: Record<string, unknown>, key: string): boolean {
    return (key === "content" || (key === "message" && result.type !== "message_agent")) && typeof result[key] === "string";
}

/** The first `chars` UTF-16 units of `text`, never ending in half a surrogate pair. */
function textPrefix(text: string, chars: number): string {
    const cut = text.slice(0, chars);
    const last = cut.charCodeAt(cut.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * The turn record that fits 64 KiB: the result itself; else the result without its `events`; else that with its display text (`content`, and `message` unless it is
 * `message_agent`'s argument) cut to the longest prefix that fits, marked `truncated: true`. Every other field is kept as it is (`type`, `reason`, `retryable`,
 * `controlCursor`, `queuedActions`, action arguments, nested objects), so a retry that answers from the record returns the same action. A result that still does not
 * fit (its other fields alone are over 64 KiB, or it is not an object) throws `ARCHIVE_TOO_LARGE`: the turn cannot commit. A result that is JSON data only without its
 * `events` (an event that carries a BigInt, for example) is fitted the same way from the rest. Any other result that is not JSON data (a BigInt, a cycle, `undefined`, a
 * function) gets a bounded compact record (`compactTurnResult`). The result returned is a copy parsed from the JSON that was measured, never the caller's object. The
 * turn key is not checked here; the commit refuses a bad one.
 */
export function fitTurnCommit(turnKey: string, result: unknown): { turnCommit: TrustedTurnCommit; record: "stored" | "compacted" } {
    // The record's JSON and whether it fits; undefined when JSON.stringify refuses or drops the value.
    const measure = (value: unknown): { json: string; fits: boolean } | undefined => {
        let json: string | undefined;
        try {
            json = JSON.stringify({ turnKey, result: value });
        } catch {
            return undefined;
        }
        return json === undefined ? undefined : { json, fits: Buffer.byteLength(json, "utf8") <= REMOTE_TURN_COMMIT_MAX_BYTES };
    };
    const parsed = (json: string) => (JSON.parse(json) as { result?: unknown }).result;
    const tooLarge = () => new OpaqueArchiveError("ARCHIVE_TOO_LARGE", `the turn result is over ${REMOTE_TURN_COMMIT_MAX_BYTES} bytes without its events and display text; nothing was stored`);
    const whole = typeof result === "function" || typeof result === "symbol" ? undefined : measure(result);
    const copy = whole ? parsed(whole.json) : undefined;
    let rest: Record<string, unknown>;
    if (whole && copy !== undefined) {
        if (whole.fits) return { turnCommit: { turnKey, result: copy }, record: "stored" };
        if (!isPlainRecord(copy)) throw tooLarge();
        const { events: _events, ...others } = copy;
        rest = others;
        if (Object.hasOwn(copy, "events")) {
            const trimmed = measure(rest)!;
            if (trimmed.fits) return { turnCommit: { turnKey, result: parsed(trimmed.json) }, record: "compacted" };
        }
    } else {
        // Not JSON data. A result that is JSON without its events keeps its other fields, as a large one does; any other gets the compact record.
        let plain: unknown;
        try {
            if (isPlainRecord(result) && Object.hasOwn(result, "events")) {
                const { events: _events, ...others } = result;
                const trimmed = measure(others);
                plain = trimmed ? parsed(trimmed.json) : undefined;
                if (trimmed?.fits && isPlainRecord(plain)) return { turnCommit: { turnKey, result: plain }, record: "compacted" };
            }
        } catch {
            plain = undefined;
        }
        if (!isPlainRecord(plain)) {
            try {
                return { turnCommit: { turnKey, result: compactTurnResult(result) }, record: "compacted" };
            } catch {
                // A getter or proxy that throws while the compact form is built.
                return { turnCommit: { turnKey, result: { truncated: true } }, record: "compacted" };
            }
        }
        rest = plain;
    }
    // Each display text cut to the same length: the longest that fits (n characters take at least n bytes, so never more than the cap).
    const texts = Object.keys(rest).filter((key) => isDisplayText(rest, key));
    const cut = (chars: number) => {
        const out: Record<string, unknown> = { ...rest, truncated: true };
        for (const key of texts) out[key] = textPrefix(rest[key] as string, chars);
        return measure(out)!;
    };
    let best = cut(0);
    if (!best.fits) throw tooLarge();
    let lo = 0;
    let hi = Math.min(REMOTE_TURN_COMMIT_MAX_BYTES, Math.max(0, ...texts.map((key) => (rest[key] as string).length)));
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const candidate = cut(mid);
        if (candidate.fits) {
            lo = mid;
            best = candidate;
        } else {
            hi = mid - 1;
        }
    }
    return { turnCommit: { turnKey, result: parsed(best.json) }, record: "compacted" };
}

/** The 32-hex scope of a turn's record name and head stamp. */
export function turnCommitSuffix(turnKey: string): string {
    return crypto.createHash("sha256").update(turnKey, "utf8").digest("hex").slice(0, 32);
}

function opaquePrefix(sessionId: string, epoch: number | undefined): string {
    return isLegacyEpoch(epoch) ? sessionId : `${sessionId}.e${epoch}`;
}

/** The blob head of the opaque chain: `S.sandbox.bin` for epoch 0, `S.e<N>.sandbox.bin` for a later epoch. */
export function sandboxArchiveObjectName(sessionId: string, epoch?: number): string {
    return `${opaquePrefix(sessionId, epoch)}.sandbox.bin`;
}

/**
 * The turn record: scoped by the turn key and content-addressed by the SHA-256 of its own bytes (the digest the head stamps). Create-only and never replaced, so it never
 * names (or overwrites) another turn's record, or another attempt's record of the same turn.
 */
export function turnCommitObjectName(sessionId: string, epoch: number | undefined, turnKey: string, recordSha256: string): string {
    if (!isSha256Hex(recordSha256)) throw new OpaqueArchiveError("ARCHIVE_INVALID", "the turn record digest must be 64 lowercase hex characters");
    return `${opaquePrefix(sessionId, epoch)}.turn-commit.${turnCommitSuffix(turnKey)}.${recordSha256}.json`;
}

/** The prefix every turn record of one chain starts with (for deletion). */
export function turnCommitObjectPrefix(sessionId: string, epoch?: number): string {
    return `${opaquePrefix(sessionId, epoch)}.turn-commit.`;
}

/**
 * Fail-closed parse of an opaque-chain object name (blob head, filesystem versioned archive or head meta, turn record). Deletion paths may remove ONLY names this
 * accepts; anything else under a prefix is left alone. Only names a store writes: a conforming session id, canonical epoch and version numbers (no leading zero, at
 * most OPAQUE_NUMBER_MAX), and the content-addressed record shape. `archive` is a blob kind; `fs-archive` and `fs-meta` (`.sandbox.head.json`) are filesystem
 * kinds; each store deletes only its own.
 */
export function parseOpaqueObjectName(
    sessionId: string,
    name: string,
): { epoch: number; kind: "archive" | "fs-archive" | "fs-meta" | "turn-commit"; version?: number } | null {
    if (!isOpaqueSessionId(sessionId) || typeof name !== "string") return null;
    const match = name.match(new RegExp(`^${sessionId}(?:\\.e([1-9]\\d*))?\\.(sandbox\\.bin|sandbox\\.v([1-9]\\d*)\\.bin|sandbox\\.head\\.json|turn-commit\\.[0-9a-f]{32}\\.[0-9a-f]{64}\\.json)$`));
    if (!match) return null;
    const epoch = match[1] === undefined ? 0 : Number(match[1]);
    if (!isOpaqueNumber(epoch) || (match[3] !== undefined && !isOpaqueNumber(Number(match[3])))) return null;
    const tail = match[2];
    if (tail === "sandbox.bin") return { epoch, kind: "archive" };
    if (tail === "sandbox.head.json") return { epoch, kind: "fs-meta" };
    if (tail.startsWith("turn-commit.")) return { epoch, kind: "turn-commit" };
    return { epoch, kind: "fs-archive", version: Number(match[3]) };
}

export interface TurnCommitRecordBinding {
    sessionId: string;
    epoch?: number;
    version: number;
    contentHash: string;
    turnKey: string;
}

/** The worker-owned record for a head about to be written, with the SHA-256 the head stamps. Refuses a result over 64 KiB (see `fitTurnCommit`). */
export function encodeTurnCommitRecord(binding: TurnCommitRecordBinding, result: unknown): { text: string; sha256: string; suffix: string } {
    const json = turnCommitJson({ turnKey: binding.turnKey, result });
    const parsed = JSON.parse(json) as { result?: unknown };
    const text = JSON.stringify({
        schema: TURN_COMMIT_RECORD_SCHEMA,
        sessionId: binding.sessionId,
        epoch: isLegacyEpoch(binding.epoch) ? 0 : binding.epoch,
        version: binding.version,
        contentHash: binding.contentHash,
        turnKey: binding.turnKey,
        result: parsed.result === undefined ? null : parsed.result,
    });
    return { text, sha256: crypto.createHash("sha256").update(text, "utf8").digest("hex"), suffix: turnCommitSuffix(binding.turnKey) };
}

/** The record's turn commit when its digest is the one the head stamped AND it names exactly this head; null for anything else (torn, replaced, another head). */
export function parseTurnCommitRecord(text: string | null, binding: TurnCommitRecordBinding, stampedSha256: string): TrustedTurnCommit | null {
    if (text === null || Buffer.byteLength(text, "utf8") > REMOTE_TURN_COMMIT_MAX_BYTES + 4096) return null;
    if (crypto.createHash("sha256").update(text, "utf8").digest("hex") !== stampedSha256) return null;
    let value: Record<string, unknown>;
    try {
        value = JSON.parse(text) as Record<string, unknown>;
    } catch {
        return null;
    }
    if (!value || typeof value !== "object" || value.schema !== TURN_COMMIT_RECORD_SCHEMA) return null;
    if (value.sessionId !== binding.sessionId || value.epoch !== (isLegacyEpoch(binding.epoch) ? 0 : binding.epoch)) return null;
    if (value.version !== binding.version || value.contentHash !== binding.contentHash || value.turnKey !== binding.turnKey) return null;
    return { turnKey: binding.turnKey, result: value.result };
}

// ─── Worker-local protocol files ────────────────────────────────────────────

function markerPath(sessionDir: string): string {
    return path.join(sessionDir, PS_MARKER_FILE);
}

function sentinelPath(sessionDir: string): string {
    return path.join(sessionDir, PS_SENTINEL_FILE);
}

export function turnCommitFilePath(sessionDir: string): string {
    return path.join(sessionDir, PS_TURN_COMMIT_FILE);
}

export function readSnapshotMarker(sessionDir: string): SnapshotMarker | null {
    try {
        const raw = fs.readFileSync(markerPath(sessionDir), "utf8");
        const parsed = JSON.parse(raw) as SnapshotMarker;
        if (!Number.isFinite(parsed?.version)) return null;
        return parsed;
    } catch {
        return null;
    }
}

export function writeSnapshotMarker(
    sessionDir: string,
    marker: Omit<SnapshotMarker, "updatedAt">,
): void {
    fs.mkdirSync(sessionDir, { recursive: true });
    const tmp = `${markerPath(sessionDir)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...marker, updatedAt: new Date().toISOString() }));
    fs.renameSync(tmp, markerPath(sessionDir));
}

export function readTurnSentinel(sessionDir: string): TurnSentinel | null {
    try {
        const raw = fs.readFileSync(sentinelPath(sessionDir), "utf8");
        return JSON.parse(raw) as TurnSentinel;
    } catch {
        return fs.existsSync(sentinelPath(sessionDir)) ? { startedAt: "" } : null;
    }
}

export function writeTurnSentinel(sessionDir: string, turnKey?: string, opts?: { freshChain?: boolean }): void {
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
        sentinelPath(sessionDir),
        JSON.stringify({
            ...(turnKey ? { turnKey } : {}),
            startedAt: new Date().toISOString(),
            ...(opts?.freshChain ? { freshChain: true } : {}),
        }),
    );
}

export function clearTurnSentinel(sessionDir: string): void {
    try { fs.unlinkSync(sentinelPath(sessionDir)); } catch {}
}

export function writeTurnCommitFile(sessionDir: string, turnKey: string, result: unknown): void {
    const tmp = `${turnCommitFilePath(sessionDir)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ turnKey, result }));
    fs.renameSync(tmp, turnCommitFilePath(sessionDir));
}

export function readTurnCommitFile(sessionDir: string): { turnKey: string; result: unknown } | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(turnCommitFilePath(sessionDir), "utf8"));
        if (typeof parsed?.turnKey !== "string") return null;
        return parsed;
    } catch {
        return null;
    }
}

export function sha256File(filePath: string): string {
    const hash = crypto.createHash("sha256");
    hash.update(fs.readFileSync(filePath));
    return hash.digest("hex");
}
