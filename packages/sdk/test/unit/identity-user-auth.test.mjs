/**
 * The user-auth step for identity sessions (failing-first).
 *
 * Every surface that reaches an identity session without the person's own
 * login (the hosted HTTP MCP transport now, a per-tree stdio-to-HTTP adapter
 * later) calls authenticateIdentityUser. In this version user auth does not exist: it
 * always refuses with USER_AUTH_NOT_IMPLEMENTED, whatever the request carries,
 * and never falls back to a service identity.
 *
 * Run: node --test test/unit/identity-user-auth.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";

// Loaded inside the tests, so a missing module fails each case on its own.
const load = () => import("../../dist/identity-user-auth.js");
const MESSAGE = "USER_AUTH_NOT_IMPLEMENTED: user auth not yet implemented";

test("authenticateIdentityUser always refuses with USER_AUTH_NOT_IMPLEMENTED in this version", async () => {
    const { authenticateIdentityUser, USER_AUTH_NOT_IMPLEMENTED } = await load();
    assert.equal(USER_AUTH_NOT_IMPLEMENTED, "USER_AUTH_NOT_IMPLEMENTED");
    for (const surface of ["http-mcp", "stdio-adapter"]) {
        for (const authorization of [undefined, null, "", "Bearer shared-key", "Bearer eyJhbGciOi.user.token"]) {
            const result = await authenticateIdentityUser({ surface, authorization, treeId: "t-1", sessionId: "s-1", operation: "send_message" });
            assert.deepEqual(result, { ok: false, code: "USER_AUTH_NOT_IMPLEMENTED", message: MESSAGE }, `${surface} ${String(authorization)}`);
            assert.equal("principal" in result, false, "no principal, never a service identity");
        }
    }
});

test("the refusal names nothing about the request", async () => {
    const { authenticateIdentityUser } = await load();
    const a = await authenticateIdentityUser({ surface: "http-mcp", authorization: "Bearer secret-a", sessionId: "11111111-1111-1111-1111-111111111111", operation: "get_session_detail" });
    const b = await authenticateIdentityUser({ surface: "http-mcp", sessionId: null, operation: "create_session" });
    assert.equal(JSON.stringify(a), JSON.stringify(b));
    assert.equal(JSON.stringify(a).includes("secret-a"), false);
});

test("UserAuthNotImplementedError carries the same code and message", async () => {
    const { UserAuthNotImplementedError, USER_AUTH_NOT_IMPLEMENTED } = await load();
    const err = new UserAuthNotImplementedError();
    assert.ok(err instanceof Error);
    assert.equal(err.code, USER_AUTH_NOT_IMPLEMENTED);
    assert.equal(err.message, MESSAGE);
});

test("the SDK index exports the user-auth step", async () => {
    const sdk = await import("../../dist/index.js");
    assert.equal(typeof sdk.authenticateIdentityUser, "function");
    assert.equal(sdk.USER_AUTH_NOT_IMPLEMENTED, "USER_AUTH_NOT_IMPLEMENTED");
    assert.equal(sdk.USER_AUTH_NOT_IMPLEMENTED_MESSAGE, MESSAGE);
});
