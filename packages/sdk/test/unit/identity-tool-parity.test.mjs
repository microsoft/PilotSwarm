/**
 * One tool policy for Run-as-me sessions.
 *
 * Generated parity: for every session context and every combination of tree settings, the same session is built
 * twice through the real SessionManager assembly, once regular and once Run-as-me. The Run-as-me session must be
 * offered exactly the regular session's PilotSwarm tools minus IDENTITY_DENIED_TOOLS. Then every offered tool is called
 * through the turn's real handlers, and each call must follow its credential class:
 *   delegated  -> the broker (the user's token), never the cluster identity;
 *   tree-local -> its normal handler (or the tree setting's refusal when that setting is off);
 *   stamp      -> a clear IDENTITY_USER_AUTH_UNAVAILABLE tool result, not a crash.
 * No tool is named in an expectation, so a tool added anywhere is covered without a test edit.
 *
 * Run: node --test test/unit/identity-tool-parity.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../dist/session-manager.js";
import * as identitySessions from "../../dist/identity-sessions.js";
import * as policy from "../../dist/identity-tool-policy.js";
import * as userFetch from "../../dist/identity-user-fetch.js";
import { FIXTURE_RESOURCE, FIXTURE_RESOURCE_HOST, fixtureKeyProviderEnv, BEARER_CREDENTIAL } from "../support/identity-token-fixture.mjs";
import { createIdentityScriptToolCaller } from "../../dist/workflow/identity-script-tools.js";
import { declaredToolIdentities, identityRegistry, toolIdentityDeclaration } from "../../dist/identity-registry.js";
import { configureUserSessionSettings, parseUserSessionSettings, resetUserSessionSettingsForTests } from "../../dist/user-session-settings.js";
import { declareRunAsMeToolAccess, useRunAsMeRegistry } from "../helpers/identity-registry.mjs";

useRunAsMeRegistry();

const FLAG = "PILOTSWARM_IDENTITY_SESSIONS";
const CANARY = "CANARY-eyJ0eXAiOiJKV1Qi.parity-canary.sig";
const ALICE = { provider: "test", subject: "alice" };
const ALICE_USER = { id: "example-alice", providerDisplayName: "Alice Owner" };
const USER_TOOL = "example_rest";
const STAMP_TOOL = "example_stamp_tool";
const APP_TOOLS = [USER_TOOL, STAMP_TOOL];
const ROOT = "par-root";
const CHILD = "par-child";
const WORKFLOW = "par-wf";
const STEP = "par-wf-agent";
const PARENT = { [ROOT]: null, [CHILD]: ROOT, [WORKFLOW]: ROOT, [STEP]: WORKFLOW };

function withEnv(t, values) {
    const before = {};
    for (const [k, v] of Object.entries(values)) { before[k] = process.env[k]; process.env[k] = v; }
    t.after(() => { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

function fakeCopilotSession(sessionId, plans, results, config) {
    const listeners = [];
    let registered = new Map();
    const emit = (event) => { for (const l of [...listeners]) if (!l.type || l.type === event.type) l.fn(event); };
    return {
        sessionId,
        registerTools(tools) { registered = new Map(tools.map(tool => [tool.name, tool])); },
        on(typeOrFn, fn) {
            const entry = typeof typeOrFn === "function" ? { fn: typeOrFn } : { type: typeOrFn, fn };
            listeners.push(entry);
            return () => { const i = listeners.indexOf(entry); if (i >= 0) listeners.splice(i, 1); };
        },
        async send() {
            const plan = plans.get(sessionId) ?? [];
            setImmediate(async () => {
                for (const name of plan) {
                    const tool = registered.get(name);
                    let result; let threw = null;
                    try { result = tool ? await tool.handler({}, { sessionId: `cli-${sessionId}`, toolCallId: `call-${name}` }) : undefined; }
                    catch (error) { threw = error; }
                    results.push({ sessionId, tool: name, offered: Boolean(tool), result, threw });
                }
                emit({ type: "assistant.message", data: { content: "done", messageId: "m1" } });
                emit({ type: "session.idle", data: {} });
            });
            return "msg-1";
        },
        abort: async () => {},
        disconnect: async () => {},
        getMessages: async () => [],
        rpc: {
            tasks: { list: async () => ({ tasks: [] }), cancel: async () => ({ cancelled: true }) },
            tools: { initializeAndValidate: async () => ({}), getCurrentMetadata: async () => ({ tools: (config.tools ?? [])
                .filter(tool => !config.availableTools || config.availableTools.includes(tool.name))
                .map(tool => ({ name: tool.name, description: tool.description ?? "", parameters: tool.parameters ?? {} })) }) },
        },
    };
}

/** The application's tool that declares `identityCredential: "user"`: it acts as the owner through ctx.userFetch. */
function stubUserTool(calls) {
    return {
        name: USER_TOOL,
        description: "Call the Example API.",
        parameters: { type: "object", properties: { path: { type: "string" } } },
        identityCredential: "user",
        handler: async () => {
            const ctx = globalThis[Symbol.for("pilotswarm.identityToolContext")]?.getStore?.();
            const url = `https://${FIXTURE_RESOURCE_HOST}/v1/me`;
            let res;
            if (ctx) {
                res = await ctx.userFetch({ audience: FIXTURE_RESOURCE, describe: { routeTemplate: "/v1/me", target: "me", readOnly: true } },
                    url, { method: "GET", headers: { Accept: "application/json" } });
            } else { calls.mi.push(url); res = new Response(JSON.stringify({ authenticatedUser: { id: "cluster-mi" } }), { status: 200 }); }
            return { url, status: res.status, ok: res.ok, body: await res.json() };
        },
    };
}

