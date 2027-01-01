/**
 * START-ID (item 6): the create operations' identity input, read raw before the router's allowlist strips anything.
 *
 * The ordinary create operations carry true omission only (identity on them is refused; the deprecated identityId stays
 * where it was accepted); each named create operation (…WithIdentity) requires one identity name. Both refuse a
 * repeated selector in the raw JSON text, the retired identityMode and every owner or credential override, before any
 * write (readOrdinaryCreateSelector / readNamedCreateSelector).
 */
import { rawJsonKeysAt, readNamedCreateSelector, readOrdinaryCreateSelector } from "pilotswarm-sdk";

/** Each named create operation and the ordinary operation it mirrors. */
export const NAMED_CREATE_OPERATIONS = Object.freeze(new Map([
    ["createSessionWithIdentity", "createSession"],
    ["createSessionForAgentWithIdentity", "createSessionForAgent"],
    ["createSessionForWorkflowWithIdentity", "createSessionForWorkflow"],
]));
export const ORDINARY_CREATE_OPERATIONS = Object.freeze(new Set(NAMED_CREATE_OPERATIONS.values()));

export function isCreateOperation(name) {
    return NAMED_CREATE_OPERATIONS.has(name) || ORDINARY_CREATE_OPERATIONS.has(name);
}

/**
 * The selection of a create operation's input ({ identityId } or {} for omission), or null for any other operation.
 * Throws the fixed identity refusal. `rawKeys`: the input object's keys in the raw text, repeats included (or null).
 */
export function readCreateInput(name, input, rawKeys = null) {
    if (NAMED_CREATE_OPERATIONS.has(name)) return readNamedCreateSelector(input ?? {}, rawKeys);
    if (ORDINARY_CREATE_OPERATIONS.has(name)) return readOrdinaryCreateSelector(input ?? {}, rawKeys);
    return null;
}

/** For an /api/v1 create route: its JSON body and the body's raw text (kept by captureRawJsonBody). */
export function readRouteCreateInput(name, body, rawBody) {
    return readCreateInput(name, body, typeof rawBody === "string" ? rawJsonKeysAt(rawBody, []) : null);
}

/** For /api/rpc: the call's params and the raw text of the whole body ({ method, params }). */
export function readRpcCreateInput(name, params, rawBody) {
    return readCreateInput(name, params, typeof rawBody === "string" ? rawJsonKeysAt(rawBody, ["params"]) : null);
}

/** express.json's verify hook: keeps the raw text so a repeated key can still be seen after parsing. */
export function captureRawJsonBody(req, _res, buf) {
    req.rawBody = buf.toString("utf8");
}
