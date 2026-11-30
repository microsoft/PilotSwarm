/**
 * Provider budgets — the data access layer.
 *
 * One class over the `cms_provider_*` stored procedures from migrations
 * 0049-0053. It is deliberately thin: every rule about who may do what, and
 * every counter decision, lives in SQL (see the migration headers for why),
 * so nothing here re-implements a policy. What it does add is shape — the
 * database's snake_case rows become the objects the API, the MCP server, the
 * agent tools and the portal all share — and a typed error, so a refusal
 * arrives at the caller as a code rather than a string to grep.
 */
import type { Pool, QueryResult } from "pg";
import type { BudgetPeriod, BudgetRuleState, TurnAdmission } from "./provider-budgets.js";
import { toTurnAdmission } from "./provider-budgets.js";

/** How long a bounded transaction (the admission check, and a keep-warm ledger write) waits for any one of its queries (the database's own limits are shorter). */
const BOUNDED_QUERY_TIMEOUT_MS = 6_000;

export type ProviderClass = "shared" | "personal";

/**
 * What a workload-identity provider stores instead of a key.
 *
 * It holds no secret. It exists so the row is distinguishable from one whose
 * credential was never set: `has_credential` in SQL is `secret_ref <> '{}'`,
 * and everything from the portal's greying-out of a provider to refusing it
 * as a default reads that. Nothing ever reads a value out of it — the token
 * is minted at the moment of use from the worker's own identity.
 */
export const WORKLOAD_IDENTITY_KIND = "workloadIdentity";

/** Does this stored blob say "authenticate as the worker"? */
export function isWorkloadIdentitySecret(secretRef: Record<string, unknown> | null | undefined): boolean {
    return secretRef?.kind === WORKLOAD_IDENTITY_KIND;
}
export type ChargeClass = "user" | "system" | "unattributed";

/** A Decision call's budget admission and authoritative provider incarnation. */
export interface DecisionProviderAdmission extends TurnAdmission {
    providerInstanceId: string | null;
    providerTypeId: string | null;
    providerClass: ProviderClass | null;
    providerOwnerUserId: number | null;
    providerUpdatedAt: string | null;
    ownerUserId: number | null;
}

/** A refusal from the database, with the marker turned into a code. */
export class ProviderError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(message);
        this.name = "ProviderError";
        this.code = code;
    }
}

const PROVIDER_ERROR = /^(PROVIDER_[A-Z_]+):\s*(.*)$/s;

/**
 * Stored-procedure refusals arrive as `PROVIDER_FORBIDDEN: ...`. Everything
 * else — a dropped connection, a constraint the procs did not anticipate —
 * is passed through untouched, so a real fault is never mistaken for a
 * policy decision.
 */
function rethrow(err: any): never {
    const raw = String(err?.message ?? "");
    const m = PROVIDER_ERROR.exec(raw);
    if (m) throw new ProviderError(m[1], m[2].trim());
    // A check constraint is the schema refusing the same class of thing the
    // procs refuse in words; name it so callers do not have to read pg codes.
    if (err?.code === "23514" && /provider_instances_name_shape/.test(raw)) {
        throw new ProviderError("PROVIDER_INVALID",
            "A provider name may use letters, numbers, dot, dash and underscore, and may not contain a colon.");
    }
    throw err;
}

export interface ProviderRow {
    name: string;
    typeId: string;
    class: ProviderClass;
    ownerUserId: number | null;
    ownerEmail: string | null;
    ownerDisplayName: string | null;
    baseUrl: string | null;
    allowancePct: number;
    holdUntilUtc: string | null;
    holdIndefinite: boolean;
    hasCredential: boolean;
    /** False for another person's provider, which an admin can see but not run. */
    usableByMe: boolean;
    systemUseEnabled: boolean;
    systemEligible: boolean;
    isClusterDefault: boolean;
    isMyDefault: boolean;
    isSystemDefault: boolean;
    ruleCount: number;
    createdAt: string;
}

export interface ProviderStatusRow {
    name: string;
    class: ProviderClass;
    allowancePct: number;
    holdUntilUtc: string | null;
    holdIndefinite: boolean;
    rules: BudgetRuleState[];
}

/**
 * One period's cell on the provider table, for one row.
 *
 * Four numbers, because the screen shows two of them at a time and must never
 * mix them up: `usedTokens / quotaTokens` is what everyone spent against the
 * limit, `yourUsedTokens / yourQuotaTokens` is what you spent against your
 * share of it.
 *
 * A null quota means no limit for that period. The used number beside it is
 * still real — the meter runs whether or not anybody capped it. A null
 * `yourUsedTokens` means nobody is signed in, which is not zero.
 */
export interface UsageGridCell {
    /** The limit that set this quota, or null when the period is uncapped. */
    ruleId: string | null;
    quotaTokens: number | null;
    usedTokens: number;
    yourQuotaTokens: number | null;
    /**
     * The four parts of usedTokens / yourUsedTokens (0069): same window,
     * scope and turns as the meter, so they add up to it. The viewer's four
     * are null when nobody is signed in, like yourUsedTokens.
     */
    inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
    yourInputTokens: number | null; yourOutputTokens: number | null;
    yourCacheReadTokens: number | null; yourCacheWriteTokens: number | null;
    yourUsedTokens: number | null;
    windowStartUtc: string;
    resetsAtUtc: string;
}

/**
 * One line of the provider table: a provider, or one model it has a limit on.
 * Both kinds carry the same three cells, so a model limit reads exactly like
 * the provider above it.
 */
export interface UsageGridRow {
    providerName: string;
    rowKind: "provider" | "model";
    /** '*' on a provider row; the qualified model reference on a model row. */
    scope: string;
    class: ProviderClass;
    allowancePct: number;
    holdUntilUtc: string | null;
    holdIndefinite: boolean;
    /** How many model rows follow this provider. Always 0 on a model row. */
    modelRowCount: number;
    /**
     * Yours to read as your own — your provider, or a shared one, which is
     * everyone's. False is somebody ELSE's personal provider, which only an
     * administrator ever sees: it has no share for you, so its `yourQuota`
     * cells are null rather than a headroom figure you cannot spend.
     */
    ownedByMe: boolean;
    /**
     * Yours to CHANGE: admin on a shared provider, owner on a personal one —
     * the same rule `cms_provider_assert_manage` enforces. The screen greys
     * out what this refuses instead of arming a control the server will
     * reject after the form is filled in.
     */
    manageable: boolean;
    /**
     * Whose provider this is, written out — the display name, or the email,
     * or "user <id>" for a sparse row. Null on a shared provider, which is
     * everybody's and has no owner to name.
     */
    ownerLabel: string | null;
    periods: { day: UsageGridCell; week: UsageGridCell; month: UsageGridCell };
}

