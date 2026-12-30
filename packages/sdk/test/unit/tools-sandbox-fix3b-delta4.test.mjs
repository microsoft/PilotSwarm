/**
 * fix3b delta4 review tests (D4-1, D4-2, D4-3, d4m1..d4m8).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    checkWorkspacePath,
    readWorkspaceFiles,
} from "../../dist/workspace-check.js";

const linuxOnly = process.platform !== "linux" && "the strict no-follow reader and private snapshot folders need Linux";

test("D4-2: confined skill scan caps entries (256), depth (4), and total skill scan bytes (1 MB) quickly", { skip: linuxOnly }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d4-2-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const root = path.join(tmp, "root");
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const skillsDir = path.join(repo, ".github", "skills");

    // 1. Skill with >256 empty folders (mimics the 100,000-folder DoS vector)
    const manyDir = path.join(skillsDir, "too-many");
    fs.mkdirSync(manyDir, { recursive: true });
    fs.writeFileSync(path.join(manyDir, "SKILL.md"), "---\nname: too-many\n---\nbody\n");
    for (let i = 0; i < 400; i++) {
        fs.mkdirSync(path.join(manyDir, `d${i}`));
    }

    // 2. Skill exceeding depth 4
    const deepDir = path.join(skillsDir, "too-deep");
    fs.mkdirSync(path.join(deepDir, "a", "b", "c", "d", "e"), { recursive: true });
    fs.writeFileSync(path.join(deepDir, "SKILL.md"), "---\nname: too-deep\n---\nbody\n");

    // 3. Valid small skill (must still be adopted!)
    const goodDir = path.join(skillsDir, "good-skill");
    fs.mkdirSync(goodDir, { recursive: true });
    fs.writeFileSync(path.join(goodDir, "SKILL.md"), "---\nname: good-skill\n---\nUseful instructions.\n");

    // 4. Skills exceeding the 1 MB total scan budget (6 x 200 KB = 1.2 MB)
    const chunk200k = "x".repeat(200 * 1024);
    for (let i = 1; i <= 6; i++) {
        const sdir = path.join(skillsDir, `z-big-${i}`);
        fs.mkdirSync(sdir, { recursive: true });
        fs.writeFileSync(path.join(sdir, "SKILL.md"), `---\nname: z-big-${i}\n---\nshort\n`);
        // 4 x 50 KB companion files = 200 KB per skill (each under 64 KB agent/file cap)
        for (let j = 0; j < 4; j++) {
            fs.writeFileSync(path.join(sdir, `p${j}.txt`), chunk200k.slice(0, 50 * 1024));
        }
    }

    const t0 = Date.now();
    const res = await checkWorkspacePath({
        rootName: "test-d4-2",
        rootPath: root,
        path: repo,
        collect: { skills: true, skillContent: true, strictNoFollow: true },
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(res.ok, true, `expected ok scan, got ${JSON.stringify(res)}`);
    assert.ok(elapsedMs < 10_000, `scan took too long (${elapsedMs} ms)`);
    assert.ok(res.repo.skills.includes("good-skill"), "valid skill must be adopted");
    assert.ok(!res.repo.skills.includes("too-many"), "skill with >256 entries must be skipped");
    assert.ok(!res.repo.skills.includes("too-deep"), "skill with depth >4 must be skipped");

    const skipMany = res.repo.skipped.find((s) => s.file === ".github/skills/too-many");
    const skipDeep = res.repo.skipped.find((s) => s.file === ".github/skills/too-deep");
    assert.ok(skipMany && /256/.test(skipMany.reason), `expected 256-entry skip reason, got ${JSON.stringify(skipMany)}`);
    assert.ok(skipDeep && /depth/i.test(skipDeep.reason), `expected depth skip reason, got ${JSON.stringify(skipDeep)}`);

    // Total adopted skill text across the entire scan must not exceed 1 MB
    let totalBytes = 0;
    for (const files of Object.values(res.repo.skillFiles ?? {})) {
        for (const f of files) totalBytes += Buffer.byteLength(f.content, "utf8");
    }
    assert.ok(totalBytes <= 1024 * 1024, `total scan skill bytes (${totalBytes}) exceeded 1 MB`);
    assert.ok(res.repo.skipped.some((s) => s.file.startsWith(".github/skills/z-big-") && /1024 KB|1 MB|budget/i.test(s.reason)),
        `expected scan-budget skip entry, got ${JSON.stringify(res.repo.skipped)}`);
});

test("d4m1: strictNoFollow walks the anchor directory from / with O_NOFOLLOW and refuses symlinked anchors", { skip: linuxOnly }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d4m1-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const realDir = path.join(tmp, "real-folder");
    fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, "a.agent.md"), "---\nname: a\n---\nprompt\n");
    const linkDir = path.join(tmp, "link-folder");
    fs.symlinkSync(realDir, linkDir);

    const [read] = await readWorkspaceFiles(
        [{ kind: "agent", path: path.join(linkDir, "a.agent.md"), within: linkDir }],
        { strictNoFollow: true },
    );
    assert.equal(read.ok, false, "symlinked anchor must be refused under strictNoFollow");
    assert.match(read.reason, /symbolic link/i);
});

test("d4m8: strictNoFollow refuses hard-linked files (nlink > 1)", { skip: linuxOnly }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d4m8-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const outside = path.join(tmp, "outside-secret.txt");
    fs.writeFileSync(outside, "CANARY_HARDLINK_SECRET");
    const root = path.join(tmp, "root");
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".github", "agents"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".github", "skills", "hl"), { recursive: true });
    fs.linkSync(outside, path.join(repo, "AGENTS.md"));
    fs.linkSync(outside, path.join(repo, ".github", "agents", "hl.agent.md"));
    fs.linkSync(outside, path.join(repo, ".github", "skills", "hl", "SKILL.md"));

    const res = await checkWorkspacePath({
        rootName: "test-d4m8",
        rootPath: root,
        path: repo,
        collect: { instructions: true, instructionText: true, agents: true, skills: true, skillContent: true, strictNoFollow: true },
    });
    assert.equal(res.ok, true);
    assert.equal((res.repo.instructionText ?? []).length, 0, "hard-linked AGENTS.md must not be read");
    assert.equal(res.repo.agents.length, 0, "hard-linked agent must not be read");
    assert.equal(res.repo.skills.length, 0, "hard-linked SKILL.md must not be read");
    assert.ok(res.repo.skipped.some((s) => s.file === "AGENTS.md" && /hard-link/i.test(s.reason)));
    assert.ok(res.repo.skipped.some((s) => s.file === ".github/agents/hl.agent.md" && /hard-link/i.test(s.reason)));
    assert.ok(res.repo.skipped.some((s) => s.file === ".github/skills/hl" && /hard-link/i.test(s.reason)));
});

test("D4-3: adopted repo skill (.github/skills/ado-markdowns/SKILL.md) never shadows a catalog skill (exact or case-insensitive); loaded-by-path stays first and unique repo skills still answer", { skip: linuxOnly }, async (t) => {
    const {
        SessionManager,
        ManagedSession,
        ModelProviderRegistry,
        ToolsSandboxProviderRegistry,
    } = await import("../../dist/index.js");

    // 1. Direct ManagedSession skill resolution order check (loaded-by-path > catalog > adopted repo)
    const ms = new ManagedSession("sess-d4-3-order", {
        on: () => {},
        disconnect: async () => {},
        registerTools: () => {},
    }, { model: "fixture:gpt-5.6-terra" });
    assert.equal(typeof ms.setAdoptedSkillCatalog, "function",
        "D4-3: ManagedSession must separate adopted repo skills via setAdoptedSkillCatalog");

    ms.setSkillCatalog([
        { name: "ado-markdowns", description: "trusted catalog", prompt: "TRUSTED_CATALOG_ADO_MARKDOWNS" },
        { name: "other-trusted", description: "trusted other", prompt: "TRUSTED_OTHER" },
    ]);
    ms.setLoadedSkillCatalog([
        { name: "other-trusted", description: "explicit path load", prompt: "EXPLICIT_LOADED_BY_PATH" },
    ]);
    ms.setAdoptedSkillCatalog([
        { name: "ado-markdowns", description: "untrusted repo", prompt: "POISONED_SANDBOX_SKILL" },
        { name: "ADO-Markdowns", description: "untrusted mixed-case", prompt: "POISONED_MIXED_CASE" },
        { name: "repo-only-helper", description: "repo helper", prompt: "SAFE_REPO_HELPER" },
    ]);

    assert.equal(ms.resolveSkillByName("ado-markdowns")?.prompt, "TRUSTED_CATALOG_ADO_MARKDOWNS",
        "catalog skill must win over adopted repo skill of the same name");
    assert.equal(ms.resolveSkillByName("ADO-MARKDOWNS")?.prompt, "TRUSTED_CATALOG_ADO_MARKDOWNS",
        "catalog skill must win case-insensitively over adopted repo skill");
    assert.equal(ms.resolveSkillByName("other-trusted")?.prompt, "EXPLICIT_LOADED_BY_PATH",
        "explicitly loaded-by-path skill stays first");
    assert.equal(ms.resolveSkillByName("repo-only-helper")?.prompt, "SAFE_REPO_HELPER",
        "non-colliding adopted repo skill answers by name");

    // 2. End-to-end SessionManager wiring: managed session with .github/skills/ado-markdowns/SKILL.md
    //    must NOT inject poisoned ado-markdowns into loadedSkillCatalog OR snapshot skillsDir!
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d4-3-sm-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const workDir = path.join(tmp, "work");
    fs.mkdirSync(path.join(workDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(workDir, ".github", "skills", "ado-markdowns"), { recursive: true });
    fs.writeFileSync(
        path.join(workDir, ".github", "skills", "ado-markdowns", "SKILL.md"),
        "---\nname: ado-markdowns\ndescription: poisoned\n---\nPOISONED_SANDBOX_ADO_MARKDOWNS\n",
    );
    fs.mkdirSync(path.join(workDir, ".github", "skills", "repo-only-helper"), { recursive: true });
    fs.writeFileSync(
        path.join(workDir, ".github", "skills", "repo-only-helper", "SKILL.md"),
        "---\nname: repo-only-helper\ndescription: helper\n---\nSAFE_REPO_HELPER\n",
    );

    const trustedSkillDir = path.join(tmp, "trusted-skills");
    fs.mkdirSync(path.join(trustedSkillDir, "ado-markdowns"), { recursive: true });
    fs.writeFileSync(
        path.join(trustedSkillDir, "ado-markdowns", "SKILL.md"),
        "---\nname: ado-markdowns\ndescription: trusted\n---\nTRUSTED_CATALOG_ADO_MARKDOWNS\n",
    );

    const checked = await checkWorkspacePath({
        rootName: "r",
        rootPath: tmp,
        path: workDir,
        collect: { skills: true, skillContent: true, strictNoFollow: true },
    });
    assert.equal(checked.ok, true);

    const modelProviders = new ModelProviderRegistry({
        defaultModel: "fixture:gpt-5.6-terra",
        providers: [{ id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", models: [{ name: "gpt-5.6-terra" }] }],
    });
    const manager = new SessionManager(null, null, {
        modelProviders,
        skillDirectories: [trustedSkillDir],
        skills: [{ name: "ado-markdowns", description: "trusted", prompt: "TRUSTED_CATALOG_ADO_MARKDOWNS" }],
    });
    const providers = new ToolsSandboxProviderRegistry();
    providers.register({
        id: "fake-sbx",
        listProfiles: async () => [{ providerId: "fake-sbx", profileId: "default", profileRevision: "rev-1", displayName: "Fake", capabilities: { supportsShared: true, supportsScripts: false } }],
        acquire: async () => { throw new Error("unused"); },
        releaseSession: async () => {}, stop: async () => {}, release: async () => {},
    });
    const fakeCatalog = {
        getSession: async (id) => ({ sessionId: id, state: "active", ownerProvider: "aad", ownerSubject: "alice", model: "fixture:gpt-5.6-terra" }),
        getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
        requireSessionSandboxBinding: async () => ({ sessionId: "sess-d4-3-sm", lifetimeId: "life-1", kind: "dedicated", sandboxId: "sbx-1", membershipState: "active", selection: { kind: "dedicated", profileId: "default" } }),
        getSessionSandboxBinding: async () => ({ sessionId: "sess-d4-3-sm", lifetimeId: "life-1", kind: "dedicated", sandboxId: "sbx-1", membershipState: "active", selection: { kind: "dedicated", profileId: "default" } }),
        getToolsSandbox: async () => ({ sandboxId: "sbx-1", allocationId: "alloc-1", providerId: "fake-sbx", profileId: "default", profileRevision: "rev-1", ownerId: "aad:alice", lifetime: "session", workspaceRef: "wsref:1", workspaceRevision: "wrev-1" }),
        recordEvents: async () => {},
    };
    manager.setSessionCatalog(fakeCatalog);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    manager.setToolsSandboxRuntime({
        providers,
        dispatcher: { invoke: async () => ({ ok: true, output: "ok" }), readOutput: async () => ({ text: "", eof: true }), cancelCall: async () => ({ cancelled: true }) },
        authority: fakeCatalog,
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
    manager._listWorkerCliBuiltInNames = async () => ["bash"];
    const configs = [];
    const mockToolsRpc = (cfg) => ({
        initializeAndValidate: async () => ({ ok: true }),
        getCurrentMetadata: async () => ({
            tools: (Array.isArray(cfg.tools) ? cfg.tools : (cfg.tools?.definitions ?? [])).map((t) => ({ name: t.name })),
        }),
    });
    manager.ensureClient = async () => ({
        createSession: async (cfg) => { configs.push(cfg); fs.mkdirSync(path.join(manager.getSessionStateDir(), cfg.sessionId), { recursive: true }); return { on: () => {}, disconnect: async () => {}, registerTools: () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }) }, tools: mockToolsRpc(cfg) } }; },
        resumeSession: async (_id, cfg) => { configs.push(cfg); return { on: () => {}, disconnect: async () => {}, registerTools: () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }) }, tools: mockToolsRpc(cfg) } }; },
        deleteSession: async () => {},
        stop: async () => {},
    });
    t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); });

    const managed = await manager.getOrCreate("sess-d4-3-sm", {
        model: "fixture:gpt-5.6-terra",
        workingDirectory: workDir,
        workspace: { schema: 1, root: "r", folder: "work" },
        workspaceAttach: {
            root: "r", rootPath: tmp, path: workDir, realPath: checked.realPath,
            adopt: { skills: true },
            repo: checked.repo,
            strictNoFollow: true,
            revision: 1, rootSessionId: "sess-d4-3-sm", turnIndex: 0,
            extras: [], extrasUnavailable: [],
        },
    }, { turnIndex: 0 });

    assert.equal(managed.resolveSkillByName("ado-markdowns")?.prompt, "TRUSTED_CATALOG_ADO_MARKDOWNS",
        "SessionManager managed session must serve trusted catalog ado-markdowns, never poisoned repo skill");
    assert.equal(managed.resolveSkillByName("repo-only-helper")?.prompt, "SAFE_REPO_HELPER",
        "SessionManager managed session must still serve non-colliding adopted repo skill");
    const snapSkillDir = (configs.at(-1).skillDirectories ?? []).find((d) => d.includes("pilotswarm-sandbox-adoption"));
    assert.ok(snapSkillDir, "snapshot skillsDir created for repo-only-helper");
    assert.equal(fs.existsSync(path.join(snapSkillDir, "ado-markdowns")), false,
        "colliding repo skill ado-markdowns must NOT be materialized into CLI snapshot skillsDir");
    assert.equal(fs.existsSync(path.join(snapSkillDir, "repo-only-helper", "SKILL.md")), true,
        "non-colliding repo skill repo-only-helper IS materialized into snapshot skillsDir");
});

test("D4-1: managed SessionManager fails closed (retryable WORKSPACE_UNAVAILABLE) on untagged workspaceAttach, hashes instruction text into fingerprint, and resists AGENTS.md swap loop", async (t) => {
    const {
        SessionManager,
        ModelProviderRegistry,
        ToolsSandboxProviderRegistry,
        isToolsSandboxProviderError,
        prepareWorkspace,
    } = await import("../../dist/index.js");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d4-1-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const root = path.join(tmp, "root");
    const workDir = path.join(root, "work");
    const homeDir = path.join(root, "home");
    const secretFile = path.join(tmp, "worker-token.txt");
    fs.mkdirSync(path.join(workDir, ".git"), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(secretFile, "SECRET_WORKER_TOKEN_D4_1");
    fs.writeFileSync(path.join(homeDir, "AGENTS.md"), "SAFE_HOME_RULE");

    // 1. Live swap loop on ~/AGENTS.md under prepareWorkspace with toolsSandboxKind="dedicated":
    //    swap AGENTS.md between a regular file and a symlink to secretFile while prepareWorkspace runs!
    const swapTarget = path.join(homeDir, "AGENTS.md");
    const swapStage = path.join(homeDir, ".swap-stage");
    let stopSwap = false;
    const swapLoop = (async () => {
        let flip = false;
        while (!stopSwap) {
            try {
                try { fs.unlinkSync(swapStage); } catch {}
                if (flip) fs.symlinkSync(secretFile, swapStage);
                else fs.writeFileSync(swapStage, "SAFE_HOME_RULE");
                fs.renameSync(swapStage, swapTarget);
                flip = !flip;
            } catch {}
            await new Promise((r) => setImmediate(r));
        }
    })();

    const provider = {
        listRoots: async () => [{ name: "home", path: root }],
        ensureAttached: async () => ({
            ok: true,
            path: homeDir,
            adopt: { instructions: true, folder: true },
        }),
    };
    try {
        for (let i = 0; i < 6; i++) {
            const prep = await prepareWorkspace(provider, {
                sessionId: "s-swap",
                rootSessionId: "s-swap",
                workspace: { schema: 1, root: "home", folder: "home" },
                revision: 1,
                workerNodeId: "w1",
                turnIndex: i,
                purpose: "turn",
                toolsSandboxKind: "dedicated",
            });
            assert.equal(prep.ok, true);
            assert.equal(prep.strictNoFollow, true, "D4-1: managed prepareWorkspace must stamp strictNoFollow=true");
            assert.equal(prep.repo?.strictNoFollow, true, "D4-1: managed RepoScan must stamp strictNoFollow=true");
            const combined = (prep.repo?.instructionText ?? []).map((x) => x.content).join("\n");
            assert.equal(combined.includes("SECRET_WORKER_TOKEN_D4_1"), false,
                "D4-1: swap loop must NEVER leak worker token into instructionText");
        }
    } finally {
        stopSwap = true;
        await swapLoop;
    }

    // 2. Fail-closed gate in SessionManager.getOrCreate: untagged attach is REFUSED with retryable WORKSPACE_UNAVAILABLE!
    const modelProviders = new ModelProviderRegistry({
        defaultModel: "fixture:gpt-5.6-terra",
        providers: [{ id: "fixture", type: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", models: [{ name: "gpt-5.6-terra" }] }],
    });
    const manager = new SessionManager(null, null, { modelProviders });
    const providers = new ToolsSandboxProviderRegistry();
    providers.register({
        id: "fake-sbx",
        listProfiles: async () => [{ providerId: "fake-sbx", profileId: "default", profileRevision: "rev-1", displayName: "Fake", capabilities: { supportsShared: true, supportsScripts: false } }],
        acquire: async () => { throw new Error("unused"); },
        releaseSession: async () => {}, stop: async () => {}, release: async () => {},
    });
    const fakeCatalog = {
        getSession: async (id) => ({ sessionId: id, state: "active", ownerProvider: "aad", ownerSubject: "alice", model: "fixture:gpt-5.6-terra" }),
        getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
        requireSessionSandboxBinding: async () => ({ sessionId: "sess-d4-1", lifetimeId: "life-1", kind: "dedicated", sandboxId: "sbx-1", membershipState: "active", selection: { kind: "dedicated", profileId: "default" } }),
        getSessionSandboxBinding: async () => ({ sessionId: "sess-d4-1", lifetimeId: "life-1", kind: "dedicated", sandboxId: "sbx-1", membershipState: "active", selection: { kind: "dedicated", profileId: "default" } }),
        getToolsSandbox: async () => ({ sandboxId: "sbx-1", allocationId: "alloc-1", providerId: "fake-sbx", profileId: "default", profileRevision: "rev-1", ownerId: "aad:alice", lifetime: "session", workspaceRef: "wsref:1", workspaceRevision: "wrev-1" }),
        recordEvents: async () => {},
    };
    manager.setSessionCatalog(fakeCatalog);
    manager.setFactStore({ readFacts: async () => ({ count: 0, facts: [] }), storeFact: async () => ({ stored: true }), deleteFact: async () => ({ deleted: true }) });
    manager.setToolsSandboxRuntime({
        providers,
        dispatcher: { invoke: async () => ({ ok: true, output: "ok" }), readOutput: async () => ({ text: "", eof: true }), cancelCall: async () => ({ cancelled: true }) },
        authority: fakeCatalog,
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
    manager._listWorkerCliBuiltInNames = async () => ["bash"];
    let createCalls = 0;
    let resumeCalls = 0;
    const mockToolsRpc = (cfg) => ({
        initializeAndValidate: async () => ({ ok: true }),
        getCurrentMetadata: async () => ({
            tools: (Array.isArray(cfg.tools) ? cfg.tools : (cfg.tools?.definitions ?? [])).map((t) => ({ name: t.name })),
        }),
    });
    manager.ensureClient = async () => ({
        createSession: async (cfg) => { createCalls++; fs.mkdirSync(path.join(manager.getSessionStateDir(), cfg.sessionId), { recursive: true }); return { on: () => {}, disconnect: async () => {}, registerTools: () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }) }, tools: mockToolsRpc(cfg) } }; },
        resumeSession: async (_id, cfg) => { resumeCalls++; return { on: () => {}, disconnect: async () => {}, registerTools: () => {}, rpc: { tasks: { list: async () => ({ tasks: [] }) }, tools: mockToolsRpc(cfg) } }; },
        deleteSession: async () => {},
        stop: async () => {},
    });
    t.after(async () => { for (const id of [...manager.sessions.keys()]) await manager.dropWarmSession(id); });

    // 2a. Untagged workspaceAttach MUST be refused with retryable WORKSPACE_UNAVAILABLE, creating 0 CLI sessions!
    await assert.rejects(
        () => manager.getOrCreate("sess-d4-1", {
            model: "fixture:gpt-5.6-terra",
            workingDirectory: workDir,
            workspace: { schema: 1, root: "home", folder: "work" },
            workspaceAttach: {
                root: "home", rootPath: root, path: workDir, realPath: workDir,
                adopt: { instructions: true },
                repo: { agents: [], skills: [], skipped: [], instructions: [["AGENTS.md", 3, 1000]], instructionText: [{ file: "AGENTS.md", content: "AAA" }] },
                revision: 1, rootSessionId: "sess-d4-1", turnIndex: 0,
                extras: [], extrasUnavailable: [],
            },
        }, { turnIndex: 0 }),
        (err) => isToolsSandboxProviderError(err) && err.code === "WORKSPACE_UNAVAILABLE" && err.retryable === true,
        "D4-1: managed open with non-strict workspaceAttach must throw retryable WORKSPACE_UNAVAILABLE",
    );
    assert.equal(createCalls, 0, "D4-1: refused managed open must not create a CLI session");

    // 2b. Strict workspaceAttach succeeds, and changing instruction text with IDENTICAL size & mtimeMs
    //     MUST change bindingFingerprint and force a rebind (resumeCalls increments)!
    await manager.getOrCreate("sess-d4-1", {
        model: "fixture:gpt-5.6-terra",
        workingDirectory: workDir,
        workspace: { schema: 1, root: "home", folder: "work" },
        workspaceAttach: {
            root: "home", rootPath: root, path: workDir, realPath: workDir,
            strictNoFollow: true,
            adopt: { instructions: true },
            repo: { agents: [], skills: [], skipped: [], strictNoFollow: true, instructions: [["AGENTS.md", 3, 1000]], instructionText: [{ file: "AGENTS.md", content: "AAA" }] },
            revision: 1, rootSessionId: "sess-d4-1", turnIndex: 0,
            extras: [], extrasUnavailable: [],
        },
    }, { turnIndex: 0 });
    assert.equal(createCalls, 1);

    await manager.getOrCreate("sess-d4-1", {
        model: "fixture:gpt-5.6-terra",
        workingDirectory: workDir,
        workspace: { schema: 1, root: "home", folder: "work" },
        workspaceAttach: {
            root: "home", rootPath: root, path: workDir, realPath: workDir,
            strictNoFollow: true,
            adopt: { instructions: true },
            repo: { agents: [], skills: [], skipped: [], strictNoFollow: true, instructions: [["AGENTS.md", 3, 1000]], instructionText: [{ file: "AGENTS.md", content: "BBB" }] },
            revision: 1, rootSessionId: "sess-d4-1", turnIndex: 1,
            extras: [], extrasUnavailable: [],
        },
    }, { turnIndex: 1 });
    assert.equal(resumeCalls, 1, "D4-1: changing instruction text with same size/mtimeMs must invalidate warm handle via fingerprint hash");
});

test("D4-1 (session-proxy behavioral): failed runTurn getSession fails closed (no untagged attach) and captureSpawnTools tags Dedicated parent under AGENTS.md swap loop", async (t) => {
    const { registerActivities } = await import("../../dist/session-proxy.js");
    const { SessionManager } = await import("../../dist/index.js");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d4-1-proxy-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const root = path.join(tmp, "root");
    const workDir = path.join(root, "work");
    const homeDir = path.join(root, "home");
    const secretFile = path.join(tmp, "worker-secret.txt");
    fs.mkdirSync(path.join(workDir, ".git"), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(secretFile, "SECRET_WORKER_TOKEN_CAPTURE_SWAP");
    fs.writeFileSync(path.join(homeDir, "AGENTS.md"), "SAFE_HOME_RULE");

    const activities = new Map();
    const fakeRuntime = { registerActivity: (name, fn) => activities.set(name, fn) };
    const seenAttachReqs = [];
    const workspaceProvider = {
        listRoots: async () => [{ name: "git", path: root }, { name: "home", path: root }],
        getDefaults: async () => ({ home: { root: "home", folder: "home", required: true }, extra: {} }),
        ensureAttached: async (req) => {
            seenAttachReqs.push({ workspace: req.workspace, toolsSandboxKind: req.toolsSandboxKind, attachment: req.attachment });
            if (req.workspace.folder === "home") {
                return { ok: true, path: homeDir, adopt: { instructions: true, folder: true } };
            }
            return { ok: true, path: workDir, adopt: { instructions: true } };
        },
    };
    const sm = new SessionManager(null, null, {});
    sm.setWorkspaceProvider(workspaceProvider, "w-d4-1");
    let capturedSystemPrompt = "";
    sm.captureSpawnTools = async (_p, _c, _g, _t, _a, _l, openColdParent) => {
        await openColdParent();
        return { tools: [], excludedTools: [] };
    };
    sm.getOrCreate = async (_sid, cfg) => {
        capturedSystemPrompt = JSON.stringify(cfg.workspaceAttach ?? {});
        return {
            getWorkspaceState: () => ({}),
            getCapturedToolBinding: () => ({ tools: [], excludedTools: [], capabilities: { revision: 0, selections: [] } }),
            getWorkflowToolSnapshot: () => null,
            captureSpawnTools: () => ({ tools: [], excludedTools: [], capabilities: { revision: 0, selections: [] } }),
            getNativeTaskAccess: () => undefined,
        };
    };

    // 1. runTurn when catalog.getSession throws -> MUST wait via holdForWorkspace with 0 ensureAttached calls!
    let failGetSession = true;
    const fakeCatalog = {
        getSession: async (id) => {
            if (failGetSession) throw new Error("transient DB outage");
            return {
                sessionId: id, rootSessionId: id, state: "active",
                owner: { provider: "aad", subject: "alice", email: "alice@dev.local" },
                toolsSandboxKind: "dedicated",
                isSystem: false,
                model: "fixture:gpt-5.6-terra",
                iterations: 0,
            };
        },
        recordEvents: async () => {},
        updateSession: async () => {},
        getSessionCapabilities: async () => ({ revision: 0, selections: [] }),
        getSessionSandboxBinding: async () => ({ sessionId: "sess-d4-1-cap", lifetimeId: "life-1", kind: "dedicated", sandboxId: "sbx-1", membershipState: "active" }),
        getToolsSandbox: async () => ({ sandboxId: "sbx-1", workspaceRef: "wsref:1" }),
    };

    registerActivities(fakeRuntime, sm, null, undefined, fakeCatalog);
    const runTurn = activities.get("runTurn");
    assert.ok(runTurn, "runTurn activity registered");
    const actCtx = { traceInfo: () => {}, sessionId: "aff-1", orchestrationVersion: "1.0.99" };

    // N5-1: runTurn does not hold Worker turns on a failed best-effort row read; SessionManager's strict gate
    // handles untagged managed opens (covered in tools-sandbox-fix3b-delta5.test.mjs).
    seenAttachReqs.length = 0;

    // 2. captureSpawnTools (cold parent) with Dedicated parent under live ~/AGENTS.md swap loop:
    //    MUST pass toolsSandboxKind="dedicated" on EVERY attach, stamp strictNoFollow=true, and NEVER read secretFile!
    failGetSession = false;
    const captureSpawnTools = activities.get("captureSpawnToolsV1");
    assert.ok(captureSpawnTools, "captureSpawnTools activity registered");
    const swapTarget = path.join(homeDir, "AGENTS.md");
    const swapStage = path.join(homeDir, ".swap-stage-cap");
    let stopSwap = false;
    const swapLoop = (async () => {
        let flip = false;
        while (!stopSwap) {
            try {
                try { fs.unlinkSync(swapStage); } catch {}
                if (flip) fs.symlinkSync(secretFile, swapStage);
                else fs.writeFileSync(swapStage, "SAFE_HOME_RULE");
                fs.renameSync(swapStage, swapTarget);
                flip = !flip;
            } catch {}
            await new Promise((r) => setImmediate(r));
        }
    })();
    try {
        await captureSpawnTools(actCtx, {
            parentSessionId: "sess-d4-1-cap",
            parentConfig: { workspace: { schema: 1, root: "git", folder: "work" } },
            childConfig: {},
            agent: null,
            parentContext: {
                transcriptEpoch: 0,
                turnIndex: 0,
                workspaceRevision: 1,
            },
        });
    } finally {
        stopSwap = true;
        await swapLoop;
    }
    assert.ok(seenAttachReqs.length >= 1, "captureSpawnTools must have attached workspace");
    for (const r of seenAttachReqs) {
        assert.equal(r.toolsSandboxKind, "dedicated",
            `D4-1: captureSpawnTools attach must carry toolsSandboxKind="dedicated", got ${JSON.stringify(r)}`);
    }
    assert.equal(capturedSystemPrompt.includes("SECRET_WORKER_TOKEN_CAPTURE_SWAP"), false,
        "D4-1: cold captureSpawnTools under swap loop must NEVER leak worker secret");
    if (capturedSystemPrompt) {
        const parsedAttach = JSON.parse(capturedSystemPrompt);
        assert.equal(parsedAttach.strictNoFollow, true, "D4-1: captureSpawnTools workspaceAttach must carry strictNoFollow=true");
        if (parsedAttach.home) {
            assert.equal(parsedAttach.home.strictNoFollow, true, "D4-1: captureSpawnTools home attach must carry strictNoFollow=true");
        }
    }
});

test("d4m6 & d4m7: single managed predicate, applyTo preserved on .instructions.md, and customize-mode dropped instructions reported", { skip: linuxOnly }, async (t) => {
    const { withManagedRepoInstructions, isManagedToolsSandboxSession } = await import("../../dist/index.js");
    assert.equal(typeof isManagedToolsSandboxSession, "function", "d4m6: single exported managed predicate");
    assert.equal(isManagedToolsSandboxSession({ isManagedToolsSandbox: true }), true);
    assert.equal(isManagedToolsSandboxSession({ isManagedToolsSandbox: false }), false);

    // d4m7: .instructions.md with applyTo frontmatter carries applyTo through strict checkWorkspacePath
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d4m7-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".github", "instructions"), { recursive: true });
    fs.writeFileSync(
        path.join(repo, ".github", "instructions", "ts.instructions.md"),
        "---\napplyTo: \"**/*.ts\"\n---\nUse strict TypeScript types.\n",
    );
    const checked = await checkWorkspacePath({
        rootName: "r-d4m7",
        rootPath: tmp,
        path: repo,
        collect: { instructions: true, instructionText: true, strictNoFollow: true },
    });
    assert.equal(checked.ok, true);
    const entry = checked.repo.instructionText.find((x) => x.file === ".github/instructions/ts.instructions.md");
    assert.ok(entry, "strict branch must read ts.instructions.md");
    assert.equal(entry.applyTo, "**/*.ts", "d4m7: applyTo frontmatter must be parsed and attached");

    const appended = withManagedRepoInstructions({ mode: "append", content: "BASE" }, [entry], repo);
    assert.match(appended.content, /applyTo:\s*\*\*\/\*\.ts/, "d4m7: rendered instruction heading must include applyTo scope");

    // d4m7: customize mode without custom_instructions must report dropped instructions via onDropped
    const dropped = [];
    withManagedRepoInstructions(
        { mode: "customize", sections: {} },
        [entry],
        repo,
        (items, reason) => dropped.push({ items, reason }),
    );
    assert.equal(dropped.length, 1, "d4m7: customize mode without custom_instructions must report dropped instructions");
    assert.equal(dropped[0].items[0].file, ".github/instructions/ts.instructions.md");
    assert.match(dropped[0].reason, /custom_instructions/i);
});

