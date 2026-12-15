/**
 * M5-04: no agent package is published, imported or changed from a Run-as-me session, and no canvas app while
 * PILOTSWARM_USER_SESSION_CANVAS_APPS is off (set off here; it is on by default).
 *
 * The turn's identity guard (guardIdentitySessionToolHandlers) refuses every IDENTITY_DENIED_TOOLS entry before its
 * handler runs. This suite checks the layer under it: each publish path's own handler, called directly with a Run-as-me
 * (identity mode "user") session, refuses with the deny-list refusal (IDENTITY_TOOL_NOT_SUPPORTED, the code the canvas
 * handler already returns) before it reads or writes any store, and a managed session's call is not refused by it.
 *
 * Paths: stage_agent_package_edit, propose_agent_patch, publish_agent_package, set_agent_package_enabled,
 * pin_agent_package_version and import_agent_package (agent-manager-tools.ts), and publish_canvas_app
 * (canvas-operations.ts). The portal's package operations are covered in app/web/test/identity-package-publish.test.mjs.
 *
 * Last, every tool name in the policy's lists must be a tool something registers, so a renamed or retired tool cannot
 * stay on the list and look covered.
 *
 * Run: node --test test/unit/identity-package-publish-refusal.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentManagerTools } from "../../dist/agent-manager-tools.js";
import { createCanvasOperations } from "../../dist/canvas-operations.js";
import { guardIdentitySessionToolHandlers } from "../../dist/identity-sessions.js";
import * as policy from "../../dist/identity-tool-policy.js";
import { COPILOT_NATIVE_TOOL_NAMES, reservedPlatformToolNames } from "../../dist/reserved-tool-names.js";
import { NATIVE_SUBAGENT_TOOLS } from "../../dist/native-subagents.js";
import { configureUserSessionSettings, parseUserSessionSettings } from "../../dist/user-session-settings.js";

// The canvas-app case covers PILOTSWARM_USER_SESSION_CANVAS_APPS=false; the unconfigured default is true.
configureUserSessionSettings(parseUserSessionSettings({ PILOTSWARM_USER_SESSION_CANVAS_APPS: "false" }));

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const NOT_SUPPORTED = "IDENTITY_TOOL_NOT_SUPPORTED";
const ME = "ida-root";
const MANAGED = "m-alice";
const IDENTITIES = {
    [ME]: { mode: "user", provider: "test", subject: "alice", rootSessionId: ME },
    [MANAGED]: { mode: "managed", provider: null, subject: null, rootSessionId: MANAGED },
};
const VIEWER = { provider: "test", subject: "alice", isAdmin: false, isSystemPrincipal: false };
const text = (value) => JSON.stringify(value ?? null);

function withFlag(t, value) {
    const before = process.env[FLAG];
    if (value === undefined) delete process.env[FLAG];
    else process.env[FLAG] = value;
    t.after(() => {
        if (before === undefined) delete process.env[FLAG];
        else process.env[FLAG] = before;
    });
}

/** A store that records every call (read or write) as `label.method` and answers null. `own` methods are not recorded. */
function recordingStore(label, calls, own = {}, answer = async () => null) {
    return new Proxy(own, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop !== "string" || prop === "then") return undefined;
            return async (...args) => {
                calls.push(`${label}.${prop}`);
                return answer(prop, ...args);
            };
        },
    });
}

/** The agent-manager write bundle of one session, on recording stores. */
function packageWorld(sessionId, { lookup } = {}) {
    const calls = [];
    const policyReads = [];
    const catalog = recordingStore("catalog", calls, { getSessionIdentity: lookup ?? (async (id) => IDENTITIES[id] ?? null) });
    const artifactStore = recordingStore("artifacts", calls, {}, async (method) => {
        // Nothing is staged: a staging read finds no artifact.
        if (method === "downloadArtifactText") throw new Error("not found");
        return null;
    });
    // The import allowlist is read only when a fetch is about to be checked; empty, so nothing is ever fetched.
    const importPolicy = { get entries() { policyReads.push("entries"); return []; }, mode: "replace", configPath: null };
    const tools = createAgentManagerTools({ catalog, artifactStore, sessionId, resolveViewer: async () => VIEWER, importPolicy });
    return { calls, policyReads, tools, byName: new Map(tools.map((tool) => [tool.name, tool])) };
}

