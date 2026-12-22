// PILOTSWARM_TEST_IDENTITY_MODE=1 re-runs a normal suite in Run-as-me mode, with no test edit:
//   PILOTSWARM_TEST_IDENTITY_MODE=1 node --import ./test/helpers/identity-mode.mjs --test <suite>
// When the suite's catalog has no identity lookup, every session its SessionManager builds is a Run-as-me session of
// one principal in one tree (identityFixture does the same for a fixture catalog); the suite's own rows still decide
// parentage. A suite that declares its own lookup is already an identity suite, and its answers stand. A difference from the normal run must be explained by an IDENTITY_DENIED_TOOLS entry or a feature the "user" identity declares off, or by the
// identity runtime failing closed: a fixture catalog with no tree rows or no Workflow store, or an MCP server or
// CLI-native tool (stamp: no user-token path).
import { fixtureKeyProviderEnv } from "../support/identity-token-fixture.mjs";

export const IDENTITY_MODE = process.env.PILOTSWARM_TEST_IDENTITY_MODE === "1";
export const IDENTITY_MODE_PRINCIPAL = Object.freeze({ provider: "test", subject: "identity-mode-owner" });

/** The root of `id` by the catalog's own parent rows. */
async function rootOf(catalog, id) {
    let current = id;
    for (let hops = 0; hops < 64; hops++) {
        const row = await catalog?.getSession?.(current).catch(() => null);
        const parent = row?.parentSessionId;
        if (!parent) return current;
        current = parent;
    }
    return current;
}
const INJECTED = Symbol("identity-mode lookup");
const DECLARED_NONE = Symbol("identity-mode: catalog declares no lookup");
/** A catalog with no lookup that a test needs as such (identityFixture and the manager hook leave it alone). */
const injectable = (catalog) => catalog && typeof catalog.getSessionIdentity !== "function" && !catalog[DECLARED_NONE];
const identityOf = (catalog) => async (id) => ({ mode: "user", ...IDENTITY_MODE_PRINCIPAL, rootSessionId: await rootOf(catalog, id), identity: "user", binding: "owner-token-broker" });

/**
 * A fixture catalog with the identity lookup every production catalog has. In identity mode a catalog with no lookup
 * gets one that reports the one principal, rooted by the fixture's own parent rows; the normal run is unchanged.
 * A suite that declares its own lookup keeps it.
 */
export function identityFixture(catalog) {
    if (IDENTITY_MODE && injectable(catalog)) {
        catalog.getSessionIdentity = identityOf(catalog);
        catalog.getSessionIdentity[INJECTED] = true;
    }
    return catalog;
}

class IdentityDeniedReached extends Error {}

/**
 * A suite's operation that runs a tool on IDENTITY_DENIED_TOOLS, or a tool whose feature the "user" identity declares off
 * (canvas_kv with policy.features.canvasKv false). In identity mode every call must return the classifier's refusal for that route, unchanged; the test then ends there as passed (see identityTest).
 * A tool whose feature is on (the default) runs as in the normal run. The normal run is unchanged.
 */
export function expectIdentityDenied(tool, operation) {
    if (!IDENTITY_MODE) return operation;
    return async (...args) => {
        const { identityRouteRefusal, identityToolRoute } = await import("../../dist/identity-tool-policy.js");
        const { registeredIdentityFeatures } = await import("../../dist/identity-features.js");
        const settings = registeredIdentityFeatures("user");
        const route = identityToolRoute(tool, "root", { canvas: true, facts: settings.facts === "on", canvasKv: settings.canvasKv, canvasApps: settings.canvasApps, workflows: true, delegatedApp: true });
        if (route === "run") return operation(...args);
        const expected = identityRouteRefusal(tool, route);
        const { deepStrictEqual } = await import("node:assert/strict");
        deepStrictEqual(await operation(...args), { error: expected.message, code: expected.code }, `${tool}: the deny-list refusal`);
        throw new IdentityDeniedReached(tool);
    };
}

/** node:test's test(), where a test that reached a denied tool (expectIdentityDenied) passes at that point. */
export function identityTest(test) {
    if (!IDENTITY_MODE) return test;
    return (name, ...rest) => {
        const fn = rest.pop();
        return test(name, ...rest, async (t) => {
            try { await fn(t); } catch (err) { if (!(err instanceof IdentityDeniedReached)) throw err; }
        });
    };
}

/**
 * A session with no tool limit. Normal mode: no availableTools, so every tool, CLI-native ones too. Identity mode:
 * availableTools is exactly its declared tools, which hold no IDENTITY_DENIED_TOOLS entry; the CLI-native tools are
 * left out because they are stamp (no user-token path).
 */
export async function assertUnlimitedOffer(assert, config) {
    if (!IDENTITY_MODE) {
        assert.equal(Object.hasOwn(config, "availableTools"), false, "a session without a limit names no availableTools");
        return;
    }
    const { isIdentityDeniedTool } = await import("../../dist/identity-tool-policy.js");
    const declared = config.tools.map((tool) => tool.name);
    assert.deepEqual([...config.availableTools].sort(), [...declared].sort(), "identity mode: availableTools is the declared tools");
    assert.deepEqual(declared.filter(isIdentityDeniedTool), [], "identity mode: no denied tool is declared");
}

/**
 * MCP servers use stamp credentials, so an identity session is offered none and every MCP permission request is refused
 * with the classifier's stamp refusal naming the tool. Normal mode: returns false and the suite checks its own MCP
 * behaviour. Identity mode: asserts that and returns true.
 */
