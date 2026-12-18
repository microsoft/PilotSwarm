/**
 * Row 10: canvas access to a parent or explicit ancestor needs verified ancestry and the same tree root and logical
 * identity on the trusted identity rows, for every writer. Messaging permission never widens it.
 *
 * Run: node --test test/unit/canvas-tree-binding.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createCanvasOperations } from "../../dist/canvas-operations.js";
import {
    registerIdentity, registerInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests, ambientProvider,
} from "../../dist/identity-registry.js";

const P = "pppppppp-0000-4000-8000-000000000001";
const C = "cccccccc-0000-4000-8000-000000000002";
const U = "uuuuuuuu-0000-4000-8000-000000000003";
const NOTHING_DRAWN = /nothing has been drawn in slot 1/;
const NOT_SAME = /is not in this session's tree under the same identity/;

function registry({ canMessage } = {}) {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "As Cluster", provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({ id: "x", label: "X", provider: ambientProvider(), policy: { sharing: "allowed" } });
    registerInteractionPolicy(() => "allow", { refusalCodes: ["EXAMPLE_REFUSED"], version: "test-1", ...(canMessage ? { canMessage } : {}) });
    sealIdentityRegistry({ env: {} });
}

/** P (root) -> C (child); U is unrelated. Identity rows: id and root per session, overridable. */
function ops(identities, writer = C) {
    const rows = {
        [P]: { sessionId: P, sessionKind: "agent", parentSessionId: null },
        [C]: { sessionId: C, sessionKind: "agent", parentSessionId: P },
        [U]: { sessionId: U, sessionKind: "agent", parentSessionId: null },
    };
    const catalog = {
        getSession: async (id) => rows[id] ?? null,
        getSessionIdentity: async (id) => {
            const row = identities[id];
            if (row instanceof Error) throw row;
            return row ?? null;
        },
        getSessionCanvases: async () => [],
        getSessionEventsBefore: async () => [],
    };
    return createCanvasOperations({ catalog, artifactStore: null, factStore: null, writerSessionId: writer, workerNodeId: undefined, agentIdentity: null, mode: "agent" });
}

const row = (identity, root) => ({ mode: "default", identity, provider: null, subject: null, rootSessionId: root });

test("a child reaches its parent's canvas when root and identity match (default and x trees)", async () => {
    registry();
    for (const id of ["default", "x"]) {
        const out = await ops({ [P]: row(id, P), [C]: row(id, P) }).showCanvas({ session_id: "parent" });
        assert.match(out.error, NOTHING_DRAWN, id);
        const explicit = await ops({ [P]: row(id, P), [C]: row(id, P) }).showCanvas({ session_id: P });
        assert.match(explicit.error, NOTHING_DRAWN, id);
    }
});

test("an unrelated session is refused, even when cross-tree messaging allows the pair", async () => {
    registry({ canMessage: () => true });
    const out = await ops({ [C]: row("default", P), [U]: row("default", U) }).showCanvas({ session_id: U });
    assert.match(out.error, /is not an ancestor of this session/);
});

test("an ancestor whose identity row names another root or another identity is refused", async () => {
    registry({ canMessage: () => true });
    for (const [label, parentRow] of [["other root", row("default", U)], ["other identity", row("x", P)]]) {
        const out = await ops({ [P]: parentRow, [C]: row("default", P) }).showCanvas({ session_id: "parent" });
        assert.match(out.error, NOT_SAME, label);
        assert.equal(out.code, "IDENTITY_CANVAS_FORBIDDEN", label);
    }
});

test("a missing or failed identity lookup, or an unregistered identity, refuses", async () => {
    registry();
    const cases = [
        ["writer lookup fails", { [P]: row("default", P), [C]: new Error("down") }],
        ["writer row missing", { [P]: row("default", P) }],
        ["writer identity unknown", { [P]: row("default", P), [C]: row("ghost", P) }],
        ["target identity unknown", { [P]: row("ghost", P), [C]: row("default", P) }],
    ];
    for (const [label, identities] of cases) {
        const out = await ops(identities).showCanvas({ session_id: "parent" });
        assert.ok(out.error && !NOTHING_DRAWN.test(out.error), `${label}: ${out.error}`);
    }
});