// Each package publish or change tool, a call to it, and what its handler reaches when it runs (null: the import allowlist).
const PACKAGE_CASES = [
    ["stage_agent_package_edit", { package: "p", files: { "agents/x.agent.md": "---\nname: x\n---\nhi" } }, "artifacts.uploadArtifact"],
    ["propose_agent_patch", { package: "p" }, "artifacts.downloadArtifactText"],
    ["publish_agent_package", { package: "p", semver: "1.0.0", approved_by: "alice" }, "artifacts.downloadArtifactText"],
    ["set_agent_package_enabled", { package: "p", enabled: false }, "catalog.setAgentPackageEnabled"],
    ["pin_agent_package_version", { package: "p", semver: "1.0.0" }, "catalog.pinAgentPackageVersion"],
    ["import_agent_package", { url: "https://packages.example.com/p.tgz", dry_run: false }, null],
];

function assertDenyListRefusal(name, result, route = "refuse-denied") {
    const expected = policy.identityRouteRefusal(name, route);
    assert.equal(result?.code, NOT_SUPPORTED, `${name}: ${text(result)}`);
    assert.equal(result.error, expected.message, `${name}: the deny-list refusal text`);
}

for (const [name, args, reached] of PACKAGE_CASES) {
    test(`M5-04 ${name}: its handler refuses a Run-as-me session with ${NOT_SUPPORTED} and touches no store`, async () => {
        assert.equal(policy.isIdentityDeniedTool(name), true, `${name} is on the deny list`);
        const world = packageWorld(ME);
        const tool = world.byName.get(name);
        assert.ok(tool, `${name} is in the agent-manager bundle`);
        assertDenyListRefusal(name, await tool.handler(structuredClone(args), { sessionId: ME, toolCallId: `call-${name}` }));
        assert.deepEqual(world.calls, [], `${name}: no catalog, registry or artifact call`);
        assert.deepEqual(world.policyReads, [], `${name}: no import fetch was checked or made`);
    });

    test(`M5-04 ${name}: control, a managed session's call is not refused by the identity check`, async () => {
        const world = packageWorld(MANAGED);
        const result = await world.byName.get(name).handler(structuredClone(args), { sessionId: MANAGED, toolCallId: `call-${name}` });
        assert.notEqual(result?.code, NOT_SUPPORTED, `${name}: ${text(result)}`);
        assert.doesNotMatch(text(result), /IDENTITY_/, `${name}: no identity refusal`);
        if (reached) assert.ok(world.calls.includes(reached), `${name}: its handler ran and reached ${reached} (${world.calls.join(", ")})`);
        else assert.ok(world.policyReads.length > 0, `${name}: its handler ran and checked the import allowlist`);
    });
}

test("M5-04 a failed identity lookup refuses the package tools when identity sessions are on, and changes nothing when they are off", async (t) => {
    const broken = async () => { throw new Error("lookup down"); };
    withFlag(t, "1");
    for (const [name, args] of PACKAGE_CASES) {
        const world = packageWorld(ME, { lookup: broken });
        assertDenyListRefusal(name, await world.byName.get(name).handler(structuredClone(args), { sessionId: ME }));
        assert.deepEqual(world.calls, [], `${name}: nothing was read or written`);
        assert.deepEqual(world.policyReads, [], `${name}: no import fetch`);
    }
    delete process.env[FLAG];
    const world = packageWorld(MANAGED, { lookup: broken });
    const result = await world.byName.get("set_agent_package_enabled").handler({ package: "p", enabled: true }, { sessionId: MANAGED });
    assert.notEqual(result?.code, NOT_SUPPORTED, text(result));
    assert.ok(world.calls.includes("catalog.setAgentPackageEnabled"), "identity sessions off: the handler runs as before");
});

