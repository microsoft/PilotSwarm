/**
 * Regression tests for issue #569: `load_skill` by name and `cap1.` skill
 * references return the skill folder so sessions can reach supporting files
 * alongside SKILL.md, while omitting the folder for sessions that cannot read
 * the worker disk and preserving user-scope isolation.
 *
 * Run: node --test packages/sdk/test/unit/load-skill-folder.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PilotSwarmWorker } from "../../dist/worker.js";
import { SessionManager, agentOwnerKey } from "../../dist/session-manager.js";
import { ManagedSession } from "../../dist/managed-session.js";
import { CapabilityCatalog, capabilityRef, ownedAndStaticCapabilityInventory } from "../../dist/capability-catalog.js";
import * as skillsMod from "../../dist/skills.js";

const ALICE = { provider: "oidc", subject: "alice" };
const BOB = { provider: "oidc", subject: "bob" };

function writeFile(root, rel, content) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return target;
}

function makeSkillPlugin(root, pkgName, skillName, body, refContent) {
    const dir = path.join(root, pkgName);
    writeFile(dir, "plugin.json", JSON.stringify({ name: pkgName, version: "1.0.0" }));
    writeFile(dir, `skills/${skillName}/SKILL.md`, [
        "---",
        `name: ${skillName}`,
        `description: Guide for ${skillName}`,
        "---",
        "",
        body,
    ].join("\n"));
    if (refContent !== undefined) {
        writeFile(dir, `skills/${skillName}/references/guide.md`, refContent);
    }
    return dir;
}

function extractSkillFolder(resultText) {
    const match = /\(Skill folder: (.+?)\. Relative paths in this skill start there\./.exec(resultText);
    return match ? match[1] : null;
}

test("U1: load_skill description allows re-reading the current skill folder without matching /path/", () => {
    const plain = ManagedSession.systemToolDefs({}).find((t) => t.name === "load_skill");
    const withWs = ManagedSession.systemToolDefs({ workspaceTools: true }).find((t) => t.name === "load_skill");
    assert.ok(plain, "load_skill declared");
    assert.match(plain.description, /except to get the current skill folder/i);
    assert.doesNotMatch(plain.description, /path/, "plain description must keep workspace-loads L6 invariant");
    assert.match(withWs.description, /except to get the current skill folder/i);
});

test("U2: formatLoadSkillResult appends the exact folder note only when dir is set and readable", () => {
    assert.equal(typeof skillsMod.formatLoadSkillResult, "function", "formatLoadSkillResult must be exported");
    const skill = {
        name: "deploy-check",
        description: "Verify deploy readiness.",
        prompt: "Read references/guide.md before starting.",
        dir: "/cache/ops-kit@1.0.0.abcdef123456/skills/deploy-check",
    };
    const withDir = skillsMod.formatLoadSkillResult(skill);
    assert.equal(
        withDir,
        "[SKILL: deploy-check]\nVerify deploy readiness.\n\nRead references/guide.md before starting.\n\n"
        + "(Skill folder: /cache/ops-kit@1.0.0.abcdef123456/skills/deploy-check. Relative paths in this skill start there. "
        + "The folder can change when the package is updated or the session moves to another worker. "
        + "Call load_skill again for the current path; do not store it.)",
    );

    const suppressed = skillsMod.formatLoadSkillResult(skill, { includeSkillDir: false });
    assert.equal(suppressed, "[SKILL: deploy-check]\nVerify deploy readiness.\n\nRead references/guide.md before starting.");

    const noDir = skillsMod.formatLoadSkillResult({ name: "inline", description: "", prompt: "BODY" });
    assert.equal(noDir, "[SKILL: inline]\nBODY");

    const blankDir = skillsMod.formatLoadSkillResult({ name: "inline", description: "", prompt: "BODY", dir: "   " });
    assert.equal(blankDir, "[SKILL: inline]\nBODY");
});

test("U3: sessionCanReadWorkerDisk evaluates excludedTools and allowlists accurately", () => {
    assert.equal(typeof skillsMod.sessionCanReadWorkerDisk, "function", "sessionCanReadWorkerDisk must be exported");
    const canRead = skillsMod.sessionCanReadWorkerDisk;

    assert.equal(canRead(undefined), true);
    assert.equal(canRead({}), true);
    assert.equal(canRead({ excludedTools: ["task", "web_fetch"] }), true);
    assert.equal(canRead({ excludedTools: ["view"] }), true, "bash and other disk tools remain available");
    assert.equal(canRead({ workflowToolLimit: ["load_skill", "view"] }), true);
    assert.equal(canRead({ workflowToolLimit: ["load_skill", "builtin:bash"] }), true);
    assert.equal(canRead({ availableTools: ["builtin:*"] }), true);

    assert.equal(canRead({ excludedTools: ["*"] }), false);
    assert.equal(canRead({ excludedTools: ["builtin:*"] }), false);
    assert.equal(canRead({ excludedTools: [...skillsMod.WORKER_DISK_READ_TOOLS] }), false);
    assert.equal(canRead({ excludedTools: skillsMod.WORKER_DISK_READ_TOOLS.map((t) => `builtin:${t}`) }), false);
    assert.equal(canRead({ workflowToolLimit: [] }), false);
    assert.equal(canRead({ workflowToolLimit: ["load_skill", "read_facts"] }), false);
    assert.equal(canRead({ availableTools: ["load_skill", "custom:view"] }), false);
    assert.equal(canRead({ workflowToolLimit: ["load_skill", "view"], excludedTools: ["view"] }), false);
    assert.equal(canRead({ workflowToolLimit: ["load_skill", "view"], excludedTools: ["builtin:view"] }), false);
});

test("U4: deployment plugin dirs and inline skillDirectories carry dir to Base V2 catalog and cap1. load, never search/index", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-skill-dir-u4-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const pluginDir = makeSkillPlugin(root, "deploy-kit", "deploy-check", "Read references/guide.md", "PLUGIN_GUIDE_TEXT");
    const inlineSkillsDir = path.join(root, "inline-skills");
    writeFile(inlineSkillsDir, "inline-check/SKILL.md", "---\nname: inline-check\ndescription: Inline check\n---\n\nSee references/guide.md\n");
    writeFile(inlineSkillsDir, "inline-check/references/guide.md", "INLINE_GUIDE_TEXT");

    const worker = new PilotSwarmWorker({
        sessionStateDir: path.join(root, "state"),
        disableManagementAgents: true,
        pluginDirs: [pluginDir],
        skillDirectories: [inlineSkillsDir],
        workerNodeId: "test-skill-dir-u4",
    });
    t.after(() => worker.sessionManager.shutdown());

    const sources = worker._getCapabilitySources();
    const inventory = ownedAndStaticCapabilityInventory(sources, ALICE);
    assert.ok(!JSON.stringify(inventory).includes(pluginDir), "prompt inventory must not include dir paths");
    assert.ok(!JSON.stringify(inventory).includes(inlineSkillsDir), "prompt inventory must not include inline dir paths");

    const capCatalog = new CapabilityCatalog(() => worker._getCapabilitySources());
    const search = await capCatalog.search(ALICE, "s-u4", { query: "check", kinds: ["skill"], sources: ["static"], limit: 20 });
    assert.ok(!JSON.stringify(search).includes(pluginDir), "search_capabilities must not expose dir");
    assert.ok(!JSON.stringify(search).includes(inlineSkillsDir), "search_capabilities must not expose inline dir");

    worker.sessionManager.sessionConfigs.set("s-u4", { baseAgentPolicy: { version: "v2" } });
    const v2Catalog = await worker.sessionManager._skillCatalogForSession("s-u4", ALICE);
    const deployEntry = v2Catalog.find((s) => s.name === "deploy-check");
    const inlineEntry = v2Catalog.find((s) => s.name === "inline-check");
    assert.equal(deployEntry?.dir, path.join(pluginDir, "skills", "deploy-check"));
    assert.equal(inlineEntry?.dir, path.join(inlineSkillsDir, "inline-check"));

    const deployHit = search.capabilities.find((c) => c.name === "deploy-check");
    const inlineHit = search.capabilities.find((c) => c.name === "inline-check");
    const loadedDeploy = await capCatalog.load(ALICE, "s-u4", deployHit.ref, "skill");
    const loadedInline = await capCatalog.load(ALICE, "s-u4", inlineHit.ref, "skill");
    assert.equal(loadedDeploy.dir, path.join(pluginDir, "skills", "deploy-check"));
    assert.equal(loadedDeploy.notice, skillsMod.SKILL_FOLDER_CAPABILITY_NOTICE);
    assert.equal(fs.readFileSync(path.join(loadedDeploy.dir, "references/guide.md"), "utf8"), "PLUGIN_GUIDE_TEXT");
    assert.equal(loadedInline.dir, path.join(inlineSkillsDir, "inline-check"));
    assert.equal(fs.readFileSync(path.join(loadedInline.dir, "references/guide.md"), "utf8"), "INLINE_GUIDE_TEXT");
});

test("U5: CapabilityCatalog.load omits dir and notice when includeSkillDir is false; curated skills and agents stay unchanged", async () => {
    const dir = "/tmp/fake-skill-dir";
    const sources = [{
        id: "static:test",
        name: "test-kit",
        source: "static",
        revision: "rev-1",
        scope: "shared",
        artifacts: [
            { kind: "skill", name: "disk-skill", description: "Disk skill", body: "BODY", dir },
            { kind: "agent", name: "helper-agent", description: "Helper", body: "AGENT_BODY" },
        ],
        tools: new Map(),
        mcpServers: {},
    }];
    const curatedFact = {
        scopeKey: "shared:skills/curated-one",
        key: "skills/curated-one",
        shared: true,
        etag: 3,
        deletedAt: null,
        value: { name: "curated-one", description: "Curated", instructions: "CURATED_BODY" },
    };
    const factStore = {
        capabilities: { search: true },
        async readFacts() { return { count: 1, facts: [curatedFact] }; },
    };
    const catalog = new CapabilityCatalog(() => sources, factStore);
    const skillRef = capabilityRef("static:test", "rev-1", "skill", "skill:0:disk-skill");
    const agentRef = capabilityRef("static:test", "rev-1", "agent", "agent:1:helper-agent");
    const curatedRef = capabilityRef("curated:shared:skills/curated-one", "3", "skill", "skills/curated-one");

    const allowed = await catalog.load(ALICE, "s1", skillRef, "skill", { includeSkillDir: true });
    assert.equal(allowed.dir, dir);
    assert.equal(allowed.notice, skillsMod.SKILL_FOLDER_CAPABILITY_NOTICE);

    const restricted = await catalog.load(ALICE, "s1", skillRef, "skill", { includeSkillDir: false });
    assert.equal("dir" in restricted, false);
    assert.equal("notice" in restricted, false);
    assert.equal(restricted.body, "BODY");

    const agent = await catalog.load(ALICE, "s1", agentRef, "agent", { includeSkillDir: false });
    assert.match(agent.notice, /helper-agent/);
    assert.equal("dir" in agent, false);

    const curated = await catalog.load(ALICE, "s1", curatedRef, "skill", { includeSkillDir: true });
    assert.equal(curated.source, "curated");
    assert.equal("dir" in curated, false);
    assert.equal("notice" in curated, false);
});

test("U6: user-scope package skill folder is visible only to its owner across V1, V2, and cap1. load", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-skill-dir-u6-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const alicePkg = makeSkillPlugin(root, "alice-kit", "alice-private", "Read references/guide.md", "ALICE_PRIVATE_REF");
    const worker = new PilotSwarmWorker({
        sessionStateDir: path.join(root, "state"),
        disableManagementAgents: true,
        workerNodeId: "test-skill-dir-u6",
    });
    t.after(() => worker.sessionManager.shutdown());

    worker._packageDirOwners = new Map([
        [path.resolve(alicePkg), { packageId: "pkg-alice", revision: "rev-alice-1", scope: "user", owner: ALICE }],
    ]);
    worker._resetLoadedPluginState();
    worker.config.pluginDirs = [alicePkg];
    worker._loadPlugins();

    const viewers = {
        "s-alice-v2": ALICE,
        "s-alice-v1": ALICE,
        "s-bob-v2": BOB,
        "s-bob-v1": BOB,
        "s-system": { provider: "oidc", subject: "system", isSystemPrincipal: true },
        "s-orphan": null,
    };
    worker.sessionManager._resolveInspectViewer = async (sid) => viewers[sid] ?? null;

    worker.sessionManager.sessionConfigs.set("s-alice-v2", { baseAgentPolicy: { version: "v2" } });
    worker.sessionManager.sessionConfigs.set("s-alice-v1", { baseAgentPolicy: { version: "v1" } });
    worker.sessionManager.sessionConfigs.set("s-bob-v2", { baseAgentPolicy: { version: "v2" } });
    worker.sessionManager.sessionConfigs.set("s-bob-v1", { baseAgentPolicy: { version: "v1" } });
    worker.sessionManager.sessionConfigs.set("s-system", { baseAgentPolicy: { version: "v2" } });
    worker.sessionManager.sessionConfigs.set("s-orphan", { baseAgentPolicy: { version: "v2" } });

    const expectedDir = path.join(alicePkg, "skills", "alice-private");
    const aliceV2 = (await worker.sessionManager._skillCatalogForSession("s-alice-v2", ALICE)).find((s) => s.name === "alice-private");
    const aliceV1 = (await worker.sessionManager._skillCatalogForSession("s-alice-v1")).find((s) => s.name === "alice-private");
    assert.equal(aliceV2?.dir, expectedDir);
    assert.equal(aliceV1?.dir, expectedDir);

    for (const [sid, owner] of [["s-bob-v2", BOB], ["s-bob-v1", BOB], ["s-system", null], ["s-orphan", null]]) {
        const list = await worker.sessionManager._skillCatalogForSession(sid, owner);
        assert.equal(list.find((s) => s.name === "alice-private"), undefined, `${sid} must not see alice-private`);
    }

    const capCatalog = new CapabilityCatalog(() => worker._getCapabilitySources());
    const aliceHit = (await capCatalog.search(ALICE, "s-alice-v2", { query: "alice-private", kinds: ["skill"] })).capabilities
        .find((c) => c.name === "alice-private");
    assert.ok(aliceHit, "Alice finds her skill");
    const loaded = await capCatalog.load(ALICE, "s-alice-v2", aliceHit.ref, "skill");
    assert.equal(loaded.dir, expectedDir);
    assert.equal(fs.readFileSync(path.join(loaded.dir, "references/guide.md"), "utf8"), "ALICE_PRIVATE_REF");

    await assert.rejects(capCatalog.load(BOB, "s-bob-v2", aliceHit.ref, "skill"), /unavailable|inaccessible/i);
    await assert.rejects(capCatalog.load(null, "s-orphan", aliceHit.ref, "skill"), /unavailable|inaccessible/i);
});

test("U7: ManagedSession load_skill handler returns readable folder for name and cap1., and omits it when disk tools are blocked", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-skill-dir-u7-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const skillDir = path.join(root, "skills", "deploy-check");
    writeFile(skillDir, "SKILL.md", "---\nname: deploy-check\ndescription: Deploy checks\n---\n\nOpen references/guide.md.\n");
    writeFile(skillDir, "references/guide.md", "DEPLOYMENT_REF_CONTENT");

    const capSources = [{
        id: "static:deploy",
        name: "deploy",
        source: "static",
        revision: "rev-u7",
        scope: "shared",
        artifacts: [{ kind: "skill", name: "deploy-check", description: "Deploy checks", body: "Open references/guide.md.", dir: skillDir }],
        tools: new Map(),
        mcpServers: {},
    }];
    const capCatalog = new CapabilityCatalog(() => capSources);
    const capRef = capabilityRef("static:deploy", "rev-u7", "skill", "skill:0:deploy-check");

    const buildLoadSkill = (configOverrides = {}) => {
        const fakeCopilot = { sessionId: "s-u7", rpc: { tasks: { list: async () => ({ tasks: [] }) } } };
        const session = new ManagedSession("s-u7", fakeCopilot, {
            model: "test:model",
            capabilityServices: {
                search: async () => ({ capabilities: [], coverage: {} }),
                load: async (ref, kind) => capCatalog.load(ALICE, "s-u7", ref, kind),
                list: async () => ({ revision: 0, selections: [] }),
                use: async () => ({ changed: false, revision: 0 }),
            },
            ...configOverrides,
        });
        session.setSkillCatalog([{ name: "deploy-check", description: "Deploy checks", prompt: "Open references/guide.md.", dir: skillDir }]);
        const tools = session.buildToolHandlers({ pendingActions: [], queuedActions: [], session: fakeCopilot, waitThreshold: 30 });
        return tools.find((tool) => tool.name === "load_skill");
    };

    const allowedTool = buildLoadSkill();
    const byName = await allowedTool.handler({ name: "deploy-check" });
    const returnedDir = extractSkillFolder(byName);
    assert.equal(returnedDir, skillDir);
    assert.equal(fs.readFileSync(path.join(returnedDir, "references/guide.md"), "utf8"), "DEPLOYMENT_REF_CONTENT");

    const byRef = JSON.parse(await allowedTool.handler({ name: capRef }));
    assert.equal(byRef.dir, skillDir);
    assert.equal(byRef.notice, skillsMod.SKILL_FOLDER_CAPABILITY_NOTICE);
    assert.equal(fs.readFileSync(path.join(byRef.dir, "references/guide.md"), "utf8"), "DEPLOYMENT_REF_CONTENT");

    for (const restrictedConfig of [
        { excludedTools: ["builtin:*"] },
        { workflowToolLimit: ["load_skill", "read_facts"] },
        { canReadWorkerDisk: false },
    ]) {
        const restrictedTool = buildLoadSkill(restrictedConfig);
        const restrictedByName = await restrictedTool.handler({ name: "deploy-check" });
        assert.equal(extractSkillFolder(restrictedByName), null, `no folder footer for ${JSON.stringify(restrictedConfig)}`);
        assert.ok(!restrictedByName.includes(skillDir));
        assert.match(restrictedByName, /Open references\/guide\.md\./);

        const restrictedByRef = JSON.parse(await restrictedTool.handler({ name: capRef }));
        assert.equal("dir" in restrictedByRef, false, `no dir in cap1. result for ${JSON.stringify(restrictedConfig)}`);
        assert.equal("notice" in restrictedByRef, false, `no folder notice in cap1. result for ${JSON.stringify(restrictedConfig)}`);
        assert.equal(restrictedByRef.body, "Open references/guide.md.");
    }
});

test("U8: composeDeclaredSkillsPrompt is opt-in for folder notes, loadSkillsSync sorts deterministically, and workers match byte-for-byte", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-skill-dir-u8-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const unnormalizedDir = path.join(root, "skills", "deploy-check", ".", "");
    const resolvedDir = path.resolve(unnormalizedDir);

    // Default call preserves legacy public SDK output (no folder line unless opted in).
    const defaultComposed = skillsMod.composeDeclaredSkillsPrompt(
        "You are Deploy Runner.",
        ["deploy-check"],
        [{ name: "deploy-check", description: "Deploy checks", prompt: "Read references/guide.md.", toolNames: [], dir: unnormalizedDir }],
    );
    assert.equal(defaultComposed.prompt, "You are Deploy Runner.\n\n[PRELOADED SKILL: deploy-check]\nRead references/guide.md.");

    // Opt-in includeSkillDir appends normalized Skill folder note.
    const optedIn = skillsMod.composeDeclaredSkillsPrompt(
        "You are Deploy Runner.",
        ["deploy-check"],
        [{ name: "deploy-check", description: "Deploy checks", prompt: "Read references/guide.md.", toolNames: [], dir: unnormalizedDir }],
        { includeSkillDir: true },
    );
    assert.equal(
        optedIn.prompt,
        "You are Deploy Runner.\n\n[PRELOADED SKILL: deploy-check]\nRead references/guide.md.\n\n"
        + skillsMod.formatSkillFolderNote(resolvedDir),
    );

    const missingDir = skillsMod.composeDeclaredSkillsPrompt(
        "You are Deploy Runner.",
        ["deploy-check"],
        [{ name: "deploy-check", description: "Deploy checks", prompt: "Read references/guide.md.", toolNames: [], dir: "" }],
        { includeSkillDir: true },
    );
    assert.equal(missingDir.prompt, "You are Deploy Runner.\n\n[PRELOADED SKILL: deploy-check]\nRead references/guide.md.");

    // Deterministic sorted order in loadSkillsSync, including duplicate frontmatter names.
    const dupSkillsDir = path.join(root, "dup-skills");
    writeFile(dupSkillsDir, "z-dir/SKILL.md", "---\nname: dup-skill\ndescription: Z copy\n---\nZ_BODY\n");
    writeFile(dupSkillsDir, "z-dir/references/guide.md", "Z_GUIDE");
    writeFile(dupSkillsDir, "a-dir/SKILL.md", "---\nname: dup-skill\ndescription: A copy\n---\nA_BODY\n");
    writeFile(dupSkillsDir, "a-dir/references/guide.md", "A_GUIDE");
    writeFile(dupSkillsDir, "m-dir/SKILL.md", "---\nname: mid-skill\ndescription: M copy\n---\nM_BODY\n");
    const loadedSorted = skillsMod.loadSkillsSync(dupSkillsDir);
    assert.deepEqual(loadedSorted.map((s) => path.basename(s.dir)), ["a-dir", "m-dir", "z-dir"]);
    assert.equal(loadedSorted.find((s) => path.basename(s.dir) === "m-dir").hasSupportingFiles, false);
    assert.equal(loadedSorted.find((s) => path.basename(s.dir) === "z-dir").hasSupportingFiles, true);
    const dupComposed = skillsMod.composeDeclaredSkillsPrompt("Agent", ["dup-skill"], loadedSorted, { includeSkillDir: true });
    assert.equal(extractSkillFolder(dupComposed.prompt), path.join(dupSkillsDir, "z-dir"), "sorted last-wins is deterministic");
    assert.match(dupComposed.prompt, /Z_BODY/);

    // Two independent workers loading the same plugin dir produce byte-identical prompts.
    const pluginDir = makeSkillPlugin(root, "shared-ops", "ops-check", "Read references/guide.md.", "SHARED_OPS_REF");
    writeFile(pluginDir, "agents/ops-runner.agent.md", [
        "---",
        "name: ops-runner",
        "description: Runs ops checks",
        "schemaVersion: 1",
        "version: 1.0.0",
        "skills:",
        "  - ops-check",
        "---",
        "Run ops checks carefully.",
    ].join("\n"));

    const workerA = new PilotSwarmWorker({
        sessionStateDir: path.join(root, "worker-a-state"),
        disableManagementAgents: true,
        pluginDirs: [pluginDir],
        workerNodeId: "worker-a",
    });
    const workerB = new PilotSwarmWorker({
        sessionStateDir: path.join(root, "worker-b-state"),
        disableManagementAgents: true,
        pluginDirs: [pluginDir],
        workerNodeId: "worker-b",
    });
    t.after(() => workerA.sessionManager.shutdown());
    t.after(() => workerB.sessionManager.shutdown());

    const copyA = workerA._agentPromptLookup["ops-runner"];
    const copyB = workerB._agentPromptLookup["ops-runner"];
    assert.equal(copyA.prompt, copyB.prompt, "V1 preloaded prompt must match across workers");
    assert.equal(copyA.baseV2Prompt, copyB.baseV2Prompt, "V2 preloaded prompt must match across workers");
    const folder = extractSkillFolder(copyA.baseV2Prompt);
    assert.equal(folder, path.join(pluginDir, "skills", "ops-check"));
    assert.equal(fs.readFileSync(path.join(folder, "references/guide.md"), "utf8"), "SHARED_OPS_REF");
});

test("U9: SessionManager._buildLastInstructionsSection omits folders when restricted and never falls back to V1 foreign skills on V2", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-skill-dir-u9-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const pluginDir = makeSkillPlugin(root, "ops-plugin", "ops-check", "Read references/guide.md.", "U9_REF_TEXT");
    writeFile(pluginDir, "agents/ops-runner.agent.md", [
        "---",
        "name: ops-runner",
        "description: Ops runner",
        "schemaVersion: 1",
        "version: 1.0.0",
        "skills:",
        "  - ops-check",
        "---",
        "Follow ops-check.",
    ].join("\n"));
    // Deployment agent declaring a skill shipped only by another publisher's shared package.
    writeFile(pluginDir, "agents/foreign-decl.agent.md", [
        "---",
        "name: foreign-decl",
        "description: Declares foreign-only skill",
        "schemaVersion: 1",
        "version: 1.0.0",
        "skills:",
        "  - foreign-only-skill",
        "---",
        "DEPLOYMENT_AGENT_BASE_ONLY",
    ].join("\n"));
    const foreignPkg = makeSkillPlugin(root, "bob-shared-kit", "foreign-only-skill", "FOREIGN_SHARED_BODY_SECRET", "FOREIGN_REF");

    const worker = new PilotSwarmWorker({
        sessionStateDir: path.join(root, "state"),
        disableManagementAgents: true,
        workerNodeId: "test-skill-dir-u9",
    });
    t.after(() => worker.sessionManager.shutdown());

    worker._packageDirOwners = new Map([
        [path.resolve(foreignPkg), { packageId: "pkg-bob-shared", revision: "rev-bob-1", scope: "shared", owner: BOB }],
    ]);
    worker._resetLoadedPluginState();
    worker.config.pluginDirs = [pluginDir, foreignPkg];
    worker._loadPlugins();

    const copy = worker._agentPromptLookup["ops-runner"];
    const expectedDir = path.join(pluginDir, "skills", "ops-check");

    for (const version of ["v2", "v1"]) {
        const readableCfg = { baseAgentPolicy: { version }, boundAgentName: "ops-runner", canReadWorkerDisk: true };
        worker.sessionManager.sessionConfigs.set(`s-read-${version}`, readableCfg);
        const readableSection = worker.sessionManager._buildLastInstructionsSection(`s-read-${version}`, readableCfg, copy);
        const readableText = await readableSection.action("");
        assert.equal(extractSkillFolder(readableText), expectedDir, `${version} readable session gets skill folder`);

        const blockedCfg = { baseAgentPolicy: { version }, boundAgentName: "ops-runner", canReadWorkerDisk: false };
        worker.sessionManager.sessionConfigs.set(`s-block-${version}`, blockedCfg);
        const blockedSection = worker.sessionManager._buildLastInstructionsSection(`s-block-${version}`, blockedCfg, copy);
        const blockedText = await blockedSection.action("");
        assert.equal(extractSkillFolder(blockedText), null, `${version} disk-blocked session omits skill folder`);
        assert.ok(!blockedText.includes(expectedDir), `${version} disk-blocked session omits path`);
        assert.match(blockedText, /\[PRELOADED SKILL: ops-check\]/);
        assert.match(blockedText, /Read references\/guide\.md\./);
    }

    // Critical V2 isolation: disk-restricted Base V2 session must NOT fall back to V1 promptWithoutSkillDirs
    // containing another publisher's shared skill body.
    const foreignDeclCopy = worker._agentPromptLookup["foreign-decl"];
    assert.match(foreignDeclCopy.prompt, /FOREIGN_SHARED_BODY_SECRET/, "V1 keeps foreign shared composition");
    assert.doesNotMatch(foreignDeclCopy.baseV2Prompt, /FOREIGN_SHARED_BODY_SECRET/, "V2 excludes foreign shared skill");

    const blockedV2Cfg = { baseAgentPolicy: { version: "v2" }, boundAgentName: "foreign-decl", canReadWorkerDisk: false };
    worker.sessionManager.sessionConfigs.set("s-v2-blocked-foreign", blockedV2Cfg);
    const blockedV2Text = await worker.sessionManager._buildLastInstructionsSection("s-v2-blocked-foreign", blockedV2Cfg, foreignDeclCopy).action("");
    assert.match(blockedV2Text, /DEPLOYMENT_AGENT_BASE_ONLY/);
    assert.doesNotMatch(blockedV2Text, /FOREIGN_SHARED_BODY_SECRET/, "restricted V2 must never fall back to V1 prompt with foreign skill");
    assert.equal(extractSkillFolder(blockedV2Text), null);
});

test("U10: static capability source revisions exclude skill dir and stay identical across directory paths", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-skill-dir-u10-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const pluginA = makeSkillPlugin(path.join(root, "loc-a"), "ops-kit", "deploy-check", "Read references/guide.md.", "GUIDE");
    const pluginB = makeSkillPlugin(path.join(root, "loc-b"), "ops-kit", "deploy-check", "Read references/guide.md.", "GUIDE");
    const inlineA = path.join(root, "inline-a");
    const inlineB = path.join(root, "inline-b");
    writeFile(inlineA, "inline-check/SKILL.md", "---\nname: inline-check\ndescription: Inline\n---\nINLINE_BODY\n");
    writeFile(inlineA, "inline-check/references/guide.md", "INLINE_GUIDE");
    writeFile(inlineB, "inline-check/SKILL.md", "---\nname: inline-check\ndescription: Inline\n---\nINLINE_BODY\n");
    writeFile(inlineB, "inline-check/references/guide.md", "INLINE_GUIDE");

    const workerA = new PilotSwarmWorker({
        sessionStateDir: path.join(root, "state-a"),
        disableManagementAgents: true,
        pluginDirs: [pluginA],
        skillDirectories: [inlineA],
        workerNodeId: "worker-a",
    });
    const workerB = new PilotSwarmWorker({
        sessionStateDir: path.join(root, "state-b"),
        disableManagementAgents: true,
        pluginDirs: [pluginB],
        skillDirectories: [inlineB],
        workerNodeId: "worker-b",
    });
    t.after(() => workerA.sessionManager.shutdown());
    t.after(() => workerB.sessionManager.shutdown());

    const findByName = (worker, name) => worker._getCapabilitySources().find((s) => s.name === name);
    const pluginSrcA = findByName(workerA, "ops-kit");
    const pluginSrcB = findByName(workerB, "ops-kit");
    assert.ok(pluginSrcA && pluginSrcB);
    assert.equal(pluginSrcA.revision, pluginSrcB.revision, "static plugin revision must not depend on directory path");
    assert.notEqual(pluginSrcA.artifacts[0].dir, pluginSrcB.artifacts[0].dir, "each worker keeps its own absolute skill dir");

    const inlineSrcA = findByName(workerA, "Deployment configuration");
    const inlineSrcB = findByName(workerB, "Deployment configuration");
    assert.ok(inlineSrcA && inlineSrcB);
    assert.equal(inlineSrcA.revision, inlineSrcB.revision, "static inline skillDirectories revision must not depend on directory path");
    assert.notEqual(inlineSrcA.artifacts[0].dir, inlineSrcB.artifacts[0].dir);
});

test("U11: SKILL.md-only skills omit the folder note and keep bundled 20 KiB workflow skills under Copilot CLI's inline cap", async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-skill-dir-u11-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const soloPlugin = makeSkillPlugin(root, "solo-kit", "solo-skill", "No extra files here.");
    writeFile(soloPlugin, "skills/solo-skill/tools.json", JSON.stringify({ tools: [] }));
    const worker = new PilotSwarmWorker({
        sessionStateDir: path.join(root, "state"),
        disableManagementAgents: true,
        pluginDirs: [soloPlugin],
        workerNodeId: "test-skill-dir-u11",
    });
    t.after(() => worker.sessionManager.shutdown());

    worker.sessionManager.sessionConfigs.set("s-u11", { baseAgentPolicy: { version: "v2" } });
    const v2Catalog = await worker.sessionManager._skillCatalogForSession("s-u11", ALICE);
    const solo = v2Catalog.find((s) => s.name === "solo-skill");
    assert.ok(solo);
    assert.equal(solo.dir, undefined, "SKILL.md + tools.json only omits dir from V2 catalog");
    assert.equal(extractSkillFolder(skillsMod.formatLoadSkillResult(solo)), null);

    // Bundled 20 KiB workflow skills must stay <= 20,480 bytes (no spill to /tmp in Copilot CLI).
    for (const name of ["workflow-authoring", "workflow-reference", "workflow-tools"]) {
        const entry = v2Catalog.find((s) => s.name === name);
        assert.ok(entry, `${name} is in V2 catalog`);
        const formatted = skillsMod.formatLoadSkillResult(entry);
        assert.equal(extractSkillFolder(formatted), null, `${name} has no supporting files`);
        assert.ok(Buffer.byteLength(formatted, "utf8") <= 20 * 1024, `${name} result exceeds 20 KiB (${Buffer.byteLength(formatted, "utf8")} bytes)`);
    }
});
