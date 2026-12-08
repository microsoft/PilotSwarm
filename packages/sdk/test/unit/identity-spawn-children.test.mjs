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
import { SessionManager } from "../../dist/session-manager.js";
import * as identitySessions from "../../dist/identity-sessions.js";
import * as toolPolicy from "../../dist/identity-tool-policy.js";
const { IdentitySessionError } = identitySessions;

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const ALICE = { provider: "test", subject: "alice" };
const ROWS = {
    "ida-root": { root: "ida-root", mode: "user" },
    "ida-child": { root: "ida-root", mode: "user" },
};
const identityOf = (id) => (ROWS[id]
    ? { mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: ROWS[id].root } : null);
const rowOf = (id) => (ROWS[id] ? { sessionId: id, owner: ALICE, state: "running", status: "running", isSystem: false } : null);

function withFlag(t) {
    const before = process.env[FLAG];
    process.env[FLAG] = "1";
    t.after(() => { if (before === undefined) delete process.env[FLAG]; else process.env[FLAG] = before; });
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
    const adoRest = { name: "ado_rest", description: "owner token", parameters: { type: "object", properties: {} }, handler: async () => ({}) };
    manager.setToolRegistry(new Map([["ado_rest", adoRest]]), { staticNames: new Set(["ado_rest"]) });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs };
}

/** The shape captureSpawnTools stored on children spawned before this fix. */
const spawnBinding = (stateId = "spawn") => ({
    policy: "node-parent-tools-v1", parentSessionId: "ida-root", owner: ALICE, config: {},
    capabilities: { selections: [] }, tools: [{ name: "ado_rest", schemaHash: "h" }], sourceRevisions: {}, excludedTools: [],
    boundAgentFingerprint: "", ...(stateId === null ? {} : { agentStepStateId: stateId }),
});

const NAMED = { name: "ado-work-item-manager", tools: ["ado_rest"] };

test("SPAWN-01 an identity parent's spawn, named or unnamed, with or without a grant, carries no Workflow binding", async (t) => {
    withFlag(t);
    const { manager } = managerFixture(t);
    for (const [agent, grant] of [[NAMED, ["ado_rest"]], [NAMED, undefined], [null, ["ado_rest"]], [null, "all"], [null, undefined]]) {
        const what = `${agent ? "named" : "unnamed"} grant=${JSON.stringify(grant)}`;
        const composition = await manager.captureSpawnTools("ida-root", { toolNames: [] }, grant, undefined, agent);
        assert.equal(composition.toolGrant, undefined, `${what}: no Workflow binding`);
    }
    const capped = await manager.captureSpawnTools("ida-root", { toolNames: [] }, ["ado_rest"], ["ado_rest"], NAMED);
    assert.deepEqual(capped, { toolCeiling: ["ado_rest"] }, "the tools ceiling is kept");
});

test("SPAWN-02 a child in an identity tree is offered no denied tool, and keeps ado_rest", async (t) => {
    withFlag(t);
    const { manager, configs } = managerFixture(t);
    for (const config of [{ toolNames: [] }, { toolNames: ["ado_rest"], boundAgentName: undefined }]) {
        await manager.getOrCreate("ida-child", config, { turnIndex: 0 });
        const offered = configs.at(-1).availableTools;
        assert.ok(offered.includes("ado_rest"));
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
    assert.ok(offered.includes("ado_rest"));
    assert.ok(!offered.includes("bash"), "CLI built-ins are not declared, so they are not offered");
    assert.ok(offered.every(name => !toolPolicy.isIdentityDeniedTool(name)), "no denied tool");
});

test("SPAWN-04 a real Workflow binding is still refused in an identity tree, with a clear coded error", async (t) => {
    withFlag(t);
    const { manager } = managerFixture(t);
    for (const config of [{ toolNames: [], toolGrant: spawnBinding("review") }, { toolNames: [], toolGrant: spawnBinding(null) }]) {
        let err;
        try { await manager.getOrCreate("ida-child", config, { turnIndex: 0 }); } catch (e) { err = e; }
        assert.ok(err instanceof IdentitySessionError, `refused ${JSON.stringify(config.toolGrant.agentStepStateId)}: ${err?.message}`);
        assert.equal(err.code, identitySessions.IDENTITY_SESSION_DENIED);
        assert.match(err.message, /Run-as-me/);
    }
    let err;
    try { await manager.getOrCreate("ida-child", { toolNames: [], toolGrant: spawnBinding() }, { turnIndex: 0, workflowTools: spawnBinding("review") }); } catch (e) { err = e; }
    assert.equal(err?.code, identitySessions.IDENTITY_SESSION_DENIED, "a spawn binding next to Workflow tools is refused");
});
