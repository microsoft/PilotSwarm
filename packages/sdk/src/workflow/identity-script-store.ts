/**
 * WF-SCRIPT-TOOLS (migration 0120): the owner's approvals (grants) and the audit of each Workflow script owner-tool call
 * in a Run-as-me tree. No row holds a token, header, argument or result.
 */
import { GEN, OGEN } from "../identity-token-store.js";

/** One approval: the owner, tree, Workflow session, revision and its IR hash, tool and resource. */
export interface IdentityScriptGrantKey {
    owner: { provider: string; subject: string };
    rootSessionId: string;
    workflowSessionId: string;
    revision: number;
    irSha256: string;
    tool: string;
    resource: string;
}

export interface IdentityScriptCallRecord {
    /** Null only on a refusal where the owner could not be established. */
    owner: { provider: string; subject: string } | null;
    rootSessionId: string | null;
    workflowSessionId: string;
    runId: string;
    nodeExecutionId: string;
    step: number;
    tool: string;
    resource: string;
    /** The owner's approval the call relied on; null on a refusal. */
    origin: string | null;
    /** "attempt" before dispatch (settled later), or the refusal's code. */
    outcome: string;
}

export interface IdentityScriptCallRow extends IdentityScriptCallRecord {
    callId: string;
}

export interface IdentityScriptToolStore {
    /** Written before the call is sent (a failure here means nothing is sent), and for each refusal. Answers the row's id. */
    recordAttempt(record: IdentityScriptCallRecord): Promise<string>;
    /** Best effort after the call: "ok", an error code, or "unknown". Only an "attempt" row is settled. */
    settle(callId: string, outcome: string): Promise<void>;
    listCalls?(runId: string): Promise<IdentityScriptCallRow[]>;
    /**
     * The owner approves (stamped with the tree and owner revoke generations current now) or withdraws one grant.
     * Answers the grant id, or null when there was nothing to withdraw.
     */
    setGrant(key: IdentityScriptGrantKey, granted: boolean): Promise<{ grantId: string } | null>;
    /**
     * The consent check, read right before dispatch: a grant matching every key field that is not withdrawn and whose
     * generations are still current (a revoke of the tree or of the owner voids it). Answers its origin or null.
     */
    approval(key: IdentityScriptGrantKey): Promise<{ origin: string } | null>;
}

function validGrantKey(k: IdentityScriptGrantKey | null | undefined): k is IdentityScriptGrantKey {
    const s = (v: unknown) => typeof v === "string" && v.length > 0;
    return Boolean(k && s(k.owner?.provider) && s(k.owner?.subject) && s(k.rootSessionId) && s(k.workflowSessionId)
        && Number.isSafeInteger(k.revision) && k.revision > 0 && s(k.irSha256) && s(k.tool) && s(k.resource));
}

const sameGrant = (a: IdentityScriptGrantKey, b: IdentityScriptGrantKey) => a.owner.provider === b.owner.provider
    && a.owner.subject === b.owner.subject && a.rootSessionId === b.rootSessionId && a.workflowSessionId === b.workflowSessionId
    && a.revision === b.revision && a.irSha256 === b.irSha256 && a.tool === b.tool && a.resource === b.resource;

const OUTCOME = /^(ok|unknown|attempt|[A-Z][A-Z0-9_]{0,63})$/;
export function identityScriptOutcome(value: unknown): string {
    return typeof value === "string" && OUTCOME.test(value) ? value : "unknown";
}

type Generations = (rootSessionId: string, owner: { provider: string; subject: string }) => { generation: number; ownerGeneration: number };

/** In memory, for tests. `generations` stands in for the token store's revoke generations (default: always 0). */
export function createMemoryIdentityScriptToolStore(options: { generations?: Generations } = {}): IdentityScriptToolStore & {
    calls: IdentityScriptCallRow[];
    grants: Array<IdentityScriptGrantKey & { grantId: string; generation: number; ownerGeneration: number; revoked: boolean }>;
} {
    const calls: IdentityScriptCallRow[] = [];
    const grants: Array<IdentityScriptGrantKey & { grantId: string; generation: number; ownerGeneration: number; revoked: boolean }> = [];
    const gens: Generations = options.generations ?? (() => ({ generation: 0, ownerGeneration: 0 }));
    return {
        calls,
        grants,
        async setGrant(key, granted) {
            if (!validGrantKey(key)) throw new Error("The grant key is incomplete.");
            if (!granted) {
                const live = grants.filter(g => !g.revoked && sameGrant(g, key));
                live.forEach(g => { g.revoked = true; });
                return live.length ? { grantId: live[live.length - 1].grantId } : null;
            }
            const grantId = String(grants.length + 1);
            grants.push({ ...key, owner: { ...key.owner }, grantId, ...gens(key.rootSessionId, key.owner), revoked: false });
            return { grantId };
        },
        async approval(key) {
            if (!validGrantKey(key)) return null;
            const now = gens(key.rootSessionId, key.owner);
            const g = [...grants].reverse().find(x => !x.revoked && sameGrant(x, key)
                && x.generation === now.generation && x.ownerGeneration === now.ownerGeneration);
            return g ? { origin: `grant:${g.grantId}` } : null;
        },
        async recordAttempt(record) {
            const callId = String(calls.length + 1);
            calls.push({ ...record, owner: record.owner ? { ...record.owner } : null, outcome: identityScriptOutcome(record.outcome), callId });
            return callId;
        },
        async settle(callId, outcome) {
            const row = calls.find(c => c.callId === callId);
            if (row && row.outcome === "attempt") row.outcome = identityScriptOutcome(outcome);
        },
        async listCalls(runId) { return calls.filter(c => c.runId === runId).map(c => ({ ...c })); },
    };
}

