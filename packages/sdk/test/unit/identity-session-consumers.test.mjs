/**
 * ASME-DELEAK commit 3a-2 (BC16, plan rev 2; Architect O3 ruling 03:49Z points 1, 2 and 5): each session key is read from
 * the bound identity's frozen `policy.session`, never from the provider kind or ownerBound.
 *
 * - The legacy contract (no block) keeps today's Run-as-me restrictions for the owner-bound "user" identity: no native
 *   tasks, no custom agents or file hooks, no teardown resume, eligible agents only, no Workflow binding.
 * - A declared regular block on the same owner-bound identity gives the regular session for every key, cold and warm.
 *
 * Run: node --test test/unit/identity-session-consumers.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../dist/session-manager.js";
import { declareToolIdentity, validateToolIdentityDeclarations } from "../../dist/identity-registry.js";
import { identityRegistryFor, declareRunAsMeToolAccess } from "../helpers/identity-registry.mjs";

const ALICE = { provider: "test", subject: "alice" };
const REGULAR = Object.freeze({ nativeSubagents: true, customAgents: true, fileHooks: true, teardownResume: true,
    skills: "any", workflowBinding: true, agents: "any" });
const RESTRICTED = Object.freeze({ nativeSubagents: false, customAgents: false, fileHooks: false, teardownResume: false,
    skills: "byName", workflowBinding: false, agents: "eligible" });

const ROWS = {
    "ida-root": { root: "ida-root", mode: "user" },
    "m-alice": { root: "m-alice", mode: "default" },
};
const identityOf = (id) => {
    const r = ROWS[id];
    if (!r) return null;
    return { mode: r.mode, provider: r.mode === "user" ? ALICE.provider : null, subject: r.mode === "user" ? ALICE.subject : null,
        rootSessionId: r.root, identity: r.mode, binding: r.mode === "user" ? "owner-token-broker" : "ambient" };
};
const catalog = () => ({
    cmsSchema: "cms_idconsumers",
    getSessionIdentity: async (id) => identityOf(id),
    getSession: async (id) => (ROWS[id] ? { sessionId: id, owner: ALICE, state: "running", status: "running", isSystem: false } : null),
});

/** A SessionManager on stubbed Copilot transport (native tasks on for the worker); each SDK config it opened. */
function managerFixture(t) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-consumers-"));
    const configs = [];
    const manager = new SessionManager(undefined, null, { nativeSubagents: "sync" }, home);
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
    manager.setSessionCatalog(catalog());
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs };
}

async function open(t, userSession) {
    identityRegistryFor(t, true, userSession ? { userSession } : {});
    const { manager, configs } = managerFixture(t);
    await manager.getOrCreate("m-alice", { toolNames: [] }, { turnIndex: 0 });
    const plain = configs.at(-1);
    await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 });
    const identity = configs.at(-1);
    return { manager, plain, identity, configs, managed: manager.sessions.get("ida-root") };
}

test("legacy contract: the owner-bound identity without policy.session keeps today's restrictions, frozen at seal", async (t) => {
    const { manager, plain, identity, managed } = await open(t, null);
    assert.deepEqual({ ...managed.config.identitySessionPolicy }, RESTRICTED);
    assert.equal(managed.config.nativeSubagents, "off");
    assert.equal(manager.sessions.get("m-alice").config.nativeSubagents, "sync", "the worker runs native tasks for a regular session");
    assert.deepEqual(identity.customAgents ?? [], []);
    assert.equal(identity.enableFileHooks, false);
    assert.notDeepEqual(plain.enableFileHooks, false, "a regular session's file hooks are not forced off");
    assert.equal(await manager._teardownResumeAllowed("ida-root"), false);
    await assert.rejects(manager.assertRunAsMeChildAgent("ida-root", { name: "helper" }), /This identity is not available for helper/);
});

test("declared regular: the same owner-bound identity gets the regular session for every key", async (t) => {
    const { manager, plain, identity, managed } = await open(t, REGULAR);
    assert.deepEqual({ ...managed.config.identitySessionPolicy }, REGULAR);
    assert.equal(managed.config.nativeSubagents, "sync");
    assert.deepEqual(identity.customAgents, plain.customAgents);
    assert.equal(identity.enableFileHooks, plain.enableFileHooks);
    assert.equal(await manager._teardownResumeAllowed("ida-root"), true);
    await manager.assertRunAsMeChildAgent("ida-root", { name: "helper" });
});

