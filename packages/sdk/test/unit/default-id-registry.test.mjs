/**
 * DEFAULT-ID (plan revision 6): one code path, the sealed registry decides.
 *
 * - With no deployment registration the sealed registry is exactly { default }; PilotSwarm registers no "user" itself.
 * - A deployment registers "user" (owner-token broker) to enable Run-as-me.
 * - PILOTSWARM_IDENTITY_SESSIONS is ignored.
 * - The mode is "default" | "user" (DEFAULT_IDENTITY_MODE); the legacy sentinel is "@legacy-default"; MCP identityContexts
 *   list exact registered identity ids (identityContextsVersion 2). Old inputs ("managed", "cluster", "me" as a context,
 *   the retired context schema) refuse before anything else runs.
 * - Kept FLAG-OFF pieces: the no-guess memo, canvasIdentityClass mode-first, try/catch mode reads, workflowStepKindRefusal
 *   at the effect for an identity the registry does not list.
 *
 * Run: node --test test/unit/default-id-registry.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as sdk from "../../dist/index.js";
import * as registryModule from "../../dist/identity-registry.js";
import * as sessions from "../../dist/identity-sessions.js";
import * as mcpLoader from "../../dist/mcp-loader.js";
import * as stepKinds from "../../dist/workflow/step-kind-policy.js";
import { PilotSwarmClient } from "../../dist/client.js";
import { SessionManager } from "../../dist/session-manager.js";
import { classifyScriptIdentity } from "../../dist/workflow/script-identity.js";
import { sessionIdentityMode } from "../../dist/regen-worker.js";
import { canvasIdentityClass } from "../../dist/canvas-operations.js";
import { compileWorkflow } from "../../dist/workflow/compiler.js";
import { registerRunAsMeIdentities } from "../helpers/identity-registry.mjs";
import { registerWorkflow, WORKFLOW_ACTIVITIES } from "../../dist/workflow/runtime.js";
import { NO_SANDBOX } from "../helpers/no-sandbox-catalog.mjs";

const {
    registerIdentity, declareNoInteractionPolicy, sealIdentityRegistry, resetIdentityRegistryForTests,
    ambientProvider, ownerTokenBrokerProvider,
} = registryModule;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "../../src");
const APP = path.resolve(HERE, "../../../app");
const PERSON = Object.freeze({ provider: "entra:tenant-a", subject: "person" });
const REST = Object.freeze({ surface: "rest", route: "generic" });
const LIST = Object.freeze({ surface: "rest", route: "discovery" });
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";

function fresh(t) {
    resetIdentityRegistryForTests();
    sessions.setLegacyIdentityPins(null);
    t?.after(() => { resetIdentityRegistryForTests(); sessions.setLegacyIdentityPins(null); });
}
/** The Run-as-me identity, registered by the deployment with registerIdentity (PilotSwarm never registers it itself). */
function registerUser(opts) {
    assert.equal("registerUserIdentity" in registryModule, false, "PilotSwarm has no built-in user registration");
    registerRunAsMeIdentities(opts);
}
function code(fn) {
    try { fn(); } catch (error) { return error.code ?? String(error); }
    return null;
}
async function refusal(fn) {
    try { await fn(); } catch (error) { return { code: error.code, status: error.status }; }
    return null;
}
function withEnv(t, name, value) {
    const saved = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
}

// ── (1) the singleton registry ─────────────────────────────────────

test("DID-01 no deployment registration: the sealed registry is exactly { default }, ambient, one discovery row", (t) => {
    fresh(t);
    const reg = sealIdentityRegistry();
    assert.deepEqual(reg.ids(), ["default"], "PilotSwarm registers no user identity itself");
    assert.equal(reg.defaultIdentity().id, "default");
    assert.equal(reg.defaultIdentity().providerKind, "ambient");
    assert.deepEqual(reg.listBindable(PERSON, LIST).identities.map((row) => row.id), ["default"]);
    assert.deepEqual(reg.listBindable(null, LIST).identities.map((row) => row.id), ["default"]);
    assert.equal(reg.resolveCreate({}, PERSON, REST).id, "default");
    for (const id of ["user", "cluster", "me", "other"]) {
        assert.equal(code(() => reg.resolveCreate({ identityId: id }, PERSON, REST)), "IDENTITY_NOT_BINDABLE", id);
    }
    assert.equal(code(() => reg.resolveCreate({ identityMode: "user" }, PERSON, REST)), "IDENTITY_NOT_BINDABLE");
    assert.equal(sdk.identitySessionsEnabled({}), false);
});

