import express from "express";
import path from "node:path";
import { API_VERSION, OPERATIONS, coerceQueryValue } from "pilotswarm-sdk/api";
import { isToolsSandboxError, isToolsSandboxProviderError } from "pilotswarm-sdk";
import { isCreateOperation, readRouteCreateInput } from "../identity-create-input.js";
import { getAuthConfig } from "../auth.js";
import { getPublicAuthContext } from "../auth/authz/engine.js";
import { errorDetail } from "./error-detail.js";
import { identityTokenErrorResponse, IDENTITY_TOKEN_ROUTE_METHODS } from "../identity-token-route-errors.js";
import { identityBindErrorBody, sharingDisabledErrorBody } from "../identity-bind-errors.js";
import { IDENTITY_REBIND_CONTAINERS, IDENTITY_REBIND_KEYS, sessionUpdateOperation } from "../identity-rebind-guard.js";

/**
 * The versioned Web API router (`/api/v1`).
 *
 * Every JSON operation is generated from the pilotswarm-sdk/api
 * operations table and delegates to `runtime.call(name, params, req.auth)` —
 * the same dispatcher the legacy `/api/rpc` uses, so the two surfaces cannot
 * drift. Only health/auth/bootstrap and the binary artifact download are
 * hand-written routes.
 *
 * Error envelope: `{ ok: false, error: { code, message } }`.
 */

const ERROR_STATUS_BY_CODE = {
    INVALID_REQUEST: 400,
    MODEL_AMBIGUOUS: 400,
    MODEL_UNRESOLVED: 400,
    REGENERATE_UNSUPPORTED: 409,
    // Artifact upload validation: declared content type contradicts the
    // sniffed bytes, or the body exceeds the artifact size caps.
    ARTIFACT_CONTENT_TYPE_MISMATCH: 400,
    ARTIFACT_FILENAME_RESERVED: 400,
    ARTIFACT_ALREADY_EXISTS: 409,
    ARTIFACT_ATOMIC_CREATE_UNSUPPORTED: 500,
    ARTIFACT_TOO_LARGE: 413,
    // Image attachment refs on sendMessage failed validation (missing
    // artifact, non-image type, size/count caps).
    INVALID_ATTACHMENT: 400,
    // GitHub Copilot model requested without a worker or per-user key.
    GHCP_KEY_MISSING: 400,
    PORTAL_AUTH_REQUIRED: 401,
    UNAUTHORIZED: 401,
    FORBIDDEN: 403,
    NOT_FOUND: 404,
    // Capability mismatches: the deployment's store doesn't support the op.
    FACTS_ENHANCED_UNSUPPORTED: 409,
    GRAPH_UNSUPPORTED: 409,
    PAYLOAD_TOO_LARGE: 413,
    // Agent packages: structured validation failure (carries .validation),
    // and immutable-version / scope-mismatch conflicts.
    VALIDATION_FAILED: 400,
    CONFLICT: 409,
    SYSTEM_SESSION_PROTECTED: 409,
    SYSTEM_WORKFLOW_LOCKED: 403,
    ORCHESTRATION_VERSION_RETIRED: 409,
    INVALID_INPUT: 400,
    // Identity sessions. IDENTITY_SESSION_DENIED carries its own status
    // (403 refusal, 400 bad create request); creating with the gate off is 403.
    IDENTITY_SESSIONS_DISABLED: 403,
    SHARING_DISABLED_BY_IDENTITY_POLICY: 403,
    INVALID_SIGNAL: 400,
    SIGNAL_TOO_LARGE: 413,
    SIGNALS_UNSUPPORTED: 409,
    SESSION_TERMINAL: 410,
    WEBHOOK_INVALID_CONFIG: 400,
    WEBHOOK_INVALID_PAYLOAD: 400,
    WEBHOOK_UNSUPPORTED_EVENT: 400,
    WEBHOOK_MISSING_DELIVERY_ID: 400,
    WEBHOOK_REPLAY_CONFIRM_REQUIRED: 400,
    WEBHOOK_HTTPS_REQUIRED: 400,
    WEBHOOK_UNSAFE_URL: 400,
    WEBHOOK_AUTH_FAILED: 401,
    WEBHOOK_CONNECTOR_DISABLED: 403,
    WEBHOOK_NOT_FOUND: 404,
    WEBHOOKS_DISABLED: 404,
    WEBHOOK_LIMIT_REACHED: 409,
    WEBHOOK_REPLAY_EXPIRED: 410,
    WEBHOOK_PAYLOAD_TOO_LARGE: 413,
    WEBHOOK_CONTENT_TYPE: 415,
    WEBHOOK_CONTENT_ENCODING: 415,
    WEBHOOK_RATE_LIMITED: 429,
    WEBHOOK_CONCURRENCY_LIMIT: 429,
    WEBHOOKS_UNAVAILABLE: 501,
    WEBHOOK_OVERLOADED: 503,
};