test("declared restricted keys apply by exact identity; a warm resume keeps the frozen policy", async (t) => {
    // Native tasks on, custom agents off: each key applies on its own (custom agents run only where native tasks do).
    const mixed = { ...REGULAR, customAgents: false, fileHooks: false, agents: "eligible" };
    const { manager, plain, identity, managed } = await open(t, mixed);
    assert.equal(managed.config.nativeSubagents, "sync", "nativeSubagents stays as declared");
    assert.ok((plain.customAgents ?? []).length > 0, "the regular session has custom agents here");
    assert.deepEqual(identity.customAgents ?? [], [], "customAgents: false removes them");
    assert.equal(identity.enableFileHooks, false);
    await assert.rejects(manager.assertRunAsMeChildAgent("ida-root", { name: "helper" }), /This identity is not available/);
    await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 1 });
    assert.deepEqual({ ...manager.sessions.get("ida-root").config.identitySessionPolicy }, mixed);
});

test("offer equals call after the warm session is dropped and rebuilt: the same frozen policy and the same offered tools", async (t) => {
    const { manager, identity, configs, managed } = await open(t, null);
    const before = { policy: { ...managed.config.identitySessionPolicy }, offered: identity.availableTools ? [...identity.availableTools] : null };
    await manager.dropWarmSession("ida-root");
    await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 1 });
    const rebuilt = manager.sessions.get("ida-root");
    assert.notEqual(rebuilt, managed, "a new warm session");
    assert.deepEqual({ ...rebuilt.config.identitySessionPolicy }, before.policy);
    assert.equal(rebuilt.config.nativeSubagents, "off");
    assert.equal(await manager._teardownResumeAllowed("ida-root"), false);
    const after = configs.at(-1);
    assert.notEqual(after, identity, "the SDK session was opened again");
    assert.deepEqual(after.availableTools ? [...after.availableTools] : null, before.offered, "the same offered tools");
    for (const name of after.availableTools ?? []) {
        const decision = await after.onPermissionRequest({ kind: "custom-tool", toolName: name }, {});
        assert.notEqual(decision?.kind, "reject", `${name}: offered, so the call is not refused by policy`);
    }
    const denied = await after.onPermissionRequest({ kind: "custom-tool", toolName: "publish_agent_package" }, {});
    assert.equal(denied?.kind, "reject", "a name the legacy identity is denied is refused at call");
});

// Security correction (3a-2 changed tests): the offer above may be empty and the rebuild re-reads one unchanged policy.
// The cases below give the session a real tool, call its handler, and change the registration between the drop and
// the resume, as a new worker release does (the registry is sealed once per worker process).
const PROBE = "ida_probe";

/** One application tool whose handler records each run; registered on the manager as a worker registers its tools. */
function withProbe(manager) {
    const runs = [];
    manager.setToolRegistry(new Map([[PROBE, { name: PROBE, description: "Probe.", parameters: { type: "object", properties: {} },
        handler: async () => { runs.push(PROBE); return { ok: true }; } }]]), { staticNames: new Set([PROBE]) });
    return runs;
}

/** The probe's row: visible to `visibleTo`, validated as a worker validates at startup. */
function probeRow(visibleTo) {
    if (visibleTo.includes("user")) { declareRunAsMeToolAccess({ tools: [PROBE] }); return; }
    declareToolIdentity(`tool:${PROBE}`, { visibleTo, runAs: "inherit" });
    validateToolIdentityDeclarations({ builtins: [], tools: [PROBE] });
}

const offeredOf = (config) => {
    const declared = (config.tools ?? []).map((tool) => tool.name);
    return config.availableTools ? declared.filter((name) => config.availableTools.includes(name)) : declared;
};

/** The offered probe, called through the session's own handler and permission check. */
async function callProbe(config) {
    const decision = await config.onPermissionRequest({ kind: "custom-tool", toolName: PROBE }, {});
    const tool = (config.tools ?? []).find((candidate) => candidate.name === PROBE);
    if (decision?.kind === "reject" || !tool) return { offered: Boolean(tool), refused: decision?.kind === "reject" };
    return { offered: true, refused: false, result: await tool.handler({}, { sessionId: config.sessionId, toolCallId: "call-probe" }) };
}

