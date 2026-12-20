/**
 * Requirement 16: listLogicalIdentities, the read-only logical identity catalog, on the real sealed registry.
 *
 * - selectable is the owner's picker in the given picker context (the registry's listBindable, discovery route), in the
 *   picker's order, without rows the picker shows disabled; the context is a parameter: every case runs with each.
 * - current is the bound identity, kept when the owner can no longer choose it (current-only), even with no choices.
 * - Only [name, description] pairs: no provider, principal, policy data or policy error text, ever.
 * - A missing owner, an unresolved binding, a missing context and a throwing policy refuse with fixed codes; no default.
 * - No token request and no fetch. The tool is a registered, read-only, identity-free PilotSwarm built-in.
 *
 * Run: node --test test/unit/logical-identity-catalog.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as registry from "../../dist/identity-registry.js";
import * as catalog from "../../dist/logical-identity-catalog.js";
import * as policy from "../../dist/identity-tool-policy.js";
import { PILOTSWARM_BUILTIN_TOOL_NAMES, COPILOT_CLI_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { READ_ONLY_IDEMPOTENT_TOOL_NAMES } from "../../dist/copilot-client.js";
import { NATIVE_SYNCHRONOUS_TOOLS } from "../../dist/native-task-policy.js";
import { PilotSwarmManagementClient } from "../../dist/management-client.js";

const { registerIdentity, ambientProvider, ownerTokenBrokerProvider, declareNoInteractionPolicy, sealIdentityRegistry,
    resetIdentityRegistryForTests, identityRegistry, validateToolIdentityDeclarations, toolIdentityDeclaration, BIND_SETUP_REQUIRED } = registry;
const { listLogicalIdentities } = catalog;

// Synthetic private identifiers: none may ever appear in an answer or a refusal.
const SECRET = Object.freeze({
    tenant: "7f1e0c2a-tenant-5b9d-4e11-a0c3d9e8f001",
    client: "3c9a71d4-client-42f0-9b6e-1d2c3b4a5f02",
    object: "e04b8a77-object-4c1d-8e2f-6a7b8c9d0f03",
    provider: "provider-binding-9d8c7b6a5f04",
});
const ALICE = Object.freeze({ provider: `entra:${SECRET.tenant}`, subject: SECRET.object });
const BOB = Object.freeze({ provider: "test", subject: "bob" });
// Stored root records (migration 0119): { surface, personSignedIn }. As Me shows only where a person signed in.
const CONTEXTS = [{ surface: "portal", personSignedIn: true }, { surface: "sdk", personSignedIn: false }, { surface: "portal", personSignedIn: false }];

const state = { meAllowed: new Set([ALICE.subject, BOB.subject]), defaultAllowed: true, throwIn: null };
const tokenCalls = [];
const customProvider = Object.freeze({ id: SECRET.provider, async getToken(resource) { tokenCalls.push(resource); return { token: SECRET.client }; } });

function seal() {
    resetIdentityRegistryForTests();
    registerIdentity({ id: "default", label: "Default", description: "Shared environment.", provider: ambientProvider(), default: true,
        policy: { canBind: () => { if (state.throwIn === "default") throw new Error(`policy down ${SECRET.tenant} ${SECRET.client}`); return state.defaultAllowed; } } });
    registerIdentity({ id: "me", label: "Me", description: "Your own sign-in.", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", canBind: (principal) => state.meAllowed.has(principal?.subject) } });
    // Bob only: another person's choices never reach Alice's answer.
    registerIdentity({ id: "ops", label: "Ops", description: "Operations tooling.", provider: ambientProvider(),
        policy: { canBind: (principal) => principal?.subject === BOB.subject } });
    // Surface-dependent: offered by the portal picker only.
    registerIdentity({ id: "portal-only", label: "Portal", description: "Portal-only identity.", provider: ambientProvider(),
        policy: { canBind: (_principal, ctx) => ctx?.surface === "portal" } });
    // Prerequisite not met: the picker shows it disabled.
    registerIdentity({ id: "setup", label: "Setup", description: "Needs setup.", provider: ambientProvider(),
        policy: { bindPrerequisite: () => ({ ok: false, code: BIND_SETUP_REQUIRED }) } });
    // A custom provider: never selectable (no credential dispatch), but a session may be bound to it (current-only).
    registerIdentity({ id: "svc", label: "Service", description: "A service identity.", provider: customProvider });
    declareNoInteractionPolicy();
    sealIdentityRegistry({ env: { AZURE_TENANT_ID: SECRET.tenant, AZURE_CLIENT_ID: SECRET.client } });
}
function reset() { state.meAllowed = new Set([ALICE.subject, BOB.subject]); state.defaultAllowed = true; state.throwIn = null; tokenCalls.length = 0; }

/** The owner's picker in a context, projected as the contract says. */
const picker = (owner, ctx) => identityRegistry().listBindable(owner, registry.discoveryContext(ctx.surface, ctx.personSignedIn)).identities
    .filter((row) => row.available !== false).map((row) => [row.id, row.description ?? row.label]);
