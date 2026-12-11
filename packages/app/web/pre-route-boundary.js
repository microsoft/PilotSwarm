/**
 * The pre-route error boundary. JSON parsing and HTTP authentication run before any route's own error
 * handling; every answer they produce comes from this closed set. Nothing from the request (body, token, parser
 * or provider message, policy reason, stack) is echoed or logged.
 */

export const PRE_ROUTE_ERRORS = Object.freeze({
    INVALID_REQUEST: Object.freeze({ status: 400, message: "Malformed request body." }),
    UNAUTHORIZED: Object.freeze({ status: 401, message: "Unauthorized." }),
    FORBIDDEN: Object.freeze({ status: 403, message: "Forbidden." }),
    PAYLOAD_TOO_LARGE: Object.freeze({ status: 413, message: "Request body too large." }),
    INTERNAL_ERROR: Object.freeze({ status: 500, message: "Internal server error" }),
});

export function sendPreRouteError(res, code) {
    const entry = PRE_ROUTE_ERRORS[code] || PRE_ROUTE_ERRORS.INTERNAL_ERROR;
    const fixedCode = PRE_ROUTE_ERRORS[code] ? code : "INTERNAL_ERROR";
    if (res.headersSent) {
        res.destroy();
        return;
    }
    // A request whose body was refused or failed may still be streaming: close rather than reuse the connection.
    if (entry.status === 400 || entry.status === 413 || entry.status >= 500) res.setHeader("Connection", "close");
    res.status(entry.status).json({ ok: false, error: { code: fixedCode, message: entry.message } });
}

/** Map a body-parser (or other pre-route) error to a fixed code. */
export function classifyPreRouteError(error) {
    if (error?.type === "entity.too.large" || error?.status === 413 || error?.statusCode === 413) return "PAYLOAD_TOO_LARGE";
    const status = Number(error?.status ?? error?.statusCode);
    const fromParser = typeof error?.type === "string" && status >= 400 && status < 500;
    if (fromParser || error instanceof SyntaxError) return "INVALID_REQUEST";
    return "INTERNAL_ERROR";
}

/** The app-level error middleware. Install it last, after every route and static handler. */
export function installPreRouteErrorBoundary(app) {
    // eslint-disable-next-line no-unused-vars
    app.use((error, _req, res, _next) => sendPreRouteError(res, classifyPreRouteError(error)));
}

/**
 * Credential values enter through two JSON transports. Their parser failures must never reach Express's
 * default error handler, even when the deployment keeps the ordinary legacy wire errors.
 */
export function installCredentialIngressErrorBoundary(app) {
    // eslint-disable-next-line no-unused-vars
    app.use((error, req, res, next) => {
        const requestPath = String(req.path || "");
        const versionedSubmit = req.method === "POST"
            && /^\/api\/v1\/sessions\/[^/]+\/identity-token\/submit\/?$/.test(requestPath);
        const legacyRpc = req.method === "POST" && requestPath === "/api/rpc";
        if (!versionedSubmit && !legacyRpc) {
            next(error);
            return;
        }
        sendPreRouteError(res, classifyPreRouteError(error));
    });
}

/**
 * The HTTP authentication middleware. A denial answers only the fixed 401 or 403; any exception, or a status
 * outside those two, answers the fixed 500.
 */
export function createRequireAuth({ runtime, authenticate }) {
    return async function requireAuth(req, res, next) {
        let auth;
        try {
            auth = await authenticate(req);
        } catch {
            sendPreRouteError(res, "INTERNAL_ERROR");
            return;
        }
        if (!auth?.ok) {
            sendPreRouteError(res, auth?.status === 401 ? "UNAUTHORIZED" : auth?.status === 403 ? "FORBIDDEN" : "INTERNAL_ERROR");
            return;
        }
        req.auth = auth;
        req.authClaims = auth.principal?.rawClaims || null;
        // Persist the role this token carried so the worker can resolve `isAdmin` for sessions this principal owns.
        // Optional: a runtime without the method must not turn every authenticated request into a 500.
        try {
            runtime.noteSignInRole?.(auth);
        } catch {
            sendPreRouteError(res, "INTERNAL_ERROR");
            return;
        }
        next();
    };
}
