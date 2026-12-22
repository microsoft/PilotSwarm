/**
 * Canvas KV, canvas apps and facts in Run-as-me sessions are deployment settings (PILOTSWARM_USER_SESSION_CANVAS_KV,
 * _CANVAS_APPS and _FACTS), on by default as for regular sessions. Off (set explicitly): each tool refuses with the code it
 * always had (IDENTITY_TOOL_NOT_SUPPORTED for the canvas tools, IDENTITY_FACTS_DISABLED for facts, graph and skill search).
 * On: its normal handler runs. A flag a caller leaves out is the configured setting. A Workflow script step never runs one
 * (it has no session). The agent-package tools stay denied whatever the settings.
 *
 * Run: node --test test/unit/identity-user-session-tool-settings.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as policy from "../../dist/identity-tool-policy.js";
import * as identitySessions from "../../dist/identity-sessions.js";
import {
    DEFAULT_USER_SESSION_SETTINGS, USER_SESSION_SETTINGS_INVALID, configureUserSessionSettings, parseUserSessionSettings,
    resetUserSessionSettingsForTests, userSessionSettings,
} from "../../dist/user-session-settings.js";
import { createIdentityScriptToolCaller } from "../../dist/workflow/identity-script-tools.js";
import { createCanvasOperations } from "../../dist/canvas-operations.js";
import { createFactTools } from "../../dist/facts-tools.js";
import { runAsMeEligibility } from "../../dist/identity-eligibility.js";
import { SessionManager } from "../../dist/session-manager.js";
import { identityRegistryFor, useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

const NOT_SUPPORTED = "IDENTITY_TOOL_NOT_SUPPORTED";
const FACTS_OFF = "IDENTITY_FACTS_DISABLED";
const SCRIPT_DENIED = "IDENTITY_TOOL_DENIED";
const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const CANVAS_KV = ["canvas_kv"];
const CANVAS_APPS = ["publish_canvas_app", "find_canvas_app"];
const FACTS_GROUP = ["store_fact", "read_facts", "delete_fact", "bulk_store_facts", "facts_search", "facts_similar", "facts_read_uncrawled",
    "graph_search_nodes", "graph_upsert_node", "search_skills", "manage_embedder"];
const PACKAGE_TOOLS = Object.keys(policy.IDENTITY_DENIED_TOOLS);
const SESSION_CONTEXTS = ["root", "sub-agent", "workflow-agent-step"];
const BASE = { canvas: true, workflows: true, delegatedApp: true };
const ALL_OFF = { ...BASE, facts: false, canvasKv: false, canvasApps: false };
const ALL_ON = { ...BASE, facts: true, canvasKv: true, canvasApps: true };
const ALL_ON_ENV = { PILOTSWARM_USER_SESSION_CANVAS_KV: "true", PILOTSWARM_USER_SESSION_CANVAS_APPS: "true", PILOTSWARM_USER_SESSION_FACTS: "on" };
const ALL_OFF_ENV = { PILOTSWARM_USER_SESSION_CANVAS_KV: "false", PILOTSWARM_USER_SESSION_CANVAS_APPS: "false", PILOTSWARM_USER_SESSION_FACTS: "off" };
const text = (value) => JSON.stringify(value ?? null);

/** Run fn with this process's settings, then go back to unconfigured. */
async function withSettings(env, fn) {
    configureUserSessionSettings(parseUserSessionSettings(env));
    try { return await fn(); } finally { resetUserSessionSettingsForTests(); }
}

function withFlag(t, value) {
    identityRegistryFor(t, value === "1" || value === "true");
}

// ── Settings ─────────────────────────────────────────────────

test("SET-01 the three settings default to true, true and on, as for regular sessions", () => {
    const s = parseUserSessionSettings({});
    assert.equal(s.canvasKv, true);
    assert.equal(s.canvasApps, true);
    assert.equal(s.facts, "on");
    assert.equal(DEFAULT_USER_SESSION_SETTINGS.canvasKv, true);
    assert.equal(DEFAULT_USER_SESSION_SETTINGS.canvasApps, true);
    assert.equal(DEFAULT_USER_SESSION_SETTINGS.facts, "on");
});

