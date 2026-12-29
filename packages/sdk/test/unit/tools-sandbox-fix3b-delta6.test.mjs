/**
 * fix3b delta6 review tests (d6m1, d6m2).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    SessionManager,
    ModelProviderRegistry,
    ToolsSandboxProviderRegistry,
} from "../../dist/index.js";
import {
    materializeManagedAdoptionSnapshot,
    sweepManagedAdoptionSnapshots,
} from "../../dist/workspace-repo-agents.js";

const linuxOnly = process.platform !== "linux" && "adoption snapshots need POSIX owner-only folder permissions";

test("d6m1: the tool session of a Workflow script gets the folders of its Shared sandbox with their workspaceRef; on the Worker no sandbox is read", async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d6m1-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const root = path.join(tmp, "root");
    const checkoutDir = path.join(root, "sandboxes", "box-42", "app");
    fs.mkdirSync(checkoutDir, { recursive: true });

    const modelProviders = new ModelProviderRegistry({
        defaultModel: "fixture:gpt-5.6-terra",
        providers: [{ id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", models: [{ name: "gpt-5.6-terra" }] }],
    });

    // 1. A session in a Shared sandbox
    {
        const sm = new SessionManager(null, null, { modelProviders });
        const seenReqs = [];
        sm.setWorkspaceProvider({
            listRoots: async () => [{ name: "git", path: root }],
            ensureAttached: async (req) => {
                seenReqs.push(req);
                if (req.workspace.folder?.startsWith("sandboxes/") && req.workspaceRef !== "wsref:shared-42") {
                    return { ok: false, code: "WORKSPACE_FORBIDDEN", message: "missing Shared workspaceRef" };
                }
                return { ok: true, path: checkoutDir };
            },
            retainForSandbox: async () => ({ ok: true }),
            releaseSandbox: async () => ({ ok: true }),
            describeForSandbox: async () => ({
                ok: true,
                workspace: {
                    workspaceRef: "wsref:shared-42",
                    revision: "wrev-42",
                    folders: [{ name: "app", sourceRef: "src:app", checkoutRef: "chk:app", readOnly: false, required: true }],
                    workingDirectory: { folder: "app", relativePath: "" },
                },
                folderSpecs: [{ name: "app", root: "git", folder: "sandboxes/box-42/app", isWorking: true, required: true }],
            }),
        }, "w-d6m1");

        const providers = new ToolsSandboxProviderRegistry();
        providers.register({
            id: "fake-sbx",
            listProfiles: async () => [{ providerId: "fake-sbx", profileId: "default", profileRevision: "rev-1", displayName: "Fake", capabilities: { supportsShared: true, supportsScripts: false } }],
            acquire: async () => { throw new Error("unused"); },
            releaseSession: async () => {}, stop: async () => {}, release: async () => {},
        });
        const wfSid = "wf-shared-d6m1";
        const sandboxStore = {
            requireSessionSandboxBinding: async () => ({
                sessionId: wfSid, lifetimeId: "life-sh", kind: "shared", sandboxId: "sbx-shared-42",
                membershipState: "active", selection: { kind: "shared", sandboxId: "sbx-shared-42" },
            }),
            getToolsSandbox: async () => ({
                sandboxId: "sbx-shared-42", allocationId: "alloc-42", providerId: "fake-sbx",
                profileId: "default", profileRevision: "rev-1", ownerId: "aad:alice", lifetime: "named",
                workspaceRef: "wsref:shared-42", workspaceRevision: "wrev-42",
            }),
        };
        const fakeCatalog = {
            getSession: async (id) => ({
                sessionId: id, rootSessionId: "parent-shared", state: "active",
                owner: { provider: "aad", subject: "alice", email: "alice@dev.local" },
                ownerProvider: "aad", ownerSubject: "alice", ownerEmail: "alice@dev.local",
                toolsSandboxKind: "shared",
                model: "fixture:gpt-5.6-terra",
            }),
            getSessionSandboxBinding: sandboxStore.requireSessionSandboxBinding,
            getToolsSandbox: sandboxStore.getToolsSandbox,
            getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
            recordEvents: async () => {},
        };
        sm.setSessionCatalog(fakeCatalog);
        sm.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
        sm.setToolsSandboxRuntime({
            providers,
            dispatcher: { invoke: async () => ({ ok: true, output: "ok" }), readOutput: async () => ({ text: "", eof: true }), cancelCall: async () => ({ cancelled: true }) },
            authority: sandboxStore,
            describeWorkspace: async () => ({ workspaceRef: "wsref:shared-42", revision: "wrev-42", folders: [{ name: "app", sourceRef: "src:app", checkoutRef: "chk:app", readOnly: false, required: true }], workingDirectory: { folder: "app", relativePath: "" } }),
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
            createSession: async (cfg) => {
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
            parentSessionId: "parent-shared",
            config: { model: "fixture:gpt-5.6-terra" },
            workspace: {
                workspace: { schema: 1, root: "git", folder: "sandboxes/box-42/app" },
                defaults: null,
            },
            tools: [{ name: "bash", namespacedName: "bash" }],
            excludedTools: [],
            capabilities: { revision: 0, selections: [] },
        };
        const opened = await sm.setUpWorkflowToolSession(wfSid, binding, 1, { id: "lease-sh" });
        assert.ok(opened.managed, "d6m1: Shared workflow script tool session must open cleanly");
        assert.equal(seenReqs[0]?.toolsSandboxKind, "shared");
        assert.equal(seenReqs[0]?.workspaceRef, "wsref:shared-42",
            "d6m1: the attach carries the workspaceRef of the sandbox");
    }

    // 2. Worker session (row.toolsSandboxKind === "null"): MUST NOT fall back to authority reads (0 extra queries!)
    {
        const sm = new SessionManager(null, null, { modelProviders });
        sm.setWorkspaceProvider({
            listRoots: async () => [{ name: "git", path: root }],
            ensureAttached: async () => ({ ok: true, path: checkoutDir }),
        }, "w-d6m1-worker");

        let authorityReadCount = 0;
        const workerAuthority = {
            requireSessionSandboxBinding: async () => {
                authorityReadCount++;
                return { sessionId: "wf-worker-d6m1", lifetimeId: "l-w", kind: "null", sandboxId: null, membershipState: "active", selection: { kind: "null" } };
            },
            getToolsSandbox: async () => { authorityReadCount++; return null; },
        };
        const fakeCatalog = {
            getSession: async (id) => ({
                sessionId: id, rootSessionId: "parent-worker", state: "active",
                owner: { provider: "aad", subject: "alice" },
                toolsSandboxKind: "null",
                model: "fixture:gpt-5.6-terra",
            }),
            getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
            recordEvents: async () => {},
        };
        sm.setSessionCatalog(fakeCatalog);
        sm.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
        sm.setToolsSandboxRuntime({
            providers: new ToolsSandboxProviderRegistry(),
            dispatcher: { invoke: async () => ({ ok: true, output: "ok" }), readOutput: async () => ({ text: "", eof: true }), cancelCall: async () => ({ cancelled: true }) },
            authority: workerAuthority,
        });
        sm.getOrCreate = async () => ({
            prepareWorkflowTools: async () => {},
            getWorkspaceState: () => ({}),
        });
        sm.authorizeWorkflowTools = async () => {};

        await sm.setUpWorkflowToolSession("wf-worker-d6m1", {
            parentSessionId: "parent-worker",
            config: { model: "fixture:gpt-5.6-terra" },
            workspace: { workspace: { schema: 1, root: "git", folder: "sandboxes/box-42/app" }, defaults: null },
            tools: [{ name: "bash", namespacedName: "bash" }],
            excludedTools: [],
            capabilities: { revision: 0, selections: [] },
        }, 1, { id: "lease-w" });
        assert.equal(authorityReadCount, 0,
            "d6m1: Worker row (toolsSandboxKind === \"null\") must make 0 authority reads in setUpWorkflowToolSession");
    }
});

test("d6m2: startup sweep removes a same-PID snapshot base whose tag is not active in this process (container restart reuse of PID)", { skip: linuxOnly }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d6m2-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const snapLive = materializeManagedAdoptionSnapshot(tmp, "sess-live", "life-1", {
        instructions: [{ file: "AGENTS.md", content: "LIVE_RULE" }],
        skills: [],
    }, "worker-live-d6m2");
    assert.ok(snapLive.rootDir && fs.existsSync(snapLive.rootDir));

    const safeHost = os.hostname().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "host";
    const priorIncarnationBase = path.join(tmp, `pilotswarm-sandbox-adoption-${safeHost}-priorcontainer-pid-${process.pid}`);
    fs.mkdirSync(priorIncarnationBase, { mode: 0o700 });
    fs.writeFileSync(path.join(priorIncarnationBase, "leftover.txt"), "stale-from-previous-container");

    const swept = sweepManagedAdoptionSnapshots(tmp, "worker-new-d6m2");
    assert.ok(swept >= 1, "d6m2: same-PID inactive snapshot base must be swept as stale");
    assert.equal(fs.existsSync(priorIncarnationBase), false,
        "d6m2: prior container incarnation snapshot base with reused PID must be removed");
    assert.equal(fs.existsSync(snapLive.rootDir), true,
        "d6m2: live sibling worker snapshot base in this process must still be preserved");
});