// ToolsSandbox-specific status mapping applies ONLY to branded
// ToolsSandboxError / ToolsSandboxProviderError instances so existing routes
// (e.g. setSessionWorkspace returning 422 WORKSPACE_UNAVAILABLE) keep their
// exact error.status unchanged.
const TOOLS_SANDBOX_ERROR_STATUS_BY_CODE = {
    INVALID_INPUT: 400,
    FORBIDDEN: 403,
    FEATURE_DISABLED: 403,
    WORKSPACE_FORBIDDEN: 403,
    WORKSPACE_NOT_FOUND: 404,
    PROFILE_UNAVAILABLE: 409,
    ALLOCATION_LOST: 409,
    START_CHANGED: 409,
    STALE_EPOCH: 409,
    CATALOG_MISMATCH: 409,
    CALL_CONFLICT: 409,
    WORKSPACE_BUSY: 409,
    WORKSPACE_MISMATCH: 409,
    WORKSPACE_UNSUPPORTED: 409,
    CALL_OUTCOME_UNKNOWN: 409,
    SANDBOX_DELETED: 409,
    SANDBOX_DETACHED: 409,
    SANDBOX_NO_MEMBER: 409,
    SANDBOX_IN_USE: 409,
    IDEMPOTENCY_CONFLICT: 409,
    VERSION_CONFLICT: 409,
    NAME_IN_USE: 409,
    OUTPUT_EXPIRED: 410,
    SANDBOX_BINDING_MISSING: 500,
    PROVIDER_UNAVAILABLE: 503,
    WORKSPACE_UNAVAILABLE: 503,
    SANDBOX_BUSY: 503,
    RELEASE_UNCONFIRMED: 503,
};

// Domain/lifecycle errors the runtime throws with actionable, non-sensitive
// messages. These are client errors (their message is the whole value), so
// they keep their text; everything else that reaches 500 is treated as an
// unexpected fault and gets a generic message.
const CLIENT_ERROR_MESSAGE = /must be|is required|cannot be|Unsupported|is not started|terminal orchestration|cannot accept new messages|not found|already|Unknown model|does not support reasoning effort|GitHub Copilot key/i;

function statusForError(error) {
    if (isToolsSandboxError(error) || isToolsSandboxProviderError(error)) {
        const tsbxStatus = TOOLS_SANDBOX_ERROR_STATUS_BY_CODE[error.code];
        if (tsbxStatus) return tsbxStatus;
    }
    const byCode = ERROR_STATUS_BY_CODE[error?.code];
    if (byCode) return byCode;
    if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599) return error.status;
    const message = String(error?.message || "");
    // A 0127 trigger RAISE that reached here unwrapped is a refusal, not a bad request.
    if (/^IDENTITY_SESSION_(DENIED|IMMUTABLE):/.test(message)) return 403;
    if (/is not started|terminal orchestration|cannot accept new messages|already/i.test(message)) return 409;
    if (CLIENT_ERROR_MESSAGE.test(message)) return 400;
    return 500;
}

function sendError(res, error, fallbackStatus) {
    // A share refused by the session identity's policy: the typed body, never cached.
    const sharing = sharingDisabledErrorBody(error);
    if (sharing) {
        res.setHeader("Cache-Control", "private, no-store");
        res.status(sharing.status).json(sharing.body);
        return;
    }
    // Identity selection failures answer one fixed body per code: { ok: false, code, error, fix? }, nothing else.
    const bind = identityBindErrorBody(error);
    if (bind) {
        res.status(bind.status).json(bind.body);
        return;
    }
    const status = fallbackStatus || statusForError(error);
    const code = error?.code || (status === 404 ? "NOT_FOUND" : status === 400 ? "INVALID_REQUEST" : status === 413 ? "PAYLOAD_TOO_LARGE" : "INTERNAL_ERROR");
    // 5xx messages stay on the server unless exposed; 4xx keep their
    // message and the fields a client acts on (error-detail.js).
    res.status(status).json({ ok: false, error: errorDetail(error, status, code) });
}

