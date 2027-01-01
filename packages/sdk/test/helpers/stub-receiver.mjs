/**
 * START-ID T7 scaffolding: stub Web API receivers for the mixed-version cases, with a counting store.
 *
 * Every request is recorded, and every effect a receiver could have is counted: sessions written, deletes, renames,
 * sends and orchestration starts. A test points a sender (the web client, the MCP server in Web mode, the CLI) at a
 * stub and asserts the counts. Behaviors:
 *   "old-build"     a pre-change build: an unknown /api/v1 route answers 404 NOT_FOUND "Unknown API route", and an
 *                   unknown /api/rpc method answers 400 "Unsupported portal RPC method" (router.js and server.js of
 *                   96ea91131 and f7efdc10a); neither writes anything
 *   "405" | "5xx"   the named route answers that status and writes nothing
 *   "auth-401" | "auth-403"  the authentication middleware's own challenge (passed through by senders)
 *   "identity-refusal"       a documented identity refusal (403 IDENTITY_NOT_BINDABLE; passed through by senders)
 *   "echo-absent" | "echo-wrong"  the named create succeeds but its view has no identityId, or another one
 *   "pre-existing"  the named create answers with an existing session's view, with `echo` as its identityId
 *   "compatible"    the named create binds exactly the requested name and echoes it
 * The ordinary create routes always bind true omission to `defaultIdentity`, as both old and new builds do.
 *
 * Test-only; never exported from the package.
 */
import http from "node:http";

/** The named-create routes, by operation (plan rev 3a); the ordinary routes they mirror. */
export const NAMED_ROUTES = Object.freeze({
    createSessionWithIdentity: "/api/v1/sessions/with-identity",
    createSessionForAgentWithIdentity: "/api/v1/sessions/for-agent/with-identity",
    createSessionForWorkflowWithIdentity: "/api/v1/sessions/for-workflow/with-identity",
});
export const ORDINARY_ROUTES = Object.freeze({
    createSession: "/api/v1/sessions",
    createSessionForAgent: "/api/v1/sessions/for-agent",
    createSessionForWorkflow: "/api/v1/sessions/for-workflow",
});

/** A store that counts every effect; `seed` adds pre-existing sessions { [id]: view }. */
export function countingStore(seed = {}) {
    const sessions = new Map(Object.entries(seed).map(([id, view]) => [id, JSON.stringify(view)]));
    const counts = { writes: 0, deletes: 0, renames: 0, sends: 0, orchestrations: 0, updates: 0 };
    let next = 0;
    return {
        counts,
        /** The stored bytes of a session, to prove a pre-existing one is unchanged. */
        bytes: (id) => sessions.get(id) ?? null,
        size: () => sessions.size,
        write(view) {
            const sessionId = view.sessionId ?? `stub-${++next}`;
            counts.writes++;
            sessions.set(sessionId, JSON.stringify({ ...view, sessionId }));
            return { ...view, sessionId };
        },
        get: (id) => (sessions.has(id) ? JSON.parse(sessions.get(id)) : null),
    };
}

/**
 * Starts a stub receiver. Returns { url, requests, store, close }. `defaultIdentity` is what omission binds;
 * `echo` is the identityId a "echo-wrong" or "pre-existing" receiver answers; `existingId` names the pre-existing
 * session it answers with.
 */
export async function startStubReceiver({ behavior, defaultIdentity = "default", echo = "default", existingId = "existing-1", store = countingStore() } = {}) {
    const requests = [];
    const named = new Set(Object.values(NAMED_ROUTES));
    const ordinary = new Set(Object.values(ORDINARY_ROUTES));
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
            const url = new URL(req.url, "http://stub");
            requests.push({ method: req.method, path: url.pathname, body });
            const send = (status, payload) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
            let params = {};
            try { params = body ? JSON.parse(body) : {}; } catch { return send(400, { ok: false, error: { code: "INVALID_REQUEST", message: "bad json" } }); }
            if (req.method === "POST" && url.pathname === "/api/rpc") {
                const method = String(params?.method ?? "");
                if (behavior === "old-build" && method.endsWith("WithIdentity")) {
                    return send(400, { ok: false, error: { code: "INVALID_REQUEST", message: `Unsupported portal RPC method: ${method}` } });
                }
            }
            if (req.method === "POST" && ordinary.has(url.pathname)) {
                // Both builds bind true omission to the default (a selector on an ordinary op is a new build's refusal).
                return send(200, { ok: true, ...store.write({ identityId: defaultIdentity }) });
            }
            if (req.method === "POST" && named.has(url.pathname)) {
                switch (behavior) {
                    case "old-build":
                        return send(404, { ok: false, error: { code: "NOT_FOUND", message: `Unknown API route: POST ${url.pathname}` } });
                    case "405": return send(405, { ok: false, error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" } });
                    case "5xx": return send(502, { ok: false, error: { code: "BAD_GATEWAY", message: "upstream" } });
                    case "auth-401": res.writeHead(401, { "content-type": "application/json", "www-authenticate": "Bearer" }); return res.end(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: "sign in" } }));
                    case "auth-403": return send(403, { ok: false, error: { code: "FORBIDDEN", message: "not allowed" } });
                    case "identity-refusal": return send(403, { ok: false, code: "IDENTITY_NOT_BINDABLE", error: "This identity is not available for binding." });
                    case "echo-absent": { const view = store.write({}); delete view.identityId; return send(200, { ok: true, ...view }); }
                    case "echo-wrong": return send(200, { ok: true, ...store.write({ identityId: echo }) });
                    case "pre-existing": return send(200, { ok: true, ...(store.get(existingId) ?? {}), sessionId: existingId, identityId: echo });
                    case "compatible": return send(200, { ok: true, ...store.write({ identityId: params?.identity }) });
                    default: return send(500, { ok: false, error: { code: "STUB_UNKNOWN_BEHAVIOR", message: String(behavior) } });
                }
            }
            if (req.method === "DELETE") store.counts.deletes++;
            if (/\/messages$/.test(url.pathname)) { store.counts.sends++; store.counts.orchestrations++; }
            if (/rename|title/i.test(url.pathname) || req.method === "PATCH") store.counts.renames++;
            return send(404, { ok: false, error: { code: "NOT_FOUND", message: `Unknown API route: ${req.method} ${url.pathname}` } });
        });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        store,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}