/** The application's tool that declares `identityCredential: "stamp"`: it uses the deployment's own credential. */
function stubStampTool(calls) {
    return {
        name: STAMP_TOOL,
        description: "Call the Example API with the deployment's credential.",
        parameters: { type: "object", properties: {} },
        identityCredential: "stamp",
        handler: async () => { calls.mi.push(STAMP_TOOL); return { ok: true }; },
    };
}

function ownerDelegation(calls, identityOf) {
    const broker = {
        async getToken(req) { calls.broker.push(req); return { token: CANARY, credential: BEARER_CREDENTIAL, expiresAt: Date.now() + 3_600_000, lease: { id: "lease-1" } }; },
        async assertCurrent() {},
    };
    const fetchImpl = async (url, init) => {
        calls.fetch.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ authenticatedUser: ALICE_USER, authorizedUser: ALICE_USER }),
            { status: 200, headers: { "content-type": "application/json" } });
    };
    const catalog = { identityTokenStore: () => ({}), recordEvents: async () => {}, getSessionIdentity: async (id) => identityOf(id) };
    const delegation = userFetch.createIdentityUserDelegation({ catalog, env: { ...fixtureKeyProviderEnv(), [FLAG]: "1" }, toolAudit: "off",
        broker, fetch: fetchImpl, log: () => {} });
    assert.ok(delegation, "the worker delegation is built");
    return delegation;
}

/** One SessionManager whose tree is either regular ("default") or Run-as-me ("user"), with the given tree settings. */
function managerFixture(t, mode, flags) {
    const home = fs.mkdtempSync(join(tmpdir(), "ps-identity-parity-"));
    const configs = new Map();
    const plans = new Map();
    const results = [];
    const calls = { mi: [], broker: [], fetch: [] };
    const identityOf = (id) => (id in PARENT
        ? (mode === "user" ? { mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: ROOT, identity: "user", binding: "owner-token-broker" }
            : { mode: "default", provider: null, subject: null, rootSessionId: ROOT, identity: "default", binding: "ambient" })
        : null);
    const rowOf = (id) => (id in PARENT ? { sessionId: id, owner: ALICE, state: "running", status: "running", isSystem: false,
        ...(PARENT[id] ? { parentSessionId: PARENT[id] } : {}), ...(id === WORKFLOW ? { sessionKind: "workflow" } : {}) } : null);
    const manager = new SessionManager(undefined, null, {}, home);
    manager.setFactStore({
        supportsIdentityScoping: flags.facts,
        readFacts: async () => ({ count: 0, facts: [] }),
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    });
    const open = (config) => {
        configs.set(config.sessionId, config);
        fs.mkdirSync(join(home, config.sessionId), { recursive: true });
        return fakeCopilotSession(config.sessionId, plans, results, config);
    };
    manager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
    manager.setSessionCatalog({
        cmsSchema: "cms_idparity",
        getSessionIdentity: async (id) => identityOf(id),
        getSession: async (id) => rowOf(id),
        getSessionCreationConfig: async () => null,
        ...(flags.workflows ? { workflowStore: () => ({
            readAgentToolLimit: async () => null,
            readAgentInvocation: async () => ({ childSessionId: STEP, workflowSessionId: WORKFLOW }),
            readNodeExecution: async () => ({ nodeId: "step", state: "pending" }),
        }) } : {}),
    });
    // As the worker does: the declarations are registered on every worker; the delegate only where user tokens are on.
    const appTools = [stubUserTool(calls), stubStampTool(calls)];
    userFetch.attachIdentityToolDelegates(appTools, flags.delegatedApp ? ownerDelegation(calls, identityOf) : null);
    manager.setToolRegistry(new Map(appTools.map(tool => [tool.name, tool])), { staticNames: new Set(APP_TOOLS) });
    // The deployment's explicit Run-as-me access (an omission admits the default identity only).
    declareRunAsMeToolAccess({ tools: [USER_TOOL], stampTools: [STAMP_TOOL] });
    t.after(async () => {
        for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id);
        fs.rmSync(home, { recursive: true, force: true });
    });
    return { manager, configs, plans, results, calls };
}