export interface DefaultTuple {
    provider: string | null;
    model: string | null;
    reasoning: string | null;
    context: string | null;
}

export interface SystemAgentModelOverride extends DefaultTuple {
    agentId: string;
    updatedBy: number;
    updatedAt: string;
}

export interface ProviderDefaults {
    cluster: DefaultTuple;
    clusterDecision: DefaultTuple;
    mine: DefaultTuple;
    system: DefaultTuple;
    systemUpdatedBy: number | null;
    systemUpdatedAt: string | null;
}

export interface LegacyProviderMigrationStatus {
    regularKeys: number;
    migratedRegularKeys: number;
    systemKeyPresent: boolean;
    systemKeyAdopted: boolean;
}

export interface SystemRestartRolloutState {
    agentId: string;
    operationId: string;
    targetModel: string;
    targetReasoning: string | null;
    targetContext: string | null;
    disposition: "complete" | "terminate" | "hard_delete";
    status: "in_progress" | "failed" | "complete";
    claimedAt: string;
    completedAt: string | null;
    lastError: string | null;
}

export interface PausedSessionRow {
    sessionId: string;
    title: string | null;
    model: string | null;
    ownerUserId: number | null;
    ownerEmail: string | null;
    state: string;
    pause: Record<string, unknown> | null;
    updatedAt: string;
}

export interface UsageFilters {
    days?: number;
    ownerUserId?: number | null;
    provider?: string | null;
    model?: string | null;
    sessionId?: string | null;
    chargeClass?: ChargeClass | null;
}

export interface SettleTurnInput {
    sessionId: string;
    turnIndex: number;
    providerName: string | null;
    modelQualified: string | null;
    ownerUserId: number | null;
    chargeClass: ChargeClass;
    agentId?: string | null;
    tokensInput?: number;
    tokensOutput?: number;
    tokensCacheRead?: number;
    tokensCacheWrite?: number;
}

/** One provider call outside a chat turn, claimed before it is made. The key is (operationId, attempt). */
export interface InferenceOperationClaim {
    operationId: string;
    attempt: number;
    capability: string;
    purpose: string;
    sessionId?: string | null;
    workflowRunId?: string | null;
    nodeExecutionId?: string | null;
    providerName: string;
    /** Immutable CMS row id; required by Workflow Decision calls. */
    providerInstanceId?: string | null;
    /** Canonical CMS row timestamp from the same admission/resolution snapshot. */
    providerUpdatedAt?: string | null;
    modelQualified: string;
    ownerUserId?: number | null;
    chargeClass: ChargeClass;
    agentId?: string | null;
}

/** The usage a claimed call reported. A missing count is unknown, not zero. */
export interface InferenceOperationUsage {
    operationId: string;
    attempt: number;
    tokensInput?: number | null;
    tokensOutput?: number | null;
    tokensCacheRead?: number | null;
    tokensCacheWrite?: number | null;
    /** The provider call's own duration in milliseconds (migration 0101); unknown when missing. */
    latencyMs?: number | null;
}

/** What the runtime needs to actually talk to a provider's backend. */
export interface ProviderCredential {
    name: string;
    instanceId?: string;
    updatedAt?: string;
    typeId: string;
    class: ProviderClass;
    ownerUserId: number | null;
    baseUrl: string | null;
    secretRef: Record<string, unknown>;
    systemUseEnabled?: boolean;
}

/**
 * What a caller may put in a credential, and what they may not.
 *
 * A credential that arrives in a request is a VALUE. The deployment's config
 * file may store a POINTER instead (`env:AZURE_KEY`, resolved against the
 * worker's own environment), and that indirection is safe only because the
 * deployment wrote it. Honouring it on a request let anyone with an account
 * name a variable — the cluster's API key, the database URL, anything the
 * worker holds — pair it with a base URL of their own, and have the worker
 * post that secret to them.
 *
 * So: one shape in, one shape stored. Every friendly spelling people
 * actually send (`{apiKey}`, `{githubToken}`, `{token}`, a bare string) is
 * accepted and stored as a literal under `value`. `ref` and `source` are
 * dropped, and a literal that looks like a pointer is refused outright
 * rather than silently stored as something that will never resolve.
 */
export function normalizeCallerSecret(
    input: Record<string, unknown> | string | null | undefined,
    options: { workloadIdentity?: boolean } = {},
): Record<string, unknown> {
    const raw = typeof input === "string" ? { value: input } : (input ?? {});

    // A workload-identity provider is credential-less by design. It stores a
    // marker rather than nothing at all, so the row is distinguishable from
    // one whose key was never set (`has_credential` is `secret_ref <> '{}'`).
    // Whatever the caller sent is DISCARDED rather than merged: this type has
    // no use for a key, and keeping one would leave a real secret sitting in
    // a row nothing ever reads it from.
    //
    // Only the CALLER'S OPTION reaches this, never anything in the blob. A
    // request that declares its own `kind` looked harmless — the provider
    // still runs only if its TYPE is a workload-identity type, decided from
    // the deployment's config file — but it is a way to write a
    // credential-less row on ANY type: on a create, a provider the portal
    // shows as credentialed (`has_credential` is `secret_ref <> '{}'`) that
    // can never run a turn; on an update, a real key silently REPLACED by a
    // marker, reported as a successful rotation. The type is known one layer
    // up, and that is the only place allowed to decide this.
    if (options.workloadIdentity) {
        return { kind: WORKLOAD_IDENTITY_KIND };
    }

    const isGithub = typeof raw.githubToken === "string" || raw.kind === "githubToken";
    const candidate = [raw.value, raw.apiKey, raw.githubToken, raw.token, raw.key]
        .find((v) => typeof v === "string" && v.length > 0);

    if (typeof candidate !== "string") {
        // A provider with no credential cannot run a single turn, and there
        // is no way to add one afterwards. Refusing here beats creating a
        // name that resolves to nothing and waits for ever.
        throw new ProviderError(
            "PROVIDER_INVALID",
            "A provider needs a credential: send the key itself, as apiKey for an API provider or githubToken for GitHub Copilot.",
        );
    }

    // Compared on a TRIMMED, case-folded copy: " Env:AZURE_KEY" is the same
    // pointer with a space in front of it, and a guard that misses it stores
    // a value that later resolves against the worker's own environment.
    if (candidate.trim().toLowerCase().startsWith("env:")) {
        throw new ProviderError(
            "PROVIDER_INVALID",
            "A credential must be the key itself, not a reference to one. Only the deployment's own configuration may point at an environment variable.",
        );
    }

    const apiVersion = typeof raw.apiVersion === "string" ? { apiVersion: raw.apiVersion } : {};
    return { kind: isGithub ? "githubToken" : "apiKey", value: candidate, ...apiVersion };
}

