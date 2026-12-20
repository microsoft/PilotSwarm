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

/**
 * A create through `api.call`: `params` with an explicit `identity` (or the deprecated `identityId`, sent as identity)
 * goes once to the named operation; without one, to the ordinary operation. When both are present both are sent, and
 * the receiver refuses the mix (IDENTITY_SELECTOR_CONFLICT, passed through).
 */
export function sendCreate(api, operation, params) {
    const has = (key) => Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined;
    if (!has("identity") && !has("identityId")) return api.call(operation, params);
    const { identityId, ...rest } = params;
    const named = has("identity") ? { ...rest, ...(has("identityId") ? { identityId } : {}) } : { ...rest, identity: identityId };
    return callNamedCreate(() => api.call(NAMED_CREATE_OPERATIONS[operation], named), named.identity);
}