test("M5-04 the identity guard over the real agent-manager bundle refuses each publish path too (the layer above the handler)", async () => {
    const world = packageWorld(ME);
    const guarded = new Map(guardIdentitySessionToolHandlers(world.tools, { durableSessionId: ME }).map((tool) => [tool.name, tool]));
    for (const [name, args] of PACKAGE_CASES) {
        const result = await guarded.get(name).handler(structuredClone(args), { sessionId: ME });
        assert.equal(result?.resultType, "failure", `${name}: ${text(result)}`);
        assert.equal(result.code, NOT_SUPPORTED, `${name}: ${text(result)}`);
    }
    assert.deepEqual(world.calls, [], "nothing was read or written");
    assert.deepEqual(world.policyReads, [], "no import fetch");
});

// ── publish_canvas_app ───────────────────────────────────────────

function canvasWorld(writer) {
    const calls = [];
    const catalog = recordingStore("catalog", calls, { getSessionIdentity: async (id) => IDENTITIES[id] ?? null });
    const ops = createCanvasOperations({
        catalog, artifactStore: recordingStore("artifacts", calls), factStore: recordingStore("facts", calls),
        writerSessionId: writer, workerNodeId: "unit", agentIdentity: null, mode: "agent",
    });
    return { calls, ops };
}
const APP = { name: "release-board", description: "Use when several approvers sign off a release train together." };

test(`M5-04 publish_canvas_app: its handler refuses a Run-as-me session with ${NOT_SUPPORTED} and touches no store`, async () => {
    assert.equal(policy.isIdentityDeniedTool("publish_canvas_app"), false, "a setting (PILOTSWARM_USER_SESSION_CANVAS_APPS), not the deny list");
    const world = canvasWorld(ME);
    assertDenyListRefusal("publish_canvas_app", await world.ops.publishCanvasApp({ ...APP }), "refuse-flag-canvas-apps");
    assert.deepEqual(world.calls, [], "no catalog, artifact or fact store call");
});

test("M5-04 publish_canvas_app: control, a managed session's publish is not refused by the identity check", async () => {
    const world = canvasWorld(MANAGED);
    const result = await world.ops.publishCanvasApp({ ...APP });
    assert.notEqual(result?.code, NOT_SUPPORTED, text(result));
    assert.match(String(result?.error), /no canvas has been drawn/, "it ran on to the canvas read");
    assert.ok(world.calls.includes("catalog.getSessionEventsBefore"), world.calls.join(", "));
});

// ── The policy's lists name only registered tools ────────────────

const SDK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MCP_SRC = path.resolve(SDK, "../app/mcp/src");

function filesUnder(dir, pattern) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "dist" ? [] : filesUnder(full, pattern);
        return pattern.test(entry.name) ? [full] : [];
    });
}
const literals = (source, re) => [...source.matchAll(re)].map((match) => match[1]);
const withoutComments = (source) => source.replace(/\/\/[^\n]*/g, "");

