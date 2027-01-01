/**
 * START-ID (item 6): the one reading of a create request's identity selector, on the raw input, before any stripping.
 *
 * Every surface that creates a session hands readCreateSelector the input as it arrived (the parsed raw body or tool
 * arguments, plus the raw JSON text's top-level keys when it has them) and gets back one name or true omission. The checks
 * run in a fixed order and decide by raw presence (Object.hasOwn), so an explicit undefined or null counts:
 *
 *   0  a selector, retired or override key repeated in the raw JSON text  → IDENTITY_SELECTOR_CONFLICT
 *   3  a child (children inherit) naming any of the keys below             → IDENTITY_SELECTOR_INVALID "child"
 *   1  a retired key (identityMode, identity_mode), whatever its value      → IDENTITY_SELECTOR_INVALID "retired"
 *   2  an owner or credential override on public input                     → IDENTITY_SELECTOR_INVALID "owner-override"
 *   4  more than one supported selector, even if equal                     → IDENTITY_SELECTOR_CONFLICT
 *   5  a supported selector that is not a registry name                    → IDENTITY_SELECTOR_INVALID "malformed"
 *   6  any other identity-like spelling                                    → IDENTITY_SELECTOR_INVALID "malformed"
 *
 * A child's refusal comes first among 1-6: a child may name no selector at all, so it always hears the child text.
 * Omission returns {}: the writer then binds the configured default (6a). A name is always taken literally: "default"
 * and "user" are ordinary registry names, never aliases.
 */
import {
    IDENTITY_BIND_CHECK_UNAVAILABLE,
    IDENTITY_ID_PATTERN,
    IDENTITY_NOT_BINDABLE,
    IDENTITY_OWNER_MISMATCH,
    IDENTITY_UNAVAILABLE,
    IDENTITY_USER_AUTH_SERVICE_ONLY,
    IDENTITY_USER_AUTHENTICATION_REQUIRED,
    IDENTITY_OWNER_OVERRIDE,
    IDENTITY_SELECTOR_CHILD,
    IDENTITY_SELECTOR_CONFLICT,
    IDENTITY_SELECTOR_INVALID,
    IDENTITY_SELECTOR_MALFORMED,
    IDENTITY_SELECTOR_ORDINARY_OP,
    IDENTITY_SELECTOR_RETIRED,
    identityBindError,
} from "./identity-registry.js";
import { IDENTITY_SESSION_DENIED, IDENTITY_SESSIONS_DISABLED, type IdentitySessionError } from "./identity-base.js";

/** The spellings a surface may accept. `identity` is the contract; the other two are deprecated where already accepted. */
export type CreateSelectorKey = "identity" | "identityId" | "identity_id";
export const CREATE_SELECTOR_KEYS: readonly CreateSelectorKey[] = Object.freeze(["identity", "identityId", "identity_id"]);
/** Retired selectors: refused by presence. */
export const RETIRED_SELECTOR_KEYS: readonly string[] = Object.freeze(["identityMode", "identity_mode"]);
/** Keys that would set the session's owner, principal, credentials or bind context: never public input. */
export const OWNER_OVERRIDE_KEYS: readonly string[] = Object.freeze([
    "owner", "principal", "provider", "user", "subject", "token", "approval", "origin",
    "identityOwner", "credential", "runAs", "identityLabel", "identityBindContext", "bindContext",
]);
const IDENTITY_LIKE = /^identity|logical[_-]?identity/i;

export interface CreateSelectorOptions {
    /** The supported spellings this surface accepts (default: identity only). */
    accepted?: readonly CreateSelectorKey[];
    /** A child session: any selector, retired, override or identity-like key is the child refusal. */
    child?: boolean;
    /** Public input (default true): override keys are refused. A trusted in-process host call passes false. */
    publicInput?: boolean;
    /** Trusted in-process keys that are not selectors (for example identityAccess, identityBindContext). */
    ignoreKeys?: readonly string[];
    /** The raw JSON text's top-level keys, repeats included (rawJsonTopLevelKeys), for check 0. */
    rawKeys?: readonly string[] | null;
}

export interface CreateSelection {
    /** The one name, normalized once to the internal identityId; absent for true omission. */
    identityId?: string;
}

const has = (raw: object, key: string) => Object.hasOwn(raw, key);

/** Whether a top-level key is one this module reads: a selector, retired, override or identity-like key. */
export function isIdentitySelectorKey(key: string, opts?: Pick<CreateSelectorOptions, "ignoreKeys" | "publicInput">): boolean {
    if (opts?.ignoreKeys?.includes(key)) return false;
    if ((CREATE_SELECTOR_KEYS as readonly string[]).includes(key) || RETIRED_SELECTOR_KEYS.includes(key)) return true;
    if (opts?.publicInput !== false && OWNER_OVERRIDE_KEYS.includes(key)) return true;
    return IDENTITY_LIKE.test(key);
}

