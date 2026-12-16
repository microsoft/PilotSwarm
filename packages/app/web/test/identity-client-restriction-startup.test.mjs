/**
 * Finding 4 startup rule through the real startServer: with Run-as-me registered and Entra sign-in, a portal without
 * PORTAL_AUTH_RESTRICTED_CLIENT_IDS does not start, and the error names the setting. With a registry without Run-as-me
 * the same configuration starts, as on main.
 *
 * Run: node --test test/identity-client-restriction-startup.test.mjs
 */
import test, { before, mock } from "node:test";
import assert from "node:assert/strict";
import { withIdentityRegistry } from "../../../sdk/test/helpers/identity-registry.mjs";

const web = new URL("../", import.meta.url);
let startServer;

before(async () => {
    for (const key of Object.keys(process.env)) {
        if (/^(PORTAL_|AUTHZ_|SESSIONS_|TLS_|PLUGIN_|PILOTSWARM_|DATABASE_URL|KUBERNETES_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, {
        PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:", PORTAL_AUTH_PROVIDER: "entra",
        PORTAL_AUTH_ENTRA_TENANT_ID: "00000000-0000-0000-0000-000000000001", PORTAL_AUTH_ENTRA_CLIENT_ID: "11111111-1111-1111-1111-111111111111",
    });
    const { PortalRuntime } = await import(new URL("runtime.js", web));
    mock.method(PortalRuntime.prototype, "start", async function () { this.started = true; });
    mock.method(PortalRuntime.prototype, "stop", async () => {});
    ({ startServer } = await import(new URL("server.js", web)));
});

test("RC-S1 a registry without Run-as-me: the Entra portal starts without the restricted client list (unchanged)", async () => {
    await withIdentityRegistry(false, async () => {
        const server = await startServer({ port: 0, host: "127.0.0.1" });
        assert.ok(server.address().port > 0);
        await new Promise((resolve) => server.close(resolve));
    });
});

test("RC-S2 Run-as-me registered and the list unset: startServer refuses before it listens, naming the setting", async () => {
    await withIdentityRegistry(true, async () => {
        await assert.rejects(startServer({ port: 0, host: "127.0.0.1" }).then((server) => new Promise((resolve) => server.close(resolve))),
            (err) => /PORTAL_AUTH_RESTRICTED_CLIENT_IDS is not set/.test(err.message) && err.code === "PORTAL_CONFIG_INVALID");
    });
});
