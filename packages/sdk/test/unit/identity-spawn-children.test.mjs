/**
 * Children spawned in a Run-as-me tree run. An ordinary spawn (named or unnamed, with or without a grant) gets no
 * Workflow tool binding; its tools come from the identity allowlist. A child created before this fix, whose stored
 * config still carries the spawn binding, loads too. A real Workflow binding is still refused.
 *
 * Run: node --test test/unit/identity-spawn-children.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COPILOT_CLI_BUILTIN_TOOL_NAMES, PILOTSWARM_BUILTIN_TOOL_NAMES } from "../../dist/builtin-tool-names.js";
import { SessionManager } from "../../dist/session-manager.js";
import * as identitySessions from "../../dist/identity-sessions.js";
import * as toolPolicy from "../../dist/identity-tool-policy.js";
import { LEGACY_RESTRICTED_SESSION_POLICY, validateToolIdentityDeclarations } from "../../dist/identity-registry.js";
import { attachIdentityToolDelegates } from "../../dist/identity-user-fetch.js";
import { declareTestTools, identityRegistryFor } from "../helpers/identity-registry.mjs";
const { IdentitySessionError } = identitySessions;

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const USER_TOOL = "example_rest";
const ALICE = { provider: "test", subject: "alice" };
const ROWS = {
    "ida-root": { root: "ida-root", mode: "user" },
    "ida-child": { root: "ida-root", mode: "user" },
};
const identityOf = (id) => (ROWS[id]
    ? { mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: ROWS[id].root, identity: "user", binding: "owner-token-broker" } : null);
const rowOf = (id) => (ROWS[id] ? { sessionId: id, owner: ALICE, state: "running", status: "running", isSystem: false } : null);

function withFlag(t) {
    identityRegistryFor(t, true);
    declareTestTools(USER_TOOL);
}

function managerFixture(t) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-spawn-"));
    const configs = [];
    const manager = new SessionManager(undefined, null, {}, home);
    manager.setFactStore({
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
    manager.setSessionCatalog({ cmsSchema: "cms_idspawn", getSessionIdentity: async (id) => identityOf(id), getSession: async (id) => rowOf(id) });
    // An application tool that acts as the user, registered as a worker would (the declaration; no delegate needed here).
    const userTool = { name: USER_TOOL, description: "owner token", parameters: { type: "object", properties: {} },
        identityCredential: "user", handler: async () => ({}) };
    attachIdentityToolDelegates([userTool], null);
    // The worker's Run-as-me check: these named agents may run as you.
    manager.workerDefaults.runAsMeAgentEligibility = () => ({ eligible: true, blockers: [], warnings: [] });
    manager.setToolRegistry(new Map([[USER_TOOL, userTool]]), { staticNames: new Set([USER_TOOL]) });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs };
}

/** The shape captureSpawnTools stored on children spawned before this fix. */
const spawnBinding = (stateId = "spawn") => ({
    policy: "node-parent-tools-v1", parentSessionId: "ida-root", owner: ALICE, config: {},
    capabilities: { selections: [] }, tools: [{ name: USER_TOOL, schemaHash: "h" }], sourceRevisions: {}, excludedTools: [],
    boundAgentFingerprint: "", ...(stateId === null ? {} : { agentStepStateId: stateId }),
});

const NAMED = { name: "example-item-manager", tools: [USER_TOOL] };

test("SPAWN-01 an identity parent's spawn, named or unnamed, with or without a grant, carries no Workflow binding", async (t) => {
    withFlag(t);
    const { manager } = managerFixture(t);
    for (const [agent, grant] of [[NAMED, [USER_TOOL]], [NAMED, undefined], [null, [USER_TOOL]], [null, "all"], [null, undefined]]) {
        const what = `${agent ? "named" : "unnamed"} grant=${JSON.stringify(grant)}`;
        const composition = await manager.captureSpawnTools("ida-root", { toolNames: [] }, grant, undefined, agent);
        assert.equal(composition.toolGrant, undefined, `${what}: no Workflow binding`);
    }
    const capped = await manager.captureSpawnTools("ida-root", { toolNames: [] }, [USER_TOOL], [USER_TOOL], NAMED);
    assert.deepEqual(capped, { toolCeiling: [USER_TOOL] }, "the tools ceiling is kept");
});

