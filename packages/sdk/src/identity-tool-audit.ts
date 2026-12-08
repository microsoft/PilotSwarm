/**
 * AUDIT-1: the audit of every tool call made as the user (migration 0121, table identity_tool_calls).
 *
 * One row per delegated call, keyed by the session whose tool ran: a chat session, an agent-step child or a Workflow
 * session. A Workflow script step adds its run, node execution and step. The row is written before the call is sent
 * (outcome 'attempt'; if it cannot be written nothing is sent) and settled after it: "ok", HTTP_<status> for an answer
 * that is not 2xx, the error code, or IDENTITY_OUTCOME_UNKNOWN for a request that left and was never answered. A
 * call refused before that point gets one row with the refusal's code. No row holds a token, header, argument or
 * result.
 *
 * The one writer is the trusted delegate (identity-ado-tools.ts): createIdentityAdoDelegation builds it and both the
 * ADO and the Kusto fetch use it; a script step's refusals before the delegate use the same writer. The deployment
 * setting PILOTSWARM_IDENTITY_TOOL_AUDIT (off | on, unset = off) decides whether it writes: off writes no row for any
 * source, and only the `[identity] ...` log line and the services' own logs remain.
 */
import { randomUUID } from "node:crypto";
import { isIdentityBaseUrl } from "./identity-base-url.js";

export const IDENTITY_TOOL_AUDIT_ENV = "PILOTSWARM_IDENTITY_TOOL_AUDIT";
export const IDENTITY_TOOL_AUDIT_INVALID = "IDENTITY_TOOL_AUDIT_INVALID";
export const IDENTITY_AUDIT_UNAVAILABLE = "IDENTITY_AUDIT_UNAVAILABLE";
/** The request left the host but no answer came back: the service may have acted on it. */
export const IDENTITY_OUTCOME_UNKNOWN = "IDENTITY_OUTCOME_UNKNOWN";
/** The transaction-local setting that scopes reads (and settles) to one owner: `<provider>\u0001<subject>`. */
export const IDENTITY_TOOL_AUDIT_OWNER_SETTING = "pilotswarm.identity_audit_owner";

export type IdentityToolAuditMode = "off" | "on";

/** The setting's value: unset is off; anything other than off or on (a blank value included) throws IDENTITY_TOOL_AUDIT_INVALID. */
export function parseIdentityToolAudit(raw: string | null | undefined): IdentityToolAuditMode {
    if (raw === undefined || raw === null) return "off";
    const value = raw.trim().toLowerCase();
    if (value === "off" || value === "on") return value;
    throw Object.assign(new Error(`${IDENTITY_TOOL_AUDIT_INVALID}: ${IDENTITY_TOOL_AUDIT_ENV} must be "off" or "on"`
        + `${raw.trim() === "" ? " (the value is blank; unset the variable for off)" : ""}. The worker does not start with a malformed value.`),
        { code: IDENTITY_TOOL_AUDIT_INVALID });
}

export function identityToolAuditFromEnv(env: Record<string, string | undefined> = process.env): IdentityToolAuditMode {
    return parseIdentityToolAudit(env[IDENTITY_TOOL_AUDIT_ENV]);
}

/** A Workflow script step's context, bound only by the host's entry point. */
export interface IdentityToolCallWorkflowContext {
    runId: string;
    nodeExecutionId: string;
    step: number;
}

export interface IdentityToolCallRecord {
    /** Null only on a refusal where the owner could not be established. */
    owner: { provider: string; subject: string } | null;
    rootSessionId: string | null;
    /** The session whose tool ran. */
    sessionId: string;
    runId?: string | null;
    nodeExecutionId?: string | null;
    step?: number | null;
    tool: string;
    resource: string;
    /** UX-2: scheme, host and path of the call; never a query string or body. */
    baseUrl?: string | null;
    /** "attempt" before dispatch (settled later), or the refusal's code. */
    outcome: string;
}

export interface IdentityToolCallRow extends IdentityToolCallRecord {
    callId: string;
    startedAt?: string | null;
    endedAt?: string | null;
}

export interface IdentityToolCallStore {
    /** Before the send (a failure here means nothing is sent), and for each refusal. Answers the row's id. */
    recordAttempt(record: IdentityToolCallRecord): Promise<string>;
    /** After the call. Only an "attempt" row of this owner is settled. */
    settle(callId: string, owner: { provider: string; subject: string }, outcome: string): Promise<void>;
    /** The owner's own rows, newest last; optionally one session's or one run's. */
    listCalls?(owner: { provider: string; subject: string }, filter?: { sessionId?: string; runId?: string }): Promise<IdentityToolCallRow[]>;
}