/** The PilotSwarm tools a built session is offered: what it declares, cut by its availableTools when it has one. */
function offeredTools(config) {
    const declared = (config.tools ?? []).map(tool => tool.name);
    return config.availableTools ? declared.filter(name => config.availableTools.includes(name)) : declared;
}

const CONTEXTS = {
    root: { id: ROOT, config: { toolNames: [...APP_TOOLS] }, options: { turnIndex: 0 } },
    "sub-agent": { id: CHILD, config: { toolNames: [...APP_TOOLS] }, options: { turnIndex: 0 } },
    // A step with no stored tool limit: it is offered what its context offers.
    "workflow-agent-step": { id: STEP, config: { toolNames: [...APP_TOOLS], workflowAgentChild: true },
        options: { turnIndex: 0, workflowAgentTools: { workflowSessionId: WORKFLOW, nodeExecutionId: "par-node-1" } } },
};

function flagSets() {
    const out = [];
    for (let bits = 0; bits < 16; bits++) {
        out.push({ canvas: Boolean(bits & 1), facts: Boolean(bits & 2), workflows: Boolean(bits & 4), delegatedApp: Boolean(bits & 8) });
    }
    return out;
}
const label = (flags) => Object.entries(flags).map(([k, v]) => `${k}=${v ? "on" : "off"}`).join(",");
/**
 * The facts bit sets the three shared-data settings together (on by default): PILOTSWARM_USER_SESSION_FACTS,
 * _CANVAS_KV and _CANVAS_APPS. The flags passed to the policy leave canvasKv and canvasApps out, so they follow these.
 */
const sharedDataSettings = (flags) => ({
    PILOTSWARM_USER_SESSION_FACTS: flags.facts ? "on" : "off",
    PILOTSWARM_USER_SESSION_CANVAS_KV: String(flags.facts),
    PILOTSWARM_USER_SESSION_CANVAS_APPS: String(flags.facts),
});

/**
 * The canvas setting cannot be off for a session the real assembly builds: a Run-as-me session is only recognised
 * through the catalog's identity lookup, and that same lookup is what keeps canvases in the tree. So the session
 * contexts cover canvas=on (8 flag sets each); the script-step context covers all 16.
 */
const sessionFlagSets = flagSets().filter(flags => flags.canvas);

const text = (r) => (typeof r === "string" ? r : JSON.stringify(r ?? null));
const covered = { combos: 0, tools: 0, scriptCombos: 0, scriptCalls: 0 };

