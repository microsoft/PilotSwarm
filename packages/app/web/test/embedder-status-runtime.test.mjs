import test from "node:test";
import assert from "node:assert/strict";
import { PortalRuntime } from "../runtime.js";

const STATUS = {
    running: true,
    pending: 4,
    failed: { 1400: 2 },
    lastError: { code: 1401, label: "provider_auth_failed", at: "2026-12-16T00:00:00.000Z", detail: "401 Unauthorized: key rejected" },
};

async function statusAs(role) {
    const runtime = new PortalRuntime({ store: "sqlite::memory:", mode: "local" });
    runtime.start = async () => {};
    runtime.transport = { getFactsEmbedderStatus: async () => structuredClone(STATUS) };
    return runtime.call("getEmbedderStatus", {}, {
        principal: { provider: "dev", subject: `embedder-${role}` },
        authorization: { role },
    });
}

test("embedder status hides the provider error text from non-admins", async () => {
    const status = await statusAs("user");
    assert.equal(status.lastError.detail, null);
    assert.equal(status.lastError.code, 1401);
    assert.equal(status.lastError.label, "provider_auth_failed");
    assert.equal(status.pending, 4);
    assert.deepEqual(status.failed, { 1400: 2 });
});

for (const role of ["admin", "anonymous"]) {
    test(`embedder status keeps the provider error text for ${role}`, async () => {
        const status = await statusAs(role);
        assert.equal(status.lastError.detail, "401 Unauthorized: key rejected");
    });
}
