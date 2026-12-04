/**
 * The PG store behind the user token broker (migrations 0108 to 0113).
 *
 * A handoff answers exactly one request and is taken by that
 * request id only. Every tree has a generation; cancel and delete bump it and
 * drop its rows at once. Every owner has a generation too. An owner's revoke
 * is a marker only: it bumps the tree generation (one tree) or the owner
 * generation (all trees), and from then on every request, handoff and cache
 * row made under an older generation is refused, also on trees with no cache
 * row. A later, idempotent sweep deletes those rows.
 *
 * Holds only encrypted envelopes: requests carry no token, handoffs and cache
 * rows carry an AES-256-GCM envelope bound to (tree, resource, owner). The
 * database triggers refuse rows for non-identity trees or a foreign owner.
 */
import { IdentitySessionError } from "./identity-sessions.js";
import type { IdentityTokenEnvelope } from "./identity-token-crypto.js";

export const IDENTITY_TOKEN_HANDOFF_TTL = "IDENTITY_TOKEN_HANDOFF_TTL";
export const IDENTITY_TOKEN_REQUEST_NOT_FOUND = "IDENTITY_TOKEN_REQUEST_NOT_FOUND";
export const IDENTITY_TOKEN_HANDOFF_MAX_TTL_MS = 120_000;

export interface IdentityTokenOwner { provider: string; subject: string }

export interface IdentityTokenRequestRow {
    requestId: string;
    sessionId: string;
    rootSessionId: string;
    resource: string;
    owner: IdentityTokenOwner;
    action?: string;
    agent?: string;
    kind: "approval" | "renewal";
    expiresAt: number;
    /** What the request is for, shown in the owner's approval queue. Allowlisted plain strings only. */
    context?: IdentityTokenRequestContext;
}

/**
 * The tool call an approval is for: tool name, provider display name, the provider's validated target and the
 * masked call (method and route template). Never a token, a body, a header, a raw path, a tool argument, a session
 * title or prompt text; a stored row with older fields has them dropped on read.
 */
export const IDENTITY_TOKEN_REQUEST_CONTEXT_FIELDS = [
    "toolName", "provider", "target", "maskedCall",
] as const;
export type IdentityTokenRequestContext = Partial<Record<(typeof IDENTITY_TOKEN_REQUEST_CONTEXT_FIELDS)[number], string>>;
const CONTEXT_VALUE_LIMIT = 500;

/** Keep only the allowlisted, non-empty string fields, each clipped. */
export function sanitizeIdentityTokenRequestContext(input: unknown): IdentityTokenRequestContext {
    const clean: IdentityTokenRequestContext = {};
    if (!input || typeof input !== "object") return clean;
    for (const field of IDENTITY_TOKEN_REQUEST_CONTEXT_FIELDS) {
        const value = (input as Record<string, unknown>)[field];
        if (typeof value === "string" && value.trim()) clean[field] = value.slice(0, CONTEXT_VALUE_LIMIT);
    }
    return clean;
}

/** One pending request in the owner's approval queue. Times are epoch ms; no token material. */
export interface IdentityTokenPendingRow {
    requestId: string;
    sessionId: string;
    rootSessionId: string;
    resource: string;
    action: string;
    agent: string;
    kind: "approval" | "renewal";
    expiresAt: number;
    context: IdentityTokenRequestContext;
}

export interface IdentityTokenRequestRecord {
    requestId: string;
    sessionId: string;
    rootSessionId: string;
    resource: string;
    owner: IdentityTokenOwner;
    action: string;
    agent: string;
    kind: "approval" | "renewal";
    status: "pending" | "answered";
    expiresAt: number;
    generation: number;
    ownerGeneration: number;
}

export interface IdentityTokenHandoff {
    status: "approved" | "denied";
    envelope: IdentityTokenEnvelope | null;
    tokenExpiresAt: number | null;
    expiresAt: number;
    generation: number;
    currentGeneration: number;
    ownerGeneration: number;
    currentOwnerGeneration: number;
}

/** A session the owner's unanswered sign-in request left "waiting on your approval". Ids, resource and time only. */
export interface IdentityTokenWaitingRow {
    sessionId: string;
    rootSessionId: string;
    resource: string;
    /** When the request expired unanswered (epoch ms). */
    since: number;
}