test("DID-02 with { default } every session resolves default and ambient; a user binding resolves to nothing", (t) => {
    fresh(t);
    sealIdentityRegistry();
    // Only the registered name under its own provider's pin resolves; a nameless or sentinel row, or a missing or legacy
    // pin, resolves to nothing (the stored mode decides nothing).
    assert.equal(sessions.resolveSessionIdentityId("default", "default", "ambient"), "default", "default ambient");
    for (const [stored, mode, pin] of [[null, "default", "ambient"], [null, "default", "legacy:ambient"], ["@legacy-default", "default", "legacy:ambient"],
        ["@legacy-default", "default", "ambient"], ["default", "default", null], ["default", "default", undefined], ["default", "default", "legacy:ambient"]]) {
        assert.equal(sessions.resolveSessionIdentityId(stored, mode, pin), null, `${stored} ${mode} ${pin}`);
    }
    for (const [stored, mode, pin] of [[null, "user", "owner-token-broker"], ["user", "user", "owner-token-broker"],
        ["@legacy-user", "user", "legacy:owner-token-broker"], ["other", "default", "ambient"]]) {
        assert.equal(sessions.resolveSessionIdentityId(stored, mode, pin), null, `${stored} ${mode} ${pin}`);
    }
    assert.equal(registryModule.systemSessionIdentityId(), "default");
});

test("DID-03 a deployment that registers user (owner-token broker) enables Run-as-me", (t) => {
    fresh(t);
    registerUser();
    const reg = sealIdentityRegistry();
    assert.deepEqual(reg.ids(), ["default", "user"]);
    const user = reg.get("user");
    assert.equal(user.providerKind, "owner-token-broker");
    assert.equal(user.ownerBound, true);
    assert.equal(user.sharing, "private");
    assert.equal(reg.interactionMode, "rule");
    assert.deepEqual(reg.listBindable(PERSON, LIST).identities.map((row) => row.id), ["default", "user"]);
    assert.deepEqual(reg.listBindable(null, LIST).identities.map((row) => row.id), ["default"], "only a signed-in person binds user");
    assert.equal(reg.resolveCreate({ identityId: "user" }, PERSON, REST).id, "user");
    assert.equal(reg.projectedMode("user"), "user");
    assert.equal(reg.projectedMode("default"), "default");
    assert.equal(sdk.identitySessionsEnabled({}), true);

    // The same with the deployment's own explicit registrations.
    fresh();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true });
    registerIdentity({ id: "user", label: "As Me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    declareNoInteractionPolicy();
    sealIdentityRegistry();
    assert.equal(sdk.identitySessionsEnabled({}), true);
    fresh();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true });
    declareNoInteractionPolicy();
    sealIdentityRegistry();
    assert.equal(sdk.identitySessionsEnabled({}), false, "no owner-bound identity registered: owner-bound is off");
});

// ── (2) PILOTSWARM_IDENTITY_SESSIONS is ignored ────────────────────

test("DID-04 PILOTSWARM_IDENTITY_SESSIONS is ignored: unset, 1, 0, true or garbage, the registry alone decides", (t) => {
    assert.equal("IDENTITY_SESSIONS_ENV" in sdk, false, "the setting's name is no longer exported");
    assert.equal("identityFlagOn" in sessions, false, "no flag reader remains");
    for (const value of [undefined, "1", "0", "true", "garbage"]) {
        withEnv(t, FLAG, value);
        fresh();
        const reg = sealIdentityRegistry();
        assert.deepEqual(reg.ids(), ["default"], `${FLAG}=${value}`);
        assert.equal(sdk.identitySessionsEnabled(process.env), false, `${FLAG}=${value}: { default }`);
        assert.equal(sdk.identitySessionsEnabled({ [FLAG]: "1" }), false, `${FLAG}=1 passed in: { default }`);
        assert.equal(code(() => reg.resolveCreate({ identityId: "user" }, PERSON, REST)), "IDENTITY_NOT_BINDABLE");
        fresh();
        registerUser();
        const withUser = sealIdentityRegistry();
        assert.deepEqual(withUser.ids(), ["default", "user"], `${FLAG}=${value}`);
        assert.equal(sdk.identitySessionsEnabled({ [FLAG]: "0" }), true, `${FLAG}=0 passed in: { default, user }`);
        assert.equal(withUser.resolveCreate({ identityId: "user" }, PERSON, REST).id, "user");
    }
    fresh();
});

// ── (3) names ──────────────────────────────────────────────────────