const refusal = (fn) => { try { fn(); } catch (error) { return error; } assert.fail("expected a refusal"); };
const assertNoSecret = (text) => { for (const value of Object.values(SECRET)) assert.ok(!text.includes(value), `leaked ${value}`); };

test("selectable is the owner's picker, in order, for two owners, in every picker context; ops and disabled rows stay out", () => {
    seal(); reset();
    for (const ctx of CONTEXTS) {
        for (const owner of [ALICE, BOB]) {
            const out = listLogicalIdentities({ owner, currentIdentityId: "default", pickerContext: ctx });
            assert.deepEqual(out.selectable, picker(owner, ctx), JSON.stringify(ctx));
            assert.equal(out.selectable[0]?.[0], "default", "default first, as the picker");
            assert.ok(!out.selectable.some(([name]) => name === "setup"), "a disabled row is not a choice");
            assert.ok(!out.selectable.some(([name]) => name === "svc"), "a custom-provider row is not a choice");
        }
        const alice = listLogicalIdentities({ owner: ALICE, currentIdentityId: "default", pickerContext: ctx }).selectable.map(([n]) => n);
        assert.ok(!alice.includes("ops"), "Bob's choice is not in Alice's answer");
        assert.equal(alice.includes("portal-only"), ctx.surface === "portal", "the surface-dependent row follows the context");
        assert.equal(alice.includes("me"), ctx.personSignedIn === true, "As Me only where a person signed in");
    }
});

test("a different viewer or an unattended call never changes the answer: it depends only on the owner and the context", () => {
    seal(); reset();
    const ctx = CONTEXTS[0];
    const first = listLogicalIdentities({ owner: ALICE, currentIdentityId: "default", pickerContext: ctx });
    // Bob's own picker differs (ops), so an answer that used the viewer would show it.
    assert.ok(picker(BOB, ctx).some(([name]) => name === "ops"));
    for (let i = 0; i < 3; i += 1) assert.deepEqual(listLogicalIdentities({ owner: ALICE, currentIdentityId: "default", pickerContext: ctx }), first);
});

test("current is reported in both fields when selectable, and kept as current only once revoked, also with no choices", () => {
    seal(); reset();
    const ctx = CONTEXTS[0];
    const live = listLogicalIdentities({ owner: ALICE, currentIdentityId: "me", pickerContext: ctx });
    assert.deepEqual(live.current, ["me", "Your own sign-in."]);
    assert.equal(live.selectable.filter(([name]) => name === "me").length, 1);
    state.meAllowed.delete(ALICE.subject);
    const revoked = listLogicalIdentities({ owner: ALICE, currentIdentityId: "me", pickerContext: ctx });
    assert.deepEqual(revoked.current, ["me", "Your own sign-in."]);
    assert.ok(!revoked.selectable.some(([name]) => name === "me"));
    assert.deepEqual(revoked.selectable, picker(ALICE, ctx));
    state.defaultAllowed = false;
    const none = listLogicalIdentities({ owner: ALICE, currentIdentityId: "me", pickerContext: { surface: "sdk", personSignedIn: false } });
    assert.deepEqual(none, { selectable: [], current: ["me", "Your own sign-in."] });
    // Never another denied identity: ops (Bob's) and svc (not a choice) are absent even then.
    assert.deepEqual(Object.keys(none).sort(), ["current", "selectable"]);
});

test("empty choices, no duplicates, exact two-string tuples and exactly two keys", () => {
    seal(); reset();
    state.defaultAllowed = false; state.meAllowed.clear();
    assert.deepEqual(listLogicalIdentities({ owner: ALICE, currentIdentityId: "default", pickerContext: { surface: "sdk", personSignedIn: false } }),
        { selectable: [], current: ["default", "Shared environment."] });
    reset();
    for (const ctx of CONTEXTS) {
        const out = listLogicalIdentities({ owner: ALICE, currentIdentityId: "default", pickerContext: ctx });
        assert.deepEqual(Object.keys(out).sort(), ["current", "selectable"]);
        const names = out.selectable.map(([name]) => name);
        assert.equal(new Set(names).size, names.length);
        for (const entry of [...out.selectable, out.current]) {
            assert.ok(Array.isArray(entry) && entry.length === 2 && entry.every((part) => typeof part === "string"), JSON.stringify(entry));
        }
    }
});

