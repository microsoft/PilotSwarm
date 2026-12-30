/**
 * Sandboxed (Dedicated and Shared) sessions take no sub-folder of the
 * person's home as a workspace folder; Worker sessions are unchanged.
 * Each refusal comes before the provider is called for that folder.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PilotSwarmClient } from "../../dist/client.js";
import { prepareWorkspace, prepareWorkspaceExtras } from "../../dist/workspace.js";
import * as tsw from "../../dist/tools-sandbox-workspace.js";
import { createSharedToolsSandboxWithRetention } from "../../dist/tools-sandbox-cleanup.js";
import { DEFAULT_IDENTITY } from "../helpers/no-sandbox-catalog.mjs";

const { describeWorkspaceForSandbox, retainWorkspaceForSandbox, workspacePersonFolderName } = tsw;
const OWNER = { provider: "aad", subject: "alice-subject", email: "alice@example.com" };
const PERSON = workspacePersonFolderName(OWNER);
const HOME = `users/${PERSON}`;
const SUB = `${HOME}/iso-sub`;
const TEXT = "A sandboxed session cannot use a sub-folder of your home as a workspace folder. Use your home folder.";

function homeProvider(rootPath, calls) {
    return {
        listRoots: () => [{ name: "home", path: rootPath }, { name: "shared", path: rootPath }],
        defaultFolders: (ctx) => {
            calls.push(["defaultFolders"]);
            // Like the home provider: no person, no home.
            return ctx.owner ? { home: { name: "home", root: "home", folder: `users/${workspacePersonFolderName(ctx.owner)}` } } : null;
        },
        ensureAttached: (req) => {
            calls.push(["ensureAttached", req.workspace.root, req.workspace.folder ?? ""]);
            return { ok: true, path: path.join(rootPath, req.workspace.folder ?? "") };
        },
        describeForSandbox: async (req) => {
            calls.push(["describeForSandbox", req.target.lifetime]);
            return { ok: true, workspace: null };
        },
        retainForSandbox: async () => {
            calls.push(["retainForSandbox"]);
            return { ok: false, code: "WORKSPACE_UNAVAILABLE", message: "test stops here", retryable: false };
        },
        releaseSandbox: async () => ({ ok: true }),
    };
}

function tmpHome() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "home-sub-"));
    fs.mkdirSync(path.join(root, SUB), { recursive: true });
    return root;
}

const attachReq = (workspace, extra = {}) => ({
    sessionId: "s1", rootSessionId: "s1", workspace: { schema: 1, ...workspace }, revision: 1,
    workerNodeId: "w1", turnIndex: 1, purpose: "turn", ...extra,
});

test("the refusal text is plain and names what to do", () => {
    assert.equal(tsw.MANAGED_HOME_SUBFOLDER_MESSAGE, TEXT);
});

test("findHomeSubFolder: only a folder strictly below the home on the home's root", () => {
    const { findHomeSubFolder } = tsw;
    assert.equal(typeof findHomeSubFolder, "function");
    const home = { root: "home", folder: HOME };
    assert.equal(findHomeSubFolder([{ root: "home", folder: HOME }], home), null);
    assert.equal(findHomeSubFolder([{ root: "home", folder: `${HOME}/` }], home), null);
    assert.equal(findHomeSubFolder([{ root: "home", folder: `${HOME}x/sub` }], home), null);
    assert.equal(findHomeSubFolder([{ root: "shared", folder: `${HOME}/sub` }], home), null);
    assert.deepEqual(findHomeSubFolder([{ root: "home", folder: SUB }], home), { root: "home", folder: SUB });
    assert.deepEqual(findHomeSubFolder([{ root: "home", folder: `${HOME}/a/b` }], home), { root: "home", folder: `${HOME}/a/b` });
});

for (const kind of ["dedicated", "shared"]) {
    test(`prepareWorkspace (${kind}): a home sub-folder is refused before ensureAttached`, async () => {
        const calls = [];
        const root = tmpHome();
        const res = await prepareWorkspace(homeProvider(root, calls),
            attachReq({ root: "home", folder: SUB }, { toolsSandboxKind: kind, owner: OWNER }));
        assert.equal(res.ok, false);
        assert.equal(res.code, "WORKSPACE_FORBIDDEN");
        assert.equal(res.message, TEXT);
        assert.deepEqual(calls.filter(([name]) => name === "ensureAttached"), []);
    });
}

test("prepareWorkspace (dedicated): the home itself still attaches", async () => {
    const calls = [];
    const root = tmpHome();
    const res = await prepareWorkspace(homeProvider(root, calls),
        attachReq({ root: "home", folder: HOME }, { toolsSandboxKind: "dedicated", owner: OWNER }));
    assert.equal(res.ok, true, res.message);
    assert.deepEqual(calls.filter(([name]) => name === "ensureAttached"), [["ensureAttached", "home", HOME]]);
});

test("prepareWorkspace (Worker): a home sub-folder still attaches", async () => {
    const calls = [];
    const root = tmpHome();
    for (const extra of [{}, { toolsSandboxKind: "null" }]) {
        const res = await prepareWorkspace(homeProvider(root, calls), attachReq({ root: "home", folder: SUB }, extra));
        assert.equal(res.ok, true, res.message);
    }
    assert.equal(calls.filter(([name]) => name === "ensureAttached").length, 2);
});

test("prepareWorkspaceExtras (dedicated): a home sub-folder extra is refused; the home extra is not", async () => {
    const calls = [];
    const root = tmpHome();
    const extras = await prepareWorkspaceExtras(homeProvider(root, calls), attachReq({
        root: "shared",
        extra: { proj: { root: "home", folder: SUB, required: true }, home: { root: "home", folder: HOME } },
    }, { toolsSandboxKind: "dedicated", owner: OWNER }));
    const proj = extras.find((one) => one.name === "proj");
    assert.equal(proj.ok, false);
    assert.equal(proj.code, "WORKSPACE_FORBIDDEN");
    assert.equal(proj.message, TEXT);
    assert.equal(extras.find((one) => one.name === "home").ok, true);
    assert.deepEqual(calls.filter(([name]) => name === "ensureAttached"), [["ensureAttached", "home", HOME]]);
});

test("describeWorkspaceForSandbox (dedicated): refused before the provider's describe", async () => {
    const calls = [];
    const provider = homeProvider(tmpHome(), calls);
    const describe = (workspace) => describeWorkspaceForSandbox(provider, {
        owner: OWNER, profileId: "p", profileRevision: "r", signal: new AbortController().signal,
        target: { lifetime: "dedicated", sandboxId: "sbx-1", sessionId: "s1", rootSessionId: "s1", workspace, defaults: null },
    });
    const refused = await describe({ schema: 1, root: "shared", extra: { proj: { root: "home", folder: SUB } } });
    assert.deepEqual({ ok: refused.ok, code: refused.code, message: refused.message, retryable: refused.retryable },
        { ok: false, code: "WORKSPACE_FORBIDDEN", message: TEXT, retryable: false });
    assert.deepEqual(calls.filter(([name]) => name === "describeForSandbox"), []);
    const allowed = await describe({ schema: 1, root: "home", folder: HOME });
    assert.equal(allowed.ok, true);
    assert.deepEqual(calls.filter(([name]) => name === "describeForSandbox"), [["describeForSandbox", "dedicated"]]);
});

test("describeWorkspaceForSandbox (shared): a sandbox retained with a home sub-folder is refused, except to release", async () => {
    const calls = [];
    const provider = homeProvider(tmpHome(), calls);
    provider.describeForSandbox = async () => ({
        ok: true,
        workspace: { workspaceRef: "ws-1", revision: "rev-1", workingDirectory: null,
            folders: [{ name: "work", sourceRef: "src-1", checkoutRef: null, readOnly: false, required: true }] },
        folderSpecs: [{ name: "work", root: "home", folder: SUB, required: true, isWorking: true }],
    });
    const req = {
        owner: OWNER, profileId: "p", profileRevision: "r", signal: new AbortController().signal,
        target: { lifetime: "shared", sandboxId: "sbx-2", workspaceRef: "ws-1" },
    };
    const refused = await describeWorkspaceForSandbox(provider, req);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "WORKSPACE_FORBIDDEN");
    assert.equal(refused.message, TEXT);
    const forRelease = await describeWorkspaceForSandbox(provider, req, { forRelease: true });
    assert.equal(forRelease.ok, true);
});

test("retainWorkspaceForSandbox (shared): refused before the provider's retain", async () => {
    const calls = [];
    const provider = homeProvider(tmpHome(), calls);
    const res = await retainWorkspaceForSandbox(provider, {
        sandboxId: "sbx-3", owner: OWNER, profileId: "p", profileRevision: "r",
        workspace: { schema: 1, root: "home", folder: SUB }, defaults: null, signal: new AbortController().signal,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, "WORKSPACE_FORBIDDEN");
    assert.equal(res.message, TEXT);
    assert.deepEqual(calls.filter(([name]) => name === "retainForSandbox"), []);
});

test("createSharedToolsSandboxWithRetention: refused before the catalog reserves a sandbox", async () => {
    const calls = [];
    const catalog = {
        reserveSharedToolsSandbox: async () => { calls.push(["reserve"]); throw new Error("must not reserve"); },
        abortSharedToolsSandboxPreparation: async () => { calls.push(["abort"]); },
    };
    await assert.rejects(createSharedToolsSandboxWithRetention({
        catalog, workspaceProvider: homeProvider(tmpHome(), calls), owner: OWNER, requestKey: "req-1", inputHash: "h",
        name: "named", providerId: "aks", profileId: "p", profileRevision: "r",
        workspace: { schema: 1, root: "home", folder: SUB }, defaults: null, signal: new AbortController().signal,
    }), (err) => err.code === "WORKSPACE_FORBIDDEN" && err.message.includes(TEXT));
    assert.deepEqual(calls.filter(([name]) => name === "reserve" || name === "retainForSandbox"), []);
});

function clientFixture({ inTx = false } = {}) {
    const calls = [];
    const created = [];
    const client = new PilotSwarmClient({ waitThreshold: 30, workspaceProvider: homeProvider(tmpHome(), calls) });
    client._catalog = {
        ...(inTx ? { handlesToolsSandboxCreateInTx: true } : {}),
        createSession: async (id, record) => { created.push({ id, record }); },
        getSession: async (id) => (created.some((one) => one.id === id) ? { sessionId: id, state: "pending", toolsSandboxKind: "null" } : null),
        getSessionCreationConfig: async () => null,
        recordEvents: async () => {},
        hasSessionRow: async () => false,
        getSessionSandboxBinding: async () => null,
        requireSessionSandboxBinding: async (id) => ({ sessionId: id, kind: "null", sandboxId: null, membershipState: "active" }),
        resolveEffectiveToolsSandboxSelection: async ({ explicit } = {}) => explicit ?? { kind: "null" },
    };
    return { client, created };
}

const DEDICATED = {
    toolsSandbox: { kind: "dedicated", profileId: "p" },
    resolvedToolsSandboxProfile: { providerId: "aks", profileId: "p", profileRevision: "r" },
};

test("createSession (dedicated): a home sub-folder is refused before the session row exists", async () => {
    const h = clientFixture();
    await assert.rejects(h.client._createSessionImpl({ sessionId: "c1", owner: OWNER, workspace: { root: "home", folder: SUB } }, DEDICATED),
        (err) => err.code === "WORKSPACE_FORBIDDEN" && err.status === 403 && err.message.includes(TEXT));
    await assert.rejects(h.client._createSessionImpl({ sessionId: "c2", owner: OWNER,
        workspace: { root: "shared", extra: { proj: { root: "home", folder: SUB } } } }, DEDICATED),
    (err) => err.code === "WORKSPACE_FORBIDDEN");
    assert.deepEqual(h.created, []);
    await h.client._createSessionImpl({ sessionId: "c3", owner: OWNER, workspace: { root: "home", folder: HOME } }, DEDICATED);
    assert.deepEqual(h.created.map((one) => one.id), ["c3"]);
});

test("createSession (Worker): a home sub-folder is accepted", async () => {
    const h = clientFixture();
    await h.client._createSessionImpl({ sessionId: "w1", owner: OWNER, workspace: { root: "home", folder: SUB } }, { toolsSandbox: { kind: "null" } });
    assert.deepEqual(h.created.map((one) => one.id), ["w1"]);
    assert.equal(h.created[0].record.toolsSandboxRefuseHomeSubFolder, undefined);
});

test("createSession: when the catalog picks the kind in its transaction, it is asked to refuse a home sub-folder", async () => {
    const h = clientFixture({ inTx: true });
    await h.client._createSessionImpl({ sessionId: "t1", owner: OWNER, workspace: { root: "home", folder: SUB } });
    await h.client._createSessionImpl({ sessionId: "t2", owner: OWNER, workspace: { root: "home", folder: HOME } });
    assert.equal(h.created.find((one) => one.id === "t1").record.toolsSandboxRefuseHomeSubFolder, true);
    assert.equal(h.created.find((one) => one.id === "t2").record.toolsSandboxRefuseHomeSubFolder, undefined);
});

// ─── Revision 2: a failed home lookup is not "no home" ──────────────────────

function throwingDefaults(provider) {
    provider.defaultFolders = () => { throw new Error("home lookup down"); };
    return provider;
}

test("createSession: a failed home lookup refuses a sandboxed session as retryable; a Worker session is created without a lookup", async () => {
    const h = clientFixture();
    throwingDefaults(h.client.config.workspaceProvider);
    await assert.rejects(h.client._createSessionImpl({ sessionId: "u1", owner: OWNER, workspace: { root: "home", folder: HOME } }, DEDICATED),
        (err) => err.code === "WORKSPACE_UNAVAILABLE" && err.retryable === true && /could not be checked/.test(err.message));
    assert.deepEqual(h.created, []);
    await h.client._createSessionImpl({ sessionId: "u2", owner: OWNER, workspace: { root: "home", folder: SUB } }, { toolsSandbox: { kind: "null" } });
    assert.deepEqual(h.created.map((one) => one.id), ["u2"]);
});

test("createSession: a failed home lookup is carried to the catalog when it picks the kind in its transaction", async () => {
    const h = clientFixture({ inTx: true });
    throwingDefaults(h.client.config.workspaceProvider);
    await h.client._createSessionImpl({ sessionId: "u3", owner: OWNER, workspace: { root: "home", folder: HOME } });
    const record = h.created.find((one) => one.id === "u3").record;
    assert.match(String(record.toolsSandboxHomeFolderUnverified), /could not be checked/);
    assert.equal(record.toolsSandboxRefuseHomeSubFolder, undefined);
});

test("describeWorkspaceForSandbox (shared): retained folders are checked even when the provider answers workspace: null", async () => {
    const calls = [];
    const provider = homeProvider(tmpHome(), calls);
    provider.describeForSandbox = async () => ({
        ok: true,
        workspace: null,
        folderSpecs: [{ name: "work", root: "home", folder: SUB, required: true, isWorking: true }],
    });
    const res = await describeWorkspaceForSandbox(provider, {
        owner: OWNER, profileId: "p", profileRevision: "r", signal: new AbortController().signal,
        target: { lifetime: "shared", sandboxId: "sbx-4", workspaceRef: "ws-4" },
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, "WORKSPACE_FORBIDDEN");
});

test("describeWorkspaceForSandbox (dedicated): a failed home lookup is marked policyUnverified, so no caller serves a fallback", async () => {
    const calls = [];
    const provider = throwingDefaults(homeProvider(tmpHome(), calls));
    const res = await describeWorkspaceForSandbox(provider, {
        owner: OWNER, profileId: "p", profileRevision: "r", signal: new AbortController().signal,
        target: { lifetime: "dedicated", sandboxId: "sbx-5", sessionId: "s5", rootSessionId: "s5",
            workspace: { schema: 1, root: "home", folder: HOME }, defaults: null },
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, "WORKSPACE_UNAVAILABLE");
    assert.equal(res.retryable, true);
    assert.equal(res.policyUnverified, true);
    assert.deepEqual(calls.filter(([name]) => name === "describeForSandbox"), []);
});

// ─── Revision 2: a legacy Dedicated home sub-folder ends the turn, never waits ─

async function runTurnHarness({ workspace, row = {}, bindingKind }) {
    const { SessionManager } = await import("../../dist/index.js");
    const { registerActivities } = await import("../../dist/session-proxy.js");
    const activities = new Map();
    const calls = [];
    const events = [];
    const sessionManager = new SessionManager(undefined, null, {}, fs.mkdtempSync(path.join(os.tmpdir(), "home-sub-turn-")));
    const provider = homeProvider(tmpHome(), calls);
    sessionManager.getWorkspaceProvider = () => provider;
    sessionManager.getOrCreate = async () => { calls.push(["getOrCreate"]); throw new Error("the model must not run"); };
    sessionManager.releaseWorkspace = async () => {};
    sessionManager.holdWorkspaceFolders = () => {};
    sessionManager.settleCheckAttaches = async () => {};
    const catalog = {
        getSession: async (sid) => ("missing" in row ? null : {
            sessionId: sid, rootSessionId: sid, model: "test:model", owner: OWNER, toolsSandboxKind: "dedicated", ...row,
        }),
        // The strict binding read: it fails unless the test names the stored kind.
        requireSessionSandboxBinding: async (sid) => {
            if (!bindingKind) throw new Error("binding store down");
            return { sessionId: sid, lifetimeId: "life-1", kind: bindingKind, sandboxId: bindingKind === "null" ? null : "sbx-1", membershipState: "active" };
        },
        recordEvents: async (_sid, list) => { events.push(...list); },
        workflowStore: () => ({ readWorkflowLineage: async () => null, sessionDefinitions: { pendingNotes: async () => [], consumeNotes: async () => {} } }),
    };
    registerActivities({ registerActivity: (name, fn) => activities.set(name, fn) }, sessionManager, null, undefined, catalog);
    const ctx = { traceInfo: () => {}, isCancelled: () => false };
    return {
        calls, events, provider,
        runTurn: (record = workspace) => activities.get("runTurn")(ctx, {
            sessionId: "sess-legacy", prompt: "go", config: { model: "test:model", workspace: record }, turnIndex: 2, workspaceRevision: 1,
        }),
        checkWorkspace: (next, previous = null) => activities.get("checkWorkspace")(ctx, {
            sessionId: "sess-legacy", workspace: next, revision: 2, turnIndex: 2, previous,
        }),
    };
}

for (const [label, workspace] of [
    ["working folder", { schema: 1, root: "home", folder: SUB }],
    ["required extra", { schema: 1, root: "shared", extra: { proj: { root: "home", folder: SUB, required: true } } }],
]) {
    test(`runTurn (legacy Dedicated ${label}): a home sub-folder ends the turn as a non-retryable refusal, with no wait and no attach`, async () => {
        const h = await runTurnHarness({ workspace });
        const result = await h.runTurn();
        assert.equal(result.type, "completed", JSON.stringify(result));
        assert.match(result.content, /WORKSPACE_FORBIDDEN/);
        assert.ok(result.content.includes(TEXT));
        assert.deepEqual(h.calls.filter(([name]) => name === "ensureAttached" || name === "getOrCreate"), []);
    });
}

test("checkWorkspace activity: a session row that cannot be read is refused before any untagged attach", async () => {
    const h = await runTurnHarness({ workspace: null, row: { missing: true } });
    const res = await h.checkWorkspace({ schema: 1, root: "home", folder: SUB });
    assert.equal(res.ok, false);
    assert.equal(res.code, "WORKSPACE_UNAVAILABLE");
    assert.deepEqual(h.calls.filter(([name]) => name === "ensureAttached"), []);
});

// ─── Revision 3 ──────────────────────────────────────────────────────────────

const attaches = (calls) => calls.filter(([name]) => name === "ensureAttached");

test("runTurn (legacy Dedicated, stored record): a required home sub-folder extra, stored without required: true, ends the turn with no attach", async () => {
    const { validateWorkspaceText } = await import("../../dist/workspace-check.js");
    const checked = validateWorkspaceText({ root: "shared", extra: { proj: { root: "home", folder: SUB, required: true } } });
    assert.equal(checked.ok, true);
    assert.equal("required" in checked.workspace.extra.proj, false, "the stored record leaves the default out");
    const h = await runTurnHarness({ workspace: checked.workspace });
    const result = await h.runTurn();
    assert.equal(result.type, "completed", JSON.stringify(result));
    assert.match(result.content, /WORKSPACE_FORBIDDEN/);
    assert.ok(result.content.includes(TEXT));
    assert.deepEqual(attaches(h.calls), []);
});

test("runTurn: a home sub-folder refused by the attach backstop ends the turn, never a workspace wait", async () => {
    const { validateWorkspaceText } = await import("../../dist/workspace-check.js");
    const checked = validateWorkspaceText({ root: "shared", extra: { proj: { root: "home", folder: SUB } } });
    const h = await runTurnHarness({ workspace: checked.workspace });
    // The home is named only once the working folder has attached, so only
    // the attach of the extra folder refuses it.
    const { defaultFolders, ensureAttached } = h.provider;
    let homeKnown = false;
    h.provider.defaultFolders = (ctx) => (homeKnown ? defaultFolders(ctx) : null);
    h.provider.ensureAttached = (req) => { const res = ensureAttached(req); homeKnown = true; return res; };
    const result = await h.runTurn();
    assert.equal(result.type, "completed", JSON.stringify(result));
    assert.match(result.content, /WORKSPACE_FORBIDDEN/);
    assert.ok(result.content.includes(TEXT));
    assert.deepEqual(attaches(h.calls).map(([, root, folder]) => [root, folder]), [["shared", ""]]);
});

for (const [label, row, bindingKind] of [
    ["no row, binding read fails", { missing: true }, undefined],
    ["no row, sandboxed binding", { missing: true }, "dedicated"],
    ["an unreadable binding kind, binding read fails", { toolsSandboxKind: null }, undefined],
]) {
    test(`runTurn (${label}): Worker or sandbox cannot be decided, so the turn waits and opens no folder`, async () => {
        const h = await runTurnHarness({ workspace: { schema: 1, root: "home", folder: SUB }, row, bindingKind });
        const result = await h.runTurn();
        assert.equal(result.type, "wait", JSON.stringify(result));
        assert.equal(result.gate, "workspace");
        assert.equal(result.code, "WORKSPACE_UNAVAILABLE");
        assert.deepEqual(h.calls.filter(([name]) => name === "ensureAttached" || name === "getOrCreate"), []);
    });
}

test("runTurn (no row, Worker binding): a Worker session opens its folder untagged, as before", async () => {
    const h = await runTurnHarness({ workspace: { schema: 1, root: "home", folder: SUB }, row: { missing: true }, bindingKind: "null" });
    await h.runTurn().catch(() => undefined);
    assert.deepEqual(attaches(h.calls).map(([, root, folder]) => [root, folder]), [["home", SUB]]);
    assert.ok(h.calls.some(([name]) => name === "getOrCreate"));
});

test("a legacy Dedicated session is repaired by an external workspace change to the home folder", async () => {
    const legacy = { schema: 1, root: "home", folder: SUB };
    const repaired = { schema: 1, root: "home", folder: HOME };
    const h = await runTurnHarness({ workspace: legacy });
    const refused = await h.runTurn();
    assert.equal(refused.type, "completed");
    assert.match(refused.content, /WORKSPACE_FORBIDDEN/);
    const set = await h.checkWorkspace(repaired, legacy);
    assert.equal(set.ok, true, JSON.stringify(set));
    assert.equal(typeof set.path, "string");
    await h.runTurn(repaired).catch(() => undefined);
    assert.ok(h.calls.some(([name]) => name === "getOrCreate"), "the repaired turn reaches the session");
    assert.deepEqual(attaches(h.calls).map(([, root, folder]) => [root, folder]), [["home", HOME], ["home", HOME]]);
});

test("external setSessionWorkspace: a WORKSPACE_FORBIDDEN answer carries status 403", async () => {
    const { PilotSwarmManagementClient } = await import("../../dist/management-client.js");
    const mgmt = Object.create(PilotSwarmManagementClient.prototype);
    mgmt._ensureStarted = () => {};
    mgmt._assertSessionNotDetached = async () => "dedicated";
    mgmt._invalidateSandboxDescribeCache = () => {};
    mgmt._workflowStoreOrNull = () => null;
    mgmt._catalog = DEFAULT_IDENTITY;
    mgmt._sendWorkspaceCommand = async () => {};
    mgmt._awaitCommandResponse = async () => ({ error: `WORKSPACE_FORBIDDEN: ${TEXT}`, result: { code: "WORKSPACE_FORBIDDEN", revision: 1 } });
    await assert.rejects(mgmt.setSessionWorkspace("sess-1", { expectedRevision: 1, workspace: { root: "home", folder: SUB } }),
        (err) => err.code === "WORKSPACE_FORBIDDEN" && err.status === 403);
});

for (const [label, rowOf] of [
    ["the binding read fails", (id) => ({ sessionId: id, rootSessionId: "parent-1", owner: OWNER, model: "fixture:m" })],
    ["the session row is missing", () => null],
]) {
    test(`Workflow tool session: when ${label}, no folder is attached`, async () => {
        const { SessionManager, ModelProviderRegistry, ToolsSandboxProviderRegistry } = await import("../../dist/index.js");
        const modelProviders = new ModelProviderRegistry({
            defaultModel: "fixture:m",
            providers: [{ id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", models: [{ name: "m" }] }],
        });
        const sm = new SessionManager(null, null, { modelProviders });
        const seen = [];
        sm.setWorkspaceProvider({
            listRoots: async () => [{ name: "home", path: tmpHome() }],
            ensureAttached: async (req) => { seen.push(req); return { ok: true, path: os.tmpdir() }; },
        }, "w-wf");
        const catalog = {
            getSession: async (id) => rowOf(id),
            getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
            requireSessionSandboxBinding: async () => { throw new Error("binding store down"); },
            getToolsSandbox: async () => null,
            recordEvents: async () => {},
        };
        sm.setSessionCatalog(catalog);
        sm.setToolsSandboxRuntime({
            providers: new ToolsSandboxProviderRegistry(),
            dispatcher: { invoke: async () => ({ ok: true }), readOutput: async () => ({ text: "", eof: true }), cancelCall: async () => ({ cancelled: true }) },
            authority: catalog,
            describeWorkspace: async () => undefined,
            executorCapabilities: async () => ({ tools: [], mcpServers: [], supportsScripts: false }),
        });
        sm.authorizeWorkflowTools = async () => {};
        const binding = {
            parentSessionId: "parent-1",
            config: { model: "fixture:m" },
            workspace: { workspace: { schema: 1, root: "home", folder: SUB }, defaults: null },
            tools: [], excludedTools: [], capabilities: { revision: 0, selections: [] },
        };
        await assert.rejects(sm.setUpWorkflowToolSession("wf-1", binding, 1, { id: "lease-1" }), /WORKSPACE_UNAVAILABLE/);
        assert.deepEqual(seen, []);
    });
}
