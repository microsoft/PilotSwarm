import { readCreateSelector, type CreateSelection } from "../identity-selector.js";
import { identityBindError, IDENTITY_BIND_CHECK_UNAVAILABLE } from "../identity-registry.js";

/**
 * START-ID senders (plan rev 3a, "Mixed versions" and the typed outcome rules). An explicit selection travels only on a
 * named create operation, which no pre-change build knows; omission travels only on the ordinary operation, with no
 * selector. Exactly one request is made either way: no fallback, no retry, no second request of any kind.
 */

/** The caller's selector, read on its own options before any request: retired, mixed or malformed sends nothing. */
export function readSenderSelection(options: unknown): CreateSelection {
    return readCreateSelector(options ?? {}, { accepted: ["identity", "identityId"] });
}

/**
 * The typed outcome rules for a named create that did not answer with a bound view. Passed through unchanged: the
 * authentication middleware's challenges and failures (401, 403) and every documented identity refusal (400, 409, 503
 * with an IDENTITY_* code). Everything else (an unknown route or method, 404, 405, the old build's 400, a 5xx, a network
 * error or a timeout) is indeterminate: 503 IDENTITY_BIND_CHECK_UNAVAILABLE.
 */
export function namedCreateOutcome(error: unknown): unknown {
    const status = (error as { status?: unknown } | null)?.status;
    const code = (error as { code?: unknown } | null)?.code;
    if (status === 401 || status === 403) return error;
    if ((status === 400 || status === 409 || status === 503) && typeof code === "string" && code.startsWith("IDENTITY_")) return error;
    return identityBindError(IDENTITY_BIND_CHECK_UNAVAILABLE);
}

/**
 * Calls a named create operation once and releases its view only when the bound identity it echoes is exactly the
 * requested name. An absent or other echo is 503 IDENTITY_BIND_CHECK_UNAVAILABLE: the reference is withheld, and
 * nothing else is sent (no rename, prompt, delete or update).
 */
export async function callNamedCreate(call: () => Promise<any>, requested: string): Promise<any> {
    let view: any;
    try {
        view = await call();
    } catch (error) {
        throw namedCreateOutcome(error);
    }
    if (!view || typeof view !== "object" || view.identityId !== requested) throw identityBindError(IDENTITY_BIND_CHECK_UNAVAILABLE);
    return view;
}
