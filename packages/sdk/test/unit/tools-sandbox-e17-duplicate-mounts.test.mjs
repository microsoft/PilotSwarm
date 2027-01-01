/**
 * Lab regression E17 + d7m1:
 * - E17: A Dedicated session (or Shared sandbox, Workflow script session, or durable child)
 *   whose working folder (or explicit extra) overlaps a default extra folder (e.g. workspace
 *   `{ root: "shared" }` when deployment defaults include extra `"shared"` -> `{ root: "shared" }`)
 *   MUST NOT send duplicate mount paths to the ToolsSandbox provider. The workspace answer,
 *   worker attach, and sandbox folder list MUST come from ONE decision (`applyWorkspaceDefaults`).
 *   Also covers: default overlapping an explicit extra, default name matching an explicit extra,
 *   and an optional default refused by the provider.
 * - d7m1: Snapshot bases include hostname so two containers sharing /tmp with the same PID
 *   never sweep each other\x27s live snapshots.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    combineWorkspaceProviders,
    applyWorkspaceDefaults,
    SessionManager,
    ModelProviderRegistry,
    ToolsSandboxProviderRegistry,
    ToolsSandboxManagementService,
    ToolsSandboxProviderError,
} from "../../dist/index.js";
import {
    defaultsRecordOf,
    capturedWorkspaceDefaultsRecord,
} from "../../dist/workspace.js";
import {
    materializeManagedAdoptionSnapshot,
    sweepManagedAdoptionSnapshots,
} from "../../dist/workspace-repo-agents.js";
import { dropInheritedGitConfig } from "../helpers/git-fixture.mjs";

dropInheritedGitConfig();

const linuxOnly = process.platform !== "linux" && "strict reads, snapshot permissions and sandbox checkouts need Linux";

/**
 * Simulated AKS-style provider check: refuses any acquire whose workspace.folders contains
 * two folders resolving to the same backing mount path (sourceRef), with exact AKS wording.
 */
function assertNoDuplicateMountPaths(workspace) {
    assert.ok(workspace && Array.isArray(workspace.folders), "workspace.folders must exist");
    const seenPaths = new Map();
    for (const f of workspace.folders) {
        if (seenPaths.has(f.sourceRef)) {
            throw new ToolsSandboxProviderError({
                code: "WORKSPACE_UNAVAILABLE",
                retryable: true,
                message: `Duplicate workspace mount path for folder "${f.name}"`,
            });
        }
        seenPaths.set(f.sourceRef, f.name);
    }
}

