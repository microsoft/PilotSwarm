/**
 * Identity-free built-ins: a PilotSwarm built-in that uses no credential and acts only inside the caller's own tree
 * (class "tree-local": capability discovery, waits and schedules, agents, workflows, canvas, regeneration) is callable
 * from every registered identity and runs as the default identity, like every built-in. As Me retest: search_capabilities was refused for "as-me", so the
 * base prompt's mandatory discovery step blocked DeepWiki and Work IQ.
 *
 * Run: node --test test/unit/identity-free-tools.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
    registerIdentity, ambientProvider, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    validateToolIdentityDeclarations, declareBuiltinToolIdentities, identityRegistry,
} from "../../dist/identity-registry.js";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { toolCredentialClass } from "../../dist/identity-tool-policy.js";
import { guardToolIdentityHandlers } from "../../dist/tool-identity-check.js";

const DISCOVERY = ["search_capabilities", "list_session_capabilities", "use_package"];

/** { default, reader, ops }: two non-default logical identities; no toolScopeOverrides at all. */
function setup() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", provider: ambientProvider(), default: true });
    registerIdentity({ id: "reader", label: "Reader", provider: ambientProvider() });
    registerIdentity({ id: "ops", label: "Ops", provider: ambientProvider() });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: {} });
    validateToolIdentityDeclarations({
        builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])], tools: [], mcpServers: [],
    });
}

/** Call a PilotSwarm-defined tool through the real per-call guard as `caller`; returns what the handler saw, or the refusal. */
async function callAs(name, caller) {
    const seen = [];
    const [tool] = declareBuiltinToolIdentities([{ name, handler: async (_args, invocation) => { seen.push(invocation); return "ran"; } }]);
    const [guarded] = guardToolIdentityHandlers([tool], { resolveCaller: async () => caller });
    const out = await guarded.handler({}, {});
    return { out, seen };
}

const identityFree = () => PILOTSWARM_BUILTIN_TOOL_NAMES.filter((name) => toolCredentialClass(name) === "tree-local");

test("every non-default logical identity can call each identity-free built-in; it runs as the default identity", async (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    const names = identityFree();
    for (const name of DISCOVERY) assert.ok(names.includes(name), `${name} is identity-free`);
    // Non-default identities first: on a base without identity-free built-ins they are refused (TOOL_CALLER_DENIED).
    const callers = [...identityRegistry().ids()].sort((a, b) => (a === "default") - (b === "default"));
    assert.deepEqual([...callers].sort(), ["default", "ops", "reader"]);
    for (const caller of callers) {
        for (const name of names) {
            const { out, seen } = await callAs(name, caller);
            assert.equal(out, "ran", `${caller} -> ${name}: ${JSON.stringify(out)}`);
            assert.equal(seen.length, 1, `${caller} -> ${name}: handler ran once`);
            assert.equal(seen[0].callerIdentityId, caller, `${caller} -> ${name}: trusted caller`);
            assert.equal(seen[0].runAsIdentityId, "default", `${caller} -> ${name}: a built-in runs as default (there is no "none" executor)`);
        }
    }
});

test("every other built-in is visible to every configured identity too (no default-only rule); an unregistered caller is still refused", async (t) => {
    setup();
    t.after(() => resetIdentityRegistryForTests());
    const free = new Set(identityFree());
    const others = PILOTSWARM_BUILTIN_TOOL_NAMES.filter((name) => !free.has(name));
    assert.ok(others.includes("write_artifact") && others.includes("list_sessions"), "stamp tools are not identity-free");
    for (const name of others) {
        for (const caller of ["default", "reader"]) {
            const { out, seen } = await callAs(name, caller);
            assert.equal(out, "ran", `${caller} -> ${name}: ${JSON.stringify(out)}`);
            assert.equal(seen[0]?.runAsIdentityId, "default", `${caller} -> ${name} runs as default`);
        }
    }
    for (const name of DISCOVERY) {
        const { out, seen } = await callAs(name, "stranger");
        assert.equal(seen.length, 0, `${name}: unregistered caller`);
        assert.match(String(out?.textResultForLlm ?? JSON.stringify(out)), /IDENTITY_LOOKUP_UNAVAILABLE/, name);
    }
});