test("SET-02 valid values from env and options; an option wins over env", () => {
    const on = parseUserSessionSettings({ PILOTSWARM_USER_SESSION_CANVAS_KV: "TRUE", PILOTSWARM_USER_SESSION_CANVAS_APPS: " true ",
        PILOTSWARM_USER_SESSION_FACTS: " On " });
    assert.deepEqual([on.canvasKv, on.canvasApps, on.facts], [true, true, "on"]);
    const off = parseUserSessionSettings({ PILOTSWARM_USER_SESSION_CANVAS_KV: "false", PILOTSWARM_USER_SESSION_CANVAS_APPS: "False",
        PILOTSWARM_USER_SESSION_FACTS: "OFF" });
    assert.deepEqual([off.canvasKv, off.canvasApps, off.facts], [false, false, "off"]);
    const opt = parseUserSessionSettings(ALL_ON_ENV, { canvasKv: false, canvasApps: "false", facts: "off" });
    assert.deepEqual([opt.canvasKv, opt.canvasApps, opt.facts], [false, false, "off"]);
    const opt2 = parseUserSessionSettings({}, { canvasKv: true, canvasApps: true, facts: "on" });
    assert.deepEqual([opt2.canvasKv, opt2.canvasApps, opt2.facts], [true, true, "on"]);
});

test("SET-03 a bad value gives USER_SESSION_SETTINGS_INVALID", () => {
    const bad = [
        [{ PILOTSWARM_USER_SESSION_CANVAS_KV: "1" }], [{ PILOTSWARM_USER_SESSION_CANVAS_KV: "on" }], [{ PILOTSWARM_USER_SESSION_CANVAS_KV: "" }],
        [{ PILOTSWARM_USER_SESSION_CANVAS_APPS: "yes" }], [{ PILOTSWARM_USER_SESSION_CANVAS_APPS: "" }],
        [{ PILOTSWARM_USER_SESSION_FACTS: "true" }], [{ PILOTSWARM_USER_SESSION_FACTS: "tree" }], [{ PILOTSWARM_USER_SESSION_FACTS: "" }],
        [{}, { facts: true }], [{}, { facts: "yes" }], [{}, { canvasKv: "maybe" }], [{}, { canvasApps: 1 }],
    ];
    for (const [env, options] of bad) {
        assert.throws(() => parseUserSessionSettings(env, options), (e) => e.code === USER_SESSION_SETTINGS_INVALID
            && e.message.startsWith(`${USER_SESSION_SETTINGS_INVALID}:`), text([env, options]));
    }
});

test("SET-04 the settings are read only when identity sessions are on, like the other five", () => {
    const saved = { ...process.env };
    try {
        for (const k of Object.keys(process.env)) if (k.startsWith("PILOTSWARM_USER_SESSION_")) delete process.env[k];
        useRunAsMeRegistry(false);
        process.env.PILOTSWARM_USER_SESSION_FACTS = "off";
        process.env.PILOTSWARM_USER_SESSION_CANVAS_KV = "false";
        resetUserSessionSettingsForTests();
        assert.equal(userSessionSettings().facts, "on", "identity sessions off: the env is not read (the defaults)");
        assert.equal(userSessionSettings().canvasKv, true);
        useRunAsMeRegistry(true);
        resetUserSessionSettingsForTests();
        assert.equal(userSessionSettings().facts, "off");
        assert.equal(userSessionSettings().canvasKv, false);
        process.env.PILOTSWARM_USER_SESSION_FACTS = "maybe";
        resetUserSessionSettingsForTests();
        assert.throws(() => userSessionSettings(), { code: USER_SESSION_SETTINGS_INVALID });
        useRunAsMeRegistry(false);
        resetUserSessionSettingsForTests();
        assert.equal(userSessionSettings().facts, "on", "identity sessions off: a bad value is ignored too");
    } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
        resetUserSessionSettingsForTests();
    }
});

// ── Policy ───────────────────────────────────────────────────