// Session/child id path params must look like ids — never a path fragment.
// This is the trust boundary for the filesystem artifact store, which builds
// paths from these values; anything with a separator or ".." is rejected here
// before it can reach a sink. (Group ids are validated the same way.)
// copyArtifact carries its two session ids in the BODY (fromSessionId /
// toSessionId) rather than the path; assertSafeIdParams keys off the name, not
// the location, so listing them here gives them the same validation every
// other session id gets. The authz gate resolves both ids independently
// (runtime.js "session:copy"), so this is defence in depth, not the gate.
const ID_PARAM_KEYS = new Set([
    "sessionId", "parentSessionId", "childSessionId", "agentIdOrSessionId", "groupId",
    "fromSessionId", "toSessionId", "sandboxId",
]);
const SAFE_ID = /^[\w:.-]{1,200}$/;

function assertSafeIdParams(op, params) {
    for (const key of Object.keys(op.params || {})) {
        if (!ID_PARAM_KEYS.has(key)) continue;
        const value = params[key];
        if (value == null) continue;
        if (!SAFE_ID.test(String(value)) || String(value).includes("..")) {
            throw Object.assign(new Error(`Invalid ${key}`), { code: "INVALID_REQUEST" });
        }
    }
}

// A caller is privileged (admin) when the validated token carries the admin
// role, OR the deployment is no-auth (role "anonymous" — no-auth means a
// trusted/private deployment with full access, consistent with the rest of
// the API's binary admission model).
function isAdminAuth(auth) {
    const role = auth?.authorization?.role;
    return role === "admin" || role === "anonymous";
}

const FORBIDDEN_OWN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function collectParams(op, req) {
    const params = {};
    const declaredBodyKeys = new Set();
    for (const [key, spec] of Object.entries(op.params || {})) {
        if (spec.in === "path") {
            params[key] = req.params[spec.name || key];
        } else if (spec.in === "query") {
            // A strict param (an id) is read only as one string; strictInt enforces positive decimal integers.
            const value = coerceQueryValue(req.query[key], spec.type, spec);
            if (value !== undefined) params[key] = value;
        } else {
            declaredBodyKeys.add(key);
            if (req.body && Object.prototype.hasOwnProperty.call(req.body, key)) {
                params[key] = req.body[key];
            }
        }
    }
    // strictBody operations refuse any undeclared JSON body field with 400 INVALID_INPUT
    // so HTTP and direct SDK surfaces enforce identical unknown-key rejections.
    if (op.strictBody && req.body !== undefined && req.body !== null) {
        if (typeof req.body !== "object" || Array.isArray(req.body)) {
            throw Object.assign(new Error(`${op.name} request body must be a JSON object.`), { code: "INVALID_INPUT", status: 400 });
        }
        for (const key of Object.keys(req.body)) {
            if (FORBIDDEN_OWN_KEYS.has(key) || !declaredBodyKeys.has(key)) {
                throw Object.assign(new Error(`Unsupported ${op.name} field "${key}".`), { code: "INVALID_INPUT", status: 400 });
            }
        }
    }
    // strictQuery operations refuse any undeclared query parameter with 400 INVALID_INPUT.
    if (op.strictQuery && req.query && typeof req.query === "object") {
        const declaredQueryKeys = new Set(
            Object.entries(op.params || {})
                .filter(([, spec]) => spec.in === "query")
                .map(([key]) => key),
        );
        for (const key of Object.keys(req.query)) {
            if (FORBIDDEN_OWN_KEYS.has(key) || !declaredQueryKeys.has(key)) {
                throw Object.assign(new Error(`Unsupported ${op.name} field "${key}".`), { code: "INVALID_INPUT", status: 400 });
            }
        }
    }
    // Row 8: on a session update, identity selectors and owner keys are forwarded by raw presence (only those keys), so
    // the runtime's one check refuses them instead of this allowlist dropping them silently. The same holds inside a
    // container the op does not declare (options, patch, input): only those keys are kept, never the container's other
    // data, so a mixed request is refused as a whole and an ordinary container is still dropped.
    if (sessionUpdateOperation(op.name) && req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
        for (const key of IDENTITY_REBIND_KEYS) {
            if (!Object.hasOwn(params, key) && Object.hasOwn(req.body, key)) params[key] = req.body[key];
        }
        for (const container of IDENTITY_REBIND_CONTAINERS) {
            if (Object.hasOwn(params, container) || !Object.hasOwn(req.body, container)) continue;
            const inner = req.body[container];
            if (!inner || typeof inner !== "object" || Array.isArray(inner)) continue;
            const kept = {};
            for (const key of IDENTITY_REBIND_KEYS) if (Object.hasOwn(inner, key)) kept[key] = inner[key];
            if (Object.keys(kept).length > 0) params[container] = kept;
        }
    }
    return params;
}

