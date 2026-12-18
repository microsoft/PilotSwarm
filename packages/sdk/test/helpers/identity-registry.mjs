// Test-only identity-registry set-up (never exported from src/index.ts or the package exports).
//
// The sealed identity registry decides whether Run-as-me exists: { default } when the deployment registers nothing,
// { default, user } when it registers user (registerUserIdentity). A suite that needs Run-as-me calls
// useRunAsMeRegistry() once at the top (a per-file set-up line); a test that switches mid-way calls
// useRunAsMeRegistry(on) again; one test that needs the other registry switches with
// identityRegistryFor(t, runAsMe) or withIdentityRegistry(runAsMe, fn). defaultIdentityFakes() makes a fake catalog or
// transport without the identity API answer "default" for every session, and refuses a base that already has it.
import {
    registerUserIdentity, resetIdentityRegistryForTests, sealIdentityRegistry, identityRegistry, declareToolIdentity,
    declaredToolIdentities, validateToolIdentityDeclarations,
} from "../../dist/identity-registry.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";

let runAsMe = false;

function install(on) {
    resetIdentityRegistryForTests();
    if (on) registerUserIdentity();
}

/**
 * From now on this process's registry is { default, user } (`on`, the default) or { default }; it is sealed lazily, at
 * its first read, as in production.
 */
export function useRunAsMeRegistry(on = true) {
    runAsMe = on;
    install(on);
}

/** The registry { default, user } (`on`) or { default } for the rest of test `t`, sealed now; restored after it. */
export function identityRegistryFor(t, on) {
    const before = runAsMe;
    install(on);
    const sealed = sealIdentityRegistry();
    t.after(() => install(before));
    return sealed;
}

/** Runs `fn` under the registry { default, user } (`on`) or { default }, then restores this process's registry. */
export function withIdentityRegistry(on, fn) {
    const before = runAsMe;
    install(on);
    sealIdentityRegistry();
    let result;
    try { result = fn(); } catch (error) { install(before); throw error; }
    if (result && typeof result.then === "function") return result.finally(() => install(before));
    install(before);
    return result;
}

const IDENTITY_API = ["getSessionIdentity", "getSessionIdentities"];

/**
 * `base` (a fake catalog or transport with no identity API) answering the default identity for every session: mode
 * "default", no provider or subject, rooted at the session itself. Throws when `base` already has the identity API: its
 * own answers stand and are never wrapped.
 */
export function defaultIdentityFakes(base) {
    if (!base || typeof base !== "object") throw new TypeError("defaultIdentityFakes needs an object");
    const has = IDENTITY_API.filter((name) => name in base);
    if (has.length) throw new Error(`defaultIdentityFakes: the base already has the identity API (${has.join(", ")})`);
    const answer = (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default" });
    base.getSessionIdentity = async (id) => answer(id);
    base.getSessionIdentities = async (ids) => new Map([...ids].map((id) => [id, answer(id)]));
    return base;
}

/**
 * Explicit Run-as-me tool access, as a deployment declares it (WO-TOOL-DECL: an omission admits the default identity
 * only). On the current registry, which must list `user`: every built-in callable from default and user (built-ins run
 * as default; the Copilot CLI built-ins included); each of `tools` callable from both and run as the caller; each of
 * `stampTools` callable from both and run as default through the explicit (user, default) pair; each MCP server of
 * `mcpServers` callable from both and run as the caller. Validated as the worker validates at startup.
 */
export function declareRunAsMeToolAccess({ tools = [], stampTools = [], mcpServers = [] } = {}) {
    const registry = identityRegistry();
    if (!registry.get("user")) throw new Error("declareRunAsMeToolAccess needs the { default, user } registry");
    for (const name of tools) declareToolIdentity(`tool:${name}`, { callableFrom: ["default", "user"], runAs: "inherit" });
    for (const name of stampTools) {
        declareToolIdentity(`tool:${name}`, { callableFrom: ["default", "user"], runAs: "default", allowedPairs: [["user", "default"]] });
    }
    for (const server of mcpServers) declareToolIdentity(`mcp:${server}`, { callableFrom: ["default", "user"], runAs: "inherit" });
    const known = [...declaredToolIdentities().keys()];
    const named = (origin) => known.filter((key) => key.startsWith(`${origin}:`)).map((key) => key.slice(origin.length + 1));
    const builtins = [...new Set([...named("builtin"), ...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])];
    validateToolIdentityDeclarations({
        builtins, tools: named("tool"), mcpServers: named("mcp"),
        toolScopeOverrides: Object.fromEntries(builtins.map((name) => [name, ["default", "user"]])),
    });
}