test("POL-01 the setting tools have class setting; they are offered whatever the flags; the package tools stay denied", () => {
    for (const name of [...CANVAS_KV, ...CANVAS_APPS, ...FACTS_GROUP]) {
        assert.equal(policy.toolCredentialClass(name), "setting", name);
        assert.equal(policy.explicitToolCredentialClass(name), "setting", name);
        assert.equal(policy.isIdentityDeniedTool(name), false, `${name} is not on the deny list`);
    }
    assert.ok(PACKAGE_TOOLS.length >= 10 && PACKAGE_TOOLS.every((name) => name.includes("agent_")), text(PACKAGE_TOOLS));
    const all = [...CANVAS_KV, ...CANVAS_APPS, ...FACTS_GROUP, ...PACKAGE_TOOLS, "wait"];
    for (const flags of [ALL_OFF, ALL_ON]) {
        for (const context of policy.IDENTITY_TOOL_CONTEXTS) {
            assert.deepEqual(policy.identityToolPolicy(all, context, flags), [...CANVAS_KV, ...CANVAS_APPS, ...FACTS_GROUP, "wait"],
                `${context}: the same tools offered, flags on or off`);
            for (const name of PACKAGE_TOOLS) {
                assert.equal(policy.identityToolRoute(name, context, flags), "refuse-denied", `${name} ${context}`);
                assert.equal(policy.identityRouteRefusal(name, "refuse-denied").code, NOT_SUPPORTED, name);
            }
        }
    }
    // A tool with no explicit class is still stamp; a tool name a setting does not cover keeps its class.
    assert.equal(policy.toolCredentialClass("zz_unclassified_tool"), "stamp");
    assert.equal(policy.toolCredentialClass("read_session_facts_stats"), "stamp");
    assert.equal(policy.toolCredentialClass("draw_canvas"), "tree-local");
    assert.equal(policy.toolCredentialClass("write_artifact"), "stamp");
});

test("POL-02 each flag off refuses with its unchanged code; on runs, in every session context", () => {
    for (const context of SESSION_CONTEXTS) {
        for (const name of CANVAS_KV) {
            assert.equal(policy.identityToolRoute(name, context, ALL_OFF), "refuse-flag-canvas-kv", `${name} ${context}`);
            assert.equal(policy.identityToolRoute(name, context, { ...ALL_OFF, canvasKv: true }), "run", `${name} ${context}`);
            assert.equal(policy.identityToolRoute(name, context, { ...ALL_ON, canvasKv: false }), "refuse-flag-canvas-kv", "only its own flag");
        }
        for (const name of CANVAS_APPS) {
            assert.equal(policy.identityToolRoute(name, context, ALL_OFF), "refuse-flag-canvas-apps", `${name} ${context}`);
            assert.equal(policy.identityToolRoute(name, context, { ...ALL_OFF, canvasApps: true }), "run", `${name} ${context}`);
            assert.equal(policy.identityToolRoute(name, context, { ...ALL_ON, canvasApps: false }), "refuse-flag-canvas-apps", "only its own flag");
        }
        for (const name of FACTS_GROUP) {
            assert.equal(policy.identityToolRoute(name, context, ALL_OFF), "refuse-flag-facts", `${name} ${context}`);
            assert.equal(policy.identityToolRoute(name, context, { ...ALL_OFF, facts: true }), "run", `${name} ${context}`);
            assert.equal(policy.identityToolRoute(name, context, { ...ALL_ON, facts: false }), "refuse-flag-facts", "only its own flag");
        }
    }
    // The refusal codes and texts.
    for (const name of [...CANVAS_KV, ...CANVAS_APPS]) {
        const refusal = policy.identityRouteRefusal(name, policy.identityToolRoute(name, "root", ALL_OFF));
        assert.equal(refusal.code, NOT_SUPPORTED, name);
        assert.match(refusal.message, new RegExp(`^Tool ${name} is not available in a Run-as-me session: its canvases are display-only`));
        assert.match(refusal.message, /Next: use a regular session/);
    }
    for (const name of FACTS_GROUP) assert.equal(policy.identityRouteRefusal(name, "refuse-flag-facts").code, FACTS_OFF, name);
});

test("POL-05 a setting flag a caller leaves out is the configured setting, never a fixed value; an explicit flag wins", async () => {
    const routes = (flags) => ["canvas_kv", "find_canvas_app", "read_facts"].map((name) => policy.identityToolRoute(name, "root", flags));
    await withSettings({}, async () => {
        assert.deepEqual(routes(BASE), ["run", "run", "run"], "the defaults are on");
        assert.deepEqual(routes(ALL_OFF), ["refuse-flag-canvas-kv", "refuse-flag-canvas-apps", "refuse-flag-facts"], "explicit off refuses");
        assert.deepEqual([policy.identitySettingFlag({}, "facts"), policy.identitySettingFlag(null, "canvasKv"), policy.identitySettingFlag({ canvasApps: "yes" }, "canvasApps")], [true, true, true]);
    });
    await withSettings(ALL_OFF_ENV, async () => {
        assert.deepEqual(routes(BASE), ["refuse-flag-canvas-kv", "refuse-flag-canvas-apps", "refuse-flag-facts"], "configured off");
        assert.deepEqual(routes(ALL_ON), ["run", "run", "run"], "explicit on wins");
        assert.deepEqual([policy.identitySettingFlag({}, "facts"), policy.identitySettingFlag({}, "canvasKv"), policy.identitySettingFlag({}, "canvasApps")], [false, false, false]);
        // The guard and a session config follow the same rule.
        assert.deepEqual(identitySessions.identityTreeSettingFlags({}), { facts: false, canvasKv: false, canvasApps: false });
        assert.deepEqual(identitySessions.identityTreeSettingFlags({ identityTreeFacts: true }), { facts: true, canvasKv: false, canvasApps: false });
    });
    await withSettings({}, async () => {
        assert.deepEqual(identitySessions.identityTreeSettingFlags(undefined), { facts: true, canvasKv: true, canvasApps: true });
        assert.deepEqual(identitySessions.identityTreeSettingFlags({ identityTreeCanvasKv: false }), { facts: true, canvasKv: false, canvasApps: true });
    });
});

