import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../server.js";

const ENV_KEYS = ["PORTAL_MODE", "WORKERS", "DATABASE_URL", "PORTAL_AUTH_PROVIDER", "PORTAL_AUTH_DEV_ALLOW"];

async function withServer(modules, run) {
    const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    Object.assign(process.env, {
        PORTAL_MODE: "local", WORKERS: "0", DATABASE_URL: "sqlite::memory:",
        PORTAL_AUTH_PROVIDER: "none", PORTAL_AUTH_DEV_ALLOW: "true",
    });
    const server = await startServer({
        port: 0,
        host: "127.0.0.1",
        ...(modules ? { browserDelegatedCredentialAdapterModules: modules } : {}),
    });
    try {
        await run(`http://127.0.0.1:${server.address().port}`);
    } finally {
        await server.stopPortal();
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

test("stock portal publishes and serves only configured browser adapter modules", async () => {
    const dir = await mkdtemp(join(tmpdir(), "portal-adapter-"));
    const modulePath = join(dir, "acme.mjs");
    await writeFile(modulePath, "export default async (target, options) => JSON.stringify({ target, options });\n");
    try {
        await withServer({ acme: modulePath }, async (base) => {
            const configResponse = await fetch(`${base}/api/portal-config`);
            const config = await configResponse.json();
            const urls = config.portal.browserDelegatedCredentialAdapters;
            assert.deepEqual(Object.keys(urls), ["acme"]);
            assert.match(urls.acme, /^\/api\/portal-credential-adapters\/acme\.mjs$/);
            assert.equal(JSON.stringify(config).includes(modulePath), false, "server paths stay private");
            const moduleResponse = await fetch(`${base}${urls.acme}`);
            assert.equal(moduleResponse.status, 200);
            assert.match(moduleResponse.headers.get("content-type"), /javascript/);
            assert.match(await moduleResponse.text(), /export default/);
            assert.equal((await fetch(`${base}/api/portal-credential-adapters/other.mjs`)).status, 404);
        });
        await withServer({}, async (base) => {
            const config = await (await fetch(`${base}/api/portal-config`)).json();
            assert.deepEqual(config.portal.browserDelegatedCredentialAdapters, {});
        });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test("invalid browser adapter registration fails startup without touching a cluster", async () => {
    await assert.rejects(
        startServer({ port: 0, host: "127.0.0.1", browserDelegatedCredentialAdapterModules: { "Bad ID": "/tmp/x.mjs" } }),
        /Invalid browser delegated credential provider/,
    );
    await assert.rejects(
        startServer({ port: 0, host: "127.0.0.1", browserDelegatedCredentialAdapterModules: { acme: "relative.mjs" } }),
        /absolute path/,
    );
});
