/**
 * Identity sessions — the owner's tab answers identity token approval requests.
 *
 * The broker posts "identity.token_approval_requested" into the identity
 * session. The event never carries a token; the fields below are the only
 * ones the UI keeps, so a stray token field cannot reach UI state.
 */
export const IDENTITY_TOKEN_APPROVAL_EVENT = "identity.token_approval_requested";
export const IDENTITY_TOKEN_APPROVAL_WINDOW_MS = 2 * 60 * 1000;

const APPROVAL_FIELDS = [
    "requestId", "resource", "scope", "action", "agent", "kind", "expiresAt", "askingSessionId",
    // What the prompt shows about the request: the session, its latest prompt, the call and the parent session.
    "askingSessionTitle", "promptExcerpt", "toolName", "httpMethod", "httpPath", "resourceOrganization",
    "parentSessionId", "parentSessionTitle", "rootSessionId", "rootSessionTitle",
];

/** The request fields the prompt shows; copied from the sanitized event. */
export const IDENTITY_TOKEN_CONTEXT_FIELDS = APPROVAL_FIELDS.slice(8);

export const IDENTITY_TOKEN_APPROVAL_TITLE = "Allow as you?";
const PROMPT_EXCERPT_LIMIT = 160;

const SERVICE_LABELS = { ado: "Azure DevOps" };

export function identityTokenServiceLabel(resource) {
    const key = String(resource ?? "").trim();
    return SERVICE_LABELS[key] || key || "a service";
}

/** The approval event with only its known, non-secret fields. */
export function sanitizeIdentityTokenApprovalEvent(event) {
    const data = event?.data && typeof event.data === "object" ? event.data : {};
    const clean = {};
    for (const field of APPROVAL_FIELDS) {
        if (typeof data[field] === "string" || typeof data[field] === "number") clean[field] = data[field];
    }
    return { ...event, data: clean };
}

/** True when the request is still inside its 2-minute answer window. */
export function identityTokenApprovalFresh(event, now = Date.now()) {
    const expiresAt = Number(event?.data?.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt > 0) return expiresAt > now;
    const created = new Date(event?.createdAt ?? NaN).getTime();
    if (!Number.isFinite(created)) return false;
    return now - created < IDENTITY_TOKEN_APPROVAL_WINDOW_MS;
}

export function identityTokenApprovalMessage(data) {
    const service = identityTokenServiceLabel(data.resource);
    const agent = data.agent ? String(data.agent) : "the agent";
    const action = data.action ? String(data.action) : "a tool";
    return `This session needs your sign-in for the next tool call. Allow ${agent} to call ${service} (${action}) as you? `
        + "Your sign-in gives a short-lived token for this session only.";
}

const oneLine = (value, max) => {
    const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const shortSessionId = (id) => String(id).slice(0, 8);
const sessionLabel = (title, id) => (title ? `${title} (${shortSessionId(id)})` : shortSessionId(id));

/**
 * The prompt's detail rows: the asking session, the prompt that started it, the tool call, the parent
 * session for a sub-agent, and the root session when it is neither of those. Each row is plain text; a session row also names the session to link to.
 * `titleOf` looks a title up in the session list when the event has none.
 */
export function identityTokenApprovalDetails(request, titleOf = () => "") {
    const rows = [];
    const askingId = String(request.askingSessionId || request.sessionId || "");
    if (askingId) {
        const title = oneLine(request.askingSessionTitle || titleOf(askingId) || "", 120);
        rows.push({ label: "Session", text: sessionLabel(title, askingId), sessionId: askingId });
    }
    const excerpt = oneLine(request.promptExcerpt, PROMPT_EXCERPT_LIMIT);
    if (excerpt) rows.push({ label: "Prompt that started it", text: excerpt });
    const call = [request.toolName, request.httpMethod, request.httpPath].map((part) => oneLine(part, 200)).filter(Boolean).join(" ");
    if (call) {
        const org = oneLine(request.resourceOrganization, 100);
        rows.push({ label: "Tool call", text: org ? `${call} (${org})` : call });
    }
    const parentId = String(request.parentSessionId || "");
    if (parentId && parentId !== askingId) {
        const title = oneLine(request.parentSessionTitle || titleOf(parentId) || "", 120);
        rows.push({ label: "Parent session", text: sessionLabel(title, parentId), sessionId: parentId });
    }
    const rootId = String(request.rootSessionId || "");
    if (rootId && rootId !== askingId && rootId !== parentId) {
        const title = oneLine(request.rootSessionTitle || titleOf(rootId) || "", 120);
        rows.push({ label: "Root session", text: sessionLabel(title, rootId), sessionId: rootId });
    }
    return rows;
}

/**
 * One item of the owner's approval queue as a prompt request, or null when it cannot be answered (no request
 * ID, session or scope). Only the known display fields are kept, as plain strings.
 */
export function identityTokenQueueRequest(item) {
    if (!item || typeof item !== "object") return null;
    const requestId = typeof item.requestId === "string" ? item.requestId.trim() : "";
    const sessionId = typeof item.sessionId === "string" ? item.sessionId.trim() : "";
    const scope = typeof item.scope === "string" ? item.scope.trim() : "";
    if (!requestId || !sessionId || !scope) return null;
    const request = { sessionId, requestId, scope, askingSessionId: sessionId, kind: item.kind === "renewal" ? "renewal" : "approval" };
    for (const field of ["resource", "action", "agent"]) {
        if (typeof item[field] === "string" && item[field]) request[field] = item[field];
    }
    const expiresAt = Number(item.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt > 0) request.expiresAt = expiresAt;
    for (const field of IDENTITY_TOKEN_CONTEXT_FIELDS) {
        if (typeof item[field] === "string" && item[field]) request[field] = item[field].slice(0, 500);
    }
    return request;
}

/**
 * A sign-in failure as fixed status text. Provider codes and messages are never rendered; they can
 * carry claims, hints or token fragments.
 */
export function identityTokenSignInFailure(_error) {
    return "Sign-in failed. The tool call was denied.";
}

const IDENTITY_TOKEN_STATUS_CODE = /^(IDENTITY_[A-Z_]{1,64}|NOT_FOUND|INTERNAL_ERROR)$/;

/** A portal refusal as fixed status text: an allowlisted code only, never the error message. */
export function identityTokenRefusalText(prefix, error) {
    const code = typeof error?.code === "string" && IDENTITY_TOKEN_STATUS_CODE.test(error.code) ? error.code : "INTERNAL_ERROR";
    return `${prefix}: ${code}`;
}