test("POL-03 script steps: off keeps the setting's code; on is still refused (a script has no session)", () => {
    for (const name of CANVAS_KV) {
        assert.equal(policy.identityToolRoute(name, "script-step", ALL_OFF), "refuse-flag-canvas-kv");
        assert.equal(policy.identityToolRoute(name, "script-step", ALL_ON), "refuse-script-no-session");
    }
    for (const name of CANVAS_APPS) {
        assert.equal(policy.identityToolRoute(name, "script-step", ALL_OFF), "refuse-flag-canvas-apps");
        assert.equal(policy.identityToolRoute(name, "script-step", ALL_ON), "refuse-script-no-session");
    }
    for (const name of FACTS_GROUP) {
        assert.equal(policy.identityToolRoute(name, "script-step", ALL_OFF), "refuse-flag-facts");
        assert.equal(policy.identityToolRoute(name, "script-step", ALL_ON), "refuse-script-no-session");
    }
    // Display-only canvases still run host-side, whatever the new settings.
    assert.equal(policy.identityToolRoute("draw_canvas", "script-step", ALL_ON), "host-canvas");
    assert.equal(policy.identityToolRoute("draw_canvas", "script-step", ALL_OFF), "host-canvas");
});

test("POL-04 an application tool named like a facts tool is refused while facts are off and is stamp while they are on", () => {
    const name = "graph_example_app_tool";
    assert.equal(policy.isIdentityFactsOffTool(name), true);
    assert.equal(policy.explicitToolCredentialClass(name), null, "not a platform tool: no class");
    assert.equal(policy.identityToolRoute(name, "root", ALL_OFF), "refuse-flag-facts");
    assert.equal(policy.identityToolRoute(name, "root", ALL_ON), "refuse-stamp", "facts on never runs an unclassified tool");
});

// ── The turn's guard ─────────────────────────────────────────

const GUARD_OFF = { treeFactsEnabled: false, treeCanvasKvEnabled: false, treeCanvasAppsEnabled: false };

test("GUARD-01 off: canvas KV and apps refuse with IDENTITY_TOOL_NOT_SUPPORTED, facts with IDENTITY_FACTS_DISABLED; on: each handler runs", async () => {
    const names = [...CANVAS_KV, ...CANVAS_APPS, ...FACTS_GROUP, ...PACKAGE_TOOLS];
    for (const context of SESSION_CONTEXTS) {
        const ran = [];
        const make = () => names.map((name) => ({ name, handler: async () => { ran.push(name); return "ran"; } }));
        for (const tool of identitySessions.guardIdentitySessionToolHandlers(make(), { durableSessionId: "ida-root", treeCanvasEnabled: true, ...GUARD_OFF }, context)) {
            const result = await tool.handler({}, { sessionId: "ida-root" });
            const code = FACTS_GROUP.includes(tool.name) ? FACTS_OFF : NOT_SUPPORTED;
            assert.equal(result?.resultType, "failure", `${context} ${tool.name}: ${text(result)}`);
            assert.equal(result.code, code, `${context} ${tool.name}`);
        }
        assert.deepEqual(ran, [], `${context}: nothing ran with the settings off`);
        const on = { durableSessionId: "ida-root", treeCanvasEnabled: true, treeFactsEnabled: true, treeCanvasKvEnabled: true, treeCanvasAppsEnabled: true };
        for (const tool of identitySessions.guardIdentitySessionToolHandlers(make(), on, context)) {
            const result = await tool.handler({}, { sessionId: "ida-root" });
            if (PACKAGE_TOOLS.includes(tool.name)) assert.equal(result?.code, NOT_SUPPORTED, `${context} ${tool.name} stays denied`);
            else assert.equal(result, "ran", `${context} ${tool.name} runs with its setting on`);
        }
        assert.deepEqual(ran, [...CANVAS_KV, ...CANVAS_APPS, ...FACTS_GROUP], `${context}: each setting tool ran once; no package tool ran`);
    }
});