const OUTCOME = /^(ok|attempt|[A-Z][A-Z0-9_]{0,63})$/;
/** A fixed outcome code; anything else is recorded as IDENTITY_TOOL_FAILED. */
export function identityToolOutcome(value: unknown): string {
    return typeof value === "string" && OUTCOME.test(value) ? value : "IDENTITY_TOOL_FAILED";
}

const ownerKey = (owner: { provider: string; subject: string }) => `${owner.provider}\u0001${owner.subject}`;

/** In memory, for tests. */
export function createMemoryIdentityToolCallStore(): IdentityToolCallStore & { calls: IdentityToolCallRow[] } {
    const calls: IdentityToolCallRow[] = [];
    return {
        calls,
        async recordAttempt(record) {
            const callId = randomUUID();
            const outcome = identityToolOutcome(record.outcome);
            calls.push({ ...record, owner: record.owner ? { ...record.owner } : null, runId: record.runId ?? null,
                baseUrl: isIdentityBaseUrl(record.baseUrl) ? record.baseUrl : null,
                nodeExecutionId: record.nodeExecutionId ?? null, step: record.step ?? null, outcome, callId,
                startedAt: new Date().toISOString(), endedAt: outcome === "attempt" ? null : new Date().toISOString() });
            return callId;
        },
        async settle(callId, owner, outcome) {
            const row = calls.find(c => c.callId === callId);
            if (row && row.outcome === "attempt" && row.owner && ownerKey(row.owner) === ownerKey(owner)) {
                row.outcome = identityToolOutcome(outcome);
                row.endedAt = new Date().toISOString();
            }
        },
        async listCalls(owner, filter) {
            return calls.filter(c => c.owner && ownerKey(c.owner) === ownerKey(owner)
                && (!filter?.sessionId || c.sessionId === filter.sessionId) && (!filter?.runId || c.runId === filter.runId))
                .map(c => ({ ...c }));
        },
    };
}

/**
 * The Postgres store. Inserts need no read (the id is made here, no RETURNING); a settle and a read run in one
 * transaction that sets the owner setting, so row security (migration 0121) shows only that owner's rows.
 */
export function createPgIdentityToolCallStore(options: { pool: any; schema: string }): IdentityToolCallStore {
    const s = `"${options.schema.replace(/"/g, '""')}"`;
    const asOwner = async <T>(owner: { provider: string; subject: string }, run: (client: any) => Promise<T>): Promise<T> => {
        const client = await options.pool.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT set_config($1, $2, true)", [IDENTITY_TOOL_AUDIT_OWNER_SETTING, ownerKey(owner)]);
            const result = await run(client);
            await client.query("COMMIT");
            return result;
        } catch (err) {
            await client.query("ROLLBACK").catch(() => undefined);
            throw err;
        } finally {
            client.release();
        }
    };
    return {
        async recordAttempt(c) {
            const callId = randomUUID();
            const outcome = identityToolOutcome(c.outcome);
            await options.pool.query(
                `INSERT INTO ${s}.identity_tool_calls
                    (call_id, owner_provider, owner_subject, root_session_id, session_id, run_id, node_execution_id, step, tool, resource,
                     outcome, ended_at, base_url)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $11 = 'attempt' THEN NULL ELSE now() END, $12)`,
                [callId, c.owner?.provider ?? null, c.owner?.subject ?? null, c.rootSessionId, c.sessionId, c.runId ?? null,
                    c.nodeExecutionId ?? null, c.step ?? null, c.tool, c.resource, outcome,
                    isIdentityBaseUrl(c.baseUrl) ? c.baseUrl : null]);
            return callId;
        },
        async settle(callId, owner, outcome) {
            await asOwner(owner, (client) => client.query(
                `UPDATE ${s}.identity_tool_calls SET outcome = $2, ended_at = now() WHERE call_id = $1 AND outcome = 'attempt'`,
                [callId, identityToolOutcome(outcome)]));
        },
        async listCalls(owner, filter) {
            const r: any = await asOwner(owner, (client) => client.query(
                `SELECT call_id, owner_provider, owner_subject, root_session_id, session_id, run_id, node_execution_id, step, tool,
                        resource, outcome, started_at, ended_at, base_url
                 FROM ${s}.identity_tool_calls
                 WHERE ($1::text IS NULL OR session_id = $1) AND ($2::text IS NULL OR run_id = $2)
                 ORDER BY started_at, call_id`, [filter?.sessionId ?? null, filter?.runId ?? null]));
            return r.rows.map((row: any) => ({
                callId: row.call_id,
                owner: row.owner_provider !== null && row.owner_subject !== null ? { provider: row.owner_provider, subject: row.owner_subject } : null,
                rootSessionId: row.root_session_id, sessionId: row.session_id, runId: row.run_id,
                nodeExecutionId: row.node_execution_id, step: row.step, tool: row.tool, resource: row.resource,
                baseUrl: row.base_url ?? null, outcome: row.outcome,
                startedAt: row.started_at ? new Date(row.started_at).toISOString() : null,
                endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
            }));
        },
    };
}