/** Reads a create request's identity selector; throws the fixed refusal (identityBindError) of the first failing check. */
export function readCreateSelector(raw: unknown, opts: CreateSelectorOptions = {}): CreateSelection {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== "object" || Array.isArray(raw)) throw identityBindError(IDENTITY_SELECTOR_INVALID, IDENTITY_SELECTOR_MALFORMED);
    const input = raw as Record<string, unknown>;
    const accepted = opts.accepted ?? ["identity"];
    const publicInput = opts.publicInput !== false;
    const ignore = new Set(opts.ignoreKeys ?? []);
    const keys = Object.keys(input).filter(key => !ignore.has(key));

    // 0: a key JSON.parse collapsed (last wins) is a conflict, whatever the values.
    if (opts.rawKeys) {
        const seen = new Set<string>();
        for (const key of opts.rawKeys) {
            if (ignore.has(key) || !isIdentitySelectorKey(key, { publicInput: true })) continue;
            if (seen.has(key)) throw identityBindError(IDENTITY_SELECTOR_CONFLICT);
            seen.add(key);
        }
    }
    // 3 (first for a child): children inherit their parent's identity; no selector at all.
    if (opts.child) {
        const childKeys = keys.filter(key => isIdentitySelectorKey(key, { publicInput: true })
            && !(!publicInput && OWNER_OVERRIDE_KEYS.includes(key)));
        if (childKeys.length > 0) throw identityBindError(IDENTITY_SELECTOR_INVALID, IDENTITY_SELECTOR_CHILD);
        return {};
    }
    // 1: retired.
    if (RETIRED_SELECTOR_KEYS.some(key => has(input, key))) throw identityBindError(IDENTITY_SELECTOR_INVALID, IDENTITY_SELECTOR_RETIRED);
    // 2: owner or credential overrides on public input.
    if (publicInput && OWNER_OVERRIDE_KEYS.some(key => has(input, key) && !ignore.has(key))) {
        throw identityBindError(IDENTITY_SELECTOR_INVALID, IDENTITY_OWNER_OVERRIDE);
    }
    // 4: one supported selector at most.
    const present = CREATE_SELECTOR_KEYS.filter(key => has(input, key) && accepted.includes(key));
    if (present.length > 1) throw identityBindError(IDENTITY_SELECTOR_CONFLICT);
    // 5: the registry's grammar, exactly (no trim, no case fold, no coercion).
    let identityId: string | undefined;
    if (present.length === 1) {
        const value = input[present[0]];
        if (typeof value !== "string" || !IDENTITY_ID_PATTERN.test(value)) {
            throw identityBindError(IDENTITY_SELECTOR_INVALID, IDENTITY_SELECTOR_MALFORMED);
        }
        identityId = value;
    }
    // 6: every other identity-like key, and a supported spelling this surface does not accept.
    const other = keys.filter(key => IDENTITY_LIKE.test(key) && !present.includes(key as CreateSelectorKey)
        && !RETIRED_SELECTOR_KEYS.includes(key) && !OWNER_OVERRIDE_KEYS.includes(key));
    if (other.length > 0) throw identityBindError(IDENTITY_SELECTOR_INVALID, IDENTITY_SELECTOR_MALFORMED);
    return identityId === undefined ? {} : { identityId };
}

interface ObjectScan { keys: string[]; values: Map<string, [number, number]>; end: number }

/** Scans the JSON object starting at `from` (whitespace allowed): its keys in order (repeats included), where each
 * last value starts and ends, and where the object ends; null when the text there is not one JSON object. */
function scanObject(text: string, from: number): ObjectScan | null {
    let i = from;
    const n = text.length;
    const ws = () => { while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++; };
    const str = (): string | null => {
        if (text[i] !== "\"") return null;
        const start = i++;
        while (i < n) {
            const c = text[i];
            if (c === "\\") { i += 2; continue; }
            if (c === "\"") { i++; try { return JSON.parse(text.slice(start, i)) as string; } catch { return null; } }
            if (c < " ") return null;
            i++;
        }
        return null;
    };
    const skipValue = (): boolean => {
        ws();
        if (i >= n) return false;
        const c = text[i];
        if (c === "\"") return str() !== null;
        if (c === "{" || c === "[") {
            const stack: string[] = [c === "{" ? "}" : "]"];
            i++;
            while (i < n && stack.length) {
                const d = text[i];
                if (d === "\"") { if (str() === null) return false; continue; }
                if (d === "{") stack.push("}");
                else if (d === "[") stack.push("]");
                else if (d === "}" || d === "]") { if (stack.pop() !== d) return false; }
                i++;
            }
            return stack.length === 0;
        }
        const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i));
        if (!m) return false;
        i += m[0].length;
        return true;
    };
    ws();
    if (text[i] !== "{") return null;
    i++;
    const keys: string[] = [];
    const values = new Map<string, [number, number]>();
    ws();
    if (text[i] === "}") return { keys, values, end: i + 1 };
    for (;;) {
        ws();
        const key = str();
        if (key === null) return null;
        ws();
        if (text[i] !== ":") return null;
        i++;
        ws();
        const valueStart = i;
        if (!skipValue()) return null;
        keys.push(key);
        values.set(key, [valueStart, i]);
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; break; }
        return null;
    }
    return { keys, values, end: i };
}