test("GUARD-02 one flag on runs only its own tools", async () => {
    const names = [...CANVAS_KV, ...CANVAS_APPS, ...FACTS_GROUP];
    for (const [opt, own] of [["treeCanvasKvEnabled", CANVAS_KV], ["treeCanvasAppsEnabled", CANVAS_APPS], ["treeFactsEnabled", FACTS_GROUP]]) {
        const ran = [];
        const guarded = identitySessions.guardIdentitySessionToolHandlers(
            names.map((name) => ({ name, handler: async () => { ran.push(name); return "ran"; } })), { ...GUARD_OFF, [opt]: true });
        for (const tool of guarded) await tool.handler({}, {});
        assert.deepEqual(ran, own, opt);
    }
});

test("GUARD-03 options left out follow the configured settings: the defaults run every setting tool; configured off refuses", async () => {
    const names = [...CANVAS_KV, ...CANVAS_APPS, ...FACTS_GROUP];
    const run = async () => {
        const ran = [];
        const guarded = identitySessions.guardIdentitySessionToolHandlers(
            names.map((name) => ({ name, handler: async () => { ran.push(name); return "ran"; } })), { treeCanvasEnabled: true });
        const codes = [];
        for (const tool of guarded) { const result = await tool.handler({}, {}); if (result !== "ran") codes.push(result?.code); }
        return { ran, codes };
    };
    await withSettings({}, async () => assert.deepEqual(await run(), { ran: names, codes: [] }, "defaults: on"));
    await withSettings(ALL_OFF_ENV, async () => {
        const { ran, codes } = await run();
        assert.deepEqual(ran, [], "configured off: nothing ran");
        assert.deepEqual(codes, names.map((name) => (FACTS_GROUP.includes(name) ? FACTS_OFF : NOT_SUPPORTED)));
    });
});

// ── Script steps ─────────────────────────────────────────────

function scriptCaller() {
    const identity = { mode: "user", provider: "test", subject: "alice", rootSessionId: "ida-root", identity: "user", binding: "owner-token-broker" };
    const hostCanvas = [];
    const call = createIdentityScriptToolCaller({
        ownerTool: () => null, audit: null, canvas: async (name) => { hostCanvas.push(name); return { ok: true }; },
    }, {
        catalog: { getSessionIdentity: async () => identity }, parentSessionIdOf: async () => "ida-root", workflowSessionId: "ida-wf",
        runId: "run-1", revision: 1, irSha256: "a".repeat(64), nodeExecutionId: "nx-1", step: 1, signal: new AbortController().signal,
    });
    return { call, hostCanvas };
}
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error?.code ?? null; } };

test("SCRIPT-01 a script's canvas KV, canvas app and facts calls: off keeps the setting's code, on is IDENTITY_TOOL_DENIED", async () => {
    await withSettings(ALL_OFF_ENV, async () => {
        const { call, hostCanvas } = scriptCaller();
        for (const name of [...CANVAS_KV, ...CANVAS_APPS]) assert.equal(await codeOf(call(name, {})), NOT_SUPPORTED, name);
        for (const name of FACTS_GROUP) assert.equal(await codeOf(call(name, {})), FACTS_OFF, name);
        for (const name of PACKAGE_TOOLS) assert.equal(await codeOf(call(name, {})), NOT_SUPPORTED, name);
        assert.deepEqual(hostCanvas, []);
    });
    for (const env of [ALL_ON_ENV, {}]) {
        await withSettings(env, async () => {
            const { call, hostCanvas } = scriptCaller();
            for (const name of [...CANVAS_KV, ...CANVAS_APPS, ...FACTS_GROUP]) assert.equal(await codeOf(call(name, {})), SCRIPT_DENIED, `${name} ${text(env)}`);
            for (const name of PACKAGE_TOOLS) assert.equal(await codeOf(call(name, {})), NOT_SUPPORTED, `${name} stays denied`);
            assert.deepEqual(hostCanvas, [], "none of them runs host-side");
        });
    }
});

// ── Handlers ─────────────────────────────────────────────────

