/**
 * Unit tests: resolveEffectiveSpawnOwner — the single lineage walk both spawn
 * paths (controlBridge.spawnAgent and the spawnChildSession activity) use to
 * decide which owner a spawned sub-agent inherits.
 *
 * Contract:
 *   - nearest ancestor WITH an owner wins (user attribution is preserved);
 *   - a SYSTEM ancestor (ownerless by design) maps to the SYSTEM user
 *     principal, so the child resolves the admin-stored System GHCP key
 *     through the ordinary per-owner path while staying a normal deletable
 *     session (it is NOT marked is_system);
 *   - a lineage that ends at a real root (no parent id) with no owner and no
 *     system ancestor, or depth exhaustion → null → child stays ownerless;
 *   - a row that names a parent is never a root: a lookup that throws refuses
 *     (IDENTITY_PARENT_UNAVAILABLE) and a row that is not there refuses
 *     (PARENT_DELETED). There is never a default (Andrew, 2026-12-18).
 *
 * Run: npx vitest run test/local/spawn-owner-resolution.test.js
 */

import { describe, it } from "vitest";
import { resolveEffectiveSpawnOwner, SYSTEM_USER_PRINCIPAL } from "../../src/cms.ts";
import { assert, assertEqual } from "../helpers/assertions.js";

const USER = { provider: "entra", subject: "user-1", email: "u1@example.com", displayName: "User One" };

function catalogOf(rows) {
    return async (sessionId) => rows[sessionId] ?? null;
}

async function refusal(call) {
    try {
        await call();
    } catch (error) {
        return error;
    }
    return null;
}

describe("resolveEffectiveSpawnOwner", () => {
    it("a user-owned parent yields that user", async () => {
        const owner = await resolveEffectiveSpawnOwner(catalogOf({
            parent: { owner: USER, isSystem: false, parentSessionId: null },
        }), "parent");
        assertEqual(owner?.provider, "entra");
        assertEqual(owner?.subject, "user-1");
        assertEqual(owner?.email, "u1@example.com", "owner contact fields carried through");
    });

    it("a SYSTEM parent yields the SYSTEM user principal (not a system flag)", async () => {
        const owner = await resolveEffectiveSpawnOwner(catalogOf({
            parent: { owner: null, isSystem: true, parentSessionId: "root" },
        }), "parent");
        assertEqual(owner?.provider, SYSTEM_USER_PRINCIPAL.provider);
        assertEqual(owner?.subject, SYSTEM_USER_PRINCIPAL.subject);
    });

    it("walks past an ownerless non-system parent to an owned grandparent", async () => {
        const owner = await resolveEffectiveSpawnOwner(catalogOf({
            parent: { owner: null, isSystem: false, parentSessionId: "grandparent" },
            grandparent: { owner: USER, isSystem: false, parentSessionId: null },
        }), "parent");
        assertEqual(owner?.subject, "user-1", "nearest owned ancestor wins");
    });

    it("walks past an ownerless non-system parent to a SYSTEM grandparent", async () => {
        const owner = await resolveEffectiveSpawnOwner(catalogOf({
            parent: { owner: null, isSystem: false, parentSessionId: "facts-manager" },
            "facts-manager": { owner: null, isSystem: true, parentSessionId: "pilotswarm-root" },
        }), "parent");
        assertEqual(owner?.provider, "system", "grandchild of a system agent still inherits the System user");
        assertEqual(owner?.subject, "system");
    });

    it("an ancestor's explicit owner wins over its own system flag", async () => {
        // Defensive: rows should never be owned AND system, but if one is,
        // the concrete owner is the more specific credential identity.
        const owner = await resolveEffectiveSpawnOwner(catalogOf({
            parent: { owner: USER, isSystem: true, parentSessionId: null },
        }), "parent");
        assertEqual(owner?.subject, "user-1", "explicit owner outranks the system mapping");
    });

    it("an ownerless lineage that ends at a real root (no parent id) yields null", async () => {
        const owner = await resolveEffectiveSpawnOwner(catalogOf({
            parent: { owner: null, isSystem: false, parentSessionId: "root" },
            root: { owner: null, isSystem: false, parentSessionId: null },
        }), "parent");
        assertEqual(owner, null, "only a row with no parent id ends the walk");
    });

    it("a missing ancestor row refuses (PARENT_DELETED): the child is never a root", async () => {
        const error = await refusal(() => resolveEffectiveSpawnOwner(catalogOf({
            parent: { owner: null, isSystem: false, parentSessionId: "gone" },
        }), "parent"));
        assertEqual(error?.code, "PARENT_DELETED", "a parent id with no row is not a root");
    });

    it("a missing start row refuses (PARENT_DELETED)", async () => {
        const error = await refusal(() => resolveEffectiveSpawnOwner(catalogOf({}), "nope"));
        assertEqual(error?.code, "PARENT_DELETED");
    });

    it("yields null when the start id is empty", async () => {
        assertEqual(await resolveEffectiveSpawnOwner(catalogOf({}), null), null);
        assertEqual(await resolveEffectiveSpawnOwner(catalogOf({}), undefined), null);
    });

    it("a throwing lookup refuses (IDENTITY_PARENT_UNAVAILABLE), without the catalog's text", async () => {
        const error = await refusal(() => resolveEffectiveSpawnOwner(async () => { throw new Error("cms down 4e1"); }, "parent"));
        assertEqual(error?.code, "IDENTITY_PARENT_UNAVAILABLE", "a failed lookup must not read as no owner");
        assert(!String(error?.message).includes("cms down 4e1"), "the catalog's error text is not shown");
    });

    it("a throwing lookup of a grandparent refuses too", async () => {
        const error = await refusal(() => resolveEffectiveSpawnOwner(async (id) => {
            if (id === "parent") return { owner: null, isSystem: false, parentSessionId: "grandparent" };
            throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
        }, "parent"));
        assertEqual(error?.code, "IDENTITY_PARENT_UNAVAILABLE");
        assertEqual(error?.retryable, true, "a transient failure may be retried");
    });

    it("caps the walk at maxDepth on deep ownerless chains", async () => {
        const rows = {};
        for (let i = 0; i < 12; i++) {
            rows[`n${i}`] = { owner: null, isSystem: false, parentSessionId: `n${i + 1}` };
        }
        rows.n12 = { owner: USER, isSystem: false, parentSessionId: null };
        const capped = await resolveEffectiveSpawnOwner(catalogOf(rows), "n0", 8);
        assertEqual(capped, null, "owner beyond maxDepth is not reached");
        const deep = await resolveEffectiveSpawnOwner(catalogOf(rows), "n0", 20);
        assertEqual(deep?.subject, "user-1", "raising maxDepth reaches it (cap works, not a bug)");
    });

    it("ignores malformed owners (missing subject) and keeps walking", async () => {
        const owner = await resolveEffectiveSpawnOwner(catalogOf({
            parent: { owner: { provider: "entra" }, isSystem: false, parentSessionId: "sys" },
            sys: { owner: null, isSystem: true, parentSessionId: null },
        }), "parent");
        assertEqual(owner?.provider, "system", "half-formed owner is not a credential identity");
    });

    it("returns a copy of the SYSTEM principal, not the shared constant", async () => {
        const owner = await resolveEffectiveSpawnOwner(catalogOf({
            parent: { owner: null, isSystem: true, parentSessionId: null },
        }), "parent");
        assert(owner !== SYSTEM_USER_PRINCIPAL, "mutating the result must not corrupt the shared constant");
    });
});