/** An owner's revoke: "revoking" until the sweep has removed every row the last revoke refused. */
export interface IdentityTokenRevokeStatus { state: "none" | "revoking" | "revoked" }

/** One row of the owner's "Connected sessions" view. Times are epoch ms; no token material. */
export interface IdentityTokenConnectedRow {
    rootSessionId: string;
    title: string | null;
    resource: string;
    /** When the owner last approved this token (each approval or renewal rewrites the row). */
    lastApprovedAt: number;
    expiresAt: number;
    /** When the broker last served the live cached token to a tool call; never set for an expired row. */
    lastServedAt: number | null;
}

export interface IdentityTokenStore {
    createRequest(row: IdentityTokenRequestRow): Promise<{ generation: number; ownerGeneration: number }>;
    getRequest(requestId: string): Promise<IdentityTokenRequestRecord | null>;
    writeHandoff(input: {
        requestId: string;
        status: "approved" | "denied";
        envelope?: IdentityTokenEnvelope | null;
        tokenExpiresAt?: number | null;
        ttlMs?: number;
        /** The generation the portal read with the request; the write fails when the tree moved on. */
        generation?: number;
    }): Promise<void>;
    takeHandoff(requestId: string, nowMs?: number): Promise<IdentityTokenHandoff | null>;
    putCache(input: { rootSessionId: string; resource: string; owner: IdentityTokenOwner; envelope: IdentityTokenEnvelope; expiresAt: number; generation?: number; ownerGeneration?: number }): Promise<boolean>;
    /** The cached row, expired or not (the broker renews an expired one); null when a revoke refused it. Stamps "last served" only on a live row. */
    getCache(rootSessionId: string, resource: string, owner: IdentityTokenOwner, nowMs?: number): Promise<{ envelope: IdentityTokenEnvelope; expiresAt: number; generation: number; ownerGeneration: number } | null>;
    /**
     * The dispatch check: true only when the tree and owner revoke generations still equal the ones a token was read
     * under. One statement, two primary-key reads; no decrypt and no vault call.
     */
    isCurrent(lease: { rootSessionId: string; owner: IdentityTokenOwner; generation: number; ownerGeneration: number }): Promise<boolean>;
    /** Stamp "last served": the broker calls it only after it served the live cached token. */
    markCacheServed(rootSessionId: string, resource: string, owner: IdentityTokenOwner): Promise<void>;
    revokeCache(rootSessionId: string, resource: string, owner: IdentityTokenOwner): Promise<boolean>;
    /**
     * The owner's pending requests from every tree they own, oldest first: the owner-wide approval queue.
     * Answered, expired, revoked (older generation) and deleted-tree requests are left out.
     */
    listOwnerPendingRequests(owner: IdentityTokenOwner, nowMs?: number): Promise<IdentityTokenPendingRow[]>;
    /** The owner's live cache rows, one per tree and resource. Never returns the envelope. */
    listOwnerCache(owner: IdentityTokenOwner, nowMs?: number): Promise<IdentityTokenConnectedRow[]>;
    /**
     * The owner's revoke marker, written at once: one tree (its generation), or every tree (the owner
     * generation). Deletes nothing; every older row is refused from now on, cached or not. A tree that is
     * not this owner's identity tree is left alone ({ marked: false, rootSessionIds: [] }).
     */
    markRevoked(owner: IdentityTokenOwner, filter: { rootSessionId?: string }): Promise<{ marked: boolean; rootSessionIds: string[] }>;
    /** Delete the owner's requests, handoffs and cache rows that a revoke refused. Idempotent; a second run deletes nothing. */
    sweepRevoked(owner: IdentityTokenOwner): Promise<{ requests: number; handoffs: number; cache: number }>;
    getRevokeStatus(owner: IdentityTokenOwner): Promise<IdentityTokenRevokeStatus>;
    /**
     * Flag a session "waiting on your approval": its sign-in request expired unanswered. One row per session, in a
     * live identity tree under its bound owner; a second mark restarts the time.
     */
    markWaiting?(input: {
        sessionId: string; rootSessionId: string; resource: string; owner: IdentityTokenOwner;
        /** The expired request's generations: when given, the write is skipped (false) unless they are still current. */
        generation?: number; ownerGeneration?: number;
    }): Promise<boolean>;
    /** The owner's waiting sessions, oldest first; a revoke marker hides them at once, and a flag lapses after 24 hours. */
    listOwnerWaiting?(owner: IdentityTokenOwner): Promise<IdentityTokenWaitingRow[]>;
    /**
     * Clear a session's flag: by its owner (a wake), or for a turn that began after the flag was set
     * (`before` = that turn's start, epoch ms). True when a row was removed.
     */
    clearWaiting?(sessionId: string, opts?: { owner?: IdentityTokenOwner; before?: number }): Promise<boolean>;
    /** Revoke everything in flight for a tree: bump its generation, drop requests, handoffs and cache. Answers the new generation. */
    bumpGeneration(rootSessionId: string): Promise<number>;
    getGeneration(rootSessionId: string): Promise<number>;
    purgeExpired(nowMs?: number): Promise<{ requests: number; handoffs: number; cache: number }>;
}