const IDENTITIES = {
    "ida-root": { mode: "user", provider: "test", subject: "alice", rootSessionId: "ida-root", identity: "user", binding: "owner-token-broker" },
    "ida-x": { mode: "user", provider: "test", subject: "alice", rootSessionId: "ida-root", identity: "user", binding: "owner-token-broker" },
    "idb-root": { mode: "user", provider: "test", subject: "bob", rootSessionId: "idb-root", identity: "user", binding: "owner-token-broker" },
    "m-alice": { mode: "default", provider: null, subject: null, rootSessionId: "m-alice", identity: "default", binding: "ambient" },
};
const PARENTS = { "ida-x": "idb-root" };

/** A store that records every call as `label.method` and answers null; `own` methods are not recorded. */
function recordingStore(label, calls, own = {}) {
    return new Proxy(own, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop !== "string" || prop === "then") return undefined;
            return async () => { calls.push(`${label}.${prop}`); return null; };
        },
    });
}
function canvasWorld(writer) {
    const calls = [];
    const catalog = recordingStore("catalog", calls, {
        getSessionIdentity: async (id) => IDENTITIES[id] ?? null,
        getSession: async (id) => (IDENTITIES[id] ? { sessionId: id, parentSessionId: PARENTS[id] ?? null, sessionKind: "agent" } : null),
    });
    const ops = createCanvasOperations({ catalog, artifactStore: recordingStore("artifacts", calls), factStore: recordingStore("facts", calls),
        writerSessionId: writer, workerNodeId: "unit", agentIdentity: null, mode: "agent" });
    return { calls, ops };
}

test("HANDLER-01 canvas_kv in a Run-as-me session: off refuses before any store call; on goes past the identity check", async () => {
    await withSettings({ PILOTSWARM_USER_SESSION_CANVAS_KV: "false" }, async () => {
        const world = canvasWorld("ida-root");
        const result = await world.ops.canvasKv({ op: "list" });
        assert.equal(result?.code, NOT_SUPPORTED, text(result));
        assert.equal(result.error, policy.identityRouteRefusal("canvas_kv", "refuse-flag-canvas-kv").message);
        assert.deepEqual(world.calls, []);
    });
    // On: the default.
    await withSettings({}, async () => {
        const world = canvasWorld("ida-root");
        const result = await world.ops.canvasKv({ op: "list" });
        assert.notEqual(result?.code, NOT_SUPPORTED, text(result));
        assert.ok(world.calls.length > 0, `it reached the canvas store: ${text(result)}`);
        // The tree rule still applies: another tree's canvas is refused before any read.
        const other = canvasWorld("ida-x");
        const refused = await other.ops.canvasKv({ op: "list", session_id: "idb-root" });
        assert.match(String(refused?.error), /canvas_kv refused: a Run-as-me session can use only its own canvas/, text(refused));
        assert.deepEqual(other.calls, [], "nothing was read");
    });
});

test("HANDLER-02 publish_canvas_app in a Run-as-me session: off refuses; on publishes only a canvas of its own tree", async () => {
    const APP = { name: "release-board", description: "Use when several approvers sign off a release train together." };
    await withSettings({ PILOTSWARM_USER_SESSION_CANVAS_APPS: "false" }, async () => {
        const world = canvasWorld("ida-root");
        const result = await world.ops.publishCanvasApp({ ...APP });
        assert.equal(result?.code, NOT_SUPPORTED, text(result));
        assert.deepEqual(world.calls, []);
    });
    await withSettings({ PILOTSWARM_USER_SESSION_CANVAS_APPS: "true" }, async () => {
        const world = canvasWorld("ida-root");
        const result = await world.ops.publishCanvasApp({ ...APP });
        assert.notEqual(result?.code, NOT_SUPPORTED, text(result));
        assert.match(String(result?.error), /no canvas has been drawn/, "it ran on to the canvas read");
        const other = canvasWorld("ida-x");
        const refused = await other.ops.publishCanvasApp({ ...APP, session_id: "idb-root" });
        assert.match(String(refused?.error), /publish_canvas_app refused/, text(refused));
        assert.deepEqual(other.calls, [], "nothing was read or written");
        // A managed writer still never publishes a Run-as-me session's canvas.
        const managed = canvasWorld("m-alice");
        assert.match(String((await managed.ops.publishCanvasApp({ ...APP })).error), /no canvas has been drawn/);
    });
});

