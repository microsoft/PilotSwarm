/**
 * Managed sandbox file/search tool hint:
 *
 * In a managed sandbox session, the Copilot CLI's own prompt for some models
 * mentions built-ins such as `rg` or `apply_patch` even when the session offers
 * the standard tool family (`create`, `edit`, `glob`, `grep`, `view`).
 *
 * This test verifies with the REAL Copilot CLI (SDK v1 and v2):
 *   1. Managed session on `gpt-4.1`: the outbound LLM system message
 *      carries ONE sentence naming the exact file and search tools offered on
 *      the wire (`create, edit, glob, grep, view`).
 *   2. After switching the same managed session to `gpt-5.3-codex`: the
 *      outbound LLM system message updates to ONE sentence naming the new
 *      wire-offered file and search tools (`apply_patch, glob, rg, view`).
 *   3. Worker (`{ kind: "null" }`) session: the sentence is absent (Worker
 *      system message unchanged).
 *   4. Unit checks on `withManagedBuiltInToolHint` across `append`, `replace`,
 *      `customize` (with/without `custom_instructions`), read-only sets, and
 *      empty file/search sets.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    SessionManager,
    formatManagedBuiltInToolHint,
    withManagedBuiltInToolHint,
} from "../../src/session-manager.ts";
import { createArtifactTools } from "../../src/artifact-tools.ts";
import { FilesystemArtifactStore } from "../../src/session-store.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import { ToolsSandboxProviderRegistry } from "../../src/index.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import { selectFixtureBuiltIns } from "../helpers/tools-sandbox-builtin-fixtures.mjs";
import { SupervisedProcessToolsSandboxProvider } from "../helpers/supervised-process-tools-sandbox.mjs";

const TIMEOUT = 120_000;

const EXECUTOR_BUILTINS = [
    "bash",
    "list_bash",
    "read_bash",
    "stop_bash",
    "view",
    "edit",
    "create",
    "glob",
    "grep",
    "apply_patch",
    "rg",
    "web_fetch",
];

const FILE_AND_SEARCH_TOOLS = new Set([
    "view",
    "edit",
    "create",
    "apply_patch",
    "git_apply_patch",
    "str_replace_editor",
    "glob",
    "grep",
    "rg",
    "semantic_code_search",
    "search_code_subagent",
]);

function stubFacts() {
    return {
        readFacts: async () => [],
        storeFact: async () => ({ stored: true }),
        deleteFact: async () => ({ deleted: true }),
    };
}

function extractSystemPromptText(body) {
    const parts = [];
    if (typeof body?.instructions === "string") parts.push(body.instructions);
    for (const msg of body?.messages ?? []) {
        if (msg?.role !== "system" && msg?.role !== "developer") continue;
        if (typeof msg.content === "string") parts.push(msg.content);
        else if (Array.isArray(msg.content)) {
            for (const c of msg.content) {
                if (typeof c?.text === "string") parts.push(c.text);
            }
        }
    }
    return parts.join("\n\n");
}

function extractWireFileAndSearchTools(body) {
    return [...new Set(
        (body?.tools ?? [])
            .map((t) => t?.function?.name ?? t?.name)
            .filter((n) => typeof n === "string" && FILE_AND_SEARCH_TOOLS.has(n)),
    )].sort();
}

describe("Managed sandbox built-in file/search tool hint", () => {
    it("unit: formats non-forbidding file/search hint matching admitted tools and applies across append/replace/customize/undefined (P2-m1)", () => {
        const stdHint = formatManagedBuiltInToolHint(["bash", "create", "edit", "glob", "grep", "list_bash", "view"]);
        expect(typeof stdHint).toBe("string");
        expect(stdHint).toContain("create, edit, glob, grep, view");
        expect(stdHint).not.toMatch(/\buse only\b/i);
        expect(stdHint).toMatch(/built-in file or search/i);
        expect(stdHint).toContain("(for example apply_patch or rg)");
        expect(stdHint).toContain("All other offered tools work as usual.");

        const codexHint = formatManagedBuiltInToolHint(["apply_patch", "bash", "glob", "rg", "view"]);
        expect(codexHint).toContain("apply_patch, glob, rg, view");
        expect(codexHint).not.toContain("create");
        expect(codexHint).not.toContain("edit");
        expect(codexHint).not.toMatch(/\buse only\b/i);
        expect(codexHint).not.toContain("for example apply_patch");
        expect(codexHint).not.toContain("for example rg");
        expect(codexHint).toContain("All other offered tools work as usual.");

        const roHint = formatManagedBuiltInToolHint(["glob", "grep", "view"]);
        expect(roHint).toContain("glob, grep, view");

        expect(formatManagedBuiltInToolHint(["bash", "web_fetch"])).toBeNull();

        const appended = withManagedBuiltInToolHint({ mode: "append", content: "Base" }, ["view", "grep"]);
        expect(appended.content).toContain("Base");
        expect(appended.content).toContain("grep, view");

        const replaced = withManagedBuiltInToolHint({ mode: "replace", content: "Replaced" }, ["view", "glob"]);
        expect(replaced.content).toContain("Replaced");
        expect(replaced.content).toContain("glob, view");

        const custWith = withManagedBuiltInToolHint(
            { mode: "customize", sections: { custom_instructions: { action: "append", content: "Custom" } } },
            ["view", "edit"],
        );
        expect(custWith.sections.custom_instructions.content).toContain("Custom");
        expect(custWith.sections.custom_instructions.content).toContain("edit, view");

        const custWithout = withManagedBuiltInToolHint(
            { mode: "customize", sections: { tone: { action: "replace", content: "Terse" } } },
            ["view", "create"],
        );
        expect(custWithout.sections.custom_instructions.content).toContain("create, view");

        const fromUndef = withManagedBuiltInToolHint(undefined, ["view", "rg"]);
        expect(fromUndef).toEqual({ mode: "append", content: formatManagedBuiltInToolHint(["view", "rg"]) });

        const unchanged = withManagedBuiltInToolHint({ mode: "append", content: "Only" }, ["bash"]);
        expect(unchanged).toEqual({ mode: "append", content: "Only" });
    });

    for (const sdkVersion of ["v1", "v2"]) {
        it(`real Copilot CLI (SDK ${sdkVersion}): managed session carries exact offered file/search tool hint at open and updates on model switch; Worker session is unchanged`, { timeout: TIMEOUT }, async () => {
            const home = mkdtempSync(join(tmpdir(), `ps-tool-hint-${sdkVersion}-`));
            const workDir = join(home, "work");
            mkdirSync(workDir, { recursive: true });

            const provider = new SupervisedProcessToolsSandboxProvider({
                id: "proc-hint",
                profiles: [{
                    profileId: "proc-hint-p1",
                    revision: "r1",
                    label: "Hint test",
                    accessSummary: "local proc",
                    modes: ["dedicated"],
                    available: true,
                    programs: ["bash"],
                    supportsBackground: false,
                }],
            });
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);

            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const managedSid = `sess-hint-managed-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const workerSid = `sess-hint-worker-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const sandboxId = `sbx-hint-${sdkVersion}-${randomUUID().slice(0, 8)}`;

            authority.registerDedicatedSandbox({
                sandboxId,
                ownerId: "dev:alice",
                lifetime: "dedicated",
                providerId: provider.id,
                profileId: "proc-hint-p1",
                profileRevision: "r1",
                workspaceRef: `wsref:${sandboxId}`,
                workspaceRevision: "wrev-1",
            });
            authority.bindSession({ sessionId: managedSid, lifetimeId: "life-managed", kind: "dedicated", sandboxId });
            authority.bindSession({ sessionId: workerSid, lifetimeId: "life-worker", kind: "null", sandboxId: null });

            let currentExecutorBuiltIns = [...EXECUTOR_BUILTINS];
            const capturedBodies = [];
            const server = await createNativeCopilotProvider((body) => {
                capturedBodies.push(body);
                return { content: "OK" };
            });

            const registry = new ModelProviderRegistry({
                providers: [{
                    id: "fixture",
                    type: "openai",
                    baseUrl: server.baseUrl,
                    apiKey: "synthetic",
                    models: ["gpt-4.1", "gpt-5.3-codex"],
                }],
            });
            const policy = await createFeaturePolicy();
            const manager = new SessionManager(undefined, null, {
                modelProviders: registry,
                turnTimeoutMs: 30_000,
            }, join(home, "session-state"));
            manager.setFeatureFlagCache(policy.cache);
            manager.setFactStore(stubFacts());
            manager.setToolsSandboxRuntime({
                providers,
                authority,
                journal,
                writerLeases,
                describeWorkspace: async () => ({
                    workspaceRef: `wsref:${sandboxId}`,
                    revision: "wrev-1",
                    folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:work-1", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                }),
                resolveSessionOpenCapabilities: async (_sid, _binding, openOpts) => ({
                    capabilities: {
                        tools: currentExecutorBuiltIns,
                        builtInTools: selectFixtureBuiltIns(currentExecutorBuiltIns, openOpts?.toolFamily ?? "standard"),
                        mcpServers: [],
                        supportsScripts: false,
                    },
                }),
            });

            const terraOpts = {
                model: "fixture:gpt-4.1",
                workingDirectory: workDir,
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };
            const codexOpts = { ...terraOpts, model: "fixture:gpt-5.3-codex" };

            try {
                // 1. Managed session open on gpt-4.1 (standard family)
                manager.setConfig(managedSid, terraOpts);
                const m1 = await manager.getOrCreate(managedSid, terraOpts, { turnIndex: 0 });
                const r1 = await m1.runTurn("turn 0 standard family", { turnIndex: 0 });
                expect(r1.type).toBe("completed");

                const body1 = capturedBodies.at(-1);
                const wire1 = extractWireFileAndSearchTools(body1);
                expect(wire1).toEqual(["create", "edit", "glob", "grep", "view"]);
                const sys1 = extractSystemPromptText(body1);
                const expectedHint1 = formatManagedBuiltInToolHint(wire1);
                expect(sys1, `SDK ${sdkVersion} gpt-4.1 system prompt must carry exact tool hint`).toContain(expectedHint1);

                // 2. Model change on the SAME managed session -> gpt-5.3-codex (codex family)
                manager.setConfig(managedSid, codexOpts);
                const m2 = await manager.getOrCreate(managedSid, codexOpts, { turnIndex: 1 });
                const r2 = await m2.runTurn("turn 1 codex family", { turnIndex: 1 });
                expect(r2.type).toBe("completed");

                const body2 = capturedBodies.at(-1);
                const wire2 = extractWireFileAndSearchTools(body2);
                expect(wire2).toEqual(["apply_patch", "glob", "rg", "view"]);
                const sys2 = extractSystemPromptText(body2);
                const expectedHint2 = formatManagedBuiltInToolHint(wire2);
                expect(sys2, `SDK ${sdkVersion} gpt-5.3-codex system prompt must carry updated tool hint`).toContain(expectedHint2);
                expect(sys2, `SDK ${sdkVersion} after model switch must NOT still carry the old standard-family hint`).not.toContain(expectedHint1);

                // 2b. (th-m2) Switch BACK from gpt-5.3-codex -> gpt-4.1: standard hint returns, codex hint gone
                manager.setConfig(managedSid, terraOpts);
                const m3 = await manager.getOrCreate(managedSid, terraOpts, { turnIndex: 2 });
                const r3 = await m3.runTurn("turn 2 back to standard family", { turnIndex: 2 });
                expect(r3.type).toBe("completed");

                const body3 = capturedBodies.at(-1);
                const wire3 = extractWireFileAndSearchTools(body3);
                expect(wire3).toEqual(["create", "edit", "glob", "grep", "view"]);
                const sys3 = extractSystemPromptText(body3);
                expect(sys3, `SDK ${sdkVersion} switch back to gpt-4.1 must restore standard hint`).toContain(expectedHint1);
                expect(sys3, `SDK ${sdkVersion} switch back must remove codex hint`).not.toContain(expectedHint2);

                // 2c. (th-m2) Reopen with changed executor capabilities (drop every edit tool) -> hint updates to glob, grep, view
                currentExecutorBuiltIns = EXECUTOR_BUILTINS.filter((n) => !["create", "edit", "apply_patch"].includes(n));
                const m4 = await manager.getOrCreate(managedSid, terraOpts, { turnIndex: 3 });
                const r4 = await m4.runTurn("turn 3 narrowed executor capabilities", { turnIndex: 3 });
                expect(r4.type).toBe("completed");

                const body4 = capturedBodies.at(-1);
                const wire4 = extractWireFileAndSearchTools(body4);
                expect(wire4).toEqual(["glob", "grep", "view"]);
                const sys4 = extractSystemPromptText(body4);
                const expectedHint4 = formatManagedBuiltInToolHint(wire4);
                expect(sys4, `SDK ${sdkVersion} reopened with changed executor capabilities must match narrowed set`).toContain(expectedHint4);
                expect(sys4, `SDK ${sdkVersion} reopened with changed executor capabilities must drop old hint`).not.toContain(expectedHint1);
                currentExecutorBuiltIns = [...EXECUTOR_BUILTINS];

                // 2d. (th-m1) Narrowed final offered set via excludedTools AND workflowToolLimit (and v2 subagentOnlyTools)
                //     Hint MUST name ONLY the final offered file/search tools, never removed ones!
                const limitedOpts = {
                    ...terraOpts,
                    excludedTools: ["create"],
                    workflowToolLimit: ["view", "grep", "glob", "edit", "bash"],
                    ...(sdkVersion === "v2" ? { subagentOnlyTools: ["edit"] } : {}),
                };
                manager.setConfig(managedSid, limitedOpts);
                const m5 = await manager.getOrCreate(managedSid, limitedOpts, { turnIndex: 4 });
                const r5 = await m5.runTurn("turn 4 narrowed by excludedTools/workflowToolLimit/subagentOnlyTools", { turnIndex: 4 });
                expect(r5.type).toBe("completed");

                const body5 = capturedBodies.at(-1);
                const wire5 = extractWireFileAndSearchTools(body5);
                const expectedWire5 = sdkVersion === "v2" ? ["glob", "grep", "view"] : ["edit", "glob", "grep", "view"];
                expect(wire5).toEqual(expectedWire5);
                const sys5 = extractSystemPromptText(body5);
                const expectedHint5 = formatManagedBuiltInToolHint(wire5);
                expect(sys5, `th-m1 SDK ${sdkVersion}: hint must match FINAL offered wire set (${wire5.join(", ")})`).toContain(expectedHint5);
                expect(sys5, `th-m1 SDK ${sdkVersion}: hint must NOT name excluded/removed create`).not.toContain("create, edit");
                if (sdkVersion === "v2") {
                    expect(sys5, `th-m1 SDK v2: hint must NOT name subagentOnlyTools edit`).not.toContain("edit, glob");
                }

                // 3. (th-m2) Worker ({ kind: "null" }) control session -> systemMessage byte-equal to baseline without hint
                let capturedWorkerSessionConfig = null;
                const origCreateCopilot = manager._createCopilotSession.bind(manager);
                manager._createCopilotSession = async (client, cfg) => {
                    if (cfg.sessionId === workerSid) capturedWorkerSessionConfig = cfg;
                    return origCreateCopilot(client, cfg);
                };
                const expectedWorkerSysMsg = manager._buildSystemMessage(workerSid, terraOpts, null, null);
                manager.setConfig(workerSid, terraOpts);
                const w1 = await manager.getOrCreate(workerSid, terraOpts, { turnIndex: 0 });
                const rw = await w1.runTurn("worker turn", { turnIndex: 0 });
                expect(rw.type).toBe("completed");

                const normalizedExpectedWorker = typeof expectedWorkerSysMsg === "string"
                    ? { content: expectedWorkerSysMsg }
                    : expectedWorkerSysMsg;
                expect(JSON.stringify(capturedWorkerSessionConfig?.systemMessage)).toBe(JSON.stringify(normalizedExpectedWorker));
                const bodyW = capturedBodies.at(-1);
                const sysW = extractSystemPromptText(bodyW);
                expect(sysW, `SDK ${sdkVersion} Worker session must NOT contain managed sandbox tool hint`).not.toContain("For files and search");
                expect(sysW, `SDK ${sdkVersion} Worker session must NOT contain legacy managed sandbox tool hint`).not.toContain("For file and search operations in this sandbox session");
            } finally {
                await manager.shutdown();
                await policy.cache.stop();
                await server.close();
                const sb = await authority.getToolsSandbox(sandboxId);
                if (sb?.allocationId) {
                    await provider.stop({
                        binding: {
                            sandboxId: sb.sandboxId,
                            allocationId: sb.allocationId,
                            providerId: sb.providerId,
                            profileId: sb.profileId,
                            profileRevision: sb.profileRevision,
                            ownerId: sb.ownerId,
                            lifetime: sb.lifetime,
                        },
                    });
                }
                rmSync(home, { recursive: true, force: true });
            }
        });

        it(`real Copilot CLI (SDK ${sdkVersion}, P2-m1): hint does not forbid artifact tools; managed session calls write_artifact and edits a file with the offered edit tool`, { timeout: TIMEOUT }, async () => {
            const home = mkdtempSync(join(tmpdir(), `ps-tool-hint-p2m1-${sdkVersion}-`));
            const workDir = join(home, "work");
            const artifactDir = join(home, "artifacts");
            mkdirSync(workDir, { recursive: true });
            mkdirSync(artifactDir, { recursive: true });
            const targetFile = join(workDir, "p2m1-target.txt");
            writeFileSync(targetFile, "line-one\nold-marker\nline-three\n", "utf8");

            const artifactStore = new FilesystemArtifactStore(artifactDir);
            const artifactTools = createArtifactTools({ blobStore: artifactStore });
            const artifactMap = new Map(artifactTools.map((t) => [t.name, t]));

            const baseProvider = new SupervisedProcessToolsSandboxProvider({
                id: "proc-hint-p2m1",
                profiles: [{
                    profileId: "proc-hint-p2m1-p1",
                    revision: "r1",
                    label: "Hint P2-m1 test",
                    accessSummary: "local proc",
                    modes: ["dedicated"],
                    available: true,
                    programs: ["bash"],
                    supportsBackground: false,
                }],
            });
            const sandboxEditCalls = [];
            const provider = {
                id: baseProvider.id,
                listProfiles: (...a) => baseProvider.listProfiles(...a),
                releaseSession: (...a) => baseProvider.releaseSession(...a), stop: (...a) => baseProvider.stop(...a), release: (...a) => baseProvider.release(...a),
                acquire: async (...a) => {
                    const acquired = await baseProvider.acquire(...a);
                    const origInvoke = acquired.sandbox.invoke.bind(acquired.sandbox);
                    return {
                        ...acquired,
                        sandbox: {
                            ...acquired.sandbox,
                            invoke: async (call, signal) => {
                                if (call.name === "edit") {
                                    sandboxEditCalls.push(call);
                                    const { path: filePath, old_str: oldStr, new_str: newStr } = call.arguments ?? {};
                                    const before = readFileSync(String(filePath), "utf8");
                                    if (!before.includes(String(oldStr))) {
                                        throw new Error(`old_str not found in ${filePath}`);
                                    }
                                    writeFileSync(String(filePath), before.replace(String(oldStr), String(newStr)), "utf8");
                                    return {
                                        callId: call.callId,
                                        result: `Updated ${filePath}`,
                                        exitCode: 0,
                                        ref: call.ref,
                                        jobTreeState: "exited",
                                    };
                                }
                                return origInvoke(call, signal);
                            },
                        },
                    };
                },
            };
            const providers = new ToolsSandboxProviderRegistry();
            providers.register(provider);

            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const managedSid = `sess-p2m1-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const sandboxId = `sbx-p2m1-${sdkVersion}-${randomUUID().slice(0, 8)}`;

            authority.registerDedicatedSandbox({
                sandboxId,
                ownerId: "dev:alice",
                lifetime: "dedicated",
                providerId: provider.id,
                profileId: "proc-hint-p2m1-p1",
                profileRevision: "r1",
                workspaceRef: `wsref:${sandboxId}`,
                workspaceRevision: "wrev-1",
            });
            authority.bindSession({ sessionId: managedSid, lifetimeId: "life-p2m1", kind: "dedicated", sandboxId });

            const capturedBodies = [];
            let step = 0;
            const server = await createNativeCopilotProvider((body) => {
                capturedBodies.push(body);
                step++;
                if (step === 1) {
                    return {
                        tools: [
                            {
                                name: "write_artifact",
                                args: {
                                    filename: "p2m1-note.md",
                                    content: "artifact-ok-from-managed-session",
                                },
                            },
                            {
                                name: "edit",
                                args: {
                                    path: targetFile,
                                    old_str: "old-marker",
                                    new_str: "new-marker-via-edit",
                                },
                            },
                        ],
                    };
                }
                return { content: "BOTH_DONE" };
            });

            const registry = new ModelProviderRegistry({
                providers: [{
                    id: "fixture",
                    type: "openai",
                    baseUrl: server.baseUrl,
                    apiKey: "synthetic",
                    models: ["gpt-4.1"],
                }],
            });
            const policy = await createFeaturePolicy();
            const manager = new SessionManager(undefined, null, {
                modelProviders: registry,
                turnTimeoutMs: 30_000,
            }, join(home, "session-state"));
            manager.setFeatureFlagCache(policy.cache);
            manager.setFactStore(stubFacts());
            manager.artifactStore = artifactStore;
            manager.setToolRegistry(artifactMap, { staticNames: new Set(artifactMap.keys()) });
            manager.setToolsSandboxRuntime({
                providers,
                authority,
                journal,
                writerLeases,
                describeWorkspace: async () => ({
                    workspaceRef: `wsref:${sandboxId}`,
                    revision: "wrev-1",
                    folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:work-p2m1", readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                }),
                resolveSessionOpenCapabilities: async (_sid, _binding, openOpts) => ({
                    capabilities: {
                        tools: [...EXECUTOR_BUILTINS],
                        builtInTools: selectFixtureBuiltIns(EXECUTOR_BUILTINS, openOpts?.toolFamily ?? "standard"),
                        mcpServers: [],
                        supportsScripts: false,
                    },
                }),
            });

            const opts = {
                model: "fixture:gpt-4.1",
                workingDirectory: workDir,
                toolNames: [...artifactMap.keys()],
                copilotSdkVersion: sdkVersion,
                ignoreCopilotSdkEnvOverride: true,
            };

            try {
                manager.setConfig(managedSid, opts);
                const session = await manager.getOrCreate(managedSid, opts, { turnIndex: 0 });
                const result = await session.runTurn("Write p2m1-note.md with write_artifact and edit p2m1-target.txt.", { turnIndex: 0 });
                expect(result.type).toBe("completed");
                expect(result.content).toContain("BOTH_DONE");

                const firstBody = capturedBodies[0];
                const wireToolNames = new Set((firstBody?.tools ?? []).map((t) => t?.function?.name ?? t?.name));
                expect(wireToolNames.has("write_artifact"), `SDK ${sdkVersion}: write_artifact must be offered`).toBe(true);
                expect(wireToolNames.has("read_artifact"), `SDK ${sdkVersion}: read_artifact must be offered`).toBe(true);
                expect(wireToolNames.has("edit"), `SDK ${sdkVersion}: edit must be offered`).toBe(true);

                const sysPrompt = extractSystemPromptText(firstBody);
                expect(sysPrompt).toContain(formatManagedBuiltInToolHint(["create", "edit", "glob", "grep", "view"]));
                expect(sysPrompt).not.toMatch(/use only the tools offered here/i);
                expect(sysPrompt).toContain("All other offered tools work as usual.");

                const savedArtifact = await artifactStore.downloadArtifactText(managedSid, "p2m1-note.md");
                expect(savedArtifact).toBe("artifact-ok-from-managed-session");

                const editedFile = readFileSync(targetFile, "utf8");
                expect(sandboxEditCalls).toHaveLength(1);
                expect(sandboxEditCalls[0].name).toBe("edit");
                expect(editedFile).toContain("new-marker-via-edit");
                expect(editedFile).not.toContain("old-marker");
            } finally {
                await manager.shutdown();
                await policy.cache.stop();
                await server.close();
                const sb = await authority.getToolsSandbox(sandboxId);
                if (sb?.allocationId) {
                    await provider.stop({
                        binding: {
                            sandboxId: sb.sandboxId,
                            allocationId: sb.allocationId,
                            providerId: sb.providerId,
                            profileId: sb.profileId,
                            profileRevision: sb.profileRevision,
                            ownerId: sb.ownerId,
                            lifetime: sb.lifetime,
                        },
                    });
                }
                rmSync(home, { recursive: true, force: true });
            }
        });
    }
});
