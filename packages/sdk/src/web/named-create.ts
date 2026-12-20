import { callNamedCreate as callNamedCreateWith } from "pilotswarm-sdk/api";
import { readCreateSelector, type CreateSelection } from "../identity-selector.js";
import { identityBindError, IDENTITY_BIND_CHECK_UNAVAILABLE } from "../identity-registry.js";

/**
 * START-ID senders for the web client and the web management client. The outcome rules are the one set shared by every
 * Web API sender (pilotswarm-sdk/api named-create.js); this adds the local selector read and the SDK's typed refusal.
 */

/** The caller's selector, read on its own options before any request: retired, mixed or malformed sends nothing. */
export function readSenderSelection(options: unknown): CreateSelection {
    return readCreateSelector(options ?? {}, { accepted: ["identity", "identityId"] });
}

/**
 * Calls a named create operation once and releases its view only when the bound identity it echoes is exactly the
 * requested name. Authentication challenges and documented identity refusals pass through; every other outcome, and an
 * absent or other echo, is 503 IDENTITY_BIND_CHECK_UNAVAILABLE with nothing else sent.
 */
export function callNamedCreate(call: () => Promise<any>, requested: string): Promise<any> {
    return callNamedCreateWith(call, requested, () => identityBindError(IDENTITY_BIND_CHECK_UNAVAILABLE));
}
