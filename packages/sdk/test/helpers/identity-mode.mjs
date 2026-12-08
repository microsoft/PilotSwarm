// PILOTSWARM_TEST_IDENTITY_MODE=1 re-runs a normal suite in Run-as-me mode, with no test edit:
//   PILOTSWARM_TEST_IDENTITY_MODE=1 node --import ./test/helpers/identity-mode.mjs --test <suite>
// Every session the suite's SessionManager builds is a Run-as-me session of one principal in one tree. When the
// suite's catalog has no identity lookup, one is added that reports that principal; the suite's own rows still
// decide parentage. A difference from the normal run must be explained by an IDENTITY_DENIED_TOOLS entry, or by the
// identity runtime failing closed: a fixture catalog with no tree rows or no Workflow store, or an MCP server or
// CLI-native tool (stamp: no user-token path).
import { fixtureKeyProviderEnv } from "../support/identity-token-fixture.mjs";

export const IDENTITY_MODE = process.env.PILOTSWARM_TEST_IDENTITY_MODE === "1";
export const IDENTITY_MODE_PRINCIPAL = Object.freeze({ provider: "test", subject: "identity-mode-owner" });

if (IDENTITY_MODE) {
    Object.assign(process.env, { PILOTSWARM_IDENTITY_SESSIONS: "1", ...fixtureKeyProviderEnv() });
    const { SessionManager } = await import("../../dist/session-manager.js");
    const proto = SessionManager.prototype;
    const rootOf = async (catalog, id) => {
        let current = id;
        for (let hops = 0; hops < 64; hops++) {
            const row = await catalog?.getSession?.(current).catch(() => null);
            const parent = row?.parentSessionId;
            if (!parent) return current;
            current = parent;
        }
        return current;
    };
    const identityOf = (catalog) => async (id) => ({ mode: "user", ...IDENTITY_MODE_PRINCIPAL, rootSessionId: await rootOf(catalog, id) });
    const asIdentity = (manager) => {
        const catalog = manager.sessionCatalog;
        if (catalog && typeof catalog.getSessionIdentity !== "function") catalog.getSessionIdentity = identityOf(catalog);
    };
    const original = proto._identityModeOf;
    proto._identityModeOf = async function (sessionId) {
        asIdentity(this);
        const mode = await original.call(this, sessionId).catch(() => null);
        this.sessionIdentityModes.set(sessionId, "user");
        return mode === "user" || mode === "managed" || mode === null ? "user" : mode;
    };
    const getOrCreate = proto._getOrCreateUnlocked;
    proto._getOrCreateUnlocked = function (sessionId, ...rest) {
        asIdentity(this);
        this.sessionIdentityModes.set(sessionId, "user");
        return getOrCreate.call(this, sessionId, ...rest);
    };
}
