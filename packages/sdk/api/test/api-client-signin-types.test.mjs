import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ApiClient, ApiError } from "../index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiIndexDts = path.resolve(__dirname, "../index.d.ts");
const tscBin = path.resolve(__dirname, "../../../../node_modules/typescript/bin/tsc");

function jsonResponse(payload, { status = 200 } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: String(status),
        json: async () => payload,
        body: { cancel: async () => {} },
    };
}

test("index.d.ts accepts getAccessToken and onUnauthorized with and without optional arguments, keeping void return compatibility", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-api-types-"));
    try {
        const entry = path.join(tmpDir, "check.ts");
        const relImport = path.relative(tmpDir, apiIndexDts).replace(/\.d\.ts$/, "").replaceAll("\\", "/");
        fs.writeFileSync(entry, `
import { ApiClient, ApiError, type AccessTokenRequest, type ApiClientOptions } from "${relImport}";

const events: string[] = [];

const optsEmptyVoid: ApiClientOptions = {
    apiUrl: "https://portal.example.com",
    getAccessToken: async () => "token",
    onUnauthorized: () => {},
};

// Existing callers whose zero-arg callback returns a non-void value (number / Promise) must stay valid.
const optsReturningNumber: ApiClientOptions = {
    apiUrl: "https://portal.example.com",
    getAccessToken: async () => null,
    onUnauthorized: () => events.push("unauthorized"),
};

const optsAsyncVoid: ApiClientOptions = {
    apiUrl: "https://portal.example.com",
    onUnauthorized: async () => { await Promise.resolve(); },
};

const optsWithTypedArgs: ApiClientOptions = {
    apiUrl: "https://portal.example.com",
    getAccessToken: async (request?: AccessTokenRequest) => (request?.forceRefresh ? "fresh" : "cached"),
    onUnauthorized: (resume?: () => void) => {
        resume?.();
    },
};

const optsWithDestructuredArg: ApiClientOptions = {
    apiUrl: "https://portal.example.com",
    getAccessToken: async ({ forceRefresh } = {}) => (forceRefresh ? "fresh" : null),
    onUnauthorized: (resume) => {
        if (resume) resume();
    },
};

const client = new ApiClient(optsWithTypedArgs);
const err = new ApiError("could not renew sign-in", {
    code: "UNAUTHORIZED",
    status: 401,
    signInRequired: true,
    requestSent: false,
});
const required: boolean | undefined = err.signInRequired;
const sent: boolean | undefined = err.requestSent;
void [optsEmptyVoid, optsReturningNumber, optsAsyncVoid, optsWithDestructuredArg, client, required, sent];
`, "utf8");
        execFileSync(process.execPath, [
            tscBin, "--noEmit", "--strict", "--target", "ES2022", "--module", "NodeNext",
            "--moduleResolution", "NodeNext", "--skipLibCheck", entry,
        ], { encoding: "utf8", stdio: "pipe" });
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("fetchResponse preserves signInRequired and sets requestSent: false on pre-request 401", async () => {
    const fetchCalls = [];
    let unauthorized = 0;
    const client = new ApiClient({
        apiUrl: "https://portal.example.com",
        getAccessToken: async () => {
            throw new ApiError("could not renew sign-in", { code: "UNAUTHORIZED", status: 401, signInRequired: true });
        },
        onUnauthorized: () => { unauthorized += 1; },
        fetchImpl: async (...args) => {
            fetchCalls.push(args);
            return jsonResponse({ ok: true });
        },
    });

    await assert.rejects(client.call("sendMessage", { sessionId: "s1", prompt: "hi" }), (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.code, "UNAUTHORIZED");
        assert.equal(error.status, 401);
        assert.equal(error.signInRequired, true);
        assert.equal(error.requestSent, false);
        return true;
    });
    assert.equal(fetchCalls.length, 0);
    assert.equal(unauthorized, 1);
    await client.stop();
});

test("fetchResponse preserves signInRequired and sets requestSent: true when forced renewal fails after server 401", async () => {
    const fetchCalls = [];
    const client = new ApiClient({
        apiUrl: "https://portal.example.com",
        getAccessToken: async (request) => {
            if (request?.forceRefresh) {
                throw new ApiError("could not renew sign-in", { code: "UNAUTHORIZED", status: 401, signInRequired: true });
            }
            return "stale-jwt";
        },
        onUnauthorized: () => {},
        fetchImpl: async (...args) => {
            fetchCalls.push(args);
            return jsonResponse({ ok: false, error: "Unauthorized" }, { status: 401 });
        },
    });

    await assert.rejects(client.call("sendMessage", { sessionId: "s1", prompt: "hi" }), (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.code, "UNAUTHORIZED");
        assert.equal(error.status, 401);
        assert.equal(error.signInRequired, true);
        assert.equal(error.requestSent, true);
        return true;
    });
    assert.equal(fetchCalls.length, 1);
    await client.stop();
});

test("fetchResponse leaves signInRequired unset for non-recoverable 401, dev tokens, and 403", async () => {
    const plain401 = new ApiClient({
        apiUrl: "https://portal.example.com",
        getAccessToken: async () => { throw new ApiError("nope", { code: "UNAUTHORIZED", status: 401 }); },
        onUnauthorized: () => {},
        fetchImpl: async () => assert.fail("no fetch expected"),
    });
    await assert.rejects(plain401.call("listSessions"), (error) => {
        assert.equal(error.status, 401);
        assert.equal(error.signInRequired, undefined);
        assert.equal(error.requestSent, false);
        return true;
    });

    const devToken = new ApiClient({
        apiUrl: "https://portal.example.com",
        getAccessToken: async () => "dev:alice",
        onUnauthorized: () => {},
        fetchImpl: async () => jsonResponse({ ok: false, error: "Unauthorized" }, { status: 401 }),
    });
    await assert.rejects(devToken.call("listSessions"), (error) => {
        assert.equal(error.status, 401);
        assert.equal(error.signInRequired, undefined);
        assert.equal(error.requestSent, true);
        return true;
    });

    const forbidden = new ApiClient({
        apiUrl: "https://portal.example.com",
        getAccessToken: async () => "valid-jwt",
        onUnauthorized: () => assert.fail("403 must not call onUnauthorized"),
        fetchImpl: async () => jsonResponse({ ok: false, error: "Forbidden" }, { status: 403 }),
    });
    await assert.rejects(forbidden.call("listSessions"), (error) => {
        assert.equal(error.status, 403);
        assert.equal(error.signInRequired, undefined);
        return true;
    });
});