for (const [context, spec] of Object.entries(CONTEXTS)) {
    for (const flags of sessionFlagSets) {
        test(`PARITY ${context} ${label(flags)}: Run-as-me tools = regular tools - IDENTITY_DENIED_TOOLS; each call follows its class`, async (t) => {
            withEnv(t, { [FLAG]: "1", ...fixtureKeyProviderEnv() });
            // workflows=on: the deployment lets Run-as-me sessions run Workflows, with agent steps. facts: the shared-data settings.
            configureUserSessionSettings(parseUserSessionSettings({ ...sharedDataSettings(flags), ...(flags.workflows
                ? { PILOTSWARM_USER_SESSION_WORKFLOWS: "true" } : {}) }));
            t.after(resetUserSessionSettingsForTests);
            const regular = managerFixture(t, "default", flags);
            const identity = managerFixture(t, "user", flags);
            const open = async (fx) => {
                try { return { session: await fx.manager.getOrCreate(spec.id, structuredClone(spec.config), structuredClone(spec.options)) }; }
                catch (error) { return { error }; }
            };
            const [reg, idn] = [await open(regular), await open(identity)];
            if (context === "workflow-agent-step" && !flags.workflows) {
                // Without the tree's Workflows no Run-as-me agent step exists; it is refused before any session opens.
                assert.ok(idn.error, "the Run-as-me step is refused without the tree's Workflows");
                assert.match(String(idn.error.message), /a Workflow cannot run in a Run-as-me session/);
                assert.equal(identity.configs.has(spec.id), false);
                covered.combos++;
                return;
            }
            assert.ifError(reg.error);
            assert.ifError(idn.error);
            const normal = offeredTools(regular.configs.get(spec.id));
            const asMe = offeredTools(identity.configs.get(spec.id));
            const expected = normal.filter(name => !policy.isIdentityDeniedTool(name));
            assert.deepEqual([...asMe].sort(), [...new Set(expected)].sort(),
                `${context} ${label(flags)}: missing=${expected.filter(n => !asMe.includes(n))} extra=${asMe.filter(n => !expected.includes(n))}`);
            for (const denied of Object.keys(policy.IDENTITY_DENIED_TOOLS)) assert.ok(!asMe.includes(denied), `${denied} is not offered`);
            // The permission check lets every offered tool through to its handler, and refuses the rest.
            const permission = identity.configs.get(spec.id).onPermissionRequest;
            for (const name of asMe) {
                const decision = await permission({ kind: "custom-tool", toolName: name }, {});
                assert.notEqual(decision?.kind, "reject", `${name}: the permission check passes an offered tool`);
            }
            for (const name of [...Object.keys(policy.IDENTITY_DENIED_TOOLS), "task", "web_fetch", "zz_unclassified_tool"]) {
                const decision = await permission({ kind: "custom-tool", toolName: name }, {});
                assert.equal(decision?.kind, "reject", `${name}: refused by the permission check`);
            }
            // No identity-only shell exclusion (Q1): the CLI shell and file tools pass like a regular session's.
            for (const request of [{ kind: "shell", fullCommandText: "true" }, { kind: "write", fileName: "/tmp/x" }, { kind: "custom-tool", toolName: "bash" }]) {
                const decision = await permission(request, {});
                assert.notEqual(decision?.kind, "reject", `${request.kind}/${request.toolName ?? ""}: the shell and file tools run as you`);
            }

            // Every offered tool, called through the turn's real handlers.
            identity.plans.set(spec.id, asMe);
            await idn.session.runTurn("Call every tool once.");
            const byTool = new Map(identity.results.filter(r => r.sessionId === spec.id).map(r => [r.tool, r]));
            for (const name of asMe) {
                const call = byTool.get(name);
                assert.ok(call?.offered, `${name} has a handler in the turn`);
                const route = policy.identityToolRoute(name, context, flags);
                const cls = policy.toolCredentialClass(name);
                if (policy.isIdentityFactsOffTool(name) && !flags.facts) {
                    assert.equal(call.result?.code, "IDENTITY_FACTS_DISABLED", name);
                } else if (cls === "stamp") {
                    assert.equal(call.threw, null, `${name}: the refusal is a tool result, not a crash`);
                    assert.equal(call.result?.resultType, "failure", `${name}: a failure tool result (${text(call.result)})`);
                    assert.match(text(call.result), new RegExp(`IDENTITY_USER_AUTH_UNAVAILABLE[\\s\\S]*${name}`), `${name}: names the tool`);
                } else if (cls === "delegated") {
                    if (flags.delegatedApp) {
                        assert.equal(call.threw, null, `${name}: ${call.threw?.message}`);
                        assert.equal(call.result?.body?.authenticatedUser?.id, ALICE_USER.id, `${name} acts as the user: ${text(call.result)}`);
                    } else {
                        assert.match(text(call.result) + String(call.threw?.message ?? ""), /IDENTITY_SESSION_DENIED/, `${name}: no delegate, refused`);
                    }
                } else if (route !== "run") {
                    const refused = policy.identityRouteRefusal(name, route);
                    assert.match(text(call.result), new RegExp(refused.code), `${name}: refused by its tree setting (${route})`);
                } else {
                    // Its normal handler ran: whatever it answered, it is not an identity refusal.
                    assert.doesNotMatch(text(call.result), /IDENTITY_(USER_AUTH_UNAVAILABLE|TOOL_NOT_SUPPORTED|FACTS_DISABLED)/,
                        `${name}: runs its normal handler (${text(call.result).slice(0, 200)})`);
                }
            }
            assert.deepEqual(identity.calls.mi, [], "the cluster identity was never used");
            assert.ok(identity.calls.fetch.every(call => call.authorization === `Bearer ${CANARY}`), "every user-credential call carried the user's token");
            covered.combos++;
            covered.tools += asMe.length;
        });
    }
}

