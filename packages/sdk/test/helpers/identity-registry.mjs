// Test-only identity-registry set-up (never exported from src/index.ts or the package exports).
//
// The sealed identity registry decides whether Run-as-me exists: { default } when the deployment registers nothing,
// { default, user } when it registers an owner-bound "user" with registerIdentity() (registerRunAsMeIdentities()). A
// suite that needs Run-as-me calls useRunAsMeRegistry() once at the top (a per-file set-up line); a test that switches
// mid-way calls useRunAsMeRegistry(on) again; one test that needs the other registry switches with
// identityRegistryFor(t, runAsMe) or withIdentityRegistry(runAsMe, fn). defaultIdentityFakes() makes a fake catalog or
// transport without the identity API answer "default" for every session, and refuses a base that already has it.
import {
    registerIdentity, registerInteractionPolicy, ambientProvider, ownerTokenBrokerProvider,
    resetIdentityRegistryForTests, sealIdentityRegistry, identityRegistry, declareToolIdentity, declareMcpToolIdentities,
    declaredToolIdentities, declaredToolIdentityBindings, validateToolIdentityDeclarations, admitIdentityRoot,
    publishMcpToolPolicy, mcpTransportBindingOf, rootIdentityBinding,
} from "../../dist/identity-registry.js";
import { identityPlatformRefusal } from "../../dist/identity-base.js";
import { legacyIdentityPins } from "../../dist/identity-sessions.js";
import { sessionInteractionPermits } from "../../dist/user-session-settings.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";

/**
 * The { default, user } registry as an ordinary deployment registers it: the ambient default, an owner-bound "user" on
 * the owner-token broker (bindable by a signed-in person when the platform keeps tokens apart), and an interaction rule
 * equal to the old built-in one (two default sessions, or one owner's own tree, always; anything else only when
 * `interaction` is open, the default). `userFeatures` is the "user" identity's declared policy.features (absent: none);
 * `userSession` its declared policy.session block (absent: the legacy contract, 3a-2).
 */
let interactionOverride = null;

/**
 * Test only: the interaction the registered rule uses from now on, whatever the registration said (null: the
 * registration's). It replaces the retired process-wide interaction setting a test could switch between decisions.
 */
export function setRunAsMeInteraction(value) {
    interactionOverride = value ?? null;
}

export function registerRunAsMeIdentities({ defaultLabel = "Default", userFeatures, userSession, interaction = "open" } = {}) {
    registerIdentity({ id: "default", label: defaultLabel, provider: ambientProvider(), default: true, policy: { sharing: "allowed" } });
    registerIdentity({
        id: "user", label: "Run as me", provider: ownerTokenBrokerProvider(),
        policy: {
            ownerBound: true, sharing: "private",
            ...(userFeatures ? { features: userFeatures } : {}),
            ...(userSession ? { session: userSession } : {}),
            canBind: (principal) => identityPlatformRefusal(process.env) === null
                && typeof principal?.provider === "string" && principal.provider.trim() !== ""
                && typeof principal?.subject === "string" && principal.subject.trim() !== "",
        },
    });
    const asParty = (party) => party.ownerBound
        ? { identityMode: "user", identity: party.principal ?? null, rootSessionId: party.rootSessionId }
        : { identityMode: "default" };
    registerInteractionPolicy(
        (caller, target) => (sessionInteractionPermits(asParty(caller), asParty(target), { interaction: interactionOverride ?? interaction })
            ? "allow" : { refuse: "IDENTITY_INTERACTION_REFUSED" }),
        { refusalCodes: ["IDENTITY_INTERACTION_REFUSED"], version: "test-run-as-me-v1" },
    );
}

let runAsMe = false;
let runAsMeOptions = {};

function install(on, options = {}) {
    resetIdentityRegistryForTests();
    if (on) registerRunAsMeIdentities(options);
}

/**
 * From now on this process's registry is { default, user } (`on`, the default) or { default }; it is sealed lazily, at
 * its first read, as in production. `options` are registerRunAsMeIdentities()'s (the user identity's features, the rule's
 * interaction); left out, the file's current options stay (a file sets them once, at the top).
 */
export function useRunAsMeRegistry(on = true, options = runAsMeOptions) {
    runAsMe = on;
    runAsMeOptions = options;
    install(on, options);
}

/** The registry { default, user } (`on`) or { default } for the rest of test `t`, sealed now; restored after it. */
export function identityRegistryFor(t, on, options = runAsMeOptions) {
    const before = [runAsMe, runAsMeOptions];
    install(on, options);
    const sealed = sealIdentityRegistry();
    t.after(() => install(...before));
    return sealed;
}

