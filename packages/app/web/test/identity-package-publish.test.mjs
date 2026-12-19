/**
 * M5-04 — the portal's agent package operations and Run-as-me sessions.
 *
 * Every portal operation that publishes or changes an agent package (upload, scope, enable/disable, pin, delete,
 * republish, editor grants) is the signed-in person's own call: its access is "authed", it names no session, and its
 * handler passes the authenticated principal to the transport and nothing a session could supply. So no Run-as-me
 * session (a worker process with no portal credential) is ever the actor of one; a session publishes only through its
 * agent tools, which refuse at their handlers (sdk test/unit/identity-package-publish-refusal.test.mjs). The portal has
 * no canvas-app publish operation at all: the app catalog is written by publish_canvas_app only.
 *
 * Run: node --test web/test/identity-package-publish.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { OPERATIONS } from "pilotswarm-sdk/api";
import { PortalRuntime } from "../runtime.js";

const ALICE = { provider: "dev", subject: "alice" };
const alice = { principal: ALICE, authorization: { role: "user" } };
const ME = "ida";

const PACKAGE_WRITES = [
    "uploadAgentPackage", "setAgentPackageScope", "setAgentPackageEnabled", "pinAgentPackageVersion",
    "deleteAgentPackage", "republishAgentPackageVersion", "grantAgentPackageEditor", "revokeAgentPackageEditor",
];

test("P-PKG1 every portal operation that publishes or changes an agent package is a signed-in person's call that names no session", () => {
    const byName = new Map(OPERATIONS.map((op) => [op.name, op]));
    for (const name of PACKAGE_WRITES) {
        const op = byName.get(name);
        assert.ok(op, `${name} is a portal operation`);
        assert.equal(op.access, "authed", `${name}: the caller is the authenticated person`);
        assert.deepEqual(Object.keys(op.params ?? {}).filter((param) => /session/i.test(param)), [], `${name} takes no session`);
    }
    // The list is complete: every operation that changes /agent-packages is in it.
    const changing = OPERATIONS.filter((op) => String(op.path).startsWith("/agent-packages") && op.method !== "GET").map((op) => op.name);
    assert.deepEqual([...changing].sort(), [...PACKAGE_WRITES].sort());
    // No portal operation publishes (or finds) a canvas app.
    assert.deepEqual(OPERATIONS.filter((op) => /canvas[-_]?app/i.test(`${op.name} ${op.path}`)).map((op) => op.name), []);
});

function runtimeWith(transport) {
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.authz = { ...runtime.authz, enforce: false, adminScope: "unrestricted", systemVisibility: "read", defaultVisibility: "private" };
    runtime.transport = { recordAuthzAudit: async () => {}, ...transport };
    return runtime;
}

test("P-PKG2 a Run-as-me session id in a package call's parameters never reaches the transport: the actor is the signed-in person", async () => {
    const calls = [];
    const record = (name) => async (...args) => { calls.push([name, ...args]); return { ok: true }; };
    const runtime = runtimeWith(Object.fromEntries(PACKAGE_WRITES.map((name) => [name, record(name)])));
    const session = { sessionId: ME, originatingSessionId: ME };
    const user = { user: { provider: "dev", subject: "bob" } };
    const params = {
        uploadAgentPackage: { files: [{ path: "plugin.json", contentBase64: "e30=" }], scope: "user" },
        setAgentPackageScope: { name: "p", scope: "shared" },
        setAgentPackageEnabled: { name: "p", enabled: false },
        pinAgentPackageVersion: { name: "p", semver: "1.0.0" },
        deleteAgentPackage: { name: "p" },
        republishAgentPackageVersion: { name: "p", semver: "1.0.0", targetScope: "shared" },
        grantAgentPackageEditor: { name: "p", ...user },
        revokeAgentPackageEditor: { name: "p", ...user },
    };
    for (const name of PACKAGE_WRITES) {
        await runtime.call(name, { ...params[name], ...session }, alice);
        const call = calls.filter(([n]) => n === name);
        assert.equal(call.length, 1, `${name} reached the transport once`);
        const owner = call[0].find((arg) => arg && typeof arg === "object" && arg.provider === ALICE.provider && arg.subject === ALICE.subject);
        assert.ok(owner, `${name}: the transport got the signed-in person`);
        assert.doesNotMatch(JSON.stringify(call[0]), new RegExp(`"${ME}"`), `${name}: no session id reached the transport`);
    }
});