function makeCombinedProviders(tmpDir, { refuseOptionalRoot = false } = {}) {
    const homeRoot = path.join(tmpDir, "home");
    const sharedRoot = path.join(tmpDir, "shared");
    const gitRoot = path.join(tmpDir, "git");
    const optRoot = path.join(tmpDir, "restricted");
    fs.mkdirSync(path.join(homeRoot, "users", "alice"), { recursive: true });
    fs.mkdirSync(path.join(sharedRoot, "sub"), { recursive: true });
    fs.mkdirSync(path.join(gitRoot, "app"), { recursive: true });
    fs.mkdirSync(optRoot, { recursive: true });

    const retained = new Map();
    const homeProvider = {
        listRoots: async () => [{ name: "home", path: homeRoot }],
        defaultFolders: async () => ({
            home: { name: "home", root: "home", folder: "users/alice", required: true },
        }),
        ensureAttached: async (req) => ({ ok: true, path: req.workspace.folder ? path.join(homeRoot, req.workspace.folder) : homeRoot }),
        describeForSandbox: async (req) => {
            if (req.target.lifetime !== "dedicated") return { ok: false, code: "WORKSPACE_NOT_FOUND", message: "not held", retryable: false };
            const rel = req.target.workspace?.folder ?? "";
            const src = rel ? `ws-home-${rel.replace(/[^A-Za-z0-9._-]+/g, "_")}` : "mount:home";
            return {
                ok: true,
                workspace: {
                    workspaceRef: `wsref-home-${req.target.sandboxId}`,
                    revision: "rev-home",
                    folders: [{ name: "home", sourceRef: src, checkoutRef: null, readOnly: false, required: true }],
                    workingDirectory: { folder: "home", relativePath: "" },
                },
            };
        },
    };

    const sharedProvider = {
        listRoots: async () => [{ name: "shared", path: sharedRoot }],
        defaultFolders: async () => ({
            extra: {
                shared: { root: "shared", required: false },
                ...(refuseOptionalRoot ? { restricted: { root: "restricted", required: false } } : {}),
            },
        }),
        ensureAttached: async (req) => ({ ok: true, path: req.workspace.folder ? path.join(sharedRoot, req.workspace.folder) : sharedRoot }),
        retainForSandbox: async (req) => {
            const rel = req.workspace?.folder ?? "";
            const src = rel ? `ws-shared-${rel.replace(/[^A-Za-z0-9._-]+/g, "_")}` : "ws-shared";
            const wsRef = `wsref-shared-${req.sandboxId}`;
            const ws = {
                workspaceRef: wsRef,
                revision: "rev-shared",
                folders: [{ name: "work", sourceRef: src, checkoutRef: null, readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            };
            retained.set(wsRef, { workspace: ws, folderSpecs: req.folderSpecs ?? [] });
            return { ok: true, workspaceRef: wsRef, workspace: ws, folderSpecs: req.folderSpecs ?? [] };
        },
        describeForSandbox: async (req) => {
            if (req.target.lifetime === "shared") {
                const entry = retained.get(req.target.workspaceRef);
                if (!entry) return { ok: false, code: "WORKSPACE_NOT_FOUND", message: "missing", retryable: false };
                return { ok: true, workspace: entry.workspace, folderSpecs: entry.folderSpecs };
            }
            const rel = req.target.workspace?.folder ?? "";
            const src = rel ? `ws-shared-${rel.replace(/[^A-Za-z0-9._-]+/g, "_")}` : "ws-shared";
            return {
                ok: true,
                workspace: {
                    workspaceRef: `wsref-shared-${req.target.sandboxId}`,
                    revision: "rev-shared",
                    folders: [{ name: "shared", sourceRef: src, checkoutRef: null, readOnly: false, required: true }],
                    workingDirectory: { folder: "shared", relativePath: "" },
                },
            };
        },
        releaseSandbox: async () => ({ ok: true }),
    };

    const gitProvider = {
        listRoots: async () => [{ name: "git", path: gitRoot }],
        ensureAttached: async (req) => ({ ok: true, path: req.workspace.folder ? path.join(gitRoot, req.workspace.folder) : gitRoot }),
        describeForSandbox: async (req) => {
            if (req.target.lifetime !== "dedicated") return { ok: false, code: "WORKSPACE_NOT_FOUND", message: "not held", retryable: false };
            const rel = req.target.workspace?.folder ?? "";
            const src = rel ? `ws-git-${rel.replace(/[^A-Za-z0-9._-]+/g, "_")}` : "ws-git";
            return {
                ok: true,
                workspace: {
                    workspaceRef: `wsref-git-${req.target.sandboxId}`,
                    revision: "rev-git",
                    folders: [{ name: "work", sourceRef: src, checkoutRef: `chk-${(rel || "root").replace(/[^A-Za-z0-9._-]+/g, "_")}`, readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
    };

    const restrictedProvider = {
        listRoots: async () => [{ name: "restricted", path: optRoot }],
        ensureAttached: async () => ({ ok: false, code: "WORKSPACE_FORBIDDEN", message: "no access to optional restricted share" }),
        describeForSandbox: async () => ({ ok: false, code: "WORKSPACE_FORBIDDEN", message: "no access to optional restricted share", retryable: false }),
    };

    return combineWorkspaceProviders([
        homeProvider,
        sharedProvider,
        gitProvider,
        ...(refuseOptionalRoot ? [restrictedProvider] : []),
    ]);
}

test("E17: Dedicated, Shared, Workflow script session, durable child, overlapping extras, and provider-refused optional defaults never produce duplicate mount paths", async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-e17-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const owner = { provider: "aad", subject: "alice", email: "alice@dev.local" };
    const combined = makeCombinedProviders(tmp);
    const rawDefaults = await combined.defaultFolders({ sessionId: "s1", rootSessionId: "s1", owner, isSystem: false });
    const capturedDefaults = capturedWorkspaceDefaultsRecord(rawDefaults);

    // 1. Dedicated session with workspace { schema: 1, root: "shared" } (exact E17 lab repro!)
    const sharedWorking = { schema: 1, root: "shared" };
    const applied = applyWorkspaceDefaults(sharedWorking, rawDefaults);
    const wsAnswerDefaults = defaultsRecordOf(applied, true);
    assert.ok(wsAnswerDefaults.skipped?.some((s) => s.name === "shared" && /overlaps the working folder/i.test(s.reason)),
        "workspace answer reports shared default skipped due to overlap with working folder");

    const dedDesc = await combined.describeForSandbox({
        owner,
        profileId: "p1",
        profileRevision: "r1",
        target: {
            lifetime: "dedicated",
            sandboxId: "sbx-ded-1",
            sessionId: "sess-ded-1",
            rootSessionId: "sess-ded-1",
            workspace: sharedWorking,
            defaults: capturedDefaults,
        },
        signal: new AbortController().signal,
    });
    assert.equal(dedDesc.ok, true, `Dedicated describeForSandbox failed: ${JSON.stringify(dedDesc)}`);
    assertNoDuplicateMountPaths(dedDesc.workspace);
    assert.deepEqual(dedDesc.workspace.folders.map((f) => f.name).sort(), ["home", "work"],
        "E17 Dedicated: skipped default \"shared\" must NOT appear in sandbox folders");

    // 2. Shared named sandbox created with workspace { schema: 1, root: "shared" }
    const shRetain = await combined.retainForSandbox({
        sandboxId: "sbx-sh-1",
        owner,
        profileId: "p1",
        profileRevision: "r1",
        workspace: sharedWorking,
        defaults: capturedDefaults,
        signal: new AbortController().signal,
    });
    assert.equal(shRetain.ok, true, `Shared retainForSandbox failed: ${JSON.stringify(shRetain)}`);
    assertNoDuplicateMountPaths(shRetain.workspace);
    assert.deepEqual(shRetain.workspace.folders.map((f) => f.name).sort(), ["home", "work"],
        "E17 Shared retain: skipped default \"shared\" must NOT appear in retained folders");

    const shDesc = await combined.describeForSandbox({
        owner,
        profileId: "p1",
        profileRevision: "r1",
        target: { lifetime: "shared", sandboxId: "sbx-sh-1", workspaceRef: shRetain.workspaceRef },
        signal: new AbortController().signal,
    });
    assert.equal(shDesc.ok, true);
    assertNoDuplicateMountPaths(shDesc.workspace);
    assert.deepEqual(shDesc.workspace.folders.map((f) => f.name).sort(), ["home", "work"],
        "E17 Shared describe: skipped default \"shared\" must NOT appear in described folders");

    // 3. Default overlapping an explicit extra folder (workspace.extra.team = { root: "shared", folder: "sub" })
    const withOverlappingExtra = {
        schema: 1,
        root: "git",
        folder: "app",
        extra: { team: { root: "shared", folder: "sub", required: true } },
    };
    const extraOverlapDesc = await combined.describeForSandbox({
        owner,
        profileId: "p1",
        profileRevision: "r1",
        target: {
            lifetime: "dedicated",
            sandboxId: "sbx-ded-extra",
            sessionId: "sess-ded-extra",
            rootSessionId: "sess-ded-extra",
            workspace: withOverlappingExtra,
            defaults: capturedDefaults,
        },
        signal: new AbortController().signal,
    });
    assert.equal(extraOverlapDesc.ok, true);
    assertNoDuplicateMountPaths(extraOverlapDesc.workspace);
    assert.deepEqual(extraOverlapDesc.workspace.folders.map((f) => f.name).sort(), ["home", "team", "work"],
        "E17 extra overlap: default \"shared\" overlapping extra \"team\" must be skipped");

    // 4. Optional default refused by provider (WORKSPACE_FORBIDDEN on optional default "restricted")
    const combinedWithRefused = makeCombinedProviders(tmp, { refuseOptionalRoot: true });
    const rawDefaultsRefused = await combinedWithRefused.defaultFolders({ sessionId: "s2", rootSessionId: "s2", owner, isSystem: false });
    const refusedDesc = await combinedWithRefused.describeForSandbox({
        owner,
        profileId: "p1",
        profileRevision: "r1",
        target: {
            lifetime: "dedicated",
            sandboxId: "sbx-ded-refused-opt",
            sessionId: "sess-ded-refused-opt",
            rootSessionId: "sess-ded-refused-opt",
            workspace: sharedWorking,
            defaults: capturedWorkspaceDefaultsRecord(rawDefaultsRefused),
        },
        signal: new AbortController().signal,
    });
    assert.equal(refusedDesc.ok, true, `Optional default refused by provider must be skipped, got ${JSON.stringify(refusedDesc)}`);
    assertNoDuplicateMountPaths(refusedDesc.workspace);
    assert.deepEqual(refusedDesc.workspace.folders.map((f) => f.name).sort(), ["home", "work"],
        "E17 provider-refused optional default must be omitted cleanly");

    // 5. Workflow script session AND durable child of a Dedicated session with workspace { root: "shared" }
    const modelProviders = new ModelProviderRegistry({
        defaultModel: "fixture:gpt-5.6-terra",
        providers: [{ id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", models: [{ name: "gpt-5.6-terra" }] }],
    });
    const sm = new SessionManager(null, null, { modelProviders });
    sm.setWorkspaceProvider(combined, "w-e17");
    const providers = new ToolsSandboxProviderRegistry();
    providers.register({
        id: "aks-like",
        listProfiles: async () => [{ providerId: "aks-like", profileId: "p1", profileRevision: "r1", displayName: "AKS-like", capabilities: { supportsShared: true, supportsScripts: false } }],
        acquire: async (req) => { assertNoDuplicateMountPaths(req.workspace); throw new Error("not invoked directly"); },
        releaseSession: async () => {}, stop: async () => {}, release: async () => {},
    });
    const seenWorkspaces = [];
    const makeFakeAuth = (sid) => ({
        getSession: async (id) => ({
            sessionId: id, rootSessionId: "parent-e17", state: "active",
            owner, ownerProvider: owner.provider, ownerSubject: owner.subject, ownerEmail: owner.email,
            toolsSandboxKind: "dedicated", model: "fixture:gpt-5.6-terra",
        }),
        getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
        requireSessionSandboxBinding: async () => ({ sessionId: sid, lifetimeId: `life-${sid}`, kind: "dedicated", sandboxId: `sbx-${sid}`, membershipState: "active", selection: { kind: "dedicated", profileId: "p1" } }),
        getToolsSandbox: async () => ({ sandboxId: `sbx-${sid}`, allocationId: `alloc-${sid}`, providerId: "aks-like", profileId: "p1", profileRevision: "r1", ownerId: "aad:alice", lifetime: "dedicated", workspaceRef: null, workspaceRevision: null }),
        recordEvents: async () => {},
    });
    const wfAuth = makeFakeAuth("wf-e17");
    sm.setSessionCatalog(wfAuth);
    sm.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    sm.setToolsSandboxRuntime({
        providers,
        dispatcher: { invoke: async () => ({ ok: true, output: "ok" }), readOutput: async () => ({ text: "", eof: true }), cancelCall: async () => ({ cancelled: true }) },
        authority: wfAuth,
        describeWorkspace: async (sid, binding, ws, defs) => {
            const d = await combined.describeForSandbox({
                owner, profileId: "p1", profileRevision: "r1",
                target: { lifetime: "dedicated", sandboxId: binding.sandboxId, sessionId: sid, rootSessionId: "parent-e17", workspace: ws ?? null, defaults: defs ?? null },
                signal: new AbortController().signal,
            });
            assert.equal(d.ok, true, `describeWorkspace failed for ${sid}: ${JSON.stringify(d)}`);
            assertNoDuplicateMountPaths(d.workspace);
            seenWorkspaces.push({ sid, folders: d.workspace.folders.map((f) => f.name).sort() });
            return d.workspace;
        },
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
            return { on: () => {}, disconnect: async () => {}, registerTools: () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }) }, tools: { initializeAndValidate: async () => ({ ok: true }), getCurrentMetadata: async () => { const allowed = Array.isArray(cfg.availableTools) ? new Set(cfg.availableTools.map((n) => String(n).replace(/^custom:/, ""))) : null; return { tools: (cfg.tools ?? []).filter((tool) => !allowed || allowed.has(tool.name)).map((tool) => ({ name: tool.name, input_schema: tool.parameters ?? { type: "object", properties: {} } })) }; } } } };
        },
        resumeSession: async () => { throw new Error("unused"); },
        deleteSession: async () => {},
        stop: async () => {},
    });
    sm.authorizeWorkflowTools = async () => {};
    t.after(async () => { for (const id of [...sm.sessions.keys()]) await sm.dropWarmSession(id); });

    // 5a. Workflow script session with capturedDefaults & workspace { root: "shared" }
    await sm.setUpWorkflowToolSession("wf-e17", {
        parentSessionId: "parent-e17",
        config: { model: "fixture:gpt-5.6-terra" },
        workspace: { workspace: sharedWorking, defaults: capturedDefaults },
        tools: [{ name: "bash", namespacedName: "bash" }],
        excludedTools: [],
        capabilities: { revision: 0, selections: [] },
    }, 1, { id: "lease-wf-e17" });

    // 5b. Durable child session inheriting Dedicated + workspace { root: "shared" } + capturedDefaults
    await sm.getOrCreate("child-e17", {
        model: "fixture:gpt-5.6-terra",
        workingDirectory: path.join(tmp, "shared"),
        workspace: sharedWorking,
        workspaceAttach: {
            root: "shared", rootPath: path.join(tmp, "shared"), path: path.join(tmp, "shared"), realPath: path.join(tmp, "shared"),
            strictNoFollow: true, capturedDefaults, revision: 1, rootSessionId: "parent-e17", turnIndex: 0,
            extras: [], extrasUnavailable: [],
        },
    }, { turnIndex: 0 });

    assert.deepEqual(seenWorkspaces, [
        { sid: "wf-e17", folders: ["home", "work"] },
        { sid: "child-e17", folders: ["home", "work"] },
    ]);
});

test("d7m1: snapshot base includes hostname so a foreign container with the same PID sharing /tmp is not swept", { skip: linuxOnly }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d7m1-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Foreign container sharing /tmp with a DIFFERENT hostname and the EXACT SAME PID (e.g. PID 1)
    const foreignContainerBase = path.join(tmp, `pilotswarm-sandbox-adoption-othercontainerhost-w1-pid-${process.pid}`);
    fs.mkdirSync(foreignContainerBase, { mode: 0o700 });
    fs.writeFileSync(path.join(foreignContainerBase, "live.txt"), "foreign-container-live");

    // Own container prior incarnation (SAME hostname, SAME PID, inactive tag) -> MUST be swept!
    const safeHost = os.hostname().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "host";
    const ownPriorBase = path.join(tmp, `pilotswarm-sandbox-adoption-${safeHost}-priorworker-pid-${process.pid}`);
    fs.mkdirSync(ownPriorBase, { mode: 0o700 });
    fs.writeFileSync(path.join(ownPriorBase, "stale.txt"), "own-container-restarted");

    const snap = materializeManagedAdoptionSnapshot(tmp, "sess-h", "life-1", {
        instructions: [{ file: "AGENTS.md", content: "ok" }],
        skills: [],
    }, "worker-d7m1");
    assert.ok(snap.rootDir && snap.rootDir.includes(safeHost), "d7m1: snapshot base path must include hostname");

    sweepManagedAdoptionSnapshots(tmp, "worker-d7m1-b");
    assert.equal(fs.existsSync(foreignContainerBase), true,
        "d7m1: another container with a different hostname sharing /tmp must NOT be swept");
    assert.equal(fs.existsSync(ownPriorBase), false,
        "d7m1: own host prior incarnation with reused PID MUST still be swept");
});

test("E17 subfolder: Dedicated on { root: shared, folder: p3ord } mounts work(shared/p3ord) + home with zero duplicate mount paths", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e17-sub-"));
    try {
        const combined = makeCombinedProviders(tmp);
        fs.mkdirSync(path.join(tmp, "shared", "p3ord"), { recursive: true });
        const owner = { provider: "dev", subject: "alice", email: "alice@dev.local" };
        const serverDefaults = {
            home: { name: "home", root: "home", folder: "users/alice_dev.local", required: false },
            extra: { shared: { root: "shared", required: false } },
        };
        const subWorking = { schema: 1, root: "shared", folder: "p3ord" };
        const applied = applyWorkspaceDefaults(subWorking, serverDefaults);
        assert.equal(applied.skipped.some((s) => s.name === "shared"), true, "default shared overlaps shared/p3ord and is skipped");

        // Both raw capturedDefaults and filtered defaultsRecord must produce identical non-duplicate folders
        for (const defs of [capturedWorkspaceDefaultsRecord(serverDefaults), defaultsRecordOf(applied, true)]) {
            const desc = await combined.describeForSandbox({
                owner,
                profileId: "p1",
                profileRevision: "r1",
                target: { lifetime: "dedicated", sandboxId: "sbx-e17-sub", sessionId: "sess-e17-sub", rootSessionId: "sess-e17-sub", workspace: subWorking, defaults: defs },
                signal: new AbortController().signal,
            });
            assert.equal(desc.ok, true, JSON.stringify(desc));
            assertNoDuplicateMountPaths(desc.workspace);
            const names = desc.workspace.folders.map((f) => f.name).sort();
            assert.deepEqual(names, ["home", "work"]);
            assert.equal(desc.workspace.folders.find((f) => f.name === "work").sourceRef, "ws-shared-p3ord");
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test("Shared adoption: checkout .github and AGENTS.md symlinks record skipped entries with identical fields as Dedicated", { skip: linuxOnly }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shared-adopt-skip-"));
    try {
        const { prepareWorkspace, prepareWorkspaceExtras } = await import("../../dist/workspace.js");
        const { resolveWorkspaceAdoption } = await import("../../dist/workspace-repo-agents.js");
        const gitRoot = path.join(tmp, "git");
        const homeRoot = path.join(tmp, "home");
        const dedCheckout = path.join(gitRoot, "sessions", "t-ded", "app");
        const shrCheckout = path.join(gitRoot, "sandboxes", "box-1", "app");
        const bobHome = path.join(homeRoot, "users", "bob_dev.local");
        fs.mkdirSync(path.join(dedCheckout, ".git"), { recursive: true });
        fs.mkdirSync(path.join(shrCheckout, ".git"), { recursive: true });
        fs.mkdirSync(path.join(bobHome, ".github", "skills"), { recursive: true });

        // Plant identical symlinks in Dedicated checkout and Shared checkout, plus home symlink
        for (const dir of [dedCheckout, shrCheckout]) {
            fs.symlinkSync("/tmp", path.join(dir, ".github"));
            fs.symlinkSync("/proc/self/environ", path.join(dir, "AGENTS.md"));
        }
        fs.symlinkSync("/tmp", path.join(bobHome, ".github", "skills", "link-skill"));

        const adoptAll = { agents: true, skills: true, instructions: true };
        const provider = {
            name: "test-adopt",
            listRoots: async () => [{ name: "git", path: gitRoot }, { name: "home", path: homeRoot }],
            describeForSandbox: async () => ({ ok: true, workspace: null }),
            retainForSandbox: async () => ({ ok: true, workspaceRef: "wsref-box-1", workspace: null }),
            releaseSandbox: async () => ({ ok: true }),
            ensureAttached: async (req) => {
                const base = req.workspace.root === "git" ? gitRoot : homeRoot;
                const full = req.workspace.folder ? path.join(base, req.workspace.folder) : base;
                return {
                    ok: true,
                    path: full,
                    adopt: req.workspace.root === "home" ? { ...adoptAll, folder: true } : adoptAll,
                };
            },
        };
        const owner = { provider: "dev", subject: "bob", email: "bob@dev.local" };

        const runOne = async (kind, folder) => {
            const ws = { schema: 1, root: "git", folder, extra: { home: { root: "home", folder: "users/bob_dev.local", required: false } } };
            const prepared = await prepareWorkspace(provider, {
                sessionId: `sess-${kind}`,
                rootSessionId: `sess-${kind}`,
                workspace: { schema: 1, root: "git", folder },
                revision: 1,
                workerNodeId: "w1",
                turnIndex: 1,
                purpose: "turn",
                toolsSandboxKind: kind,
                owner,
                ...(kind === "shared" ? { workspaceRef: "wsref-box-1" } : {}),
            });
            assert.equal(prepared.ok, true, JSON.stringify(prepared));
            const extras = await prepareWorkspaceExtras(provider, {
                sessionId: `sess-${kind}`,
                rootSessionId: `sess-${kind}`,
                workspace: ws,
                revision: 1,
                workerNodeId: "w1",
                turnIndex: 1,
                purpose: "turn",
                toolsSandboxKind: kind,
                owner,
            }, { adoptFrom: "home" });
            const homeExtra = extras.find((e) => e.ok && e.name === "home");
            assert.ok(homeExtra && homeExtra.ok);
            return resolveWorkspaceAdoption({
                sources: [
                    { kind: "repo", scan: prepared.repo, adopt: prepared.adopt, attachPath: prepared.path },
                    { kind: "personal", scan: homeExtra.repo, adopt: homeExtra.adopt, attachPath: homeExtra.attach.path },
                ],
                nativeTasks: true,
                sessionModel: "fixture:gpt-5.6-terra",
                pilotswarmToolNames: new Set(),
                reservedAgentNames: new Set(),
            });
        };

        const ded = await runOne("dedicated", "sessions/t-ded/app");
        const shr = await runOne("shared", "sandboxes/box-1/app");
        assert.deepEqual(shr.report.skipped, ded.report.skipped, "Shared checkout skipped entries must match Dedicated verbatim");
        assert.ok(shr.report.skipped.some((s) => s.kind === "instruction" && s.file === "AGENTS.md" && !s.source), "Shared checkout AGENTS.md symlink must be recorded in skipped");
        assert.ok(shr.report.skipped.some((s) => s.kind === "agent" && s.file === ".github/agents" && !s.source), "Shared checkout .github symlink must be recorded in skipped");
        assert.ok(shr.report.skipped.some((s) => s.kind === "skill" && s.file === ".github/skills" && !s.source), "Shared checkout .github/skills symlink must be recorded in skipped");
        assert.ok(shr.report.skipped.some((s) => s.kind === "skill" && s.file === ".github/skills/link-skill" && s.source === "personal"), "Personal home symlink must stay tagged source:personal");

        const proxySrc = fs.readFileSync(fileURLToPath(new URL("../../src/session-proxy.ts", import.meta.url)), "utf8");
        assert.ok(
            proxySrc.includes("...(isManaged && data.personal ? { personal: data.personal } : {})"),
            "noteWorkspaceAdoption must preserve personal when hydrating previous adoption report from CMS",
        );
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test("repo-service ref cleanup: clean release and preserved discard free minted owner checkout refs without exceeding maxRefsPerOwner", { skip: linuxOnly }, async () => {
    const { execFileSync } = await import("node:child_process");
    const { createRepoService, MARKER_FILE } = await import("../../examples/repo-workspaces/repo-service.mjs");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repo-ref-cleanup-"));
    const upstream = path.join(tmp, "upstream-app.git");
    const seed = path.join(tmp, "seed");
    const repoRoot = path.join(tmp, "git");
    fs.mkdirSync(upstream, { recursive: true });
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.writeFileSync(path.join(repoRoot, MARKER_FILE), "ok\n");
    execFileSync("git", ["init", "--bare", "-b", "main", upstream]);
    execFileSync("git", ["clone", upstream, seed]);
    execFileSync("git", ["-C", seed, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", seed, "config", "user.name", "Test"]);
    fs.writeFileSync(path.join(seed, "README.md"), "init\n");
    execFileSync("git", ["-C", seed, "add", "."]);
    execFileSync("git", ["-C", seed, "commit", "-m", "init"]);
    execFileSync("git", ["-C", seed, "push", "origin", "HEAD:main"]);

    // Cap owner refs at 4 (2 checkouts x 2 refs: sourceRef + checkoutRef). Without cleanup on release/discard,
    // the 3rd Shared sandbox for the same owner hits 503 per-owner workspace reference limit (4) reached.
    const svc = await createRepoService({
        root: repoRoot,
        rootName: "git",
        stateFile: path.join(tmp, "state.json"),
        port: 0,
        host: "127.0.0.1",
        refMintToken: "tok",
        hostToken: "host-tok",
        maxRefsPerOwner: 4,
        repos: { app: { remote: upstream } },
    });
    const baseUrl = await svc.listen(0);
    await svc.refresh();
    const owner = { provider: "dev", subject: "alice" };
    const post = async (endpoint, body, token = "host-tok") => {
        const res = await fetch(`${baseUrl}${endpoint}`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
        });
        return { status: res.status, data: await res.json() };
    };
    try {
        // 1. Retain & cleanly release 2 Shared sandboxes (each mints 2 owner refs)
        for (const id of ["box-clean-1", "box-clean-2"]) {
            const ret = await post("/v1/sandboxes/retain", { sandboxId: id, repo: "app", owner });
            assert.equal(ret.status, 200, JSON.stringify(ret));
            const rel = await post("/v1/sandboxes/release", { sandboxId: id, owner, workspaceRef: ret.data.workspaceRef });
            assert.equal(rel.status, 200, JSON.stringify(rel));
            assert.equal(rel.data.preserved, false);
        }

        // 2. Retain a 3rd Shared sandbox — must succeed because clean releases freed the earlier refs
        const ret3 = await post("/v1/sandboxes/retain", { sandboxId: "box-dirty-3", repo: "app", owner });
        assert.equal(ret3.status, 200, `3rd retain must succeed after clean releases freed refs: ${JSON.stringify(ret3)}`);

        // Plant an untracked file so release preserves the checkout
        fs.writeFileSync(path.join(repoRoot, "sandboxes", "box-dirty-3", "app", "untracked.txt"), "keep\n");
        const rel3 = await post("/v1/sandboxes/release", { sandboxId: "box-dirty-3", owner, workspaceRef: ret3.data.workspaceRef });
        assert.equal(rel3.status, 200, JSON.stringify(rel3));
        assert.equal(rel3.data.preserved, true);

        // Preserved checkout still holds its 2 refs, so retain 4 succeeds (uses remaining 2 of 4)
        const ret4 = await post("/v1/sandboxes/retain", { sandboxId: "box-live-4", repo: "app", owner });
        assert.equal(ret4.status, 200, JSON.stringify(ret4));

        // While box-dirty-3 (preserved, 2 refs) and box-live-4 (active, 2 refs) exist, 5th retain hits the cap of 4
        const ret5Blocked = await post("/v1/sandboxes/retain", { sandboxId: "box-blocked-5", repo: "app", owner });
        assert.equal(ret5Blocked.status, 503, JSON.stringify(ret5Blocked));

        // Discard preserved box-dirty-3 -> frees its 2 refs
        const disc = await post("/v1/sandboxes/preserved/discard", { sandboxId: "box-dirty-3", owner, confirmDiscard: true });
        assert.equal(disc.status, 200, JSON.stringify(disc));
        assert.equal(disc.data.discarded, true);

        // Now retaining a new sandbox succeeds (proving discard freed refs AND mirror ref stayed intact)
        const ret5 = await post("/v1/sandboxes/retain", { sandboxId: "box-after-discard-5", repo: "app", owner });
        assert.equal(ret5.status, 200, `retain after preserved discard must succeed: ${JSON.stringify(ret5)}`);
        assert.equal(ret5.data.gitObjectsSourceRef, ret4.data.gitObjectsSourceRef, "shared mirror git-objects ref must remain intact");
    } finally {
        await svc.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test("delta8 minors: d8m1 (pre-retain sourceRef dedupe in keptSpecs), d8m2 (custom home name in Shared create), d8m3 (single uncombined provider gets normalized defaults), d8m5 (Worker hydration stays byte-equal)", async () => {
    const { describeWorkspaceForSandbox, retainWorkspaceForSandbox } = await import("../../dist/tools-sandbox-workspace.js");
    const owner = { provider: "dev", subject: "alice", email: "alice@dev.local" };

    // d8m3: a SINGLE (uncombined) provider receives overlap-filtered defaults from describeWorkspaceForSandbox & retainWorkspaceForSandbox
    let seenDescribeDefaults = null;
    let seenRetainDefaults = null;
    const singleProvider = {
        name: "single-prov",
        listRoots: async () => [{ name: "shared", path: "/tmp/shared" }, { name: "home", path: "/tmp/home" }],
        describeForSandbox: async (req) => {
            seenDescribeDefaults = req.target.defaults;
            return {
                ok: true,
                workspace: {
                    workspaceRef: "wsref-single",
                    revision: "rev-single",
                    folders: [{ name: "work", sourceRef: "ws-shared", checkoutRef: null, readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
            };
        },
        retainForSandbox: async (req) => {
            seenRetainDefaults = req.defaults;
            return {
                ok: true,
                workspaceRef: "wsref-single-ret",
                workspace: {
                    workspaceRef: "wsref-single-ret",
                    revision: "rev-single-ret",
                    folders: [{ name: "work", sourceRef: "ws-shared", checkoutRef: null, readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
                folderSpecs: [{ name: "work", root: "shared", required: true, isWorking: true }],
            };
        },
        releaseSandbox: async () => ({ ok: true }),
    };
    const rawDefaults = {
        workingFolder: null,
        extra: [
            { name: "home", root: "home", folder: "users/alice_dev.local", home: true, required: false },
            { name: "shared", root: "shared", required: false },
        ],
    };
    const singleDesc = await describeWorkspaceForSandbox(singleProvider, {
        owner, profileId: "p1", profileRevision: "r1",
        target: { lifetime: "dedicated", sandboxId: "sbx-d8m3", sessionId: "s-d8m3", rootSessionId: "s-d8m3", workspace: { schema: 1, root: "shared" }, defaults: rawDefaults },
        signal: new AbortController().signal,
    });
    assert.equal(singleDesc.ok, true, JSON.stringify(singleDesc));
    assert.equal(seenDescribeDefaults.extra.some((e) => e.name === "shared"), false, "d8m3: single uncombined provider must NOT receive skipped overlapping default shared on describe");
    const singleRet = await retainWorkspaceForSandbox(singleProvider, {
        sandboxId: "box-d8m3", owner, profileId: "p1", profileRevision: "r1",
        workspace: { schema: 1, root: "shared" }, defaults: rawDefaults,
        signal: new AbortController().signal,
    });
    assert.equal(singleRet.ok, true, JSON.stringify(singleRet));
    assert.equal(seenRetainDefaults.extra.some((e) => e.name === "shared"), false, "d8m3: single uncombined provider must NOT receive skipped overlapping default shared on retain");

    // d8m1: combineWorkspaceProviders retainForSandbox deduplicates default extras by sourceRef BEFORE passing folderSpecs to primaryProvider.retainForSandbox
    let retainedFolderSpecsSent = null;
    const primaryGit = {
        name: "git-p",
        listRoots: async () => [{ name: "git", path: "/tmp/git" }],
        retainForSandbox: async (req) => {
            retainedFolderSpecsSent = req.folderSpecs;
            return {
                ok: true,
                workspaceRef: "wsref-d8m1",
                workspace: {
                    workspaceRef: "wsref-d8m1",
                    revision: "rev-d8m1",
                    folders: [{ name: "work", sourceRef: "ws-git-app", checkoutRef: "chk-app", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                },
                folderSpecs: req.folderSpecs,
            };
        },
        describeForSandbox: async () => ({
            ok: true,
            workspace: {
                workspaceRef: "wsref-d8m1",
                revision: "rev-d8m1",
                folders: [{ name: "work", sourceRef: "ws-git-app", checkoutRef: "chk-app", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            },
            folderSpecs: retainedFolderSpecsSent,
        }),
        releaseSandbox: async () => ({ ok: true }),
    };
    const aliasExtraProv = {
        name: "alias-extra",
        listRoots: async () => [{ name: "share1", path: "/tmp/s1" }, { name: "share2", path: "/tmp/s2" }],
        describeForSandbox: async (req) => ({
            ok: true,
            workspace: {
                workspaceRef: "wsref-alias",
                revision: "rev-alias",
                // Both roots resolve to the SAME backing sourceRef "ws-same-share"
                folders: [{ name: req.target.workspace.root, sourceRef: "ws-same-share", checkoutRef: null, readOnly: true, required: false }],
                workingDirectory: { folder: req.target.workspace.root, relativePath: "" },
            },
        }),
    };
    const combinedD8m1 = combineWorkspaceProviders([primaryGit, aliasExtraProv]);
    const retD8m1 = await combinedD8m1.retainForSandbox({
        sandboxId: "box-d8m1", owner, profileId: "p1", profileRevision: "r1",
        workspace: { schema: 1, root: "git", folder: "app" },
        defaults: {
            workingFolder: null,
            extra: [
                { name: "share1", root: "share1", required: false },
                { name: "share2", root: "share2", required: false },
            ],
        },
        signal: new AbortController().signal,
    });
    assert.equal(retD8m1.ok, true, JSON.stringify(retD8m1));
    assert.equal(retainedFolderSpecsSent.filter((s) => s.name === "share1" || s.name === "share2").length, 1,
        `d8m1: folderSpecs passed to primaryProvider.retainForSandbox must already drop duplicate sourceRef default extra, got ${JSON.stringify(retainedFolderSpecsSent)}`);

    // d8m2: Shared create with no workspace preserves custom default home folder name (e.g. "myhome")
    let retainedCustomHomeName = null;
    const customHomeProvider = {
        name: "custom-home",
        listRoots: async () => [{ name: "home", path: "/tmp/home" }],
        defaultFolders: async () => ({
            home: { name: "myhome", root: "home", folder: "users/alice_dev.local", required: false },
            extra: {},
        }),
        retainForSandbox: async (req) => {
            retainedCustomHomeName = req.defaults?.workingFolder?.name ?? null;
            return {
                ok: true,
                workspaceRef: "wsref-d8m2",
                workspace: {
                    workspaceRef: "wsref-d8m2",
                    revision: "rev-d8m2",
                    folders: [{ name: "myhome", sourceRef: "ws-home-alice", checkoutRef: null, readOnly: false, required: true }],
                    workingDirectory: { folder: "myhome", relativePath: "" },
                },
                folderSpecs: [{ name: "myhome", root: "home", folder: "users/alice_dev.local", required: true, isWorking: true, home: true }],
            };
        },
        describeForSandbox: async () => ({ ok: true, workspace: null }),
        releaseSandbox: async () => ({ ok: true }),
    };
    const svcD8m2 = new ToolsSandboxManagementService({
        store: {
            isToolsSandboxEnabled: async () => true,
            getToolsSandboxCreationReceipt: async () => null,
            reserveSharedToolsSandbox: async (input) => ({
                created: true,
                sandbox: {
                    sandboxId: input.sandboxId ?? "box-d8m2", allocationId: null, providerId: input.providerId,
                    profileId: input.profileId, profileRevision: input.profileRevision, ownerId: input.ownerId,
                    lifetime: "shared", name: input.name, state: "preparing", computeState: "stopped",
                    workspaceRef: null, workspaceRevision: null, version: 1, reservationKey: input.reservationKey,
                },
            }),
            completeSharedToolsSandboxRetention: async (input) => ({
                sandboxId: input.sandboxId, allocationId: null, providerId: "aks-like",
                profileId: "p1", profileRevision: "r1", ownerId: "dev:alice",
                lifetime: "shared", name: "custom-home-box", state: "stopped", computeState: "stopped",
                workspaceRef: input.workspaceRef, workspaceRevision: input.workspaceRevision, version: 2,
            }),
            abortSharedToolsSandboxPreparation: async () => null,
        },
        providerRegistry: {
            listProfiles: async () => [{ providerId: "aks-like", profile: { profileId: "p1", revision: "r1", label: "P1", accessSummary: "ok", modes: ["shared"], available: true, programs: [], supportsBackground: true } }],
            resolveProfile: async () => ({ providerId: "aks-like", profile: { profileId: "p1", revision: "r1", label: "P1", accessSummary: "ok", modes: ["shared"], available: true, programs: [], supportsBackground: true } }),
            getProvider: () => ({ id: "aks-like" }),
        },
        workspaceProvider: customHomeProvider,
    });
    const createdD8m2 = await svcD8m2.createToolsSandbox(
        { authenticated: true, ...owner },
        { name: "custom-home-box", profileId: "p1", idempotencyKey: "idem-d8m2" },
    );
    assert.equal(createdD8m2.state, "stopped");
    assert.equal(retainedCustomHomeName, "myhome", "d8m2: Shared create without workspace must preserve serverDefaults.home.name");

    // d8m5: noteWorkspaceAdoption gates the extended hydration fields to managed sessions so Worker sessions remain byte-equal to main
    const proxySrc = fs.readFileSync(fileURLToPath(new URL("../../src/session-proxy.ts", import.meta.url)), "utf8");
    assert.ok(
        proxySrc.includes("isManaged && data.personal ? { personal: data.personal }"),
        "d8m5: extended CMS adoption hydration must be gated to managed sessions so Worker path stays byte-equal to main",
    );
});

test("delta10 minors: d10m1 (retain preserves provider-projected working folderSpec when post-retain default extra is dropped) and d10m2 (no value-import cycle between tools-sandbox-workspace.ts and workspace.ts)", async () => {
    const owner = { provider: "dev", subject: "alice", email: "alice@dev.local" };

    // d10m1: primaryRetain projects work.folder from "app" -> "sandboxes/box-d10m1/app" AND a default extra
    // resolves to the same sourceRef as primary so finalSpecs < keptSpecs.
    // Returned folderSpecs MUST keep the provider-projected working spec ("sandboxes/box-d10m1/app"), NOT raw "app".
    const primaryGit = {
        name: "git-d10m1",
        listRoots: async () => [{ name: "git", path: "/tmp/git" }],
        retainForSandbox: async (req) => ({
            ok: true,
            workspaceRef: "wsref-d10m1",
            workspace: {
                workspaceRef: "wsref-d10m1",
                revision: "rev-d10m1",
                folders: [{ name: "work", sourceRef: "ws-shared-primary", checkoutRef: "chk-app", readOnly: false, required: true }],
                workingDirectory: { folder: "work", relativePath: "" },
            },
            folderSpecs: (req.folderSpecs ?? []).map((s) => (s.isWorking
                ? { ...s, folder: "sandboxes/box-d10m1/app" }
                : s)),
        }),
        describeForSandbox: async () => ({ ok: true, workspace: null }),
        releaseSandbox: async () => ({ ok: true }),
    };
    const collidingDefaultProv = {
        name: "collide-default",
        listRoots: async () => [{ name: "alias-primary", path: "/tmp/alias-primary" }, { name: "extra-ok", path: "/tmp/extra-ok" }],
        describeForSandbox: async (req) => ({
            ok: true,
            workspace: {
                workspaceRef: "wsref-extra",
                revision: "rev-extra",
                folders: [{
                    name: req.target.workspace.root,
                    sourceRef: req.target.workspace.root === "alias-primary" ? "ws-shared-primary" : "ws-extra-ok",
                    checkoutRef: null,
                    readOnly: true,
                    required: false,
                }],
                workingDirectory: { folder: req.target.workspace.root, relativePath: "" },
            },
        }),
    };
    const combinedD10m1 = combineWorkspaceProviders([primaryGit, collidingDefaultProv]);
    const retD10m1 = await combinedD10m1.retainForSandbox({
        sandboxId: "box-d10m1",
        owner,
        profileId: "p1",
        profileRevision: "r1",
        workspace: { schema: 1, root: "git", folder: "app" },
        defaults: {
            workingFolder: null,
            extra: [
                { name: "alias-primary", root: "alias-primary", required: false },
                { name: "extra-ok", root: "extra-ok", required: false },
            ],
        },
        signal: new AbortController().signal,
    });
    assert.equal(retD10m1.ok, true, JSON.stringify(retD10m1));
    assert.ok(Array.isArray(retD10m1.folderSpecs), "folderSpecs must be returned");
    const workSpec = retD10m1.folderSpecs.find((s) => s.isWorking);
    assert.equal(workSpec?.folder, "sandboxes/box-d10m1/app", `d10m1: projected working folderSpec must stay sandboxes/box-d10m1/app, got ${JSON.stringify(workSpec)}`);
    assert.equal(retD10m1.folderSpecs.some((s) => s.name === "alias-primary"), false, "d10m1: dropped colliding default extra must be filtered out of folderSpecs");
    assert.equal(retD10m1.folderSpecs.some((s) => s.name === "extra-ok"), true, "d10m1: non-colliding extra must remain in folderSpecs");

    // d10m2: tools-sandbox-workspace.ts must NOT import values from ./workspace.js (zero circular value import)
    const tswSrc = fs.readFileSync(fileURLToPath(new URL("../../src/tools-sandbox-workspace.ts", import.meta.url)), "utf8");
    assert.equal(tswSrc.includes("./workspace.js"), false, "d10m2: tools-sandbox-workspace.ts must not import from ./workspace.js");
    assert.equal(tswSrc.startsWith("/**"), true, "d10m2: tools-sandbox-workspace.ts must start with its file header comment");
});