/** The names each list of identity-tool-policy.ts spells out (spreads of other modules' lists are checked there). */
function policyListNames() {
    const source = fs.readFileSync(path.join(SDK, "src/identity-tool-policy.ts"), "utf8");
    const block = (start, end) => {
        const from = source.indexOf(start);
        assert.ok(from >= 0, `identity-tool-policy.ts has ${start}`);
        const to = source.indexOf(end, from);
        assert.ok(to > from, `${start} ends with ${JSON.stringify(end)}`);
        return withoutComments(source.slice(from, to));
    };
    const lists = {
        IDENTITY_DENIED_TOOLS: literals(block("export const IDENTITY_DENIED_TOOLS", "});"), /^\s*([a-z][a-z0-9_]*)\s*:/gm),
        TREE_LOCAL_TOOLS: literals(block("const TREE_LOCAL_TOOLS", "\n]);"), /"([^"]+)"/g),
        STAMP_TOOLS: literals(block("const STAMP_TOOLS", "\n]);"), /"([^"]+)"/g),
        CANVAS_TOOLS: literals(block("const CANVAS_TOOLS =", ";"), /"([^"]+)"/g),
        FACT_TOOLS: literals(block("const FACT_TOOLS =", ";"), /"([^"]+)"/g),
        WORKFLOW_TOOLS: literals(block("const WORKFLOW_TOOLS =", ";"), /"([^"]+)"/g),
    };
    // The parse found the lists (a broken parse must not pass as "nothing stale").
    assert.ok(lists.IDENTITY_DENIED_TOOLS.includes("publish_agent_package") && lists.IDENTITY_DENIED_TOOLS.length >= 10, text(lists.IDENTITY_DENIED_TOOLS));
    assert.ok(lists.TREE_LOCAL_TOOLS.includes("use_package") && lists.TREE_LOCAL_TOOLS.includes("spawn_agent"), text(lists.TREE_LOCAL_TOOLS));
    assert.ok(lists.STAMP_TOOLS.includes("write_artifact") && lists.STAMP_TOOLS.includes("list_sessions"), text(lists.STAMP_TOOLS));
    assert.ok(lists.CANVAS_TOOLS.includes("draw_canvas") && lists.FACT_TOOLS.includes("store_fact") && lists.WORKFLOW_TOOLS.includes("spawn_workflow"));
    return lists;
}

/** Every tool name something in this repository registers. */
function registeredToolNames() {
    const names = new Set([...reservedPlatformToolNames(), ...COPILOT_NATIVE_TOOL_NAMES, ...NATIVE_SUBAGENT_TOOLS]);
    // SDK tools: defineTool("<name>", ...).
    for (const file of filesUnder(path.join(SDK, "src"), /\.ts$/)) {
        if (path.basename(file) === "identity-tool-policy.ts") continue;
        for (const name of literals(fs.readFileSync(file, "utf8"), /defineTool\(\s*["']([A-Za-z0-9_.-]+)["']/g)) names.add(name);
    }
    // The PilotSwarm MCP server's tools: server.registerTool("<name>", ...).
    for (const file of filesUnder(MCP_SRC, /\.ts$/)) {
        for (const name of literals(fs.readFileSync(file, "utf8"), /registerTool\(\s*["']([A-Za-z0-9_.-]+)["']/g)) names.add(name);
    }
    // Worker tool modules of the SDK's examples ({ name: "<name>", handler }).
    for (const file of filesUnder(path.join(SDK, "examples"), /\.(mjs|js)$/)) {
        for (const name of literals(fs.readFileSync(file, "utf8"), /\bname:\s*["']([a-z][a-z0-9_]*)["']/g)) names.add(name);
    }
    // A Copilot CLI built-in with no source in this repository (the CLI's shell family: bash, read_bash, write_bash, ...).
    names.add("write_bash");
    return names;
}

test("M5-04 every tool name in the identity tool policy's lists is a registered tool (no stale names)", () => {
    const registered = registeredToolNames();
    assert.ok(registered.has("publish_agent_package") && registered.has("push_agent_package") && registered.has("create_session_clone"),
        "the registered universe holds SDK, MCP-server and example tools");
    const stale = [];
    for (const [list, names] of Object.entries(policyListNames())) {
        for (const name of names) if (!registered.has(name)) stale.push(`${list}: ${name}`);
    }
    assert.deepEqual(stale, [], "remove these names from identity-tool-policy.ts: nothing registers a tool of that name");
});

test("M5-04 every package publish tool is on the deny list and is a registered tool", () => {
    const registered = registeredToolNames();
    for (const name of [...PACKAGE_CASES.map(([name]) => name),
        "push_agent_package", "republish_agent_package_version", "set_agent_package_scope", "delete_agent_package"]) {
        assert.equal(policy.isIdentityDeniedTool(name), true, `${name} is on IDENTITY_DENIED_TOOLS`);
        assert.ok(registered.has(name), `${name} is registered somewhere`);
        assert.equal(policy.identityRouteRefusal(name, "refuse-denied")?.code, NOT_SUPPORTED, name);
    }
});
