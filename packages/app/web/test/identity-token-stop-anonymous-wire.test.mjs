/**
 * Run-as-me emergency stop on a portal without sign-in (STOP-ADMIN), through the real startServer stack.
 *
 * The auth provider "none" admits every visitor with the role "anonymous", which the rest of the API treats as an
 * admin. The stop is not one of those operations: getIdentityTokenStop and setIdentityTokenStop answer the fixed 403 on
 * /api/v1 and on the legacy /api/rpc, with ownership enforcement on and off, and the flag is neither read nor changed.
 * Synthetic values only.
 *
 * Run: node --test web/test/identity-token-stop-anonymous-wire.test.mjs
 */
import test, { after, before, mock } from "node:test";
import assert from "node:assert/strict";
import { useRunAsMeRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";

const web = new URL("../", import.meta.url);
const savedEnv = { ...process.env };
const seen = { reads: 0, sets: [] };
let enforce = false;
let server;
let base;

// The deployment registers user (Run-as-me).
useRunAsMeRegistry();

before(async () => {
    for (const key of Object.keys(process.env)) {
        if (/^(PORTAL_|AUTHZ_|SESSIONS_|TLS_|PLUGIN_|PILOTSWARM_|DATABASE_URL|KUBERNETES_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, {
        PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:",
        PORTAL_AUTH_PROVIDER: "none",
    });
    const { PortalRuntime } = await import(new URL("runtime.js", web));
    mock.method(PortalRuntime.prototype, "start", async function () {
        this.started = true;
        this.authz = { ...this.authz, enforce };
        this.transport.getIdentityTokenStopState = async () => {
            seen.reads += 1;
            return { stopped: false, generation: 0, changedAt: null, changedBy: null, reason: null };
        };
        this.transport.setIdentityTokenStopState = async (input) => {
            seen.sets.push(input);
            return { stopped: input.stopped, generation: seen.sets.length, changedAt: Date.now(), changedBy: input.by ?? null, reason: input.reason ?? null };
        };
    });
    mock.method(PortalRuntime.prototype, "stop", async () => {});
    mock.method(PortalRuntime.prototype, "noteSignInRole", () => {});
    mock.method(PortalRuntime.prototype, "_recordAudit", () => Promise.resolve("recorded"));
    const { startServer } = await import(new URL("server.js", web));
    server = await startServer({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${server.address().port}`;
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

async function send(method, path, body) {
    const res = await fetch(`${base}${path}`, {
        method, headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() };
}

const FORBIDDEN = { status: 403, body: { ok: false, error: { code: "FORBIDDEN", message: "Forbidden." } } };

test("positive control: the visitor is admitted without sign-in, as anonymous", async () => {
    const me = await send("GET", "/api/v1/auth/me");
    assert.equal(me.status, 200);
    assert.equal(me.body.authorization.role, "anonymous");
});

test("a visitor without sign-in cannot read or change the stop on /api/v1 or /api/rpc, with enforcement on and off", async () => {
    for (const mode of [false, true]) {
        enforce = mode;
        const label = `enforce ${mode}`;
        assert.deepEqual(await send("GET", "/api/v1/identity-sessions/stop"), FORBIDDEN, `v1 read, ${label}`);
        assert.deepEqual(await send("PUT", "/api/v1/identity-sessions/stop", { stopped: true, reason: "x" }), FORBIDDEN, `v1 change, ${label}`);
        assert.deepEqual(await send("POST", "/api/rpc", { method: "getIdentityTokenStop", params: {} }), FORBIDDEN, `rpc read, ${label}`);
        assert.deepEqual(await send("POST", "/api/rpc", { method: "setIdentityTokenStop",
            params: { stopped: true, reason: "x", by: { provider: "entra", subject: "oid-ada" } } }), FORBIDDEN, `rpc change, ${label}`);
    }
    assert.equal(seen.reads, 0, "the flag is not read");
    assert.deepEqual(seen.sets, [], "the flag is not changed");
});
