/**
 * Identity sessions — the owner's tab answers identity token approval requests.
 *
 * The broker posts "identity.token_approval_requested" into the identity
 * session. The event never carries a token; the fields below are the only
 * ones the UI keeps, so a stray token field cannot reach UI state.
 */
export const IDENTITY_TOKEN_APPROVAL_EVENT = "identity.token_approval_requested";
export const IDENTITY_TOKEN_APPROVAL_WINDOW_MS = 2 * 60 * 1000;

const APPROVAL_FIELDS = ["requestId", "resource", "scope", "action", "agent", "kind", "expiresAt", "askingSessionId"];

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
    return `Allow ${agent} to call ${service} (${action}) as you? Your sign-in gives a short-lived token for this session only.`;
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