test("PARITY coverage: every tool a regular session is offered has an explicit credential class", async (t) => {
    withEnv(t, { [FLAG]: "1", ...fixtureKeyProviderEnv() });
    const all = new Set();
    for (const [, spec] of Object.entries(CONTEXTS)) {
        const fx = managerFixture(t, "default", { canvas: true, facts: true, workflows: true, delegatedApp: true });
        await fx.manager.getOrCreate(spec.id, structuredClone(spec.config), structuredClone(spec.options));
        for (const name of (fx.configs.get(spec.id).tools ?? []).map(tool => tool.name)) all.add(name);
    }
    assert.ok(all.size > 20, `a regular session is offered tools (${all.size})`);
    const unclassified = [...all].filter(name => policy.explicitToolCredentialClass(name) === null);
    assert.deepEqual(unclassified, [], `classify these tools in identity-tool-policy.ts: ${unclassified.join(", ")}`);
    assert.equal(policy.toolCredentialClass("zz_unclassified_tool"), "stamp", "an unknown tool is stamp (fail closed)");
});

test("SCOPE-LINT every PilotSwarm tool a regular session is offered is a fixed-default built-in binding; deployment tools are not", async (t) => {
    withEnv(t, { [FLAG]: "1", ...fixtureKeyProviderEnv() });
    const appTools = new Set([USER_TOOL, STAMP_TOOL, ...policy.delegatedToolNames()]);
    const pilotswarmTools = (await regularToolUniverse(t)).filter((name) => !appTools.has(name));
    assert.ok(pilotswarmTools.length > 20, `PilotSwarm tools are offered (${pilotswarmTools.length})`);
    const declared = declaredToolIdentities();
    const undeclared = pilotswarmTools.filter((name) => !declared.has(`builtin:${name}`));
    assert.deepEqual(undeclared, [], `declare these built-ins in the defining module (builtinToolIdentity): ${undeclared.join(", ")}`);
    const defaultId = identityRegistry().defaultIdentity().id;
    for (const name of pilotswarmTools) {
        const row = toolIdentityDeclaration(`builtin:${name}`);
        assert.deepEqual(JSON.parse(JSON.stringify(row.runAs)), { kind: "exact", id: defaultId }, `${name} runs as the default identity, never credential-free`);
    }
    const stamped = [...appTools].filter((name) => declared.has(`builtin:${name}`));
    assert.deepEqual(stamped, [], `deployment tools are not stamped as built-ins: ${stamped.join(", ")}`);
});

/** Every tool a regular session is offered in any context (all settings on), plus every delegated tool. */
async function regularToolUniverse(t) {
    const all = new Set(policy.delegatedToolNames());
    for (const [, spec] of Object.entries(CONTEXTS)) {
        const fx = managerFixture(t, "default", { canvas: true, facts: true, workflows: true, delegatedApp: true });
        await fx.manager.getOrCreate(spec.id, structuredClone(spec.config), structuredClone(spec.options));
        for (const name of (fx.configs.get(spec.id).tools ?? []).map(tool => tool.name)) all.add(name);
    }
    return [...all].sort();
}