/** How long a session stays flagged "waiting on your approval" with no wake, revoke or later turn. */
export const IDENTITY_TOKEN_WAITING_MAX_MS = 24 * 60 * 60 * 1000;

const GEN = (schema: string, root: string) => `COALESCE((SELECT generation FROM ${schema}.identity_token_generations WHERE root_session_id = ${root}), 0)`;
const OGEN = (schema: string, provider: string, subject: string) =>
    `COALESCE((SELECT generation FROM ${schema}.identity_token_owner_generations WHERE owner_provider = ${provider} AND owner_subject = ${subject}), 0)`;
/** A row is live only under the current tree and owner generations. */
const CURRENT = (schema: string, alias: string) =>
    `${alias}.generation = ${GEN(schema, `${alias}.root_session_id`)} AND ${alias}.owner_generation = ${OGEN(schema, `${alias}.owner_provider`, `${alias}.owner_subject`)}`;
const MS = (column: string) => `(EXTRACT(EPOCH FROM ${column}) * 1000)::float8`;
const TS = (param: string) => `to_timestamp(${param}::float8 / 1000.0)`;

/** Surface the trigger's IDENTITY_TOKEN_* code as a typed error. */
function mapDbError(err: any): never {
    const match = /^(IDENTITY_TOKEN_[A-Z_]+):\s*(.*)$/.exec(String(err?.message ?? ""));
    if (match) throw new IdentitySessionError(match[2] || match[1], match[1], 400);
    throw err;
}

function contextJson(context: unknown): string | null {
    const clean = sanitizeIdentityTokenRequestContext(context);
    return Object.keys(clean).length ? JSON.stringify(clean) : null;
}

function requireOwner(owner: IdentityTokenOwner | undefined): IdentityTokenOwner {
    if (!owner || typeof owner.provider !== "string" || !owner.provider || typeof owner.subject !== "string" || !owner.subject) {
        throw new IdentitySessionError("An identity token row needs the tree owner.", "IDENTITY_TOKEN_OWNER_MISMATCH", 400);
    }
    return owner;
}

