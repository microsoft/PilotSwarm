/**
 * REQ16 section M: a static or shared Web API connection asks the server to treat it as no signed-in person. The
 * ApiClient's nonPersonal option sends x-pilotswarm-non-personal: 1 on every HTTP request; without it nothing is sent.
 * The web clients built from options pass it through.
 *
 * Run: node --test packages/sdk/api/test/api-client-non-personal.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { ApiClient, NON_PERSONAL_HEADER } from "../src/api-client.js";
import { createApiClientFromOptions } from "../../dist/web/api-connection.js";

function capturing() {
    const seen = [];
    const fetchImpl = async (url, init) => {
        seen.push({ url, headers: { ...(init?.headers || {}) } });
        return new Response(JSON.stringify({ ok: true, identities: [] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    return { seen, fetchImpl };
}

test("REQ16-M1 nonPersonal sends x-pilotswarm-non-personal: 1 on every request, next to the bearer", async () => {
    assert.equal(NON_PERSONAL_HEADER, "x-pilotswarm-non-personal");
    const { seen, fetchImpl } = capturing();
    const api = new ApiClient({ apiUrl: "http://portal.invalid", getAccessToken: async () => "tok", fetchImpl, nonPersonal: true });
    await api.call("listBindableIdentities", {});
    await api.getAuthContext();
    await api.call("createSession", { identityId: "default" });
    assert.equal(seen.length, 3);
    for (const { headers } of seen) {
        assert.equal(headers[NON_PERSONAL_HEADER], "1");
        assert.equal(headers.authorization, "Bearer tok");
    }
});

test("REQ16-M1 without nonPersonal, or with a non-true value, no such header is sent", async () => {
    for (const nonPersonal of [undefined, false, "true", 1]) {
        const { seen, fetchImpl } = capturing();
        const api = new ApiClient({ apiUrl: "http://portal.invalid", getAccessToken: async () => "tok", fetchImpl, nonPersonal });
        await api.call("listBindableIdentities", {});
        assert.equal(Object.hasOwn(seen[0].headers, NON_PERSONAL_HEADER), false, JSON.stringify(nonPersonal));
    }
});

test("REQ16-M1 a web client built from options passes nonPersonal to its ApiClient", async () => {
    const { seen, fetchImpl } = capturing();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
        await createApiClientFromOptions({ apiUrl: "http://portal.invalid", nonPersonal: true }).call("listBindableIdentities", {});
        await createApiClientFromOptions({ apiUrl: "http://portal.invalid" }).call("listBindableIdentities", {});
    } finally { globalThis.fetch = originalFetch; }
    assert.equal(seen[0].headers[NON_PERSONAL_HEADER], "1");
    assert.equal(Object.hasOwn(seen[1].headers, NON_PERSONAL_HEADER), false);
});

test("REQ16 Finding 1: nonPersonal may decide per request; a throwing decision counts as non-personal", async () => {
    let personal = true;
    const { seen, fetchImpl } = capturing();
    const api = new ApiClient({ apiUrl: "http://portal.invalid", getAccessToken: async () => "tok", fetchImpl, nonPersonal: async () => !personal });
    await api.call("listBindableIdentities", {});
    personal = false;
    await api.call("listBindableIdentities", {});
    const throwing = new ApiClient({ apiUrl: "http://portal.invalid", getAccessToken: async () => "tok", fetchImpl, nonPersonal: () => { throw new Error("cache unreadable"); } });
    await throwing.call("listBindableIdentities", {});
    assert.equal(Object.hasOwn(seen[0].headers, NON_PERSONAL_HEADER), false);
    assert.equal(seen[1].headers[NON_PERSONAL_HEADER], "1");
    assert.equal(seen[2].headers[NON_PERSONAL_HEADER], "1");
});
