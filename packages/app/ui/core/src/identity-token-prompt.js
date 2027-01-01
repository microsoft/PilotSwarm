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
    "requestId", "resource", "scope", "action", "agent", "kind", "expiresAt", "askingSessionId", "rootSessionId",
    // The tool call the prompt shows, provider-generic. Never a title or prompt text: the title is read live.
    "toolName", "provider", "target", "maskedCall",
    // Scheme, host and path of the call. Never a query string or body.
    "baseUrl",
    // The credential provider that serves the resource; the browser passes it through to sign-in.
    "credentialProvider",
    "targetBinding",
];

/** The request fields the prompt shows about the tool call; copied from the sanitized event. */
export const IDENTITY_TOKEN_CONTEXT_FIELDS = APPROVAL_FIELDS.slice(9);

export const IDENTITY_TOKEN_APPROVAL_TITLE = "Allow with your sign-in?";
const SESSION_TITLE_LIMIT = 80;

/** The service the prompt names: the resource's display name (the event's provider), else its key. */
export function identityTokenServiceLabel(resource, displayName) {
    const label = identityTokenDisplayText(displayName, 80);
    if (label) return label;
    const key = String(resource ?? "").trim();
    return key || "a service";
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

/** True when the request is still inside its answer window (the request's own expiresAt). */
export function identityTokenApprovalFresh(event, now = Date.now()) {
    const expiresAt = Number(event?.data?.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt > 0) return expiresAt > now;
    const created = new Date(event?.createdAt ?? NaN).getTime();
    if (!Number.isFinite(created)) return false;
    return now - created < IDENTITY_TOKEN_APPROVAL_WINDOW_MS;
}

export function identityTokenApprovalMessage(data) {
    const service = identityTokenServiceLabel(data.resource, data.provider);
    const agent = data.agent ? String(data.agent) : "the agent";
    const action = data.action ? String(data.action) : "a tool";
    return `This session needs your sign-in for the next tool call. Allow ${agent} to call ${service} (${action}) with your sign-in? `
        + "Your sign-in gives a short-lived token for this session only.";
}

// Direction overrides, isolates and marks, zero-width characters, and C0/C1 controls.
const UNSAFE_DISPLAY_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** Plain display text: unsafe characters become spaces, whitespace collapses, and long text is clipped. */
export function identityTokenDisplayText(value, max) {
    const text = typeof value === "string" ? value.replace(UNSAFE_DISPLAY_CHARS, " ").replace(/\s+/g, " ").trim() : "";
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const BASE_URL_LIMIT = 512;
const BASE_URL_SHAPE = /^https?:\/\/[^/?#@\s]+(?:\/[A-Za-z0-9\-._~%/]*)?…?$/;

/** A request URL as display text: only a base URL (no query, fragment or userinfo) is shown; anything else is "". */
export function identityTokenBaseUrlText(value) {
    return typeof value === "string" && value.length <= BASE_URL_LIMIT && BASE_URL_SHAPE.test(value) ? value : "";
}

/**
 * The prompt's detail rows: the calling session's ID (it may be a sub-agent or a timer session), that session's
 * title, the tool call (tool, provider, the provider's validated target and the masked call: method and route
 * template) and, when the request has one, the request URL (scheme, host and path only). `title` is read
 * live from the session store when the prompt renders; requests and events never carry it. Each row is plain text.
 */
export function identityTokenApprovalDetails(request, title = "") {
    const sessionId = identityTokenDisplayText(String(request?.askingSessionId || request?.sessionId || ""), 120);
    const call = [
        identityTokenDisplayText(request?.toolName, 64),
        identityTokenDisplayText(request?.provider, 40),
        identityTokenDisplayText(request?.target, 80),
        identityTokenDisplayText(request?.maskedCall, 400),
    ].filter(Boolean).join(" · ");
    const baseUrl = identityTokenBaseUrlText(request?.baseUrl);
    return [
        { label: "Session ID", text: sessionId || "unknown", ...(sessionId ? { sessionId } : {}) },
        { label: "Session title", text: identityTokenDisplayText(title, SESSION_TITLE_LIMIT) || "(untitled)" },
        { label: "Tool call", text: call || "unknown" },
        ...(baseUrl ? [{ label: "Request URL", text: baseUrl }] : []),
    ];
}

/**
 * One item of the owner's approval queue as a prompt request, or null when it cannot be answered (no request
 * ID, session or scope, or the server lists it as expired). Only the known display fields are kept, as plain strings.
 */
export function identityTokenQueueRequest(item) {
    if (!item || typeof item !== "object" || item.expired === true) return null;
    const requestId = typeof item.requestId === "string" ? item.requestId.trim() : "";
    const sessionId = typeof item.sessionId === "string" ? item.sessionId.trim() : "";
    const scope = typeof item.scope === "string" ? item.scope.trim() : "";
    if (!requestId || !sessionId || !scope) return null;
    const request = { sessionId, requestId, scope, askingSessionId: sessionId, kind: item.kind === "renewal" ? "renewal" : "approval" };
    for (const field of ["resource", "action", "agent", "rootSessionId"]) {
        if (typeof item[field] === "string" && item[field]) request[field] = item[field];
    }
    const expiresAt = Number(item.expiresAt);
    if (Number.isFinite(expiresAt) && expiresAt > 0) request.expiresAt = expiresAt;
    for (const field of IDENTITY_TOKEN_CONTEXT_FIELDS) {
        if (typeof item[field] === "string" && item[field]) request[field] = item[field].slice(0, 512);
    }
    if (typeof item.targetBinding === "string") request.targetBinding = item.targetBinding;
    if (item.credentialRequest && typeof item.credentialRequest === "object"
        && !Array.isArray(item.credentialRequest)) {
        request.credentialRequest = item.credentialRequest;
    }
    if (item.credentialBrowser && typeof item.credentialBrowser === "object"
        && typeof item.credentialBrowser.displayName === "string") {
        request.credentialBrowser = {
            displayName: item.credentialBrowser.displayName,
            ...(typeof item.credentialBrowser.revokeUrl === "string"
                ? { revokeUrl: item.credentialBrowser.revokeUrl } : {}),
        };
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