test("a missing owner refuses LOGICAL_IDENTITY_OWNER_UNKNOWN; no default fallback", () => {
    seal(); reset();
    for (const owner of [null, undefined, {}, { provider: "test" }, { subject: "alice" }, { provider: " ", subject: "x" }, { provider: "test", subject: "" }]) {
        const error = refusal(() => listLogicalIdentities({ owner, currentIdentityId: "default", pickerContext: CONTEXTS[0] }));
        assert.equal(error.code, "LOGICAL_IDENTITY_OWNER_UNKNOWN", JSON.stringify(owner));
        assert.match(error.message, /^LOGICAL_IDENTITY_OWNER_UNKNOWN: /);
    }
});

test("an unresolved binding, a missing context and a throwing policy refuse with fixed codes and no partial list", () => {
    seal(); reset();
    for (const current of [null, undefined, "", "gone", "Default"]) {
        assert.equal(refusal(() => listLogicalIdentities({ owner: ALICE, currentIdentityId: current, pickerContext: CONTEXTS[0] })).code,
            "LOGICAL_IDENTITY_BINDING_UNRESOLVED", String(current));
    }
    // Not exactly { surface, personSignedIn: boolean }, the old option A shape, or a person on a surface that cannot verify one.
    for (const pickerContext of [null, undefined, {}, "portal", { surface: "sdk" }, { surface: "portal", restrictedClient: false },
        { surface: "portal", personSignedIn: "true" }, { surface: "portal", personSignedIn: true, restrictedClient: false },
        { surface: "sdk", personSignedIn: true }, { surface: "mcp", personSignedIn: true }, { surface: "worker", personSignedIn: true }]) {
        assert.equal(refusal(() => listLogicalIdentities({ owner: ALICE, currentIdentityId: "default", pickerContext })).code,
            "LOGICAL_IDENTITY_CONTEXT_UNAVAILABLE", JSON.stringify(pickerContext));
    }
    state.throwIn = "default";
    const error = refusal(() => listLogicalIdentities({ owner: ALICE, currentIdentityId: "me", pickerContext: CONTEXTS[0] }));
    assert.equal(error.code, "IDENTITY_BIND_CHECK_UNAVAILABLE");
    assertNoSecret(`${error.message} ${error.stack} ${JSON.stringify(error)}`);
    assert.ok(!("selectable" in error) && !("current" in error));
});

test("no private identifier in any answer or refusal, the current-only case included; no token request, no fetch", () => {
    seal(); reset();
    const fetched = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (...args) => { fetched.push(args); throw new Error("no network"); };
    try {
        const outputs = [];
        for (const ctx of CONTEXTS) outputs.push(listLogicalIdentities({ owner: ALICE, currentIdentityId: "default", pickerContext: ctx }));
        // Bound to the custom-provider identity, which is never a choice: current only.
        const svc = listLogicalIdentities({ owner: ALICE, currentIdentityId: "svc", pickerContext: CONTEXTS[0] });
        assert.deepEqual(svc.current, ["svc", "A service identity."]);
        assert.ok(!svc.selectable.some(([name]) => name === "svc"));
        outputs.push(svc);
        state.meAllowed.delete(ALICE.subject);
        outputs.push(listLogicalIdentities({ owner: ALICE, currentIdentityId: "me", pickerContext: CONTEXTS[0] }));
        const errors = [];
        for (const input of [{ owner: null, currentIdentityId: "svc", pickerContext: CONTEXTS[0] },
            { owner: ALICE, currentIdentityId: "nope", pickerContext: CONTEXTS[0] },
            { owner: ALICE, currentIdentityId: "svc", pickerContext: null }]) errors.push(refusal(() => listLogicalIdentities(input)));
        state.throwIn = "default";
        errors.push(refusal(() => listLogicalIdentities({ owner: ALICE, currentIdentityId: "svc", pickerContext: CONTEXTS[0] })));
        const text = JSON.stringify(outputs) + errors.map((e) => `${e.message}\n${e.stack}\n${JSON.stringify(e)}`).join("\n");
        assertNoSecret(text);
        assert.ok(!/AZURE_|provider|subject|tenant|client|object/i.test(JSON.stringify(outputs)), "no mapping field or key");
        for (const out of outputs) for (const entry of [...out.selectable, out.current]) assert.equal(entry.length, 2);
        assert.deepEqual(tokenCalls, []);
        assert.deepEqual(fetched, []);
    } finally {
        globalThis.fetch = realFetch;
    }
});

