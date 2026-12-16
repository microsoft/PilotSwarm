import test, { after, before, mock } from "node:test";
import assert from "node:assert/strict";
import { useRunAsMeRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";
import WebSocket from "ws";

const savedEnv = { ...process.env };
let server;
let port;

// The deployment registers user (Run-as-me).
useRunAsMeRegistry();

before(async () => {
    for (const key of Object.keys(process.env)) {
        if (/^(PORTAL_|AUTHZ_|SESSIONS_|TLS_|PLUGIN_|PILOTSWARM_|DATABASE_URL|KUBERNETES_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, {
        PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:",
        PORTAL_AUTH_PROVIDER: "dev", PORTAL_AUTH_DEV_ALLOW: "true",
    });
    const web = new URL("../", import.meta.url);
    const { PortalRuntime } = await import(new URL("runtime.js", web));
    mock.method(PortalRuntime.prototype, "start", async function () { this.started = true; });
    mock.method(PortalRuntime.prototype, "stop", async () => {});
    mock.method(PortalRuntime.prototype, "noteSignInRole", () => {});
    const { getAuthProvider } = await import(new URL("auth.js", web));
    mock.method(getAuthProvider(), "authenticateRequest", async (token) => token === "legacy-deny"
        ? { provider: "dev", subject: "unprivileged", roles: ["auditor"], groups: [] } : null);
    const { startServer } = await import(new URL("server.js", web));
    server = await startServer({ port: 0, host: "127.0.0.1" });
    port = server.address().port;
});

after(async () => {
    if (server) {
        await server.stopPortal();
        process.removeListener("SIGINT", server.stopPortal);
        process.removeListener("SIGTERM", server.stopPortal);
    }
    mock.restoreAll();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
});

test("identity on preserves legacy WebSocket close reasons unless strict wire is selected", async () => {
    const outcome = await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws`, {
            headers: { authorization: "Bearer legacy-deny" },
        });
        const timer = setTimeout(() => { ws.terminate(); resolve({ timeout: true }); }, 3_000);
        ws.on("close", (code, reason) => {
            clearTimeout(timer);
            resolve({ code, reason: String(reason) });
        });
        ws.on("error", (error) => {
            clearTimeout(timer);
            resolve({ error: error.message });
        });
    });
    assert.deepEqual(outcome, { code: 4403, reason: "Roles present but no admin/user role matched" });
});