/** Runs `fn` under the registry { default, user } (`on`) or { default }, then restores this process's registry. */
export function withIdentityRegistry(on, fn, options = runAsMeOptions) {
    const before = [runAsMe, runAsMeOptions];
    install(on, options);
    sealIdentityRegistry();
    let result;
    try { result = fn(); } catch (error) { install(...before); throw error; }
    if (result && typeof result.then === "function") return result.finally(() => install(...before));
    install(...before);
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
    const answer = (id) => ({ mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" });
    base.getSessionIdentity = async (id) => answer(id);
    base.getSessionIdentities = async (ids) => new Map([...ids].map((id) => [id, answer(id)]));
    return base;
}

/**
 * Explicit Run-as-me tool access, as a deployment declares it. On the current registry, which must list `user`: every
 * built-in visible to default and user (built-ins run as default; the Copilot CLI built-ins included); each of `tools`
 * visible to both and run as the caller; each of `stampTools` visible to both and run as default; each MCP server of
 * `mcpServers` ({ <server>: [<method>, ...] }) one row per method, visible to both and run as the caller. Validated as
 * the worker validates at startup (tool rows; MCP rows are checked against a catalog by validateMcpToolIdentities).
 */
export function declareRunAsMeToolAccess({ tools = [], stampTools = [], mcpServers = [] } = {}) {
    const registry = identityRegistry();
    if (!registry.get("user")) throw new Error("declareRunAsMeToolAccess needs the { default, user } registry");
    for (const name of tools) declareToolIdentity(`tool:${name}`, { visibleTo: ["default", "user"], runAs: "inherit" });
    for (const name of stampTools) {
        declareToolIdentity(`tool:${name}`, { visibleTo: ["default", "user"], runAs: "default" });
    }
    if (Array.isArray(mcpServers)) {
        if (mcpServers.length) throw new Error("declareRunAsMeToolAccess: mcpServers is { <server>: [<method>, ...] } (one row per method)");
    } else {
        declareMcpToolIdentities(Object.fromEntries(Object.entries(mcpServers).map(([server, methods]) => [server, {
            tools: Object.fromEntries(methods.map((method) => [method, { visibleTo: ["default", "user"], runAs: "inherit" }])),
        }])));
    }
    // The inventory a worker would register: every declared tool row's name (bound or not yet), and the built-ins.
    const known = [...new Set([...declaredToolIdentities().keys(), ...declaredToolIdentityBindings()])];
    const named = (origin) => known.filter((key) => key.startsWith(`${origin}:`)).map((key) => key.slice(origin.length + 1));
    const builtins = [...new Set([...named("builtin"), ...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])];
    validateToolIdentityDeclarations({
        builtins, tools: named("tool"),
        toolScopeOverrides: Object.fromEntries(builtins.map((name) => [name, ["default", "user"]])),
    });
}

/**
 * For storage-level suites that create owner-bound roots straight through the catalog with the compatibility selector
 * ({ identityMode: "user" }). Such a create goes through the normal admission, as PilotSwarmClient.createSession does
 * it: the sealed registry resolves and bind-checks the selector for the create's owner, and the admission is issued
 * for exactly this session and identity. A create that the bind check refuses (no owner, Run-as-me not registered) is
 * passed on without an admission, so the catalog refuses it on its own checks. No create is marked as a trusted
 * bootstrap. A create that names an identityId, an admission or a parent is passed through unchanged.
 */
export function admittedUserRootCreates(catalog) {
    const create = catalog.createSession.bind(catalog);
    catalog.createSession = (sessionId, opts) => create(sessionId,
        opts?.identityMode === "user" && !opts.parentSessionId && opts.identityId === undefined && opts.identityAdmission === undefined
            ? admittedUserRoot(sessionId, opts) : opts);
    return catalog;
}

function admittedUserRoot(sessionId, opts) {
    const owner = opts.owner;
    const principal = owner?.provider && owner?.subject ? { provider: String(owner.provider), subject: String(owner.subject) } : null;
    let bound;
    try {
        bound = identityRegistry().resolveCreate({ identityMode: "user" }, principal, { surface: "sdk", route: "generic" },
            { legacyPins: legacyIdentityPins() });
    } catch {
        return opts;
    }
    return { ...opts, identityId: bound.id, identityPin: rootIdentityBinding(bound.id)?.identityPin ?? null, identityAdmission: admitIdentityRoot(sessionId, bound.id) };
}

/**
 * The deployment rows of ordinary test tools: each "tool:<name>" visible to every configured identity (visibleTo
 * omitted) and run as its caller. Without a row a deployment or package tool is neither offered nor run (TOOL_UNDECLARED).
 */
export function declareTestTools(...names) {
    for (const name of names) declareToolIdentity(`tool:${name}`, { runAs: "inherit" });
}

/** Per-method MCP rows for test servers: { <server>: { <method>: row } }, declared as the deployment form. */
export function declareTestMcpMethods(servers) {
    declareMcpToolIdentities(Object.fromEntries(Object.entries(servers).map(([server, tools]) => [server, { tools }])));
}

/**
 * Publish an MCP catalog as a worker does at startup: { <canonical server id>: <definition as in .mcp.json> }, with
 * optional credential targets. The HTTP dispatch gate serves only published bindings, so a test that runs sessions on
 * a SessionManager without a worker publishes its servers here.
 */
export function publishTestMcpCatalog(servers, credentialTargets = {}) {
    publishMcpToolPolicy({ catalog: Object.fromEntries(Object.entries(servers).map(([id, definition]) =>
        [id, mcpTransportBindingOf(definition, credentialTargets[id])])) });
}
