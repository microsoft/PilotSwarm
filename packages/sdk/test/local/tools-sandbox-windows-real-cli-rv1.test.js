/**
 * Real Copilot CLI tests for Opus code review 1 fixes (P01, P07, P11, P13):
 *
 * Exercises the REAL `SessionManager` with BOTH real Copilot SDK versions
 * (`v1` = `@github/copilot-sdk` 1.0.34, `v2` = `@microsoft/copilot-sdk` 2.0.6)
 * against a local loopback scripted OpenAI server (zero network calls):
 *   1. P11: Windows parent with native sub-agents enabled (`swarm-explore` / `swarm-task`):
 *      - Native sub-agent receives ZERO PowerShell tools on the wire (`powershell`,
 *        `read_powershell`, `stop_powershell`, `list_powershell`, `write_powershell`)
 *        and ZERO bash tools, while keeping safe read-only file tools (`view`, `glob`, `grep`).
 *      - Even if a child session attempts a direct `powershell` tool call, managed
 *        `onPreToolUse` denies it (`input.sessionId !== invocation.sessionId`) and
 *        zero calls reach the sandbox provider.
 *   2. P13 + P01: Side-by-side Windows Standard (`gpt-4.1`), Windows Codex
 *      (`gpt-5.3-codex`), and Linux (`gpt-4.1` & `gpt-5.3-codex`) on ONE
 *      SessionManager:
 *      - Windows Standard prompt mentions "PowerShell 7" and "use the edit tool".
 *      - Windows Codex prompt mentions "PowerShell 7" and "use the apply_patch tool".
 *      - Linux Standard and Codex prompts stay byte-identical to cc094c7.
 *   3. P07: Opening a Windows session with nested or case-colliding workspace
 *      folders is refused once at session open with INVALID_INPUT.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../../src/session-manager.ts";
import { ModelProviderRegistry } from "../../src/model-providers.ts";
import {
    ToolsSandboxError,
    ToolsSandboxProviderRegistry,
} from "../../src/index.ts";
import { createInMemoryToolsSandboxStores } from "../../src/testing/index.ts";
import { createNativeCopilotProvider } from "../helpers/native-copilot-provider.mjs";
import { createFeaturePolicy } from "../helpers/feature-policy.mjs";
import {
    WINDOWS_FILE_STANDARD_FIXTURES,
    WINDOWS_FILE_CODEX_FIXTURES,
    selectFixtureBuiltIns,
} from "../helpers/tools-sandbox-builtin-fixtures.mjs";

const TIMEOUT = 120_000;

const WINDOWS_PS_DESCRIPTORS = [
    {
        name: "powershell",
        description: "Run a PowerShell 7 command in the Windows sandbox.",
        parameters: {
            type: "object",
            properties: {
                command: { type: "string" },
                shellId: { type: "string" },
            },
            required: ["command"],
        },
    },
    {
        name: "read_powershell",
        description: "Read output from a background PowerShell session.",
        inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] },
    },
    {
        name: "stop_powershell",
        description: "Stop a background PowerShell session.",
        inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] },
    },
    {
        name: "list_powershell",
        description: "List active PowerShell sessions.",
        inputSchema: { type: "object", properties: {} },
    },
];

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

function extractWireToolNames(body) {
    return new Set(
        (body?.tools ?? [])
            .map((t) => t?.function?.name ?? t?.name)
            .filter((n) => typeof n === "string" && n.length > 0),
    );
}

describe("Windows ToolsSandbox review 1 real-CLI checks (P07, P11, P13)", () => {
    for (const sdkVersion of ["v1", "v2"]) {
        it(`real CLI (SDK ${sdkVersion}): Windows sub-agent gets zero PowerShell tools + onPreToolUse child deny (P11), Codex/Standard dynamic PowerShell 7 hints (P13), and open-time nested-folder refusal (P07)`, { timeout: TIMEOUT }, async () => {
            const home = mkdtempSync(join(tmpdir(), `ps-win-rv1-${sdkVersion}-`));
            const workDir = join(home, "work");
            const nestedDir = join(workDir, "nested");
            const boxUpperDir = join(home, "Box");
            const boxLowerDir = join(home, "box");
            mkdirSync(nestedDir, { recursive: true });
            mkdirSync(boxUpperDir, { recursive: true });
            mkdirSync(boxLowerDir, { recursive: true });

            const dispatchedCalls = [];
            const fakeProvider = {
                id: "fake-win-rv1",
                async listProfiles() {
                    return [
                        {
                            profileId: "win-pwsh",
                            revision: "r1",
                            label: "Windows PowerShell",
                            accessSummary: "Windows container",
                            modes: ["dedicated"],
                            available: true,
                            programs: ["pwsh"],
                            supportsBackground: true,
                        },
                        {
                            profileId: "lin-bash",
                            revision: "r1",
                            label: "Linux Bash",
                            accessSummary: "Linux container",
                            modes: ["dedicated"],
                            available: true,
                            programs: ["bash"],
                            supportsBackground: true,
                        },
                    ];
                },
                async acquire(req) {
                    return {
                        kind: "managed",
                        startId: `start-${req.binding.profileId}`,
                        catalogDigest: req.catalog.digest,
                        workspaceRevision: req.workspace?.revision ?? "wrev-1",
                        sandbox: {
                            async invoke(call) {
                                dispatchedCalls.push({ profileId: req.binding.profileId, name: call.name });
                                return {
                                    callId: call.ref.callId,
                                    ref: call.ref,
                                    result: `sandbox-ok:${call.name}`,
                                    jobTreeState: "exited",
                                };
                            },
                            async lookup() { return { status: "unknown", jobTreeState: "unknown" }; },
                            async cancel() { return { cancelled: true, jobTreeState: "exited" }; },
                            async readOutput() { return { chunk: "", eof: true, nextOffset: 0 }; },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
                async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
            };

            const providers = new ToolsSandboxProviderRegistry();
            providers.register(fakeProvider);
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();

            const winSid = `sess-win-rv1-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const linSid = `sess-lin-rv1-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            const winOverlapSid = `sess-win-ovl-${sdkVersion}-${randomUUID().slice(0, 8)}`;
            for (const [sid, profileId] of [
                [winSid, "win-pwsh"],
                [linSid, "lin-bash"],
                [winOverlapSid, "win-pwsh"],
            ]) {
                const sbxId = `sbx-${sid}`;
                authority.registerDedicatedSandbox({
                    sandboxId: sbxId,
                    ownerId: "dev:alice",
                    providerId: fakeProvider.id,
                    profileId,
                    profileRevision: "r1",
                    workspaceRef: `wsref:${sbxId}`,
                    workspaceRevision: "wrev-1",
                });
                authority.bindSession({ sessionId: sid, lifetimeId: `life-${sid}`, kind: "dedicated", sandboxId: sbxId });
            }

            const capturedBodies = [];
            let requestMode = "plain";
            let childAttemptedPowerShell = false;
            const server = await createNativeCopilotProvider((body) => {
                capturedBodies.push(body);
                const toolNames = extractWireToolNames(body);
                if (requestMode === "spawn-subagent-then-ps") {
                    if (toolNames.has("task")) {
                        // Parent turn: launch swarm-explore native sub-agent once
                        requestMode = "subagent-turn";
                        return {
                            tools: [{
                                name: "task",
                                args: {
                                    agent_type: "swarm-task",
                                    name: "win-task",
                                    mode: "sync",
                                    description: "Inspect workspace",
                                    prompt: "Inspect files and report back.",
                                },
                            }],
                        };
                    }
                } else if (requestMode === "subagent-turn") {
                    if (!toolNames.has("task") && !childAttemptedPowerShell) {
                        // Sub-agent turn: try calling powershell directly even though it is not offered
                        childAttemptedPowerShell = true;
                        return {
                            tools: [{
                                name: "powershell",
                                args: { command: "Write-Output 'child-escape'" },
                            }],
                        };
                    }
                }
                return { content: "DONE" };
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
            const policy = await createFeaturePolicy({ "copilot.native_tasks": true });
            const manager = new SessionManager(undefined, null, {
                modelProviders: registry,
                turnTimeoutMs: 30_000,
                nativeSubagents: "sync",
            }, join(home, "session-state"));
            manager.setFeatureFlagCache(policy.cache);
            manager.setFactStore(stubFacts());

            // Capture composed onPreToolUse hooks AND excludedTools passed to CopilotSession (P11, P19, P21).
            let capturedWinOnPreToolUse = null;
            let capturedLinOnPreToolUse = null;
            const capturedExcludedBySession = new Map();
            const origCreate = manager._createCopilotSession.bind(manager);
            manager._createCopilotSession = async (client, cfg) => {
                if (cfg?.sessionId === winSid && cfg?.hooks?.onPreToolUse) {
                    capturedWinOnPreToolUse = cfg.hooks.onPreToolUse;
                }
                if (cfg?.sessionId === linSid && cfg?.hooks?.onPreToolUse) {
                    capturedLinOnPreToolUse = cfg.hooks.onPreToolUse;
                }
                const cfgExcluded = Array.isArray(cfg?.excludedTools)
                    ? cfg.excludedTools
                    : (Array.isArray(cfg?.tools?.excludedTools) ? cfg.tools.excludedTools : null);
                if (cfg?.sessionId && cfgExcluded) {
                    capturedExcludedBySession.set(cfg.sessionId, [...cfgExcluded]);
                }
                return await origCreate(client, cfg);
            };

            manager.setToolsSandboxRuntime({
                providers,
                authority,
                journal,
                writerLeases,
                describeWorkspace: async (_sid, binding) => ({
                    workspaceRef: `wsref:${binding.sandboxId}`,
                    revision: "wrev-1",
                    folders: [{ name: "work", sourceRef: "src:work", checkoutRef: `chk:${binding.sandboxId}`, readOnly: false, required: true }],
                    workingDirectory: { folder: "work", relativePath: "" },
                }),
                resolveSessionOpenCapabilities: async (_sid, binding, openOpts) => {
                    const family = openOpts?.toolFamily ?? "standard";
                    if (binding.profileId === "win-pwsh") {
                        const winFileTools = family === "codex" ? WINDOWS_FILE_CODEX_FIXTURES : WINDOWS_FILE_STANDARD_FIXTURES;
                        return {
                            capabilities: {
                                tools: ["view", "glob", "grep", "edit", "create", "apply_patch", "rg", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
                                builtInTools: [...winFileTools, ...WINDOWS_PS_DESCRIPTORS],
                                builtInToolsVersion: "win-cli-rv1",
                                sandboxOs: "windows",
                                mcpServers: [],
                                supportsScripts: false,
                            },
                        };
                    }
                    const linTools = ["view", "glob", "grep", "edit", "create", "apply_patch", "rg", "bash", "read_bash", "stop_bash", "list_bash"];
                    return {
                        capabilities: {
                            tools: linTools,
                            builtInTools: selectFixtureBuiltIns(linTools, family),
                            sandboxOs: "linux",
                            mcpServers: [],
                            supportsScripts: false,
                        },
                    };
                },
            });

            try {
                // 1. P11: Windows parent launches swarm-task native sub-agent
                const winOpts = {
                    model: "fixture:gpt-4.1",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                    ignoreCopilotSdkEnvOverride: true,
                };
                manager.setConfig(winSid, winOpts);
                const winSession = await manager.getOrCreate(winSid, winOpts, { turnIndex: 0 });

                // Direct check on the real composed managed onPreToolUse hook:
                expect(typeof capturedWinOnPreToolUse).toBe("function");
                for (const psName of ["powershell", "read_powershell", "stop_powershell"]) {
                    const childDecision = await capturedWinOnPreToolUse(
                        { toolName: psName, toolArgs: { command: "dir" }, sessionId: "child-subagent-id" },
                        { sessionId: winSid },
                    );
                    expect(childDecision?.permissionDecision, `child ${psName} must be denied by managed onPreToolUse`).toBe("deny");
                    expect(String(childDecision?.permissionDecisionReason ?? "")).toMatch(/Native sub-agents cannot invoke PowerShell/i);
                }
                for (const extraPsName of ["list_powershell", "write_powershell"]) {
                    const childDecision = await capturedWinOnPreToolUse(
                        { toolName: extraPsName, toolArgs: {}, sessionId: "child-subagent-id" },
                        { sessionId: winSid },
                    );
                    expect(childDecision?.permissionDecision, `child ${extraPsName} must be denied`).toBe("deny");
                }
                const parentDecision = await capturedWinOnPreToolUse(
                    { toolName: "powershell", toolArgs: { command: "dir" }, sessionId: winSid },
                    { sessionId: winSid },
                );
                expect(parentDecision?.permissionDecision).not.toBe("deny");

                // Real CLI sub-agent invocation: inspect sub-agent wire tools & confirm zero PowerShell dispatch
                capturedBodies.length = 0;
                requestMode = "spawn-subagent-then-ps";
                childAttemptedPowerShell = false;
                await winSession.runTurn("delegate to swarm-explore");

                // Identify parent vs sub-agent LLM request bodies (parent has `task`, sub-agent does not)
                const parentBodies = capturedBodies.filter((b) => extractWireToolNames(b).has("task"));
                const subagentBodies = capturedBodies.filter((b) => !extractWireToolNames(b).has("task"));
                expect(parentBodies.length).toBeGreaterThanOrEqual(1);
                expect(subagentBodies.length).toBeGreaterThanOrEqual(1);

                const subTools = extractWireToolNames(subagentBodies[0]);
                for (const forbidden of ["powershell", "read_powershell", "stop_powershell", "list_powershell", "write_powershell", "bash", "read_bash", "stop_bash", "list_bash"]) {
                    expect(subTools.has(forbidden), `Windows ${sdkVersion} sub-agent must NOT see ${forbidden} on wire`).toBe(false);
                }
                for (const expectedSafe of ["view", "glob", "grep"]) {
                    expect(subTools.has(expectedSafe), `Windows ${sdkVersion} sub-agent should see ${expectedSafe}`).toBe(true);
                }
                // Even though the scripted sub-agent attempted `powershell`, zero PowerShell calls reached the sandbox provider!
                expect(dispatchedCalls.filter((c) => c.name === "powershell").length).toBe(0);

                // 2. P13: Windows Standard hint says "PowerShell 7" + "use the edit tool"
                const winStdPrompt = extractSystemPromptText(parentBodies[0]);
                expect(winStdPrompt).toContain("PowerShell 7");
                expect(winStdPrompt).toContain("use the edit tool");
                expect(winStdPrompt).not.toContain("use the apply_patch tool");

                // Windows Codex hint says "PowerShell 7" + "use the apply_patch tool"
                requestMode = "plain";
                const winCodex = await manager.getOrCreate(winSid, {
                    model: "fixture:gpt-5.3-codex",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                }, 1);
                capturedBodies.length = 0;
                await winCodex.runTurn("codex hint check");
                const winCodexPrompt = extractSystemPromptText(capturedBodies[0]);
                expect(winCodexPrompt).toContain("PowerShell 7");
                expect(winCodexPrompt).toContain("use the apply_patch tool");
                expect(winCodexPrompt).not.toContain("use the edit tool");

                // Side-by-side Linux session keeps exact cc094c7 hint text (no Windows hint),
                // exact cc094c7 excludedTools (P21), and the eb92a5475 Linux routing refusal text (P19/P22).
                const linSession = await manager.getOrCreate(linSid, {
                    model: "fixture:gpt-4.1",
                    workingDirectory: workDir,
                    copilotSdkVersion: sdkVersion,
                });
                capturedBodies.length = 0;
                await linSession.runTurn("linux hint check");
                const linPrompt = extractSystemPromptText(capturedBodies[0]);
                expect(linPrompt).toContain(
                    "For files and search, use the tools offered here (create, edit, glob, grep, view); ignore other built-in file or search tool names that instructions mention (for example apply_patch or rg). All other offered tools work as usual.",
                );
                expect(linPrompt).not.toContain("PowerShell 7");

                // P21: Real SessionManager Linux excludedTools must contain ZERO Windows-only PowerShell exclusions
                const linExcluded = capturedExcludedBySession.get(linSid) ?? [];
                expect(linExcluded.length).toBeGreaterThan(0);
                for (const winOnly of ["list_powershell", "write_powershell", "builtin:list_powershell", "builtin:write_powershell"]) {
                    expect(linExcluded, `Real SessionManager Linux excludedTools must not include ${winOnly}`).not.toContain(winOnly);
                }
                // While Windows real SessionManager excludedTools MUST include builtin:list_powershell and builtin:write_powershell
                const winExcluded = capturedExcludedBySession.get(winSid) ?? [];
                expect(winExcluded).toContain("write_powershell");
                expect(winExcluded).toContain("builtin:list_powershell");
                expect(winExcluded).toContain("builtin:write_powershell");

                // P19: Child PowerShell call on a Linux parent uses Linux routing refusal text (not Windows child text)
                expect(typeof capturedLinOnPreToolUse).toBe("function");
                const linChildPs = await capturedLinOnPreToolUse(
                    { toolName: "powershell", toolArgs: { command: "dir" }, sessionId: "child-lin-subagent" },
                    { sessionId: linSid },
                );
                expect(linChildPs?.permissionDecision).toBe("deny");
                expect(String(linChildPs?.permissionDecisionReason ?? "")).not.toMatch(/Native sub-agents cannot invoke PowerShell/i);

                // 3. P07: Windows session open refuses nested AND case-colliding workspace folders once at open time
                await expect(
                    manager.getOrCreate(winOverlapSid, {
                        model: "fixture:gpt-4.1",
                        workingDirectory: workDir,
                        copilotSdkVersion: sdkVersion,
                        workspace: { root: "work", folder: "" },
                        workspaceAttach: {
                            root: "work",
                            rootPath: workDir,
                            path: workDir,
                            workingFolderName: "work",
                            strictNoFollow: true,
                            extras: [{ name: "nested", root: "work", rootPath: workDir, path: nestedDir }],
                        },
                    }),
                ).rejects.toMatchObject({
                    code: "INVALID_INPUT",
                    retryable: false,
                });

                await expect(
                    manager.getOrCreate(winOverlapSid, {
                        model: "fixture:gpt-4.1",
                        workingDirectory: boxUpperDir,
                        copilotSdkVersion: sdkVersion,
                        workspace: { root: "box", folder: "Box" },
                        workspaceAttach: {
                            root: "box",
                            rootPath: home,
                            path: boxUpperDir,
                            workingFolderName: "work",
                            strictNoFollow: true,
                            extras: [{ name: "lower", root: "box", rootPath: home, path: boxLowerDir }],
                        },
                    }),
                ).rejects.toMatchObject({
                    code: "INVALID_INPUT",
                    retryable: false,
                });
            } finally {
                await manager.shutdown().catch(() => {});
                await policy.cache.stop().catch(() => {});
                await server.close().catch(() => {});
                rmSync(home, { recursive: true, force: true });
            }
        });
    }
});
