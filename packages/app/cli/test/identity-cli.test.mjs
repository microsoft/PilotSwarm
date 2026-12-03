/**
 * WO-SEC-14 — `pilotswarm identity rotate-facts-store` is an owner-only admin operation.
 *
 * It runs only in direct mode (an operator-held database connection). Through the Web API it is
 * refused with IDENTITY_ADMIN_REQUIRED, and nothing is sent anywhere.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliBin = path.resolve(__dirname, "../bin/cli.js");

function runCli(args, env) {
    return spawnSync(process.execPath, [cliBin, ...args], { encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH, ...env } });
}

test("SEC14-CLI usage lists the identity rotation command", () => {
    const res = runCli(["--help"], {});
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /pilotswarm identity rotate-facts-store/);
});

test("SEC14-CLI rotate-facts-store is refused through the Web API and without a direct connection", () => {
    const api = runCli(["identity", "rotate-facts-store", "--facts-schema", "fx_cli"], { PILOTSWARM_API_URL: "http://127.0.0.1:9" });
    assert.notEqual(api.status, 0);
    assert.match(api.stderr, /IDENTITY_ADMIN_REQUIRED/, "the Web API path cannot rotate");

    const flag = runCli(["identity", "rotate-facts-store", "--facts-schema", "fx_cli", "--api-url", "http://127.0.0.1:9"], {});
    assert.notEqual(flag.status, 0);
    assert.match(flag.stderr, /IDENTITY_ADMIN_REQUIRED/);

    const none = runCli(["identity", "rotate-facts-store", "--facts-schema", "fx_cli"], {});
    assert.notEqual(none.status, 0);
    assert.match(none.stderr, /IDENTITY_ADMIN_REQUIRED|--store|DATABASE_URL/, "no direct connection: refused with guidance");
    assert.doesNotMatch(none.stderr, /Unknown command/);

    const noSchema = runCli(["identity", "rotate-facts-store"], { DATABASE_URL: "postgres://u@127.0.0.1:9/none" });
    assert.notEqual(noSchema.status, 0);
    assert.match(noSchema.stderr, /--facts-schema/, "the facts schema is required");
});
