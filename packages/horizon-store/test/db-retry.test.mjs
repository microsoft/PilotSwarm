import { test } from "vitest";
import assert from "node:assert/strict";

import { isTransientDbError } from "../dist/src/db-retry.js";

test("ECONNABORTED is classified as a transient connection setup failure", () => {
    assert.equal(isTransientDbError({ code: "ECONNABORTED", message: "connect ECONNABORTED 57.154.11.47:5432" }), true);
});

test("ordinary SQL errors are not transient", () => {
    assert.equal(isTransientDbError({ code: "23505", message: "duplicate key value violates unique constraint" }), false);
});

test("database-side embedding failures are never transient, even when they quote a network error", () => {
    const message = "error sending request for url (https://embeddings.invalid/...): connection reset (ECONNRESET)";
    assert.equal(isTransientDbError({ code: "XX000", message }), false, "ai.embed provider errors");
    assert.equal(isTransientDbError({ code: "HZE01", message: `query embedding failed: ${message}` }), false,
        "managed query embedding failures");
    assert.equal(isTransientDbError({ code: "57014", message: "canceling statement due to statement timeout" }), false,
        "a statement timeout is not re-run");
    assert.equal(isTransientDbError({ message }), true, "the same text from the driver is still a connection error");
});
