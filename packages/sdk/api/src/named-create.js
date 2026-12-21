import { ApiError } from "./protocol.js";

/**
 * START-ID senders (plan rev 3a, "Mixed versions" and the typed outcome rules), shared by every Web API sender: the
 * portal's HttpApiTransport, the web client and the web management client (so MCP Web mode and the CLI too). An
 * explicit identity travels only on a named create operation, which no pre-change build knows; omission travels only on
 * the ordinary operation, with no selector. One request either way: no fallback, no retry, no second request.
 */

/** Each ordinary create operation and the named operation that carries an explicit identity. */
export const NAMED_CREATE_OPERATIONS = Object.freeze({
    createSession: "createSessionWithIdentity",
    createSessionForAgent: "createSessionForAgentWithIdentity",
    createSessionForWorkflow: "createSessionForWorkflowWithIdentity",
});

/** The fixed 503 IDENTITY_BIND_CHECK_UNAVAILABLE refusal. */
export function bindCheckUnavailable() {
    return new ApiError("Identity selection is temporarily unavailable.", { code: "IDENTITY_BIND_CHECK_UNAVAILABLE", status: 503 });
}

/**
 * The typed outcome rules for a named create that did not answer with a bound view. Passed through unchanged: the
 * authentication middleware's challenges and failures (401, 403) and every documented identity refusal (400, 409, 503
 * with an IDENTITY_* code). Everything else (an unknown route or method, 404, 405, the old build's 400, a 5xx, a network
 * error or a timeout) is indeterminate: `unavailable()`.
 */
export function namedCreateOutcome(error, unavailable = bindCheckUnavailable) {
    const status = error?.status;
    const code = error?.code;
    if (status === 401 || status === 403) return error;
    if ((status === 400 || status === 409 || status === 503) && typeof code === "string" && code.startsWith("IDENTITY_")) return error;
    return unavailable();
}

/**
 * Calls a named create once and releases its view only when the identity it echoes is exactly the requested name. An
 * absent or other echo is `unavailable()`: the view is withheld and nothing else is sent (no rename, prompt, delete or
 * update).
 */
export async function callNamedCreate(call, requested, unavailable = bindCheckUnavailable) {
    let view;
    try {
        view = await call();
    } catch (error) {
        throw namedCreateOutcome(error, unavailable);
    }
    if (!view || typeof view !== "object" || view.identityId !== requested) throw unavailable();
    return view;
}

const has = (raw, key) => Object.prototype.hasOwnProperty.call(raw, key);
const SELECTOR_KEYS = Object.freeze(["identity", "identityId"]);
const RETIRED_KEYS = Object.freeze(["identityMode", "identity_mode"]);
const OVERRIDE_KEYS = Object.freeze([
    "owner", "principal", "provider", "user", "subject", "token", "approval", "origin",
    "identityOwner", "credential", "runAs", "identityLabel", "identityBindContext", "bindContext",
]);
const IDENTITY_LIKE = /^identity|logical[_-]?identity/i;
const NAME = /^[a-z0-9-]{1,40}$/;

function selectorRefusal(code, message, fix) {
    return new ApiError(message, { code, status: 400, fix });
}

/**
 * SEC-2: a sender's selector, read on the caller's raw options before an operation is chosen or anything is serialized,
 * in the same order as the server (identity-selector.ts): a retired key, an owner or credential override, more than one
 * selector (even equal, even undefined), a selector that is not one registry name (undefined and null included), and any
 * other identity-like spelling are refused here, with no request. Returns { identity } for one name, or {} only for true
 * omission (no selector key at all). The deprecated identityId is the one other accepted spelling.
 */
export function readSenderSelector(options) {
    const raw = options && typeof options === "object" && !Array.isArray(options) ? options : {};
    if (RETIRED_KEYS.some((key) => has(raw, key))) {
        throw selectorRefusal("IDENTITY_SELECTOR_INVALID", "identityMode is not supported.", "Send identity instead.");
    }
    if (OVERRIDE_KEYS.some((key) => has(raw, key))) {
        throw selectorRefusal("IDENTITY_SELECTOR_INVALID", "The caller cannot set the session owner or credentials.", "Send only the logical identity and ordinary create options.");
    }
    const present = SELECTOR_KEYS.filter((key) => has(raw, key));
    if (present.length > 1) throw selectorRefusal("IDENTITY_SELECTOR_CONFLICT", "Multiple identity selectors were supplied.", "Send identity alone.");
    const malformed = () => selectorRefusal("IDENTITY_SELECTOR_INVALID", "Invalid identity selector.", "Supply a nonempty logical name in identity.");
    if (Object.keys(raw).some((key) => IDENTITY_LIKE.test(key) && !SELECTOR_KEYS.includes(key) && !RETIRED_KEYS.includes(key) && !OVERRIDE_KEYS.includes(key))) {
        throw malformed();
    }
    if (present.length === 0) return {};
    const value = raw[present[0]];
    if (typeof value !== "string" || !NAME.test(value)) throw malformed();
    return { identity: value };
}

/**
 * A create through `api.call`. The raw options are read first (readSenderSelector): an invalid selector sends nothing.
 * One name goes once to the named operation, as `identity` only; true omission goes once to the ordinary operation with
 * no selector key at all.
 */
export function sendCreate(api, operation, params) {
    let selection;
    try {
        selection = readSenderSelector(params);
    } catch (error) {
        return Promise.reject(error);
    }
    const body = { ...params };
    for (const key of SELECTOR_KEYS) delete body[key];
    if (selection.identity === undefined) return api.call(operation, body);
    return callNamedCreate(() => api.call(NAMED_CREATE_OPERATIONS[operation], { ...body, identity: selection.identity }), selection.identity);
}