async function openWithProbe(t, userSession, visibleTo = ["default", "user"]) {
    identityRegistryFor(t, true, userSession ? { userSession } : {});
    probeRow(visibleTo);
    const { manager, configs } = managerFixture(t);
    const runs = withProbe(manager);
    await manager.getOrCreate("ida-root", { toolNames: [PROBE] }, { turnIndex: 0 });
    return { manager, configs, runs };
}

/** As a new worker release: the warm session is gone, and the registration is sealed again with `userSession`. */
async function resumeUnder(t, manager, userSession, visibleTo) {
    await manager.dropWarmSession("ida-root");
    identityRegistryFor(t, true, userSession ? { userSession } : {});
    probeRow(visibleTo);
    await manager.getOrCreate("ida-root", { toolNames: [PROBE] }, { turnIndex: 1 });
}

test("offer and call after a warm rebuild: the offer is not empty and the offered tool's handler runs", async (t) => {
    const { manager, configs, runs } = await openWithProbe(t, REGULAR);
    await manager.dropWarmSession("ida-root");
    await manager.getOrCreate("ida-root", { toolNames: [PROBE] }, { turnIndex: 1 });
    const after = configs.at(-1);
    assert.equal(configs.length, 2, "the SDK session was opened again");
    assert.ok(offeredOf(after).includes(PROBE), "the rebuilt session offers the probe (a non-empty offer)");
    const call = await callProbe(after);
    assert.equal(call.refused, false, "the offered probe is not refused at call");
    assert.deepEqual(call.result, { ok: true });
    assert.deepEqual(runs, [PROBE], "its handler ran once");
    assert.deepEqual({ ...manager.sessions.get("ida-root").config.identitySessionPolicy }, REGULAR);
    await manager.assertRunAsMeChildAgent("ida-root", { name: "helper" });
});

test("a changed policy on resume revokes: the rebuilt session takes the new registration, not the old frozen policy", async (t) => {
    const { manager, configs, runs } = await openWithProbe(t, REGULAR);
    const first = configs.at(-1);
    assert.ok(offeredOf(first).includes(PROBE));
    assert.equal((await callProbe(first)).refused, false);
    assert.deepEqual(runs, [PROBE]);
    assert.equal(manager.sessions.get("ida-root").config.nativeSubagents, "sync");

    // The new release narrows the session (RESTRICTED) and removes the probe's row for the owner-bound identity.
    await resumeUnder(t, manager, RESTRICTED, ["default"]);
    const after = configs.at(-1);
    const rebuilt = manager.sessions.get("ida-root");
    assert.deepEqual({ ...rebuilt.config.identitySessionPolicy }, RESTRICTED, "the new policy, not the one frozen before the drop");
    assert.equal(rebuilt.config.nativeSubagents, "off");
    assert.deepEqual(after.customAgents ?? [], []);
    assert.equal(after.enableFileHooks, false);
    assert.equal(await manager._teardownResumeAllowed("ida-root"), false);
    await assert.rejects(manager.assertRunAsMeChildAgent("ida-root", { name: "helper" }), /This identity is not available for helper/);
    assert.equal(offeredOf(after).includes(PROBE), false, "the revoked probe is not offered");
    const call = await callProbe(after);
    assert.equal(call.result, undefined, "the revoked probe does not run");
    assert.deepEqual(runs, [PROBE], "no second run");
});

test("an old-release transition works: a session that ran under the legacy contract resumes under a declared block, offer and call", async (t) => {
    const { manager, configs, runs } = await openWithProbe(t, null);
    assert.deepEqual({ ...manager.sessions.get("ida-root").config.identitySessionPolicy }, RESTRICTED, "the legacy contract: today's restrictions");
    assert.equal((await callProbe(configs.at(-1))).refused, false, "the probe runs under the legacy contract too");

    await resumeUnder(t, manager, REGULAR, ["default", "user"]);
    const after = configs.at(-1);
    const rebuilt = manager.sessions.get("ida-root");
    assert.deepEqual({ ...rebuilt.config.identitySessionPolicy }, REGULAR, "the declared block applies to the resumed session");
    assert.equal(rebuilt.config.nativeSubagents, "sync");
    assert.equal(await manager._teardownResumeAllowed("ida-root"), true);
    await manager.assertRunAsMeChildAgent("ida-root", { name: "helper" });
    assert.ok(offeredOf(after).includes(PROBE), "a non-empty offer after the transition");
    const call = await callProbe(after);
    assert.deepEqual(call.result, { ok: true }, "and the call runs");
    assert.deepEqual(runs, [PROBE, PROBE]);
});
