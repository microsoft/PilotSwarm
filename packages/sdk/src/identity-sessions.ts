/**
 * Identity sessions (S1): a session created under its owner's identity
 * context (sessions.identity_mode = 'user', migration 0106). The identity is
 * bound at creation and never changes; the session cannot be shared, and it
 * can only be reached by its owner (portal) or from its own spawn tree
 * (agent tools). Children inherit the identity.
 *
 * Gate: PILOTSWARM_IDENTITY_SESSIONS ("1" | "true") enables CREATING identity
 * sessions. Isolation of rows that already are identity sessions applies
 * regardless of the gate (fail closed).
 */

export const IDENTITY_SESSION_DENIED = "IDENTITY_SESSION_DENIED";
export const IDENTITY_SESSIONS_DISABLED = "IDENTITY_SESSIONS_DISABLED";
export const IDENTITY_SESSIONS_ENV = "PILOTSWARM_IDENTITY_SESSIONS";

export type SessionIdentityMode = "managed" | "user";

export class IdentitySessionError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(message: string, code: string = IDENTITY_SESSION_DENIED, status = 403) {
        super(message);
        this.name = "IdentitySessionError";
        this.code = code;
        this.status = status;
    }
}

/** True when creating identity sessions is enabled (PILOTSWARM_IDENTITY_SESSIONS = "1" | "true"). */
export function identitySessionsEnabled(env: Record<string, string | undefined> = process.env): boolean {
    const value = String(env?.[IDENTITY_SESSIONS_ENV] ?? "").trim().toLowerCase();
    return value === "1" || value === "true";
}

export interface SessionIdentity {
    mode: SessionIdentityMode;
    provider: string | null;
    subject: string | null;
    rootSessionId: string | null;
}

/** A catalog that can report session identities (optional on SessionCatalog for legacy doubles). */
export interface SessionIdentityCatalog {
    getSessionIdentity?(sessionId: string): Promise<SessionIdentity | null>;
    getSessionIdentities?(sessionIds: string[]): Promise<Map<string, SessionIdentity>>;
}

/** True when the principal is the identity owner of a user-mode session. */
export function principalMatchesIdentity(
    identity: SessionIdentity | null | undefined,
    principal: { provider?: string | null; subject?: string | null } | null | undefined,
): boolean {
    if (!identity || identity.mode !== "user") return false;
    const provider = String(principal?.provider ?? "").trim();
    const subject = String(principal?.subject ?? "").trim();
    if (!provider || !subject) return false;
    return identity.provider === provider && identity.subject === subject;
}

function treeRoot(identity: SessionIdentity, sessionId: string): string {
    return identity.rootSessionId || sessionId;
}

/**
 * Symmetric tree rule: refuse when either side is a user-mode (identity)
 * session and the two are not in the same session tree (same root).
 * A missing target is not refused here (the caller's not-found path applies);
 * a catalog without getSessionIdentity (legacy doubles) refuses nothing.
 */
export async function assertIdentityTreeAccess(
    catalog: SessionIdentityCatalog | null | undefined,
    callerSessionId: string | null | undefined,
    targetSessionId: string,
    opts?: { action?: string },
): Promise<void> {
    if (!catalog || typeof catalog.getSessionIdentity !== "function") return;
    if (!targetSessionId) return;
    if (callerSessionId && callerSessionId === targetSessionId) return;
    const target = await catalog.getSessionIdentity(targetSessionId);
    if (!target) return;
    const caller = callerSessionId ? await catalog.getSessionIdentity(callerSessionId) : null;
    const targetIsIdentity = target.mode === "user";
    const callerIsIdentity = caller?.mode === "user";
    if (!targetIsIdentity && !callerIsIdentity) return;
    if (caller && callerSessionId && treeRoot(caller, callerSessionId) === treeRoot(target, targetSessionId)) return;
    const action = opts?.action || "Access";
    if (targetIsIdentity) {
        throw new IdentitySessionError(
            `${action} refused: session ${targetSessionId} is an identity session; only its owner can reach it.`);
    }
    throw new IdentitySessionError(
        `${action} refused: session ${callerSessionId} is an identity session; it cannot reach sessions outside its own tree.`);
}

/**
 * Filter session rows for a caller session: a managed (or unknown) caller
 * sees no identity rows; a caller inside an identity tree sees only its own tree.
 */
export function filterIdentityVisibleSessions<T extends { sessionId: string; rootSessionId?: string | null; identityMode?: string | null }>(
    rows: T[],
    callerIdentity: SessionIdentity | null | undefined,
): T[] {
    if (callerIdentity?.mode === "user") {
        const root = callerIdentity.rootSessionId;
        return rows.filter((row) => (row.rootSessionId || row.sessionId) === root);
    }
    return rows.filter((row) => row.identityMode !== "user");
}

