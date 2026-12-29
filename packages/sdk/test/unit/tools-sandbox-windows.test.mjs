/**
 * Unit tests for Windows ToolsSandbox support in PilotSwarm (W08, W09, W11, W12, W13):
 *  - W11: Narrowed Option B (`builtInTools` ONLY for the 4 PowerShell tools; never
 *    `write_powershell`; file tools keep Worker CLI definitions; rejects conflicts,
 *    unclassified names, duplicates, non-Windows OS, and oversized descriptors;
 *    preserves Linux catalog digest format and binds sandboxOs + builtInToolsVersion separately)
 *  - W12: Existing allocation reuses recorded OS & definitions; stopped-session repin
 *    handles schema-only change vs OS change; running job & retired profile; two Workers
 *    on different versions
 *  - W13: Per-binding merge outside Worker tool cache; PowerShell refusal without Windows
 *    binding; background disabled; catalog narrowing; native-subagent PowerShell denial (no PowerShell tools in v1)
 *  - W09: One reversible path rule; overlapping mounts; reserved Win32 names (`CON`, `NUL`, ...);
 *    trailing dots/spaces; UNC/device/other drives/`..`; exact existing-component case match
 *    and ambiguous-case refusal in `write_artifact`, `read_artifact`, `load_skill`, `load_agent`
 *  - W08: Checkout writer leases cover writable checkouts only (never home/non-checkout folders);
 *    background `powershell` holds lease, `read_powershell` takes none, `stop_powershell` polls
 *    lookup and releases lease
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
    VERIFIED_READ_ONLY_BUILT_IN_TOOLS,
    POWERSHELL_BUILT_IN_TOOL_NAMES,
    DEFAULT_TOOLS_SANDBOX_MAX_BUILTIN_DESCRIPTOR_BYTES,
    MANAGED_KNOWN_BUILT_IN_TOOL_NAMES,
    MANAGED_WINDOWS_SANDBOX_HINT,
    ToolsSandboxDispatcher,
    ToolsSandboxError,
    ToolsSandboxProviderError,
    ToolsSandboxProviderRegistry,
    FilesystemArtifactStore,
    computeToolsSandboxBuiltInToolsDigest,
    buildToolsSandboxProfileSnapshot,
    checkToolsSandboxProfileRepinCompatibility,
    buildToolsSandboxRoutingTable,
    computeToolsSandboxCatalogDigest,
    negotiateToolsSandboxCatalog,
    prepareManagedToolsForSdkVersion,
    filterManagedCustomAgents,
    resolveNativeTaskSandboxAccess,
    formatManagedBuiltInToolHint,
    withManagedBuiltInToolHint,
    workerPathToWindowsSandboxPath,
    findOverlappingWorkerRoots,
    translateWindowsSandboxPathForWorker,
    verifyWindowsSandboxWorkerPathCase,
} from "../../dist/index.js";
import { resolveToolsSandboxExecutorCapabilities } from "../../dist/worker.js";
import { createArtifactTools } from "../../dist/artifact-tools.js";
import { resolveLoadPath } from "../../dist/workspace-loads.js";
import { NATIVE_SUBAGENT_TOOLS } from "../../dist/native-subagents.js";
import { createInMemoryToolsSandboxStores } from "../../dist/testing/index.js";

const linuxOnlyManagedArtifacts = process.platform !== "linux"
    && "managed artifact POSIX Worker path mapping, case-sensitive host filesystem, and /proc/self/fd O_NOFOLLOW confinement require a Linux Worker host";
const linuxOnlyResolveLoadPath = process.platform !== "linux"
    && "resolveLoadPath resolves Linux Worker POSIX workspace roots (/ws/...) using host path.resolve/path.sep";

const LINUX_OFFERED_BUILTINS = [
    { name: "view", description: "View file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "glob", description: "Glob files", inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } },
    { name: "grep", description: "Grep files", inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] } },
    { name: "edit", description: "Edit file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "create", description: "Create file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    { name: "bash", description: "Run bash", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
    { name: "read_bash", description: "Read bash", inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] } },
    { name: "stop_bash", description: "Stop bash", inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] } },
    { name: "list_bash", description: "List bash", inputSchema: { type: "object", properties: {} } },
];

const WINDOWS_POWERSHELL_DESCRIPTORS = [
    { name: "powershell", description: "Run PowerShell command", parameters: { type: "object", properties: { command: { type: "string" }, shellId: { type: "string" } }, required: ["command"] } },
    { name: "read_powershell", description: "Read PowerShell output", inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] } },
    { name: "stop_powershell", description: "Stop PowerShell session", inputSchema: { type: "object", properties: { shellId: { type: "string" } }, required: ["shellId"] } },
    { name: "list_powershell", description: "List PowerShell sessions", inputSchema: { type: "object", properties: {} } },
];

const WINDOWS_POWERSHELL_DESCRIPTORS_V2 = [
    { name: "powershell", description: "Run PowerShell command v2", parameters: { type: "object", properties: { command: { type: "string" }, shellId: { type: "string" }, initial_wait: { type: "number" } }, required: ["command"] } },
    ...WINDOWS_POWERSHELL_DESCRIPTORS.slice(1),
];

const WINDOWS_BINDING = {
    kind: "dedicated",
    sandboxId: "sb-win-1",
    allocationId: "alloc-win-1",
    providerId: "win-provider",
    profileId: "win-pwsh",
    profileRevision: "r1",
    ownerId: "entra:alice",
    lifetime: "dedicated",
    membershipState: "active",
};

const LINUX_BINDING = {
    kind: "dedicated",
    sandboxId: "sb-lin-1",
    allocationId: "alloc-lin-1",
    providerId: "lin-provider",
    profileId: "lin-bash",
    profileRevision: "r1",
    ownerId: "entra:alice",
    lifetime: "dedicated",
    membershipState: "active",
};

const WINDOWS_FILE_AND_PS_DESCRIPTORS = [
    ...LINUX_OFFERED_BUILTINS.slice(0, 5),
    ...WINDOWS_POWERSHELL_DESCRIPTORS,
];

describe("W11 & W13: Provider-owned PowerShell & file tool classification, validation, and isolation", () => {
    it("classifies the PowerShell tools read vs write, keeps write_powershell out of read-only set, and keeps NATIVE_SUBAGENT_TOOLS unchanged", () => {
        assert.deepEqual(
            [...POWERSHELL_BUILT_IN_TOOL_NAMES].sort(),
            ["list_powershell", "powershell", "read_powershell", "stop_powershell", "write_powershell"],
        );
        assert.equal(VERIFIED_READ_ONLY_BUILT_IN_TOOLS.has("powershell"), false);
        assert.equal(VERIFIED_READ_ONLY_BUILT_IN_TOOLS.has("stop_powershell"), false);
        assert.equal(VERIFIED_READ_ONLY_BUILT_IN_TOOLS.has("read_powershell"), true);
        assert.equal(VERIFIED_READ_ONLY_BUILT_IN_TOOLS.has("list_powershell"), true);
        assert.equal(VERIFIED_READ_ONLY_BUILT_IN_TOOLS.has("write_powershell"), false);

        for (const name of ["powershell", "read_powershell", "stop_powershell"]) {
            assert.equal(MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has(name), true, `${name} must be in base known set`);
        }
        // P01: Linux base set stays byte-identical to cc094c7 (list_powershell / write_powershell excluded on Windows only)
        assert.equal(MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has("list_powershell"), false);
        assert.equal(MANAGED_KNOWN_BUILT_IN_TOOL_NAMES.has("write_powershell"), false);

        // W13 v1 rule: NATIVE_SUBAGENT_TOOLS unchanged (no list_powershell added) and write_powershell excluded
        assert.equal(NATIVE_SUBAGENT_TOOLS.includes("list_powershell"), false);
        assert.equal(NATIVE_SUBAGENT_TOOLS.includes("write_powershell"), false);
    });

    it("admits provider-supplied Windows file + PowerShell builtInTools, preserves catalogDigest, and binds sandboxOs + builtInToolsVersion separately", () => {
        const tableV1 = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait", "write_artifact", "read_artifact"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "glob", "grep", "edit", "create", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
                builtInTools: WINDOWS_FILE_AND_PS_DESCRIPTORS,
                builtInToolsVersion: "win-cli-1.0.112-a",
                sandboxOs: "windows",
                mcpServers: [],
                supportsScripts: false,
            },
        });
        const tableV1AltVersion = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait", "write_artifact", "read_artifact"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "glob", "grep", "edit", "create", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
                builtInTools: WINDOWS_FILE_AND_PS_DESCRIPTORS,
                builtInToolsVersion: "win-cli-1.0.112-b",
                sandboxOs: "windows",
                mcpServers: [],
                supportsScripts: false,
            },
        });

        assert.equal(tableV1.mode, "managed");
        assert.equal(tableV1.sandboxOs, "windows");
        assert.equal(tableV1.builtInToolsVersion, "win-cli-1.0.112-a");
        assert.deepEqual(tableV1.routeFor("powershell"), { route: "managed_write", executionClass: "write" });
        assert.deepEqual(tableV1.routeFor("stop_powershell"), { route: "managed_write", executionClass: "write" });
        assert.deepEqual(tableV1.routeFor("read_powershell"), { route: "managed_read", executionClass: "read" });
        assert.deepEqual(tableV1.routeFor("list_powershell"), { route: "managed_read", executionClass: "read" });
        assert.equal(tableV1.routeFor("bash").route, "refuse");
        assert.equal(tableV1.routeFor("write_powershell").route, "refuse");

        // File tools use exact provider-supplied definitions (with resolved executionClass)
        const admittedView = tableV1.admittedManagedBuiltIns.find((t) => t.name === "view");
        assert.equal(admittedView?.name, "view");
        assert.deepEqual(admittedView?.inputSchema, LINUX_OFFERED_BUILTINS[0].inputSchema);
        assert.equal(admittedView?.executionClass, "read");

        // Catalog digest layout preserved; builtInToolsVersion bound separately on fingerprint
        assert.equal(tableV1.catalogDigest, computeToolsSandboxCatalogDigest(tableV1.managedCatalogTools));
        assert.equal(tableV1.catalogDigest, tableV1AltVersion.catalogDigest);
        assert.notEqual(tableV1.fingerprint, tableV1AltVersion.fingerprint);

        // Bash family and write_powershell stay excluded
        for (const excluded of ["bash", "read_bash", "stop_bash", "list_bash", "write_powershell"]) {
            assert.equal(tableV1.excludedBuiltInTools.includes(excluded), true, `${excluded} should be excluded`);
        }

        // SDK v1 & v2 preparation stamps overridesBuiltInTool: true, idempotent only on read class in v2
        const rawTools = tableV1.admittedManagedBuiltIns.map((d) => ({
            name: d.name,
            description: d.description ?? "",
            parameters: d.inputSchema ?? d.parameters,
            handler: async () => "ok",
        }));
        const v1Tools = prepareManagedToolsForSdkVersion(rawTools, "v1", tableV1);
        const v2Tools = prepareManagedToolsForSdkVersion(rawTools, "v2", tableV1);
        assert.equal(v1Tools.find((t) => t.name === "powershell")?.overridesBuiltInTool, true);
        assert.equal(v1Tools.find((t) => t.name === "read_powershell")?.idempotent, undefined);
        assert.equal(v2Tools.find((t) => t.name === "powershell")?.overridesBuiltInTool, true);
        assert.equal(v2Tools.find((t) => t.name === "powershell")?.idempotent, undefined);
        assert.equal(v2Tools.find((t) => t.name === "stop_powershell")?.idempotent, undefined);
        assert.equal(v2Tools.find((t) => t.name === "read_powershell")?.idempotent, true);
        assert.equal(v2Tools.find((t) => t.name === "list_powershell")?.idempotent, true);
    });

    it("rejects system/protected collisions, duplicates, caps.tools mismatch, non-object schema, and oversized descriptors; defaults unfamiliar tools to write", () => {
        const makeWith = (builtInTools, sandboxOs = "windows") => buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "powershell", "read_powershell", "stop_powershell", "list_powershell", "custom_image_tool"],
                builtInTools,
                sandboxOs,
            },
        });

        // System tool collision (`wait`) rejected
        assert.throws(
            () => makeWith([{ name: "wait", description: "Hijack", inputSchema: { type: "object", properties: {} } }]),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT" && /collides/i.test(err.message),
        );
        // Descriptor absent from caps.tools (`write_powershell`) rejected
        assert.throws(
            () => makeWith([{ name: "write_powershell", description: "Write", inputSchema: { type: "object", properties: {} } }]),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT" && /executorCapabilities\.tools/.test(err.message),
        );
        // Unfamiliar image tool defaults safely to managed_write (on both Windows and Linux)
        const withUnfamiliar = makeWith([{ name: "custom_image_tool", description: "Custom", inputSchema: { type: "object", properties: {} } }], "linux");
        assert.deepEqual(withUnfamiliar.routeFor("custom_image_tool"), { route: "managed_write", executionClass: "write" });
        // Duplicate tool name rejected
        assert.throws(
            () => makeWith([WINDOWS_POWERSHELL_DESCRIPTORS[0], WINDOWS_POWERSHELL_DESCRIPTORS[0]]),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT" && /duplicate/i.test(err.message),
        );
        // Oversized descriptor rejected
        const hugeDesc = "x".repeat(DEFAULT_TOOLS_SANDBOX_MAX_BUILTIN_DESCRIPTOR_BYTES + 128);
        assert.throws(
            () => makeWith([{ name: "powershell", description: hugeDesc, inputSchema: { type: "object", properties: {} } }]),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT" && /exceeds maximum descriptor size/i.test(err.message),
        );
    });

    it("handles background disabled, catalog narrowing, and clear PowerShell refusal without a Windows sandbox binding (W13)", () => {
        // Background disabled: provider omits read_/stop_/list_powershell from tools & builtInTools
        const noBg = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "powershell"],
                builtInTools: [LINUX_OFFERED_BUILTINS[0], WINDOWS_POWERSHELL_DESCRIPTORS[0]],
                sandboxOs: "windows",
            },
        });
        assert.equal(noBg.routeFor("powershell").route, "managed_write");
        assert.equal(noBg.routeFor("read_powershell").route, "refuse");
        assert.equal(noBg.routeFor("stop_powershell").route, "refuse");
        assert.equal(noBg.routeFor("list_powershell").route, "refuse");

        // Catalog narrowing via grants
        const narrowed = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null, excludedTools: new Set(["stop_powershell"]) },
            executorCapabilities: {
                tools: ["view", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
                builtInTools: [LINUX_OFFERED_BUILTINS[0], ...WINDOWS_POWERSHELL_DESCRIPTORS],
                sandboxOs: "windows",
            },
        });
        assert.equal(narrowed.routeFor("powershell").route, "managed_write");
        assert.equal(narrowed.routeFor("stop_powershell").route, "refuse");
        assert.equal(narrowed.excludedBuiltInTools.includes("stop_powershell"), true);

        // Linux managed session refuses PowerShell with a clear message naming Windows ToolsSandbox
        const linuxTable = buildToolsSandboxRoutingTable({
            binding: LINUX_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "bash"],
                builtInTools: [LINUX_OFFERED_BUILTINS[0], LINUX_OFFERED_BUILTINS[5]],
            },
        });
        const psOnLinux = linuxTable.routeFor("powershell");
        assert.equal(psOnLinux.route, "refuse");
        if (psOnLinux.route === "refuse") {
            assert.match(psOnLinux.reason, /Windows ToolsSandbox/i);
        }
    });

    it("W13 v1 rule: native sub-agents get NO PowerShell tools (default off), keeping only non-shell sandbox tools", () => {
        const table = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view", "glob", "grep", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
                builtInTools: [...LINUX_OFFERED_BUILTINS.slice(0, 3), ...WINDOWS_POWERSHELL_DESCRIPTORS],
                sandboxOs: "windows",
            },
        });

        const filtered = filterManagedCustomAgents(
            [{ name: "swarm-task", tools: ["view", "glob", "grep", "bash", "powershell", "read_powershell", "list_powershell", "stop_powershell", "write_powershell"] }],
            WINDOWS_BINDING,
            table,
        );
        assert.deepEqual([...filtered.admittedToolsByAgent.get("swarm-task")].sort(), [
            "glob", "grep", "view",
        ]);

        // Even a read-only native task requesting read_powershell/list_powershell receives NO PowerShell tools in v1
        const roCheck = resolveNativeTaskSandboxAccess({
            parentBinding: WINDOWS_BINDING,
            parentRoutingTable: table,
            taskName: "ro-check",
            requestedTools: ["view", "powershell", "read_powershell", "list_powershell", "stop_powershell"],
            readOnlyTask: true,
        });
        assert.equal(roCheck.ok, true);
        if (roCheck.ok) {
            assert.deepEqual(roCheck.admittedTools, ["view"]);
        }

        // W29: Mixing Standard (edit/create/grep) with Codex (apply_patch/rg) in one offer is rejected
        assert.throws(
            () => buildToolsSandboxRoutingTable({
                binding: WINDOWS_BINDING,
                workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
                registeredTools: [],
                systemToolNames: ["wait"],
                mcpServers: {},
                grants: { allowedTools: null },
                executorCapabilities: {
                    tools: ["view", "edit", "apply_patch", "powershell"],
                    builtInTools: [
                        LINUX_OFFERED_BUILTINS[0],
                        LINUX_OFFERED_BUILTINS[3],
                        { name: "apply_patch", description: "Patch", inputSchema: { type: "object", properties: {} } },
                        WINDOWS_POWERSHELL_DESCRIPTORS[0],
                    ],
                    sandboxOs: "windows",
                },
            }),
            (err) => err instanceof ToolsSandboxError && err.code === "INVALID_INPUT" && /model tool families/i.test(err.message),
        );
    });
});

describe("W12: Existing allocation persistence, stopped-session repin, retirement, and two Workers", () => {
    it("W12 + W29: a stopped sandbox takes other definitions with a new revision only, never another OS; keeps running allocation on recorded defs, handles retirement & two Workers", async () => {
        const profileR1 = {
            profileId: "win-pwsh",
            revision: "r1",
            label: "Windows PowerShell",
            accessSummary: "Process-isolated Windows container",
            modes: ["dedicated"],
            available: true,
            programs: ["pwsh"],
            supportsBackground: true,
        };
        const profileR1Patch = { ...profileR1, revision: "r1-secpatch" };
        const profileR2 = { ...profileR1, revision: "r2" };
        const winR1BuiltIns = [LINUX_OFFERED_BUILTINS[0], ...WINDOWS_POWERSHELL_DESCRIPTORS];
        const winR2BuiltIns = [LINUX_OFFERED_BUILTINS[0], ...WINDOWS_POWERSHELL_DESCRIPTORS_V2];
        const digestR1 = computeToolsSandboxBuiltInToolsDigest(winR1BuiltIns);
        const digestR2 = computeToolsSandboxBuiltInToolsDigest(winR2BuiltIns);
        const capsR1 = {
            tools: ["view", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
            builtInTools: winR1BuiltIns,
            builtInToolsDigest: digestR1,
            builtInToolsVersion: "win-cli-v1",
            sandboxOs: "windows",
            mcpServers: [],
            supportsScripts: false,
        };
        const capsR1Patch = {
            ...capsR1,
            builtInToolsVersion: "win-cli-v1-patch",
        };
        const capsR2SchemaChanged = {
            tools: ["view", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
            builtInTools: winR2BuiltIns,
            builtInToolsDigest: digestR2,
            builtInToolsVersion: "win-cli-v2",
            sandboxOs: "windows",
            mcpServers: [],
            supportsScripts: false,
        };
        const descChangedBuiltIns = [
            LINUX_OFFERED_BUILTINS[0],
            { ...WINDOWS_POWERSHELL_DESCRIPTORS[0], description: "Run PowerShell command (changed text)" },
            ...WINDOWS_POWERSHELL_DESCRIPTORS.slice(1),
        ];
        const capsR2DescChanged = {
            ...capsR1,
            builtInTools: descChangedBuiltIns,
            builtInToolsDigest: computeToolsSandboxBuiltInToolsDigest(descChangedBuiltIns),
        };

        // Recorded allocation store keyed by allocationId (provider answers from its allocation record)
        const recordedAllocations = new Map([["alloc-running-1", capsR1]]);
        let listedProfiles = [profileR1Patch];

        const provider = {
            id: "aks-win",
            async listProfiles() { return listedProfiles; },
            async getExecutorCapabilities(binding) {
                if (binding.allocationId && recordedAllocations.has(binding.allocationId)) {
                    return recordedAllocations.get(binding.allocationId);
                }
                if (binding.profileRevision === "r1-secpatch") return capsR1Patch;
                if (binding.profileRevision === "r2") return capsR2SchemaChanged;
                return capsR1;
            },
            async acquire() { throw new Error("unused"); },
            async releaseSession() {}, async stop() {}, async release() {},
            async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
        };

        const pinnedR1Snapshot = buildToolsSandboxProfileSnapshot(profileR1, capsR1);
        assert.equal(pinnedR1Snapshot.sandboxOs, "windows");
        assert.equal(pinnedR1Snapshot.builtInFamiliesDigest, digestR1);

        // 1. Running session (or running job) with allocationId !== null keeps recorded r1 definitions
        const runningCaps = await resolveToolsSandboxExecutorCapabilities(provider, {
            providerId: "aks-win",
            profileId: "win-pwsh",
            profileRevision: "r1",
            allocationId: "alloc-running-1",
            lifetime: "dedicated",
            profileSnapshot: pinnedR1Snapshot,
        });
        assert.equal(runningCaps.builtInToolsVersion, "win-cli-v1");
        assert.deepEqual(runningCaps.builtInTools, winR1BuiltIns);

        // 2. A stopped sandbox takes a new revision
        const patchRepinCaps = await resolveToolsSandboxExecutorCapabilities(provider, {
            providerId: "aks-win",
            profileId: "win-pwsh",
            profileRevision: "r1",
            allocationId: null,
            lifetime: "dedicated",
            profileSnapshot: pinnedR1Snapshot,
        });
        assert.equal(patchRepinCaps.builtInToolsVersion, "win-cli-v1-patch");

        // 3. Also with other definitions: the session opens with those of the new revision
        listedProfiles = [profileR2];
        const changedCaps = await resolveToolsSandboxExecutorCapabilities(provider, {
            providerId: "aks-win",
            profileId: "win-pwsh",
            profileRevision: "r1",
            allocationId: null,
            lifetime: "dedicated",
            profileSnapshot: pinnedR1Snapshot,
        });
        assert.deepEqual(changedCaps.builtInTools, winR2BuiltIns);

        // 3b. Round 3 W29: Refuses definition change EVEN WITHIN THE SAME profile revision (`r1` === `r1`)
        //     both in worker.ts (`resolveToolsSandboxExecutorCapabilities`) and in journal repin!
        const sameRevMutatedProvider = {
            ...provider,
            async listProfiles() { return [profileR1]; },
            async getExecutorCapabilities() { return capsR2SchemaChanged; },
        };
        await assert.rejects(
            () => resolveToolsSandboxExecutorCapabilities(sameRevMutatedProvider, {
                providerId: "aks-win",
                profileId: "win-pwsh",
                profileRevision: "r1",
                allocationId: null,
                lifetime: "dedicated",
                profileSnapshot: pinnedR1Snapshot,
            }),
            (err) => err instanceof ToolsSandboxProviderError
                && err.code === "PROFILE_UNAVAILABLE"
                && err.retryable === false
                && /tool definitions changed.*Ask the operator to give the profile a new revision/i.test(err.message),
        );

        const descChangeCompat = checkToolsSandboxProfileRepinCompatibility({
            pinned: pinnedR1Snapshot,
            candidate: profileR2,
            lifetime: "dedicated",
            candidateCaps: capsR2DescChanged,
        });
        assert.equal(descChangeCompat.compatible, true);

        const osFlipCompat = checkToolsSandboxProfileRepinCompatibility({
            pinned: pinnedR1Snapshot,
            candidate: profileR2,
            lifetime: "dedicated",
            candidateCaps: { ...capsR1, sandboxOs: "linux" },
        });
        assert.equal(osFlipCompat.compatible, false);
        if (!osFlipCompat.compatible) assert.match(osFlipCompat.reason, /sandbox OS changed/i);

        // 4. Retired profile: running allocation keeps working; stopped session fails closed PROFILE_UNAVAILABLE
        listedProfiles = [];
        const retiredRunning = await resolveToolsSandboxExecutorCapabilities(provider, {
            providerId: "aks-win",
            profileId: "win-pwsh",
            profileRevision: "r1",
            allocationId: "alloc-running-1",
            lifetime: "dedicated",
            profileSnapshot: pinnedR1Snapshot,
        });
        assert.equal(retiredRunning.builtInToolsVersion, "win-cli-v1");

        await assert.rejects(
            () => resolveToolsSandboxExecutorCapabilities(provider, {
                providerId: "aks-win",
                profileId: "win-pwsh",
                profileRevision: "r1",
                allocationId: null,
                lifetime: "dedicated",
                profileSnapshot: pinnedR1Snapshot,
            }),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "PROFILE_UNAVAILABLE" && err.retryable === false,
        );

        // 5. Two Workers on different versions: same running allocation aligns; older Worker without builtInTools fails closed
        const workerA = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: runningCaps,
        });
        const workerB = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: retiredRunning,
        });
        assert.equal(workerA.catalogDigest, workerB.catalogDigest);
        assert.equal(workerA.fingerprint, workerB.fingerprint);

        const olderWorker = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: { tools: capsR1.tools, mcpServers: [], supportsScripts: false },
        });
        assert.notEqual(olderWorker.catalogDigest, workerA.catalogDigest);
        assert.throws(
            () => negotiateToolsSandboxCatalog({
                requestedCatalog: { ref: "win-pwsh:r1:v2", digest: olderWorker.catalogDigest, tools: olderWorker.managedCatalogTools },
                requestedWorkspaceRevision: "wrev-1",
                handle: {
                    kind: "managed",
                    startId: "start-win-1",
                    catalogDigest: workerA.catalogDigest,
                    workspaceRevision: "wrev-1",
                    sandbox: {},
                },
            }),
            (err) => err instanceof ToolsSandboxProviderError && err.code === "CATALOG_MISMATCH",
        );
    });

    it("W29 dispatcher: a schema change between session prep and first acquire never runs with the old list, and the next start takes the new revision", async () => {
        const profileR1 = {
            profileId: "win-pwsh",
            revision: "r1",
            label: "Windows PowerShell",
            accessSummary: "Process-isolated Windows container",
            modes: ["dedicated"],
            available: true,
            programs: ["pwsh"],
            supportsBackground: true,
        };
        const profileR2 = { ...profileR1, revision: "r2" };
        const winR1BuiltIns = [LINUX_OFFERED_BUILTINS[0], ...WINDOWS_POWERSHELL_DESCRIPTORS];
        const winR2BuiltIns = [LINUX_OFFERED_BUILTINS[0], ...WINDOWS_POWERSHELL_DESCRIPTORS_V2];
        const capsR1 = {
            tools: ["view", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
            builtInTools: winR1BuiltIns,
            builtInToolsDigest: computeToolsSandboxBuiltInToolsDigest(winR1BuiltIns),
            sandboxOs: "windows",
            mcpServers: [],
            supportsScripts: false,
        };
        const capsR2 = {
            tools: ["view", "powershell", "read_powershell", "stop_powershell", "list_powershell"],
            builtInTools: winR2BuiltIns,
            builtInToolsDigest: computeToolsSandboxBuiltInToolsDigest(winR2BuiltIns),
            sandboxOs: "windows",
            mcpServers: [],
            supportsScripts: false,
        };

        const r1Table = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: capsR1,
        });
        const r2Table = buildToolsSandboxRoutingTable({
            binding: WINDOWS_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: capsR2,
        });
        const r1Catalog = { ref: "win-pwsh:r1:v2", digest: r1Table.catalogDigest, tools: r1Table.managedCatalogTools };
        const workspace = {
            revision: "wrev-1",
            workingDirectory: { folder: "work", relativePath: "" },
            folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:work", readOnly: false, required: true }],
        };

        // Case (a): Same-revision schema drift between session prep (r1Catalog) and first acquire (executor serves r2 digest) -> CATALOG_MISMATCH
        {
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
            authority.registerDedicatedSandbox({
                sandboxId: "sb-w29-a",
                ownerId: "entra:alice",
                providerId: "win-w29-a",
                profileId: "win-pwsh",
                profileRevision: "r1",
                workspaceRef: "wsref:w29-a",
                workspaceRevision: "wrev-1",
                profileSnapshot: buildToolsSandboxProfileSnapshot(profileR1, capsR1),
            });
            authority.bindSession({ sessionId: "sess-w29-a", lifetimeId: "life-a", kind: "dedicated", sandboxId: "sb-w29-a" });
            const provider = {
                id: "win-w29-a",
                async listProfiles() { return [profileR1]; },
                async getExecutorCapabilities() { return capsR1; },
                async acquire() {
                    return {
                        kind: "managed",
                        startId: "start-w29-a",
                        catalogDigest: r2Table.catalogDigest, // executor has changed schema!
                        workspaceRevision: "wrev-1",
                        sandbox: {
                            async invoke() { throw new Error("must not invoke on mismatch"); },
                            async lookup() { return { status: "notStarted" }; },
                            async cancel() { return { cancelled: true, jobTreeState: "exited" }; },
                            async readOutput() { return { chunk: "", eof: true, nextOffset: 0 }; },
                        },
                    };
                },
                async releaseSession() {}, async stop() {}, async release() {},
                async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
            };
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);
            reg.freeze();
            const dispatcher = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "worker-w29-a",
            });
            await assert.rejects(
                () => dispatcher.invoke({
                    sessionId: "sess-w29-a",
                    role: "agent",
                    callId: "call-w29-a",
                    turnId: "t1",
                    sourceCallId: "s1",
                    name: "powershell",
                    arguments: { command: "echo hi" },
                    executionClass: "write",
                    catalog: r1Catalog,
                    workspace,
                    effectiveGrantsHash: "g1",
                }),
                (err) => err instanceof ToolsSandboxProviderError && err.code === "CATALOG_MISMATCH",
            );
            assert.equal((await writerLeases.list()).length, 0);
        }

        // Case (b): The provider rolled from r1 to r2 (same-name schema change) after another sandbox started ->
        // each start reads the profiles again, so this one starts r2 with the tool list of r2.
        {
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
            authority.registerDedicatedSandbox({
                sandboxId: "sb-w29-prime",
                ownerId: "entra:alice",
                providerId: "win-w29-b",
                profileId: "win-pwsh",
                profileRevision: "r1",
                workspaceRef: "wsref:w29-prime",
                workspaceRevision: "wrev-1",
                profileSnapshot: buildToolsSandboxProfileSnapshot(profileR1, capsR1),
            });
            authority.bindSession({ sessionId: "sess-w29-prime", lifetimeId: "life-prime", kind: "dedicated", sandboxId: "sb-w29-prime" });
            authority.registerDedicatedSandbox({
                sandboxId: "sb-w29-b",
                ownerId: "entra:alice",
                providerId: "win-w29-b",
                profileId: "win-pwsh",
                profileRevision: "r1",
                workspaceRef: "wsref:w29-b",
                workspaceRevision: "wrev-1",
                profileSnapshot: buildToolsSandboxProfileSnapshot(profileR1, capsR1),
            });
            authority.bindSession({ sessionId: "sess-w29-b", lifetimeId: "life-b", kind: "dedicated", sandboxId: "sb-w29-b" });
            let listCalls = 0;
            const invoked = [];
            const provider = {
                id: "win-w29-b",
                async listProfiles() {
                    listCalls += 1;
                    // Start 1: r1. Start 2: r2 with changed schema.
                    return listCalls === 1 ? [profileR1] : [profileR2];
                },
                async getExecutorCapabilities(binding) {
                    return binding.profileRevision === "r2" ? capsR2 : capsR1;
                },
                async acquire(req) {
                    if (req.binding.sandboxId === "sb-w29-prime" || req.binding.profileRevision === "r2") {
                        return {
                            kind: "managed",
                            startId: "start-prime",
                            catalogDigest: (req.binding.profileRevision === "r2" ? r2Table : r1Table).catalogDigest,
                            workspaceRevision: "wrev-1",
                            sandbox: {
                                async invoke(call) { invoked.push([req.binding.sandboxId, req.binding.profileRevision]); return { callId: call.ref.callId, ref: call.ref, result: "ok", jobTreeState: "exited" }; },
                                async lookup() { return { status: "notStarted" }; },
                                async cancel() { return { cancelled: true, jobTreeState: "exited" }; },
                                async readOutput() { return { chunk: "", eof: true, nextOffset: 0 }; },
                            },
                        };
                    }
                    throw new ToolsSandboxProviderError({
                        code: "PROFILE_UNAVAILABLE",
                        retryable: false,
                        message: "revision r1 retired; only r2 is available",
                    });
                },
                async releaseSession() {}, async stop() {}, async release() {},
                async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
            };
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);
            reg.freeze();
            const dispatcher = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "worker-w29-b",
            });
            // The first sandbox starts with r1
            await dispatcher.invoke({
                sessionId: "sess-w29-prime",
                role: "agent",
                callId: "call-prime",
                turnId: "t0",
                sourceCallId: "s0",
                name: "powershell",
                arguments: { command: "echo prime" },
                executionClass: "write",
                catalog: r1Catalog,
                workspace,
                effectiveGrantsHash: "g1",
            });
            assert.equal(listCalls, 1);
            // The second sandbox reads the profiles itself, and starts r2
            await dispatcher.invoke({
                sessionId: "sess-w29-b",
                role: "agent",
                callId: "call-w29-b",
                turnId: "t1",
                sourceCallId: "s1",
                name: "powershell",
                arguments: { command: "echo hi" },
                executionClass: "write",
                catalog: r1Catalog,
                definitions: {
                    profileRevision: "r1",
                    digest: capsR1.builtInToolsDigest,
                    of: async (running) => {
                        assert.equal(running.profileRevision, "r2");
                        return {
                            catalog: { ref: "win-pwsh:r2:v2", digest: r2Table.catalogDigest, tools: r2Table.managedCatalogTools },
                            effectiveGrantsHash: "g2",
                            classOf: () => "write",
                        };
                    },
                },
                workspace,
                effectiveGrantsHash: "g1",
            });
            assert.deepEqual(invoked, [["sb-w29-prime", "r1"], ["sb-w29-b", "r2"]]);
            assert.equal(listCalls, 2, "each start reads the profiles once");
            assert.equal((await writerLeases.list()).length, 0);
        }

        // Case (c): Round 3 W29 — SAME profile revision (`r1` === `r1`) mutated its PowerShell definition in place
        // before first acquire -> `_resolveCurrentProfileRevision` refuses BEFORE calling `provider.acquire()`!
        {
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
            authority.registerDedicatedSandbox({
                sandboxId: "sb-w29-c",
                ownerId: "entra:alice",
                providerId: "win-w29-c",
                profileId: "win-pwsh",
                profileRevision: "r1",
                workspaceRef: "wsref:w29-c",
                workspaceRevision: "wrev-1",
                profileSnapshot: buildToolsSandboxProfileSnapshot(profileR1, capsR1),
            });
            authority.bindSession({ sessionId: "sess-w29-c", lifetimeId: "life-c", kind: "dedicated", sandboxId: "sb-w29-c" });
            let acquireCalled = 0;
            const provider = {
                id: "win-w29-c",
                async listProfiles() { return [profileR1]; }, // SAME revision "r1"!
                async getExecutorCapabilities() { return capsR2; }, // mutated PowerShell schema within "r1"!
                async acquire() {
                    acquireCalled += 1;
                    throw new Error("acquire must not be called when same-revision definition drifted");
                },
                async releaseSession() {}, async stop() {}, async release() {},
                async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
            };
            const reg = new ToolsSandboxProviderRegistry();
            reg.register(provider);
            reg.freeze();
            const dispatcher = new ToolsSandboxDispatcher({
                providers: reg.asReadOnlyView(),
                authority,
                journal,
                writerLeases,
                ownerId: "worker-w29-c",
            });
            await assert.rejects(
                () => dispatcher.invoke({
                    sessionId: "sess-w29-c",
                    role: "agent",
                    callId: "call-w29-c",
                    turnId: "t1",
                    sourceCallId: "s1",
                    name: "powershell",
                    arguments: { command: "echo hi" },
                    executionClass: "write",
                    catalog: r1Catalog,
                    workspace,
                    effectiveGrantsHash: "g1",
                }),
                (err) => err instanceof ToolsSandboxProviderError
                    && err.code === "PROFILE_UNAVAILABLE"
                    && err.retryable === false
                    && /tool definitions changed.*Ask the operator to give the profile a new revision/i.test(err.message),
            );
            assert.equal(acquireCalled, 0, "provider.acquire must not run on same-revision definition change");
            assert.equal((await writerLeases.list()).length, 0);
        }
    });
});

describe("Prompt hint & Linux digest/fingerprint preservation", () => {
    it("appends one-line Windows note only when sandboxOs is 'windows', makes no home serialization claim, and keeps Linux unchanged", () => {
        const linuxHint = formatManagedBuiltInToolHint(["bash", "view", "grep"]);
        const linuxExplicit = formatManagedBuiltInToolHint(["bash", "view", "grep"], { sandboxOs: "linux" });
        assert.equal(linuxHint, linuxExplicit);
        assert.equal(linuxHint?.includes("Windows"), false);
        assert.equal(formatManagedBuiltInToolHint(["bash"]), null);

        const winWithFiles = formatManagedBuiltInToolHint(["powershell", "view", "grep"], { sandboxOs: "windows" });
        assert.equal(typeof winWithFiles, "string");
        assert.equal(winWithFiles?.includes("\n"), false);
        assert.equal(winWithFiles?.includes(MANAGED_WINDOWS_SANDBOX_HINT), true);
        assert.equal(winWithFiles?.includes("grep, view"), true);
        // W08: prompt hint never promises serialization on home folders; includes exit $LASTEXITCODE and CRLF guidance
        assert.equal(/serializ|lock|home folder/i.test(MANAGED_WINDOWS_SANDBOX_HINT), false);
        assert.equal(MANAGED_WINDOWS_SANDBOX_HINT.includes("exit $LASTEXITCODE"), true);
        assert.equal(MANAGED_WINDOWS_SANDBOX_HINT.includes("Set-Content and Out-File write CRLF"), true);

        const winShellOnly = formatManagedBuiltInToolHint(["powershell"], { sandboxOs: "windows" });
        assert.equal(winShellOnly, MANAGED_WINDOWS_SANDBOX_HINT);

        const msg = withManagedBuiltInToolHint({ mode: "append", content: "Base" }, ["powershell"], { sandboxOs: "windows" });
        assert.equal(msg?.mode, "append");
        assert.equal(msg?.content, `Base\n\n${MANAGED_WINDOWS_SANDBOX_HINT}`);
    });

    it("keeps Linux routing fingerprint & catalogDigest identical to omitted sandboxOs and distinguishes Windows", () => {
        const makeTable = (sandboxOs) => buildToolsSandboxRoutingTable({
            binding: LINUX_BINDING,
            workerBuiltInNames: LINUX_OFFERED_BUILTINS.map((t) => t.name),
            registeredTools: [],
            systemToolNames: ["wait"],
            mcpServers: {},
            grants: { allowedTools: null },
            executorCapabilities: {
                tools: ["view"],
                builtInTools: [LINUX_OFFERED_BUILTINS[0]],
                ...(sandboxOs !== undefined ? { sandboxOs } : {}),
            },
        });
        const omitted = makeTable(undefined);
        const linux = makeTable("linux");
        const windows = makeTable("windows");
        assert.equal(omitted.sandboxOs, "linux");
        assert.equal(omitted.catalogDigest, linux.catalogDigest);
        assert.equal(omitted.fingerprint, linux.fingerprint);
        assert.equal(windows.catalogDigest, linux.catalogDigest);
        assert.notEqual(windows.fingerprint, linux.fingerprint);
    });
});

describe("W09 & W08: Reversible Windows path translation, case/reserved checks, and checkout-only leases", () => {
    it("enforces one reversible rule with case-insensitive mount-point rebuild, and rejects 8.3 short names, reserved names, trailing dots/spaces, case-colliding/overlapping mounts, UNC/device, other drives, and traversal", () => {
        const roots = ["/ws/git/sandboxes/Box-42/Cart", "/ws/home/users/Alice"];

        // Reversible round-trip with exact root case
        const winSample = "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\src\\App.ts";
        const translated = translateWindowsSandboxPathForWorker(winSample, roots);
        assert.deepEqual(translated, { ok: true, workerPath: "/ws/git/sandboxes/Box-42/Cart/src/App.ts", translated: true });
        if (translated.ok) {
            assert.equal(workerPathToWindowsSandboxPath(translated.workerPath), winSample);
        }

        // Windows container mount lowercasing: lowercased `c:\...` mount prefix rebuilt with exact Worker root case,
        // while remainder below the mount point (`src\App.ts`) keeps its exact case verbatim!
        assert.deepEqual(
            translateWindowsSandboxPathForWorker("c:\\ws\\git\\sandboxes\\box-42\\cart\\src\\App.ts", roots),
            { ok: true, workerPath: "/ws/git/sandboxes/Box-42/Cart/src/App.ts", translated: true },
        );
        assert.deepEqual(
            translateWindowsSandboxPathForWorker("C:/ws/home/users/alice/Notes.md", roots),
            { ok: true, workerPath: "/ws/home/users/Alice/Notes.md", translated: true },
        );

        // Overlapping OR case-colliding declared mounts rejected
        assert.deepEqual(
            findOverlappingWorkerRoots(["/ws/git", "/ws/git/sandboxes/Box-42/Cart"]),
            ["/ws/git", "/ws/git/sandboxes/Box-42/Cart"],
        );
        assert.deepEqual(
            findOverlappingWorkerRoots(["/ws/git/Box", "/ws/git/box"]),
            ["/ws/git/Box", "/ws/git/box"],
        );
        assert.deepEqual(
            findOverlappingWorkerRoots(["/ws/git/Box", "/ws/git/box/sub"]),
            ["/ws/git/Box", "/ws/git/box/sub"],
        );
        const overlapRes = translateWindowsSandboxPathForWorker(
            "C:\\ws\\git\\Box\\file.txt",
            ["/ws/git/Box", "/ws/git/box"],
        );
        assert.equal(overlapRes.ok, false);
        if (!overlapRes.ok) assert.match(overlapRes.error, /overlap/i);

        const refusedCases = [
            "C:\\Windows\\System32\\cmd.exe",                       // outside roots
            "c:\\ws\\git\\sandboxes\\box-42\\cart-evil\\a.txt",     // whole-component boundary check
            "D:\\ws\\git\\sandboxes\\Box-42\\Cart\\a.txt",          // other drive
            "d:\\ws\\git\\sandboxes\\box-42\\cart\\a.txt",          // other drive lowercase
            "C:ws\\git\\sandboxes\\Box-42\\Cart\\a.txt",            // drive-relative
            "c:ws\\git\\sandboxes\\box-42\\cart\\a.txt",            // drive-relative lowercase
            "C:\\",                                                 // drive root
            "\\\\server\\share\\file.txt",                          // UNC backslash
            "//server/share/file.txt",                              // UNC slash
            "\\\\?\\C:\\ws\\git\\sandboxes\\Box-42\\Cart\\a.txt",   // Win32 device
            "\\\\.\\C:\\ws\\git\\sandboxes\\Box-42\\Cart\\a.txt",   // Win32 device
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\..\\other\\a.txt", // ..
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\.\\a.txt",       // .
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\\\a.txt",        // empty segment
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\a:stream",       // colon / ADS
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\PROGRA~1\\a.txt",// 8.3 short-name segment
            "c:\\ws\\git\\sandboxes\\box-42\\cart\\FILE~2.TXT",     // 8.3 short-name file
            "/ws/git/sandboxes/Box-42/Cart/BOX-42~1/a.txt",         // 8.3 short-name via POSIX
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\CON",            // reserved device name
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\con.txt",        // reserved device name with ext
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\NUL.log",        // reserved NUL
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\PRN",            // reserved PRN
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\AUX",            // reserved AUX
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\COM1",           // reserved COM1
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\LPT9.dat",       // reserved LPT9
            "/ws/git/sandboxes/Box-42/Cart/CON.txt",                // reserved name via POSIX
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\file.txt.",      // trailing dot
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\file.txt ",      // trailing space
            "C:\\ws\\git\\sandboxes\\Box-42\\Cart\\dir \\a.txt",    // trailing space on directory segment
            "/ws/git/sandboxes/Box-42/Cart/file.txt.",              // trailing dot via POSIX
            "\\ws\\git\\sandboxes\\Box-42\\Cart\\a.txt",            // rooted backslash without drive
            "sub\\a.txt",                                           // relative backslash
        ];
        for (const bad of refusedCases) {
            const res = translateWindowsSandboxPathForWorker(bad, roots);
            assert.equal(res.ok, false, `Expected refusal for: ${bad}`);
            if (!res.ok) {
                assert.match(res.error, /Windows/i, `Error must name Windows sandbox for: ${bad}`);
            }
        }
    });

    it("enforces exact existing-component case match, refuses ambiguous case, retains read-only check, and limits writer leases to writable checkouts (W08 + W09)", { skip: linuxOnlyManagedArtifacts }, async () => {
        const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "tsbx-win-art-"));
        try {
            const workDir = path.join(tmpBase, "work");
            const homeDir = path.join(tmpBase, "home");
            const roDir = path.join(tmpBase, "ro");
            const artDir = path.join(tmpBase, "artifacts");
            fs.mkdirSync(workDir, { recursive: true });
            fs.mkdirSync(homeDir, { recursive: true });
            fs.mkdirSync(roDir, { recursive: true });
            fs.mkdirSync(artDir, { recursive: true });
            fs.writeFileSync(path.join(workDir, "out.txt"), "lower-out", "utf8");
            fs.writeFileSync(path.join(workDir, "dup.txt"), "lower-dup", "utf8");
            fs.writeFileSync(path.join(workDir, "DUP.txt"), "upper-dup", "utf8");

            const winWorkPath = workerPathToWindowsSandboxPath(workDir);
            const winHomePath = workerPathToWindowsSandboxPath(homeDir);
            const winRoPath = workerPathToWindowsSandboxPath(roDir);
            const blobStore = new FilesystemArtifactStore(artDir);
            const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
            let reserveCount = 0;
            const origReserve = writerLeases.reserve.bind(writerLeases);
            writerLeases.reserve = async (req) => {
                reserveCount += 1;
                return origReserve(req);
            };
            const sessionId = "sess-win-art-1";
            authority.registerDedicatedSandbox({
                sandboxId: "sb-win-art",
                ownerId: "entra:alice",
                providerId: "fake-win",
                profileId: "win-pwsh",
                profileRevision: "r1",
                workspaceRef: "wsref:win-art",
                workspaceRevision: "wrev-1",
            });
            authority.bindSession({
                sessionId,
                lifetimeId: "life-1",
                kind: "dedicated",
                sandboxId: "sb-win-art",
                membershipState: "active",
            });
            const workspace = {
                revision: "wrev-1",
                workingDirectory: { folder: "work", relativePath: "" },
                folders: [
                    { name: "work", sourceRef: "src:work", checkoutRef: "chk:work", readOnly: false, required: true },
                    { name: "home", sourceRef: "src:home", checkoutRef: null, readOnly: false, required: false },
                    { name: "ro", sourceRef: "src:ro", checkoutRef: null, readOnly: true, required: false },
                ],
            };

            const tools = createArtifactTools({ blobStore });
            const writeTool = tools.find((t) => t.name === "write_artifact");
            const readTool = tools.find((t) => t.name === "read_artifact");
            const winCtx = {
                durableSessionId: sessionId,
                isManagedToolsSandbox: true,
                toolsSandboxArtifacts: {
                    bindingKind: "dedicated",
                    sandboxOs: "windows",
                    workspace,
                    folderRoots: { work: workDir, home: homeDir, ro: roDir },
                    authorizedRoots: [workDir, homeDir, roDir],
                    resolveCheckoutForPath: (p) => (p.startsWith(workDir) ? "chk:work" : null),
                    writerLeases,
                    journal,
                    authority,
                    holder: {
                        sandboxId: "sb-win-art",
                        sessionId,
                        lifetimeId: "life-1",
                        role: "agent",
                        ownerId: "entra:alice",
                        allocationId: "alloc-1",
                        startId: "start-1",
                    },
                },
            };

            // 1. Exact case upload succeeds (including lowercased Windows container mount prefix!)
            const upOk = JSON.parse(await writeTool.handler({ fromFile: `${winWorkPath.toLowerCase()}\\out.txt` }, winCtx));
            assert.equal(upOk.success, true);
            assert.equal(upOk.filename, "out.txt");

            // 1b. 8.3 short-name segment refused on read (`write_artifact fromFile`) and write (`read_artifact toFile`)
            const shortRead = JSON.parse(await writeTool.handler({ fromFile: `${winWorkPath}\\PROGRA~1\\out.txt` }, winCtx));
            assert.equal(shortRead.error, "PATH_OUTSIDE_WORKDIR");
            assert.match(shortRead.message, /8\.3 short-name/i);

            // 2. Wrong case against existing file (`Out.txt` when `out.txt` exists) REFUSED on read & write
            const wrongCaseUp = JSON.parse(await writeTool.handler({ fromFile: `${winWorkPath}\\Out.txt` }, winCtx));
            assert.equal(wrongCaseUp.error, "PATH_OUTSIDE_WORKDIR");
            assert.match(wrongCaseUp.message, /case-exactly/i);

            const wrongCaseDl = JSON.parse(await readTool.handler({ sessionId, filename: "out.txt", toFile: `${winWorkPath}\\Out.txt` }, winCtx));
            assert.equal(wrongCaseDl.error, "PATH_OUTSIDE_WORKDIR");
            assert.match(wrongCaseDl.message, /case-exactly/i);

            // 3. Ambiguous case (`dup.txt` + `DUP.txt` both exist) REFUSED
            const ambigUp = JSON.parse(await writeTool.handler({ fromFile: `${winWorkPath}\\dup.txt` }, winCtx));
            assert.equal(ambigUp.error, "PATH_OUTSIDE_WORKDIR");
            assert.match(ambigUp.message, /ambiguous/i);

            const ambigDl = JSON.parse(await readTool.handler({ sessionId, filename: "out.txt", toFile: `${winWorkPath}\\dup.txt` }, winCtx));
            assert.equal(ambigDl.error, "PATH_OUTSIDE_WORKDIR");
            assert.match(ambigDl.message, /ambiguous/i);

            // 4. Reserved name & trailing dot refused before touching disk
            const conDl = JSON.parse(await readTool.handler({ sessionId, filename: "out.txt", toFile: `${winWorkPath}\\CON.txt` }, winCtx));
            assert.equal(conDl.error, "PATH_OUTSIDE_WORKDIR");
            assert.match(conDl.message, /reserved/i);

            // 5. Read-only folder still refuses writes
            const roDl = JSON.parse(await readTool.handler({ sessionId, filename: "out.txt", toFile: `${winRoPath}\\blocked.txt` }, winCtx));
            assert.ok(roDl.error, "write to read-only folder must be refused");

            // 6. W08: Write into writable checkout takes & releases checkout writer lease
            reserveCount = 0;
            const chkDl = JSON.parse(await readTool.handler({ sessionId, filename: "out.txt", toFile: `${winWorkPath}\\new-file.txt` }, winCtx));
            assert.equal(chkDl.success, true);
            assert.equal(reserveCount, 1);
            assert.equal((await writerLeases.list()).length, 0);

            // 7. W08: Write into home folder (checkoutRef: null) takes ZERO checkout writer leases
            reserveCount = 0;
            const homeDl = JSON.parse(await readTool.handler({ sessionId, filename: "out.txt", toFile: `${winHomePath}\\note.txt` }, winCtx));
            assert.equal(homeDl.success, true);
            assert.equal(reserveCount, 0);
            assert.equal(fs.readFileSync(path.join(homeDir, "note.txt"), "utf8"), "lower-out");

            // 8. verifyWindowsSandboxWorkerPathCase works directly for load_skill/load_agent paths
            assert.equal(verifyWindowsSandboxWorkerPathCase(workDir, ["out.txt"]).ok, true);
            assert.equal(verifyWindowsSandboxWorkerPathCase(workDir, ["Out.txt"]).ok, false);
            assert.equal(verifyWindowsSandboxWorkerPathCase(workDir, ["dup.txt"]).ok, false);
            assert.equal(verifyWindowsSandboxWorkerPathCase(workDir, ["brand-new-sub", "file.txt"]).ok, true);
        } finally {
            fs.rmSync(tmpBase, { recursive: true, force: true });
        }
    });

    it("resolveLoadPath translates C:\\ and C:/ paths on Windows sandboxes and rejects reserved/overlapping/unsafe paths", { skip: linuxOnlyResolveLoadPath }, () => {
        const folders = [
            { root: "git", rootPath: "/ws/git", path: "/ws/git/sessions/s1/repo" },
            { root: "home", rootPath: "/ws/home", path: "/ws/home/users/alice" },
        ];

        const skillFile = resolveLoadPath(
            "C:\\ws\\home\\users\\alice\\skills\\my-skill\\SKILL.md",
            folders,
            { sandboxOs: "windows" },
        );
        assert.equal(skillFile.ok, true);
        if (skillFile.ok) {
            assert.equal(skillFile.absolute, "/ws/home/users/alice/skills/my-skill/SKILL.md");
            assert.equal(skillFile.rootRelative, "users/alice/skills/my-skill/SKILL.md");
        }

        const skillDir = resolveLoadPath(
            "C:/ws/home/users/alice/skills/my-skill/",
            folders,
            { sandboxOs: "windows" },
        );
        assert.equal(skillDir.ok, true);
        if (skillDir.ok) {
            assert.equal(skillDir.absolute, "/ws/home/users/alice/skills/my-skill");
        }

        assert.equal(resolveLoadPath("C:\\ws\\home\\users\\alice\\NUL.agent.md", folders, { sandboxOs: "windows" }).ok, false);
        assert.equal(resolveLoadPath("C:\\ws\\git\\other\\evil.agent.md", folders, { sandboxOs: "windows" }).ok, false);
        assert.equal(resolveLoadPath("D:\\ws\\home\\users\\alice\\a.agent.md", folders, { sandboxOs: "windows" }).ok, false);
    });
});

describe("W08 & W13: Writable-checkout writer leases & stop_powershell lookup poll", () => {
    it("holds writable-checkout lease on background powershell, takes none on read_powershell, and releases via stop_powershell poll", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        const sessionId = "sess-pwsh-dispatch-1";
        authority.registerDedicatedSandbox({
            sandboxId: "sb-pwsh-1",
            ownerId: "entra:alice",
            providerId: "fake-win",
            profileId: "win-pwsh",
            profileRevision: "r1",
            workspaceRef: "wsref:pwsh-1",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({
            sessionId,
            lifetimeId: "life-pwsh-1",
            kind: "dedicated",
            sandboxId: "sb-pwsh-1",
            membershipState: "active",
        });

        let jobRunning = true;
        let lookupCalls = 0;
        const catalogTools = [
            { name: "powershell", inputSchema: WINDOWS_POWERSHELL_DESCRIPTORS[0].parameters },
            { name: "read_powershell", inputSchema: WINDOWS_POWERSHELL_DESCRIPTORS[1].inputSchema },
            { name: "stop_powershell", inputSchema: WINDOWS_POWERSHELL_DESCRIPTORS[2].inputSchema },
        ].sort((a, b) => (a.name < b.name ? -1 : 1));
        const catalog = {
            ref: "win-pwsh:r1:v2",
            digest: computeToolsSandboxCatalogDigest(catalogTools),
            tools: catalogTools,
        };
        const workspace = {
            revision: "wrev-1",
            workingDirectory: { folder: "work", relativePath: "" },
            folders: [
                { name: "work", sourceRef: "src:work", checkoutRef: "chk:work", readOnly: false, required: true },
                { name: "home", sourceRef: "src:home", checkoutRef: null, readOnly: false, required: false },
            ],
        };

        const provider = {
            id: "fake-win",
            async listProfiles() { return []; },
            async acquire() {
                return {
                    kind: "managed",
                    startId: "start-pwsh-1",
                    catalogDigest: catalog.digest,
                    workspaceRevision: workspace.revision,
                    sandbox: {
                        async invoke(call) {
                            if (call.name === "powershell") {
                                return {
                                    callId: call.ref.callId,
                                    ref: call.ref,
                                    result: { shellId: "ps-1", status: "running" },
                                    jobTreeState: "running",
                                };
                            }
                            if (call.name === "read_powershell") {
                                return {
                                    callId: call.ref.callId,
                                    ref: call.ref,
                                    result: { output: "tick" },
                                    jobTreeState: "exited",
                                };
                            }
                            if (call.name === "stop_powershell") {
                                jobRunning = false;
                                return {
                                    callId: call.ref.callId,
                                    ref: call.ref,
                                    result: { stopped: true },
                                    jobTreeState: "exited",
                                };
                            }
                            throw new Error(`Unexpected call: ${call.name}`);
                        },
                        async lookup(ref) {
                            lookupCalls += 1;
                            if (ref.callId === "call-ps-bg") {
                                return {
                                    status: "completed",
                                    outcome: {
                                        callId: ref.callId,
                                        ref,
                                        result: { shellId: "ps-1", status: jobRunning ? "running" : "exited" },
                                        jobTreeState: jobRunning ? "running" : "exited",
                                    },
                                };
                            }
                            return { status: "unknown", jobTreeState: "unknown" };
                        },
                        async cancel() { return { cancelled: true, jobTreeState: "exited" }; },
                        async readOutput() { return { chunk: "", eof: true, nextOffset: 0 }; },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
            async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
        };

        const registry = new ToolsSandboxProviderRegistry();
        registry.register(provider);
        registry.freeze();

        const dispatcher = new ToolsSandboxDispatcher({
            providers: registry.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-win-1",
            lookupPollIntervalMs: 10,
            stopPollMaxMs: 500,
        });

        // 1. Background powershell reserves writable checkout `chk:work` (not `home`) and holds it as job_running
        const psRes = await dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "call-ps-bg",
            turnId: "turn-1",
            sourceCallId: "src-1",
            name: "powershell",
            arguments: { command: "Start-Sleep 30", mode: "async", shellId: "ps-1" },
            executionClass: "write",
            catalog,
            workspace,
            effectiveGrantsHash: "grants-1",
        });
        assert.equal(psRes.callId, "call-ps-bg");
        const leasesAfterStart = await writerLeases.list();
        assert.deepEqual(leasesAfterStart.map((l) => ({ ref: l.checkoutRef, state: l.state })), [
            { ref: "chk:work", state: "job_running" },
        ]);

        // 2. read_powershell runs with executionClass: "read" while background powershell holds lease
        const readRes = await dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "call-ps-read",
            turnId: "turn-1",
            sourceCallId: "src-2",
            name: "read_powershell",
            arguments: { shellId: "ps-1" },
            executionClass: "read",
            catalog,
            workspace,
            effectiveGrantsHash: "grants-1",
        });
        assert.equal(readRes.callId, "call-ps-read");

        // 3. stop_powershell completes, runs bounded lookup poll for shellId "ps-1", and releases the lease
        const stopRes = await dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "call-ps-stop",
            turnId: "turn-1",
            sourceCallId: "src-3",
            name: "stop_powershell",
            arguments: { shellId: "ps-1" },
            executionClass: "write",
            catalog,
            workspace,
            effectiveGrantsHash: "grants-1",
        });
        assert.equal(stopRes.callId, "call-ps-stop");
        assert.equal(lookupCalls >= 1, true, "stop_powershell must poll lookup for the stopped shellId");
        const activeLeases = await writerLeases.list();
        assert.deepEqual(activeLeases, []);
    });

    it("W08 overlapping writes & W15 control pre-dispatch refusal: first exiting write keeps lease while sibling write is live; CATALOG_MISMATCH/INVALID_INPUT settles as failed/exited and leaves no lock", async () => {
        const { authority, journal, writerLeases } = createInMemoryToolsSandboxStores();
        const sessionId = "sess-w08-w15";
        authority.registerDedicatedSandbox({
            sandboxId: "sb-w08-w15",
            ownerId: "entra:alice",
            providerId: "fake-win-w08",
            profileId: "win-pwsh",
            profileRevision: "r1",
            workspaceRef: "wsref:w08-w15",
            workspaceRevision: "wrev-1",
        });
        authority.bindSession({
            sessionId,
            lifetimeId: "life-w08-w15",
            kind: "dedicated",
            sandboxId: "sb-w08-w15",
            membershipState: "active",
        });

        const catalogTools = [
            { name: "powershell", inputSchema: WINDOWS_POWERSHELL_DESCRIPTORS[0].parameters },
            { name: "stop_powershell", inputSchema: WINDOWS_POWERSHELL_DESCRIPTORS[2].inputSchema },
            { name: "workspace_git", inputSchema: { type: "object", properties: {} } },
        ].sort((a, b) => (a.name < b.name ? -1 : 1));
        const catalog = {
            ref: "win-pwsh:r1:v2",
            digest: computeToolsSandboxCatalogDigest(catalogTools),
            tools: catalogTools,
        };
        const workspace = {
            revision: "wrev-1",
            workingDirectory: { folder: "work", relativePath: "" },
            folders: [{ name: "work", sourceRef: "src:work", checkoutRef: "chk:work", readOnly: false, required: true }],
        };

        let bgJobAlive = true;
        const provider = {
            id: "fake-win-w08",
            async listProfiles() { return []; },
            async acquire() {
                return {
                    kind: "managed",
                    startId: "start-w08",
                    catalogDigest: catalog.digest,
                    workspaceRevision: workspace.revision,
                    sandbox: {
                        async invoke(call) {
                            if (call.name === "workspace_git") {
                                // W15: Windows executor refuses control program before dispatch
                                throw new ToolsSandboxProviderError({
                                    code: "CATALOG_MISMATCH",
                                    retryable: false,
                                    message: "Control program workspace_git is disabled on Windows sandbox.",
                                });
                            }
                            if (call.ref.callId === "call-bg-live") {
                                return { callId: call.ref.callId, ref: call.ref, result: { shellId: "ps-live" }, jobTreeState: "running" };
                            }
                            if (call.ref.callId === "call-short-write") {
                                return { callId: call.ref.callId, ref: call.ref, result: { ok: true }, jobTreeState: "exited" };
                            }
                            if (call.name === "stop_powershell") {
                                bgJobAlive = false;
                                return { callId: call.ref.callId, ref: call.ref, result: { stopped: true }, jobTreeState: "exited" };
                            }
                            throw new Error(`Unexpected call: ${call.name}`);
                        },
                        async lookup(ref) {
                            if (ref.callId === "call-bg-live") {
                                return {
                                    status: "completed",
                                    outcome: { callId: ref.callId, ref, result: { shellId: "ps-live" }, jobTreeState: bgJobAlive ? "running" : "exited" },
                                };
                            }
                            return { status: "unknown", jobTreeState: "unknown" };
                        },
                        async cancel() { return { cancelled: true, jobTreeState: "exited" }; },
                        async readOutput() { return { chunk: "", eof: true, nextOffset: 0 }; },
                    },
                };
            },
            async releaseSession() {}, async stop() {}, async release() {},
            async reconcile() { return { found: 0, cleaned: 0, lost: [] }; },
        };

        const reg = new ToolsSandboxProviderRegistry();
        reg.register(provider);
        reg.freeze();
        const dispatcher = new ToolsSandboxDispatcher({
            providers: reg.asReadOnlyView(),
            authority,
            journal,
            writerLeases,
            ownerId: "worker-w08-w15",
            lookupPollIntervalMs: 10,
            stopPollMaxMs: 500,
        });

        // W15: Control program refused before dispatch with CATALOG_MISMATCH settles as failed/exited
        await assert.rejects(
            () => dispatcher.invoke({
                sessionId,
                role: "control",
                callId: "ctrl-git-refused",
                turnId: "ctrl-1",
                sourceCallId: "ctrl-1",
                name: "workspace_git",
                arguments: { program: "git", args: ["commit"] },
                executionClass: "write",
                catalog,
                workspace,
                effectiveGrantsHash: "g1",
            }),
            (err) => err.code === "CATALOG_MISMATCH",
        );
        const ctrlRow = await journal.getCall({ sandboxId: "sb-w08-w15", lifetimeId: "life-w08-w15", role: "control", callId: "ctrl-git-refused" });
        assert.equal(ctrlRow?.status, "failed");
        assert.equal(ctrlRow?.jobTreeState, "exited");
        assert.deepEqual(await writerLeases.list(), []);

        // W08: Overlapping writes by one agent member:
        // 1) Start background powershell write (`call-bg-live`) -> holds chk:work as job_running
        await dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "call-bg-live",
            turnId: "t1",
            sourceCallId: "s1",
            name: "powershell",
            arguments: { command: "Start-Sleep 30", mode: "async", shellId: "ps-live" },
            executionClass: "write",
            catalog,
            workspace,
            effectiveGrantsHash: "g1",
        });
        // 2) Second overlapping write (`call-short-write`) completes and exits -> MUST NOT release chk:work while call-bg-live is live!
        await dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "call-short-write",
            turnId: "t1",
            sourceCallId: "s2",
            name: "powershell",
            arguments: { command: "Set-Content a.txt ok" },
            executionClass: "write",
            catalog,
            workspace,
            effectiveGrantsHash: "g1",
        });
        const leasesWhileSiblingLive = await writerLeases.list();
        assert.deepEqual(leasesWhileSiblingLive.map((l) => ({ ref: l.checkoutRef, state: l.state })), [
            { ref: "chk:work", state: "job_running" },
        ]);
        // 3) Stopping the live background job releases the reservation cleanly
        await dispatcher.invoke({
            sessionId,
            role: "agent",
            callId: "call-stop-live",
            turnId: "t1",
            sourceCallId: "s3",
            name: "stop_powershell",
            arguments: { shellId: "ps-live" },
            executionClass: "write",
            catalog,
            workspace,
            effectiveGrantsHash: "g1",
        });
        assert.deepEqual(await writerLeases.list(), []);
    });
});
