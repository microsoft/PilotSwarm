/**
 * The PG store behind the user token broker (migrations 0108 to 0111).
 *
 * A handoff answers exactly one request and is taken by that
 * request id only. Every tree has a generation; revoke, cancel and delete bump
 * it, which drops pending requests and handoffs, and a cache write from an
 * older generation is refused.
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

/** The fields an approval prompt may show. Never a token, a body or a header. */
export const IDENTITY_TOKEN_REQUEST_CONTEXT_FIELDS = [
    "askingSessionTitle", "promptExcerpt", "toolName", "httpMethod", "httpPath", "resourceOrganization",
    "parentSessionId", "parentSessionTitle",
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
    rootSessionTitle: string | null;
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
}

export interface IdentityTokenHandoff {
    status: "approved" | "denied";
    envelope: IdentityTokenEnvelope | null;
    tokenExpiresAt: number | null;
    expiresAt: number;
    generation: number;
    currentGeneration: number;
}

/** One row of the owner's "Connected sessions" view. Times are epoch ms; no token material. */
export interface IdentityTokenConnectedRow {
    rootSessionId: string;
    title: string | null;
    resource: string;
    approvedAt: number;
    expiresAt: number;
    lastUsedAt: number | null;
}

export interface IdentityTokenStore {
    createRequest(row: IdentityTokenRequestRow): Promise<{ generation: number }>;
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
    putCache(input: { rootSessionId: string; resource: string; owner: IdentityTokenOwner; envelope: IdentityTokenEnvelope; expiresAt: number; generation?: number }): Promise<boolean>;
    getCache(rootSessionId: string, resource: string, owner: IdentityTokenOwner, nowMs?: number): Promise<{ envelope: IdentityTokenEnvelope; expiresAt: number } | null>;
    revokeCache(rootSessionId: string, resource: string, owner: IdentityTokenOwner): Promise<boolean>;
    /**
     * The owner's pending requests from every tree they own, oldest first: the owner-wide approval queue.
     * Answered, expired, revoked (older generation) and deleted-tree requests are left out.
     */
    listOwnerPendingRequests(owner: IdentityTokenOwner, nowMs?: number): Promise<IdentityTokenPendingRow[]>;
    /** The owner's live cache rows, one per tree and resource. Never returns the envelope. */
    listOwnerCache(owner: IdentityTokenOwner, nowMs?: number): Promise<IdentityTokenConnectedRow[]>;
    /**
     * Drop the owner's cache rows (one tree, or all of them) and bump the generation of every tree that
     * lost a row, so its pending requests and handoffs die too. Never touches another owner's rows.
     */
    revokeOwnerCache(owner: IdentityTokenOwner, filter: { rootSessionId?: string }): Promise<{ revokedRows: number; rootSessionIds: string[] }>;
    /** Revoke everything in flight for a tree: bump its generation, drop requests, handoffs and cache. Answers the new generation. */
    bumpGeneration(rootSessionId: string): Promise<number>;
    getGeneration(rootSessionId: string): Promise<number>;
    purgeExpired(nowMs?: number): Promise<{ requests: number; handoffs: number; cache: number }>;
}