export function createApiRouter({ runtime, requireAuth }) {
    const router = express.Router();

    // ── Public routes ───────────────────────────────────────────────────
    router.get("/health", (_req, res) => {
        res.json({ ok: true, started: runtime.started, mode: runtime.mode, apiVersion: API_VERSION, authz: runtime.getAuthorizationPolicy?.() });
    });

    router.get("/auth/config", async (req, res) => {
        try {
            res.json(await getAuthConfig(req));
        } catch (error) {
            sendError(res, error);
        }
    });

    // ── Authenticated routes ────────────────────────────────────────────
    router.use(requireAuth);

    router.get("/auth/me", (req, res) => {
        res.json({ ok: true, ...getPublicAuthContext(req.auth) });
    });

    router.get("/bootstrap", async (req, res) => {
        try {
            const bootstrap = await runtime.getBootstrap();
            res.json({ ok: true, ...bootstrap, apiVersion: API_VERSION, auth: getPublicAuthContext(req.auth) });
        } catch (error) {
            sendError(res, error);
        }
    });

    // Binary artifact download (streams; not part of the JSON envelope).
    router.get("/sessions/:sessionId/artifacts/:filename/download", async (req, res) => {
        if (!SAFE_ID.test(String(req.params.sessionId)) || String(req.params.sessionId).includes("..")) {
            sendError(res, Object.assign(new Error("Invalid sessionId"), { code: "INVALID_REQUEST" }), 400);
            return;
        }
        try {
            const artifact = await runtime.downloadArtifactBinary(req.params.sessionId, req.params.filename, req.auth);
            res.setHeader("content-type", String(artifact?.contentType || "application/octet-stream"));
            res.setHeader("content-disposition", `attachment; filename="${path.basename(req.params.filename)}"`);
            res.send(artifact.body);
        } catch (error) {
            sendError(res, error, error?.code === "FORBIDDEN" ? 403 : 404);
        }
    });

    router.get("/agent-packages/:name/download", async (req, res) => {
        try {
            const selector = {
                ...(req.query.scope ? { scope: String(req.query.scope) } : {}),
                ...(req.query.ownerProvider && req.query.ownerSubject ? {
                    owner: {
                        provider: String(req.query.ownerProvider),
                        subject: String(req.query.ownerSubject),
                    },
                } : {}),
            };
            const pkg = await runtime.downloadAgentPackageBinary(
                req.params.name,
                req.query.semver ? String(req.query.semver) : null,
                req.auth,
                selector,
            );
            res.setHeader("content-type", pkg.contentType || "application/gzip");
            res.setHeader("content-disposition", `attachment; filename="${pkg.filename}"`);
            res.setHeader("x-pilotswarm-package-version", pkg.semver);
            res.setHeader("x-pilotswarm-package-sha256", pkg.sha256);
            res.send(Buffer.from(pkg.body));
        } catch (error) {
            sendError(res, error);
        }
    });

    // ── Generated operation routes ──────────────────────────────────────
    for (const op of OPERATIONS) {
        const expressPath = op.path.replace(/:([\w]+)/g, ":$1");
        router[op.method.toLowerCase()](expressPath, async (req, res) => {
            if (IDENTITY_TOKEN_ROUTE_METHODS.has(op.name)) {
                // A token route answers only its fixed allowlisted code and message, whatever failed.
                try {
                    if ((op.admin || op.access === "fleet:admin") && !isAdminAuth(req.auth)) {
                        throw Object.assign(new Error("This operation requires the admin role."), { code: "FORBIDDEN" });
                    }
                    const params = collectParams(op, req);
                    assertSafeIdParams(op, params);
                    const result = await runtime.call(op.name, params, req.auth);
                    res.json({ ok: true, result: result === undefined ? null : result });
                } catch (error) {
                    const answer = identityTokenErrorResponse(error);
                    res.status(answer.status).json(answer.body);
                }
                return;
            }
            // Identity discovery: no shared or browser cache may keep any answer, success or failure.
            if (op.noStore) res.setHeader("Cache-Control", "private, no-store");
            try {
                // Tier-2 operational ops require the admin role — a hard gate
                // regardless of the ownership dark-launch flag. Finer-grained
                // ownership/visibility classes (op.access) are enforced inside
                // runtime.call(), the shared dispatch chokepoint.
                if ((op.admin || op.access === "fleet:admin") && !isAdminAuth(req.auth)) {
                    sendError(res, Object.assign(new Error("This operation requires the admin role."), { code: "FORBIDDEN" }), 403);
                    return;
                }
                // START-ID: a create operation's identity input is read raw (repeats, retired and override keys, identity
                // on an ordinary create, a missing name on a named one) before this allowlist drops anything.
                if (isCreateOperation(op.name)) readRouteCreateInput(op.name, req.body, req.rawBody);
                const params = collectParams(op, req);
                assertSafeIdParams(op, params);
                const result = await runtime.call(op.name, params, req.auth);
                if (op.name === "createSignalEndpoint") {
                    res.setHeader("Cache-Control", "no-store, max-age=0");
                }
                res.json({ ok: true, result: result === undefined ? null : result });
            } catch (error) {
                sendError(res, error);
            }
        });
    }

    // ── Trusted startup-registered host AdminContribution routes ────────
    // Mounted under /api/v1/admin/extensions/<contributionId><op.path>.
    // All body/query/path fields are preserved so inputSchema rejects unknown
    // fields with 400 INVALID_INPUT before host authorize() or handler().
    const adminRegistry = runtime.getAdminContributionRegistry?.() ?? null;
    for (const binding of adminRegistry?.listRouteBindings?.() ?? []) {
        const op = binding.operation;
        const expressPath = binding.subPath.replace(/:([\w]+)/g, ":$1");
        router[op.method.toLowerCase()](expressPath, async (req, res) => {
            try {
                if (!isAdminAuth(req.auth)) {
                    sendError(res, Object.assign(new Error("This operation requires the admin role."), { code: "FORBIDDEN" }), 403);
                    return;
                }
                const input = {};
                if (req.body !== undefined && req.body !== null) {
                    if (typeof req.body !== "object" || Array.isArray(req.body)) {
                        sendError(res, Object.assign(new Error("Request body must be a JSON object."), { code: "INVALID_INPUT", status: 400 }), 400);
                        return;
                    }
                    // Copy own keys safely and explicitly reject __proto__/constructor/prototype.
                    for (const key of Object.keys(req.body)) {
                        if (FORBIDDEN_OWN_KEYS.has(key)) {
                            sendError(res, Object.assign(new Error(`Unsupported field "${key}".`), { code: "INVALID_INPUT", status: 400 }), 400);
                            return;
                        }
                        input[key] = req.body[key];
                    }
                }
                for (const [qKey, qVal] of Object.entries(req.query || {})) {
                    if (FORBIDDEN_OWN_KEYS.has(qKey)) {
                        sendError(res, Object.assign(new Error(`Unsupported field "${qKey}".`), { code: "INVALID_INPUT", status: 400 }), 400);
                        return;
                    }
                    const spec = op.params?.[qKey];
                    if (spec && spec.in === "query") {
                        const coerced = coerceQueryValue(qVal, spec.type, spec);
                        if (coerced !== undefined) input[qKey] = coerced;
                    } else if (qVal !== undefined) {
                        input[qKey] = qVal;
                    }
                }
                for (const [key, spec] of Object.entries(op.params || {})) {
                    if (spec.in === "path") {
                        input[key] = req.params[spec.name || key];
                    }
                }
                // Propagate request abort signal into host admin handlers.
                const reqAbort = new AbortController();
                const onClose = () => { if (!res.writableEnded) reqAbort.abort(); };
                res.on("close", onClose);
                try {
                    const invoked = await runtime.call("invokeAdminOperation", { operation: op.name, input }, req.auth, { signal: reqAbort.signal });
                    const unwrapped = invoked && typeof invoked === "object" && Object.prototype.hasOwnProperty.call(invoked, "result")
                        ? invoked.result
                        : invoked;
                    res.json({ ok: true, result: unwrapped === undefined ? null : unwrapped });
                } finally {
                    res.off("close", onClose);
                }
            } catch (error) {
                sendError(res, error);
            }
        });
    }

    // ── Envelope 404 for unknown API paths ──────────────────────────────
    router.use((req, res) => {
        res.status(404).json({
            ok: false,
            error: { code: "NOT_FOUND", message: `Unknown API route: ${req.method} ${req.baseUrl}${req.path}` },
        });
    });

    // ── Error middleware: body-parser failures (oversized/malformed JSON)
    // reach here as thrown errors rather than route rejections; map them to
    // the same envelope instead of Express's default HTML error page.
    router.use((error, _req, res, _next) => {
        if (res.headersSent) return;
        if (error?.type === "entity.too.large") {
            sendError(res, Object.assign(new Error("Request body too large"), { code: "PAYLOAD_TOO_LARGE" }), 413);
            return;
        }
        if (error?.type === "entity.parse.failed" || error instanceof SyntaxError) {
            sendError(res, Object.assign(new Error("Malformed JSON body"), { code: "INVALID_REQUEST" }), 400);
            return;
        }
        sendError(res, error);
    });

    return router;
}