export function createPgIdentityScriptToolStore(options: { pool: any; schema: string }): IdentityScriptToolStore {
    const s = `"${options.schema.replace(/"/g, '""')}"`;
    const keyParams = (k: IdentityScriptGrantKey) => [k.owner.provider, k.owner.subject, k.rootSessionId, k.workflowSessionId, k.revision,
        k.irSha256, k.tool, k.resource];
    const KEY_MATCH = `g.owner_provider = $1 AND g.owner_subject = $2 AND g.root_session_id = $3 AND g.workflow_session_id = $4
        AND g.revision = $5 AND g.ir_sha256 = $6 AND g.tool = $7 AND g.resource = $8 AND g.revoked_at IS NULL`;
    return {
        async setGrant(key, granted) {
            if (!validGrantKey(key)) throw new Error("The grant key is incomplete.");
            if (!granted) {
                const r = await options.pool.query(
                    `UPDATE ${s}.workflow_identity_tool_grants g SET revoked_at = now() WHERE ${KEY_MATCH} RETURNING grant_id`, keyParams(key));
                const ids = (r.rows ?? []).map((row: any) => String(row.grant_id));
                return ids.length ? { grantId: ids[ids.length - 1] } : null;
            }
            const r = await options.pool.query(
                `INSERT INTO ${s}.workflow_identity_tool_grants
                    (owner_provider, owner_subject, root_session_id, workflow_session_id, revision, ir_sha256, tool, resource,
                     generation, owner_generation)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${GEN(s, "$3")}, ${OGEN(s, "$1", "$2")}) RETURNING grant_id`, keyParams(key));
            const id = r.rows?.[0]?.grant_id;
            if (id === undefined || id === null) throw new Error("The grant was not written.");
            return { grantId: String(id) };
        },
        async approval(key) {
            if (!validGrantKey(key)) return null;
            const r = await options.pool.query(
                `SELECT g.grant_id FROM ${s}.workflow_identity_tool_grants g
                 WHERE ${KEY_MATCH}
                   AND g.generation = ${GEN(s, "g.root_session_id")}
                   AND g.owner_generation = ${OGEN(s, "g.owner_provider", "g.owner_subject")}
                 ORDER BY g.grant_id DESC LIMIT 1`, keyParams(key));
            const id = r.rows?.[0]?.grant_id;
            return id === undefined || id === null ? null : { origin: `grant:${id}` };
        },
        async recordAttempt(c) {
            const outcome = identityScriptOutcome(c.outcome);
            const r = await options.pool.query(
                `INSERT INTO ${s}.workflow_identity_tool_calls
                    (owner_provider, owner_subject, root_session_id, workflow_session_id, run_id, node_execution_id, step, tool, resource, origin, outcome, ended_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $11 = 'attempt' THEN NULL ELSE now() END) RETURNING call_id`,
                [c.owner?.provider ?? null, c.owner?.subject ?? null, c.rootSessionId, c.workflowSessionId, c.runId, c.nodeExecutionId,
                    c.step, c.tool, c.resource, c.origin, outcome]);
            const id = r.rows?.[0]?.call_id;
            if (id === undefined || id === null) throw new Error("The script tool call audit row was not written.");
            return String(id);
        },
        async settle(callId, outcome) {
            await options.pool.query(
                `UPDATE ${s}.workflow_identity_tool_calls SET outcome = $2, ended_at = now() WHERE call_id = $1 AND outcome = 'attempt'`,
                [callId, identityScriptOutcome(outcome)]);
        },
        async listCalls(runId) {
            const r = await options.pool.query(
                `SELECT call_id, owner_provider, owner_subject, root_session_id, workflow_session_id, run_id, node_execution_id, step, tool,
                        resource, origin, outcome
                 FROM ${s}.workflow_identity_tool_calls WHERE run_id = $1 ORDER BY call_id`, [runId]);
            return r.rows.map((row: any) => ({
                callId: String(row.call_id),
                owner: row.owner_provider !== null && row.owner_subject !== null ? { provider: row.owner_provider, subject: row.owner_subject } : null,
                rootSessionId: row.root_session_id, workflowSessionId: row.workflow_session_id, runId: row.run_id,
                nodeExecutionId: row.node_execution_id, step: row.step, tool: row.tool, resource: row.resource, origin: row.origin,
                outcome: row.outcome,
            }));
        },
    };
}