const GEN = (schema: string, root: string) => `COALESCE((SELECT generation FROM ${schema}.identity_token_generations WHERE root_session_id = ${root}), 0)`;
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
                    (request_id, session_id, root_session_id, resource, owner_provider, owner_subject, action, agent, kind, expires_at, generation, context)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${TS("$10")}, ${GEN(s, "$3")}, $11::jsonb)
                 RETURNING generation`,
                [row.requestId, row.sessionId, row.rootSessionId, row.resource, owner.provider, owner.subject,
                    String(row.action ?? "").slice(0, 500), String(row.agent ?? "").slice(0, 200), row.kind, row.expiresAt,
                    contextJson(row.context)],
            );
            return { generation: Number(rows[0]?.generation ?? 0) };
        },

        async getRequest(requestId) {
            const { rows } = await query(
                `SELECT request_id, session_id, root_session_id, resource, owner_provider, owner_subject, action, agent, kind, status,
                        generation, ${MS("expires_at")} AS expires_ms
                   FROM ${s}.identity_token_requests WHERE request_id = $1`,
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
                            AND r.generation = ${GEN(s, "r.root_session_id")}
                            AND ($2::bigint IS NULL OR r.generation = $2::bigint)
                          RETURNING r.root_session_id, r.resource, r.owner_provider, r.owner_subject, r.generation,
                                    LEAST(r.expires_at, now() + ($3::float8 * interval '1 millisecond')) AS handoff_expires`,
                        [input.requestId, Number.isSafeInteger(input.generation) ? input.generation : null, ttlMs],
                    );
                    if (answered.rows.length === 0) {
                        throw new IdentitySessionError("The token request was not found or is already answered.", IDENTITY_TOKEN_REQUEST_NOT_FOUND, 404);
                    }
                    const r = answered.rows[0];
                    await client.query(
                        `INSERT INTO ${s}.identity_token_handoffs
                            (root_session_id, resource, owner_provider, owner_subject, request_id, status, envelope, token_expires_at, created_at, expires_at, generation)
                         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, ${TS("$8")}, now(), $9, $10)`,
                        [r.root_session_id, r.resource, r.owner_provider, r.owner_subject, input.requestId, input.status,
                            approved ? JSON.stringify(input.envelope) : null, approved ? input.tokenExpiresAt : null, r.handoff_expires, r.generation],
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
            };
        },

        async putCache(input) {
            const owner = requireOwner(input.owner);
            const generation = Number.isSafeInteger(input.generation) ? input.generation : null;
            const result = await query(
                `INSERT INTO ${s}.identity_token_cache (root_session_id, resource, owner_provider, owner_subject, envelope, expires_at)
                 SELECT $1, $2, $3, $4, $5::jsonb, ${TS("$6")}
                  WHERE $7::bigint IS NULL OR $7::bigint = ${GEN(s, "$1")}
                 ON CONFLICT (root_session_id, resource, owner_provider, owner_subject) DO UPDATE SET
                    envelope = EXCLUDED.envelope, expires_at = EXCLUDED.expires_at, updated_at = now()`,
                [input.rootSessionId, input.resource, owner.provider, owner.subject, JSON.stringify(input.envelope), input.expiresAt, generation],
            );
            return (result.rowCount ?? 0) > 0;
        },

        async getCache(rootSessionId, resource, ownerIn) {
            const owner = requireOwner(ownerIn);
            const { rows } = await query(
                `UPDATE ${s}.identity_token_cache SET last_used_at = now()
                  WHERE root_session_id = $1 AND resource = $2 AND owner_provider = $3 AND owner_subject = $4
                  RETURNING envelope, ${MS("expires_at")} AS expires_ms`,
                [rootSessionId, resource, owner.provider, owner.subject],
            );
            const r = rows[0];
            if (!r) return null;
            return { envelope: r.envelope, expiresAt: Math.round(Number(r.expires_ms)) };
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
                `SELECT r.request_id, r.session_id, r.root_session_id, root.title AS root_title, r.resource, r.action, r.agent,
                        r.kind, r.context, ${MS("r.expires_at")} AS expires_ms
                   FROM ${s}.identity_token_requests r
                   JOIN ${s}.sessions root ON root.session_id = r.root_session_id AND root.deleted_at IS NULL
                  WHERE r.owner_provider = $1 AND r.owner_subject = $2 AND r.status = 'pending'
                    AND r.expires_at > GREATEST(now(), ${TS("$3")})
                    AND r.generation = ${GEN(s, "r.root_session_id")}
                  ORDER BY r.created_at, r.request_id`,
                [owner.provider, owner.subject, nowMs],
            );
            return rows.map((r: any) => ({
                requestId: String(r.request_id),
                sessionId: String(r.session_id),
                rootSessionId: String(r.root_session_id),
                rootSessionTitle: r.root_title == null ? null : String(r.root_title),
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
                `SELECT c.root_session_id, sess.title, c.resource, ${MS("c.created_at")} AS approved_ms,
                        ${MS("c.expires_at")} AS expires_ms, ${MS("c.last_used_at")} AS used_ms
                   FROM ${s}.identity_token_cache c
                   JOIN ${s}.sessions sess ON sess.session_id = c.root_session_id AND sess.deleted_at IS NULL
                  WHERE c.owner_provider = $1 AND c.owner_subject = $2 AND c.expires_at > GREATEST(now(), ${TS("$3")})
                  ORDER BY c.created_at DESC, c.root_session_id, c.resource`,
                [owner.provider, owner.subject, nowMs],
            );
            return rows.map((r: any) => ({
                rootSessionId: String(r.root_session_id),
                title: r.title == null ? null : String(r.title),
                resource: String(r.resource),
                approvedAt: Math.round(Number(r.approved_ms)),
                expiresAt: Math.round(Number(r.expires_ms)),
                lastUsedAt: r.used_ms == null ? null : Math.round(Number(r.used_ms)),
            }));
        },

        async revokeOwnerCache(ownerIn, filter) {
            const owner = requireOwner(ownerIn);
            const root = typeof filter?.rootSessionId === "string" && filter.rootSessionId ? filter.rootSessionId : null;
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                let revokedRows = 0;
                let rootSessionIds: string[] = [];
                try {
                    const deleted = await client.query(
                        `DELETE FROM ${s}.identity_token_cache
                          WHERE owner_provider = $1 AND owner_subject = $2 AND ($3::text IS NULL OR root_session_id = $3)
                          RETURNING root_session_id`,
                        [owner.provider, owner.subject, root],
                    );
                    revokedRows = deleted.rowCount ?? 0;
                    rootSessionIds = [...new Set<string>(deleted.rows.map((r: any) => String(r.root_session_id)))].sort();
                    for (const tree of rootSessionIds) {
                        await client.query(
                            `INSERT INTO ${s}.identity_token_generations (root_session_id, generation, updated_at)
                             VALUES ($1, 1, now())
                             ON CONFLICT (root_session_id) DO UPDATE
                                SET generation = ${s}.identity_token_generations.generation + 1, updated_at = now()`,
                            [tree],
                        );
                        await client.query(`DELETE FROM ${s}.identity_token_handoffs WHERE root_session_id = $1`, [tree]);
                        await client.query(`DELETE FROM ${s}.identity_token_requests WHERE root_session_id = $1`, [tree]);
                    }
                } catch (err) {
                    await client.query("ROLLBACK").catch(() => {});
                    return mapDbError(err);
                }
                await client.query("COMMIT");
                return { revokedRows, rootSessionIds };
            } finally {
                client.release();
            }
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
            const cache = await query(`DELETE FROM ${s}.identity_token_cache WHERE expires_at <= GREATEST(now(), ${TS("$1")})`, at);
            return { requests: requests.rowCount ?? 0, handoffs: handoffs.rowCount ?? 0, cache: cache.rowCount ?? 0 };
        },
    };
}