test("SPAWN-02 a child in an identity tree is offered no denied tool, and keeps its user-credential tool", async (t) => {
    withFlag(t);
    const { manager, configs } = managerFixture(t);
    for (const config of [{ toolNames: [] }, { toolNames: [USER_TOOL], boundAgentName: undefined }]) {
        await manager.getOrCreate("ida-child", config, { turnIndex: 0 });
        const offered = configs.at(-1).availableTools;
        assert.ok(offered.includes(USER_TOOL));
        for (const name of offered) {
            assert.equal(toolPolicy.isIdentityDeniedTool(name), false, `${name} is not a denied tool`);
        }
        await manager.dropWarmSession("ida-child");
    }
});

test("SPAWN-03 a child stored with the old spawn binding loads; its tools follow the identity tool policy", async (t) => {
    withFlag(t);
    const { manager, configs } = managerFixture(t);
    await manager.getOrCreate("ida-child", { toolNames: [], toolGrant: spawnBinding() }, { turnIndex: 0 });
    const offered = configs.at(-1).availableTools;
    assert.ok(offered.includes(USER_TOOL));
    assert.ok(offered.includes("bash"), "the CLI shell tools are ordinary built-ins (no identity-only shell exclusion)");
    assert.ok(!offered.includes("task") && !offered.includes("web_fetch"), "the other CLI built-ins are stamp tools, not offered");
    assert.ok(offered.every(name => !toolPolicy.isIdentityDeniedTool(name)), "no denied tool");
});

test("SPAWN-03b an identity on the declared contract has the CLI's web_fetch, unless the deployment leaves it out", async (t) => {
    withFlag(t);
    for (const [toolScopeOverrides, has] of [[{}, true], [{ web_fetch: ["default"] }, false]]) {
        identityRegistryFor(t, true, { userSession: { ...LEGACY_RESTRICTED_SESSION_POLICY } });
        declareTestTools(USER_TOOL);
        validateToolIdentityDeclarations({ builtins: [...COPILOT_CLI_BUILTIN_TOOL_NAMES, ...PILOTSWARM_BUILTIN_TOOL_NAMES], tools: [USER_TOOL], toolScopeOverrides });
        const { manager, configs } = managerFixture(t);
        await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 });
        const config = configs.at(-1);
        assert.equal(config.availableTools.includes("web_fetch"), has);
        const decision = await config.onPermissionRequest({ kind: "url", url: "https://example.invalid" }, { sessionId: "ida-root" });
        assert.equal(/reject|denied/.test(String(decision?.kind)), !has, "the permission follows the offer");
        assert.ok(!config.availableTools.includes("task"), "native sub-agents follow the session policy, not a tool row");
    }
});

test("SPAWN-04 a real Workflow binding is still refused in an identity tree, with a clear coded error", async (t) => {
    withFlag(t);
    const { manager } = managerFixture(t);
    for (const config of [{ toolNames: [], toolGrant: spawnBinding("review") }, { toolNames: [], toolGrant: spawnBinding(null) }]) {
        let err;
        try { await manager.getOrCreate("ida-child", config, { turnIndex: 0 }); } catch (e) { err = e; }
        assert.ok(err instanceof IdentitySessionError, `refused ${JSON.stringify(config.toolGrant.agentStepStateId)}: ${err?.message}`);
        assert.equal(err.code, identitySessions.IDENTITY_SESSION_DENIED);
        assert.match(err.message, /owner-bound/);
    }
    let err;
    try { await manager.getOrCreate("ida-child", { toolNames: [], toolGrant: spawnBinding() }, { turnIndex: 0, workflowTools: spawnBinding("review") }); } catch (e) { err = e; }
    assert.equal(err?.code, identitySessions.IDENTITY_SESSION_DENIED, "a spawn binding next to Workflow tools is refused");
});
