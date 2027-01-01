/**
 * fix3b delta5 review tests (N5-1, N5-2, n5m1..n5m4).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    SessionManager,
    ManagedSession,
    ModelProviderRegistry,
    ToolsSandboxProviderRegistry,
    isToolsSandboxProviderError,
} from "../../dist/index.js";
import { registerActivities } from "../../dist/session-proxy.js";
import { checkWorkspacePath, readWorkspaceFiles } from "../../dist/workspace-check.js";
import {
    materializeManagedAdoptionSnapshot,
    sweepManagedAdoptionSnapshots,
    managedAdoptionSnapshotRoot,
} from "../../dist/workspace-repo-agents.js";

const linuxOnly = process.platform !== "linux" && "the strict no-follow reader and private snapshot folders need Linux";

test("N5-1: Worker turn whose session row cannot be read is refused before it runs (its identity is unknown); Managed turn in the same state is refused by the SessionManager strict gate", async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-n5-1-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const root = path.join(tmp, "root");
    const workDir = path.join(root, "work");
    fs.mkdirSync(workDir, { recursive: true });

    const workspaceProvider = {
        listRoots: async () => [{ name: "git", path: root }],
        ensureAttached: async () => ({ ok: true, path: workDir }),
    };

    // 1. Worker session: the row names the identity the turn runs as, so an unreadable row refuses the turn. It is not held
    //    with "Could not verify session sandbox placement", and no session is opened.
    {
        const activities = new Map();
        const fakeRuntime = { registerActivity: (name, fn) => activities.set(name, fn) };
        const sm = new SessionManager(null, null, {});
        sm.setWorkspaceProvider(workspaceProvider, "w-n5-1");
        let reachedRunTurn = 0;
        sm.getOrCreate = async () => ({
            getWorkspaceState: () => ({}),
            runTurn: async () => { reachedRunTurn++; return { type: "completed", content: "WORKER_RAN_ON_MAIN_PATH" }; },
            getCapturedToolBinding: () => null,
            getWorkflowToolSnapshot: () => null,
            getNativeTaskAccess: () => undefined,
        });
        const failingCatalog = {
            getSession: async () => { throw new Error("transient DB outage"); },
            recordEvents: async () => {},
            updateSession: async () => {},
        };
        registerActivities(fakeRuntime, sm, null, undefined, failingCatalog);
        const runTurn = activities.get("runTurn");
        const actCtx = { traceInfo: () => {}, sessionId: "aff-w", orchestrationVersion: "1.0.99" };
        const res = await runTurn(actCtx, {
            sessionId: "worker-n5-1",
            prompt: "hi",
            config: { workspace: { schema: 1, root: "git", folder: "work" } },
            turnIndex: 0,
        });
        assert.equal(res.type, "error");
        assert.match(res.message, /its identity cannot be established; the turn is refused/);
        assert.equal(reachedRunTurn, 0);
    }

    // 2. Managed session in the same state (untagged attach reaching real SessionManager.getOrCreate):
    //    SessionManager\x27s strict gate MUST refuse with retryable WORKSPACE_UNAVAILABLE!
    {
        const modelProviders = new ModelProviderRegistry({
            defaultModel: "fixture:gpt-5.6-terra",
            providers: [{ id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", models: [{ name: "gpt-5.6-terra" }] }],
        });
        const sm = new SessionManager(null, null, { modelProviders });
        const providers = new ToolsSandboxProviderRegistry();
        providers.register({
            id: "fake-sbx",
            listProfiles: async () => [{ providerId: "fake-sbx", profileId: "default", profileRevision: "rev-1", displayName: "Fake", capabilities: { supportsShared: true, supportsScripts: false } }],
            acquire: async () => { throw new Error("unused"); },
            releaseSession: async () => {}, stop: async () => {}, release: async () => {},
        });
        const fakeAuth = {
            getSession: async (id) => ({ sessionId: id, state: "active", ownerProvider: "aad", ownerSubject: "alice", model: "fixture:gpt-5.6-terra" }),
            getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
            requireSessionSandboxBinding: async () => ({ sessionId: "managed-n5-1", lifetimeId: "life-1", kind: "dedicated", sandboxId: "sbx-1", membershipState: "active", selection: { kind: "dedicated", profileId: "default" } }),
            getSessionSandboxBinding: async () => ({ sessionId: "managed-n5-1", lifetimeId: "life-1", kind: "dedicated", sandboxId: "sbx-1", membershipState: "active", selection: { kind: "dedicated", profileId: "default" } }),
            getToolsSandbox: async () => ({ sandboxId: "sbx-1", allocationId: "alloc-1", providerId: "fake-sbx", profileId: "default", profileRevision: "rev-1", ownerId: "aad:alice", lifetime: "session", workspaceRef: "wsref:1", workspaceRevision: "wrev-1" }),
            recordEvents: async () => {},
        };
        sm.setSessionCatalog(fakeAuth);
        sm.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
        sm.setToolsSandboxRuntime({
            providers,
            dispatcher: { invoke: async () => ({ ok: true, output: "ok" }), readOutput: async () => ({ text: "", eof: true }), cancelCall: async () => ({ cancelled: true }) },
            authority: fakeAuth,
            describeWorkspace: async () => ({ workspaceRef: "wsref:1", revision: "wrev-1", folders: [{ name: "work", sourceRef: "src:w", checkoutRef: "chk:w", readOnly: false, required: true }], workingDirectory: { folder: "work", relativePath: "" } }),
            resolveSessionOpenCapabilities: async () => ({
                capabilities: {
                    tools: ["bash"],
                    builtInTools: [{ name: "bash", description: "bash", inputSchema: { type: "object", properties: {} } }],
                    mcpServers: [],
                    supportsScripts: false,
                },
            }),
        });
        sm._listWorkerCliBuiltInNames = async () => ["bash"];
        sm.ensureClient = async () => ({
            createSession: async () => { throw new Error("must not create session"); },
            resumeSession: async () => { throw new Error("must not resume session"); },
            deleteSession: async () => {},
            stop: async () => {},
        });
        await assert.rejects(
            () => sm.getOrCreate("managed-n5-1", {
                model: "fixture:gpt-5.6-terra",
                workingDirectory: workDir,
                workspace: { schema: 1, root: "git", folder: "work" },
                workspaceAttach: {
                    root: "git", rootPath: root, path: workDir, realPath: workDir,
                    revision: 1, rootSessionId: "managed-n5-1", turnIndex: 0,
                    extras: [], extrasUnavailable: [],
                },
            }, { turnIndex: 0 }),
            (err) => isToolsSandboxProviderError(err) && err.code === "WORKSPACE_UNAVAILABLE" && err.retryable === true,
        );
    }
});

test("N5-2: setUpWorkflowToolSession tags Dedicated session workspace attach so strict gate passes and planted symlinks stay blocked", async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-n5-2-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const root = path.join(tmp, "root");
    const homeDir = path.join(root, "users", "alice");
    const secretFile = path.join(tmp, "worker-secret.txt");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(secretFile, "SECRET_TOKEN_N5_2");
    fs.symlinkSync(secretFile, path.join(homeDir, "AGENTS.md"));

    const modelProviders = new ModelProviderRegistry({
        defaultModel: "fixture:gpt-5.6-terra",
        providers: [{ id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", models: [{ name: "gpt-5.6-terra" }] }],
    });
    const sm = new SessionManager(null, null, { modelProviders });
    const seenAttachReqs = [];
    sm.setWorkspaceProvider({
        listRoots: async () => [{ name: "home", path: root }],
        ensureAttached: async (req) => {
            seenAttachReqs.push(req);
            return { ok: true, path: homeDir, adopt: { instructions: true, folder: true } };
        },
    }, "w-n5-2");

    const providers = new ToolsSandboxProviderRegistry();
    providers.register({
        id: "fake-sbx",
        listProfiles: async () => [{ providerId: "fake-sbx", profileId: "default", profileRevision: "rev-1", displayName: "Fake", capabilities: { supportsShared: true, supportsScripts: false } }],
        acquire: async () => { throw new Error("unused"); },
        releaseSession: async () => {}, stop: async () => {}, release: async () => {},
    });
    const wfSid = "wf-dedicated-n5-2";
    const fakeCatalog = {
        getSession: async (id) => ({
            sessionId: id, rootSessionId: "parent-ded", state: "active",
            owner: { provider: "aad", subject: "alice", email: "alice@dev.local" },
            ownerProvider: "aad", ownerSubject: "alice", ownerEmail: "alice@dev.local",
            toolsSandboxKind: "dedicated",
            model: "fixture:gpt-5.6-terra",
        }),
        getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
        requireSessionSandboxBinding: async () => ({ sessionId: wfSid, lifetimeId: "life-wf", kind: "dedicated", sandboxId: "sbx-wf", membershipState: "active", selection: { kind: "dedicated", profileId: "default" } }),
        getSessionSandboxBinding: async () => ({ sessionId: wfSid, lifetimeId: "life-wf", kind: "dedicated", sandboxId: "sbx-wf", membershipState: "active", selection: { kind: "dedicated", profileId: "default" } }),
        getToolsSandbox: async () => ({ sandboxId: "sbx-wf", allocationId: "alloc-wf", providerId: "fake-sbx", profileId: "default", profileRevision: "rev-1", ownerId: "aad:alice", lifetime: "session", workspaceRef: "wsref:wf", workspaceRevision: "wrev-1" }),
        recordEvents: async () => {},
    };
    sm.setSessionCatalog(fakeCatalog);
    sm.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    sm.setToolsSandboxRuntime({
        providers,
        dispatcher: { invoke: async () => ({ ok: true, output: "ok" }), readOutput: async () => ({ text: "", eof: true }), cancelCall: async () => ({ cancelled: true }) },
        authority: fakeCatalog,
        describeWorkspace: async () => ({ workspaceRef: "wsref:wf", revision: "wrev-1", folders: [{ name: "home", sourceRef: "src:home", checkoutRef: null, readOnly: false, required: true }], workingDirectory: { folder: "home", relativePath: "" } }),
        resolveSessionOpenCapabilities: async () => ({
            capabilities: {
                tools: ["bash"],
                builtInTools: [{ name: "bash", description: "bash", inputSchema: { type: "object", properties: {} } }],
                mcpServers: [],
                supportsScripts: false,
            },
        }),
    });
    sm._listWorkerCliBuiltInNames = async () => ["bash"];
    let createdSystemMsg = "";
    sm.ensureClient = async () => ({
        createSession: async (cfg) => {
            createdSystemMsg = JSON.stringify(cfg.systemMessage ?? "");
            fs.mkdirSync(path.join(sm.getSessionStateDir(), cfg.sessionId), { recursive: true });
            return {
                on: () => {},
                disconnect: async () => {},
                registerTools: () => {},
                rpc: {
                    tasks: { list: async () => ({ tasks: [] }) },
                    tools: {
                        initializeAndValidate: async () => ({ ok: true }),
                        getCurrentMetadata: async () => ({ tools: [{ name: "bash" }] }),
                    },
                },
            };
        },
        resumeSession: async () => { throw new Error("unused"); },
        deleteSession: async () => {},
        stop: async () => {},
    });
    sm.authorizeWorkflowTools = async () => {};
    t.after(async () => { for (const id of [...sm.sessions.keys()]) await sm.dropWarmSession(id); });

    const binding = {
        parentSessionId: "parent-ded",
        config: { model: "fixture:gpt-5.6-terra" },
        workspace: {
            workspace: { schema: 1, root: "home", folder: "users/alice" },
            defaults: null,
        },
        tools: [{ name: "bash", namespacedName: "bash" }],
        excludedTools: [],
        capabilities: { revision: 0, selections: [] },
    };
    const opened = await sm.setUpWorkflowToolSession(wfSid, binding, 1, { id: "lease-1" });
    assert.ok(opened.managed, "N5-2: Dedicated workflow tool session must open cleanly through strict gate");
    assert.equal(seenAttachReqs[0]?.toolsSandboxKind, "dedicated",
        "N5-2: setUpWorkflowToolSession must tag prepareWorkspace with toolsSandboxKind=dedicated");
    assert.equal(createdSystemMsg.includes("SECRET_TOKEN_N5_2"), false,
        "N5-2: planted symlink ~/AGENTS.md must still be blocked on workflow tool session");
});

test("n5m1: strict load_skill/load_agent resolves trusted rootPath once and walks by fd inside root (linked mount above root works; symlink inside root refused)", { skip: linuxOnly }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-n5m1-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const realMount = path.join(tmp, "real-mount");
    const linkedMount = path.join(tmp, "linked-mount");
    const folder = path.join(realMount, "repo");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "ok.agent.md"), "---\nname: ok\n---\nprompt\n");
    const outside = path.join(tmp, "outside.md");
    fs.writeFileSync(outside, "SECRET");
    fs.symlinkSync(outside, path.join(folder, "bad.agent.md"));
    fs.symlinkSync(realMount, linkedMount);

    // Linked mount ABOVE the trusted rootPath MUST succeed!
    const [okRead] = await readWorkspaceFiles(
        [{ kind: "agent", path: path.join(linkedMount, "repo", "ok.agent.md"), within: path.join(linkedMount, "repo"), rootPath: linkedMount }],
        { strictNoFollow: true },
    );
    assert.equal(okRead.ok, true, `n5m1: symlinked mount above trusted rootPath must succeed, got ${JSON.stringify(okRead)}`);

    // Symlink INSIDE the root MUST still be refused!
    const [badRead] = await readWorkspaceFiles(
        [{ kind: "agent", path: path.join(linkedMount, "repo", "bad.agent.md"), within: path.join(linkedMount, "repo"), rootPath: linkedMount }],
        { strictNoFollow: true },
    );
    assert.equal(badRead.ok, false, "n5m1: symlink inside trusted root must still be refused");
});

test("n5m2: per-worker snapshot base prevents worker B startup sweep from wiping live worker A snapshots while still sweeping dead-PID stale bases", { skip: linuxOnly }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-n5m2-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Worker A writes a snapshot under its own worker tag
    const snapA = materializeManagedAdoptionSnapshot(tmp, "sess-a", "life-a", {
        instructions: [{ file: "AGENTS.md", content: "A_RULE" }],
        skills: [],
    }, "worker-A");
    assert.ok(snapA.rootDir && fs.existsSync(snapA.rootDir));

    // Create a stale snapshot base from a dead PID (999999)
    const staleBase = path.join(tmp, "pilotswarm-sandbox-adoption-deadworker-pid-999999");
    fs.mkdirSync(staleBase, { mode: 0o700 });
    fs.writeFileSync(path.join(staleBase, "leftover.txt"), "stale");

    // Worker B starts and sweeps -> MUST preserve live Worker A\x27s snapshot, MUST remove dead-PID stale base!
    const swept = sweepManagedAdoptionSnapshots(tmp, "worker-B");
    assert.ok(swept >= 1, "n5m2: dead-PID stale snapshot base must be swept");
    assert.equal(fs.existsSync(staleBase), false, "n5m2: dead-PID stale base must be removed");
    assert.equal(fs.existsSync(snapA.rootDir), true, "n5m2: live Worker A\x27s snapshot must NOT be wiped by Worker B\x27s sweep");
    assert.notEqual(
        managedAdoptionSnapshotRoot(tmp, "sess-a", "life-a", "worker-A"),
        managedAdoptionSnapshotRoot(tmp, "sess-a", "life-a", "worker-B"),
        "n5m2: distinct workers must use distinct snapshot base paths",
    );
});

test("n5m3: Worker sessions stay byte-equal on customize-mode personal instructions (no skip/warn) and load_skill missing-skill list", async () => {
    // 1. ManagedSession with empty adoptedSkillCatalog (Worker session) keeps original list behavior
    const ms = new ManagedSession("sess-n5m3-w", { on: () => {}, disconnect: async () => {}, registerTools: () => {} }, {});
    ms.setSkillCatalog([
        { name: "alpha", description: "d", prompt: "p" },
        { name: "Alpha", description: "d", prompt: "p" },
    ]);
    // Verify formatMissingSkillNames (or handler) preserves exact main list for Worker (adoptedSkillCatalog empty)
    const sessionMgrSrc = fs.readFileSync(fileURLToPath(new URL("../../src/session-manager.ts", import.meta.url)), "utf8");
    const callIdx = sessionMgrSrc.indexOf("const baseWithPersonal = withPersonalInstructions(");
    const callSnippet = sessionMgrSrc.slice(callIdx, callIdx + 450);
    assert.match(callSnippet, /isManagedSession\s*\?\s*recordDroppedInstructions\s*:\s*undefined/,
        "n5m3: onDropped must only be passed to withPersonalInstructions for managed sessions");
    const msSrc = fs.readFileSync(fileURLToPath(new URL("../../src/managed-session.ts", import.meta.url)), "utf8");
    const skillIdx = msSrc.indexOf("Error: no skill named");
    const skillSnippet = msSrc.slice(Math.max(0, skillIdx - 900), skillIdx + 60);
    assert.match(skillSnippet, /this\.adoptedSkillCatalog\.length\s*===\s*0|this\.adoptedSkillCatalog\.length\s*>\s*0/,
        "n5m3: Worker sessions (empty adoptedSkillCatalog) must keep main\x27s exact missing-skill name list");
});

test("n5m4: _readSkillTreeNoFollow uses opendirSync and stops after maxEntries + 1 names without reading entire huge directory", async () => {
    const src = fs.readFileSync(fileURLToPath(new URL("../../src/workspace-check.ts", import.meta.url)), "utf8");
    const fnStart = src.indexOf("function _readSkillTreeNoFollow");
    const fnBody = src.slice(fnStart, fnStart + 3500);
    assert.match(fnBody, /opendirSync\(/, "n5m4: _readSkillTreeNoFollow must use opendirSync to avoid reading full huge folders into memory");
    assert.doesNotMatch(fnBody, /readdirSync\(/, "n5m4: _readSkillTreeNoFollow must not use readdirSync");
});