/**
 * The top-level keys of a JSON object text, in order and with repeats, or null when the text is not one JSON object.
 * JSON.parse keeps only the last copy of a repeated key; this reads the text itself, so a repeat is still seen.
 */
export function rawJsonTopLevelKeys(text: string): string[] | null {
    return rawJsonKeysAt(text, []);
}

/**
 * The keys of the object at `path` inside a JSON object text (for example ["params"] of an /api/rpc body), in order and
 * with repeats; null when the text, or the value at the path, is not a JSON object.
 */
export function rawJsonKeysAt(text: string, path: readonly string[]): string[] | null {
    if (typeof text !== "string") return null;
    let scan = scanObject(text, 0);
    if (!scan) return null;
    if (path.length === 0 && text.slice(scan.end).trim() !== "") return null;
    for (const key of path) {
        const span = scan.values.get(key);
        if (!span) return null;
        scan = scanObject(text.slice(0, span[1]), span[0]);
        if (!scan) return null;
    }
    return scan.keys;
}

/**
 * The ordinary create operations (createSession, createSessionForAgent, createSessionForWorkflow) carry true omission
 * only from new clients: `identity` there is refused by presence, before any write (architect ruling, start-id routes);
 * the deprecated identityId stays where it was accepted. Duplicates, retired and override keys refuse first.
 */
export function readOrdinaryCreateSelector(raw: unknown, rawKeys?: readonly string[] | null): CreateSelection {
    if (raw && typeof raw === "object" && !Array.isArray(raw) && Object.hasOwn(raw, "identity")) {
        const { identity: _identity, ...rest } = raw as Record<string, unknown>;
        readCreateSelector(rest, { accepted: ["identityId"], rawKeys });
        throw identityBindError(IDENTITY_SELECTOR_INVALID, IDENTITY_SELECTOR_ORDINARY_OP);
    }
    return readCreateSelector(raw, { accepted: ["identityId"], rawKeys });
}

/**
 * The named create operations (…WithIdentity) require exactly one `identity` name: missing, null, undefined, empty or
 * malformed is the malformed refusal; identityId with it is a conflict. An explicit "default" is the literal name.
 */
export function readNamedCreateSelector(raw: unknown, rawKeys?: readonly string[] | null): Required<CreateSelection> {
    const selection = readCreateSelector(raw, { accepted: ["identity", "identityId"], rawKeys });
    if (!raw || typeof raw !== "object" || !Object.hasOwn(raw, "identity") || selection.identityId === undefined) {
        throw identityBindError(IDENTITY_SELECTOR_INVALID, IDENTITY_SELECTOR_MALFORMED);
    }
    return { identityId: selection.identityId };
}

/** The outcomes of a create that did not bind: unavailable, denied, disabled or indeterminate (refusal-order steps 5-7). */
const SELECTION_DENIALS: ReadonlySet<string> = new Set([
    IDENTITY_NOT_BINDABLE, IDENTITY_UNAVAILABLE, IDENTITY_BIND_CHECK_UNAVAILABLE, IDENTITY_SESSIONS_DISABLED,
    IDENTITY_SESSION_DENIED, IDENTITY_USER_AUTHENTICATION_REQUIRED, IDENTITY_OWNER_MISMATCH,
]);

/**
 * The refusal order's answer for a create that did not bind (plan rev 3a, "Refusal order"), or null to keep the error
 * as it is. An unsupported connection (no signed-in person, a restricted client, MCP that is not personal Web API mode)
 * gets the one connection refusal for every such outcome, so no name class, flag state or indeterminate check shows. A
 * supported connection keeps its outcome, except that the feature being off reads as the one generic selection refusal.
 * Shape refusals (IDENTITY_SELECTOR_INVALID, IDENTITY_SELECTOR_CONFLICT) and every other error are never changed here.
 */
export function identityCreateRefusal(error: unknown, connection: { supported: boolean }): IdentitySessionError | null {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== "string" || !SELECTION_DENIALS.has(code)) return null;
    if (!connection.supported) return identityBindError(IDENTITY_USER_AUTHENTICATION_REQUIRED, IDENTITY_USER_AUTH_SERVICE_ONLY);
    if (code === IDENTITY_SESSIONS_DISABLED) return identityBindError(IDENTITY_NOT_BINDABLE);
    return null;
}