test("DID-05 mode default | user via DEFAULT_IDENTITY_MODE; sentinel @legacy-default pinned to default; no read-time alias", (t) => {
    assert.equal(sdk.DEFAULT_IDENTITY_MODE, "default");
    assert.equal(sessions.DEFAULT_IDENTITY_MODE, "default");
    assert.equal(registryModule.LEGACY_DEFAULT_IDENTITY, "@legacy-default");
    assert.equal(sdk.LEGACY_DEFAULT_IDENTITY, "@legacy-default");
    assert.deepEqual([...registryModule.LEGACY_IDENTITY_SENTINELS], ["@legacy-default", "@legacy-user"]);
    assert.equal("LEGACY_MANAGED_IDENTITY" in sdk, false);
    fresh(t);
    sealIdentityRegistry();
    sessions.setLegacyIdentityPins({ "@legacy-default": "default" });
    // A sentinel never resolves, under its legacy pin or any other: the recorded legacy pins no longer bind a row.
    for (const pin of ["legacy:ambient", "ambient", null]) {
        assert.equal(sessions.resolveSessionIdentityId("@legacy-default", "default", pin), null, `@legacy-default ${pin}`);
    }
    assert.equal(sessions.resolveSessionIdentityId("@legacy-default", "managed"), null, "the old mode is no alias");
    assert.equal(sessions.resolveSessionIdentityId(null, "managed"), null);
    assert.equal(sessions.resolveSessionIdentityId("@legacy-managed", null), null, "the old sentinel is no alias");
});

test("DID-06 MCP identityContexts are exact registered ids (version 2); the retired context schema and cluster/me are refused", () => {
    // The { default, user } registry as the loader reads it: every registered id and the default's id.
    const registry = { ids: ["default", "user"], defaultId: "default" };
    const version = mcpLoader.MCP_IDENTITY_CONTEXTS_VERSION;
    assert.equal(version, 2);
    assert.deepEqual([...mcpLoader.mcpServerIdentities("s", {}, registry)], ["default"], "a missing field is the default identity only");
    assert.deepEqual([...mcpLoader.mcpServerIdentities("s", { identityContexts: ["default", "user"], identityContextsVersion: version }, registry)],
        ["default", "user"], "current-schema registered ids are accepted");
    assert.deepEqual([...mcpLoader.mcpServerIdentities("s", { identityContexts: ["user"], identityContextsVersion: version }, registry)], ["user"]);
    // The retired schema (no identityContextsVersion) is refused whatever it lists, "user" (a registered id) included.
    for (const old of [["default"], ["user"], ["default", "user"], ["cluster"], ["me"], ["default", "me"], ["cluster", "user"]]) {
        assert.throws(() => mcpLoader.mcpServerIdentities("s", { identityContexts: old }, registry), /identityContexts uses the retired context schema/,
            JSON.stringify(old));
    }
    // cluster and me are no registered ids: refused in the current schema too.
    for (const unregistered of [["cluster"], ["me"], ["default", "me"], ["cluster", "user"]]) {
        assert.throws(() => mcpLoader.mcpServerIdentities("s", { identityContexts: unregistered, identityContextsVersion: version }, registry),
            /identityContexts names identities that are not registered/, JSON.stringify(unregistered));
    }
    assert.equal(mcpLoader.mcpServerServesIdentity(undefined, "s", "default", "default"), true);
    assert.equal(mcpLoader.mcpServerServesIdentity(undefined, "s", "user", "default"), false);
});

/** Identity source files of the four packages. */
function identitySourceFiles() {
    const out = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) { if (!/^(migrations|orchestration(_\d+_\d+_\d+)?)$/.test(entry.name)) walk(full); continue; }
            if (/\.(ts|js)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
        }
    };
    walk(SRC);
    for (const rel of ["host/src/node-sdk-transport.js", "mcp/src/identity-guard.ts", "mcp/src/context.ts", "mcp/src/tools/sessions.ts", "web/runtime.js"]) {
        const full = path.join(APP, rel);
        if (fs.existsSync(full)) out.push(full);
    }
    // The sandbox modules (ToolsSandbox) call a session with a sandbox "managed"; no identity is read there.
    return out.filter((file) => !file.endsWith("cms-migrations.ts") && !/tools-sandbox/.test(path.basename(file)));
}

