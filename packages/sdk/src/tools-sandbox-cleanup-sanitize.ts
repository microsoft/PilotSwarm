/**
 * Sanitized error mapping for ToolsSandbox cleanup payloads, pass summaries,
 * system-workflow notices, and manager tool failures.
 *
 * Every custom payload and failure text carries only sanitized error codes
 * from a fixed allowlist and static human-readable text — never UUIDs,
 * session/run/sandbox/allocation/worker ids, actor names, emails, or paths.
 * Any code outside the fixed allowlist becomes `"OTHER"`.
 */

import {
    TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES,
    sanitizeToolsSandboxCleanupErrorCode,
    type ToolsSandboxCleanupSanitizedErrorCode,
} from "./cms.js";

export {
    TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES,
    sanitizeToolsSandboxCleanupErrorCode,
    type ToolsSandboxCleanupSanitizedErrorCode,
};

export interface SanitizedToolsSandboxCleanupError {
    readonly code: ToolsSandboxCleanupSanitizedErrorCode;
    readonly text: string;
}

const ALLOWED_CODE_SET: ReadonlySet<string> = new Set<string>(
    TOOLS_SANDBOX_CLEANUP_SANITIZED_ERROR_CODES,
);

const ERROR_CODE_ALIASES: Readonly<Record<string, ToolsSandboxCleanupSanitizedErrorCode>> = Object.freeze({
    SYSTEM_WORKFLOW_DIGEST_MISMATCH: "DIGEST_MISMATCH",
});

const POSTGRES_SQLSTATE_RE = /^[0-9A-Z]{5}$/;
const LEADING_ERROR_CODE_RE = /^([A-Z][A-Z0-9_]{2,})(?:[:\s]|$)/;
const MAX_CAUSE_DEPTH = 6;

/**
 * Exhaustive static text table for every allowlisted error code.
 * No input string is ever interpolated here, so no id, actor name, email,
 * or path can leak into sanitized failure text.
 */
const SANITIZED_ERROR_TEXT: Readonly<Record<ToolsSandboxCleanupSanitizedErrorCode, string>> = Object.freeze({
    PROFILE_UNAVAILABLE: "ToolsSandbox profile is unavailable.",
    PROVIDER_UNAVAILABLE: "ToolsSandbox provider is unavailable.",
    ALLOCATION_LOST: "ToolsSandbox allocation was lost.",
    START_CHANGED: "ToolsSandbox start state changed before completion.",
    STALE_EPOCH: "ToolsSandbox operation used a stale epoch.",
    CATALOG_MISMATCH: "ToolsSandbox catalog state does not match provider state.",
    WORKSPACE_UNAVAILABLE: "ToolsSandbox workspace is unavailable.",
    SANDBOX_BUSY: "ToolsSandbox is busy.",
    CALL_CONFLICT: "ToolsSandbox call conflicted with another operation.",
    OUTPUT_EXPIRED: "ToolsSandbox output expired.",
    RELEASE_UNCONFIRMED: "ToolsSandbox release could not be confirmed.",
    INVALID_INPUT: "ToolsSandbox operation received invalid input.",
    FORBIDDEN: "ToolsSandbox operation is forbidden.",
    FEATURE_DISABLED: "Tool sandboxes are off for this person.",
    WORKSPACE_BUSY: "ToolsSandbox workspace is busy.",
    WORKSPACE_MISMATCH: "ToolsSandbox workspace does not match the sandbox.",
    WORKSPACE_UNSUPPORTED: "ToolsSandbox workspace release is unsupported.",
    WORKSPACE_NOT_FOUND: "ToolsSandbox workspace was not found.",
    WORKSPACE_FORBIDDEN: "ToolsSandbox workspace access is forbidden.",
    CALL_OUTCOME_UNKNOWN: "ToolsSandbox call outcome is unknown.",
    SANDBOX_BINDING_MISSING: "ToolsSandbox binding is missing.",
    SANDBOX_DELETED: "ToolsSandbox is already deleted.",
    SANDBOX_DETACHED: "ToolsSandbox is detached.",
    SANDBOX_NO_MEMBER: "ToolsSandbox has no active member.",
    SANDBOX_IN_USE: "ToolsSandbox is still in use.",
    IDEMPOTENCY_CONFLICT: "ToolsSandbox operation idempotency conflict.",
    VERSION_CONFLICT: "ToolsSandbox version conflict.",
    NAME_IN_USE: "ToolsSandbox name is already in use.",
    WAITING_FOR_COMPUTE_CLEANUP: "ToolsSandbox release is waiting for compute cleanup.",
    RELEASE_TIMEOUT: "ToolsSandbox release timed out.",
    OPERATION_TIMEOUT: "ToolsSandbox cleanup operation timed out.",
    LIST_PROFILES_TIMEOUT: "ToolsSandbox profile listing timed out.",
    ABORTED: "ToolsSandbox cleanup operation was aborted.",
    CLEANUP_FAILED: "ToolsSandbox cleanup failed.",
    SYSTEM_WORKFLOW_LOCKED: "System Workflow is locked against this operation.",
    SANDBOX_MANAGER_ONLY: "Operation is restricted to the Sandbox Manager.",
    SESSION_NOT_LIVE: "The session has ended. If it is the Sandbox Manager, an admin must restart it.",
    STALE_MANAGER_LIFETIME: "Sandbox Manager lifetime is stale.",
    VERSION_AHEAD: "Cleanup run version is ahead of this Worker.",
    DIGEST_MISMATCH: "Cleanup Workflow digest does not match the shipped descriptor.",
    CONTROLLER_LOST: "System Workflow controller ended before ending the run.",
    OTHER: "ToolsSandbox cleanup failed with an unclassified error.",
});