/**
 * Principal-based (portal) check. Returns a refusal reason, or null when
 * allowed. Sharing an identity session is refused for everyone, its owner
 * included; any other access is refused unless the principal is the owner.
 */
export function identityDenialFor(
    identity: SessionIdentity | null | undefined,
    principal: { provider?: string | null; subject?: string | null } | null | undefined,
    opts?: { isShareOrVisibility?: boolean },
): string | null {
    if (!identity || identity.mode !== "user") return null;
    if (opts?.isShareOrVisibility) return "Identity sessions cannot be shared.";
    if (principalMatchesIdentity(identity, principal)) return null;
    return "Session not found.";
}

const TRIGGER_PREFIXES = ["IDENTITY_SESSION_DENIED:", "IDENTITY_SESSION_IMMUTABLE:"];

/** True for an identity-session trigger RAISE (migration 0106) or an IdentitySessionError. */
export function isIdentitySessionRefusal(error: unknown): boolean {
    if (error instanceof IdentitySessionError) return true;
    const message = String((error as { message?: unknown } | null)?.message ?? "").trim();
    return TRIGGER_PREFIXES.some((prefix) => message.startsWith(prefix));
}

/** Re-throw an identity trigger RAISE as an IdentitySessionError (403); any other error unchanged. */
export function rethrowIdentityError(error: unknown): never {
    if (error instanceof IdentitySessionError) throw error;
    if (isIdentitySessionRefusal(error)) {
        throw new IdentitySessionError(String((error as { message?: unknown }).message ?? "").trim(), IDENTITY_SESSION_DENIED, 403);
    }
    throw error;
}

/** A transport or catalog that cannot enforce identity isolation (WO-SEC-6, IDS-SEC-06a). */
export const IDENTITY_TRANSPORT_INCOMPATIBLE = "IDENTITY_TRANSPORT_INCOMPATIBLE";

/**
 * The only tools an identity session can call (WO-SEC-6, IDS-SEC-04a). Every
 * one acts inside the session's own tree and runs no external effect with the
 * stamp's credentials. Anything not listed is denied: CLI built-ins (shell,
 * files, web), MCP servers, native tasks, artifacts, cross-session messages,
 * shared/curated knowledge, packages, workspaces and every other tool.
 */
export const IDENTITY_SESSION_TOOL_ALLOWLIST: readonly string[] = Object.freeze([
    "wait", "wait_on_worker", "cron", "cron_at", "ask_user", "report_cycle",
    "store_fact", "read_facts", "delete_fact",
    "spawn_agent", "message_agent", "check_agents", "wait_for_agents",
    "complete_agent", "cancel_agent", "delete_agent", "stop_agent_turn", "read_agent_events",
]);

export function isIdentitySessionToolAllowed(toolName: string | null | undefined): boolean {
    return typeof toolName === "string" && IDENTITY_SESSION_TOOL_ALLOWLIST.includes(toolName);
}

/**
 * Tools known to act with the cluster managed identity or another stamp/worker
 * credential (blob artifacts and canvases, shells, files, web, MCP, packages,
 * workspaces, Decision models, fleet/graph/admin reads, cross-session control).
 * Never in the allowlist; tests check that the two lists do not meet. The
 * allowlist stays the rule: a tool in neither list is denied too.
 */
export const IDENTITY_SESSION_CREDENTIAL_TOOLS: readonly string[] = Object.freeze([
    "bash", "read_bash", "write_bash", "stop_bash", "list_bash", "view", "create", "edit", "str_replace_editor",
    "apply_patch", "git_apply_patch", "glob", "rg", "grep", "web_fetch", "web_search", "task", "sql", "session_store_sql",
    "write_artifact", "read_artifact", "list_artifacts", "show_artifact", "export_artifact",
    "draw_canvas", "update_canvas", "read_canvas", "show_canvas", "canvas_kv", "publish_canvas_app", "find_canvas_app",
    "decide", "use_package", "search_capabilities", "load_agent_guidelines", "list_session_capabilities", "load_agent",
    "set_session_workspace", "get_session_workspace", "create_session_clone", "push_branch",
    "send_session_message", "reply_session_message", "message_agent_session", "manage_agent_session",
    "create_agent_session", "list_sessions", "list_all_sessions", "read_session_info", "read_user_stats",
    "bulk_store_facts", "facts_search", "facts_similar", "search_skills", "graph_search_nodes", "graph_upsert_node",
    "spawn_workflow", "enable_workflows", "send_workflow_input", "regenerate_context", "regenerate_agent",
    "create_work_pod", "exec_in_pod", "send_email", "ado_rest", "github_repo_rest",
]);

/**
 * Execution-time guard for an identity session's tool handlers (root, child or
 * Workflow agent in the tree). Every tool is kept so a call never falls through
 * to another dispatcher, but a tool outside the allowlist runs a handler that
 * refuses with IDENTITY_SESSION_DENIED and never reaches the original.
 */