test("DID-07 no identity 'cluster' or 'managed' mode literal remains in src; MCP contexts name no 'me'", () => {
    const offenders = [];
    for (const file of identitySourceFiles()) {
        const text = fs.readFileSync(file, "utf8");
        const lines = text.split("\n");
        lines.forEach((line, i) => {
            if (/["'`]managed["'`]/.test(line) && !/^\s*kind: /.test(line)) offenders.push(`${path.relative(SRC, file)}:${i + 1} managed`);
            if (/["'`]@legacy-managed["'`]/.test(line)) offenders.push(`${path.relative(SRC, file)}:${i + 1} @legacy-managed`);
            if (/McpIdentityContext|identityContexts|mcpContext/.test(line) && /["'`](cluster|me)["'`]/.test(line)) {
                offenders.push(`${path.relative(SRC, file)}:${i + 1} identity context`);
            }
        });
    }
    const loader = fs.readFileSync(path.join(SRC, "mcp-loader.ts"), "utf8");
    assert.equal(/["'`]cluster["'`]/.test(loader), false, "mcp-loader.ts names no cluster context");
    assert.equal(/["'`]me["'`]/.test(loader), false, "mcp-loader.ts names no me context");
    const identityFiles = identitySourceFiles().filter((file) => /identity|mcp-loader|session-manager|worker\.ts|node-sdk-transport/.test(path.basename(file)));
    for (const file of identityFiles) {
        fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
            if (/["'`]cluster["'`]/.test(line)) offenders.push(`${path.relative(SRC, file)}:${i + 1} cluster`);
        });
    }
    assert.deepEqual(offenders, []);
});

// ── (4) old inputs refuse first ────────────────────────────────────

/** A catalog that records every property read; nothing may be reached by a refused input. */
function touchCatalog() {
    const touched = [];
    const catalog = new Proxy({}, { get(_t, name) { if (typeof name === "string") touched.push(name); return () => { throw new Error(`catalog.${String(name)} reached`); }; } });
    return { catalog, touched };
}
function spiedDeployment() {
    const calls = [];
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true,
        policy: { sharing: "allowed", canBind: () => { calls.push("cluster.canBind"); return true; },
            bindPrerequisite: () => { calls.push("cluster.bindPrerequisite"); return { ok: true }; } } });
    registerIdentity({ id: "me", label: "As Me", provider: ownerTokenBrokerProvider(),
        policy: { ownerBound: true, sharing: "private", canBind: () => { calls.push("me.canBind"); return true; } } });
    declareNoInteractionPolicy();
    sealIdentityRegistry();
    return calls;
}
function client(catalog) {
    const c = new PilotSwarmClient({});
    c._catalog = catalog;
    return c;
}

test("DID-08 SDK createSession and createSessionForAgent refuse identityMode managed before any default, admission or lookup", async (t) => {
    fresh(t);
    const calls = spiedDeployment();
    for (const extra of [{}, { identityId: "cluster" }, { parentSessionId: "p1" }]) {
        const { catalog, touched } = touchCatalog();
        const failed = await refusal(() => client(catalog).createSession({ owner: PERSON, identityMode: "managed", ...extra }));
        assert.deepEqual(failed, { code: "IDENTITY_SELECTOR_INVALID", status: 400 }, JSON.stringify(extra));
        assert.deepEqual(touched, [], "no catalog read, row or queue");
        assert.deepEqual(calls, [], "no bind rule or provider lookup");
    }
    const { catalog, touched } = touchCatalog();
    const agent = await refusal(() => client(catalog).createSessionForAgent("analyst", { owner: PERSON, identityMode: "managed" }));
    assert.deepEqual(agent, { code: "IDENTITY_SELECTOR_INVALID", status: 400 });
    assert.deepEqual(touched, []);
    assert.deepEqual(calls, []);
    const reg = registryModule.identityRegistry();
    assert.equal(code(() => reg.resolveCreate({ identityMode: "managed" }, PERSON, REST)), "IDENTITY_SELECTOR_INVALID");
    assert.deepEqual(calls, [], "the registry refuses the old mode before any bind rule");
});

test("DID-09 an omitted mode still means default; identityMode default is accepted; ids cluster and me stay legal", async (t) => {
    fresh(t);
    sealIdentityRegistry();
    const writes = [];
    const catalog = {
        identitySchemaAvailable: () => true,
        ...NO_SANDBOX,
        async createSession(id, opts) { writes.push(opts); },
        async getSession(id) { return { sessionId: id, sessionKind: "agent", parentSessionId: null, state: "pending", isSystem: false, owner: PERSON, identityMode: "default" }; },
        async getSessionCreationConfig() { return null; },
        async getSessionIdentity(id) { return { mode: "default", provider: null, subject: null, rootSessionId: id, identity: "default", binding: "ambient" }; },
        async updateSession() {},
        async recordEvents() {},
    };
    await client(catalog).createSession({ owner: PERSON });
    await client(catalog).createSession({ owner: PERSON, identity: "default" }); // START-ID: identityMode is retired; the literal name
    assert.equal(writes.length, 2);
    for (const opts of writes) {
        assert.equal(opts.identityId, "default");
        assert.notEqual(opts.identityMode, "user");
    }
    fresh();
    registerIdentity({ id: "cluster", label: "As Cluster", provider: ambientProvider(), default: true });
    registerIdentity({ id: "me", label: "As Me", provider: ownerTokenBrokerProvider(), policy: { ownerBound: true, sharing: "private" } });
    declareNoInteractionPolicy();
    const reg = sealIdentityRegistry();
    assert.deepEqual(reg.ids().sort(), ["cluster", "me"]);
    assert.equal(reg.resolveCreate({ identityId: "me" }, PERSON, REST).id, "me");
    assert.equal(reg.resolveCreate({ identityMode: "default" }, PERSON, REST).id, "cluster");
});

test("DID-10 step-kind env: a 'managed=' entry is refused at startup; 'default=' is the regular sessions' entry", async () => {
    assert.throws(() => stepKinds.parseWorkflowStepKindPolicy("managed=agent"), { code: "WORKFLOW_STEP_KINDS_INVALID" });
    assert.throws(() => stepKinds.workflowStepKindPolicyFromEnv({ PILOTSWARM_WORKFLOW_STEP_KINDS: "managed=agent,script" }), { code: "WORKFLOW_STEP_KINDS_INVALID" });
    const { resolveWorkflowStepKindPolicy } = await import("../../dist/worker.js");
    assert.throws(() => resolveWorkflowStepKindPolicy(undefined, { PILOTSWARM_WORKFLOW_STEP_KINDS: "managed=agent" }), { code: "WORKFLOW_STEP_KINDS_INVALID" });
    const parsed = stepKinds.parseWorkflowStepKindPolicy("default=agent,decision");
    assert.deepEqual([...parsed.kinds].sort(), ["agent", "decision"]);
    assert.deepEqual([...stepKinds.WORKFLOW_STEP_KIND_MODES], ["default"]);
});

// ── (5) kept FLAG-OFF pieces ───────────────────────────────────────

/** A SessionManager over `catalog` with only the state the identity checks read. */
function manager(catalog) {
    const m = Object.create(SessionManager.prototype);
    Object.assign(m, { sessionCatalog: catalog, sessionIdentityModes: new Map(), sessionConfigs: new Map() });
    return m;
}

test("DID-11 the memo keeps only an authoritative mode: no row, then no mode, then user on one manager; the third is refused", async (t) => {
    fresh(t);
    sealIdentityRegistry();
    const answers = [null, {}, { mode: "user", provider: "p", subject: "s", rootSessionId: "s1", identity: "user" }];
    const m = manager({ getSessionIdentity: async () => answers.shift() ?? null });
    await assert.rejects(m._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" }, "no row: refused");
    assert.equal(m.sessionIdentityModes.has("s1"), false, "nothing is remembered for no row");
    await assert.rejects(m._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" }, "no mode: refused");
    assert.equal(m.sessionIdentityModes.has("s1"), false, "nothing is remembered for no mode");
    await assert.rejects(m._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" },
        "the catalog now reports a user row; { default } does not list user: refused");
    const authoritative = manager({ getSessionIdentity: async () => ({ mode: "default", identity: "default", binding: "ambient" }) });
    assert.equal(await authoritative._identityRestrictedSession("s1"), false);
    assert.equal(authoritative.sessionIdentityModes.get("s1"), "default", "an authoritative answer is remembered");
    const unreadable = manager({ getSessionIdentity: async () => ({ get mode() { throw new Error("x"); } }) });
    await assert.rejects(unreadable._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" }, "an unreadable mode is unknown");
    assert.equal(unreadable.sessionIdentityModes.has("s1"), false);
    const old = manager({ getSessionIdentity: async () => ({ mode: "managed" }) });
    await assert.rejects(old._identityRestrictedSession("s1"), { code: "IDENTITY_LOOKUP_UNAVAILABLE" }, "the old mode is unknown");
});

test("DID-12 canvasIdentityClass reads the mode first: a user whose provider cannot be read refuses; an unreadable mode refuses", () => {
    assert.equal(canvasIdentityClass({ mode: "default" }), "default");
    assert.equal(canvasIdentityClass({ mode: "user", provider: "p", subject: "s" }), "user");
    assert.equal(canvasIdentityClass({ mode: "user", get provider() { throw new Error("x"); }, subject: "s" }), null);
    assert.equal(canvasIdentityClass({ get mode() { throw new Error("x"); } }), null);
    assert.equal(canvasIdentityClass({ mode: "managed" }), null, "the old mode is unknown");
    assert.equal(canvasIdentityClass(null), null);
});

test("DID-13 mode reads in try/catch: a throwing mode getter is unknown and refused in scripts, regeneration and teardown", async (t) => {
    fresh(t);
    sealIdentityRegistry();
    const throwing = { get mode() { throw new Error("x"); } };
    const lookup = (identity) => ({ identitySchemaAvailable: () => true, getSessionIdentity: async () => identity });
    assert.equal((await classifyScriptIdentity(lookup(throwing), "s1")).kind, "refused");
    assert.deepEqual(await classifyScriptIdentity(lookup({ mode: "default" }), "s1"), { kind: "default" });
    assert.equal((await classifyScriptIdentity(lookup({ mode: "managed" }), "s1")).kind, "refused", "the old mode is unknown");
    await assert.rejects(sessionIdentityMode(lookup(throwing), "s1"));
    assert.equal(await sessionIdentityMode(lookup({ mode: "default" }), "s1"), "default");
    await assert.rejects(sessionIdentityMode(lookup({ mode: "managed" }), "s1"), undefined, "the old mode is unknown");
    assert.equal(await manager(lookup(throwing))._teardownResumeAllowed("s1"), false);
    assert.equal(await manager(lookup({ mode: "default" }))._teardownResumeAllowed("s1"), true);
    assert.equal(await manager(lookup({ mode: "managed" }))._teardownResumeAllowed("s1"), false);
});

const DECISION_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: router, version: "1.0.0" }
initial: route
states:
  route:
    type: decision
    input: "\${input}"
    question: { type: choice, instructions: Which team?, criteria: { a: first, b: second } }
    confidence: { minimumProbability: 0.8 }
    transition: { next: { a: done, b: done, uncertain: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`;
const SPAWN_YAML = `
apiVersion: pilotswarm.dev/v1
kind: Workflow
metadata: { name: launcher, version: "1.0.0" }
initial: launch
states:
  launch:
    type: spawn
    definition: child-flow
    transition: { next: { started: done, budget_exceeded: done, failure: done } }
  done: { type: terminal, outcome: succeeded }
`;

/**
 * The effect activity of the first state of `yaml`, admitted earlier (a resume or retry): every effect host and store write
 * throws and is recorded in `reached`, except completeNode. `identity` is what the catalog reports for the Workflow session.
 */
async function admittedEffect(yaml, activity, identity, { stepKinds: policy }) {
    const compiled = compileWorkflow(yaml);
    const run = {
        runId: "run-1", workflowSessionId: "w1", mode: "live", revision: 1, yamlSha256: compiled.yamlSha256, irSha256: compiled.irSha256,
        inputs: {}, controllerInstanceId: "ctl-1", status: "running", kv: {}, kvRevision: 0, controllerVersion: null, stop: null,
        deadlineAt: null, agentModels: null, rerunResume: null, rerunResumedAt: null, testAgentMode: null,
    };
    const executed = { nodeExecutionId: "nx-1", runId: "run-1", scopeId: "root", nodeId: compiled.ir.initial, ordinal: 1, state: "pending", input: {}, deadlineAt: null };
    const reached = [];
    const store = new Proxy({
        readRun: async () => run,
        readRevisionIr: async () => compiled.ir,
        readNodeExecution: async () => executed,
        completeNode: async () => ({ won: true }),
    }, { get: (target, name) => (name in target ? target[name] : () => { reached.push(`store.${String(name)}`); throw new Error(`store.${String(name)} was used`); }) });
    const effectHost = (what) => new Proxy({}, { get: (_t, name) => () => { reached.push(`${what}.${String(name)}`); throw new Error(`${what}.${String(name)} was reached`); } });
    const activities = new Map();
    registerWorkflow({ registerActivity: (name, fn) => activities.set(name, fn), registerOrchestrationVersioned: () => {} }, {
        store, catalog: { getSession: async () => { reached.push("catalog.getSession"); return null; }, getSessionEvents: async () => [],
            getSessionCreationConfig: async () => { reached.push("catalog.getSessionCreationConfig"); return null; },
            getSessionIdentity: async () => (typeof identity === "function" ? identity() : identity) },
        enabled: () => true, stepKinds: () => policy,
        resolveToolBinding: async () => { reached.push("resolveToolBinding"); return null; },
        openToolExecutor: async () => { reached.push("openToolExecutor"); throw new Error("no tools"); },
        authorizeParentNotification: async () => true, notifyParent: async () => {}, deleteSession: async () => {},
        decisionNodes: effectHost("decisionNodes"), agentNodes: effectHost("agentNodes"),
        spawnChildHost: async () => { reached.push("spawnChildHost"); return effectHost("spawnHost"); },
    });
    const client = new Proxy({}, { get: (_t, name) => () => (name === "getStatus" ? { customStatus: null, status: "NotFound" } : undefined) });
    const actx = { getClient: () => client, isCancelled: () => false, traceInfo: () => {}, traceWarn: () => {} };
    let value = null;
    try { value = await activities.get(WORKFLOW_ACTIVITIES[activity])(actx, { runId: "run-1", nodeExecutionId: "nx-1", controllerInstanceId: "ctl-1" }); }
    catch { /* an effect host that throws: reached says how far it got */ }
    const details = value?.kind === "result" ? JSON.parse(value.result.valueText).details ?? null : null;
    return { reached, details, text: value?.result?.valueText ?? null };
}

test("DID-14b a failed identity lookup refuses a Decision, which runs once, with a fixed text; nothing is reached and the lookup's own error is not shown", async (t) => {
    fresh(t);
    sealIdentityRegistry();
    const down = () => { throw new Error("getaddrinfo ENOTFOUND db-7.internal"); };
    const refused = await admittedEffect(DECISION_YAML, "runDecision", down, { stepKinds: null });
    assert.deepEqual(refused.reached, []);
    assert.equal(refused.details?.code, "IDENTITY_LOOKUP_FAILED");
    assert.match(refused.text, /IDENTITY_LOOKUP_FAILED/);
    assert.doesNotMatch(refused.text, /db-7/);
});

test("DID-14 workflowStepKindRefusal: an admitted Decision or spawn of a session bound to an unlisted identity never reaches its effect", async (t) => {
    fresh(t);
    sealIdentityRegistry();
    const all = stepKinds.parseWorkflowStepKindPolicy("default=agent,script,decision,spawn");
    const unlisted = [
        ["user row under { default }", { mode: "user", provider: "p", subject: "s", rootSessionId: "w1", identity: "user", binding: "owner-token-broker" }],
        ["unknown stored identity", { mode: "default", provider: null, subject: null, rootSessionId: "w1", identity: "ghost" }],
    ];
    for (const [label, policy] of [["no policy", null], ["a policy allowing every kind", all]]) {
        for (const [yaml, activity, kind] of [[DECISION_YAML, "runDecision", "decision"], [SPAWN_YAML, "spawnChild", "spawn"]]) {
            for (const [what, identity] of unlisted) {
                const refused = await admittedEffect(yaml, activity, identity, { stepKinds: policy });
                assert.deepEqual(refused.reached, [], `${label} ${activity} ${what}: reached ${refused.reached.join(", ")}`);
                assert.equal(refused.details?.code, "WORKFLOW_STEP_KIND_NOT_ALLOWED", `${label} ${activity} ${what}`);
                assert.equal(refused.details?.kind, kind);
            }
            const ran = await admittedEffect(yaml, activity, { mode: "default", provider: null, subject: null, rootSessionId: "w1", identity: "default", binding: "ambient" }, { stepKinds: policy });
            assert.ok(ran.reached.length > 0, `${label} ${activity}: a default row goes on to its effect`);
            assert.equal(ran.details, null);
        }
    }
    // { default, user }: a user row is listed; with no policy it goes on as before, an unlisted name is still refused.
    fresh();
    registerUser();
    sealIdentityRegistry();
    const user = await admittedEffect(DECISION_YAML, "runDecision", unlisted[0][1], { stepKinds: null });
    assert.ok(user.reached.length > 0, "a listed user row with no policy goes on");
    const ghost = await admittedEffect(DECISION_YAML, "runDecision", unlisted[1][1], { stepKinds: null });
    assert.deepEqual(ghost.reached, []);
    assert.equal(ghost.details?.code, "WORKFLOW_STEP_KIND_NOT_ALLOWED");
});

// ── (5) the default label seam (plan rev 7, gate 3) ────────────────

/** The SDK's public configureDefaultIdentity (index.ts), called like a deployment's startup code. */
function configureDefault(arg) {
    assert.equal(typeof sdk.configureDefaultIdentity, "function", "configureDefaultIdentity is exported from the SDK");
    return sdk.configureDefaultIdentity(arg);
}

test("DID-15 configureDefaultIdentity({ label }) labels the implicit default in discovery rows and lookups", (t) => {
    fresh(t);
    configureDefault({ label: "  As Cluster  " });
    const reg = sealIdentityRegistry();
    assert.equal(reg.get("default").label, "As Cluster", "the label is trimmed");
    assert.equal(reg.defaultIdentity().label, "As Cluster");
    for (const principal of [PERSON, null]) {
        assert.deepEqual(reg.listBindable(principal, LIST).identities, [{ id: "default", label: "As Cluster", default: true }]);
    }
    // A deployment that registers user also registers its default, with its own label; user keeps its own label.
    fresh();
    registerUser({ defaultLabel: "As Cluster" });
    const both = sealIdentityRegistry().listBindable(PERSON, LIST).identities.map((row) => [row.id, row.label]);
    assert.deepEqual(both, [["default", "As Cluster"], ["user", "Run as me"]]);
    // Without it PilotSwarm keeps the neutral label.
    fresh();
    assert.equal(sealIdentityRegistry().get("default").label, "Default");
});

test("DID-16 configureDefaultIdentity refuses an invalid label, a second call, and a deployment that registers its own identities", (t) => {
    fresh(t);
    for (const bad of [undefined, null, "As Cluster", {}, { label: 7 }, { label: "" }, { label: "   " }, { label: "x".repeat(81) },
        { label: "As\nCluster" }, { label: "As\u0007Cluster" }, { label: "As\u009fCluster" }]) {
        fresh();
        assert.equal(code(() => configureDefault(bad)), "IDENTITY_REGISTRY_INVALID", JSON.stringify(bad) ?? String(bad));
        // A refused configuration is latched: the startup cannot seal even if the caller caught it.
        assert.equal(code(() => sealIdentityRegistry()), "IDENTITY_REGISTRY_INVALID", `latched ${JSON.stringify(bad) ?? String(bad)}`);
    }
    fresh();
    configureDefault({ label: "x".repeat(80) });
    assert.equal(sealIdentityRegistry().get("default").label, "x".repeat(80), "80 characters is allowed");
    fresh();
    configureDefault({ label: "A" });
    assert.equal(code(() => configureDefault({ label: "B" })), "IDENTITY_REGISTRY_INVALID", "configured twice");
    // It labels only the implicit default: with the deployment's own identities it refuses, in either order.
    fresh();
    registerIdentity({ id: "service", label: "As Service", provider: ambientProvider(), default: true });
    declareNoInteractionPolicy();
    assert.equal(code(() => configureDefault({ label: "As Cluster" })), "IDENTITY_REGISTRY_INVALID", "after registerIdentity");
    fresh();
    configureDefault({ label: "As Cluster" });
    registerIdentity({ id: "service", label: "As Service", provider: ambientProvider(), default: true });
    declareNoInteractionPolicy();
    assert.equal(code(() => sealIdentityRegistry()), "IDENTITY_REGISTRY_INVALID", "before registerIdentity: refused at seal");
});

test("DID-17 configureDefaultIdentity after the registry sealed (explicitly or by a first read) is IDENTITY_REGISTRY_SEALED", (t) => {
    fresh(t);
    sealIdentityRegistry();
    assert.equal(code(() => configureDefault({ label: "As Cluster" })), "IDENTITY_REGISTRY_SEALED");
    assert.equal(registryModule.identityRegistry().get("default").label, "Default", "the sealed label is unchanged");
    fresh();
    registryModule.identityRegistry();
    assert.equal(code(() => configureDefault({ label: "As Cluster" })), "IDENTITY_REGISTRY_SEALED", "the first read sealed it");
});

test("DID-18 changing only the default label changes no bind or visibility decision", (t) => {
    fresh(t);
    const RESTRICTED = Object.freeze({ ...LIST, restrictedClient: true });
    const RESTRICTED_REST = Object.freeze({ ...REST, restrictedClient: true });
    const selections = [{}, { identityId: "default" }, { identityId: "user" }, { identityId: "ghost" }, { identityId: "BAD" },
        { identityMode: "default" }, { identityMode: "user" }, { identityMode: "managed" }, { identityId: "default", identityMode: "user" }];
    const decisions = (label, withUser) => {
        fresh();
        if (withUser) registerUser(label !== undefined ? { defaultLabel: label } : undefined);
        else if (label !== undefined) configureDefault({ label });
        const reg = sealIdentityRegistry({ env: {}, settings: { interaction: "same-owner" } });
        const out = { ids: reg.ids(), implicit: reg.implicit, interactionMode: reg.interactionMode, default: reg.defaultIdentity().id };
        out.rows = [];
        for (const principal of [PERSON, null]) {
            for (const ctx of [LIST, RESTRICTED]) {
                out.rows.push(reg.listBindable(principal, ctx).identities.map(({ label: _label, ...row }) => row));
            }
        }
        out.creates = [];
        for (const principal of [PERSON, null]) {
            for (const ctx of [REST, RESTRICTED_REST]) {
                for (const selection of selections) {
                    let result;
                    try { result = reg.resolveCreate(selection, principal, ctx).id; } catch (error) { result = error.code; }
                    out.creates.push(result);
                }
            }
        }
        const party = (identity, principal) => ({ identity, rootSessionId: `root-${identity}`, principal, sessionId: `s-${identity}` });
        out.interactions = [];
        for (const kind of ["see", "send", "spawn"]) {
            for (const [a, b] of [["default", "default"], ["default", "user"], ["user", "default"]]) {
                out.interactions.push(reg.interaction(party(a, PERSON), party(b, PERSON), kind).allow);
            }
        }
        out.projected = reg.ids().map((id) => reg.projectedMode(id));
        out.label = reg.defaultIdentity().label;
        out.fingerprint = reg.fingerprint;
        return out;
    };
    for (const withUser of [false, true]) {
        const neutral = decisions(undefined, withUser);
        const labelled = decisions("As Cluster", withUser);
        const other = decisions("Something else", withUser);
        assert.equal(neutral.label, "Default");
        assert.equal(labelled.label, "As Cluster", "the label seam took effect");
        for (const changed of [labelled, other]) {
            const { label: _l1, fingerprint: f1, ...a } = neutral;
            const { label: _l2, fingerprint: f2, ...b } = changed;
            assert.deepEqual(b, a, `withUser=${withUser}: same ids, rows, creates, interactions and projections`);
            // Like a registered identity's label, the default label is part of the configuration fingerprint.
            assert.notEqual(f2, f1, "the label is part of the sealed configuration (consistent with registered identities)");
        }
    }
});
