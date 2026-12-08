// Shared harness for the canvas comment route tests: a real startServer with
// the real auth provider chosen by the caller's environment, a real
// PortalRuntime, and only the transport replaced by a fake.
import { mock } from "node:test";

export const OWNER = { provider: "dev", subject: "alice", displayName: "Alice" };

export async function startCommentServer(env) {
    const savedEnv = { ...process.env };
    for (const key of Object.keys(process.env)) {
        if (/^(PORTAL_|AUTHZ_|SESSIONS_|TLS_|PLUGIN_|PILOTSWARM_|DATABASE_URL|KUBERNETES_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, { PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:", ...env });
    const calls = [];
    const state = { answer: null };
    const { PortalRuntime } = await import("../runtime.js");
    mock.method(PortalRuntime.prototype, "start", async function () {
        this.started = true;
        this.transport = {
            getSessionAccess: async (sessionId, viewer) => {
                if (sessionId === "missing") return null;
                const isOwner = viewer.subject === OWNER.subject || viewer.subject === "alice@example.com";
                const reader = viewer.subject === "bob" || viewer.subject === "bob@example.com";
                return {
                    rootSessionId: sessionId, isSystem: false, visibility: "private", owner: OWNER,
                    viewerIsOwner: isOwner, viewerShareAccess: reader && sessionId === "shared" ? "read" : null,
                };
            },
            getWorkflowInputPolicy: async () => ({ canSendPrompt: true }),
            canvasComments: async (sessionId, request, principal) => {
                calls.push({ sessionId, request, principal });
                return state.answer ?? { ok: true, threads: [], nextAfter: null, me: { canComment: true } };
            },
            canvasCommentsAvailable: () => true,
            mgmt: { getSession: async (sessionId) => ({ sessionId }) },
        };
    });
    mock.method(PortalRuntime.prototype, "stop", async () => {});
    mock.method(PortalRuntime.prototype, "noteSignInRole", () => {});
    mock.method(PortalRuntime.prototype, "_recordAudit", () => {});
    const { startServer } = await import("../server.js");
    const server = await startServer({ port: 0, host: "127.0.0.1" });
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    return {
        base,
        port,
        calls,
        state,
        async post(path, { origin = base, headers = {}, body = { op: "list", slot: 1 }, raw } = {}) {
            const response = await fetch(`${base}${path}`, {
                method: "POST",
                headers: { "content-type": "application/json", ...(origin == null ? {} : { Origin: origin }), ...headers },
                body: raw ?? JSON.stringify(body),
            });
            const text = await response.text();
            let json = null;
            try { json = JSON.parse(text); } catch {}
            return { status: response.status, json };
        },
        async close() {
            await server.stopPortal();
            process.removeListener("SIGINT", server.stopPortal);
            process.removeListener("SIGTERM", server.stopPortal);
            mock.restoreAll();
            for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
            Object.assign(process.env, savedEnv);
        },
    };
}

export const ROUTE = "/api/v1/sessions/private/canvas-comments";