test("HANDLER-03 facts_search from a Run-as-me session: refused while facts are off; with facts on it runs and drops other trees' facts", async () => {
    const rows = [
        { key: "a", value: 1, sessionId: "ida-root", scopeKey: "session:ida-root:a" },
        { key: "b", value: 1, sessionId: "idb-root", scopeKey: "session:idb-root:b" },
        { key: "s", value: 1, shared: true, scopeKey: "shared:s" },
    ];
    const store = { capabilities: { search: true, embedder: false }, searchFacts: async () => ({ count: rows.length, mode: "lexical", facts: rows.map((r) => ({ ...r, score: 1 })) }) };
    const catalog = {
        getSessionIdentity: async (id) => IDENTITIES[id] ?? null,
        getSessionIdentities: async (ids) => new Map(ids.filter((id) => IDENTITIES[id]).map((id) => [id, IDENTITIES[id]])),
    };
    const search = () => createFactTools({ factStore: store, enhancedFactStore: store, catalog, agentIdentity: "x" }).find((t) => t.name === "facts_search");
    await withSettings({ PILOTSWARM_USER_SESSION_FACTS: "off" }, async () => {
        const result = await search().handler({ query: "k", mode: "lexical" }, { sessionId: "ida-root" });
        assert.equal(result?.code, "IDENTITY_SESSION_DENIED", text(result));
    });
    // On: the default.
    await withSettings({}, async () => {
        const result = await search().handler({ query: "k", mode: "lexical" }, { sessionId: "ida-root" });
        assert.equal(result?.code, undefined, text(result));
        const seen = (result?.facts ?? []).map((f) => f.sessionId ?? "shared");
        assert.deepEqual(seen, ["ida-root"], "only this tree's facts come back");
    });
});

test("ELIG-01 eligibility follows the settings", () => {
    const opts = (flags) => ({ catalog: {}, flags: { ...flags, relay: true } });
    const agent = { name: "a", tools: ["canvas_kv", "find_canvas_app", "read_facts", "publish_agent_package"] };
    assert.deepEqual(runAsMeEligibility(agent, opts(ALL_OFF)).blockers.map((b) => [b.name, b.reason]), [
        ["canvas_kv", "canvas KV is off as you on this deployment"],
        ["find_canvas_app", "canvas apps are off as you on this deployment"],
        ["read_facts", "the fact store is off as you"],
        ["publish_agent_package", `not available as you: ${policy.IDENTITY_DENIED_TOOLS.publish_agent_package}`],
    ]);
    assert.deepEqual(runAsMeEligibility(agent, opts(ALL_ON)).blockers.map((b) => b.name), ["publish_agent_package"]);
});

test("PROMPT-01 the Run-as-me note names only what the settings leave off", () => {
    const off = identitySessions.identitySessionUnavailableNote({ canvas: true, workflows: true });
    assert.match(off, /facts are not available/i);
    assert.match(off, /Interactive canvases \(responseContract\), canvas_kv, publishing and the app catalog are not available/);
    const on = identitySessions.identitySessionUnavailableNote({ canvas: true, workflows: true, facts: true, canvasKv: true, canvasApps: true });
    assert.doesNotMatch(on, /## Not available in this session/);
    assert.match(on, /Interactive canvases \(responseContract\) are not available/);
    assert.match(on, /canvas_kv stores this canvas's shared state/);
    assert.match(on, /publish_canvas_app publishes a canvas to the whole deployment/);
    const kvOnly = identitySessions.identitySessionUnavailableNote({ canvas: true, workflows: true, canvasKv: true });
    assert.match(kvOnly, /Interactive canvases \(responseContract\), publishing and the app catalog are not available/);
    const base = "# Agent\n\n## Facts Table\n\nfacts here\n\n## Other\n\nkept";
    assert.match(identitySessions.identitySessionBasePrompt(base, null, { facts: true }), /## Facts Table/);
    assert.doesNotMatch(identitySessions.identitySessionBasePrompt(base, null, {}), /## Facts Table/);
});

// ── A Run-as-me session built by the session manager ─────────

const ALICE = { provider: "test", subject: "alice" };
const ROWS = { "ida-root": { root: "ida-root", owner: ALICE } };
function managerFixture(t) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-settings-"));
    const configs = [];
    const storeCalls = [];
    const manager = new SessionManager(undefined, null, {}, home);
    manager.setFactStore(new Proxy({ capabilities: { search: false, embedder: false } }, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop !== "string" || prop === "then") return undefined;
            return async () => { storeCalls.push(prop); return { count: 0, facts: [], stored: 1, deleted: true }; };
        },
    }));
    const open = (config) => {
        configs.push(config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return { disconnect: async () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) } } };
    };
    manager.ensureClient = async () => ({ createSession: async (c) => open(c), resumeSession: async (_id, c) => open(c), deleteSession: async () => {} });
    manager.setSessionCatalog({
        cmsSchema: "cms_settings",
        getSessionIdentity: async (id) => (ROWS[id] ? { mode: "user", ...ALICE, rootSessionId: ROWS[id].root, identity: "user", binding: "owner-token-broker" } : null),
        getSessionIdentities: async (ids) => new Map(ids.filter((id) => ROWS[id]).map((id) => [id, { mode: "user", ...ALICE, rootSessionId: ROWS[id].root, identity: "user", binding: "owner-token-broker" }])),
        getSession: async (id) => (ROWS[id] ? { sessionId: id, owner: ALICE, rootSessionId: ROWS[id].root, state: "running", status: "running", isSystem: false } : null),
    });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs, storeCalls };
}
const toolOf = (config, name) => (config.tools ?? []).find((tool) => tool.name === name);