export function createPgIdentityTokenStore(options: { pool: any; schema: string }): IdentityTokenStore {
    const { pool } = options;
    if (!pool || typeof options.schema !== "string" || !options.schema) {
        throw new Error("createPgIdentityTokenStore needs a pool and a schema");
    }
    const s = `"${options.schema.replace(/"/g, '""')}"`;
    const query = async (text: string, values: unknown[] = []) => {
        try { return await pool.query(text, values); } catch (err) { return mapDbError(err); }
    };

    return {
        async createRequest(row) {
            const owner = requireOwner(row.owner);
            const { rows } = await query(
                `INSERT INTO ${s}.identity_token_requests
                    (request_id, session_id, root_session_id, resource, owner_provider, owner_subject, action, agent, kind, expires_at, generation, owner_generation, context)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${TS("$10")}, ${GEN(s, "$3")}, ${OGEN(s, "$5", "$6")}, $11::jsonb)
                 RETURNING generation, owner_generation`,
                [row.requestId, row.sessionId, row.rootSessionId, row.resource, owner.provider, owner.subject,
                    String(row.action ?? "").slice(0, 500), String(row.agent ?? "").slice(0, 200), row.kind, row.expiresAt,
                    contextJson(row.context)],
            );
            return { generation: Number(rows[0]?.generation ?? 0), ownerGeneration: Number(rows[0]?.owner_generation ?? 0) };
        },

        async getRequest(requestId) {
            const { rows } = await query(
                `SELECT request_id, session_id, root_session_id, resource, owner_provider, owner_subject, action, agent, kind, status,
                        r.generation, r.owner_generation, ${MS("r.expires_at")} AS expires_ms
                   FROM ${s}.identity_token_requests r WHERE r.request_id = $1 AND ${CURRENT(s, "r")}`,
                [requestId],
            );
            const r = rows[0];
            if (!r) return null;
            return {
                requestId: r.request_id,
                sessionId: r.session_id,
                rootSessionId: r.root_session_id,
                resource: r.resource,
                owner: { provider: r.owner_provider, subject: r.owner_subject },
                action: r.action,
                agent: r.agent,
                kind: r.kind,
                status: r.status,
                expiresAt: Math.round(Number(r.expires_ms)),
                generation: Number(r.generation ?? 0),
                ownerGeneration: Number(r.owner_generation ?? 0),
            };
        },

        async writeHandoff(input) {
            const ttlMs = input.ttlMs ?? IDENTITY_TOKEN_HANDOFF_MAX_TTL_MS;
            if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > IDENTITY_TOKEN_HANDOFF_MAX_TTL_MS) {
                throw new IdentitySessionError("A token handoff lives at most 2 minutes.", IDENTITY_TOKEN_HANDOFF_TTL, 400);
            }
            const approved = input.status === "approved";
            if (input.status !== "approved" && input.status !== "denied") {
                throw new IdentitySessionError("A token handoff is approved or denied.", "IDENTITY_TOKEN_HANDOFF_INVALID", 400);
            }
            if (approved && (!input.envelope || !Number.isFinite(input.tokenExpiresAt))) {
                throw new IdentitySessionError("An approved handoff needs an envelope and a token expiry.", "IDENTITY_TOKEN_HANDOFF_INVALID", 400);
            }
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                let answered;
                try {
                    // Atomic: only a pending, unexpired request of the current generation can be answered, once.
                    answered = await client.query(
                        `UPDATE ${s}.identity_token_requests r SET status = 'answered'
                          WHERE r.request_id = $1 AND r.status = 'pending' AND r.expires_at > now()
                            AND ${CURRENT(s, "r")}
                            AND ($2::bigint IS NULL OR r.generation = $2::bigint)
                          RETURNING r.root_session_id, r.resource, r.owner_provider, r.owner_subject, r.generation, r.owner_generation,
                                    LEAST(r.expires_at, now() + ($3::float8 * interval '1 millisecond')) AS handoff_expires`,
                        [input.requestId, Number.isSafeInteger(input.generation) ? input.generation : null, ttlMs],
                    );
                    if (answered.rows.length === 0) {
                        throw new IdentitySessionError("The token request was not found or is already answered.", IDENTITY_TOKEN_REQUEST_NOT_FOUND, 404);
                    }
                    const r = answered.rows[0];
                    await client.query(
                        `INSERT INTO ${s}.identity_token_handoffs
                            (root_session_id, resource, owner_provider, owner_subject, request_id, status, envelope, token_expires_at, created_at, expires_at, generation, owner_generation)
                         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, ${TS("$8")}, now(), $9, $10, $11)`,
                        [r.root_session_id, r.resource, r.owner_provider, r.owner_subject, input.requestId, input.status,
                            approved ? JSON.stringify(input.envelope) : null, approved ? input.tokenExpiresAt : null, r.handoff_expires, r.generation,
                            r.owner_generation],
                    );
                } catch (err) {
                    await client.query("ROLLBACK").catch(() => {});
                    if (err instanceof IdentitySessionError) throw err;
                    return mapDbError(err);
                }
                await client.query("COMMIT");
            } finally {
                client.release();
            }
        },

        async takeHandoff(requestId, nowMs = Date.now()) {
            if (typeof requestId !== "string" || !requestId) return null;
            // Single use: the row is deleted by the read, served or not.
            const { rows } = await query(
                `DELETE FROM ${s}.identity_token_handoffs h WHERE h.request_id = $1
                  RETURNING h.status, h.envelope, h.generation, ${GEN(s, "h.root_session_id")} AS current_generation,
                            h.owner_generation, ${OGEN(s, "h.owner_provider", "h.owner_subject")} AS current_owner_generation,
                            ${MS("h.token_expires_at")} AS token_ms, ${MS("h.expires_at")} AS expires_ms`,
                [requestId],
            );
            const r = rows[0];
            if (!r) return null;
            const expiresAt = Math.round(Number(r.expires_ms));
            if (expiresAt <= nowMs) return null;
            return {
                status: r.status,
                envelope: r.envelope ?? null,
                tokenExpiresAt: r.token_ms == null ? null : Math.round(Number(r.token_ms)),
                expiresAt,
                generation: Number(r.generation ?? 0),
                currentGeneration: Number(r.current_generation ?? 0),
                ownerGeneration: Number(r.owner_generation ?? 0),
                currentOwnerGeneration: Number(r.current_owner_generation ?? 0),
            };
        },

        async putCache(input) {
            const owner = requireOwner(input.owner);
            const generation = Number.isSafeInteger(input.generation) ? input.generation : null;
            const ownerGeneration = Number.isSafeInteger(input.ownerGeneration) ? input.ownerGeneration : null;
            // A write from before a revoke (tree or owner) is refused; a fresh one replaces a refused row.
            const result = await query(
                `INSERT INTO ${s}.identity_token_cache
                    (root_session_id, resource, owner_provider, owner_subject, envelope, expires_at, generation, owner_generation)
                 SELECT $1, $2, $3, $4, $5::jsonb, ${TS("$6")}, ${GEN(s, "$1")}, ${OGEN(s, "$3", "$4")}
                  WHERE ($7::bigint IS NULL OR $7::bigint = ${GEN(s, "$1")})
                    AND ($8::bigint IS NULL OR $8::bigint = ${OGEN(s, "$3", "$4")})
                 ON CONFLICT (root_session_id, resource, owner_provider, owner_subject) DO UPDATE SET
                    envelope = EXCLUDED.envelope, expires_at = EXCLUDED.expires_at, generation = EXCLUDED.generation,
                    owner_generation = EXCLUDED.owner_generation, updated_at = now(),
                    last_used_at = CASE WHEN ${s}.identity_token_cache.generation = EXCLUDED.generation
                                         AND ${s}.identity_token_cache.owner_generation = EXCLUDED.owner_generation
                                        THEN ${s}.identity_token_cache.last_used_at END`,
                [input.rootSessionId, input.resource, owner.provider, owner.subject, JSON.stringify(input.envelope), input.expiresAt, generation, ownerGeneration],
            );
            return (result.rowCount ?? 0) > 0;
        },

        async getCache(rootSessionId, resource, ownerIn) {
            const owner = requireOwner(ownerIn);
            const { rows } = await query(
                `UPDATE ${s}.identity_token_cache c
                    SET last_used_at = CASE WHEN c.expires_at > now() THEN now() ELSE c.last_used_at END
                  WHERE c.root_session_id = $1 AND c.resource = $2 AND c.owner_provider = $3 AND c.owner_subject = $4
                    AND ${CURRENT(s, "c")}
                  RETURNING c.envelope, ${MS("c.expires_at")} AS expires_ms, c.generation, c.owner_generation`,
                [rootSessionId, resource, owner.provider, owner.subject],
            );
            const r = rows[0];
            if (!r) return null;
            return {
                envelope: r.envelope, expiresAt: Math.round(Number(r.expires_ms)),
                generation: Number(r.generation), ownerGeneration: Number(r.owner_generation),
            };
        },

        async isCurrent(lease) {
            const owner = requireOwner(lease?.owner);
            if (typeof lease.rootSessionId !== "string" || !lease.rootSessionId
                || !Number.isSafeInteger(lease.generation) || !Number.isSafeInteger(lease.ownerGeneration)) return false;
            const { rows } = await query(
                `SELECT (${GEN(s, "$1")} = $2::bigint AND ${OGEN(s, "$3", "$4")} = $5::bigint) AS current`,
                [lease.rootSessionId, lease.generation, owner.provider, owner.subject, lease.ownerGeneration],
            );
            return rows[0]?.current === true;
        },

        async markCacheServed(rootSessionId, resource, ownerIn) {
            const owner = requireOwner(ownerIn);
            await query(
                `UPDATE ${s}.identity_token_cache c SET last_used_at = now()
                  WHERE c.root_session_id = $1 AND c.resource = $2 AND c.owner_provider = $3 AND c.owner_subject = $4
                    AND c.expires_at > now() AND ${CURRENT(s, "c")}`,
                [rootSessionId, resource, owner.provider, owner.subject],
            );
        },

        async revokeCache(rootSessionId, resource, ownerIn) {
            const owner = requireOwner(ownerIn);
            const result = await query(
                `DELETE FROM ${s}.identity_token_cache
                  WHERE root_session_id = $1 AND resource = $2 AND owner_provider = $3 AND owner_subject = $4`,
                [rootSessionId, resource, owner.provider, owner.subject],
            );
            return (result.rowCount ?? 0) > 0;
        },

        async listOwnerPendingRequests(ownerIn, nowMs = Date.now()) {
            const owner = requireOwner(ownerIn);
            const { rows } = await query(
                `SELECT r.request_id, r.session_id, r.root_session_id, r.resource, r.action, r.agent,
                        r.kind, r.context, ${MS("r.expires_at")} AS expires_ms
                   FROM ${s}.identity_token_requests r
                   JOIN ${s}.sessions root ON root.session_id = r.root_session_id AND root.deleted_at IS NULL
                  WHERE r.owner_provider = $1 AND r.owner_subject = $2 AND r.status = 'pending'
                    AND r.expires_at > GREATEST(now(), ${TS("$3")})
                    AND ${CURRENT(s, "r")}
                  ORDER BY r.created_at, r.request_id`,
                [owner.provider, owner.subject, nowMs],
            );
            return rows.map((r: any) => ({
                requestId: String(r.request_id),
                sessionId: String(r.session_id),
                rootSessionId: String(r.root_session_id),
                resource: String(r.resource),
                action: String(r.action ?? ""),
                agent: String(r.agent ?? ""),
                kind: r.kind === "renewal" ? "renewal" as const : "approval" as const,
                expiresAt: Math.round(Number(r.expires_ms)),
                context: sanitizeIdentityTokenRequestContext(r.context),
            }));
        },

        async listOwnerCache(ownerIn, nowMs = Date.now()) {
            const owner = requireOwner(ownerIn);
            const { rows } = await query(
                `SELECT c.root_session_id, sess.title, c.resource, ${MS("c.updated_at")} AS approved_ms,
                        ${MS("c.expires_at")} AS expires_ms, ${MS("c.last_used_at")} AS served_ms
                   FROM ${s}.identity_token_cache c
                   JOIN ${s}.sessions sess ON sess.session_id = c.root_session_id AND sess.deleted_at IS NULL
                  WHERE c.owner_provider = $1 AND c.owner_subject = $2 AND c.expires_at > GREATEST(now(), ${TS("$3")})
                    AND ${CURRENT(s, "c")}
                  ORDER BY c.updated_at DESC, c.root_session_id, c.resource`,
                [owner.provider, owner.subject, nowMs],
            );
            return rows.map((r: any) => ({
                rootSessionId: String(r.root_session_id),
                title: r.title == null ? null : String(r.title),
                resource: String(r.resource),
                lastApprovedAt: Math.round(Number(r.approved_ms)),
                expiresAt: Math.round(Number(r.expires_ms)),
                lastServedAt: r.served_ms == null ? null : Math.round(Number(r.served_ms)),
            }));
        },

        async markRevoked(ownerIn, filter) {
            const owner = requireOwner(ownerIn);
            const root = typeof filter?.rootSessionId === "string" && filter.rootSessionId ? filter.rootSessionId : null;
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                let rootSessionIds: string[] = [];
                try {
                    if (root) {
                        // Only this owner's own identity tree root; anything else is left alone.
                        const bumped = await client.query(
                            `INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
                             SELECT x.session_id, 1, now() FROM ${s}.sessions x
                              WHERE x.session_id = $1 AND x.identity_mode = 'user' AND x.deleted_at IS NULL
                                AND x.identity_provider = $2 AND x.identity_subject = $3
                                AND COALESCE(x.root_session_id, x.session_id) = x.session_id
                             ON CONFLICT (root_session_id) DO UPDATE
                                SET generation = ${s}.identity_token_generations.generation + 1, updated_at = now()
                             RETURNING root_session_id`,
                            [root, owner.provider, owner.subject],
                        );
                        rootSessionIds = bumped.rows.map((r: any) => String(r.root_session_id));
                        if (rootSessionIds.length === 0) {
                            await client.query("ROLLBACK");
                            return { marked: false, rootSessionIds: [] };
                        }
                    }
                    await client.query(
                        `INSERT INTO ${s}.identity_token_owner_generations AS g (owner_provider, owner_subject, generation, revoke_seq, revoked_at)
                         VALUES ($1, $2, CASE WHEN $3::boolean THEN 1 ELSE 0 END, 1, now())
                         ON CONFLICT (owner_provider, owner_subject) DO UPDATE
                            SET generation = g.generation + CASE WHEN $3::boolean THEN 1 ELSE 0 END,
                                revoke_seq = g.revoke_seq + 1, revoked_at = now()`,
                        [owner.provider, owner.subject, root === null],
                    );
                } catch (err) {
                    await client.query("ROLLBACK").catch(() => {});
                    return mapDbError(err);
                }
                await client.query("COMMIT");
                return { marked: true, rootSessionIds };
            } finally {
                client.release();
            }
        },

        async sweepRevoked(ownerIn) {
            const owner = requireOwner(ownerIn);
            const params = [owner.provider, owner.subject];
            const { rows } = await query(
                `SELECT revoke_seq FROM ${s}.identity_token_owner_generations WHERE owner_provider = $1 AND owner_subject = $2`, params);
            if (!rows[0]) return { requests: 0, handoffs: 0, cache: 0 };
            const seq = Number(rows[0].revoke_seq ?? 0);
            // Each statement deletes only rows the revoke already refuses, so a rerun (or a crash midway) is safe.
            const stale = (table: string) =>
                `DELETE FROM ${s}.${table} x WHERE x.owner_provider = $1 AND x.owner_subject = $2 AND NOT (${CURRENT(s, "x")})`;
            const handoffs = await query(stale("identity_token_handoffs"), params);
            const requests = await query(stale("identity_token_requests"), params);
            const cache = await query(stale("identity_token_cache"), params);
            await query(stale("identity_token_waiting"), params);
            await query(
                `UPDATE ${s}.identity_token_owner_generations SET swept_seq = GREATEST(swept_seq, $3::bigint), swept_at = now()
                  WHERE owner_provider = $1 AND owner_subject = $2`,
                [...params, seq],
            );
            return { requests: requests.rowCount ?? 0, handoffs: handoffs.rowCount ?? 0, cache: cache.rowCount ?? 0 };
        },

        async markWaiting(input) {
            const owner = requireOwner(input?.owner);
            if (typeof input.sessionId !== "string" || !input.sessionId || typeof input.rootSessionId !== "string" || !input.rootSessionId) {
                throw new IdentitySessionError("A waiting flag needs the session and its tree root.", "IDENTITY_TOKEN_NOT_IDENTITY_TREE", 400);
            }
            const gen = Number.isSafeInteger(input.generation) ? input.generation : null;
            const ogen = Number.isSafeInteger(input.ownerGeneration) ? input.ownerGeneration : null;
            // A revoke that commits between the request's timeout and this write moves a generation on; then no flag is written.
            const res = await query(
                `INSERT INTO ${s}.identity_token_waiting
                    (session_id, root_session_id, resource, owner_provider, owner_subject, generation, owner_generation, waiting_since)
                 SELECT $1, $2, $3, $4, $5, ${GEN(s, "$2")}, ${OGEN(s, "$4", "$5")}, clock_timestamp()
                  WHERE ($6::bigint IS NULL OR $6::bigint = ${GEN(s, "$2")})
                    AND ($7::bigint IS NULL OR $7::bigint = ${OGEN(s, "$4", "$5")})
                 ON CONFLICT (session_id) DO UPDATE SET
                    root_session_id = EXCLUDED.root_session_id, resource = EXCLUDED.resource,
                    owner_provider = EXCLUDED.owner_provider, owner_subject = EXCLUDED.owner_subject,
                    generation = EXCLUDED.generation, owner_generation = EXCLUDED.owner_generation,
                    waiting_since = EXCLUDED.waiting_since`,
                [input.sessionId, input.rootSessionId, String(input.resource ?? "").slice(0, 64), owner.provider, owner.subject, gen, ogen],
            );
            return (res.rowCount ?? 0) > 0;
        },

        async listOwnerWaiting(ownerIn) {
            const owner = requireOwner(ownerIn);
            const { rows } = await query(
                `SELECT w.session_id, w.root_session_id, w.resource, ${MS("w.waiting_since")} AS since_ms
                   FROM ${s}.identity_token_waiting w
                  WHERE w.owner_provider = $1 AND w.owner_subject = $2 AND ${CURRENT(s, "w")}
                    AND w.waiting_since > now() - ($3::float8 * interval '1 millisecond')
                  ORDER BY w.waiting_since, w.session_id`,
                [owner.provider, owner.subject, IDENTITY_TOKEN_WAITING_MAX_MS],
            );
            return rows.map((r: any) => ({
                sessionId: r.session_id,
                rootSessionId: r.root_session_id,
                resource: r.resource,
                since: Math.round(Number(r.since_ms)),
            }));
        },

        async clearWaiting(sessionId, opts = {}) {
            if (typeof sessionId !== "string" || !sessionId) return false;
            const owner = opts.owner ? requireOwner(opts.owner) : null;
            const before = Number.isFinite(opts.before) ? Number(opts.before) : null;
            const result = await query(
                `DELETE FROM ${s}.identity_token_waiting w
                  WHERE w.session_id = $1
                    AND ($2::text IS NULL OR (w.owner_provider = $2 AND w.owner_subject = $3))
                    AND ($4::float8 IS NULL OR w.waiting_since < ${TS("$4")})`,
                [sessionId, owner?.provider ?? null, owner?.subject ?? null, before],
            );
            return (result.rowCount ?? 0) > 0;
        },

        async getRevokeStatus(ownerIn) {
            const owner = requireOwner(ownerIn);
            const { rows } = await query(
                `SELECT revoke_seq, swept_seq FROM ${s}.identity_token_owner_generations WHERE owner_provider = $1 AND owner_subject = $2`,
                [owner.provider, owner.subject],
            );
            const r = rows[0];
            if (!r || Number(r.revoke_seq) === 0) return { state: "none" };
            return { state: Number(r.revoke_seq) > Number(r.swept_seq) ? "revoking" : "revoked" };
        },

        async bumpGeneration(rootSessionId) {
            if (typeof rootSessionId !== "string" || !rootSessionId) {
                throw new IdentitySessionError("A token revoke needs the tree root.", "IDENTITY_TOKEN_NOT_IDENTITY_TREE", 400);
            }
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                let generation = 0;
                try {
                    const { rows } = await client.query(
                        `INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
                         SELECT $1, 1, now() WHERE EXISTS (SELECT 1 FROM ${s}.sessions WHERE session_id = $1)
                         ON CONFLICT (root_session_id) DO UPDATE
                            SET generation = ${s}.identity_token_generations.generation + 1, updated_at = now()
                         RETURNING generation`,
                        [rootSessionId],
                    );
                    generation = Number(rows[0]?.generation ?? 0);
                    await client.query(`DELETE FROM ${s}.identity_token_handoffs WHERE root_session_id = $1`, [rootSessionId]);
                    await client.query(`DELETE FROM ${s}.identity_token_requests WHERE root_session_id = $1`, [rootSessionId]);
                    await client.query(`DELETE FROM ${s}.identity_token_cache WHERE root_session_id = $1`, [rootSessionId]);
                    await client.query(`DELETE FROM ${s}.identity_token_waiting WHERE root_session_id = $1`, [rootSessionId]);
                } catch (err) {
                    await client.query("ROLLBACK").catch(() => {});
                    return mapDbError(err);
                }
                await client.query("COMMIT");
                return generation;
            } finally {
                client.release();
            }
        },

        async getGeneration(rootSessionId) {
            const { rows } = await query(`SELECT ${GEN(s, "$1")} AS generation`, [rootSessionId]);
            return Number(rows[0]?.generation ?? 0);
        },

        async purgeExpired(nowMs = Date.now()) {
            const at = [nowMs];
            const requests = await query(`DELETE FROM ${s}.identity_token_requests WHERE expires_at <= GREATEST(now(), ${TS("$1")})`, at);
            const handoffs = await query(`DELETE FROM ${s}.identity_token_handoffs WHERE expires_at <= GREATEST(now(), ${TS("$1")})`, at);
            await query(`DELETE FROM ${s}.identity_token_waiting WHERE waiting_since <= now() - ($1::float8 * interval '1 millisecond')`,
                [IDENTITY_TOKEN_WAITING_MAX_MS]);
            const cache = await query(`DELETE FROM ${s}.identity_token_cache WHERE expires_at <= GREATEST(now(), ${TS("$1")})`, at);
            return { requests: requests.rowCount ?? 0, handoffs: handoffs.rowCount ?? 0, cache: cache.rowCount ?? 0 };
        },
    };
}