test("registration: a read-only, identity-free PilotSwarm built-in, offered like list_available_models", () => {
    seal(); reset();
    const name = "list_logical_identities";
    assert.ok(PILOTSWARM_BUILTIN_TOOL_NAMES.includes(name));
    assert.ok(READ_ONLY_IDEMPOTENT_TOOL_NAMES.has(name));
    assert.ok(NATIVE_SYNCHRONOUS_TOOLS.has(name));
    assert.equal(policy.toolCredentialClass(name), "tree-local");
    const flags = { canvas: false, workflows: false, delegatedApp: true };
    for (const context of ["root", "sub-agent", "workflow-agent-step"]) assert.equal(policy.identityToolRoute(name, context, flags), "run");
    assert.notEqual(policy.identityToolRoute(name, "script-step", flags), "run");
    validateToolIdentityDeclarations({ builtins: [...new Set([...PILOTSWARM_BUILTIN_TOOL_NAMES, ...COPILOT_CLI_BUILTIN_TOOL_NAMES])], tools: [] });
    const row = toolIdentityDeclaration(`builtin:${name}`);
    assert.deepEqual([...row.visibleTo].sort(), identityRegistry().ids().sort());
});

// ─── REQ16 visibility rule (team/owner/req/asme-visibility-rule): As Me only where a person signed in ─────────────

test("REQ16: discoveryContext is the one picker context: a signed-in person is the only unrestricted caller", () => {
    for (const [surface, person, restricted] of [["portal", true, false], ["portal", false, true], ["sdk", false, true], ["mcp", false, true],
        ["worker", false, true], ["portal", undefined, true], ["portal", "true", true], ["portal", 1, true]]) {
        assert.deepEqual(registry.discoveryContext(surface, person), { surface, route: "discovery", restrictedClient: restricted },
            `${surface} ${JSON.stringify(person)}`);
    }
});

test("REQ16: the root record a create stores: personSignedIn only from the portal's verified stamp, false everywhere else", () => {
    const { rootBindRecord } = registry;
    const cases = [
        [{ surface: "portal", route: "generic", personSignedIn: true }, { surface: "portal", personSignedIn: true }],
        [{ surface: "portal", route: "workflow", personSignedIn: true, restrictedClient: false }, { surface: "portal", personSignedIn: true }],
        [{ surface: "portal", route: "generic" }, { surface: "portal", personSignedIn: false }],
        [{ surface: "portal", route: "generic", restrictedClient: true }, { surface: "portal", personSignedIn: false }],
        // A direct-store caller cannot claim a person: only the portal verifies one.
        [{ surface: "sdk", route: "generic", personSignedIn: true }, { surface: "sdk", personSignedIn: false }],
        [{ surface: "mcp", route: "generic", personSignedIn: true }, { surface: "mcp", personSignedIn: false }],
        [{ surface: "worker", route: "agent", agentName: "x", personSignedIn: true }, { surface: "worker", personSignedIn: false }],
        [{ surface: "sdk", route: "workflow" }, { surface: "sdk", personSignedIn: false }],
    ];
    for (const [ctx, record] of cases) assert.deepEqual(rootBindRecord(ctx), record, JSON.stringify(ctx));
    // The stored record reads back as itself; the catalog accepts exactly that shape.
    for (const [, record] of cases) assert.deepEqual(catalog.storedPickerContext(record), record);
});

test("REQ16: the direct-store management picker never offers As Me, even to an owner; the default stays", async () => {
    seal(); reset();
    const mgmt = new PilotSwarmManagementClient({ store: "postgres://unused.invalid/db" });
    for (const surface of [undefined, "sdk", "mcp"]) {
        const rows = (await mgmt.listBindableIdentities(ALICE, surface ? { surface } : undefined)).identities;
        const ids = rows.map((row) => row.id);
        assert.ok(!ids.includes("me"), `direct-store ${surface ?? "default"} hides As Me`);
        assert.equal(ids[0], "default");
        // The same list the agent tool shows in a tree a direct-store caller created.
        const record = registry.rootBindRecord({ surface: surface ?? "sdk", route: "generic" });
        assert.deepEqual(listLogicalIdentities({ owner: ALICE, currentIdentityId: "default", pickerContext: record }).selectable.map(([n]) => n),
            rows.filter((row) => row.available !== false).map((row) => row.id));
    }
});