export async function identityRefusesMcp(assert, config, requests, invocation) {
    if (!IDENTITY_MODE) return false;
    const { identityRouteRefusal } = await import("../../dist/identity-tool-policy.js");
    assert.equal(config.mcpServers, undefined, "identity mode: no MCP server is offered");
    for (const request of requests) {
        const refusal = identityRouteRefusal(`mcp:${request.serverName}-${request.toolName}`, "refuse-stamp");
        assert.deepEqual(await config.onPermissionRequest(request, invocation),
            { kind: "reject", feedback: `${refusal.code}: ${refusal.message}` }, `identity mode refuses ${request.toolName}`);
    }
    return true;
}

/**
 * A canvas target whose ancestor has no catalog row. Normal mode accepts it; identity mode fails closed (the owner cannot
 * be checked), with canvasUnverifiedSessionRefusal.
 */
export async function missingRowTarget(id, accepted) {
    if (!IDENTITY_MODE) return accepted;
    const { canvasUnverifiedSessionRefusal } = await import("../../dist/canvas-operations.js");
    return { error: canvasUnverifiedSessionRefusal(id) };
}

/**
 * A catalog that, by the test's design, cannot report identities (it tests that the runtime fails closed on it). The
 * harness gives it no lookup, so the test sees what production sees with such a catalog. Both runs are the same.
 */
export function declaresNoIdentityLookup(catalog) {
    catalog[DECLARED_NONE] = true;
    return catalog;
}

/**
 * Runs fn as a deployment with identity sessions off (PILOTSWARM_IDENTITY_SESSIONS unset): a test of the
 * pre-identity behaviour states that deployment, since identity mode turns the flag on. Restores the flag after.
 */
export async function withoutIdentitySessions(fn) {
    const saved = process.env.PILOTSWARM_IDENTITY_SESSIONS;
    delete process.env.PILOTSWARM_IDENTITY_SESSIONS;
    try { return await fn(); } finally { if (saved === undefined) delete process.env.PILOTSWARM_IDENTITY_SESSIONS; else process.env.PILOTSWARM_IDENTITY_SESSIONS = saved; }
}

/** MCP servers are stamp-class: identity mode offers none, so an MCP-only change changes nothing offered. */
export const MCP_OFFERED = !IDENTITY_MODE;

/** Normal mode: each named server has the url (undefined: not offered). Identity mode: no MCP server at all. */
export function assertOfferedMcp(assert, sdkConfig, expected, manager) {
    if (IDENTITY_MODE) {
        assert.equal(sdkConfig.mcpServers, undefined, "identity mode: no MCP server is offered (stamp class)");
        return;
    }
    // An HTTP server reaches the CLI as a gate endpoint; the manager tells which upstream binding it stands for.
    const upstream = (cfg) => (cfg ? manager?.describeMcpLaunch?.(cfg)?.url ?? cfg.url : undefined);
    for (const [name, url] of Object.entries(expected)) assert.equal(upstream(sdkConfig.mcpServers?.[name]), url, `MCP server ${name}`);
}

/**
 * A Workflow script tool session (a workflowTools binding). Normal mode opens it. Identity mode refuses it: a
 * Run-as-me script runs only in the sandbox, with brokered tools, and never opens an SDK tool session.
 */
export async function openWorkflowToolSession(assert, open) {
    if (!IDENTITY_MODE) return open();
    await assert.rejects(open(), { code: "IDENTITY_SESSION_DENIED" }, "identity mode: a script tool session is refused");
    return null;
}

/**
 * A session config with no workspace. Normal mode sets no file-hook key. Identity mode always sets
 * enableFileHooks: false (an identity session runs no file hook).
 */
export function assertFileHooksDefault(assert, sdkConfig) {
    if (IDENTITY_MODE) assert.equal(sdkConfig.enableFileHooks, false, "identity mode: file hooks are off");
    else assert.equal("enableFileHooks" in sdkConfig, false);
}

if (IDENTITY_MODE) {
    Object.assign(process.env, { PILOTSWARM_IDENTITY_SESSIONS: "1", ...fixtureKeyProviderEnv() });
    const { SessionManager } = await import("../../dist/session-manager.js");
    const proto = SessionManager.prototype;
    // A suite that declares its own identity lookup (managed, regular or user rows, or a lookup that fails) is
    // already an identity suite: its answers stand. Only a suite with no lookup is turned into one principal's tree.
    const asIdentity = (manager) => {
        const catalog = manager.sessionCatalog;
        if (injectable(catalog)) {
            catalog.getSessionIdentity = identityOf(catalog);
            catalog.getSessionIdentity[INJECTED] = true;
        }
        return !catalog || Boolean(catalog.getSessionIdentity?.[INJECTED]);
    };
    const original = proto._identityModeOf;
    proto._identityModeOf = async function (sessionId) {
        if (!asIdentity(this)) return original.call(this, sessionId);
        const mode = await original.call(this, sessionId).catch(() => null);
        this.sessionIdentityModes.set(sessionId, "user");
        return mode === "user" || mode === "managed" || mode === null ? "user" : mode;
    };
    const getOrCreate = proto._getOrCreateUnlocked;
    proto._getOrCreateUnlocked = function (sessionId, ...rest) {
        if (asIdentity(this)) this.sessionIdentityModes.set(sessionId, "user");
        return getOrCreate.call(this, sessionId, ...rest);
    };
}