export function guardIdentitySessionToolHandlers<T extends { name: string; handler?: (...args: any[]) => any }>(tools: readonly T[]): T[] {
    return tools.map(tool => {
        if (isIdentitySessionToolAllowed(tool?.name)) return tool;
        return {
            ...tool,
            handler: async () => {
                throw new IdentitySessionError(
                    `Tool ${String(tool?.name)} is not available in an identity session: it could act with stamp credentials.`,
                );
            },
        };
    });
}

/**
 * Fail-closed tree rule for effectful contact paths (manager bridge,
 * activities, spawn-under). Same rule as assertIdentityTreeAccess, but a
 * catalog that cannot report identities, a failed lookup, or an unknown caller
 * refuses instead of allowing.
 */
export async function assertIdentityTreeAccessStrict(
    catalog: SessionIdentityCatalog | null | undefined,
    callerSessionId: string | null | undefined,
    targetSessionId: string,
    opts?: { action?: string },
): Promise<void> {
    const action = opts?.action || "Access";
    if (!catalog || typeof catalog.getSessionIdentity !== "function") {
        throw new IdentitySessionError(
            `${action} refused: the session catalog cannot report session identities.`, IDENTITY_TRANSPORT_INCOMPATIBLE);
    }
    if (!targetSessionId) return;
    if (callerSessionId && callerSessionId === targetSessionId) return;
    let target: SessionIdentity | null;
    let caller: SessionIdentity | null;
    try {
        target = await catalog.getSessionIdentity(targetSessionId);
        caller = callerSessionId ? await catalog.getSessionIdentity(callerSessionId) : null;
    } catch {
        throw new IdentitySessionError(`${action} refused: the session identity lookup failed.`);
    }
    if (!target) return;
    const targetIsIdentity = target.mode === "user";
    const callerIsIdentity = caller?.mode === "user";
    if (!targetIsIdentity && !callerIsIdentity) return;
    if (caller && callerSessionId && treeRoot(caller, callerSessionId) === treeRoot(target, targetSessionId)) return;
    if (targetIsIdentity) {
        throw new IdentitySessionError(
            `${action} refused: session ${targetSessionId} is an identity session; only its owner can reach it.`);
    }
    throw new IdentitySessionError(
        `${action} refused: session ${callerSessionId} is an identity session; it cannot reach sessions outside its own tree.`);
}

/**
 * Trusted authorization context for the direct SDK contact paths
 * (PilotSwarmManagementClient). Sender attribution is not authorization: a
 * caller that wants to reach an identity session must pass this explicitly,
 * after it has authenticated the owner (`owner`) or established that it acts
 * from a session of the same tree (`sessionId`).
 */
export interface IdentityAccess {
    owner?: { provider?: string | null; subject?: string | null } | null;
    sessionId?: string | null;
}

/**
 * Refuse a direct SDK contact with an identity session unless `access` names
 * its owner or a session of its own tree. A catalog that cannot report
 * identities, or a failed lookup, refuses.
 */
export async function assertIdentityContactAllowed(
    catalog: SessionIdentityCatalog | null | undefined,
    targetSessionId: string,
    access: IdentityAccess | null | undefined,
    opts?: { action?: string },
): Promise<void> {
    const action = opts?.action || "Access";
    if (!catalog || typeof catalog.getSessionIdentity !== "function") {
        throw new IdentitySessionError(
            `${action} refused: the session catalog cannot report session identities.`, IDENTITY_TRANSPORT_INCOMPATIBLE);
    }
    let target: SessionIdentity | null;
    try {
        target = await catalog.getSessionIdentity(targetSessionId);
    } catch {
        throw new IdentitySessionError(`${action} refused: the session identity lookup failed.`);
    }
    if (!target || target.mode !== "user") return;
    if (access?.owner && principalMatchesIdentity(target, access.owner)) return;
    const viaSession = typeof access?.sessionId === "string" ? access.sessionId : "";
    if (viaSession) {
        if (viaSession === targetSessionId) return;
        let via: SessionIdentity | null = null;
        try {
            via = await catalog.getSessionIdentity(viaSession);
        } catch {
            via = null;
        }
        if (via?.mode === "user" && treeRoot(via, viaSession) === treeRoot(target, targetSessionId)) return;
    }
    throw new IdentitySessionError(
        `${action} refused: session ${targetSessionId} is an identity session; only its owner can reach it.`);
}

/** Transaction-local request the 0106 triggers read (fields joined by chr(31)). */
export const IDENTITY_REQUEST_GUC = "pilotswarm.identity_request";

export function identityRequestValue(provider: string, subject: string, sessionId: string): string {
    return ["user", provider, subject, sessionId].join("\x1f");
}