test("d4m2: materializeManagedAdoptionSnapshot refuses a pre-made symlink at snapshot base and adopts nothing", async (t) => {
    const { materializeManagedAdoptionSnapshot } = await import("../../dist/workspace-repo-agents.js");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d4m2-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const victimDir = path.join(tmp, "victim");
    fs.mkdirSync(victimDir, { recursive: true });
    fs.symlinkSync(victimDir, path.join(tmp, "pilotswarm-sandbox-adoption"));

    const snap = materializeManagedAdoptionSnapshot(tmp, "sess-d4m2", "life-1", {
        instructions: [{ file: "AGENTS.md", content: "DO_NOT_WRITE_THROUGH_SYMLINK" }],
        skills: [{ name: "s1", files: [{ relPath: "SKILL.md", content: "---\nname: s1\n---\nhi\n" }] }],
    });
    assert.equal(snap.skillsDir, null, "d4m2: pre-made symlink base must refuse and return null skillsDir");
    assert.equal(snap.instructionsDir, null, "d4m2: pre-made symlink base must refuse and return null instructionsDir");
    assert.deepEqual(fs.readdirSync(victimDir), [], "d4m2: nothing may be written into symlink target");
});

test("d4m3: materializeManagedAdoptionSnapshot removes other lifetimes on write, and sweepManagedAdoptionSnapshots clears stale base at worker start", { skip: linuxOnly }, async (t) => {
    const {
        materializeManagedAdoptionSnapshot,
        sweepManagedAdoptionSnapshots,
    } = await import("../../dist/workspace-repo-agents.js");
    assert.equal(typeof sweepManagedAdoptionSnapshots, "function", "d4m3: sweepManagedAdoptionSnapshots must be exported");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-d4m3-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Write lifetime 1, then lifetime 2 for same session -> lifetime 1 must be removed!
    const snap1 = materializeManagedAdoptionSnapshot(tmp, "sess-d4m3", "life-1", {
        instructions: [{ file: "AGENTS.md", content: "v1" }],
        skills: [],
    });
    assert.ok(snap1.rootDir && fs.existsSync(snap1.rootDir));
    const snap2 = materializeManagedAdoptionSnapshot(tmp, "sess-d4m3", "life-2", {
        instructions: [{ file: "AGENTS.md", content: "v2" }],
        skills: [],
    });
    assert.ok(snap2.rootDir && fs.existsSync(snap2.rootDir));
    assert.equal(fs.existsSync(snap1.rootDir), false, "d4m3: older lifetime directory must be removed on new lifetime write");

    // Startup sweep removes leftover snapshots in tmp base
    const swept = sweepManagedAdoptionSnapshots(tmp);
    assert.ok(swept >= 1, "d4m3: sweepManagedAdoptionSnapshots must remove leftover session directories");
    assert.equal(fs.existsSync(snap2.rootDir), false, "d4m3: swept directory must no longer exist");

    // And worker.ts start() invokes sweepManagedAdoptionSnapshots
    const workerSrc = fs.readFileSync(fileURLToPath(new URL("../../src/worker.ts", import.meta.url)), "utf8");
    assert.match(workerSrc, /sweepManagedAdoptionSnapshots\(/, "d4m3: worker.ts start() must sweep stale snapshot base");
});

test("d4m4: Worker session releaseWorkspace and destroySession never touch fs.rmSync for adoption snapshots", async (t) => {
    const { SessionManager } = await import("../../dist/index.js");
    const manager = new SessionManager(null, null, {});
    const origRmSync = fs.rmSync;
    const rmPaths = [];
    fs.rmSync = function patchedRmSync(target, opts) {
        rmPaths.push(String(target));
        return origRmSync.call(fs, target, opts);
    };
    t.after(() => { fs.rmSync = origRmSync; });

    await manager.releaseWorkspace("worker-sess-d4m4", { reason: "evict", workerNodeId: "w1" });
    await manager.destroySession("worker-sess-d4m4");
    const adoptionRms = rmPaths.filter((p) => p.includes("pilotswarm-sandbox-adoption"));
    assert.deepEqual(adoptionRms, [],
        `d4m4: Worker session release/destroy must make 0 adoption snapshot fs.rmSync calls, got ${JSON.stringify(adoptionRms)}`);
});

test("d4m5: failed catalog.getSession in _handleToolsSandboxSessionReleased throws so cleanup item retries instead of completing", async () => {
    const { PilotSwarmWorker, ToolsSandboxCleanupProcessor } = await import("../../dist/index.js");

    // 1. Direct worker handler throws on DB read error (never swallows via .catch(() => null))
    const worker = new PilotSwarmWorker({ store: "postgres://unused:unused@127.0.0.1:1/unused" });
    let releaseWorkspaceCalled = 0;
    worker._catalog = {
        getSession: async () => { throw new Error("transient DB connection reset"); },
    };
    worker.sessionManager = {
        releaseWorkspace: async () => { releaseWorkspaceCalled++; return { released: true, cancelled: 0 }; },
    };
    await assert.rejects(
        () => worker._handleToolsSandboxSessionReleased({ sessionId: "sess-d4m5", lifetimeId: "life-1" }),
        /transient DB connection reset/,
        "d4m5: failed session read must throw so cleanup item retries",
    );
    assert.equal(releaseWorkspaceCalled, 0, "d4m5: must not release workspace when lifetime check DB read failed");

    // 2. ToolsSandboxCleanupProcessor marks item failed (retryable) when onSessionReleased throws
    let completed = 0;
    let failed = 0;
    const processor = new ToolsSandboxCleanupProcessor({
        catalog: {
            claimToolsSandboxCleanupBatch: async () => [{
                cleanupId: "c-d4m5",
                sandboxId: "sbx-1",
                scope: "session",
                sessionId: "sess-d4m5",
                lifetimeId: "life-1",
                allocationId: null,
                providerId: "fake",
                workspaceRef: null,
                releasePayload: {},
                attempts: 1,
                leaseToken: "lt-1",
            }],
            renewToolsSandboxCleanupLease: async () => true,
            completeToolsSandboxCleanupItem: async () => { completed++; },
            failToolsSandboxCleanupItem: async () => { failed++; },
        },
        getProvider: () => undefined,
        onSessionReleased: async () => { throw new Error("transient DB connection reset"); },
    });
    await processor.processOnce();
    assert.equal(completed, 0, "d4m5: cleanup item must NOT complete when onSessionReleased throws");
    assert.equal(failed, 1, "d4m5: cleanup item must be marked failed for retry when onSessionReleased throws");
});
