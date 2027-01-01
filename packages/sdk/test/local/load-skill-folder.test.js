/**
 * Integration tests for issue #569: `load_skill` by name and `cap1.` skill
 * references return the skill folder for published packages (convention and
 * manifest mode), deployment skill directories, and package version updates,
 * while enforcing user-scope isolation and disk-access restrictions.
 *
 * Run: ./scripts/run-tests.sh test/local/load-skill-folder.test.js
 */

import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { useSuiteEnv } from "../helpers/local-env.js";
import { createCatalog } from "../helpers/cms-helpers.js";
import { withClient } from "../helpers/local-workers.js";
import { FilesystemArtifactStore, publishAgentPackageDir } from "../../src/index.ts";
import { SKILL_FOLDER_CAPABILITY_NOTICE } from "../../src/skills.ts";
import { rootBinding } from "../helpers/identity-root-src.js";

const getEnv = useSuiteEnv(import.meta.url);
const ALICE = { provider: "test", subject: "alice-issue-569", email: null, displayName: "Alice" };
const BOB = { provider: "test", subject: "bob-issue-569", email: null, displayName: "Bob" };

function write(root, relative, content) {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
}

function extractSkillFolder(resultText) {
    const match = /\(Skill folder: (.+?)\. Relative paths in this skill start there\./.exec(resultText);
    return match ? match[1] : null;
}

function getLoadSkillTool(managedSession) {
    const tools = managedSession.buildToolHandlers({
        pendingActions: [],
        queuedActions: [],
        session: managedSession.copilotSession,
        waitThreshold: 30,
    });
    const tool = tools.find((candidate) => candidate.name === "load_skill");
    if (!tool) throw new Error("load_skill tool not found in turn handlers");
    return tool;
}

async function seedFixtureProvider(catalog, baseDir) {
    const modelProvidersPath = path.join(baseDir, `model-providers-569-${randomUUID().slice(0, 8)}.json`);
    fs.writeFileSync(modelProvidersPath, JSON.stringify({
        providers: [{
            id: "fixture-openai-type",
            type: "openai",
            baseUrl: "https://example.invalid/v1",
            models: [{ name: "fixture-model" }],
        }],
    }));
    await catalog.providers.createProvider({
        name: "fixture-provider",
        typeId: "fixture-openai-type",
        class: "shared",
        secretRef: { apiKey: "fixture-key" },
    }, null, true);
    await catalog.providers.setClusterDefault({
        provider: "fixture-provider",
        model: "fixture-provider:fixture-model",
        reasoning: null,
        context: null,
    }, true);
    return modelProvidersPath;
}

function stubCopilotClient(worker, sessionStateDir) {
    const open = (config) => {
        fs.mkdirSync(path.join(sessionStateDir, config.sessionId), { recursive: true });
        return {
            sessionId: config.sessionId,
            disconnect: vi.fn(async () => {}),
            registerTools: vi.fn(),
            rpc: { tasks: { list: vi.fn(async () => ({ tasks: [] })) } },
        };
    };
    worker.sessionManager.ensureClient = async () => ({
        createSession: async (config) => open(config),
        resumeSession: async (_id, config) => open(config),
        deleteSession: async () => {},
    });
}

describe("issue #569: load_skill returns the skill folder", () => {
    it("publishes convention and manifest packages, loads by name and cap1., reads references/guide.md, and refreshes after update", { timeout: 180_000 }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const artifactStore = new FilesystemArtifactStore(path.join(path.dirname(env.sessionStateDir), "artifacts"));
        const convPkgDir = path.join(env.baseDir, "ops-guide-kit-v1");
        const convPkgV2Dir = path.join(env.baseDir, "ops-guide-kit-v2");
        const manifestPkgDir = path.join(env.baseDir, "manifest-guide-kit");

        write(convPkgDir, "plugin.json", JSON.stringify({
            name: "ops-guide-kit",
            version: "1.0.0",
            description: "Operations guide package",
        }));
        write(convPkgDir, "skills/ops-guide/SKILL.md", [
            "---",
            "name: ops-guide",
            "description: Operations guide with reference file",
            "---",
            "",
            "Read references/guide.md before acting.",
        ].join("\n"));
        write(convPkgDir, "skills/ops-guide/references/guide.md", "OPS_GUIDE_V1_CONTENT");

        write(convPkgV2Dir, "plugin.json", JSON.stringify({
            name: "ops-guide-kit",
            version: "1.1.0",
            description: "Operations guide package v2",
        }));
        write(convPkgV2Dir, "skills/ops-guide/SKILL.md", [
            "---",
            "name: ops-guide",
            "description: Operations guide with reference file v2",
            "---",
            "",
            "Read references/guide.md (v2) before acting.",
        ].join("\n"));
        write(convPkgV2Dir, "skills/ops-guide/references/guide.md", "OPS_GUIDE_V2_CONTENT");

        write(manifestPkgDir, "plugin.json", JSON.stringify({
            name: "manifest-guide-kit",
            version: "1.0.0",
            description: "Manifest-mode skill package",
            skills: ["kb/manifest-guide"],
        }));
        write(manifestPkgDir, "kb/manifest-guide/SKILL.md", [
            "---",
            "name: manifest-guide",
            "description: Manifest skill with reference file",
            "---",
            "",
            "Consult references/guide.md.",
        ].join("\n"));
        write(manifestPkgDir, "kb/manifest-guide/references/guide.md", "MANIFEST_GUIDE_CONTENT");

        try {
            const modelProvidersPath = await seedFixtureProvider(catalog, env.baseDir);
            await publishAgentPackageDir({ catalog, artifactStore }, {
                dir: convPkgDir, scope: "shared", owner: ALICE, createdBy: "alice-test", isAdmin: false,
            });
            await publishAgentPackageDir({ catalog, artifactStore }, {
                dir: manifestPkgDir, scope: "shared", owner: ALICE, createdBy: "alice-test", isAdmin: false,
            });

            await withClient(env, {
                workerNodeId: `issue-569-pkg-${env.runId}`,
                worker: {
                    nativeSubagents: "sync",
                    modelProvidersPath,
                    agentPackages: {
                        cacheDir: path.join(env.baseDir, "agent-package-cache"),
                        refreshIntervalMs: 0,
                    },
                },
                client: { modelProvidersPath },
            }, async (_client, worker) => {
                stubCopilotClient(worker, env.sessionStateDir);
                const sessionId = randomUUID();
                await catalog.createSession(sessionId, { owner: ALICE, model: "fixture-provider:fixture-model", ...rootBinding() });
                const managed = await worker.sessionManager.getOrCreate(sessionId, {
                    model: "fixture-provider:fixture-model",
                }, { turnIndex: 0 });
                expect(managed.config.baseAgentPolicy.version).toBe("v2");
                const loadSkill = getLoadSkillTool(managed);

                // I1: Convention-mode published package by name
                const convResult = await loadSkill.handler({ name: "ops-guide" });
                const convDir = extractSkillFolder(convResult);
                expect(convDir, `expected Skill folder note in: ${convResult}`).toBeTruthy();
                expect(path.isAbsolute(convDir)).toBe(true);
                expect(fs.readFileSync(path.join(convDir, "references/guide.md"), "utf8")).toBe("OPS_GUIDE_V1_CONTENT");
                expect(convResult).toContain("Call load_skill again for the current path; do not store it.");

                // I1: Manifest-mode published package by name
                const manifestResult = await loadSkill.handler({ name: "manifest-guide" });
                const manifestDir = extractSkillFolder(manifestResult);
                expect(manifestDir, `expected Skill folder note in: ${manifestResult}`).toBeTruthy();
                expect(fs.readFileSync(path.join(manifestDir, "references/guide.md"), "utf8")).toBe("MANIFEST_GUIDE_CONTENT");

                // I1: cap1. reference returns the same dir and notice
                const found = await managed.config.capabilityServices.search({
                    query: "ops-guide", kinds: ["skill"], sources: ["published"], limit: 10,
                });
                const hit = found.capabilities.find((entry) => entry.name === "ops-guide");
                expect(hit).toBeTruthy();
                const byRef = JSON.parse(await loadSkill.handler({ name: hit.ref }));
                expect(byRef.dir).toBe(convDir);
                expect(byRef.notice).toBe(SKILL_FOLDER_CAPABILITY_NOTICE);
                expect(fs.readFileSync(path.join(byRef.dir, "references/guide.md"), "utf8")).toBe("OPS_GUIDE_V1_CONTENT");

                // I4: Restricted sessions without worker disk tools get no folder path
                const excludedSessionId = randomUUID();
                await catalog.createSession(excludedSessionId, { owner: ALICE, model: "fixture-provider:fixture-model", ...rootBinding() });
                const excludedManaged = await worker.sessionManager.getOrCreate(excludedSessionId, {
                    model: "fixture-provider:fixture-model",
                    excludedTools: ["builtin:*"],
                }, { turnIndex: 0 });
                const excludedLoadSkill = getLoadSkillTool(excludedManaged);
                const excludedByName = await excludedLoadSkill.handler({ name: "ops-guide" });
                expect(extractSkillFolder(excludedByName)).toBeNull();
                expect(excludedByName).not.toContain(convDir);
                expect(excludedByName).toContain("Read references/guide.md before acting.");
                const excludedByRef = JSON.parse(await excludedLoadSkill.handler({ name: hit.ref }));
                expect("dir" in excludedByRef).toBe(false);
                expect("notice" in excludedByRef).toBe(false);

                const limitedSessionId = randomUUID();
                await catalog.createSession(limitedSessionId, { owner: ALICE, model: "fixture-provider:fixture-model", ...rootBinding() });
                const limitedManaged = await worker.sessionManager.getOrCreate(limitedSessionId, {
                    model: "fixture-provider:fixture-model",
                    workflowToolLimit: ["load_skill", "read_facts"],
                }, { turnIndex: 0 });
                const limitedLoadSkill = getLoadSkillTool(limitedManaged);
                const limitedByName = await limitedLoadSkill.handler({ name: "ops-guide" });
                expect(extractSkillFolder(limitedByName)).toBeNull();
                const limitedByRef = JSON.parse(await limitedLoadSkill.handler({ name: hit.ref }));
                expect("dir" in limitedByRef).toBe(false);
                expect("notice" in limitedByRef).toBe(false);

                // I5: Republish v1.1.0, refresh worker, and call load_skill again on the same warm session
                await publishAgentPackageDir({ catalog, artifactStore }, {
                    dir: convPkgV2Dir, scope: "shared", owner: ALICE, createdBy: "alice-test", isAdmin: false,
                });
                await worker.refreshAgentPackages({ force: true });
                const warmManaged = await worker.sessionManager.getOrCreate(sessionId, {
                    model: "fixture-provider:fixture-model",
                }, { turnIndex: 1 });
                const refreshedLoadSkill = getLoadSkillTool(warmManaged);
                const convV2Result = await refreshedLoadSkill.handler({ name: "ops-guide" });
                const convV2Dir = extractSkillFolder(convV2Result);
                expect(convV2Dir).toBeTruthy();
                expect(convV2Dir).not.toBe(convDir);
                expect(fs.readFileSync(path.join(convV2Dir, "references/guide.md"), "utf8")).toBe("OPS_GUIDE_V2_CONTENT");
            });
        } finally {
            await catalog.close();
        }
    });

    it("loads deployment skill directories (pluginDirs and inline skillDirectories) and enforces user-scope isolation", { timeout: 180_000 }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const artifactStore = new FilesystemArtifactStore(path.join(path.dirname(env.sessionStateDir), "artifacts"));

        const deploymentPluginDir = path.join(env.baseDir, "deployment-plugin");
        write(deploymentPluginDir, "plugin.json", JSON.stringify({ name: "deployment-plugin", version: "1.0.0" }));
        write(deploymentPluginDir, "skills/deploy-guide/SKILL.md", [
            "---",
            "name: deploy-guide",
            "description: Deployment plugin skill",
            "---",
            "",
            "Check references/guide.md.",
        ].join("\n"));
        write(deploymentPluginDir, "skills/deploy-guide/references/guide.md", "DEPLOYMENT_PLUGIN_GUIDE");

        const inlineSkillsDir = path.join(env.baseDir, "inline-deployment-skills");
        write(inlineSkillsDir, "inline-guide/SKILL.md", [
            "---",
            "name: inline-guide",
            "description: Inline deployment skill",
            "---",
            "",
            "Check references/guide.md.",
        ].join("\n"));
        write(inlineSkillsDir, "inline-guide/references/guide.md", "INLINE_DEPLOYMENT_GUIDE");

        const alicePrivatePkg = path.join(env.baseDir, "alice-private-kit");
        write(alicePrivatePkg, "plugin.json", JSON.stringify({
            name: "alice-private-kit",
            version: "1.0.0",
            description: "Alice private package",
        }));
        write(alicePrivatePkg, "skills/alice-guide/SKILL.md", [
            "---",
            "name: alice-guide",
            "description: Alice private guide",
            "---",
            "",
            "Open references/secret.md.",
        ].join("\n"));
        write(alicePrivatePkg, "skills/alice-guide/references/secret.md", "ALICE_ONLY_SECRET_REFERENCE");

        try {
            const modelProvidersPath = await seedFixtureProvider(catalog, env.baseDir);
            await publishAgentPackageDir({ catalog, artifactStore }, {
                dir: alicePrivatePkg, scope: "user", owner: ALICE, createdBy: "alice-test", isAdmin: false,
            });

            await withClient(env, {
                workerNodeId: `issue-569-deploy-${env.runId}`,
                worker: {
                    nativeSubagents: "sync",
                    modelProvidersPath,
                    pluginDirs: [deploymentPluginDir],
                    skillDirectories: [inlineSkillsDir],
                    agentPackages: {
                        cacheDir: path.join(env.baseDir, "agent-package-cache-deploy"),
                        refreshIntervalMs: 0,
                    },
                },
                client: { modelProvidersPath },
            }, async (_client, worker) => {
                stubCopilotClient(worker, env.sessionStateDir);

                // I2: Deployment plugin dir + inline skillDirectories
                const aliceSessionId = randomUUID();
                await catalog.createSession(aliceSessionId, { owner: ALICE, model: "fixture-provider:fixture-model", ...rootBinding() });
                const aliceManaged = await worker.sessionManager.getOrCreate(aliceSessionId, {
                    model: "fixture-provider:fixture-model",
                }, { turnIndex: 0 });
                const aliceLoadSkill = getLoadSkillTool(aliceManaged);

                const deployResult = await aliceLoadSkill.handler({ name: "deploy-guide" });
                const deployDir = extractSkillFolder(deployResult);
                expect(deployDir).toBe(path.join(deploymentPluginDir, "skills", "deploy-guide"));
                expect(fs.readFileSync(path.join(deployDir, "references/guide.md"), "utf8")).toBe("DEPLOYMENT_PLUGIN_GUIDE");

                const inlineResult = await aliceLoadSkill.handler({ name: "inline-guide" });
                const inlineDir = extractSkillFolder(inlineResult);
                expect(inlineDir).toBe(path.join(inlineSkillsDir, "inline-guide"));
                expect(fs.readFileSync(path.join(inlineDir, "references/guide.md"), "utf8")).toBe("INLINE_DEPLOYMENT_GUIDE");

                // I3: Alice loads her user-scope package skill and reads its reference file
                const alicePrivateResult = await aliceLoadSkill.handler({ name: "alice-guide" });
                const alicePrivateDir = extractSkillFolder(alicePrivateResult);
                expect(alicePrivateDir).toBeTruthy();
                expect(fs.readFileSync(path.join(alicePrivateDir, "references/secret.md"), "utf8")).toBe("ALICE_ONLY_SECRET_REFERENCE");

                const aliceSearch = await aliceManaged.config.capabilityServices.search({
                    query: "alice-guide", kinds: ["skill"], sources: ["published"], limit: 10,
                });
                const aliceHit = aliceSearch.capabilities.find((entry) => entry.name === "alice-guide");
                expect(aliceHit).toBeTruthy();

                // I3: Bob cannot load Alice's user-scope skill or get its folder path
                const bobSessionId = randomUUID();
                await catalog.createSession(bobSessionId, { owner: BOB, model: "fixture-provider:fixture-model", ...rootBinding() });
                const bobManaged = await worker.sessionManager.getOrCreate(bobSessionId, {
                    model: "fixture-provider:fixture-model",
                }, { turnIndex: 0 });
                const bobLoadSkill = getLoadSkillTool(bobManaged);

                const bobByName = await bobLoadSkill.handler({ name: "alice-guide" });
                expect(bobByName).toMatch(/^Error: no skill named "alice-guide"/);
                expect(bobByName).not.toContain(alicePrivateDir);
                expect(bobByName).not.toContain("Open references/secret.md.");

                const bobByRef = await bobLoadSkill.handler({ name: aliceHit.ref });
                expect(String(typeof bobByRef === "string" ? bobByRef : JSON.stringify(bobByRef))).toMatch(/unavailable|inaccessible/i);
                expect(String(typeof bobByRef === "string" ? bobByRef : JSON.stringify(bobByRef))).not.toContain(alicePrivateDir);
            });
        } finally {
            await catalog.close();
        }
    });

    it("I6: preloaded agent skills include the folder in rendered prompts, match across workers, and omit it when disk access is blocked", { timeout: 180_000 }, async () => {
        const env = getEnv();
        const catalog = await createCatalog(env);
        const artifactStore = new FilesystemArtifactStore(path.join(path.dirname(env.sessionStateDir), "artifacts"));

        const pkgDir = path.join(env.baseDir, "preloaded-ops-kit");
        write(pkgDir, "plugin.json", JSON.stringify({
            name: "preloaded-ops-kit",
            version: "1.0.0",
            description: "Package with agent declaring a skill",
        }));
        write(pkgDir, "skills/preloaded-guide/SKILL.md", [
            "---",
            "name: preloaded-guide",
            "description: Preloaded guide with reference file",
            "---",
            "",
            "Always read references/guide.md.",
        ].join("\n"));
        write(pkgDir, "skills/preloaded-guide/references/guide.md", "PRELOADED_PACKAGE_GUIDE_CONTENT");
        write(pkgDir, "agents/preloaded-runner.agent.md", [
            "---",
            "name: preloaded-runner",
            "description: Runner agent with preloaded skill",
            "schemaVersion: 1",
            "version: 1.0.0",
            "skills:",
            "  - preloaded-guide",
            "---",
            "",
            "Execute preloaded-guide steps.",
        ].join("\n"));

        const deployPluginDir = path.join(env.baseDir, "deploy-preloaded-plugin");
        write(deployPluginDir, "plugin.json", JSON.stringify({ name: "deploy-preloaded-plugin", version: "1.0.0" }));
        write(deployPluginDir, "skills/deploy-preloaded-skill/SKILL.md", [
            "---",
            "name: deploy-preloaded-skill",
            "description: Deployment preloaded skill",
            "---",
            "",
            "Read references/guide.md for deployment steps.",
        ].join("\n"));
        write(deployPluginDir, "skills/deploy-preloaded-skill/references/guide.md", "DEPLOY_PRELOADED_GUIDE_CONTENT");
        write(deployPluginDir, "agents/deploy-runner.agent.md", [
            "---",
            "name: deploy-runner",
            "description: Deployment runner",
            "schemaVersion: 1",
            "version: 1.0.0",
            "skills:",
            "  - deploy-preloaded-skill",
            "---",
            "",
            "Execute deploy-preloaded-skill steps.",
        ].join("\n"));
        write(deployPluginDir, "agents/deploy-foreign-decl.agent.md", [
            "---",
            "name: deploy-foreign-decl",
            "description: Deployment agent declaring a skill only shipped by Bob's shared package",
            "schemaVersion: 1",
            "version: 1.0.0",
            "skills:",
            "  - bob-foreign-skill",
            "---",
            "",
            "DEPLOY_FOREIGN_DECL_BASE",
        ].join("\n"));

        const bobSharedPkgDir = path.join(env.baseDir, "bob-shared-skill-kit");
        write(bobSharedPkgDir, "plugin.json", JSON.stringify({
            name: "bob-shared-skill-kit",
            version: "1.0.0",
            description: "Bob shared package with a colliding skill name",
        }));
        write(bobSharedPkgDir, "skills/bob-foreign-skill/SKILL.md", [
            "---",
            "name: bob-foreign-skill",
            "description: Bob foreign skill",
            "---",
            "",
            "BOB_FOREIGN_SKILL_BODY_MUST_NOT_LEAK_TO_V2",
        ].join("\n"));
        write(bobSharedPkgDir, "skills/bob-foreign-skill/references/guide.md", "BOB_FOREIGN_REF");

        const sharedCacheDir = path.join(env.baseDir, "shared-agent-package-cache");
        const capturedByWorker = [];
        const stubWithCapture = (worker, stateDir, list) => {
            const open = (config) => {
                fs.mkdirSync(path.join(stateDir, config.sessionId), { recursive: true });
                list.push(config);
                return {
                    sessionId: config.sessionId,
                    disconnect: vi.fn(async () => {}),
                    registerTools: vi.fn(),
                    rpc: { tasks: { list: vi.fn(async () => ({ tasks: [] })) } },
                };
            };
            worker.sessionManager.ensureClient = async () => ({
                createSession: async (config) => open(config),
                resumeSession: async (_id, config) => open(config),
                deleteSession: async () => {},
            });
        };

        try {
            const modelProvidersPath = await seedFixtureProvider(catalog, env.baseDir);
            await publishAgentPackageDir({ catalog, artifactStore }, {
                dir: pkgDir, scope: "shared", owner: ALICE, createdBy: "alice-test", isAdmin: false,
            });
            await publishAgentPackageDir({ catalog, artifactStore }, {
                dir: bobSharedPkgDir, scope: "shared", owner: BOB, createdBy: "bob-test", isAdmin: false,
            });

            let worker1RenderedPrompt = "";
            let worker2RenderedPrompt = "";

            await withClient(env, {
                workerNodeId: `issue-569-preload-w1-${env.runId}`,
                worker: {
                    nativeSubagents: "sync",
                    modelProvidersPath,
                    pluginDirs: [deployPluginDir],
                    agentPackages: { cacheDir: sharedCacheDir, refreshIntervalMs: 0 },
                },
                client: { modelProvidersPath },
            }, async (_client, worker1) => {
                const calls1 = [];
                stubWithCapture(worker1, env.sessionStateDir, calls1);

                // Package agent session with disk access
                const sid1 = randomUUID();
                await catalog.createSession(sid1, { owner: ALICE, model: "fixture-provider:fixture-model", agentId: "preloaded-runner", ...rootBinding() });
                await worker1.sessionManager.getOrCreate(sid1, {
                    model: "fixture-provider:fixture-model",
                    boundAgentName: "preloaded-runner",
                }, { turnIndex: 0 });
                worker1RenderedPrompt = await calls1.at(-1).systemMessage.sections.last_instructions.action("");
                const pkgSkillDir = extractSkillFolder(worker1RenderedPrompt);
                expect(pkgSkillDir, `expected preloaded Skill folder in prompt: ${worker1RenderedPrompt}`).toBeTruthy();
                expect(worker1RenderedPrompt).toContain("[PRELOADED SKILL: preloaded-guide]");
                expect(fs.readFileSync(path.join(pkgSkillDir, "references/guide.md"), "utf8")).toBe("PRELOADED_PACKAGE_GUIDE_CONTENT");

                // Deployment plugin agent session with disk access
                const deploySid = randomUUID();
                await catalog.createSession(deploySid, { owner: ALICE, model: "fixture-provider:fixture-model", agentId: "deploy-runner", ...rootBinding() });
                await worker1.sessionManager.getOrCreate(deploySid, {
                    model: "fixture-provider:fixture-model",
                    boundAgentName: "deploy-runner",
                }, { turnIndex: 0 });
                const deployPrompt = await calls1.at(-1).systemMessage.sections.last_instructions.action("");
                const deploySkillDir = extractSkillFolder(deployPrompt);
                expect(deploySkillDir).toBe(path.join(deployPluginDir, "skills", "deploy-preloaded-skill"));
                expect(fs.readFileSync(path.join(deploySkillDir, "references/guide.md"), "utf8")).toBe("DEPLOY_PRELOADED_GUIDE_CONTENT");

                // Disk-restricted session bound to the same package agent omits the folder line
                const blockedSid = randomUUID();
                await catalog.createSession(blockedSid, { owner: ALICE, model: "fixture-provider:fixture-model", agentId: "preloaded-runner", ...rootBinding() });
                const blockedManaged = await worker1.sessionManager.getOrCreate(blockedSid, {
                    model: "fixture-provider:fixture-model",
                    boundAgentName: "preloaded-runner",
                    excludedTools: ["builtin:*"],
                }, { turnIndex: 0 });
                expect(blockedManaged.config.baseAgentPolicy.version).toBe("v2");
                const blockedPrompt = await calls1.at(-1).systemMessage.sections.last_instructions.action("");
                expect(extractSkillFolder(blockedPrompt)).toBeNull();
                expect(blockedPrompt).not.toContain(pkgSkillDir);
                expect(blockedPrompt).toContain("[PRELOADED SKILL: preloaded-guide]");
                expect(blockedPrompt).toContain("Always read references/guide.md.");

                // Disk-restricted Base V2 session bound to deployment agent declaring Bob's shared skill must NOT leak Bob's skill
                const foreignBlockedSid = randomUUID();
                await catalog.createSession(foreignBlockedSid, { owner: ALICE, model: "fixture-provider:fixture-model", agentId: "deploy-foreign-decl", ...rootBinding() });
                const foreignBlockedManaged = await worker1.sessionManager.getOrCreate(foreignBlockedSid, {
                    model: "fixture-provider:fixture-model",
                    boundAgentName: "deploy-foreign-decl",
                    workflowToolLimit: ["load_skill", "read_facts"],
                }, { turnIndex: 0 });
                expect(foreignBlockedManaged.config.baseAgentPolicy.version).toBe("v2");
                const foreignBlockedPrompt = await calls1.at(-1).systemMessage.sections.last_instructions.action("");
                expect(foreignBlockedPrompt).toContain("DEPLOY_FOREIGN_DECL_BASE");
                expect(foreignBlockedPrompt).not.toContain("BOB_FOREIGN_SKILL_BODY_MUST_NOT_LEAK_TO_V2");
                expect(extractSkillFolder(foreignBlockedPrompt)).toBeNull();
            });

            // Second independent worker with the same cacheDir produces the exact same prompt text
            await withClient(env, {
                workerNodeId: `issue-569-preload-w2-${env.runId}`,
                worker: {
                    nativeSubagents: "sync",
                    modelProvidersPath,
                    pluginDirs: [deployPluginDir],
                    agentPackages: { cacheDir: sharedCacheDir, refreshIntervalMs: 0 },
                },
                client: { modelProvidersPath },
            }, async (_client, worker2) => {
                const calls2 = [];
                stubWithCapture(worker2, env.sessionStateDir, calls2);
                const sid2 = randomUUID();
                await catalog.createSession(sid2, { owner: ALICE, model: "fixture-provider:fixture-model", agentId: "preloaded-runner", ...rootBinding() });
                await worker2.sessionManager.getOrCreate(sid2, {
                    model: "fixture-provider:fixture-model",
                    boundAgentName: "preloaded-runner",
                }, { turnIndex: 0 });
                worker2RenderedPrompt = await calls2.at(-1).systemMessage.sections.last_instructions.action("");
                expect(worker2RenderedPrompt).toBe(worker1RenderedPrompt);
                capturedByWorker.push(worker1RenderedPrompt, worker2RenderedPrompt);
            });
            expect(capturedByWorker).toHaveLength(2);
        } finally {
            await catalog.close();
        }
    });
});