function matchAllowedCode(candidate: unknown): ToolsSandboxCleanupSanitizedErrorCode | null {
    if (typeof candidate !== "string") return null;
    const trimmed = candidate.trim();
    if (!trimmed) return null;
    if (ALLOWED_CODE_SET.has(trimmed)) {
        return trimmed as ToolsSandboxCleanupSanitizedErrorCode;
    }
    if (Object.hasOwn(ERROR_CODE_ALIASES, trimmed)) {
        return ERROR_CODE_ALIASES[trimmed];
    }
    return null;
}

function matchMessagePrefixCode(message: unknown): ToolsSandboxCleanupSanitizedErrorCode | null {
    if (typeof message !== "string") return null;
    const trimmed = message.trim();
    if (!trimmed) return null;
    const exact = matchAllowedCode(trimmed);
    if (exact) return exact;
    const match = LEADING_ERROR_CODE_RE.exec(trimmed);
    if (!match) return null;
    return matchAllowedCode(match[1]);
}

function safeReadProp(obj: Record<string, unknown>, key: string): unknown {
    try {
        return obj[key];
    } catch {
        return undefined;
    }
}

function resolveCode(err: unknown, visited: Set<unknown>, depth: number): ToolsSandboxCleanupSanitizedErrorCode {
    if (depth > MAX_CAUSE_DEPTH || err === null || err === undefined) {
        return "OTHER";
    }
    if (typeof err === "string") {
        return matchMessagePrefixCode(err) ?? "OTHER";
    }
    if (typeof err !== "object") {
        return "OTHER";
    }
    if (visited.has(err)) {
        return "OTHER";
    }
    visited.add(err);

    const record = err as Record<string, unknown>;
    const rawCode = safeReadProp(record, "code");
    const rawErrorCode = safeReadProp(record, "errorCode");

    const explicitCode =
        typeof rawCode === "string" && rawCode.trim().length > 0
            ? rawCode.trim()
            : (typeof rawErrorCode === "string" && rawErrorCode.trim().length > 0 ? rawErrorCode.trim() : null);

    if (explicitCode !== null) {
        const matched = matchAllowedCode(explicitCode);
        if (matched) return matched;
        // A non-SQLSTATE explicit code outside the allowlist becomes OTHER;
        // do not scrape arbitrary words out of the message.
        if (!POSTGRES_SQLSTATE_RE.test(explicitCode)) {
            return "OTHER";
        }
    }

    const fromMessage = matchMessagePrefixCode(safeReadProp(record, "message"));
    if (fromMessage) return fromMessage;

    const name = safeReadProp(record, "name");
    if (typeof name === "string" && name.trim() === "AbortError") {
        return "ABORTED";
    }

    const nestedError = safeReadProp(record, "error");
    if (nestedError !== undefined && nestedError !== null && nestedError !== err) {
        const fromNested = resolveCode(nestedError, visited, depth + 1);
        if (fromNested !== "OTHER") return fromNested;
    }

    const cause = safeReadProp(record, "cause");
    if (cause !== undefined && cause !== null && cause !== err) {
        const fromCause = resolveCode(cause, visited, depth + 1);
        if (fromCause !== "OTHER") return fromCause;
    }

    return "OTHER";
}

/**
 * Map any thrown error, code string, or object to a sanitized `{ code, text }`
 * pair carrying only an allowlisted error code and static prose with zero ids,
 * actor names, emails, or paths. Unknown codes map to `"OTHER"`.
 */
export function sanitizeToolsSandboxCleanupError(err: unknown): SanitizedToolsSandboxCleanupError {
    const code = resolveCode(err, new Set<unknown>(), 0);
    return {
        code,
        text: `${code}: ${SANITIZED_ERROR_TEXT[code]}`,
    };
}

/**
 * Error instance carrying only a sanitized allowlisted code and static
 * id-free message. Safe to throw across tool, activity, and notice boundaries.
 */
export class ToolsSandboxCleanupSanitizedError extends Error {
    readonly code: ToolsSandboxCleanupSanitizedErrorCode;
    readonly text: string;

    constructor(err: unknown) {
        const sanitized = sanitizeToolsSandboxCleanupError(err);
        super(sanitized.text);
        this.name = "ToolsSandboxCleanupSanitizedError";
        this.code = sanitized.code;
        this.text = sanitized.text;
    }
}

export function toToolsSandboxCleanupSanitizedError(err: unknown): ToolsSandboxCleanupSanitizedError {
    if (err instanceof ToolsSandboxCleanupSanitizedError) {
        return err;
    }
    return new ToolsSandboxCleanupSanitizedError(err);
}