const iso = (v: any): string | null =>
    v === null || v === undefined ? null : (v instanceof Date ? v.toISOString() : String(v));

export class ProviderStore {
    constructor(private readonly pool: Pool, private readonly schema: string) {}

    private fn(name: string): string {
        return `"${this.schema}".${name}`;
    }

    private async call(sql: string, params: any[] = []): Promise<any[]> {
        try {
            const { rows } = await this.pool.query(sql, params);
            return rows;
        } catch (err) {
            return rethrow(err);
        }
    }

    // ── identity ─────────────────────────────────────────────────────

    /**
     * Principal → user id, WITHOUT creating the row. Everything here takes a
     * numeric actor; this is the only translation point, and it deliberately
     * returns null for someone who has never signed in rather than minting a
     * user as a side effect of a read.
     */
    async lookupUserId(principal: { provider: string; subject: string } | null | undefined): Promise<number | null> {
        if (!principal?.provider || !principal?.subject) return null;
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_user_id")}($1, $2) AS user_id`,
            [principal.provider, principal.subject]);
        const id = rows[0]?.user_id;
        return id === null || id === undefined ? null : Number(id);
    }

    /**
     * Who owns this session, and is it machinery? Settlement needs both, and
     * the turn activity carries neither — it knows a session id and a model
     * reference, nothing about people. Reading them here keeps the two facts
     * in the one place that already decides charging, rather than threading
     * a principal through the whole turn path so it can be re-derived.
     */
    async sessionChargeFacts(
        sessionId: string,
    ): Promise<{ ownerUserId: number | null; isSystem: boolean }> {
        const rows = await this.call(
            `SELECT so.user_id AS owner_user_id, COALESCE(ss.is_system, FALSE) AS is_system
               FROM "${this.schema}".sessions ss
               LEFT JOIN "${this.schema}".session_owners so ON so.session_id = ss.session_id
              WHERE ss.session_id = $1`,
            [sessionId]);
        const r = rows[0];
        return {
            ownerUserId: r?.owner_user_id === null || r?.owner_user_id === undefined
                ? null : Number(r.owner_user_id),
            isSystem: r?.is_system === true,
        };
    }

    // ── the runtime pair ─────────────────────────────────────────────

    /** The admission call. One round trip, made once per turn. */
    async checkTurn(sessionId: string, model?: string | null): Promise<TurnAdmission> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_check_turn")}($1, $2)`,
            [sessionId, model ?? null]);
        return toTurnAdmission(rows[0] ?? {});
    }

    /**
     * The admission check of a turn that is not run: the same `cms_provider_check_turn` call, always rolled back, so
     * the session row and the pause record are left as they were (the call may stamp the model or the pause on the
     * row). A keep-warm ping reads the verdict this way. Runs as `boundedTransaction` does: a refusal (the call
     * rejects) when the row is locked longer than 1 s or the call takes longer than 5 s, as a ping that cannot be
     * admitted quickly is not sent.
     */
    previewTurn(sessionId: string, model?: string | null): Promise<TurnAdmission> {
        return this.boundedTransaction(false, async (query) => {
            const { rows } = await query(`SELECT * FROM ${this.fn("cms_provider_check_turn")}($1, $2)`, [sessionId, model ?? null]);
            return toTurnAdmission(rows[0] ?? {});
        });
    }

    /**
     * One transaction on a checked-out connection, with deadlines on both sides: the database gives up on a row lock
     * after 1 s and on a statement after 5 s, and the client stops waiting for any one query after 6 s. `commit` keeps
     * the work (a ledger write); otherwise it is rolled back (a preview). The setup goes out as one query. A connection
     * that failed or dropped is released with the error, so the pool discards it and the database rolls the
     * transaction back: no ROLLBACK is awaited on it. The error listener is on the connection for as long as it is out,
     * so a connection that drops cannot raise an unhandled event. The wait for a connection from the pool is not
     * bounded here: the pool has its own connection timeout.
     */
    private async boundedTransaction<T>(commit: boolean, work: (query: (text: string, values?: unknown[]) => Promise<QueryResult>) => Promise<T>, lockLimit = true): Promise<T> {
        const client = await this.pool.connect();
        let dropped: Error | undefined;
        const onError = (error: Error) => { dropped ??= error; };
        client.on("error", onError);
        // pg supports query_timeout per query; older @types/pg only exposes it on ClientConfig.
        const query = (text: string, values?: unknown[]) => client.query({ text, values, query_timeout: BOUNDED_QUERY_TIMEOUT_MS } as any) as Promise<QueryResult>;
        let failure: Error | undefined;
        let result: T | undefined;
        try {
            await query(lockLimit ? "BEGIN; SET LOCAL lock_timeout = '1s'; SET LOCAL statement_timeout = '5s'" : "BEGIN; SET LOCAL statement_timeout = '5s'");
            result = await work(query);
            await query(commit ? "COMMIT" : "ROLLBACK");
        } catch (error) {
            failure = error instanceof Error ? error : new Error(String(error));
        }
        failure ??= dropped;
        client.removeListener("error", onError);
        client.release(failure);
        if (failure) rethrow(failure);
        return result as T;
    }

    /** Non-chat admission: pin or linearize one shared provider without changing the session's chat projection. */
    async checkDecision(sessionId: string, model: string, providerInstanceId: string | null): Promise<DecisionProviderAdmission> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_check_decision")}($1, $2, $3::uuid)`,
            [sessionId, model, providerInstanceId]);
        const row = rows[0] ?? {};
        return {
            ...toTurnAdmission(row),
            providerInstanceId: row.provider_instance_id == null ? null : String(row.provider_instance_id),
            providerTypeId: row.provider_type_id == null ? null : String(row.provider_type_id),
            providerClass: row.provider_class === "shared" || row.provider_class === "personal"
                ? row.provider_class : null,
            providerOwnerUserId: row.provider_owner_user_id == null ? null : Number(row.provider_owner_user_id),
            providerUpdatedAt: iso(row.provider_updated_at),
            ownerUserId: row.owner_user_id == null ? null : Number(row.owner_user_id),
        };
    }

    /**
     * The next free settlement index for a session, across every lifetime
     * the ledger has seen. The ledger PK (session_id, turn_index) is the
     * exactly-once claim; a fresh orchestration for a RETAINED session id
     * (system restart) must count from here or settle silently drops its
     * spend as "already settled".
     */
    async nextLedgerTurnIndex(sessionId: string): Promise<number> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_next_turn_index")}($1) AS next`, [sessionId]);
        return Number(rows[0]?.next ?? 0);
    }

    /**
     * Advance the session's ledger base past every row the session id has,
     * so a fresh orchestration lifetime (system restart) settles on new
     * keys instead of silently colliding with the old lifetime's.
     */
    async bumpLedgerBase(sessionId: string): Promise<number> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_bump_ledger_base")}($1) AS base`, [sessionId]);
        return Number(rows[0]?.base ?? 0);
    }

    /** Settlement. Returns false when this turn was already settled. */
    async settleTurn(input: SettleTurnInput): Promise<boolean> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_settle_turn")}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS first`,
            [
                input.sessionId, input.turnIndex, input.providerName ?? null,
                input.modelQualified ?? null, input.ownerUserId ?? null,
                input.chargeClass ?? "user", input.agentId ?? null,
                Math.max(0, Math.trunc(input.tokensInput ?? 0)),
                Math.max(0, Math.trunc(input.tokensOutput ?? 0)),
                Math.max(0, Math.trunc(input.tokensCacheRead ?? 0)),
                Math.max(0, Math.trunc(input.tokensCacheWrite ?? 0)),
            ]);
        return rows[0]?.first === true;
    }

    /**
     * Claim the ledger row before the provider call. Returns false when this attempt is already claimed. `bounded` runs
     * the write as `boundedTransaction` does (the keep-warm ledger's; the lock and statement limits end a write that
     * waits on a held row); every other caller keeps the plain pool query.
     */
    async claimInferenceOperation(input: InferenceOperationClaim, bounded = false): Promise<boolean> {
        const rows = await this.write(
            `SELECT ${this.fn("cms_provider_claim_inference_operation")}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::uuid,$14::text) AS first`,
            [
                input.operationId, input.attempt, input.capability, input.purpose,
                input.sessionId ?? null, input.workflowRunId ?? null, input.nodeExecutionId ?? null,
                input.providerName, input.modelQualified, input.ownerUserId ?? null,
                input.chargeClass ?? "user", input.agentId ?? null, input.providerInstanceId ?? null,
                input.providerUpdatedAt ?? null,
            ], bounded);
        return rows[0]?.first === true;
    }

    /**
     * Settle a claimed call's usage, once. Returns false when the attempt was
     * never claimed or is already settled. A count that is missing or not a
     * finite number is stored as unknown (NULL), never as zero. `bounded` is as for the claim, but without the 1 s lock
     * limit: the settlement updates the provider's day, week and month meter rows, which every settlement on that
     * provider updates, so a wait for them is normal and only the statement limit bounds it (that timeout is a
     * transient error, which the keep-warm caller retries once).
     */
    async settleInferenceOperation(input: InferenceOperationUsage, bounded = false): Promise<boolean> {
        const count = (value: number | null | undefined): number | null =>
            typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : null;
        const rows = await this.write(
            `SELECT ${this.fn("cms_provider_settle_inference_operation")}($1,$2,$3,$4,$5,$6,$7::integer) AS first`,
            [
                input.operationId, input.attempt,
                count(input.tokensInput), count(input.tokensOutput),
                count(input.tokensCacheRead), count(input.tokensCacheWrite),
                typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs)
                    ? Math.min(2_147_483_647, Math.max(0, Math.round(input.latencyMs))) : null,
            ], bounded, false);
        return rows[0]?.first === true;
    }

    private write(sql: string, params: any[], bounded: boolean, lockLimit = true): Promise<any[]> {
        return bounded ? this.boundedTransaction(true, async (query) => (await query(sql, params)).rows, lockLimit) : this.call(sql, params);
    }

    // ── reads ────────────────────────────────────────────────────────

    async listProviders(viewer: number | null, isAdmin: boolean): Promise<ProviderRow[]> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_list")}($1, $2)`, [viewer, isAdmin]);
        return rows.map((r) => ({
            name: r.name,
            typeId: r.type_id,
            class: r.class as ProviderClass,
            ownerUserId: r.owner_user_id === null ? null : Number(r.owner_user_id),
            ownerEmail: r.owner_email ?? null,
            ownerDisplayName: r.owner_display_name ?? null,
            baseUrl: r.base_url ?? null,
            allowancePct: Number(r.allowance_pct ?? 100),
            holdUntilUtc: iso(r.hold_until_utc),
            holdIndefinite: r.hold_indefinite === true,
            hasCredential: r.has_credential === true,
            usableByMe: r.usable_by_me === true,
            systemUseEnabled: r.system_use_enabled === true,
            systemEligible: r.system_eligible === true,
            isClusterDefault: r.is_cluster_default === true,
            isMyDefault: r.is_my_default === true,
            isSystemDefault: r.is_system_default === true,
            ruleCount: Number(r.rule_count ?? 0),
            createdAt: iso(r.created_at) ?? "",
        }));
    }

    async providerStatus(
        viewer: number | null, isAdmin: boolean, names?: string[] | null,
    ): Promise<ProviderStatusRow[]> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_status")}($1, $2, $3)`,
            [viewer, isAdmin, names && names.length ? names : null]);
        return rows.map((r) => ({
            name: r.name,
            class: r.class as ProviderClass,
            allowancePct: Number(r.allowance_pct ?? 100),
            holdUntilUtc: iso(r.hold_until_utc),
            holdIndefinite: r.hold_indefinite === true,
            rules: (Array.isArray(r.rules) ? r.rules : []).map((x: any) => ({
                ruleId: String(x.ruleId),
                providerName: r.name,
                period: x.period as BudgetPeriod,
                modelQualified: x.modelQualified ?? null,
                limitTokens: Number(x.limitTokens ?? 0),
                usedTokens: Number(x.usedTokens ?? 0),
                ceilingTokens: x.ceilingTokens === null || x.ceilingTokens === undefined
                    ? null : Number(x.ceilingTokens),
                yourUsedTokens: x.yourUsedTokens === null || x.yourUsedTokens === undefined
                    ? null : Number(x.yourUsedTokens),
                windowStartUtc: String(x.windowStartUtc),
                resetsAtUtc: String(x.resetsAtUtc),
            })),
        }));
    }

    /**
     * Everything the provider table draws, in one call.
     *
     * Rows arrive in the order the table renders them: shared providers
     * first, then your own, each immediately followed by its model rows. The
     * caller does not sort and does not make a second call per provider.
     */
    async usageGrid(viewer: number | null, isAdmin: boolean): Promise<UsageGridRow[]> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_usage_grid")}($1, $2)`, [viewer, isAdmin]);
        const cell = (x: any): UsageGridCell => ({
            ruleId: x?.ruleId ?? null,
            quotaTokens: x?.quotaTokens === null || x?.quotaTokens === undefined
                ? null : Number(x.quotaTokens),
            usedTokens: Number(x?.usedTokens ?? 0),
            yourQuotaTokens: x?.yourQuotaTokens === null || x?.yourQuotaTokens === undefined
                ? null : Number(x.yourQuotaTokens),
            // Null stays null. Nobody signed in is not the same fact as zero
            // spent, and the table says the two differently.
            yourUsedTokens: x?.yourUsedTokens === null || x?.yourUsedTokens === undefined
                ? null : Number(x.yourUsedTokens),
            windowStartUtc: String(x?.windowStartUtc ?? ""),
            inputTokens: Number(x?.inputTokens ?? 0),
            outputTokens: Number(x?.outputTokens ?? 0),
            cacheReadTokens: Number(x?.cacheReadTokens ?? 0),
            cacheWriteTokens: Number(x?.cacheWriteTokens ?? 0),
            yourInputTokens: x?.yourInputTokens === null || x?.yourInputTokens === undefined ? null : Number(x.yourInputTokens),
            yourOutputTokens: x?.yourOutputTokens === null || x?.yourOutputTokens === undefined ? null : Number(x.yourOutputTokens),
            yourCacheReadTokens: x?.yourCacheReadTokens === null || x?.yourCacheReadTokens === undefined ? null : Number(x.yourCacheReadTokens),
            yourCacheWriteTokens: x?.yourCacheWriteTokens === null || x?.yourCacheWriteTokens === undefined ? null : Number(x.yourCacheWriteTokens),
            resetsAtUtc: String(x?.resetsAtUtc ?? ""),
        });
        return rows.map((r) => ({
            providerName: r.provider_name,
            rowKind: r.row_kind as "provider" | "model",
            scope: r.scope,
            class: r.class as ProviderClass,
            allowancePct: Number(r.allowance_pct ?? 100),
            holdUntilUtc: iso(r.hold_until_utc),
            holdIndefinite: r.hold_indefinite === true,
            modelRowCount: Number(r.model_row_count ?? 0),
            ownedByMe: r.owned_by_me !== false,
            manageable: r.manageable === true,
            ownerLabel: r.owner_label ?? null,
            periods: {
                day: cell(r.periods?.day),
                week: cell(r.periods?.week),
                month: cell(r.periods?.month),
            },
        }));
    }

    /**
     * The credential the runtime should use, resolved by NAME in the session
     * owner's namespace — the same resolution the gate made, so accounting
     * and the actual API call can never name different credentials.
     */
    /**
     * Every provider with its credential, for the worker's own runtime
     * catalog. Not a viewer-scoped read and never shown to anyone: a worker
     * runs turns for everybody, and what a person may spend from is settled
     * by the admission gate long before a credential is reached for.
     */
    async allCredentials(): Promise<ProviderCredential[]> {
        const rows = await this.call(
                `SELECT to_jsonb(pi)->>'provider_instance_id' AS provider_instance_id,
                        to_jsonb(pi)->>'updated_at' AS updated_at,
                        name, type_id, class, owner_user_id, base_url, secret_ref, system_use_enabled
                   FROM "${this.schema}".provider_instances pi ORDER BY created_at, name`);
        return rows.map((r) => ({
            name: r.name,
            instanceId: r.provider_instance_id == null ? undefined : String(r.provider_instance_id),
            updatedAt: iso(r.updated_at) ?? undefined,
            typeId: r.type_id,
            class: r.class as ProviderClass,
            ownerUserId: r.owner_user_id === null ? null : Number(r.owner_user_id),
            baseUrl: r.base_url ?? null,
            secretRef: (r.secret_ref ?? {}) as Record<string, unknown>,
            systemUseEnabled: r.system_use_enabled === true,
        }));
    }

    /** Internal worker read of one current shared provider incarnation and credential version. */
    async getCredentialByInstanceId(instanceId: string): Promise<ProviderCredential | null> {
        const rows = await this.call(
            `SELECT provider_instance_id::text, name, type_id, class, owner_user_id, base_url,
                    secret_ref, system_use_enabled, to_jsonb(provider_instances)->>'updated_at' AS updated_at
               FROM "${this.schema}".provider_instances
              WHERE provider_instance_id = $1::uuid`, [instanceId]);
        const r = rows[0];
        if (!r) return null;
        return {
            name: r.name,
            instanceId: String(r.provider_instance_id),
            updatedAt: iso(r.updated_at) ?? undefined,
            typeId: r.type_id,
            class: r.class as ProviderClass,
            ownerUserId: r.owner_user_id === null ? null : Number(r.owner_user_id),
            baseUrl: r.base_url ?? null,
            secretRef: (r.secret_ref ?? {}) as Record<string, unknown>,
            systemUseEnabled: r.system_use_enabled === true,
        };
    }

    async getCredential(name: string, viewer: number | null): Promise<ProviderCredential | null> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_in_namespace")}($1, $2)`, [name, viewer]);
        const r = rows[0];
        if (!r) return null;
        return {
            name: r.name,
            instanceId: r.provider_instance_id == null ? undefined : String(r.provider_instance_id),
            updatedAt: iso(r.updated_at) ?? undefined,
            typeId: r.type_id,
            class: r.class as ProviderClass,
            ownerUserId: r.owner_user_id === null ? null : Number(r.owner_user_id),
            baseUrl: r.base_url ?? null,
            secretRef: (r.secret_ref ?? {}) as Record<string, unknown>,
        };
    }

    async getSystemCredential(name: string): Promise<ProviderCredential | null> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_for_system")}($1)`, [name]);
        const r = rows[0];
        if (!r) return null;
        return {
            name: r.name,
            instanceId: r.provider_instance_id == null ? undefined : String(r.provider_instance_id),
            updatedAt: iso(r.updated_at) ?? undefined,
            typeId: r.type_id,
            class: r.class as ProviderClass,
            ownerUserId: r.owner_user_id === null ? null : Number(r.owner_user_id),
            baseUrl: r.base_url ?? null,
            secretRef: (r.secret_ref ?? {}) as Record<string, unknown>,
            systemUseEnabled: true,
        };
    }

    async getDefaults(actor: number | null): Promise<ProviderDefaults> {
        // Decision is additive and optional. Keep the established default read independent so a catalog/default query
        // failure cannot disable ordinary chat model selection during a mixed-version or partial rollout.
        const [rows, clusterDecision] = await Promise.all([
            this.call(`SELECT * FROM ${this.fn("cms_provider_get_defaults")}($1)`, [actor]),
            this.getClusterDecisionDefault().catch(() => ({ provider: null, model: null, reasoning: null, context: null })),
        ]);
        const r = rows[0] ?? {};
        return {
            cluster: {
                provider: r.cluster_provider ?? null, model: r.cluster_model ?? null,
                reasoning: r.cluster_reasoning ?? null, context: r.cluster_context ?? null,
            },
            clusterDecision,
            mine: {
                provider: r.my_provider ?? null, model: r.my_model ?? null,
                reasoning: r.my_reasoning ?? null, context: r.my_context ?? null,
            },
            system: {
                provider: r.system_provider ?? null, model: r.system_model ?? null,
                reasoning: r.system_reasoning ?? null, context: r.system_context ?? null,
            },
            systemUpdatedBy: r.system_updated_by === null || r.system_updated_by === undefined
                ? null : Number(r.system_updated_by),
            systemUpdatedAt: iso(r.system_updated_at),
        };
    }

    async getClusterDecisionDefault(): Promise<DefaultTuple> {
        // JSON field reads work before migration 0098: absent columns simply have no key.
        const rows = await this.call(
            `SELECT to_jsonb(cs) AS cluster_settings FROM "${this.schema}".provider_cluster_settings cs WHERE cs.singleton`);
        const raw = rows[0]?.cluster_settings ?? {};
        return {
            provider: raw.decision_default_provider ?? null,
            model: raw.decision_default_model ?? null,
            reasoning: raw.decision_default_reasoning ?? null,
            context: raw.decision_default_context ?? null,
        };
    }

    async listSystemAgentModels(): Promise<SystemAgentModelOverride[]> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_list_system_agent_models")}()`);
        return rows.map((r) => ({
            agentId: r.agent_id,
            provider: r.provider_name,
            model: r.model_qualified,
            reasoning: r.reasoning_effort ?? null,
            context: r.context_tier ?? null,
            updatedBy: Number(r.updated_by),
            updatedAt: iso(r.updated_at) ?? "",
        }));
    }

    async listPaused(viewer: number | null, isAdmin: boolean, limit = 100, clusterScoped = false): Promise<PausedSessionRow[]> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn(clusterScoped ? "cms_provider_list_paused_cluster" : "cms_provider_list_paused")}($1, $2, $3)`, [viewer, isAdmin, limit]);
        return rows.map((r) => ({
            sessionId: r.session_id,
            title: r.title ?? null,
            model: r.model ?? null,
            ownerUserId: r.owner_user_id === null ? null : Number(r.owner_user_id),
            ownerEmail: r.owner_email ?? null,
            state: r.state,
            pause: r.pause_state ?? null,
            updatedAt: iso(r.updated_at) ?? "",
        }));
    }

    /** Which sessions are waiting on this provider — the wake query. */
    async pausedFor(name: string): Promise<string[]> {
        const rows = await this.call(
            `SELECT session_id FROM ${this.fn("cms_provider_paused_for")}($1)`, [name]);
        return rows.map((r) => r.session_id);
    }

    // ── usage reporting ──────────────────────────────────────────────

    private usageArgs(viewer: number | null, isAdmin: boolean, f: UsageFilters): any[] {
        return [
            viewer, isAdmin, f.days ?? 7, f.ownerUserId ?? null, f.provider ?? null,
            f.model ?? null, f.sessionId ?? null, f.chargeClass ?? null,
        ];
    }

    async usageTotals(viewer: number | null, isAdmin: boolean, f: UsageFilters = {}) {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_usage_totals")}($1,$2,$3,$4,$5,$6,$7,$8)`,
            this.usageArgs(viewer, isAdmin, f));
        const r = rows[0] ?? {};
        return {
            tokensTotal: Number(r.tokens_total ?? 0),
            turnTokens: Number(r.turn_tokens ?? 0),
            turns: Number(r.turns ?? 0),
            sessions: Number(r.sessions ?? 0),
            operations: Number(r.operations ?? 0),
            unknownUsageOperations: Number(r.unknown_usage_operations ?? 0),
        };
    }

    async usageDaily(viewer: number | null, isAdmin: boolean, f: UsageFilters = {}) {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_usage_daily")}($1,$2,$3,$4,$5,$6,$7,$8)`,
            this.usageArgs(viewer, isAdmin, f));
        return rows.map((r) => ({
            dayUtc: iso(r.day_utc)?.slice(0, 10) ?? "",
            tokensTotal: Number(r.tokens_total ?? 0),
            turnTokens: Number(r.turn_tokens ?? 0),
            turns: Number(r.turns ?? 0),
            // The four parts of tokensTotal (0069).
            tokensInput: Number(r.tokens_input ?? 0),
            tokensOutput: Number(r.tokens_output ?? 0),
            tokensCacheRead: Number(r.tokens_cache_read ?? 0),
            tokensCacheWrite: Number(r.tokens_cache_write ?? 0),
            operations: Number(r.operations ?? 0),
            unknownUsageOperations: Number(r.unknown_usage_operations ?? 0),
        }));
    }

    async usageBreakdown(
        viewer: number | null, isAdmin: boolean,
        dimension: "session" | "user" | "provider" | "model" | "agent",
        f: UsageFilters = {}, limit = 40, clusterScoped = false,
    ) {
        const rows = await this.call(
            `SELECT * FROM ${this.fn(clusterScoped ? "cms_provider_usage_breakdown_cluster" : "cms_provider_usage_breakdown")}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [...this.usageArgs(viewer, isAdmin, f), dimension, limit]);
        return rows.map((r) => ({
            key: r.key,
            label: r.label,
            tokensTotal: Number(r.tokens_total ?? 0),
            turnTokens: Number(r.turn_tokens ?? 0),
            turns: Number(r.turns ?? 0),
            operations: Number(r.operations ?? 0),
            unknownUsageOperations: Number(r.unknown_usage_operations ?? 0),
        }));
    }

    /**
     * The cluster summary: today / week / month totals, a per-UTC-day series
     * and the per-MODEL pivot, all from the ledger over one scope and one
     * provider filter. An admin sees the cluster; anyone else their own
     * turns. `providers` empty or absent means every provider.
     */
    async usageSummary(
        viewer: number | null, isAdmin: boolean, days = 14, providers: string[] | null = null,
    ): Promise<Record<string, unknown>> {
        const names = Array.isArray(providers)
            ? providers.map((p) => String(p ?? "").trim()).filter(Boolean)
            : [];
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_usage_summary")}($1,$2,$3,$4) AS summary`,
            [viewer, isAdmin, days, names.length ? names : null]);
        const summary = rows[0]?.summary;
        return summary && typeof summary === "object" ? summary : {};
    }

    /**
     * The agent pivot over the same ledger rows and viewer scope as
     * usageSummary: per-agent aggregates (models, per-day sparkline) plus a
     * flat day×agent series for the stacked chart. '(none)' collects turns
     * from sessions bound to no agent.
     */
    async usageAgents(
        viewer: number | null, isAdmin: boolean, days = 14, providers: string[] | null = null,
        clusterScoped = false,
    ): Promise<Record<string, unknown>> {
        const names = Array.isArray(providers)
            ? providers.map((p) => String(p ?? "").trim()).filter(Boolean)
            : [];
        const rows = await this.call(
            `SELECT ${this.fn(clusterScoped ? "cms_provider_usage_agents_cluster" : "cms_provider_usage_agents")}($1,$2,$3,$4) AS agents`,
            [viewer, isAdmin, days, names.length ? names : null]);
        const agents = rows[0]?.agents;
        return agents && typeof agents === "object" ? agents : {};
    }

    // ── management ───────────────────────────────────────────────────

    async createProvider(input: {
        name: string; typeId: string; class: ProviderClass;
        ownerUserId?: number | null; secretRef?: Record<string, unknown> | null; baseUrl?: string | null;
        /**
         * The type authenticates as the worker, so no credential is required
         * and none is kept. Decided by the caller, which is the layer that
         * holds the type catalog; the store only knows a type by its name.
         */
        workloadIdentity?: boolean;
    }, actor: number | null, isAdmin: boolean): Promise<{ name: string; typeId: string; class: ProviderClass }> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_create")}($1,$2,$3,$4,$5,$6,$7,$8)`,
            [input.name, input.typeId, input.class, input.ownerUserId ?? null,
                JSON.stringify(normalizeCallerSecret(input.secretRef, { workloadIdentity: input.workloadIdentity })),
                input.baseUrl ?? null, actor, isAdmin]);
        const r = rows[0] ?? {};
        return { name: r.name, typeId: r.type_id, class: r.class };
    }

    async updatePersonalCredential(
        name: string,
        secretRef: Record<string, unknown> | null | undefined,
        actor: number | null,
    ): Promise<{ name: string; typeId: string; class: ProviderClass }> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_update_personal_credential")}($1,$2,$3)`,
            [name, JSON.stringify(normalizeCallerSecret(secretRef)), actor]);
        const r = rows[0] ?? {};
        return { name: r.name, typeId: r.type_id, class: r.class };
    }

    /**
     * Rotate a SHARED provider's key. Admin-only, enforced in SQL by the same
     * manage gate every other shared mutation uses.
     *
     * Merges rather than replaces, like the personal path: the caller is a
     * credential form and sends one field, so anything else stored in the blob
     * (apiVersion, and whatever is added later) has to survive.
     */
    async updateSharedCredential(
        name: string,
        secretRef: Record<string, unknown> | null | undefined,
        actor: number | null,
        isAdmin: boolean,
    ): Promise<{ name: string; typeId: string; class: ProviderClass }> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_update_shared_credential")}($1,$2,$3,$4)`,
            [name, JSON.stringify(normalizeCallerSecret(secretRef)), actor, isAdmin]);
        const r = rows[0] ?? {};
        return { name: r.name, typeId: r.type_id, class: r.class };
    }

    /** Returns how many sessions now name a provider that no longer exists. */
    async deleteProvider(name: string, actor: number | null, isAdmin: boolean): Promise<number> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_delete")}($1,$2,$3) AS waiting`, [name, actor, isAdmin]);
        return Number(rows[0]?.waiting ?? 0);
    }

    async clearRoutingDependencies(
        name: string, actor: number | null, isAdmin: boolean,
    ): Promise<{ clusterDefault: number; systemDefault: number; decisionDefault: number; userDefaults: number; systemOverrides: number }> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_clear_routing_dependencies")}($1,$2,$3) AS result`,
            [name, actor, isAdmin]);
        const result = rows[0]?.result ?? {};
        return {
            clusterDefault: Number(result.clusterDefault ?? 0),
            systemDefault: Number(result.systemDefault ?? 0),
            decisionDefault: Number(result.decisionDefault ?? 0),
            userDefaults: Number(result.userDefaults ?? 0),
            systemOverrides: Number(result.systemOverrides ?? 0),
        };
    }

    async claimSystemRestart(input: {
        agentId: string; operationId: string; claimId: string;
        model: string; reasoning?: string | null; context?: string | null;
        disposition: "complete" | "terminate" | "hard_delete";
    }): Promise<"claimed" | "busy" | "complete"> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_claim_system_restart")}($1,$2,$3,$4,$5,$6,$7) AS result`,
            [input.agentId, input.operationId, input.claimId, input.model,
                input.reasoning ?? null, input.context ?? null, input.disposition]);
        return rows[0]?.result;
    }

    async finishSystemRestart(agentId: string, claimId: string, error?: string | null): Promise<boolean> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_finish_system_restart")}($1,$2,$3) AS finished`,
            [agentId, claimId, error ?? null]);
        return rows[0]?.finished === true;
    }

    async getSystemRestart(agentId: string): Promise<SystemRestartRolloutState | null> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_get_system_restart")}($1)`, [agentId]);
        const row = rows[0];
        if (!row) return null;
        return {
            agentId: row.agent_id,
            operationId: row.operation_id,
            targetModel: row.target_model,
            targetReasoning: row.target_reasoning ?? null,
            targetContext: row.target_context ?? null,
            disposition: row.disposition,
            status: row.status,
            claimedAt: iso(row.claimed_at) ?? "",
            completedAt: iso(row.completed_at),
            lastError: row.last_error ?? null,
        };
    }

    async setSystemUse(
        name: string, enabled: boolean, actor: number | null, isAdmin: boolean,
    ): Promise<boolean> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_set_system_use")}($1,$2,$3,$4) AS enabled`,
            [name, enabled, actor, isAdmin]);
        return rows[0]?.enabled === true;
    }

    /**
     * Save a limit. Nothing is seeded and nothing is reset — the meter this
     * limit reads has been counting since the provider's first turn.
     *
     * `seededTokens` is what the new limit ALREADY counts in the current
     * period: a read of that meter, so the editor can warn that sessions will
     * pause on their next turn. The name is the old one, kept because four
     * other surfaces send it over the wire.
     */
    async setLimit(input: {
        name: string; period: BudgetPeriod; modelQualified?: string | null; limitTokens: number;
    }, actor: number | null, isAdmin: boolean): Promise<{ ruleId: string; seededTokens: number }> {
        const ruleId = `pbr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_set_limit")}($1,$2,$3,$4,$5,$6,$7)`,
            [input.name, input.period, input.modelQualified ?? null, input.limitTokens, ruleId, actor, isAdmin]);
        const r = rows[0] ?? {};
        return { ruleId: r.rule_id, seededTokens: Number(r.seeded_tokens ?? 0) };
    }

    async removeLimit(
        name: string, period: BudgetPeriod, modelQualified: string | null,
        actor: number | null, isAdmin: boolean,
    ): Promise<boolean> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_remove_limit")}($1,$2,$3,$4,$5) AS removed`,
            [name, period, modelQualified ?? null, actor, isAdmin]);
        return rows[0]?.removed === true;
    }

    async setAllowance(name: string, pct: number, actor: number | null, isAdmin: boolean): Promise<number> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_set_allowance")}($1,$2::smallint,$3,$4) AS pct`,
            [name, pct, actor, isAdmin]);
        return Number(rows[0]?.pct ?? pct);
    }

    async setHold(
        name: string, opts: { untilUtc?: string | null; indefinite?: boolean },
        actor: number | null, isAdmin: boolean,
    ): Promise<void> {
        await this.call(
            `SELECT ${this.fn("cms_provider_set_hold")}($1,$2,$3,$4,$5)`,
            [name, opts.untilUtc ?? null, opts.indefinite === true, actor, isAdmin]);
    }

    async setClusterDefault(t: DefaultTuple, isAdmin: boolean): Promise<void> {
        await this.call(
            `SELECT ${this.fn("cms_provider_set_cluster_default")}($1,$2,$3,$4,$5)`,
            [t.provider, t.model, t.reasoning ?? null, t.context ?? null, isAdmin]);
    }

    async setClusterDecisionDefault(t: DefaultTuple, isAdmin: boolean): Promise<void> {
        await this.call(
            `SELECT ${this.fn("cms_provider_set_cluster_decision_default")}($1,$2,$3,$4,$5)`,
            [t.provider, t.model, t.reasoning ?? null, t.context ?? null, isAdmin]);
    }

    async setUserDefault(actor: number | null, t: DefaultTuple): Promise<void> {
        await this.call(
            `SELECT ${this.fn("cms_provider_set_user_default")}($1,$2,$3,$4,$5)`,
            [actor, t.provider, t.model, t.reasoning ?? null, t.context ?? null]);
    }

    async setSystemDefault(
        actor: number | null, isAdmin: boolean, t: DefaultTuple,
    ): Promise<void> {
        await this.call(
            `SELECT ${this.fn("cms_provider_set_system_default")}($1,$2,$3,$4,$5,$6)`,
            [t.provider, t.model, t.reasoning ?? null, t.context ?? null, actor, isAdmin]);
    }

    async setSystemAgentModel(
        agentId: string, actor: number | null, isAdmin: boolean, t: DefaultTuple,
    ): Promise<void> {
        await this.call(
            `SELECT ${this.fn("cms_provider_set_system_agent_model")}($1,$2,$3,$4,$5,$6,$7)`,
            [agentId, t.provider, t.model, t.reasoning ?? null, t.context ?? null, actor, isAdmin]);
    }

    async clearSystemAgentModel(
        agentId: string, actor: number | null, isAdmin: boolean,
    ): Promise<boolean> {
        const rows = await this.call(
            `SELECT ${this.fn("cms_provider_clear_system_agent_model")}($1,$2,$3) AS cleared`,
            [agentId, actor, isAdmin]);
        return rows[0]?.cleared === true;
    }

    async adoptLegacySystemGitHubKey(
        name: string, actor: number | null, isAdmin: boolean,
    ): Promise<{ name: string; typeId: string; class: ProviderClass; ownerUserId: number | null }> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_adopt_system_github_key")}($1,$2,$3,$4)`,
            [name, name, actor, isAdmin]);
        const row = rows[0] ?? {};
        return {
            name: row.name,
            typeId: row.type_id,
            class: row.class as ProviderClass,
            ownerUserId: row.owner_user_id === null || row.owner_user_id === undefined
                ? null : Number(row.owner_user_id),
        };
    }

    async getLegacyKeyMigrationStatus(): Promise<LegacyProviderMigrationStatus> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_legacy_key_migration_status")}()`);
        const row = rows[0] ?? {};
        return {
            regularKeys: Number(row.regular_keys ?? 0),
            migratedRegularKeys: Number(row.migrated_regular_keys ?? 0),
            systemKeyPresent: row.system_key_present === true,
            systemKeyAdopted: row.system_key_adopted === true,
        };
    }

    /**
     * The deployment seed. Safe to call on every boot: the claim is atomic
     * and only the first caller on a fresh cluster does anything.
     */
    async bootstrap(
        instances: Array<{ name: string; typeId: string; secretRef?: Record<string, unknown>; baseUrl?: string | null }>,
        defaults: DefaultTuple | null,
    ): Promise<{ claimed: boolean; created: number }> {
        const rows = await this.call(
            `SELECT * FROM ${this.fn("cms_provider_bootstrap")}($1::jsonb, $2::jsonb)`,
            [JSON.stringify(instances ?? []), defaults ? JSON.stringify(defaults) : null]);
        const r = rows[0] ?? {};
        return { claimed: r.claimed === true, created: Number(r.created ?? 0) };
    }
}