test("SM-01 settings off: canvas KV, canvas apps and facts are offered but refuse with their codes; the store is never called", async (t) => {
    withFlag(t, "1");
    await withSettings(ALL_OFF_ENV, async () => {
        const { manager, configs, storeCalls } = managerFixture(t);
        await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 });
        const config = configs.at(-1);
        for (const name of ["canvas_kv", "find_canvas_app", "store_fact"]) assert.ok(config.availableTools.includes(name), `${name} is offered`);
        const stored = await toolOf(config, "store_fact").handler({ key: "k", value: 1 }, { sessionId: "ida-root" });
        assert.equal(stored?.code, FACTS_OFF, text(stored));
        // A facts tool name the session is not offered is refused with the facts code before its route.
        const notOffered = await config.onPermissionRequest({ kind: "custom-tool", toolName: "graph_example_app_tool" }, {});
        assert.equal(notOffered.kind, "reject");
        assert.match(notOffered.feedback, new RegExp(`^${FACTS_OFF}:`));
        for (const name of PACKAGE_TOOLS) {
            const decision = await config.onPermissionRequest({ kind: "custom-tool", toolName: name }, {});
            assert.equal(decision.kind, "reject", name);
            assert.match(decision.feedback, new RegExp(`^${NOT_SUPPORTED}:`), name);
        }
        assert.deepEqual(storeCalls, []);
        assert.doesNotMatch(JSON.stringify(config.systemMessage ?? null), /canvas_kv stores this canvas/);
    });
});

test("SM-02 settings on (the defaults): the tools run their handlers; a permission request for an offered one goes to its handler", async (t) => {
    withFlag(t, "1");
    await withSettings({}, async () => {
        const { manager, configs, storeCalls } = managerFixture(t);
        await manager.getOrCreate("ida-root", { toolNames: [] }, { turnIndex: 0 });
        const config = configs.at(-1);
        for (const name of ["canvas_kv", "find_canvas_app", "publish_canvas_app", "store_fact", "read_facts"]) {
            assert.ok(config.availableTools.includes(name), `${name} is offered`);
            const decision = await config.onPermissionRequest({ kind: "custom-tool", toolName: name }, { sessionId: "ida-root" });
            assert.match(String(decision?.kind), /^approve/, `${name}: goes to its handler`);
        }
        const stored = await toolOf(config, "store_fact").handler({ key: "k", value: 1 }, { sessionId: "ida-root" });
        assert.notEqual(stored?.code, FACTS_OFF, text(stored));
        assert.ok(storeCalls.includes("storeFact"), `store_fact reached the fact store: ${storeCalls}`);
        // An unclassified facts-like name is stamp with facts on, never run.
        const notOffered = await config.onPermissionRequest({ kind: "custom-tool", toolName: "graph_example_app_tool" }, {});
        assert.equal(notOffered.kind, "reject");
        assert.match(notOffered.feedback, /^IDENTITY_USER_AUTH_UNAVAILABLE:/);
        // The agent-package tools stay denied.
        for (const name of PACKAGE_TOOLS) {
            const decision = await config.onPermissionRequest({ kind: "custom-tool", toolName: name }, {});
            assert.equal(decision.kind, "reject", name);
            assert.match(decision.feedback, new RegExp(`^${NOT_SUPPORTED}:`), name);
        }
        assert.match(JSON.stringify(config.systemMessage ?? null), /canvas_kv stores this canvas/);
    });
});