type Owner = { provider: string; subject: string };
type Who = { owner: Owner | null; rootSessionId: string | null };

/** One delegated call's audit, from the trusted fetch. */
export interface IdentityToolCallTrack {
    /** The caller's identity, once established (refusal rows then carry the owner). */
    identify(identity: { provider?: string | null; subject?: string | null; rootSessionId?: string | null; mode?: string | null }): void;
    /** The attempt row, before the send. Throws (the caller then sends nothing) when it cannot be written. */
    attempt(): Promise<void>;
    /** The request may have reached the service. */
    dispatched(): void;
    /** The service answered. */
    answered(): void;
    /** Settles the attempt row, or writes the refusal row. Never throws. */
    finish(outcome: string): Promise<void>;
}

/** The single writer. Null when the setting is off: then no call writes a row. */
export interface IdentityToolAudit {
    track(base: { sessionId: string; tool: string; resource: string; baseUrl?: string | null; workflow?: IdentityToolCallWorkflowContext | null;
        resolveOwner?: () => Promise<Who | null> }): IdentityToolCallTrack;
    /** A refusal before the delegate (a Workflow script step's own checks). Never throws. */
    refuse(record: Omit<IdentityToolCallRecord, "outcome">, code: string): Promise<void>;
}

function whoOf(identity: { provider?: string | null; subject?: string | null; rootSessionId?: string | null; mode?: string | null } | null | undefined): Who | null {
    if (!identity || identity.mode !== "user" || !identity.provider || !identity.subject) return null;
    return { owner: { provider: identity.provider, subject: identity.subject }, rootSessionId: identity.rootSessionId ?? null };
}

export function identityAuditWho(identity: Parameters<typeof whoOf>[0]): Who | null {
    return whoOf(identity);
}

export function createIdentityToolAudit(store: IdentityToolCallStore): IdentityToolAudit {
    return {
        track(base) {
            let who: Who | null = null;
            let callId: string | null = null;
            let attemptFailed = false;
            let state: "idle" | "dispatched" | "answered" = "idle";
            const fields = () => ({
                sessionId: base.sessionId, tool: base.tool, resource: base.resource, baseUrl: base.baseUrl ?? null,
                runId: base.workflow?.runId ?? null, nodeExecutionId: base.workflow?.nodeExecutionId ?? null, step: base.workflow?.step ?? null,
            });
            return {
                identify(identity) { who = whoOf(identity); },
                async attempt() {
                    try {
                        callId = await store.recordAttempt({ ...fields(), owner: who?.owner ?? null, rootSessionId: who?.rootSessionId ?? null, outcome: "attempt" });
                    } catch {
                        attemptFailed = true;
                        throw Object.assign(new Error(IDENTITY_AUDIT_UNAVAILABLE), { code: IDENTITY_AUDIT_UNAVAILABLE });
                    }
                },
                dispatched() { state = "dispatched"; },
                answered() { state = "answered"; },
                async finish(outcome) {
                    try {
                        if (callId !== null && who?.owner) {
                            const final = state === "dispatched" && outcome !== "ok" ? IDENTITY_OUTCOME_UNKNOWN : outcome;
                            await store.settle(callId, who.owner, final);
                            return;
                        }
                        if (attemptFailed || !base.sessionId) return;
                        if (!who && base.resolveOwner) who = await base.resolveOwner().catch(() => null);
                        await store.recordAttempt({ ...fields(), owner: who?.owner ?? null, rootSessionId: who?.rootSessionId ?? null,
                            outcome: outcome === "ok" || outcome === "attempt" ? "IDENTITY_TOOL_FAILED" : outcome });
                    } catch { /* best effort after the call: nothing more is sent either way */ }
                },
            };
        },
        async refuse(record, code) {
            if (!record.sessionId) return;
            await store.recordAttempt({ ...record, outcome: code === "ok" || code === "attempt" ? "IDENTITY_TOOL_FAILED" : code }).catch(() => undefined);
        },
    };
}