// The script-step context, all 16 flag sets. A script has no tool session: the worker's real script caller is built
// with the tree's canvas hook only when canvas is on and the owner-token tools only when delegated tools are on. Each
// tool in the regular universe is declared and called once. Rules: a denied tool is unsupported (so are canvas KV and the canvas app tools while their settings are off), a facts tool is facts-disabled while facts are off, a stamp tool needs
// user auth, a delegated tool goes only to the owner-token entry point, a display-only canvas runs host-side when
// canvas is on, and every other tool is refused (a script has no session to run it in).
const DISPLAY_CANVAS = /^(draw|update|read|show)_canvas$/;
for (const flags of flagSets()) {
    test(`PARITY script-step ${label(flags)}: each tool follows its class through the real script caller`, async (t) => {
        withEnv(t, { [FLAG]: "1", ...fixtureKeyProviderEnv() });
        configureUserSessionSettings(parseUserSessionSettings(sharedDataSettings(flags)));
        t.after(resetUserSessionSettingsForTests);
        const universe = await regularToolUniverse(t);
        const identity = { mode: "user", provider: ALICE.provider, subject: ALICE.subject, rootSessionId: ROOT, identity: "user", binding: "owner-token-broker" };
        const hostCanvas = []; const ownerRuns = []; const ownerAsked = [];
        const call = createIdentityScriptToolCaller({
            ownerTool: (name) => { ownerAsked.push(name); return flags.delegatedApp
                ? { name, handler: async () => { ownerRuns.push(name); return { ok: true }; } } : null; },
            audit: null,
            ...(flags.canvas ? { canvas: async (name) => { hostCanvas.push(name); return { ok: true }; } } : {}),
        }, {
            catalog: { getSessionIdentity: async () => identity }, parentSessionIdOf: async () => ROOT, workflowSessionId: WORKFLOW,
            runId: "run-1", revision: 1, irSha256: "a".repeat(64), nodeExecutionId: "nx-1", step: 1,
            signal: new AbortController().signal,
        });
        for (const name of universe) {
            let threw = null;
            try { await call(name, {}); } catch (error) { threw = error; }
            const cls = policy.toolCredentialClass(name);
            const where = `${name} (${cls})`;
            if (policy.isIdentityDeniedTool(name) || (!flags.facts && /^(canvas_kv|publish_canvas_app|find_canvas_app)$/.test(name))) assert.equal(threw?.code, "IDENTITY_TOOL_NOT_SUPPORTED", where);
            else if (policy.isIdentityFactsOffTool(name) && !flags.facts) assert.equal(threw?.code, "IDENTITY_FACTS_DISABLED", where);
            else if (cls === "stamp") assert.equal(threw?.code, "IDENTITY_USER_AUTH_UNAVAILABLE", where);
            else if (cls === "delegated") {
                assert.ok(ownerAsked.includes(name), `${where}: reaches the owner-token entry point`);
                // The stub carries no trusted delegate, so the entry point refuses before the handler runs.
                assert.equal(threw?.code, flags.delegatedApp ? "IDENTITY_SESSION_DENIED" : "IDENTITY_TREE_MISMATCH", where);
            } else if (DISPLAY_CANVAS.test(name) && flags.canvas) {
                assert.equal(threw, null, `${where}: ${threw?.message}`);
                assert.ok(hostCanvas.includes(name), `${where}: runs host-side`);
            } else assert.equal(threw?.code, "IDENTITY_TOOL_DENIED", where);
        }
        assert.deepEqual(ownerRuns, [], "no owner-token handler ran without a trusted delegate");
        assert.equal(ownerAsked.every(name => policy.toolCredentialClass(name) === "delegated"), true, "only delegated tools reach the owner path");
        assert.equal(hostCanvas.every(name => DISPLAY_CANVAS.test(name)), true, "only display-only canvases run host-side");
        covered.scriptCombos++;
        covered.scriptCalls += universe.length;
    });
}

test("PARITY coverage summary", () => {
    // 3 session contexts x 8 assembled flag sets (canvas is always on when the catalog recognises a Run-as-me session).
    assert.equal(covered.combos, Object.keys(CONTEXTS).length * sessionFlagSets.length);
    assert.equal(covered.scriptCombos, 16);
    console.log(`# parity: ${covered.combos} context x flag sets assembled, ${covered.tools} tool calls checked; `
        + `script-step: ${covered.scriptCombos} flag sets, ${covered.scriptCalls} tool calls checked`);
});
