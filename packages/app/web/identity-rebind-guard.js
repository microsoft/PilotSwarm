import { getOperation } from "pilotswarm-sdk/api";
import { identityBindError, IDENTITY_BINDING_IMMUTABLE, IDENTITY_SELECTOR_INVALID, IDENTITY_OWNER_OVERRIDE } from "pilotswarm-sdk";

/**
 * Once created, a session's logical identity and owner never change. An update of an existing session that carries an
 * identity selector or an owner key is refused as a whole, by raw presence: a value equal to the current binding, null,
 * "" and undefined are refused too (nothing is stripped and nothing is applied).
 */
export const IDENTITY_SELECTOR_KEYS = Object.freeze(["identity", "identityId", "identityMode", "identityLabel", "logicalIdentity", "runAs"]);
export const SESSION_OWNER_KEYS = Object.freeze(["owner", "ownerKind", "provider", "subject"]);
export const IDENTITY_REBIND_KEYS = Object.freeze([...IDENTITY_SELECTOR_KEYS, ...SESSION_OWNER_KEYS]);
/** The nested request objects of an update op that are checked as well (the router keeps their selector keys). */
export const IDENTITY_REBIND_CONTAINERS = Object.freeze(["options", "patch", "input"]);
const NESTED_KEYS = IDENTITY_REBIND_CONTAINERS;

/** The protocol op when `method` updates an existing session (a non-GET op that names sessionId or sessionIds). */
export function sessionUpdateOperation(method) {
    const op = getOperation(method);
    if (!op || op.method === "GET") return null;
    const params = op.params || {};
    return Object.hasOwn(params, "sessionId") || Object.hasOwn(params, "sessionIds") ? op : null;
}

/**
 * Refuses an update op whose params carry an owner key (400 IDENTITY_SELECTOR_INVALID, the owner variant) or an identity
 * selector (409 IDENTITY_BINDING_IMMUTABLE), at the top level or in options/patch/input. A key the op itself declares
 * is not a selector. With both kinds present the 400 answers: the request is malformed before it conflicts with the
 * binding. Any other method passes.
 */
export function assertNoIdentityRebind(method, params) {
    const op = sessionUpdateOperation(method);
    if (!op || !params || typeof params !== "object") return;
    const declared = op.params || {};
    const nested = NESTED_KEYS
        .filter((key) => Object.hasOwn(params, key) && params[key] && typeof params[key] === "object" && !Array.isArray(params[key]))
        .map((key) => params[key]);
    const present = (keys) => keys.some((key) => (Object.hasOwn(params, key) && !Object.hasOwn(declared, key))
        || nested.some((inner) => Object.hasOwn(inner, key)));
    if (present(SESSION_OWNER_KEYS)) throw identityBindError(IDENTITY_SELECTOR_INVALID, IDENTITY_OWNER_OVERRIDE);
    if (present(IDENTITY_SELECTOR_KEYS)) throw identityBindError(IDENTITY_BINDING_IMMUTABLE);
}
